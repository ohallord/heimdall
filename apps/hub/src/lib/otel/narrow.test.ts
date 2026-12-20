import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { runOrgRollups } from "@/lib/rollups";
import { mkOrgAgent } from "@/lib/rollups/test-helpers";
import {
  cleanupOrphanOtelSeries,
  dropExpiredOtelPartitions,
  ensureOtelPartitions,
  listOtelDayPartitions,
  narrowWriteEnabled,
  partitionNameForDay,
  purgeOtelPointsForOrg,
  resetNarrowCaches,
  seriesKey,
  writeOtelPoints,
  type NarrowPoint,
} from "./narrow";

const DAY = 86_400_000;
const NOW = Date.parse("2026-06-01T12:30:00Z");

function pt(over: Partial<NarrowPoint> & { at: number; value: number }): NarrowPoint {
  return {
    resourceService: "svc",
    resourceHost: "h1",
    agentId: null,
    metricName: "system.cpu.load",
    unit: null,
    attributes: {},
    collectedAt: new Date(over.at),
    ...over,
  };
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const db = await getDb();
  const r = await db.query<{ c: string }>(sql, params);
  return Number(r.rows[0].c);
}

describe("narrow otel metric schema", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_DISABLE_ROLLUP_JOB;
    delete process.env.HEIMDALL_OTEL_NARROW_WRITE;
    resetDbForTests();
    resetNarrowCaches();
  });

  it("narrowWriteEnabled is on by default and off only for 0", () => {
    expect(narrowWriteEnabled()).toBe(true);
    process.env.HEIMDALL_OTEL_NARROW_WRITE = "0";
    expect(narrowWriteEnabled()).toBe(false);
    process.env.HEIMDALL_OTEL_NARROW_WRITE = "1";
    expect(narrowWriteEnabled()).toBe(true);
  });

  it("seriesKey is stable, distinguishes null from empty and every identity field", () => {
    const base = pt({ at: NOW, value: 1, attributes: { a: "1" } });
    expect(seriesKey(base)).toBe(seriesKey({ ...base }));
    expect(seriesKey(base)).not.toBe(seriesKey({ ...base, resourceHost: null }));
    expect(seriesKey({ ...base, resourceHost: null })).not.toBe(seriesKey({ ...base, resourceHost: "" }));
    expect(seriesKey(base)).not.toBe(seriesKey({ ...base, unit: "1" }));
    expect(seriesKey(base)).not.toBe(seriesKey({ ...base, agentId: "agt_1" }));
    expect(seriesKey(base)).not.toBe(seriesKey({ ...base, attributes: { a: "2" } }));
  });

  it("ensureOtelPartitions creates today-1..+2, is idempotent and safe under concurrent calls", async () => {
    const made = await Promise.all([ensureOtelPartitions(NOW), ensureOtelPartitions(NOW), ensureOtelPartitions(NOW)]);
    expect(made.flat().length).toBeGreaterThanOrEqual(4);
    const parts = await listOtelDayPartitions();
    expect(parts.map((p) => p.name)).toEqual([
      "otel_metric_points_p20260531",
      "otel_metric_points_p20260601",
      "otel_metric_points_p20260602",
      "otel_metric_points_p20260603",
    ]);
    expect(await ensureOtelPartitions(NOW)).toEqual([]);
    expect(partitionNameForDay(Date.parse("2026-06-01T23:59:59Z"))).toBe("otel_metric_points_p20260601");
  });

  it("every day partition has exactly one index on (series_id, collected_at)", async () => {
    await ensureOtelPartitions(NOW);
    const db = await getDb();
    const idx = await db.query<{ tablename: string; indexdef: string }>(
      `SELECT tablename, indexdef FROM pg_indexes WHERE tablename LIKE 'otel_metric_points_p2026%'`,
    );
    expect(idx.rows).toHaveLength(4);
    for (const r of idx.rows) expect(r.indexdef).toContain("(series_id, collected_at)");
  });

  it("the default partition catches rows with no day partition, so an insert never fails", async () => {
    const { orgId } = await mkOrgAgent("n1");
    await ensureOtelPartitions(NOW);
    await writeOtelPoints(orgId, [pt({ at: NOW, value: 1 }), pt({ at: NOW - 400 * DAY, value: 2 }), pt({ at: NOW + 90 * DAY, value: 3 })]);
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points`)).toBe(3);
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points_default`)).toBe(2);
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points_p20260601`)).toBe(1);
  });

  it("works with no day partitions at all (everything lands in default)", async () => {
    const { orgId } = await mkOrgAgent("n2");
    await writeOtelPoints(orgId, [pt({ at: NOW, value: 1 })], { skipEnsure: true });
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points_default`)).toBe(1);
  });

  it("a partition cannot be created when the default partition already holds rows for that day (tolerated)", async () => {
    const { orgId } = await mkOrgAgent("n3");
    await writeOtelPoints(orgId, [pt({ at: NOW, value: 1 })], { skipEnsure: true });
    const made = await ensureOtelPartitions(NOW);
    expect(made).not.toContain("otel_metric_points_p20260601");
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points`)).toBe(1);
  });

  it("upserts series once per identity and reuses them (cache and DB)", async () => {
    const { orgId } = await mkOrgAgent("n4");
    await writeOtelPoints(orgId, [
      pt({ at: NOW, value: 1, attributes: { c: "a" } }),
      pt({ at: NOW + 1000, value: 2, attributes: { c: "a" } }),
      pt({ at: NOW, value: 3, attributes: { c: "b" } }),
    ]);
    expect(await count(`SELECT count(*) AS c FROM otel_metric_series`)).toBe(2);
    await writeOtelPoints(orgId, [pt({ at: NOW + 2000, value: 4, attributes: { c: "a" } })]);
    resetNarrowCaches(); // a fresh process finds the same series
    await writeOtelPoints(orgId, [pt({ at: NOW + 3000, value: 5, attributes: { c: "a" } })]);
    expect(await count(`SELECT count(*) AS c FROM otel_metric_series`)).toBe(2);
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points`)).toBe(5);
  });

  it("drops whole day partitions older than retention only when the rollup high-water covers them", async () => {
    const { orgId } = await mkOrgAgent("n5");
    const oldDay = NOW - 70 * DAY;
    await ensureOtelPartitions(oldDay);
    await ensureOtelPartitions(NOW);
    await writeOtelPoints(orgId, [pt({ at: oldDay, value: 1 }), pt({ at: NOW - DAY, value: 2 })], { skipEnsure: true });
    expect((await listOtelDayPartitions()).map((p) => p.name)).toContain("otel_metric_points_p20260323");

    // Not rolled up yet: nothing is dropped.
    expect(await dropExpiredOtelPartitions(NOW)).toEqual([]);
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points`)).toBe(2);

    await runOrgRollups(orgId, { now: NOW, maxHours: 24 * 90 });
    const dropped = await dropExpiredOtelPartitions(NOW);
    expect(dropped).toContain("otel_metric_points_p20260323");
    expect(dropped).not.toContain("otel_metric_points_p20260531");
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points`)).toBe(1);
    const db = await getDb();
    const gone = await db.query(`SELECT 1 FROM pg_class WHERE relname = 'otel_metric_points_p20260323'`);
    expect(gone.rows).toHaveLength(0);
    // The hourly rollup of the dropped day survives.
    expect(await count(`SELECT count(*) AS c FROM otel_metric_hourly WHERE org_id = $1`, [orgId])).toBe(2);
  });

  it("with the rollup job disabled, partitions are dropped on the plain retention cutoff", async () => {
    process.env.HEIMDALL_DISABLE_ROLLUP_JOB = "1";
    const { orgId } = await mkOrgAgent("n6");
    await ensureOtelPartitions(NOW - 70 * DAY);
    await writeOtelPoints(orgId, [pt({ at: NOW - 70 * DAY, value: 1 })], { skipEnsure: true });
    expect(await dropExpiredOtelPartitions(NOW)).toContain("otel_metric_points_p20260323");
  });

  it("an org that has no rollups yet blocks every partition drop (conservative)", async () => {
    const a = await mkOrgAgent("n7a");
    const b = await mkOrgAgent("n7b");
    await ensureOtelPartitions(NOW - 70 * DAY);
    await writeOtelPoints(a.orgId, [pt({ at: NOW - 70 * DAY, value: 1 })], { skipEnsure: true });
    await writeOtelPoints(b.orgId, [pt({ at: NOW - 70 * DAY, value: 1 })], { skipEnsure: true });
    await runOrgRollups(a.orgId, { now: NOW, maxHours: 24 * 90 });
    expect(await dropExpiredOtelPartitions(NOW)).toEqual([]);
  });

  it("deletes only inside the boundary partition and the default partition, per org", async () => {
    const { orgId } = await mkOrgAgent("n8");
    const cutoffDay = Date.parse("2026-04-02T00:00:00Z"); // NOW - 60d is 2026-04-02T12:30
    await ensureOtelPartitions(cutoffDay);
    await writeOtelPoints(
      orgId,
      [
        pt({ at: Date.parse("2026-04-02T03:00:00Z"), value: 1 }), // boundary partition, before cutoff
        pt({ at: Date.parse("2026-04-02T20:00:00Z"), value: 2 }), // boundary partition, after cutoff
        pt({ at: Date.parse("2026-04-03T03:00:00Z"), value: 3 }),
        pt({ at: NOW - 400 * DAY, value: 4 }), // default partition, old
      ],
      { skipEnsure: true },
    );
    await runOrgRollups(orgId, { now: NOW, maxHours: 24 * 500 });
    await purgeOtelPointsForOrg(orgId, new Date(NOW - 60 * DAY).toISOString());
    const db = await getDb();
    const left = await db.query<{ value: number }>(`SELECT value FROM otel_metric_points ORDER BY value`);
    expect(left.rows.map((r) => Number(r.value))).toEqual([2, 3]);
  });

  it("removes orphan series with no points and keeps series that still have points or are brand new", async () => {
    const { orgId } = await mkOrgAgent("n9");
    await writeOtelPoints(orgId, [
      pt({ at: NOW, value: 1, attributes: { k: "live" } }),
      pt({ at: NOW, value: 2, attributes: { k: "orphan" } }),
      pt({ at: NOW, value: 3, attributes: { k: "fresh" } }),
    ]);
    const db = await getDb();
    await db.query(`DELETE FROM otel_metric_points WHERE value IN (2, 3)`);
    await db.query(
      `UPDATE otel_metric_series SET created_at = $1 WHERE attributes_json NOT LIKE '%fresh%'`,
      [new Date(NOW - 5 * DAY).toISOString()],
    );
    const n = await cleanupOrphanOtelSeries(NOW);
    expect(n).toBe(1);
    const left = await db.query<{ attributes_json: string }>(`SELECT attributes_json FROM otel_metric_series ORDER BY 1`);
    expect(left.rows.map((r) => r.attributes_json).sort()).toEqual(['{"k":"fresh"}', '{"k":"live"}']);
  });
});
