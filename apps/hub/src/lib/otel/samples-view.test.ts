import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { runOrgRollups, verifyRollups } from "@/lib/rollups";
import { addNarrowPoint, addOtelPoint, mkOrgAgent } from "@/lib/rollups/test-helpers";
import { listOtelMetricSamples } from "./ingest";
import { getServiceDetail, listServices } from "./services";
import { resetNarrowCaches } from "./narrow";

type Seed = { at: number; value: number; metric: string; service: string; attrs?: string; unit?: string | null };

const BASE = Date.parse("2026-06-01T10:00:00Z");
const MIN = 60_000;
const seed: Seed[] = [
  { at: BASE, value: 10, metric: "http.server.request.rate", service: "api", unit: "1/s" },
  { at: BASE + MIN, value: 2, metric: "http.server.request.errors", service: "api", unit: "1" },
  { at: BASE + 2 * MIN, value: 120, metric: "http.server.request.duration", service: "api", unit: "ms" },
  { at: BASE + 3 * MIN, value: 11, metric: "http.server.request.rate", service: "api", unit: "1/s" },
  { at: BASE + 4 * MIN, value: 7, metric: "http.server.requests", service: "web", attrs: '{"http.status_code":"500"}' },
  { at: BASE + 5 * MIN, value: 8, metric: "http.server.requests", service: "web", attrs: '{"http.status_code":"200"}' },
  { at: BASE + 6 * MIN, value: 0.5, metric: "system.cpu.load", service: "web" },
];

type Where = "legacy" | "narrow" | "both";

async function load(orgId: string, where: Where) {
  resetNarrowCaches();
  for (const [i, s] of seed.entries()) {
    const useLegacy = where === "legacy" || (where === "both" && i % 2 === 0);
    const args = { value: s.value, metric: s.metric, service: s.service, attrs: s.attrs, unit: s.unit ?? null };
    if (useLegacy) {
      await addOtelPoint(orgId, new Date(s.at), args);
    } else {
      await addNarrowPoint(orgId, new Date(s.at), args);
    }
  }
}

describe("otel_metric_samples_all view: readers see legacy and narrow rows identically", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_DISABLE_ROLLUP_JOB;
    resetDbForTests();
    resetNarrowCaches();
  });

  async function snapshot(where: Where) {
    const { orgId } = await mkOrgAgent(`v-${where}`);
    await load(orgId, where);
    const lookbackMs = Date.now() - BASE + 3_600_000;
    const strip = <T extends { id?: string }>(rows: T[]) =>
      rows.map((r) => {
        const copy: Partial<T> = { ...r };
        delete copy.id;
        return copy;
      });
    const samples = await listOtelMetricSamples(orgId, { limit: 50 });
    const byMetric = await listOtelMetricSamples(orgId, { metricName: "http.server.requests", limit: 50 });
    const services = await listServices(orgId, { lookbackMs });
    const api = await getServiceDetail(orgId, "api", { lookbackMs });
    return {
      samples: strip(samples).map((r) => ({ ...r, collected_at: new Date(r.collected_at).toISOString(), value: Number(r.value) })),
      byMetric: strip(byMetric).map((r) => ({ ...r, collected_at: new Date(r.collected_at).toISOString(), value: Number(r.value) })),
      services: services.map((s) => ({ ...s, lastSeen: new Date(s.lastSeen).toISOString() })),
      api: {
        ...api,
        lastSeen: api.lastSeen ? new Date(api.lastSeen).toISOString() : null,
        recent: strip(api.recent).map((r) => ({ ...r, collected_at: new Date(r.collected_at).toISOString() })),
      },
    };
  }

  it("legacy-only, narrow-only and mixed data give identical results", async () => {
    const legacy = await snapshot("legacy");
    resetDbForTests();
    const narrow = await snapshot("narrow");
    resetDbForTests();
    const both = await snapshot("both");
    expect(legacy.samples).toHaveLength(7);
    expect(legacy.services.map((s) => s.service).sort()).toEqual(["api", "web"]);
    expect(narrow).toEqual(legacy);
    expect(both).toEqual(legacy);
  });

  it("the view exposes the legacy column shape and a synthetic id for narrow rows", async () => {
    const { orgId } = await mkOrgAgent("v-shape");
    await addNarrowPoint(orgId, new Date(BASE), { value: 1, metric: "m", attrs: '{"a":"b"}', unit: "ms" });
    const db = await getDb();
    const r = await db.query<Record<string, unknown>>(`SELECT * FROM otel_metric_samples_all WHERE org_id = $1`, [orgId]);
    expect(Object.keys(r.rows[0]).sort()).toEqual(
      ["agent_id", "attributes_json", "collected_at", "id", "metric_name", "org_id", "resource_host", "resource_service", "unit", "value"].sort(),
    );
    expect(String(r.rows[0].id)).toMatch(/^p\d+_\d+$/);
    expect(r.rows[0].attributes_json).toBe('{"a":"b"}');
  });

  it("rollups and verifyRollups cover narrow points, legacy rows and the mix in one hourly row", async () => {
    const { orgId } = await mkOrgAgent("v-roll");
    const now = Date.parse("2026-06-01T13:30:00Z");
    await addOtelPoint(orgId, new Date(BASE), { value: 2, metric: "m1" });
    await addNarrowPoint(orgId, new Date(BASE + 2 * MIN), { value: 4, metric: "m1" });
    await addNarrowPoint(orgId, new Date(BASE + 3 * MIN), { value: 9, metric: "m1" });
    await addNarrowPoint(orgId, new Date(BASE + 4 * MIN), { value: 5, metric: "m2" });
    await runOrgRollups(orgId, { now });
    const db = await getDb();
    const rows = await db.query<{ metric_name: string; n: number; avg: number; max: number }>(
      `SELECT metric_name, n, avg, max FROM otel_metric_hourly WHERE org_id = $1 ORDER BY metric_name`,
      [orgId],
    );
    expect(rows.rows.map((r) => [r.metric_name, Number(r.n), Number(r.avg), Number(r.max)])).toEqual([
      ["m1", 3, 5, 9],
      ["m2", 1, 5, 5],
    ]);
    const rep = await verifyRollups(orgId, { sample: 10 });
    expect(rep.mismatches).toEqual([]);
    expect(rep.checked).toBeGreaterThan(0);
    const t = await verifyRollups(orgId, { sample: 10 });
    expect(t.ok).toBe(true);
    await db.query(`UPDATE otel_metric_hourly SET max = 99`);
    expect((await verifyRollups(orgId, { sample: 10 })).ok).toBe(false);
  });
});
