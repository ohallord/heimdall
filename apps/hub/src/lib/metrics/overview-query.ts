import { getDb } from "@/lib/db/client";
import { chooseStepSeconds, type HistoryPoint } from "./history";
import { OVERVIEW_RANGE_IDS, type OverviewRangeId } from "./overview-range";

export { OVERVIEW_RANGE_IDS, type OverviewRangeId };

const RANGE_MS: Record<OverviewRangeId, number> = {
  "1h": 3_600_000,
  "6h": 6 * 3_600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
};

/** All series that the overview endpoint returns, keyed by series identifier. */
export type OverviewQueryResult = {
  series: Record<string, HistoryPoint[]>;
};

/** Convert a flat list of `{ series, b_epoch, v }` rows into a Record<series, HistoryPoint[]>. */
function pivotSeries(
  rows: Array<{ series: string; b: number | string; v: number }>,
): Record<string, HistoryPoint[]> {
  const out: Record<string, HistoryPoint[]> = {};
  for (const r of rows) {
    const key = r.series;
    if (!out[key]) out[key] = [];
    out[key].push({ t: new Date(Number(r.b) * 1000).toISOString(), v: Number(r.v) });
  }
  // Ensure all series are sorted oldest-first
  for (const pts of Object.values(out)) pts.sort((a, b) => a.t.localeCompare(b.t));
  return out;
}

/**
 * Fetch all Overview-card series for one agent in one round trip per family.
 * Runs six concurrent queries and returns a flat series map ready for buildOverviewCards().
 *
 * Series families:
 *   1. agent_metric_samples  — cpu_percent, mem_used_bytes, mem_total_bytes, load1/5/15
 *   2. agent_mount_points    — disk_pct:{mount}
 *   3. agent_series_points   — network (net_rx/tx)
 *   4. agent_series_points   — disk I/O (disk_read/write)
 *   5. agent_series_points   — containers (ctr_cpu/mem)
 *   6. agent_series_points   — misc (swap, temp, GPU, uptime, tcp, procs)
 */
export async function queryOverview(input: {
  orgId: string;
  agentId: string;
  range: OverviewRangeId;
}): Promise<OverviewQueryResult> {
  const toMs = Date.now();
  const fromMs = toMs - RANGE_MS[input.range];
  const stepSeconds = chooseStepSeconds(fromMs, toMs, 120);
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  const db = await getDb();

  const [coreRows, diskRows, netRows, diskIORows, ctrRows, miscRows] = await Promise.all([
    // 1. Core metrics from agent_metric_samples
    db.query<{ b: number; cpu: number; mem_used: number; mem_total: number; load1: number; load5: number; load15: number }>(
      `SELECT
         (floor(extract(epoch from collected_at) / $4) * $4)::bigint AS b,
         avg(cpu_percent)::float8    AS cpu,
         avg(mem_used_bytes)::float8 AS mem_used,
         avg(mem_total_bytes)::float8 AS mem_total,
         avg(load1)::float8          AS load1,
         avg(load5)::float8          AS load5,
         avg(load15)::float8         AS load15
       FROM agent_metric_samples
       WHERE agent_id = $1 AND org_id = $2
         AND collected_at >= $3::timestamptz AND collected_at <= $5::timestamptz
       GROUP BY 1
       ORDER BY 1 ASC`,
      [input.agentId, input.orgId, fromIso, stepSeconds, toIso],
    ),

    // 2. Disk usage from agent_mount_points (no org_id column; route ensures ownership)
    db.query<{ mount: string; b: number; v: number }>(
      `SELECT
         mount,
         (floor(extract(epoch from collected_at) / $3) * $3)::bigint AS b,
         avg(used_pct)::float8 AS v
       FROM agent_mount_points
       WHERE agent_id = $1
         AND collected_at >= $2::timestamptz AND collected_at <= $4::timestamptz
       GROUP BY 1, 2
       ORDER BY 2 ASC`,
      [input.agentId, fromIso, stepSeconds, toIso],
    ),

    // 3. Network series
    db.query<{ series: string; b: number; v: number }>(
      `SELECT
         series,
         (floor(extract(epoch from collected_at) / $5) * $5)::bigint AS b,
         avg(value)::float8 AS v
       FROM agent_series_points
       WHERE org_id = $1 AND agent_id = $2
         AND collected_at >= $3::timestamptz AND collected_at <= $4::timestamptz
         AND (series LIKE 'net_rx:%' OR series LIKE 'net_tx:%')
       GROUP BY 1, 2
       ORDER BY 2 ASC`,
      [input.orgId, input.agentId, fromIso, toIso, stepSeconds],
    ),

    // 4. Disk I/O series
    db.query<{ series: string; b: number; v: number }>(
      `SELECT
         series,
         (floor(extract(epoch from collected_at) / $5) * $5)::bigint AS b,
         avg(value)::float8 AS v
       FROM agent_series_points
       WHERE org_id = $1 AND agent_id = $2
         AND collected_at >= $3::timestamptz AND collected_at <= $4::timestamptz
         AND (series LIKE 'disk_read:%' OR series LIKE 'disk_write:%')
       GROUP BY 1, 2
       ORDER BY 2 ASC`,
      [input.orgId, input.agentId, fromIso, toIso, stepSeconds],
    ),

    // 5. Container CPU + memory series
    db.query<{ series: string; b: number; v: number }>(
      `SELECT
         series,
         (floor(extract(epoch from collected_at) / $5) * $5)::bigint AS b,
         avg(value)::float8 AS v
       FROM agent_series_points
       WHERE org_id = $1 AND agent_id = $2
         AND collected_at >= $3::timestamptz AND collected_at <= $4::timestamptz
         AND (series LIKE 'ctr_cpu:%' OR series LIKE 'ctr_mem:%')
       GROUP BY 1, 2
       ORDER BY 2 ASC`,
      [input.orgId, input.agentId, fromIso, toIso, stepSeconds],
    ),

    // 6. Misc series: swap, uptime, procs, tcp, temperatures, GPU
    db.query<{ series: string; b: number; v: number }>(
      `SELECT
         series,
         (floor(extract(epoch from collected_at) / $5) * $5)::bigint AS b,
         avg(value)::float8 AS v
       FROM agent_series_points
       WHERE org_id = $1 AND agent_id = $2
         AND collected_at >= $3::timestamptz AND collected_at <= $4::timestamptz
         AND (
           series IN ('swap_used','uptime','proc_count','tcp_established','tcp_listen','tcp_time_wait')
           OR series LIKE 'temp:%'
           OR series LIKE 'gpu_%'
         )
       GROUP BY 1, 2
       ORDER BY 2 ASC`,
      [input.orgId, input.agentId, fromIso, toIso, stepSeconds],
    ),
  ]);

  // Assemble the flat series map
  const series: Record<string, HistoryPoint[]> = {};
  const toIsoTs = (b: number) => new Date(Number(b) * 1000).toISOString();

  // Core metrics — pivot manually
  for (const r of coreRows.rows) {
    const b = toIsoTs(r.b);
    const push = (key: string, v: number) => {
      if (!Number.isFinite(v)) return;
      if (!series[key]) series[key] = [];
      series[key].push({ t: b, v });
    };
    push("cpu_percent", r.cpu);
    push("mem_used_bytes", r.mem_used);
    push("mem_total_bytes", r.mem_total);
    push("load1", r.load1);
    push("load5", r.load5);
    push("load15", r.load15);
  }

  // Disk usage — pivot by mount
  for (const r of diskRows.rows) {
    const key = `disk_pct:${r.mount}`;
    if (!series[key]) series[key] = [];
    series[key].push({ t: toIsoTs(r.b), v: Number(r.v) });
  }

  // Series families — merge all pivoted maps
  for (const rows of [netRows, diskIORows, ctrRows, miscRows]) {
    const pivoted = pivotSeries(rows.rows);
    for (const [k, pts] of Object.entries(pivoted)) {
      series[k] = pts;
    }
  }

  // Sort each series oldest-first
  for (const pts of Object.values(series)) pts.sort((a, b) => a.t.localeCompare(b.t));

  return { series };
}
