import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { createOrgAndAdmin } from "@/lib/db/store";
import { resetDbForTests } from "@/lib/db/client";
import { POST as mcpPost } from "@/app/mcp/route";
import { GET as resourceGet } from "@/app/.well-known/oauth-protected-resource/mcp/route";
import { POST as registerPost } from "@/app/oauth/register/route";
import { GET as authorizeGet, POST as authorizePost } from "@/app/oauth/authorize/route";
import { POST as tokenPost } from "@/app/oauth/token/route";
import { resetOAuthState, accessTokenScopes } from "./oauth";
import { scopesFromOAuthScopeParam, parseScopes } from "./scopes";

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
      new Request("https://heimdall.drohalloran.dev/mcp", {
        headers: { host: "heimdall.drohalloran.dev", "x-forwarded-proto": "https" },
      }),
    );
    expect(await metadata.json()).toMatchObject({
      resource: "https://heimdall.drohalloran.dev/mcp",
      authorization_servers: ["https://heimdall.drohalloran.dev"],
    });

    const refused = await registerPost(
      new Request("https://heimdall.drohalloran.dev/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://evil.example/callback"] }),
      }),
    );
    expect(refused.status).toBe(400);
  });

  it("signs Grok in with the hub password and accepts the access token on /mcp", async () => {
    await createOrgAndAdmin({
      orgName: "home",
      adminName: "dan",
      email: "dan@example.com",
      password: "GoodPass12",
    });
    const { verifier, challenge } = verifierPair();
    const registered = await registerPost(
      new Request("https://heimdall.drohalloran.dev/oauth/register", {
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
      new Request(`https://heimdall.drohalloran.dev/oauth/authorize?${query}`, {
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
      new Request("https://heimdall.drohalloran.dev/oauth/authorize", {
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
      new Request("https://heimdall.drohalloran.dev/oauth/token", {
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
      new Request("https://heimdall.drohalloran.dev/oauth/token", {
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
      new Request("https://heimdall.drohalloran.dev/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.access_token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          host: "heimdall.drohalloran.dev",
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
      new Request(`https://heimdall.drohalloran.dev/oauth/authorize?${query}`),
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
      new Request("https://heimdall.drohalloran.dev/mcp", {
        headers: { host: "heimdall.drohalloran.dev", "x-forwarded-proto": "https" },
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
    await createOrgAndAdmin({
      orgName: "ScopeOrg",
      adminName: "Admin",
      email: "scope@example.com",
      password: "GoodPass12",
    });
    const { verifier, challenge } = verifierPair();
    const registered = await registerPost(
      new Request("https://heimdall.drohalloran.dev/oauth/register", {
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
      new Request(`https://heimdall.drohalloran.dev/oauth/authorize?${query}`, {
        method: "POST",
        body: new URLSearchParams({ ...Object.fromEntries(query), intent: "login", login: "scope@example.com", password: "GoodPass12" }),
      }),
    );
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const allow = await authorizePost(
      new Request("https://heimdall.drohalloran.dev/oauth/authorize", {
        method: "POST",
        headers: { cookie },
        body: new URLSearchParams({ ...Object.fromEntries(query), intent: "allow" }),
      }),
    );
    const code = new URL(allow.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const traded = await tokenPost(
      new Request("https://heimdall.drohalloran.dev/oauth/token", {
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
    await createOrgAndAdmin({
      orgName: "ScopeOrg2",
      adminName: "Admin",
      email: "scope2@example.com",
      password: "GoodPass12",
    });
    const { verifier, challenge } = verifierPair();
    const registered = await registerPost(
      new Request("https://heimdall.drohalloran.dev/oauth/register", {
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
      new Request(`https://heimdall.drohalloran.dev/oauth/authorize?${query}`, {
        method: "POST",
        body: new URLSearchParams({ ...Object.fromEntries(query), intent: "login", login: "scope2@example.com", password: "GoodPass12" }),
      }),
    );
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const allow = await authorizePost(
      new Request("https://heimdall.drohalloran.dev/oauth/authorize", {
        method: "POST",
        headers: { cookie },
        body: new URLSearchParams({ ...Object.fromEntries(query), intent: "allow" }),
      }),
    );
    const code = new URL(allow.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const traded = await tokenPost(
      new Request("https://heimdall.drohalloran.dev/oauth/token", {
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
