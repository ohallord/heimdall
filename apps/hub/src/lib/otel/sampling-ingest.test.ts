import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin } from "@/lib/db/store";
import { setOtelSpanSampling } from "@/lib/metrics/retention";
import { getDropTotals30d } from "./ingest";
import { ingestOtlpTraces, listOperations, listTraceServices } from "./traces";

const NOW = Date.parse("2026-01-01T12:00:00Z");
const MIN = 60_000;

type S = {
  traceId: string;
  spanId: string;
  name: string;
  status?: "error";
  durMs: number;
  kind?: number;
};

function body(service: string, spans: S[]) {
  const startNs = (BigInt(NOW - 30 * MIN) * BigInt(1_000_000)).toString();
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: service } }] },
        scopeSpans: [
          {
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              parentSpanId: "",
              name: s.name,
              kind: s.kind ?? 2,
              startTimeUnixNano: startNs,
              endTimeUnixNano: (
                BigInt(startNs) + BigInt(Math.round(s.durMs * 1_000_000))
              ).toString(),
              status: s.status ? { code: 2 } : {},
            })),
          },
        ],
      },
    ],
  };
}

function tid(i: number, n: number): string {
  return Math.floor((i / n) * 0xffffffff).toString(16).padStart(8, "0") + (i + 1).toString(16).padStart(24, "0");
}
function sid(i: number): string {
  return i.toString(16).padStart(16, "0");
}

async function org() {
  const { org } = await createOrgAndAdmin({
    orgName: `Org ${Math.random()}`,
    adminName: "Admin",
    email: `s${Math.random().toString(36).slice(2)}@example.com`,
    password: "CorrectHorse1",
  });
  return org.id;
}

describe("span sampling at ingest", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();
  });

  it("drops self SQL and unsampled spans, keeps errors/slow, counts drops", async () => {
    const orgId = await org();
    const spans: S[] = [
      { traceId: tid(0, 100), spanId: sid(1), name: "GET /a", durMs: 5 }, // hash 0 -> kept w10
      { traceId: "ffffffff" + "0".repeat(24), spanId: sid(2), name: "GET /b", durMs: 5 }, // sampled out
      { traceId: "ffffffff" + "1".repeat(24), spanId: sid(3), name: "GET /c", durMs: 5, status: "error" },
      { traceId: "ffffffff" + "2".repeat(24), spanId: sid(4), name: "GET /d", durMs: 3000 },
    ];
    const self: S[] = [
      { traceId: tid(0, 100), spanId: sid(5), name: "SELECT agents", durMs: 1, kind: 3 },
      { traceId: tid(0, 100), spanId: sid(6), name: "INSERT log_events", durMs: 1, kind: 3 },
    ];
    const r1 = await ingestOtlpTraces({ orgId, body: body("checkout", spans) });
    const r2 = await ingestOtlpTraces({ orgId, body: body("heimdall", self) });
    expect(r1).toMatchObject({ accepted: 3, rejected: 0, sampledOut: 1 });
    expect(r2).toMatchObject({ accepted: 0, rejected: 0, sampledOut: 2 });

    const db = await getDb();
    const rows = await db.query<{ name: string; sample_weight: number }>(
      `SELECT name, sample_weight FROM otel_spans WHERE org_id = $1 ORDER BY name`,
      [orgId],
    );
    expect(rows.rows.map((r) => [r.name, Number(r.sample_weight)])).toEqual([
      ["GET /a", 10],
      ["GET /c", 1],
      ["GET /d", 1],
    ]);
    expect(await getDropTotals30d(orgId)).toEqual([
      { reason: "span_sampled", dropped: 1 },
      { reason: "span_self_sql", dropped: 2 },
    ]);
  });

  it("keeps everything when sampling is disabled", async () => {
    const orgId = await org();
    await setOtelSpanSampling(orgId, { enabled: false });
    const spans = Array.from({ length: 20 }, (_, i) => ({
      traceId: tid(i, 20),
      spanId: sid(i + 1),
      name: "GET /a",
      durMs: 5,
    }));
    const r = await ingestOtlpTraces({ orgId, body: body("heimdall", spans) });
    expect(r).toMatchObject({ accepted: 20, sampledOut: 0 });
    expect(await getDropTotals30d(orgId)).toEqual([]);
  });

  it("weight-corrected RED reproduces the true population", async () => {
    const orgId = await org();
    const N = 6000;
    const all: S[] = [];
    const durations: number[] = [];
    for (let i = 0; i < N; i++) {
      const err = i % 97 === 0;
      const slow = i % 211 === 5;
      const durMs = slow ? 2500 : 10 + (i % 40);
      durations.push(durMs);
      all.push({
        traceId: tid(i, N),
        spanId: sid(i + 1),
        name: i % 2 ? "GET /a" : "GET /b",
        durMs,
        status: err ? "error" : undefined,
      });
    }
    for (let i = 0; i < N; i += 500) {
      await ingestOtlpTraces({ orgId, body: body("api", all.slice(i, i + 500)) });
    }
    const db = await getDb();
    const stored = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM otel_spans WHERE org_id = $1`,
      [orgId],
    );
    expect(Number(stored.rows[0].n)).toBeLessThan(N * 0.2);

    const since = new Date(NOW - 60 * MIN);
    const [api] = await listTraceServices(orgId, { since, now: new Date(NOW) });
    expect(Math.abs(api.count - N) / N).toBeLessThan(0.02);
    expect(Number.isInteger(api.count)).toBe(true);

    const trueErrors = all.filter((s) => s.status).length;
    expect(Math.abs(api.errorPct - (trueErrors / N) * 100)).toBeLessThan(0.3);

    const sorted = [...durations].sort((a, b) => a - b);
    const trueP50 = sorted[Math.floor(0.5 * N)];
    const trueP95 = sorted[Math.floor(0.95 * N)];
    expect(Math.abs(api.p50Ms - trueP50) / trueP50).toBeLessThan(0.1);
    expect(Math.abs(api.p95Ms - trueP95) / trueP95).toBeLessThan(0.1);
    expect(api.ratePerMin).toBeCloseTo(api.count / 60, 6);

    const ops = await listOperations(orgId, "api", { since, now: new Date(NOW) });
    expect(ops.reduce((n, o) => n + o.count, 0)).toBeGreaterThan(N * 0.97);
  });
});
