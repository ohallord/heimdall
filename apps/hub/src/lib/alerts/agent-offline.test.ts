import { beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => [] as { subject: string; kind?: string; message: string }[]);
vi.mock("@/lib/alerts/queue", () => ({
  enqueueAlert: (input: { payload: { subject: string; kind?: string; message: string } }) => {
    sent.push(input.payload);
  },
}));

import { resetAlertCooldowns } from "@/lib/alerts/cooldown";
import { setAlertsPaused } from "@/lib/alerts/pause";
import { getDb, resetDbForTests } from "@/lib/db/client";
import {
  createOrgAndAdmin,
  dismissAlertEventsBulk,
  heartbeatAgentPersistent,
  listAlertRules,
  registerAgentPersistent,
  revokeAgentPersistent,
} from "@/lib/db/store";
import { ensureHostMetricRules, ingestAgentMetrics } from "@/lib/metrics/ingest";
import { evaluateOfflineAgents } from "./agent-offline";

const MINUTE = 60_000;
/** A hub that has been up long enough to judge any silence in these tests. */
const LONG_AGO = new Date(0);

async function setup() {
  const { org } = await createOrgAndAdmin({
    orgName: "Offline Org",
    adminName: "Admin",
    email: "offline@example.com",
    password: "CorrectHorse1",
  });
  await ensureHostMetricRules(org.id);
  const registered = await registerAgentPersistent({ token: "test-token", hostname: "edge-01", version: "0.5.0" });
  if (!registered.ok) throw new Error(registered.error);
  return { orgId: org.id, agentId: registered.agent.id };
}

async function silentFor(agentId: string, minutes: number) {
  const db = await getDb();
  await db.query(`UPDATE agents SET last_seen_at = $2 WHERE id = $1`, [
    agentId,
    new Date(Date.now() - minutes * MINUTE).toISOString(),
  ]);
}

async function events(orgId: string) {
  const db = await getDb();
  return (
    await db.query<{ status: string; message: string }>(
      `SELECT status, message FROM alert_events WHERE org_id = $1 ORDER BY created_at ASC`,
      [orgId],
    )
  ).rows;
}

const run = (startedAt = LONG_AGO) => evaluateOfflineAgents(new Date(), { startedAt });

describe("agent offline alarm", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();
    resetAlertCooldowns();
    setAlertsPaused(false);
    sent.length = 0;
  });

  it("raises one alarm for a silent agent", async () => {
    const { orgId, agentId } = await setup();
    await silentFor(agentId, 4);
    await run();
    expect(await events(orgId)).toHaveLength(0);

    await silentFor(agentId, 6);
    await run();
    await run();
    const rows = await events(orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("open");
    expect(sent.map((p) => p.subject)).toEqual(["Agent offline on edge-01"]);
  });

  it("resolves and notifies when the agent heartbeats again", async () => {
    const { orgId, agentId } = await setup();
    await silentFor(agentId, 6);
    await run();
    await heartbeatAgentPersistent(agentId);
    await run();
    await run();
    expect((await events(orgId)).map((e) => e.status)).toEqual(["resolved"]);
    expect(sent.map((p) => p.kind ?? "alert")).toEqual(["alert", "recovery"]);
    expect(sent[1].message).toContain("reporting again");
  });

  it("resolves and notifies once when metrics arrive first", async () => {
    const { orgId, agentId } = await setup();
    await silentFor(agentId, 6);
    await run();
    await ingestAgentMetrics({ agentId, cpuPercent: 1, memPercent: 1, disks: [], mounts: [] });
    await run();
    expect((await events(orgId)).map((e) => e.status)).toEqual(["resolved"]);
    expect(sent.filter((p) => p.kind === "recovery")).toHaveLength(1);
    expect(sent[1].message).toContain("reporting again");
  });

  it("waits out the threshold after a hub restart without resolving open alarms", async () => {
    const { orgId, agentId } = await setup();
    await silentFor(agentId, 60);
    await run(new Date(Date.now() - MINUTE));
    expect(await events(orgId)).toHaveLength(0);

    await run();
    await run(new Date());
    expect((await events(orgId)).map((e) => e.status)).toEqual(["open"]);
  });

  it("stays quiet after the alarm is dismissed, until the next outage", async () => {
    const { orgId, agentId } = await setup();
    await silentFor(agentId, 6);
    await run();
    await dismissAlertEventsBulk({ orgId, dismissedBy: "admin", olderThanDays: 0 });
    await run();
    expect((await events(orgId)).map((e) => e.status)).toEqual(["dismissed"]);
  });

  it("closes the alarm without notifying when the agent is revoked", async () => {
    const { orgId, agentId } = await setup();
    await silentFor(agentId, 6);
    await run();
    await revokeAgentPersistent(agentId, orgId);
    await run();
    expect((await events(orgId)).map((e) => e.status)).toEqual(["resolved"]);
    expect(sent).toHaveLength(1);
  });

  it("does nothing while the rule is disabled or alerts are paused", async () => {
    const { orgId, agentId } = await setup();
    await silentFor(agentId, 6);
    setAlertsPaused(true);
    await run();
    setAlertsPaused(false);
    const db = await getDb();
    const rule = (await listAlertRules(orgId)).find((r) => r.metric === "agent_offline_minutes")!;
    await db.query(`UPDATE alert_rules SET enabled = FALSE WHERE id = $1`, [rule.id]);
    await run();
    expect(await events(orgId)).toHaveLength(0);
  });
});
