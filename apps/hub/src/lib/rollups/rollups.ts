import { getDb } from "@/lib/db/client";
import { mountPercentsForSamples } from "@/lib/metrics/mount-points";
import { ENTRY_SQL } from "@/lib/otel/traces";
import {
  ALL_KINDS,
  DAY_MS,
  HOUR_MS,
  ROLLUP_RETENTION_DAYS,
  getHighWater,
  rollupEnabled,
  setHighWater,
  type RollupKind,
} from "./state";

/** Max hours of raw data rolled up per org, per kind, per run (default 24). */
export const DEFAULT_MAX_HOURS = 24;

export type RollupRun = { from: string; to: string; hours: number };
export type RollupSummary = Partial<Record<RollupKind, RollupRun>>;

type KindSpec = {
  table: string;
  tsColumn: string;
  unitMs: number;
  run: (db: Db, orgId: string, from: Date, to: Date) => Promise<void>;
};
type Db = Awaited<ReturnType<typeof getDb>>;

/** Epoch-based bucket so the result does not depend on the session time zone. */
const HOUR_BUCKET = (col: string) => `to_timestamp(floor(extract(epoch from ${col}) / 3600) * 3600)`;
const DAY_BUCKET = (col: string) => `(${col} AT TIME ZONE 'UTC')::date`;

async function rollAgentMetrics(db: Db, orgId: string, from: Date, to: Date) {
  const stat = (col: string) =>
    `min(${col}), avg(${col}), max(${col}), percentile_cont(0.95) WITHIN GROUP (ORDER BY ${col})`;
  await db.query(
    `INSERT INTO agent_metric_hourly (
       org_id, agent_id, hour, n,
       cpu_min, cpu_avg, cpu_max, cpu_p95,
       mem_min, mem_avg, mem_max, mem_p95,
       load1_min, load1_avg, load1_max, load1_p95)
     SELECT org_id, agent_id, ${HOUR_BUCKET("collected_at")} AS hour, count(*),
       ${stat("cpu_percent")}, ${stat("mem_percent")}, ${stat("load1")}
     FROM agent_metric_samples
     WHERE org_id = $1 AND collected_at >= $2 AND collected_at < $3
     GROUP BY org_id, agent_id, 3
     ON CONFLICT (agent_id, hour) DO UPDATE SET
       n = EXCLUDED.n,
       cpu_min = EXCLUDED.cpu_min, cpu_avg = EXCLUDED.cpu_avg, cpu_max = EXCLUDED.cpu_max, cpu_p95 = EXCLUDED.cpu_p95,
       mem_min = EXCLUDED.mem_min, mem_avg = EXCLUDED.mem_avg, mem_max = EXCLUDED.mem_max, mem_p95 = EXCLUDED.mem_p95,
       load1_min = EXCLUDED.load1_min, load1_avg = EXCLUDED.load1_avg, load1_max = EXCLUDED.load1_max, load1_p95 = EXCLUDED.load1_p95`,
    [orgId, from.toISOString(), to.toISOString()],
  );
}

type MountAgg = { orgId: string; agentId: string; mount: string; hourMs: number; vals: number[] };

export async function rollAgentMounts(db: Db, orgId: string, from: Date, to: Date) {
  // Legacy rows hold the JSON; rows written since Phase 26C hold '[]' and use agent_mount_points.
  const res = await db.query<{ agent_id: string; collected_at: string; disks_json: string }>(
    `SELECT agent_id, collected_at, disks_json FROM agent_metric_samples
     WHERE org_id = $1 AND collected_at >= $2 AND collected_at < $3`,
    [orgId, from.toISOString(), to.toISOString()],
  );
  const groups = new Map<string, MountAgg>();
  const perRow = await mountPercentsForSamples(db, res.rows);
  for (const [i, row] of res.rows.entries()) {
    const hourMs = Math.floor(new Date(row.collected_at).getTime() / HOUR_MS) * HOUR_MS;
    for (const [mount, pct] of perRow[i]) {
      const key = `${row.agent_id}\u0000${mount}\u0000${hourMs}`;
      const g = groups.get(key) ?? { orgId, agentId: row.agent_id, mount, hourMs, vals: [] };
      g.vals.push(pct);
      groups.set(key, g);
    }
  }
  const all = [...groups.values()];
  for (let i = 0; i < all.length; i += 200) {
    const batch = all.slice(i, i + 200);
    const params: unknown[] = [];
    const rows = batch.map((g, j) => {
      const sum = g.vals.reduce((a, b) => a + b, 0);
      params.push(
        g.orgId,
        g.agentId,
        g.mount,
        new Date(g.hourMs).toISOString(),
        g.vals.length,
        Math.min(...g.vals),
        sum / g.vals.length,
        Math.max(...g.vals),
      );
      const b = j * 8;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8})`;
    });
    await db.query(
      `INSERT INTO agent_mount_hourly
         (org_id, agent_id, mount, hour, n, used_pct_min, used_pct_avg, used_pct_max)
       VALUES ${rows.join(",")}
       ON CONFLICT (agent_id, mount, hour) DO UPDATE SET
         n = EXCLUDED.n, used_pct_min = EXCLUDED.used_pct_min,
         used_pct_avg = EXCLUDED.used_pct_avg, used_pct_max = EXCLUDED.used_pct_max`,
      params,
    );
  }
}

async function rollAgentSeries(db: Db, orgId: string, from: Date, to: Date) {
  await db.query(
    `INSERT INTO agent_series_hourly (org_id, agent_id, series, hour, n, min, avg, max)
     SELECT org_id, agent_id, series, ${HOUR_BUCKET("collected_at")} AS hour,
       count(*), min(value), avg(value), max(value)
     FROM agent_series_points
     WHERE org_id = $1 AND collected_at >= $2 AND collected_at < $3
     GROUP BY org_id, agent_id, series, 4
     ON CONFLICT (agent_id, series, hour) DO UPDATE SET
       n = EXCLUDED.n, min = EXCLUDED.min, avg = EXCLUDED.avg, max = EXCLUDED.max`,
    [orgId, from.toISOString(), to.toISOString()],
  );
}

async function rollOtelMetrics(db: Db, orgId: string, from: Date, to: Date) {
  await db.query(
    `INSERT INTO otel_metric_hourly (
       org_id, resource_host, resource_service, metric_name, attrs_key, hour,
       attributes_json, unit, n, min, avg, max, sum, p95)
     SELECT org_id, COALESCE(resource_host, ''), COALESCE(resource_service, ''), metric_name,
       md5(attributes_json), ${HOUR_BUCKET("collected_at")} AS hour,
       min(attributes_json), min(unit), count(*), min(value), avg(value), max(value), sum(value),
       percentile_cont(0.95) WITHIN GROUP (ORDER BY value)
     FROM otel_metric_samples_all
     WHERE org_id = $1 AND collected_at >= $2 AND collected_at < $3
     GROUP BY org_id, COALESCE(resource_host, ''), COALESCE(resource_service, ''), metric_name,
       md5(attributes_json), 6
     ON CONFLICT (org_id, resource_host, resource_service, metric_name, attrs_key, hour) DO UPDATE SET
       attributes_json = EXCLUDED.attributes_json, unit = EXCLUDED.unit, n = EXCLUDED.n,
       min = EXCLUDED.min, avg = EXCLUDED.avg, max = EXCLUDED.max, sum = EXCLUDED.sum, p95 = EXCLUDED.p95`,
    [orgId, from.toISOString(), to.toISOString()],
  );
}

/** Same weighted-percentile rule as the live RED query (traces.ts redBy). */
async function rollSpans(db: Db, orgId: string, from: Date, to: Date) {
  await db.query(
    `INSERT INTO otel_span_daily (org_id, service, day, weighted_count, weighted_errors, p50_ms, p95_ms)
     WITH w AS (
       SELECT service_name AS key, ${DAY_BUCKET("start_at")} AS day, duration_ms, status_code,
              sample_weight::float8 AS wt
       FROM otel_spans
       WHERE org_id = $1 AND start_at >= $2 AND start_at < $3 AND ${ENTRY_SQL}
     ), c AS (
       SELECT key, day, duration_ms, status_code, wt,
              SUM(wt) OVER (PARTITION BY key, day ORDER BY duration_ms
                            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum,
              SUM(wt) OVER (PARTITION BY key, day) AS total
       FROM w
     )
     SELECT $1::text, key, day, SUM(wt)::float8,
            COALESCE(SUM(wt) FILTER (WHERE status_code = 'error'), 0)::float8,
            CASE WHEN MIN(wt) = 1 AND MAX(wt) = 1
                 THEN percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)
                 ELSE MIN(duration_ms) FILTER (WHERE cum >= 0.5 * total - 1e-9) END,
            CASE WHEN MIN(wt) = 1 AND MAX(wt) = 1
                 THEN percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)
                 ELSE MIN(duration_ms) FILTER (WHERE cum >= 0.95 * total - 1e-9) END
     FROM c
     GROUP BY key, day
     ON CONFLICT (org_id, service, day) DO UPDATE SET
       weighted_count = EXCLUDED.weighted_count, weighted_errors = EXCLUDED.weighted_errors,
       p50_ms = EXCLUDED.p50_ms, p95_ms = EXCLUDED.p95_ms`,
    [orgId, from.toISOString(), to.toISOString()],
  );
}

async function rollLogs(db: Db, orgId: string, from: Date, to: Date) {
  await db.query(
    `INSERT INTO log_daily (org_id, day, source, severity, count)
     SELECT org_id, ${DAY_BUCKET("observed_at")}, source, COALESCE(severity, ''), count(*)
     FROM log_events
     WHERE org_id = $1 AND observed_at >= $2 AND observed_at < $3
     GROUP BY org_id, 2, source, 4
     ON CONFLICT (org_id, day, source, severity) DO UPDATE SET count = EXCLUDED.count`,
    [orgId, from.toISOString(), to.toISOString()],
  );
}

const SPECS: Record<RollupKind, KindSpec> = {
  agent_metric: { table: "agent_metric_samples", tsColumn: "collected_at", unitMs: HOUR_MS, run: rollAgentMetrics },
  agent_mount: { table: "agent_metric_samples", tsColumn: "collected_at", unitMs: HOUR_MS, run: rollAgentMounts },
  agent_series: { table: "agent_series_points", tsColumn: "collected_at", unitMs: HOUR_MS, run: rollAgentSeries },
  otel_metric: { table: "otel_metric_samples_all", tsColumn: "collected_at", unitMs: HOUR_MS, run: rollOtelMetrics },
  otel_span: { table: "otel_spans", tsColumn: "start_at", unitMs: DAY_MS, run: rollSpans },
  log: { table: "log_events", tsColumn: "observed_at", unitMs: DAY_MS, run: rollLogs },
};

export function configuredMaxHours(): number {
  const n = Number(process.env.HEIMDALL_ROLLUP_CHUNK_HOURS);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_MAX_HOURS;
  return Math.min(24 * 14, Math.floor(n));
}

async function rollKind(
  db: Db,
  orgId: string,
  kind: RollupKind,
  now: number,
  maxHours: number,
): Promise<RollupRun | null> {
  const spec = SPECS[kind];
  const floor = (ms: number) => Math.floor(ms / spec.unitMs) * spec.unitMs;
  let start: number;
  const hw = await getHighWater(orgId, kind);
  if (hw) {
    start = hw.getTime();
  } else {
    const min = await db.query<{ t: string | null }>(
      `SELECT min(${spec.tsColumn}) AS t FROM ${spec.table} WHERE org_id = $1`,
      [orgId],
    );
    if (!min.rows[0]?.t) return null;
    start = floor(new Date(min.rows[0].t).getTime());
  }
  const completeEnd = floor(now); // only complete hours / days
  if (start >= completeEnd) return null;
  const units = Math.max(1, Math.floor((maxHours * HOUR_MS) / spec.unitMs));
  const end = Math.min(start + units * spec.unitMs, completeEnd);
  const from = new Date(start);
  const to = new Date(end);
  await spec.run(db, orgId, from, to);
  await setHighWater(orgId, kind, to);
  return { from: from.toISOString(), to: to.toISOString(), hours: (end - start) / HOUR_MS };
}

/**
 * Roll up one org: at most `maxHours` of complete raw hours/days per kind per call,
 * resuming from the per-org high-water mark. Idempotent (upserts); safe to re-run.
 */
export async function runOrgRollups(
  orgId: string,
  opts: { now?: number; maxHours?: number } = {},
): Promise<RollupSummary> {
  if (!rollupEnabled()) return {};
  const now = opts.now ?? Date.now();
  const maxHours = opts.maxHours ?? configuredMaxHours();
  const db = await getDb();
  const summary: RollupSummary = {};
  for (const kind of ALL_KINDS) {
    const run = await rollKind(db, orgId, kind, now, maxHours);
    if (run) summary[kind] = run;
  }
  return summary;
}

/** Roll up every org; one org failing does not stop the others. */
export async function runAllRollups(now = Date.now()): Promise<void> {
  if (!rollupEnabled()) return;
  const db = await getDb();
  const orgs = await db.query<{ id: string }>(`SELECT id FROM organizations`);
  for (const { id } of orgs.rows) {
    try {
      await runOrgRollups(id, { now });
    } catch (err) {
      console.error(`[rollups] org ${id} failed`, err);
    }
  }
}

/** Drop rollup rows older than 13 months (400 days). Never touches raw tables. */
export async function purgeOldRollups(orgId: string, now = Date.now()): Promise<void> {
  const cutoff = new Date(now - ROLLUP_RETENTION_DAYS * DAY_MS).toISOString();
  const db = await getDb();
  for (const table of ["agent_metric_hourly", "agent_mount_hourly", "agent_series_hourly", "otel_metric_hourly"]) {
    await db.query(`DELETE FROM ${table} WHERE org_id = $1 AND hour < $2`, [orgId, cutoff]);
  }
  for (const table of ["otel_span_daily", "log_daily"]) {
    await db.query(`DELETE FROM ${table} WHERE org_id = $1 AND day < ($2::timestamptz AT TIME ZONE 'UTC')::date`, [
      orgId,
      cutoff,
    ]);
  }
}
