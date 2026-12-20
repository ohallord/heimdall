import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { runOrgRollups } from "@/lib/rollups";
import { addAgentSample, addOtelPoint, mkOrgAgent } from "@/lib/rollups/test-helpers";
import { maybePurgeOrgMetrics, purgeAllOrgs, resetPurgeCooldowns } from "./retention";
import { purgeOtelMetrics } from "@/lib/otel/ingest";

const DAY = 86_400_000;
const NOW = Date.parse("2026-06-01T12:30:00Z");

async function count(table: string): Promise<number> {
  const db = await getDb();
  const r = await db.query<{ c: string }>(`SELECT count(*) AS c FROM ${table}`);
  return Number(r.rows[0].c);
}

describe("purge is guarded by the rollup high-water mark", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_DISABLE_ROLLUP_JOB;
    resetDbForTests();
    resetPurgeCooldowns();
  });

  async function seed(tag: string) {
    const { orgId, agentId } = await mkOrgAgent(tag);
    const old = new Date(NOW - 70 * DAY); // older than the 60 day default
    await addAgentSample(orgId, agentId, old, { cpu: 5, disks: [{ mountPoint: "/", usedPercent: 40 }] });
    await addAgentSample(orgId, agentId, new Date(NOW - DAY), { cpu: 6 });
    await addOtelPoint(orgId, old, { value: 1 });
    await addOtelPoint(orgId, new Date(NOW - DAY), { value: 2 });
    return { orgId, agentId };
  }

  it("keeps raw rows that have not been rolled up yet, then purges them once rolled up", async () => {
    const { orgId } = await seed("g1");
    await maybePurgeOrgMetrics(orgId, NOW);
    await purgeOtelMetrics(orgId, NOW);
    expect(await count("agent_metric_samples")).toBe(2);
    expect(await count("otel_metric_samples")).toBe(2);

    // Catch up: 70 days of hourly history at 24h per run converges within ~72 runs; use a big chunk here.
    await runOrgRollups(orgId, { now: NOW, maxHours: 24 * 80 });
    resetPurgeCooldowns();
    await maybePurgeOrgMetrics(orgId, NOW);
    await purgeOtelMetrics(orgId, NOW);
    expect(await count("agent_metric_samples")).toBe(1);
    expect(await count("otel_metric_samples")).toBe(1);
    expect(await count("agent_metric_hourly")).toBe(2);
  });

  it("purgeAllOrgs rolls up before it purges, so old complete hours survive as rollups", async () => {
    const { orgId } = await seed("g2");
    // Default chunk is 24h per run; the 70 day backfill converges over repeated runs.
    for (let i = 0; i < 80; i++) {
      resetPurgeCooldowns();
      await purgeAllOrgs(NOW);
    }
    expect(await count("agent_metric_samples")).toBe(1);
    expect(await count("agent_metric_hourly")).toBe(2);
    expect(await count("agent_mount_hourly")).toBe(1);
    expect(await count("otel_metric_hourly")).toBe(2);
    void orgId;
  });

  it("with the rollup job disabled, purge behaves as before", async () => {
    const { orgId } = await seed("g3");
    process.env.HEIMDALL_DISABLE_ROLLUP_JOB = "1";
    await maybePurgeOrgMetrics(orgId, NOW);
    await purgeOtelMetrics(orgId, NOW);
    expect(await count("agent_metric_samples")).toBe(1);
    expect(await count("otel_metric_samples")).toBe(1);
    await purgeAllOrgs(NOW);
    expect(await count("agent_metric_hourly")).toBe(0);
  });

  it("purges rollup rows older than 400 days and keeps newer ones", async () => {
    const { orgId, agentId } = await mkOrgAgent("g4");
    const db = await getDb();
    for (const d of [401, 399]) {
      await db.query(
        `INSERT INTO agent_metric_hourly (org_id, agent_id, hour, n,
           cpu_min, cpu_avg, cpu_max, cpu_p95, mem_min, mem_avg, mem_max, mem_p95,
           load1_min, load1_avg, load1_max, load1_p95)
         VALUES ($1,$2,$3,1,1,1,1,1,1,1,1,1,1,1,1,1)`,
        [orgId, agentId, new Date(NOW - d * DAY).toISOString()],
      );
      await db.query(`INSERT INTO log_daily (org_id, day, source, severity, count) VALUES ($1,$2,'s','',1)`, [
        orgId,
        new Date(NOW - d * DAY).toISOString().slice(0, 10),
      ]);
    }
    await purgeAllOrgs(NOW);
    expect(await count("agent_metric_hourly")).toBe(1);
    expect(await count("log_daily")).toBe(1);
  });
});
