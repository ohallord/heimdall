import { beforeEach, describe, expect, it, vi } from "vitest";

// Real requireSession against pglite; only the cookie jar is faked.
const jar: Record<string, unknown> = {};
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("iron-session", () => ({
  getIronSession: async () => {
    Object.defineProperties(jar, {
      save: { value: async () => {}, configurable: true, enumerable: false },
      destroy: { value: () => {}, configurable: true, enumerable: false },
    });
    return jar;
  },
}));

import { getDb, resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin } from "@/lib/db/store";
import { getIntegrationToken } from "@/lib/integrations/tokens";
import { resetRateLimits } from "@/lib/http-guard/rate-limit";
import { GET as otelGet } from "./integrations/otel/route";
import { GET as unifiGet } from "./integrations/unifi/route";
import { GET as runtimeGet } from "./integrations/runtime/route";
import { PATCH as settingsPatch } from "./org/settings/route";
import { POST as channelsPost } from "./setup/channels/route";
import { POST as remotesPost } from "./setup/remotes/route";
import { POST as mfaVerify } from "./auth/mfa/verify/route";
import { POST as totpEnroll } from "./auth/mfa/totp/enroll/route";

const ORIGIN = "http://127.0.0.1:43123";
const req = (path: string, method: string, body: unknown) =>
  new Request(`${ORIGIN}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: ORIGIN, host: "127.0.0.1:43123" },
    body: JSON.stringify(body),
  });

let orgId = "";
async function signInAs(role: "admin" | "operator" | "viewer") {
  await (await getDb()).query(`UPDATE users SET role = $1, mfa_enrolled = TRUE`, [role]);
  jar.role = role;
}

beforeEach(async () => {
  process.env.HEIMDALL_DB_DRIVER = "pglite";
  delete process.env.DATABASE_URL;
  resetDbForTests();
  resetRateLimits();
  const { org, user } = await createOrgAndAdmin({
    orgName: "Ops", adminName: "Ada", email: "ada@example.com", password: "CorrectHorse1",
  });
  orgId = org.id;
  Object.assign(jar, {
    isLoggedIn: true, userId: user.id, orgId, role: "admin", mfaVerified: true, sessionVersion: 0,
  });
});

const integrations = [
  ["otel_ingest", otelGet],
  ["unifi_webhook", unifiGet],
  ["runtime_webhook", runtimeGet],
] as const;

describe("integration tokens", () => {
  it.each(integrations)("%s: viewers and operators get status but never a token", async (kind, get) => {
    for (const role of ["viewer", "operator"] as const) {
      await signInAs(role);
      const res = await get();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.token).toBeUndefined();
      expect(body.tokenHint).toBeNull();
    }
    expect(await getIntegrationToken(orgId, kind)).toBeNull();
  });

  it.each(integrations)("%s: an admin mints and sees it once", async (kind, get) => {
    await signInAs("admin");
    expect((await (await get()).json()).token).toBeTruthy();
    await signInAs("viewer");
    const body = await (await get()).json();
    expect(body.token).toBeUndefined();
    expect(body.tokenHint).toBeTruthy();
  });
});

describe("retention needs settings:write", () => {
  const patch = (body: unknown) => settingsPatch(req("/api/v1/org/settings", "PATCH", body));

  it.each(["metricsRetentionDays", "logsRetentionDays", "tracesRetentionDays"])(
    "operator cannot change %s",
    async (field) => {
      await signInAs("operator");
      expect((await patch({ [field]: 1, alertSustainSeconds: 30 })).status).toBe(403);
    },
  );

  it("operator can still change other settings; admin can change retention", async () => {
    await signInAs("operator");
    expect((await patch({ alertSustainSeconds: 30 })).status).toBe(200);
    await signInAs("admin");
    expect((await patch({ metricsRetentionDays: 30 })).status).toBe(200);
  });
});

describe("session routes cap their bodies", () => {
  it.each([
    ["setup/channels", channelsPost],
    ["setup/remotes", remotesPost],
    ["auth/mfa/verify", mfaVerify],
    ["auth/mfa/totp/enroll", totpEnroll],
  ] as const)("%s answers 413", async (path, post) => {
    const res = await post(req(`/api/v1/${path}`, "POST", { pad: "x".repeat(128 * 1024) }));
    expect(res.status).toBe(413);
  });
});
