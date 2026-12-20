import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/http-guard/safe-fetch", async (orig) => ({
  ...(await orig<typeof import("@/lib/http-guard/safe-fetch")>()),
  guardedFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
}));
import { resetAlertCooldowns } from "@/lib/alerts/cooldown";
import {
  createCustomAlertRule,
  deleteCustomAlertRule,
  updateCustomAlertRule,
} from "@/lib/alerts/custom-rules-store";
import { alertFingerprint } from "@/lib/alerts/fingerprint";
import { setAlertsPaused } from "@/lib/alerts/pause";
import { resetSustainState } from "@/lib/alerts/sustain";
import { setAlertSustainSeconds } from "@/lib/alerts/sustain-settings";
import { getDb, resetDbForTests } from "@/lib/db/client";
import {
  createOrgAndAdmin,
  listAlertRules,
  muteAlertEvent,
  registerAgentPersistent,
  upsertAlertChannel,
  upsertNotificationPrefs,
} from "@/lib/db/store";
import { ingestAgentLogs } from "@/lib/logs/ingest";
import { ingestAgentMetrics } from "./ingest";

const T0 = new Date("2026-11-14T12:00:00Z").getTime();

describe("custom alert rules in the engine", () => {
  let orgId = "";
  let userId = "";
  let agentId = "";
  const fetchMock = vi.fn(async (input: unknown) => { void input; return new Response("ok", { status: 200 }); });

  async function ingestCpuAt(offsetSec: number, cpu: number) {
    vi.setSystemTime(T0 + offsetSec * 1000);
    const r = await ingestAgentMetrics({ agentId, cpuPercent: cpu, memPercent: 10 });
    expect(r.ok).toBe(true);
    await new Promise((res) => setImmediate(res));
    await new Promise((res) => setImmediate(res));
  }

  async function ruleEvents(ruleId: string) {
    const db = await getDb();
    return (
      await db.query<{ id: string; status: string; severity: string; fingerprint: string }>(
        `SELECT id, status, severity, fingerprint FROM alert_events WHERE org_id = $1 AND rule_id = $2 ORDER BY created_at`,
        [orgId, ruleId],
      )
    ).rows;
  }

  async function cpuRule(over: Partial<Parameters<typeof createCustomAlertRule>[0]> = {}) {
    return createCustomAlertRule({
      orgId,
      name: "CPU over 50",
      kind: "metric",
      metric: "cpu_percent",
      operator: "gte",
      threshold: 50,
      sustainSeconds: 60,
      severity: "warning",
      channelIds: null,
      ...over,
    });
  }

  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();
    resetAlertCooldowns();
    resetSustainState();
    setAlertsPaused(false);
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const { org, user } = await createOrgAndAdmin({
      orgName: "Custom Rules",
      adminName: "Admin",
      email: "cr@example.com",
      password: "CorrectHorse1",
    });
    orgId = org.id;
    userId = user.id;
    await upsertAlertChannel({ orgId, kind: "slack", config: { url: "https://hooks.example/slack" } });
    const reg = await registerAgentPersistent({ token: "test-token", hostname: "busy", version: "1" });
    if (!reg.ok) throw new Error("register failed");
    agentId = reg.agent.id;
    await setAlertSustainSeconds(orgId, 120);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setAlertsPaused(false);
  });

  it("fires only after its own sustain window and auto-recovers", async () => {
    await ingestCpuAt(0, 10); // creates built-in rules
    const rule = await cpuRule();
    await ingestCpuAt(10, 60);
    await ingestCpuAt(50, 60); // 40s into the breach, window is 60s
    expect(await ruleEvents(rule.id)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    await ingestCpuAt(75, 60); // 65s: fires
    const events = await ruleEvents(rule.id);
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe("open");
    expect(events[0].severity).toBe("warning");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await ingestCpuAt(90, 20); // healthy: resolves and sends a recovery
    expect((await ruleEvents(rule.id))[0].status).toBe("resolved");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses critical severity from the rule", async () => {
    await ingestCpuAt(0, 10);
    const rule = await cpuRule({ sustainSeconds: 0, severity: "critical" });
    await ingestCpuAt(10, 60);
    expect((await ruleEvents(rule.id))[0].severity).toBe("critical");
  });

  it("does not notify while the alert is muted", async () => {
    await ingestCpuAt(0, 10);
    const rule = await cpuRule({ sustainSeconds: 0 });
    await ingestCpuAt(10, 60);
    const [ev] = await ruleEvents(rule.id);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await muteAlertEvent({ orgId, eventId: ev.id, minutes: 60, now: new Date(T0 + 11_000) });
    resetAlertCooldowns();
    await ingestCpuAt(20, 60);
    expect(await ruleEvents(rule.id)).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("suppresses a warning rule during quiet hours but still records the event", async () => {
    await upsertNotificationPrefs({
      userId,
      orgId,
      quietHoursEnabled: true,
      quietStart: "00:00",
      quietEnd: "23:59",
      timezone: "UTC",
    });
    await ingestCpuAt(0, 10);
    const rule = await cpuRule({ sustainSeconds: 0, severity: "warning" });
    await ingestCpuAt(10, 60);
    expect(await ruleEvents(rule.id)).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fires nothing while alerts are paused", async () => {
    await ingestCpuAt(0, 10);
    const rule = await cpuRule({ sustainSeconds: 0 });
    setAlertsPaused(true);
    await ingestCpuAt(10, 60);
    expect(await ruleEvents(rule.id)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("notifies only the channels the rule selects", async () => {
    const discord = await upsertAlertChannel({ orgId, kind: "discord", config: { url: "https://hooks.example/discord" } });
    await ingestCpuAt(0, 10);
    await cpuRule({ sustainSeconds: 0, channelIds: [discord.id] });
    await ingestCpuAt(10, 60);
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("hooks.example/discord"))).toBe(true);
    expect(urls.some((u) => u.includes("hooks.example/slack"))).toBe(false);
  });

  it("a disabled rule does not fire", async () => {
    await ingestCpuAt(0, 10);
    const rule = await cpuRule({ sustainSeconds: 0 });
    await updateCustomAlertRule({ orgId, ruleId: rule.id, enabled: false });
    await ingestCpuAt(10, 60);
    expect(await ruleEvents(rule.id)).toEqual([]);
  });

  it("leaves built-in rules, ids and fingerprints unchanged", async () => {
    await ingestCpuAt(0, 10);
    const custom = await cpuRule({ sustainSeconds: 0 });
    const builtinBefore = (await listAlertRules(orgId)).filter((r) => r.metric === "cpu_percent" && r.id !== custom.id);
    expect(builtinBefore).toHaveLength(1);
    await ingestCpuAt(10, 99); // red for the built-in High CPU after the 120s org window
    await ingestCpuAt(140, 99);
    const builtin = builtinBefore[0];
    expect(builtin.name).toBe("High CPU");
    const events = await ruleEvents(builtin.id);
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].fingerprint).toBe(
      alertFingerprint({ orgId, ruleOrSource: builtin.id, agentOrAlarmId: agentId, metricOrName: "cpu_percent" }),
    );
    // Creating a custom rule first must not stop the built-ins from being seeded.
    const after = await listAlertRules(orgId);
    expect(after.filter((r) => r.metric === "cpu_percent" && (r.kind ?? "builtin") === "builtin")).toHaveLength(1);
  });

  it("seeds built-in rules even when a custom rule on the same metric exists first", async () => {
    const custom = await cpuRule();
    await ingestCpuAt(0, 10);
    const rules = await listAlertRules(orgId);
    expect(rules.some((r) => r.metric === "cpu_percent" && r.id !== custom.id && (r.kind ?? "builtin") === "builtin")).toBe(true);
  });

  it("is org scoped", async () => {
    const other = await createOrgAndAdmin({
      orgName: "Other",
      adminName: "B",
      email: "b@example.com",
      password: "CorrectHorse1",
    });
    const rule = await cpuRule();
    expect((await listAlertRules(other.org.id)).some((r) => r.id === rule.id)).toBe(false);
    expect(await updateCustomAlertRule({ orgId: other.org.id, ruleId: rule.id, name: "hijack" })).toBeNull();
    expect(await deleteCustomAlertRule({ orgId: other.org.id, ruleId: rule.id })).toBe(false);
    expect(await deleteCustomAlertRule({ orgId, ruleId: rule.id })).toBe(true);
  });

  it("refuses to delete or rewrite a built-in rule", async () => {
    await ingestCpuAt(0, 10);
    const builtin = (await listAlertRules(orgId)).find((r) => r.metric === "cpu_percent")!;
    expect(await deleteCustomAlertRule({ orgId, ruleId: builtin.id })).toBe(false);
    expect(await updateCustomAlertRule({ orgId, ruleId: builtin.id, name: "x" })).toBeNull();
  });

  it("a log-pattern rule fires on matching lines only", async () => {
    const rule = await createCustomAlertRule({
      orgId,
      name: "Disk on fire",
      kind: "log",
      logPattern: "Disk On Fire",
      severity: "critical",
      channelIds: null,
    });
    const r = await ingestAgentLogs({
      agentId,
      lines: [
        { source: "app", line: "all good here" },
        { source: "app", line: "ERROR: disk on fire on /dev/sda1" },
      ],
    });
    expect(r.ok && r.alertsFired).toBe(1);
    await new Promise((res) => setImmediate(res));
    const events = await ruleEvents(rule.id);
    expect(events).toHaveLength(1);
    expect(events[0].severity).toBe("critical");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a log-pattern rule respects pause and mute", async () => {
    const rule = await createCustomAlertRule({
      orgId, name: "boom", kind: "log", logPattern: "boom", severity: "critical", channelIds: null,
    });
    setAlertsPaused(true);
    await ingestAgentLogs({ agentId, lines: [{ source: "a", line: "boom" }] });
    expect(await ruleEvents(rule.id)).toEqual([]);
    setAlertsPaused(false);
    await ingestAgentLogs({ agentId, lines: [{ source: "a", line: "boom" }] });
    const [ev] = await ruleEvents(rule.id);
    await muteAlertEvent({ orgId, eventId: ev.id, minutes: 60 });
    resetAlertCooldowns();
    await ingestAgentLogs({ agentId, lines: [{ source: "a", line: "boom" }] });
    expect(await ruleEvents(rule.id)).toHaveLength(1);
  });
});
