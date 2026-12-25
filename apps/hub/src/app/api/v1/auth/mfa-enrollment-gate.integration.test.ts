import { beforeEach, describe, expect, it, vi } from "vitest";
import * as OTPAuth from "otpauth";

// Real getSession/requireSession against pglite; only the cookie jar is faked.
const jar: Record<string, unknown> = {};
const cookie = Object.assign(jar, {});
const methods = { save: async () => {}, destroy: () => clearJar() };
function clearJar() {
  for (const k of Object.keys(jar)) delete jar[k];
}
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("iron-session", () => ({
  getIronSession: async () => {
    Object.defineProperties(cookie, {
      save: { value: methods.save, configurable: true, enumerable: false },
      destroy: { value: methods.destroy, configurable: true, enumerable: false },
    });
    return cookie;
  },
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { to });
  },
}));

const oidcUser = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("@/lib/oidc/store", () => ({
  getOidcProvider: async () => ({
    id: "prov", org_id: "org", enabled: true, issuer: "https://idp.example", client_id: "c", client_secret: "s",
  }),
  findOrCreateOidcUser: async () => oidcUser.current,
}));
vi.mock("@/lib/oidc/client", () => ({
  OidcError: class extends Error {},
  discoverOidc: async () => ({ token_endpoint: "t", jwks_uri: "j" }),
  exchangeCode: async () => ({ id_token: "idt" }),
  fetchUserInfo: async () => ({}),
  verifyIdToken: async () => ({ sub: "sub", email: "ada@example.com", email_verified: true }),
}));

import { resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin, markSetupComplete } from "@/lib/db/store";
import { resetRateLimits } from "@/lib/http-guard/rate-limit";
import { requireSession } from "@/lib/auth/session";
import { POST as login } from "./login/route";
import { GET as oidcCallback } from "./oidc/callback/route";
import { POST as totpEnroll } from "./mfa/totp/enroll/route";
import { POST as passkeyOptions } from "./mfa/webauthn/register/options/route";

const ORIGIN = "http://127.0.0.1:43123";
const post = (path: string, body: unknown) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, host: "127.0.0.1:43123" },
    body: JSON.stringify(body),
  });
const signIn = () => login(post("/api/v1/auth/login", { email: "ada@example.com", password: "CorrectHorse1" }));

describe("an admin without MFA can only enrol", () => {
  let userId = "";
  let orgId = "";
  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    process.env.HEIMDALL_PUBLIC_URL = ORIGIN;
    resetDbForTests();
    resetRateLimits();
    clearJar();
    const { org, user } = await createOrgAndAdmin({
      orgName: "Org", adminName: "Ada", email: "ada@example.com", password: "CorrectHorse1",
    });
    userId = user.id;
    orgId = org.id;
    oidcUser.current = user;
    await markSetupComplete(org.id);
  });

  it("password sign-in gives a session that is refused until TOTP is enrolled", async () => {
    const res = await signIn();
    expect(await res.json()).toMatchObject({ mfaRequired: false, mfaEnrollRequired: true });
    await expect(requireSession()).rejects.toMatchObject({ status: 403 });

    const start = await totpEnroll(post("/api/v1/auth/mfa/totp/enroll", { action: "start" }));
    const { secret } = (await start.json()) as { secret: string };
    const token = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate();
    const confirm = await totpEnroll(post("/api/v1/auth/mfa/totp/enroll", { action: "confirm", token }));
    expect(confirm.status).toBe(200);
    await expect(requireSession({ permission: "settings:write" })).resolves.toBeTruthy();
  });

  it("passkey enrolment is reachable from that state", async () => {
    await signIn();
    const res = await passkeyOptions(post("/api/v1/auth/mfa/webauthn/register/options", {}));
    expect(res.status).toBe(200);
  });

  it("an older cookie marked verified is refused too", async () => {
    Object.assign(jar, { isLoggedIn: true, userId, orgId, role: "admin", mfaVerified: true, sessionVersion: 0 });
    await expect(requireSession()).rejects.toMatchObject({ status: 403 });
  });

  it("SSO sign-in lands on enrolment with an unverified session", async () => {
    Object.assign(jar, {
      isLoggedIn: false, oidcState: "st", oidcProviderId: "prov", oidcNonce: "n", oidcCodeVerifier: "v",
    });
    const res = await oidcCallback(new Request(`${ORIGIN}/api/v1/auth/oidc/callback?code=c&state=st`));
    expect(res.headers.get("location")).toBe(`${ORIGIN}/mfa/enroll`);
    await expect(requireSession()).rejects.toMatchObject({ status: 403 });
  });

  it("the dashboard sends them to the enrolment page, which renders", async () => {
    await signIn();
    const { default: dashboard } = await import("@/app/dashboard/page");
    await expect(dashboard({ searchParams: Promise.resolve({}) })).rejects.toMatchObject({ to: "/mfa/enroll" });
    const { default: enroll } = await import("@/app/mfa/enroll/page");
    await expect(enroll()).resolves.toBeTruthy();
  });

  it("the dashboard shell shows no alarm data to an unverified session", async () => {
    await signIn();
    const { default: layout } = await import("@/app/dashboard/layout");
    const el = (await layout({ children: "x" })) as { props: Record<string, unknown> };
    expect(el.props).not.toHaveProperty("openAlarmsCount");
  });
});

describe("dashboard sign-out", () => {
  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    resetDbForTests();
    clearJar();
  });

  it("stops a copied cookie working", async () => {
    const { org, user } = await createOrgAndAdmin({
      orgName: "Org", adminName: "Ada", email: "ada@example.com", password: "CorrectHorse1",
    });
    await markSetupComplete(org.id);
    const signedIn = { isLoggedIn: true, userId: user.id, orgId: org.id, role: "viewer", sessionVersion: 0 };
    Object.assign(jar, signedIn);
    const { default: layout } = await import("@/app/dashboard/layout");
    const el = (await layout({ children: null })) as { props: { logoutAction: () => Promise<void> } };
    await expect(el.props.logoutAction()).rejects.toMatchObject({ to: "/login" });
    Object.assign(jar, signedIn);
    await expect(requireSession()).rejects.toMatchObject({ status: 401 });
  });
});
