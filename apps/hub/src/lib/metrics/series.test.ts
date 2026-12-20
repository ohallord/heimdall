import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { mkOrgAgent } from "@/lib/rollups/test-helpers";
import { ingestAgentMetrics } from "./ingest";
import { resetPurgeCooldowns, maybePurgeOrgMetrics } from "./retention";
import { isKnownSeries, seriesFromInput, seriesRetentionDays, listSeriesNames } from "./series";
import { querySeriesHistory } from "./series-history";
import { runOrgRollups } from "@/lib/rollups";

const DAY = 86_400_000;
const base = { cpuPercent: 10, memPercent: 20 };

describe("seriesFromInput", () => {
  it("returns nothing for a legacy payload", () => {
    const r = seriesFromInput(base);
    expect(r.gauges).toEqual([]);
    expect(r.counters).toEqual([]);
  });
  it("maps every optional signal to one series key", () => {
    const r = seriesFromInput({
      ...base,
      net: [{ iface: "eth0", rxBytes: 1, txBytes: 2 }],
      diskIO: [{ device: "sda", readBytes: 3, writeBytes: 4, readOps: 0, writeOps: 0 }],
      swapUsedBytes: 5,
      swapTotalBytes: 10,
      uptimeSeconds: 99,
      processCount: 7,
      tcpConnections: { established: 1, listen: 2, timeWait: 3 },
      temperatures: [{ sensor: "cpu", celsius: 51.5 }],
      containers: [
        { id: "a", name: "web", image: "i", state: "running", status: "", restartCount: 0, cpuPercent: 12, memUsageBytes: 100 },
      ],
    });
    expect(r.counters.map((c) => c.series).sort()).toEqual([
      "disk_read:sda", "disk_write:sda", "net_rx:eth0", "net_tx:eth0",
    ]);
    const g = Object.fromEntries(r.gauges.map((x) => [x.series, x.value]));
    expect(g).toMatchObject({
      swap_used: 5, uptime: 99, proc_count: 7,
      tcp_established: 1, tcp_listen: 2, tcp_time_wait: 3,
      "temp:cpu": 51.5, "ctr_cpu:web": 12, "ctr_mem:web": 100,
    });
  });
  it("maps gpu samples to gpu_* gauge series by uuid or index", () => {
    const r = seriesFromInput({
      ...base,
      gpus: [
        {
          index: 0,
          uuid: "GPU-abc",
          utilPercent: 12,
          memUsedBytes: 100,
          memTotalBytes: 200,
          temperatureC: 55,
          powerW: 80,
        },
        { index: 1, utilPercent: 5, memUsedBytes: 10, memTotalBytes: 20, temperatureC: 40, powerW: 9 },
      ],
    });
    const g = Object.fromEntries(r.gauges.map((x) => [x.series, x.value]));
    expect(g).toMatchObject({
      "gpu_util:GPU-abc": 12,
      "gpu_mem_used:GPU-abc": 100,
      "gpu_mem_total:GPU-abc": 200,
      "gpu_temp:GPU-abc": 55,
      "gpu_power:GPU-abc": 80,
      "gpu_util:1": 5,
    });
    for (const k of Object.keys(g)) {
      if (k.startsWith("gpu_")) expect(isKnownSeries(k)).toBe(true);
    }
    expect(seriesRetentionDays("gpu_util:GPU-abc", 60)).toBe(60);
  });
  it("writes no gpu series when gpus omitted", () => {
    expect(seriesFromInput(base).gauges.filter((x) => x.series.startsWith("gpu_"))).toEqual([]);
  });
  it("ignores malformed entries", () => {
    const r = seriesFromInput({
      ...base,
      net: [{ iface: "", rxBytes: 1, txBytes: 1 }, null as never, { iface: "x", rxBytes: "a" as never, txBytes: 1 }],
      temperatures: [{ sensor: "s", celsius: Number.NaN }],
      processCount: -1,
    });
    expect(r.counters.map((c) => c.series)).toEqual(["net_tx:x"]);
    expect(r.gauges).toEqual([]);
  });
});

describe("seriesRetentionDays", () => {
  it("is 14 days for disk I/O and container series, org retention otherwise", () => {
    expect(seriesRetentionDays("disk_read:sda", 60)).toBe(14);
    expect(seriesRetentionDays("disk_write:sda", 60)).toBe(14);
    expect(seriesRetentionDays("ctr_cpu:web", 60)).toBe(14);
    expect(seriesRetentionDays("ctr_mem:web", 60)).toBe(14);
    expect(seriesRetentionDays("net_rx:eth0", 60)).toBe(60);
    expect(seriesRetentionDays("swap_used", 45)).toBe(45);
    expect(seriesRetentionDays("ctr_cpu:web", 10)).toBe(10);
  });
});

describe("series storage", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();
    resetPurgeCooldowns();
  });

  it("still accepts an old payload and stores no series", async () => {
    const { agentId } = await mkOrgAgent("old");
    const r = await ingestAgentMetrics({ agentId, ...base });
    expect(r.ok).toBe(true);
    const db = await getDb();
    const n = await db.query(`SELECT 1 FROM agent_series_points WHERE agent_id = $1`, [agentId]);
    expect(n.rows).toHaveLength(0);
  });

  it("stores rates from counters, drops resets, and keeps latest counter", async () => {
    const { agentId } = await mkOrgAgent("rates");
    const t = Date.now() - 60_000;
    const at = (s: number) => new Date(t + s * 1000).toISOString();
    const send = (s: number, rx: number) =>
      ingestAgentMetrics({
        agentId, ...base, collectedAt: at(s),
        net: [{ iface: "eth0", rxBytes: rx, txBytes: rx }],
        swapUsedBytes: 42,
      });
    await send(0, 1000);
    await send(10, 3000); // 200 B/s
    await send(20, 50); // reset: discarded
    await send(30, 1050); // 100 B/s
    const db = await getDb();
    const rows = await db.query<{ value: number }>(
      `SELECT value FROM agent_series_points WHERE agent_id = $1 AND series = 'net_rx:eth0' ORDER BY collected_at`,
      [agentId],
    );
    expect(rows.rows.map((r) => Number(r.value))).toEqual([200, 100]);
    const swap = await db.query(`SELECT 1 FROM agent_series_points WHERE agent_id = $1 AND series = 'swap_used'`, [agentId]);
    expect(swap.rows).toHaveLength(4);
  });

  it("read API: absent series has no points, present series has points", async () => {
    const { orgId, agentId } = await mkOrgAgent("read");
    await ingestAgentMetrics({ agentId, ...base, uptimeSeconds: 500, collectedAt: new Date(Date.now() - 60_000).toISOString() });
    const from = new Date(Date.now() - 3600_000);
    const to = new Date();
    const present = await querySeriesHistory({ orgId, agentId, series: "uptime", from, to });
    const absent = await querySeriesHistory({ orgId, agentId, series: "temp:nope", from, to });
    if ("error" in present || "error" in absent) throw new Error("unexpected error");
    expect(present.points.map((p) => p.v)).toEqual([500]);
    expect(absent.points).toEqual([]);
    expect(await listSeriesNames(agentId, from)).toEqual(["uptime"]);
  });

  it("rejects a series name that is not a known key", async () => {
    const { orgId, agentId } = await mkOrgAgent("bad");
    const r = await querySeriesHistory({ orgId, agentId, series: "bogus", from: new Date(Date.now() - 1000), to: new Date() });
    expect(r).toMatchObject({ status: 400 });
  });

  it("retention: 14d series purged at 15d, 60d series kept", async () => {
    const { orgId, agentId } = await mkOrgAgent("ret");
    const db = await getDb();
    const ts = new Date(Date.now() - 15 * DAY).toISOString();
    for (const s of ["disk_read:sda", "ctr_cpu:web", "net_rx:eth0", "swap_used"]) {
      await db.query(
        `INSERT INTO agent_series_points (org_id, agent_id, series, collected_at, value) VALUES ($1,$2,$3,$4,1)`,
        [orgId, agentId, s, ts],
      );
    }
    process.env.HEIMDALL_DISABLE_ROLLUP_JOB = "1";
    try {
      await maybePurgeOrgMetrics(orgId);
    } finally {
      delete process.env.HEIMDALL_DISABLE_ROLLUP_JOB;
    }
    const left = await db.query<{ series: string }>(`SELECT series FROM agent_series_points WHERE agent_id = $1 ORDER BY series`, [agentId]);
    expect(left.rows.map((r) => r.series)).toEqual(["net_rx:eth0", "swap_used"]);
  });

  it("retention: 61d old 60d series is purged", async () => {
    const { orgId, agentId } = await mkOrgAgent("ret2");
    const db = await getDb();
    await db.query(
      `INSERT INTO agent_series_points (org_id, agent_id, series, collected_at, value) VALUES ($1,$2,'net_rx:eth0',$3,1)`,
      [orgId, agentId, new Date(Date.now() - 61 * DAY).toISOString()],
    );
    process.env.HEIMDALL_DISABLE_ROLLUP_JOB = "1";
    try {
      await maybePurgeOrgMetrics(orgId);
    } finally {
      delete process.env.HEIMDALL_DISABLE_ROLLUP_JOB;
    }
    const left = await db.query(`SELECT 1 FROM agent_series_points WHERE agent_id = $1`, [agentId]);
    expect(left.rows).toHaveLength(0);
  });

  it("rollups: hourly rows are built and purge waits for them", async () => {
    const { orgId, agentId } = await mkOrgAgent("roll");
    const db = await getDb();
    const hour = Math.floor((Date.now() - 20 * DAY) / 3600_000) * 3600_000;
    for (const [i, v] of [10, 30].entries()) {
      await db.query(
        `INSERT INTO agent_series_points (org_id, agent_id, series, collected_at, value) VALUES ($1,$2,'net_rx:eth0',$3,$4)`,
        [orgId, agentId, new Date(hour + i * 60_000).toISOString(), v],
      );
    }
    await runOrgRollups(orgId, { maxHours: 24 * 30 });
    const h = await db.query<{ n: number; avg: number; min: number; max: number }>(
      `SELECT n, avg, min, max FROM agent_series_hourly WHERE agent_id = $1`,
      [agentId],
    );
    expect(h.rows.map((r) => [Number(r.n), Number(r.avg), Number(r.min), Number(r.max)])).toEqual([[2, 20, 10, 30]]);
    // 7d chart reads the hourly rollup for rolled-up hours.
    const res = await querySeriesHistory({
      orgId, agentId, series: "net_rx:eth0",
      from: new Date(hour - 2 * DAY), to: new Date(hour + 3600_000 * 2),
    });
    if ("error" in res) throw new Error(res.error);
    expect(res.points.map((p) => p.v)).toEqual([20]);
  });
});
