import { beforeEach, describe, expect, it, vi } from "vitest";

const cookie: Record<string, unknown> = {};
const saved = vi.fn();
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("iron-session", () => ({
  getIronSession: async () => {
    const s: Record<string, unknown> = cookie;
    s.save = async () => saved({ ...cookie });
    return s;
  },
}));
// The ceremony itself is the library's job; stub it so the test covers the hub's wiring.
vi.mock("@/lib/mfa/webauthn", () => ({
  createAuthenticationOptions: vi.fn(async () => ({ challenge: "chal-1", allowCredentials: [] })),
  verifyAuthentication: vi.fn(async () => ({ verified: true, authenticationInfo: { newCounter: 7 } })),
}));

import { resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin, listWebAuthnCredentials, markMfaEnrolled, saveWebAuthnCredential } from "@/lib/db/store";

const ORIGIN = "http://127.0.0.1:43123";
const post = (path: string, body: unknown) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, host: "127.0.0.1:43123" },
    body: JSON.stringify(body),
  });

describe("passkey completes the MFA step at login", () => {
  let userId = "";
  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    process.env.HEIMDALL_PUBLIC_URL = ORIGIN;
    resetDbForTests();
    const { org, user } = await createOrgAndAdmin({ orgName: "Org", adminName: "Ada", email: "ada@example.com", password: "CorrectHorse1" });
    userId = user.id;
    await saveWebAuthnCredential({ userId, credentialId: "cred-1", publicKey: "AAAA", counter: 1 });
    await markMfaEnrolled(userId);
    Object.assign(cookie, { isLoggedIn: true, userId, orgId: org.id, role: "admin", mfaVerified: false, sessionVersion: 0 });
    saved.mockClear();
  });

  it("issues options then flips mfaVerified and bumps the counter on a verified assertion", async () => {
    const options = await import("./options/route");
    const verify = await import("./verify/route");
    const o = await options.POST(post("/api/v1/auth/mfa/webauthn/authenticate/options", {}));
    expect(o.status).toBe(200);
    expect((await o.json()).challenge).toBe("chal-1");
    const v = await verify.POST(post("/api/v1/auth/mfa/webauthn/authenticate/verify", { id: "cred-1", response: {} }));
    expect(v.status).toBe(200);
    expect(cookie.mfaVerified).toBe(true);
    expect(Number((await listWebAuthnCredentials(userId))[0].counter)).toBe(7);
  });

  it("rejects verify without a prior challenge and leaves the session unverified", async () => {
    const verify = await import("./verify/route");
    const v = await verify.POST(post("/api/v1/auth/mfa/webauthn/authenticate/verify", { id: "cred-1", response: {} }));
    expect(v.status).toBe(400);
    expect(cookie.mfaVerified).toBe(false);
  });
});
