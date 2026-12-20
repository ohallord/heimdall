import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { runOrgRollups, verifyRollups } from "./index";
import { addAgentSample, addOtelPoint, mkOrgAgent } from "./test-helpers";

const NOW = Date.parse("2026-03-10T05:30:00Z");

describe("verifyRollups", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_DISABLE_ROLLUP_JOB;
    resetDbForTests();
  });

  async function seed(tag: string) {
    const { orgId, agentId } = await mkOrgAgent(tag);
    // raw starts at 01:xx so hour 02 and 03 are fully covered by raw
    for (const [t, cpu] of [
      ["2026-03-10T01:05:00Z", 1],
      ["2026-03-10T02:10:00Z", 10],
      ["2026-03-10T02:40:00Z", 30],
      ["2026-03-10T03:10:00Z", 50],
    ] as const) {
      await addAgentSample(orgId, agentId, new Date(t), {
        cpu,
        disks: [{ mountPoint: "/", usedPercent: cpu }],
      });
      await addOtelPoint(orgId, new Date(t), { value: cpu });
    }
    await runOrgRollups(orgId, { now: NOW });
    return { orgId, agentId };
  }

  it("passes on freshly rolled up data", async () => {
    const { orgId } = await seed("v1");
    const rep = await verifyRollups(orgId, { now: NOW });
    expect(rep.ok).toBe(true);
    expect(rep.mismatches).toEqual([]);
    expect(rep.checked).toBeGreaterThan(0);
  });

  it("reports a tampered rollup row", async () => {
    const { orgId } = await seed("v2");
    const db = await getDb();
    await db.query(`UPDATE agent_metric_hourly SET cpu_max = cpu_max + 40 WHERE org_id = $1`, [orgId]);
    await db.query(`UPDATE otel_metric_hourly SET n = n + 1 WHERE org_id = $1`, [orgId]);
    const rep = await verifyRollups(orgId, { now: NOW });
    expect(rep.ok).toBe(false);
    expect(rep.mismatches.map((m) => m.kind).sort()).toEqual(
      expect.arrayContaining(["agent_metric", "otel_metric"]),
    );
  });
});
