import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import {
  createOrgAndAdmin,
  getAlertEvent,
  insertAlertEvent,
  listAlertChannels,
  upsertAlertChannel,
} from "@/lib/db/store";
import { drainOutbox, listOutbox } from "./outbox";
import { setAlertsPaused } from "./pause";
import {
  ackAlertEvent,
  cancelEscalations,
  getEscalationSetting,
  notifyAlert,
  setEscalationSetting,
} from "./escalation";
import { createMaintenanceWindow, isInMaintenance, listMaintenanceWindows } from "./maintenance";

vi.mock("@/lib/http-guard/safe-fetch", async (orig) => ({
  ...(await orig<typeof import("@/lib/http-guard/safe-fetch")>()),
  guardedFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
}));

// Real now: the background drain kicked by notifyAlert uses the wall clock, so a fake past T0 would make delayed rows due.
const T0 = new Date();
const min = (m: number) => new Date(T0.getTime() + m * 60_000);
const payload = { subject: "Disk full on web1", message: "root at 97%", severity: "critical" as const, hostname: "web1" };

describe("ack, maintenance windows and escalation", () => {
  let orgId = "";
  let primaryId = "";
  let escalateId = "";
  let sent: string[] = [];

  async function newEvent(id: string, org = orgId) {
    await insertAlertEvent({ id, orgId: org, severity: "critical", message: "m", payload: { hostname: "web1" }, fingerprint: `fp-${id}` });
  }

  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();
    ({ org: { id: orgId } } = await createOrgAndAdmin({
      orgName: "Esc",
      adminName: "A",
      email: "esc@example.com",
      password: "CorrectHorse1",
    }));
    primaryId = (await upsertAlertChannel({ orgId, kind: "ntfy", config: { topic: "primary" } })).id;
    escalateId = (await upsertAlertChannel({ orgId, kind: "webhook", config: { url: "https://hooks.example.com/escalate" } })).id;
    sent = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        // Primary is ntfy (topic in the body, url is the server); escalation is a webhook whose url names it.
        sent.push(new URL(String(url)).hostname === "hooks.example.com" ? "escalate" : "primary");
        return new Response("{}", { status: 200 });
      }),
    );
    await setEscalationSetting(orgId, { channelId: escalateId, delayMinutes: 10 });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setAlertsPaused(false);
  });

  async function notify(eventId: string, now = T0) {
    const channels = (await listAlertChannels(orgId)).filter((c) => c.id === primaryId);
    return notifyAlert({ orgId, eventId, hostname: "web1", channels, payload, now });
  }

  it("re-notifies the escalation channel after N minutes, from the outbox, and survives a restart", async () => {
    await newEvent("evt_1");
    expect(await notify("evt_1")).toBe("sent");
    const pending = (await listOutbox(orgId, "pending")).filter((r) => r.channel_id === escalateId);
    expect(pending).toHaveLength(1);
    // A fresh dispatcher (restart) before the delay sends nothing to the escalation channel.
    await drainOutbox({ now: min(9) });
    expect(sent.some((u) => u === "escalate")).toBe(false);
    await drainOutbox({ now: min(10) });
    expect(sent.some((u) => u === "escalate")).toBe(true);
    expect(sent.filter((u) => u === "escalate")).toHaveLength(1);
  });

  it("does not escalate an acknowledged alert", async () => {
    await newEvent("evt_2");
    await notify("evt_2");
    const acked = await ackAlertEvent({ orgId, eventId: "evt_2", ackedBy: "usr_1" });
    expect(acked?.acked_by).toBe("usr_1");
    expect(acked?.acked_at).toBeTruthy();
    await drainOutbox({ now: min(30) });
    expect(sent.some((u) => u === "escalate")).toBe(false);
  });

  it("cancels a pending escalation when the alert recovers", async () => {
    await newEvent("evt_3");
    await notify("evt_3");
    expect(await cancelEscalations(orgId, ["evt_3"])).toBe(1);
    await drainOutbox({ now: min(30) });
    expect(sent.some((u) => u === "escalate")).toBe(false);
  });

  it("suppresses notification and escalation inside a maintenance window", async () => {
    await createMaintenanceWindow({ orgId, name: "patching", startsAt: min(-5), endsAt: min(60), scopeHost: null, createdBy: "usr_1" });
    await newEvent("evt_4");
    expect(await notify("evt_4")).toBe("maintenance");
    expect(await listOutbox(orgId)).toHaveLength(0);
    // The caller still records the event.
    expect((await getAlertEvent(orgId, "evt_4"))?.id).toBe("evt_4");
  });

  it("scopes a window to a host and to its time range", async () => {
    await createMaintenanceWindow({ orgId, name: "db only", startsAt: min(-5), endsAt: min(60), scopeHost: "db1", createdBy: "u" });
    expect(await isInMaintenance(orgId, "web1", T0)).toBe(false);
    expect(await isInMaintenance(orgId, "db1", T0)).toBe(true);
    expect(await isInMaintenance(orgId, "db1", min(61))).toBe(false);
  });

  it("is org scoped: no cross-org ack, windows or escalation cancel", async () => {
    const { org } = await createOrgAndAdmin({ orgName: "Other", adminName: "B", email: "other@example.com", password: "CorrectHorse1" });
    await newEvent("evt_5");
    await notify("evt_5");
    expect(await ackAlertEvent({ orgId: org.id, eventId: "evt_5", ackedBy: "x" })).toBeNull();
    expect(await cancelEscalations(org.id, ["evt_5"])).toBe(0);
    await createMaintenanceWindow({ orgId: org.id, name: "theirs", startsAt: min(-5), endsAt: min(60), scopeHost: null, createdBy: "x" });
    expect(await isInMaintenance(orgId, "web1", T0)).toBe(false);
    expect(await listMaintenanceWindows(orgId)).toHaveLength(0);
  });

  it("validates windows and the escalation setting", async () => {
    await expect(
      createMaintenanceWindow({ orgId, name: "bad", startsAt: min(10), endsAt: min(5), scopeHost: null, createdBy: "u" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(setEscalationSetting(orgId, { channelId: "chn_missing", delayMinutes: 5 })).rejects.toMatchObject({ status: 400 });
    expect(await getEscalationSetting(orgId)).toEqual({ channelId: escalateId, delayMinutes: 10 });
    await setEscalationSetting(orgId, { channelId: null, delayMinutes: 10 });
    await newEvent("evt_6");
    await notify("evt_6");
    expect((await (await getDb()).query("SELECT 1 FROM notification_outbox WHERE channel_id = $1", [escalateId])).rows).toHaveLength(0);
  });
});
