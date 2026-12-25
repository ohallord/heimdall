import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as OTPAuth from "otpauth";
import {
  bumpSessionVersion,
  createOrgAndAdmin,
  markMfaEnrolled,
  setUserTotpSecret,
  updateUserAccess,
} from "@/lib/db/store";
import { resetRateLimits } from "@/lib/http-guard/rate-limit";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { POST as mcpPost } from "@/app/mcp/route";
import { GET as resourceGet } from "@/app/.well-known/oauth-protected-resource/mcp/route";
import { POST as registerPost } from "@/app/oauth/register/route";
import { GET as authorizeGet, POST as authorizePost } from "@/app/oauth/authorize/route";
import { POST as tokenPost } from "@/app/oauth/token/route";
import { resetOAuthState, accessTokenScopes } from "./oauth";
import { authorizeMcpRequest } from "./auth";
import { scopesFromOAuthScopeParam, parseScopes } from "./scopes";

/** The flow tests sign in without a second factor, which admins may not do. */
async function asOperator(userId: string) {
  await (await getDb()).query(`UPDATE users SET role = 'operator' WHERE id = $1`, [userId]);
}

function verifierPair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

describe("heimdall mcp oauth", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    process.env.HEIMDALL_SESSION_SECRET = "test-session-secret";
    process.env.HEIMDALL_MCP_TOKEN = "static-token";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_MCP_ALLOWED_HOSTS;
    resetDbForTests();
    resetOAuthState();
  });

  it("advertises the public resource and refuses an unknown redirect host", async () => {
    const metadata = await resourceGet(
      new Request("https://heimdall.example.com/mcp", {
        headers: { host: "heimdall.example.com", "x-forwarded-proto": "https" },
      }),
    );
    expect(await metadata.json()).toMatchObject({
      resource: "https://heimdall.example.com/mcp",
      authorization_servers: ["https://heimdall.example.com"],
    });

    const refused = await registerPost(
      new Request("https://heimdall.example.com/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://evil.example/callback"] }),
      }),
    );
    expect(refused.status).toBe(400);
  });

  it("signs Grok in with the hub password and accepts the access token on /mcp", async () => {
    const { user } = await createOrgAndAdmin({
      orgName: "home",
      adminName: "dan",
      email: "dan@example.com",
      password: "GoodPass12",
    });
    await asOperator(user.id);
    const { verifier, challenge } = verifierPair();
    const registered = await registerPost(
      new Request("https://heimdall.example.com/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Grok",
          redirect_uris: ["https://grok.com/callback", "cursor://anysphere.cursor-mcp/oauth"],
        }),
      }),
    );
    expect(registered.status).toBe(201);
    const client = (await registered.json()) as { client_id: string; redirect_uris: string[] };
    expect(client.redirect_uris).toEqual(["https://grok.com/callback"]);

    const query = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: "https://grok.com/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st",
    });
    const login = await authorizePost(
      new Request(`https://heimdall.example.com/oauth/authorize?${query}`, {
        method: "POST",
        body: new URLSearchParams({
          ...Object.fromEntries(query),
          intent: "login",
          login: "dan",
          password: "GoodPass12",
        }),
      }),
    );
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie") ?? "";
    expect(cookie.startsWith("hm_oauth=")).toBe(true);

    const allow = await authorizePost(
      new Request("https://heimdall.example.com/oauth/authorize", {
        method: "POST",
        headers: { cookie: cookie.split(";")[0] },
        body: new URLSearchParams({ ...Object.fromEntries(query), intent: "allow" }),
      }),
    );
    expect(allow.status).toBe(303);
    const redirected = new URL(allow.headers.get("location") ?? "");
    expect(redirected.origin).toBe("https://grok.com");
    expect(redirected.searchParams.get("state")).toBe("st");
    const code = redirected.searchParams.get("code") ?? "";

    const traded = await tokenPost(
      new Request("https://heimdall.example.com/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: client.client_id,
          redirect_uri: "https://grok.com/callback",
        }),
      }),
    );
    expect(traded.status).toBe(200);
    const tokens = (await traded.json()) as { access_token: string };
    const replay = await tokenPost(
      new Request("https://heimdall.example.com/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: client.client_id,
          redirect_uri: "https://grok.com/callback",
        }),
      }),
    );
    expect(replay.status).toBe(400);

    const mcp = await mcpPost(
      new Request("https://heimdall.example.com/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.access_token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          host: "heimdall.example.com",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "grok", version: "0" },
          },
        }),
      }),
    );
    expect(mcp.status).toBe(200);

    const anon = await authorizeGet(
      new Request(`https://heimdall.example.com/oauth/authorize?${query}`),
    );
    expect(anon.status).toBe(200);
    const html = await anon.text();
    expect(html).toContain("Email or username");
    expect(html).toContain('name="login"');
    expect(html).toContain("Password");
    expect(html).not.toContain('type="email"');
  });

  it("scopes_supported lists all scope groups in protectedResource", async () => {
    const metadata = await resourceGet(
      new Request("https://heimdall.example.com/mcp", {
        headers: { host: "heimdall.example.com", "x-forwarded-proto": "https" },
      }),
    );
    const body = (await metadata.json()) as { scopes_supported: string[] };
    expect(body.scopes_supported).toContain("mcp");
    expect(body.scopes_supported).toContain("mcp:fleet");
    expect(body.scopes_supported).toContain("mcp:logs");
    expect(body.scopes_supported).toContain("mcp:metrics");
    expect(body.scopes_supported).toContain("mcp:uptime");
    expect(body.scopes_supported).toContain("mcp:forecast");
    expect(body.scopes_supported).toContain("mcp:traces");
  });

  it("scopesFromOAuthScopeParam: mcp → null; mcp:logs → [logs]; bare logs → [logs]; mcp with others → null", () => {
    expect(scopesFromOAuthScopeParam("mcp")).toBeNull();
    expect(scopesFromOAuthScopeParam("mcp:logs")).toEqual(["logs"]);
    expect(scopesFromOAuthScopeParam("logs")).toEqual(["logs"]);
    expect(scopesFromOAuthScopeParam("mcp:logs mcp:metrics")).toEqual(["logs", "metrics"]);
    expect(scopesFromOAuthScopeParam("mcp mcp:logs")).toBeNull(); // "mcp" wins
    expect(scopesFromOAuthScopeParam("")).toBeNull();
    expect(scopesFromOAuthScopeParam(null)).toBeNull();
  });

  it("parseScopes: comma-separated group names; unknown ignored; empty → null", () => {
    expect(parseScopes("logs,metrics")).toEqual(["logs", "metrics"]);
    expect(parseScopes("logs,unknown_group,traces")).toEqual(["logs", "traces"]);
    expect(parseScopes("")).toBeNull();
    expect(parseScopes(null)).toBeNull();
    expect(parseScopes(undefined)).toBeNull();
  });

  it("OAuth token without scp → accessTokenScopes returns null (back-compat)", async () => {
    const { user } = await createOrgAndAdmin({
      orgName: "ScopeOrg",
      adminName: "Admin",
      email: "scope@example.com",
      password: "GoodPass12",
    });
    await asOperator(user.id);
    const { verifier, challenge } = verifierPair();
    const registered = await registerPost(
      new Request("https://heimdall.example.com/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://grok.com/callback"] }),
      }),
    );
    const client = (await registered.json()) as { client_id: string };

    // Authorize without scope param → no scp in code
    const query = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: "https://grok.com/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s1",
    });
    const login = await authorizePost(
      new Request(`https://heimdall.example.com/oauth/authorize?${query}`, {
        method: "POST",
        body: new URLSearchParams({ ...Object.fromEntries(query), intent: "login", login: "scope@example.com", password: "GoodPass12" }),
      }),
    );
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const allow = await authorizePost(
      new Request("https://heimdall.example.com/oauth/authorize", {
        method: "POST",
        headers: { cookie },
        body: new URLSearchParams({ ...Object.fromEntries(query), intent: "allow" }),
      }),
    );
    const code = new URL(allow.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const traded = await tokenPost(
      new Request("https://heimdall.example.com/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: client.client_id,
          redirect_uri: "https://grok.com/callback",
        }),
      }),
    );
    const tokens = (await traded.json()) as { access_token: string };
    // No scope requested → accessTokenScopes returns null (all tools)
    expect(accessTokenScopes(tokens.access_token)).toBeNull();
  });

  it("OAuth token with scp → accessTokenScopes returns restricted scopes", async () => {
    const { user } = await createOrgAndAdmin({
      orgName: "ScopeOrg2",
      adminName: "Admin",
      email: "scope2@example.com",
      password: "GoodPass12",
    });
    await asOperator(user.id);
    const { verifier, challenge } = verifierPair();
    const registered = await registerPost(
      new Request("https://heimdall.example.com/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://grok.com/callback"] }),
      }),
    );
    const client = (await registered.json()) as { client_id: string };

    // Authorize WITH scope=mcp:logs
    const query = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: "https://grok.com/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s2",
      scope: "mcp:logs",
    });
    const login = await authorizePost(
      new Request(`https://heimdall.example.com/oauth/authorize?${query}`, {
        method: "POST",
        body: new URLSearchParams({ ...Object.fromEntries(query), intent: "login", login: "scope2@example.com", password: "GoodPass12" }),
      }),
    );
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const allow = await authorizePost(
      new Request("https://heimdall.example.com/oauth/authorize", {
        method: "POST",
        headers: { cookie },
        body: new URLSearchParams({ ...Object.fromEntries(query), intent: "allow" }),
      }),
    );
    const code = new URL(allow.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const traded = await tokenPost(
      new Request("https://heimdall.example.com/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: client.client_id,
          redirect_uri: "https://grok.com/callback",
        }),
      }),
    );
    const tokens = (await traded.json()) as { access_token: string };
    // scope=mcp:logs → accessTokenScopes returns ["logs"]
    expect(accessTokenScopes(tokens.access_token)).toEqual(["logs"]);
  });
});

const HUB = "https://heimdall.example.com";
const REDIRECT = "https://grok.com/callback";

async function setup() {
  const { org, user } = await createOrgAndAdmin({
    orgName: "home",
    adminName: "dan",
    email: "dan@example.com",
    password: "GoodPass12",
  });
  const registered = await registerPost(
    new Request(`${HUB}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    }),
  );
  const { client_id } = (await registered.json()) as { client_id: string };
  const { verifier, challenge } = verifierPair();
  const params = {
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
  };
  await asOperator(user.id);
  return { org, user, params, verifier };
}

type Flow = Awaited<ReturnType<typeof setup>>;

function authorize(body: Record<string, string>, headers: Record<string, string> = {}) {
  return authorizePost(
    new Request(`${HUB}/oauth/authorize`, { method: "POST", headers, body: new URLSearchParams(body) }),
  );
}

function signIn(flow: Flow, extra: Record<string, string> = {}, headers: Record<string, string> = {}) {
  return authorize(
    { ...flow.params, intent: "login", login: "dan", password: "GoodPass12", ...extra },
    headers,
  );
}

async function cookieFor(flow: Flow): Promise<string> {
  return ((await signIn(flow)).headers.get("set-cookie") ?? "").split(";")[0];
}

async function codeFor(flow: Flow, cookie: string): Promise<string> {
  const res = await authorize({ ...flow.params, intent: "allow" }, { cookie });
  return new URL(res.headers.get("location") ?? "").searchParams.get("code") ?? "";
}

function token(body: Record<string, string>) {
  return tokenPost(
    new Request(`${HUB}/oauth/token`, { method: "POST", body: new URLSearchParams(body) }),
  );
}

function exchange(flow: Flow, code: string) {
  return token({
    grant_type: "authorization_code",
    code,
    code_verifier: flow.verifier,
    client_id: flow.params.client_id,
    redirect_uri: REDIRECT,
  });
}

/** Signs in and returns one of every credential, with the code left unspent. */
async function credentials(flow: Flow) {
  const cookie = await cookieFor(flow);
  const traded = await exchange(flow, await codeFor(flow, cookie));
  const tokens = (await traded.json()) as { access_token: string; refresh_token: string };
  return { cookie, code: await codeFor(flow, cookie), ...tokens };
}

async function expectAllRefused(flow: Flow, creds: Awaited<ReturnType<typeof credentials>>) {
  const access = await authorizeMcpRequest(
    new Request(`${HUB}/mcp`, { headers: { authorization: `Bearer ${creds.access_token}` } }),
  );
  expect(access.ok, "access token").toBe(false);
  const refreshed = await token({
    grant_type: "refresh_token",
    refresh_token: creds.refresh_token,
    client_id: flow.params.client_id,
  });
  expect(refreshed.status, "refresh token").toBe(400);
  expect((await exchange(flow, creds.code)).status, "code").toBe(400);
  const allow = await authorize({ ...flow.params, intent: "allow" }, { cookie: creds.cookie });
  expect(allow.status, "cookie").toBe(200);
  expect(allow.headers.get("location")).toBeNull();
  expect(await allow.text()).toContain('name="password"');
}

describe("heimdall mcp oauth hardening (phase 52)", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    process.env.HEIMDALL_SESSION_SECRET = "test-session-secret";
    delete process.env.HEIMDALL_MCP_TOKEN;
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_MCP_ALLOWED_HOSTS;
    resetDbForTests();
    resetOAuthState();
    resetRateLimits();
  });

  afterEach(() => {
    delete process.env.HEIMDALL_TRUST_PROXY;
    resetRateLimits();
  });

  it("a disabled user cannot sign in", async () => {
    const flow = await setup();
    await updateUserAccess({ orgId: flow.org.id, userId: flow.user.id, disabled: true });
    const res = await signIn(flow);
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("disabling the user refuses the access token, refresh token, code and cookie", async () => {
    const flow = await setup();
    const creds = await credentials(flow);
    // Set only disabled_at, so this does not pass on the session_version check alone.
    await (await getDb()).query(`UPDATE users SET disabled_at = NOW() WHERE id = $1`, [flow.user.id]);
    await expectAllRefused(flow, creds);
  });

  it("bumping session_version refuses the access token, refresh token, code and cookie", async () => {
    const flow = await setup();
    const creds = await credentials(flow);
    await bumpSessionVersion(flow.user.id);
    await expectAllRefused(flow, creds);
  });

  it("deleting the user refuses the access token, refresh token, code and cookie", async () => {
    const flow = await setup();
    const creds = await credentials(flow);
    await (await getDb()).query(`DELETE FROM users WHERE id = $1`, [flow.user.id]);
    await expectAllRefused(flow, creds);
  });

  it("GET with intent=allow and a valid cookie shows consent and issues no code", async () => {
    const flow = await setup();
    const cookie = await cookieFor(flow);
    const query = new URLSearchParams({ ...flow.params, intent: "allow" });
    const res = await authorizeGet(new Request(`${HUB}/oauth/authorize?${query}`, { headers: { cookie } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    const html = await res.text();
    expect(html).toContain('value="allow"');
    expect(html).toContain("<strong>grok.com</strong>");
  });

  it("credentials in the query string do not sign in", async () => {
    const flow = await setup();
    const query = new URLSearchParams({
      ...flow.params,
      intent: "login",
      login: "dan",
      password: "GoodPass12",
    });
    const res = await authorizeGet(new Request(`${HUB}/oauth/authorize?${query}`));
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toContain('name="password"');
  });

  it("limits MFA attempts per account across client IPs", async () => {
    process.env.HEIMDALL_TRUST_PROXY = "true";
    const flow = await setup();
    const secret = new OTPAuth.Secret({ size: 20 }).base32;
    await setUserTotpSecret(flow.user.id, secret);
    await markMfaEnrolled(flow.user.id);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await signIn(flow, { code: "not-a-code" }, { "x-forwarded-for": `203.0.113.${i}` });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });

  it("refuses an admin who has not enrolled MFA: no cookie, no code", async () => {
    const flow = await setup();
    await (await getDb()).query(`UPDATE users SET role = 'admin' WHERE id = $1`, [flow.user.id]);
    const res = await signIn(flow);
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toContain("Enrol");
  });

  it("refuses credentials already held by an admin without MFA", async () => {
    const flow = await setup();
    const creds = await credentials(flow);
    await (await getDb()).query(`UPDATE users SET role = 'admin' WHERE id = $1`, [flow.user.id]);
    await expectAllRefused(flow, creds);
  });
});
