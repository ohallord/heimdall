import { beforeEach, describe, expect, it, vi } from "vitest";

const session: Record<string, unknown> = {};
vi.mock("@/lib/auth/session", () => ({ requireSession: async () => session }));

import { resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin, createUser, listNotificationPrefs, upsertNotificationPrefs } from "@/lib/db/store";
import { listAudit } from "@/lib/audit/log";
import { planDeliveries } from "@/lib/alerts/engine";
import type { AlertChannelRow } from "@/lib/db/types";
import { PUT } from "./route";

const ORIGIN = "http://127.0.0.1:43123";
const put = (body: unknown) =>
  new Request(`${ORIGIN}/api/v1/notifications/prefs`, {
    method: "PUT",
    headers: { "content-type": "application/json", origin: ORIGIN, host: "127.0.0.1:43123" },
    body: JSON.stringify(body),
  });
const slack = { id: "c", kind: "slack", enabled: true, config_json: "{}" } as unknown as AlertChannelRow;
const silence = { quietHoursEnabled: true, quietStart: "00:00", quietEnd: "00:00", notifySlack: false };

describe("notification preferences and org channels", () => {
  let orgId = "";
  let adminId = "";
  let viewerId = "";
  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    process.env.HEIMDALL_PUBLIC_URL = ORIGIN;
    resetDbForTests();
    const { org, user } = await createOrgAndAdmin({
      orgName: "Org", adminName: "A", email: "a@example.com", password: "CorrectHorse1",
    });
    orgId = org.id;
    adminId = user.id;
    viewerId = (
      await createUser({ orgId, email: "v@example.com", name: "V", password: "CorrectHorse1", role: "viewer" })
    ).id;
  });

  const plan = async () =>
    planDeliveries([slack], { severity: "warning" } as never, { prefs: await listNotificationPrefs(orgId) });

  it("a viewer's quiet hours and opt-outs do not silence org channels", async () => {
    await upsertNotificationPrefs({ userId: viewerId, orgId, ...silence });
    expect((await plan()).early).toBeUndefined();
    expect((await plan()).deliveries).toHaveLength(1);
  });

  it("an admin's preferences still apply", async () => {
    await upsertNotificationPrefs({ userId: adminId, orgId, ...silence });
    expect((await plan()).early?.[0]?.channel).toBe("quiet_hours");
  });

  it("changing preferences writes an audit entry without the phone number", async () => {
    Object.assign(session, { userId: viewerId, orgId, email: "v@example.com", role: "viewer" });
    expect((await PUT(put({ quietHoursEnabled: true, smsPhone: "+15550100" }))).status).toBe(200);
    const { rows } = await listAudit(orgId, { action: "notification_prefs.update" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorUserId: viewerId, target: viewerId });
    expect(rows[0].detail).toMatchObject({ quietHoursEnabled: { from: false, to: true } });
    expect(JSON.stringify(rows[0].detail)).not.toContain("5550100");
  });
});
