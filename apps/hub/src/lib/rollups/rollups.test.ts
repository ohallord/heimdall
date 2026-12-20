import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { newId } from "@/lib/ids";
import { getHighWater, runOrgRollups } from "./index";
import { addAgentSample, addOtelPoint, mkOrgAgent } from "./test-helpers";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// 2026-03-10 05:30 UTC: hour 05 and day 03-10 are incomplete.
const NOW = Date.parse("2026-03-10T05:30:00Z");
const H = (iso: string) => new Date(Date.parse(iso));

describe("rollups", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_DISABLE_ROLLUP_JOB;
    resetDbForTests();
  });

  it("rolls up complete hours of host samples only, idempotently", async () => {
    const { orgId, agentId } = await mkOrgAgent("a1");
    for (const [t, cpu] of [
      ["2026-03-10T03:05:00Z", 10],
      ["2026-03-10T03:25:00Z", 20],
      ["2026-03-10T03:45:00Z", 60],
      ["2026-03-10T05:10:00Z", 99], // current, incomplete hour
    ] as const) {
      await addAgentSample(orgId, agentId, H(t), { cpu });
    }
    await runOrgRollups(orgId, { now: NOW });
    await runOrgRollups(orgId, { now: NOW });
    const db = await getDb();
    const rows = await db.query<Record<string, unknown>>(
      `SELECT hour, n, cpu_min, cpu_avg, cpu_max, cpu_p95 FROM agent_metric_hourly WHERE agent_id = $1`,
      [agentId],
    );
    expect(rows.rows).toHaveLength(1);
    const r = rows.rows[0];
    expect(new Date(r.hour as string).toISOString()).toBe("2026-03-10T03:00:00.000Z");
    expect(Number(r.n)).toBe(3);
    expect(Number(r.cpu_min)).toBe(10);
    expect(Number(r.cpu_max)).toBe(60);
    expect(Number(r.cpu_avg)).toBeCloseTo(30);
    expect(Number(r.cpu_p95)).toBeCloseTo(56);
    const hw = await getHighWater(orgId, "agent_metric");
    expect(hw?.toISOString()).toBe("2026-03-10T05:00:00.000Z");
  });

  it("is bounded per run and converges over several runs", async () => {
    const { orgId, agentId } = await mkOrgAgent("a2");
    for (let d = 0; d < 3; d++) {
      await addAgentSample(orgId, agentId, new Date(Date.parse("2026-03-05T02:10:00Z") + d * DAY), { cpu: d });
    }
    const first = await runOrgRollups(orgId, { now: NOW, maxHours: 24 });
    expect(first.agent_metric.hours).toBe(24);
    expect((await getHighWater(orgId, "agent_metric"))?.toISOString()).toBe("2026-03-06T02:00:00.000Z");
    const db = await getDb();
    let n = await db.query(`SELECT 1 FROM agent_metric_hourly`);
    expect(n.rows.length).toBe(1);
    for (let i = 0; i < 6; i++) await runOrgRollups(orgId, { now: NOW, maxHours: 24 });
    n = await db.query(`SELECT 1 FROM agent_metric_hourly`);
    expect(n.rows.length).toBe(3);
    expect((await getHighWater(orgId, "agent_metric"))?.toISOString()).toBe("2026-03-10T05:00:00.000Z");
  });

  it("extracts per-mount hourly usage from disks_json", async () => {
    const { orgId, agentId } = await mkOrgAgent("a3");
    await addAgentSample(orgId, agentId, H("2026-03-10T01:10:00Z"), {
      cpu: 1,
      disks: [
        { mountPoint: "/", usedPercent: 40 },
        { mountPoint: "/data", usedPercent: 70 },
      ],
    });
    await addAgentSample(orgId, agentId, H("2026-03-10T01:40:00Z"), {
      cpu: 1,
      disks: [{ mountPoint: "/", usedPercent: 50 }],
    });
    await runOrgRollups(orgId, { now: NOW });
    const db = await getDb();
    const rows = await db.query<Record<string, unknown>>(
      `SELECT mount, n, used_pct_min, used_pct_avg, used_pct_max FROM agent_mount_hourly ORDER BY mount`,
    );
    expect(rows.rows.map((r) => [r.mount, Number(r.n), Number(r.used_pct_avg)])).toEqual([
      ["/", 2, 45],
      ["/data", 1, 70],
    ]);
    expect(Number(rows.rows[0].used_pct_min)).toBe(40);
    expect(Number(rows.rows[0].used_pct_max)).toBe(50);
  });

  it("rolls up OTel metrics per series, keying attributes and null hosts", async () => {
    const { orgId } = await mkOrgAgent("a4");
    const t = (m: number) => new Date(Date.parse("2026-03-10T02:00:00Z") + m * 60_000);
    await addOtelPoint(orgId, t(1), { value: 1, attrs: '{"mount":"/"}' });
    await addOtelPoint(orgId, t(2), { value: 5, attrs: '{"mount":"/"}' });
    await addOtelPoint(orgId, t(3), { value: 9, attrs: '{"mount":"/data"}' });
    await addOtelPoint(orgId, t(4), { value: 2, host: null, service: null });
    await runOrgRollups(orgId, { now: NOW });
    const db = await getDb();
    const rows = await db.query<Record<string, unknown>>(
      `SELECT resource_host, attributes_json, n, min, avg, max, sum FROM otel_metric_hourly
       ORDER BY attributes_json, resource_host`,
    );
    expect(rows.rows).toHaveLength(3);
    const root = rows.rows.find((r) => r.attributes_json === '{"mount":"/"}')!;
    expect([Number(root.n), Number(root.min), Number(root.avg), Number(root.max), Number(root.sum)]).toEqual([2, 1, 3, 5, 6]);
    expect(rows.rows.some((r) => r.resource_host === "")).toBe(true);
  });

  it("rolls up weighted span daily stats and log daily counts for complete days", async () => {
    const { orgId, agentId } = await mkOrgAgent("a5");
    const db = await getDb();
    const spans: Array<[string, string, number, number]> = [
      ["ok", "2026-03-08T10:00:00Z", 10, 1],
      ["ok", "2026-03-08T11:00:00Z", 20, 9], // weight 9: stands for 9 spans
      ["error", "2026-03-08T12:00:00Z", 500, 1],
      ["ok", "2026-03-10T01:00:00Z", 5, 1], // today: incomplete
    ];
    let i = 0;
    for (const [status, at, dur, w] of spans) {
      i++;
      await db.query(
        `INSERT INTO otel_spans (id, org_id, trace_id, span_id, service_name, name, kind, status_code, start_at, duration_ms, sample_weight)
         VALUES ($1,$2,$3,$4,'api','GET /','server',$5,$6,$7,$8)`,
        [newId("spn"), orgId, `t${i}`, `s${i}`, status, at, dur, w],
      );
    }
    for (const [at, sev] of [
      ["2026-03-09T01:00:00Z", "critical"],
      ["2026-03-09T02:00:00Z", "critical"],
      ["2026-03-09T03:00:00Z", null],
      ["2026-03-10T03:00:00Z", null],
    ] as const) {
      await db.query(
        `INSERT INTO log_events (id, org_id, agent_id, source, line, observed_at, severity)
         VALUES ($1,$2,$3,'syslog','x',$4,$5)`,
        [newId("log"), orgId, agentId, at, sev],
      );
    }
    await runOrgRollups(orgId, { now: NOW, maxHours: 24 * 7 });
    const sd = await db.query<Record<string, unknown>>(
      `SELECT service, day, weighted_count, weighted_errors, p50_ms, p95_ms FROM otel_span_daily`,
    );
    expect(sd.rows).toHaveLength(1);
    expect(Number(sd.rows[0].weighted_count)).toBe(11);
    expect(Number(sd.rows[0].weighted_errors)).toBe(1);
    expect(Number(sd.rows[0].p50_ms)).toBe(20);
    expect(Number(sd.rows[0].p95_ms)).toBe(500);
    const ld = await db.query<Record<string, unknown>>(
      `SELECT severity, count FROM log_daily ORDER BY severity`,
    );
    expect(ld.rows.map((r) => [r.severity, Number(r.count)])).toEqual([
      ["", 1],
      ["critical", 2],
    ]);
  });

  it("does nothing when HEIMDALL_DISABLE_ROLLUP_JOB=1", async () => {
    const { orgId, agentId } = await mkOrgAgent("a6");
    await addAgentSample(orgId, agentId, H("2026-03-10T01:10:00Z"), { cpu: 1 });
    process.env.HEIMDALL_DISABLE_ROLLUP_JOB = "1";
    const res = await runOrgRollups(orgId, { now: NOW });
    expect(res).toEqual({});
    const db = await getDb();
    expect((await db.query(`SELECT 1 FROM agent_metric_hourly`)).rows).toHaveLength(0);
  });
});
