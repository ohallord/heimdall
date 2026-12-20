import type { SqlClient } from "@/lib/db/types";
import { getDb } from "@/lib/db/client";
import type { ContainerMetric, K8sClusterMetric } from "@/lib/db/types";
import { counterRate } from "./rates";
import { k8sSeriesFromSummary } from "./k8s-series";

/**
 * Phase 38 tier 2: extra host signals stored as one narrow series per signal
 * (agent_series_points). Series keys:
 *   net_rx:<iface> net_tx:<iface> disk_read:<dev> disk_write:<dev>   bytes/s (rates from counters)
 *   k8s_node_{cpu,mem,pods}:<node> k8s_ns_{cpu,mem}:<ns> k8s_pod_{cpu,mem}:<ns>/<pod> (millicores, bytes, count)
 *   swap_used (bytes) uptime (s) proc_count tcp_established tcp_listen tcp_time_wait
 *   temp:<sensor> (C) ctr_cpu:<name> (%) ctr_mem:<name> (bytes)
 *   gpu_util:<id> gpu_mem_used:<id> gpu_mem_total:<id> gpu_temp:<id> gpu_power:<id>
 */

export type NetMetric = { iface: string; rxBytes: number; txBytes: number };
export type DiskIOMetric = {
  device: string;
  readBytes: number;
  writeBytes: number;
  readOps?: number;
  writeOps?: number;
};
export type TempMetric = { sensor: string; celsius: number };
export type GPUMetric = {
  index?: number;
  uuid?: string;
  name?: string;
  utilPercent?: number;
  memUsedBytes?: number;
  memTotalBytes?: number;
  temperatureC?: number;
  powerW?: number;
};
export type TcpMetric = { established: number; listen: number; timeWait: number };

export type SeriesInput = {
  net?: NetMetric[];
  diskIO?: DiskIOMetric[];
  swapUsedBytes?: number;
  swapTotalBytes?: number;
  uptimeSeconds?: number;
  processCount?: number;
  tcpConnections?: TcpMetric;
  temperatures?: TempMetric[];
  /** Phase 38 tier 3: node, namespace and pod usage live under kubernetes. */
  kubernetes?: K8sClusterMetric | null;
  containers?: Array<
    Pick<ContainerMetric, "name" | "cpuPercent" | "memUsageBytes"> & { memUsedBytes?: number | null }
  >;
  gpus?: GPUMetric[];
};

export type SeriesPoint = { series: string; value: number };

const MAX_ENTRIES = 200;
const MAX_NAME = 128;

/** Series with the shorter window: disk I/O and per-container. Everything else follows org retention. */
export const SHORT_RETENTION_DAYS = 14;
export const SHORT_RETENTION_PREFIXES = ["disk_read", "disk_write", "ctr_cpu", "ctr_mem", "k8s_pod_cpu", "k8s_pod_mem"] as const;

const FIXED = new Set([
  "swap_used", "uptime", "proc_count", "tcp_established", "tcp_listen", "tcp_time_wait",
]);
const KEYED = new Set([
  "net_rx", "net_tx", "disk_read", "disk_write", "temp", "ctr_cpu", "ctr_mem",
  "k8s_node_cpu", "k8s_node_mem", "k8s_node_pods", "k8s_ns_cpu", "k8s_ns_mem", "k8s_pod_cpu", "k8s_pod_mem",
  "gpu_util", "gpu_mem_used", "gpu_mem_total", "gpu_temp", "gpu_power",
]);

export function isKnownSeries(name: string): boolean {
  if (name.length > MAX_NAME + 16) return false;
  if (FIXED.has(name)) return true;
  const i = name.indexOf(":");
  return i > 0 && i < name.length - 1 && KEYED.has(name.slice(0, i));
}

export function isShortRetentionSeries(name: string): boolean {
  const prefix = name.split(":", 1)[0];
  return (SHORT_RETENTION_PREFIXES as readonly string[]).includes(prefix);
}

export function seriesRetentionDays(series: string, orgDays: number): number {
  return isShortRetentionSeries(series) ? Math.min(orgDays, SHORT_RETENTION_DAYS) : orgDays;
}

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
const key = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" && v.length <= MAX_NAME ? v : null;
const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v.slice(0, MAX_ENTRIES) as T[]) : []);

/** Pull gauges (stored as-is) and cumulative counters (turned into rates later) out of a payload. */
export function seriesFromInput(input: SeriesInput): { gauges: SeriesPoint[]; counters: SeriesPoint[] } {
  const gauges: SeriesPoint[] = [];
  const counters: SeriesPoint[] = [];
  for (const n of list<NetMetric>(input.net)) {
    const iface = key(n?.iface);
    if (!iface) continue;
    const rx = num(n.rxBytes);
    const tx = num(n.txBytes);
    if (rx != null && rx >= 0) counters.push({ series: `net_rx:${iface}`, value: rx });
    if (tx != null && tx >= 0) counters.push({ series: `net_tx:${iface}`, value: tx });
  }
  for (const d of list<DiskIOMetric>(input.diskIO)) {
    const dev = key(d?.device);
    if (!dev) continue;
    const r = num(d.readBytes);
    const w = num(d.writeBytes);
    if (r != null && r >= 0) counters.push({ series: `disk_read:${dev}`, value: r });
    if (w != null && w >= 0) counters.push({ series: `disk_write:${dev}`, value: w });
  }
  const gauge = (series: string, v: unknown, min = 0) => {
    const n = num(v);
    if (n != null && n >= min) gauges.push({ series, value: n });
  };
  gauge("swap_used", input.swapUsedBytes);
  gauge("uptime", input.uptimeSeconds);
  gauge("proc_count", input.processCount);
  if (input.tcpConnections && typeof input.tcpConnections === "object") {
    gauge("tcp_established", input.tcpConnections.established);
    gauge("tcp_listen", input.tcpConnections.listen);
    gauge("tcp_time_wait", input.tcpConnections.timeWait);
  }
  for (const t of list<TempMetric>(input.temperatures)) {
    const sensor = key(t?.sensor);
    if (sensor) gauge(`temp:${sensor}`, t.celsius, -273.15);
  }
  for (const c of list<NonNullable<SeriesInput["containers"]>[number]>(input.containers)) {
    const name = key(c?.name);
    if (!name) continue;
    gauge(`ctr_cpu:${name}`, c.cpuPercent);
    gauge(`ctr_mem:${name}`, c.memUsageBytes ?? c.memUsedBytes);
  }
  for (const g of list<GPUMetric>(input.gpus)) {
    const id = gpuSeriesID(g);
    if (!id) continue;
    gauge(`gpu_util:${id}`, g.utilPercent, 0);
    gauge(`gpu_mem_used:${id}`, g.memUsedBytes);
    gauge(`gpu_mem_total:${id}`, g.memTotalBytes);
    gauge(`gpu_temp:${id}`, g.temperatureC, -273.15);
    gauge(`gpu_power:${id}`, g.powerW, 0);
  }
  gauges.push(...k8sSeriesFromSummary(input.kubernetes));
  return { gauges, counters };
}

function gpuSeriesID(g: GPUMetric): string | null {
  const uuid = key(g?.uuid);
  if (uuid) return uuid;
  if (typeof g?.index === "number" && Number.isInteger(g.index) && g.index >= 0) {
    return String(g.index);
  }
  return null;
}

/** Store the optional signals of one sample. A payload without any of them writes nothing. */
export async function ingestSeries(
  db: SqlClient,
  orgId: string,
  agentId: string,
  collectedAtIso: string,
  input: SeriesInput,
): Promise<number> {
  const { gauges, counters } = seriesFromInput(input);
  const points = [...gauges];
  const tMs = new Date(collectedAtIso).getTime();

  if (counters.length > 0) {
    const names = counters.map((c) => c.series);
    const ph = names.map((_, i) => `$${i + 2}`).join(",");
    const prevRes = await db.query<{ series: string; collected_at: string; value: number }>(
      `SELECT series, collected_at, value FROM agent_series_counters
       WHERE agent_id = $1 AND series IN (${ph})`,
      [agentId, ...names],
    );
    const prev = new Map(prevRes.rows.map((r) => [r.series, r]));
    for (const c of counters) {
      const p = prev.get(c.series);
      const rate = counterRate(
        p ? { t: new Date(p.collected_at).getTime(), v: Number(p.value) } : null,
        { t: tMs, v: c.value },
      );
      if (rate != null) points.push({ series: c.series, value: rate });
      // Only move the stored counter forward in time (late samples must not rewind it).
      await db.query(
        `INSERT INTO agent_series_counters (agent_id, series, collected_at, value)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (agent_id, series) DO UPDATE SET
           collected_at = EXCLUDED.collected_at, value = EXCLUDED.value
         WHERE EXCLUDED.collected_at > agent_series_counters.collected_at`,
        [agentId, c.series, collectedAtIso, c.value],
      );
    }
  }

  for (let i = 0; i < points.length; i += 200) {
    const batch = points.slice(i, i + 200);
    const params: unknown[] = [];
    const rows = batch.map((p, j) => {
      params.push(orgId, agentId, p.series, collectedAtIso, p.value);
      const b = j * 5;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4}::timestamptz,$${b + 5})`;
    });
    await db.query(
      `INSERT INTO agent_series_points (org_id, agent_id, series, collected_at, value)
       VALUES ${rows.join(",")}`,
      params,
    );
  }
  return points.length;
}

const SHORT_SQL = SHORT_RETENTION_PREFIXES.map((p) => `'${p}'`).join(",");

/** Delete series rows (and short-window hourly rollups) past their window. Rollup-guarded. */
export async function purgeSeries(orgId: string, orgDays: number, now = Date.now()): Promise<number> {
  const { guardedPurgeCutoff } = await import("@/lib/rollups/state");
  const DAY = 86_400_000;
  const db = await getDb();
  const longCut = await guardedPurgeCutoff(orgId, "agent_series", new Date(now - orgDays * DAY));
  const shortDays = Math.min(orgDays, SHORT_RETENTION_DAYS);
  const shortCut = await guardedPurgeCutoff(orgId, "agent_series", new Date(now - shortDays * DAY));
  const long = await db.query(
    `DELETE FROM agent_series_points
     WHERE org_id = $1 AND collected_at < $2 AND split_part(series, ':', 1) NOT IN (${SHORT_SQL})`,
    [orgId, longCut.toISOString()],
  );
  const short = await db.query(
    `DELETE FROM agent_series_points
     WHERE org_id = $1 AND collected_at < $2 AND split_part(series, ':', 1) IN (${SHORT_SQL})`,
    [orgId, shortCut.toISOString()],
  );
  // Short-window series do not keep a 13-month hourly trail either.
  await db.query(
    `DELETE FROM agent_series_hourly
     WHERE org_id = $1 AND hour < $2 AND split_part(series, ':', 1) IN (${SHORT_SQL})`,
    [orgId, new Date(now - shortDays * DAY).toISOString()],
  );
  return (long.rowCount ?? 0) + (short.rowCount ?? 0);
}

/** Series names this host has reported since `since`. */
export async function listSeriesNames(agentId: string, since: Date): Promise<string[]> {
  const db = await getDb();
  const res = await db.query<{ series: string }>(
    `SELECT DISTINCT series FROM agent_series_points
     WHERE agent_id = $1 AND collected_at >= $2 ORDER BY series`,
    [agentId, since.toISOString()],
  );
  return res.rows.map((r) => r.series);
}

/** Series names reported in the last `days` days. */
export function listRecentSeriesNames(agentId: string, days: number): Promise<string[]> {
  return listSeriesNames(agentId, new Date(Date.now() - days * 86_400_000));
}
