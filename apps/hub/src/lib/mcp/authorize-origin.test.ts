import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDbForTests, getDb } from "@/lib/db/client";
import { createOrgAndAdmin } from "@/lib/db/store";
import { resetRateLimits } from "@/lib/http-guard/rate-limit";
import { POST as registerPost } from "@/app/oauth/register/route";
import { POST as authorizePost } from "@/app/oauth/authorize/route";
import { resetOAuthState } from "./oauth";

const BASE = "https://hub.example";
const REDIRECT = "https://grok.com/callback";

function authorize(body: Record<string, string>, headers: Record<string, string> = {}) {
  return authorizePost(
    new Request(`${BASE}/oauth/authorize`, { method: "POST", headers, body: new URLSearchParams(body) }),
  );
}

describe("authorize refuses a cross-origin POST", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    process.env.HEIMDALL_SESSION_SECRET = "test-session-secret";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_PUBLIC_URL;
    resetDbForTests();
    resetOAuthState();
    resetRateLimits();
  });

  it("refuses other origins and allows the hub's own", async () => {
    const { user } = await createOrgAndAdmin({
      orgName: "o", adminName: "dan", email: "dan@example.com", password: "GoodPass12",
    });
    // Admins need a second factor before OAuth sign-in; an operator does not.
    await (await getDb()).query(`UPDATE users SET role = 'operator' WHERE id = $1`, [user.id]);
    const registered = await registerPost(
      new Request(`${BASE}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [REDIRECT] }),
      }),
    );
    const { client_id } = (await registered.json()) as { client_id: string };
    const fields = {
      client_id,
      redirect_uri: REDIRECT,
      code_challenge: createHash("sha256").update(randomBytes(32)).digest("base64url"),
      code_challenge_method: "S256",
      state: "s",
    };
    const login = await authorize({ ...fields, intent: "login", login: "dan", password: "GoodPass12" });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const body = { ...fields, intent: "allow" };
    const host = "hub.example";

    for (const headers of [{ origin: "https://other.example" }, { "sec-fetch-site": "same-site" }]) {
      expect((await authorize(body, { cookie, host, ...headers } as Record<string, string>)).status).toBe(403);
    }
    // Public hostname differs from HEIMDALL_PUBLIC_URL (tunnel in front of a LAN hub).
    process.env.HEIMDALL_PUBLIC_URL = "http://hub.lan:43123";
    const ok = await authorize(body, { cookie, host, origin: BASE, "x-forwarded-proto": "https" });
    expect(ok.status).toBe(303);
  });
});
