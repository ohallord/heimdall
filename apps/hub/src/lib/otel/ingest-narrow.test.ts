import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { purgeAllOrgs, resetPurgeCooldowns } from "@/lib/metrics/retention";
import { mkOrgAgent } from "@/lib/rollups/test-helpers";
import { ingestOtlpMetrics, listOtelMetricSamples } from "./ingest";
import { ensureOtelPartitions, listOtelDayPartitions, partitionNameForDay, resetNarrowCaches } from "./narrow";

function body(nowMs: number, agentId?: string) {
  const t = String(BigInt(nowMs) * 1_000_000n);
  const res = [
    { key: "service.name", value: { stringValue: "api" } },
    { key: "host.name", value: { stringValue: "h1" } },
    ...(agentId ? [{ key: "heimdall.agent_id", value: { stringValue: agentId } }] : []),
  ];
  return {
    resourceMetrics: [
      {
        resource: { attributes: res },
        scopeMetrics: [
          {
            metrics: [
              { name: "http.server.request.rate", unit: "1/s", gauge: { dataPoints: [{ asDouble: 3, timeUnixNano: t }] } },
              {
                name: "http.server.requests",
                unit: "1",
                sum: {
                  dataPoints: [
                    { asInt: "5", timeUnixNano: t, attributes: [{ key: "code", value: { stringValue: "200" } }] },
                    { asInt: "6", timeUnixNano: t, attributes: [{ key: "code", value: { stringValue: "500" } }] },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

async function count(sql: string): Promise<number> {
  const db = await getDb();
  return Number((await db.query<{ c: string }>(sql)).rows[0].c);
}

describe("otel ingest writes the narrow tables", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_OTEL_NARROW_WRITE;
    delete process.env.HEIMDALL_DISABLE_ROLLUP_JOB;
    resetDbForTests();
    resetNarrowCaches();
    resetPurgeCooldowns();
  });

  it("by default: series + points, day partitions ensured, nothing in the legacy table", async () => {
    const { orgId } = await mkOrgAgent("i1");
    const now = Date.now();
    const r = await ingestOtlpMetrics({ orgId, body: body(now) });
    expect(r.accepted).toBe(3);
    expect(await count(`SELECT count(*) AS c FROM otel_metric_samples`)).toBe(0);
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points`)).toBe(3);
    expect(await count(`SELECT count(*) AS c FROM otel_metric_series`)).toBe(3);
    expect((await listOtelDayPartitions()).length).toBeGreaterThanOrEqual(4);
    // The points landed in a day partition, not the default one.
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points_default`)).toBe(0);

    await ingestOtlpMetrics({ orgId, body: body(now + 1000) });
    expect(await count(`SELECT count(*) AS c FROM otel_metric_series`)).toBe(3); // series reused
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points`)).toBe(6);

    const listed = await listOtelMetricSamples(orgId, { limit: 50 });
    expect(listed).toHaveLength(6);
    expect(listed[0].resource_service).toBe("api");
    expect(listed[0].resource_host).toBe("h1");
  });

  it("HEIMDALL_OTEL_NARROW_WRITE=0 writes the legacy table, readers still see everything", async () => {
    const { orgId } = await mkOrgAgent("i2");
    await ingestOtlpMetrics({ orgId, body: body(Date.now()) });
    process.env.HEIMDALL_OTEL_NARROW_WRITE = "0";
    await ingestOtlpMetrics({ orgId, body: body(Date.now() + 5000) });
    expect(await count(`SELECT count(*) AS c FROM otel_metric_samples`)).toBe(3);
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points`)).toBe(3);
    expect(await listOtelMetricSamples(orgId, { limit: 50 })).toHaveLength(6);
  });

  it("purgeAllOrgs drops expired day partitions after rollup and keeps recent points", async () => {
    const { orgId } = await mkOrgAgent("i3");
    const now = Date.now();
    await ensureOtelPartitions(now - 70 * 86_400_000);
    await ingestOtlpMetrics({ orgId, body: body(now - 70 * 86_400_000) });
    const oldPart = partitionNameForDay(now - 70 * 86_400_000);
    expect((await listOtelDayPartitions()).map((p) => p.name)).toContain(oldPart);
    await ingestOtlpMetrics({ orgId, body: body(now) });
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points`)).toBe(6);
    for (let i = 0; i < 80; i++) {
      resetPurgeCooldowns();
      await purgeAllOrgs(now);
    }
    expect(await count(`SELECT count(*) AS c FROM otel_metric_points`)).toBe(3);
    expect((await listOtelDayPartitions()).map((p) => p.name)).not.toContain(oldPart);
    // The old points survive as hourly rollups (the current, incomplete hour is not rolled yet).
    expect(await count(`SELECT count(*) AS c FROM otel_metric_hourly`)).toBe(3);
  });
});
