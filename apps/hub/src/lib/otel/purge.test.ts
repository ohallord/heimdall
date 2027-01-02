import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { runOrgRollups } from "@/lib/rollups";
import { addOtelPoint, mkOrgAgent } from "@/lib/rollups/test-helpers";
import { resetPurgeCooldowns } from "@/lib/metrics/retention";
import { ingestOtlpMetrics, purgeOtelMetrics, resetOtelPurgeCooldowns } from "./ingest";

const DAY = 86_400_000;

const batch = () => ({
  resourceMetrics: [
    {
      resource: { attributes: [{ key: "service.name", value: { stringValue: "svc" } }] },
      scopeMetrics: [
        {
          metrics: [
            {
              name: "app.requests",
              gauge: { dataPoints: [{ timeUnixNano: `${Date.now()}000000`, asDouble: 1 }] },
            },
          ],
        },
      ],
    },
  ],
});

async function spyOnLegacyDeletes() {
  const db = await getDb();
  const spy = vi.spyOn(db, "query");
  return () => spy.mock.calls.filter(([sql]) => /DELETE FROM otel_metric_samples\b/.test(sql)).length;
}

async function legacyRows(): Promise<number> {
  const db = await getDb();
  const r = await db.query<{ c: string }>(`SELECT count(*) AS c FROM otel_metric_samples`);
  return Number(r.rows[0].c);
}

// Every metrics batch used to start its own full-table DELETE; they piled up and took every
// database connection, so agent reports timed out and the hub raised "Agent offline".
describe("otel metric retention purge", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_DISABLE_ROLLUP_JOB;
    vi.restoreAllMocks();
    resetDbForTests();
    resetPurgeCooldowns();
    resetOtelPurgeCooldowns();
  });

  it("runs at most one purge however many batches arrive", async () => {
    const { orgId } = await mkOrgAgent("p1");
    const deletes = await spyOnLegacyDeletes();
    await Promise.all(Array.from({ length: 10 }, () => ingestOtlpMetrics({ orgId, body: batch() })));
    await ingestOtlpMetrics({ orgId, body: batch() });
    await vi.waitFor(() => expect(deletes()).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 200));
    expect(deletes()).toBe(1);
  });

  it("deletes expired legacy rows in bounded batches", async () => {
    const { orgId } = await mkOrgAgent("p2");
    const now = Date.now();
    for (let i = 0; i < 25; i++) await addOtelPoint(orgId, new Date(now - 70 * DAY), { value: i });
    await addOtelPoint(orgId, new Date(now - DAY), { value: 99 });
    await runOrgRollups(orgId, { now, maxHours: 24 * 80 });
    const deletes = await spyOnLegacyDeletes();

    await purgeOtelMetrics(orgId, now, { batchSize: 10, maxBatches: 2 });
    expect(await legacyRows()).toBe(6);
    expect(deletes()).toBe(2);

    await purgeOtelMetrics(orgId, now, { batchSize: 10, maxBatches: 2 });
    expect(await legacyRows()).toBe(1);
  });
});
