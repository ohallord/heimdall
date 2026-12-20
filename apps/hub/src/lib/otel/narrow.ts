import { createHash } from "node:crypto";
import { getDb } from "@/lib/db/client";
import type { SqlClient } from "@/lib/db/types";

/**
 * Narrow OTel metric storage (Phase 26C): one `otel_metric_series` row per series and
 * `otel_metric_points (series_id, collected_at, value)` partitioned by UTC day.
 * Readers use the `otel_metric_samples_all` view, which also exposes the legacy table.
 */

const DAY_MS = 86_400_000;
const POINTS = "otel_metric_points";
const PART_PREFIX = "otel_metric_points_p";
/** Rows per INSERT. Three parameters per point stays far below the 65,535 parameter limit. */
const BATCH = 500;
/** In-process series cache entries are trusted this long, then looked up again. */
const SERIES_CACHE_TTL_MS = 10 * 60 * 1000;
/** A series younger than this is never removed as an orphan (cache and ingest race). */
const ORPHAN_MIN_AGE_MS = DAY_MS;

export type NarrowPoint = {
  metricName: string;
  unit: string | null;
  value: number;
  collectedAt: Date;
  attributes: Record<string, string>;
  resourceService: string | null;
  resourceHost: string | null;
  agentId: string | null;
};

/** HEIMDALL_OTEL_NARROW_WRITE=0 sends new writes to the legacy table (rollback switch). */
export function narrowWriteEnabled(): boolean {
  return process.env.HEIMDALL_OTEL_NARROW_WRITE !== "0";
}

/** The attributes text exactly as the legacy table stores it (the rollup attrs_key hashes this). */
export function attributesJson(p: Pick<NarrowPoint, "attributes">): string {
  return JSON.stringify(p.attributes);
}

/**
 * Canonical series identity. Uses the same attributes text the Phase B rollup hashes
 * (`md5(attributes_json)`), so two points share a series exactly when they share a rollup
 * `attrs_key` and the same host, service, agent, metric and unit. A JSON array keeps NULL
 * and the empty string apart.
 */
export function seriesKey(
  p: Pick<NarrowPoint, "resourceService" | "resourceHost" | "agentId" | "metricName" | "unit" | "attributes">,
): string {
  const attrsKey = createHash("md5").update(attributesJson(p)).digest("hex");
  return createHash("md5")
    .update(JSON.stringify([p.resourceHost, p.resourceService, p.agentId, p.metricName, p.unit, attrsKey]))
    .digest("hex");
}

// ---- partitions -------------------------------------------------------------------------

function pad(n: number, w = 2) {
  return String(n).padStart(w, "0");
}
function dayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}
function dayStamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
}
function boundLiteral(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} 00:00:00+00`;
}

export function partitionNameForDay(ms: number): string {
  return `${PART_PREFIX}${dayStamp(dayStart(ms))}`;
}

export type DayPartition = { name: string; fromMs: number; toMs: number };

export async function listOtelDayPartitions(): Promise<DayPartition[]> {
  const db = await getDb();
  const res = await db.query<{ relname: string }>(
    `SELECT c.relname FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = '${POINTS}' AND c.relname ~ '^${PART_PREFIX}[0-9]{8}$'
      ORDER BY c.relname`,
  );
  return res.rows.map((r) => {
    const s = r.relname.slice(PART_PREFIX.length);
    const fromMs = Date.UTC(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8)));
    return { name: r.relname, fromMs, toMs: fromMs + DAY_MS };
  });
}

/** Errors that mean "someone else got there first" or "default partition holds rows for that day". */
function tolerable(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  if (e.code === "42P07" || e.code === "23505" || e.code === "23514" || e.code === "42P17") return true;
  return /already exists|violated by some row|would overlap/i.test(e.message ?? "");
}

/**
 * Create the day partitions for today-1 .. today+2 (UTC) when missing. Safe under concurrent
 * calls. A day whose rows already sit in the default partition cannot get a partition
 * (Postgres refuses); that day is skipped and its rows stay in default until they are purged.
 * Returns the names created by this call.
 */
export async function ensureOtelPartitions(
  now = Date.now(),
  opts: { daysBack?: number; daysAhead?: number } = {},
): Promise<string[]> {
  const db = await getDb();
  const back = opts.daysBack ?? 1;
  const ahead = opts.daysAhead ?? 2;
  const have = new Set((await listOtelDayPartitions()).map((p) => p.name));
  const created: string[] = [];
  for (let d = -back; d <= ahead; d++) {
    const from = dayStart(now) + d * DAY_MS;
    const name = partitionNameForDay(from);
    if (have.has(name)) continue;
    try {
      await db.query(
        `CREATE TABLE IF NOT EXISTS ${name} PARTITION OF ${POINTS}
           FOR VALUES FROM ('${boundLiteral(from)}') TO ('${boundLiteral(from + DAY_MS)}')`,
      );
      created.push(name);
    } catch (err) {
      if (!tolerable(err)) throw err;
    }
  }
  return created;
}

// ---- write path -------------------------------------------------------------------------

type Cache = { db: SqlClient; ids: Map<string, { id: string; at: number }>; ensuredDay: string | null };
let cache: Cache | null = null;

function cacheFor(db: SqlClient): Cache {
  if (!cache || cache.db !== db) cache = { db, ids: new Map(), ensuredDay: null };
  return cache;
}

/** Test helper and used after orphan cleanup: forget cached series ids. */
export function resetNarrowCaches(): void {
  cache = null;
}

async function resolveSeriesIds(
  db: SqlClient,
  c: Cache,
  orgId: string,
  points: NarrowPoint[],
  now: number,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const missing = new Map<string, NarrowPoint>();
  for (const p of points) {
    const key = seriesKey(p);
    if (out.has(key) || missing.has(key)) continue;
    const hit = c.ids.get(`${orgId}\u0001${key}`);
    if (hit && now - hit.at < SERIES_CACHE_TTL_MS) out.set(key, hit.id);
    else missing.set(key, p);
  }
  const todo = [...missing.entries()];
  for (let i = 0; i < todo.length; i += BATCH) {
    const chunk = todo.slice(i, i + BATCH);
    const params: unknown[] = [];
    const rows = chunk.map(([key, p], j) => {
      params.push(orgId, p.resourceService, p.resourceHost, p.agentId, p.metricName, p.unit, attributesJson(p), key);
      const b = j * 8;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8})`;
    });
    const res = await db.query<{ id: string; series_key: string }>(
      `INSERT INTO otel_metric_series
         (org_id, resource_service, resource_host, agent_id, metric_name, unit, attributes_json, series_key)
       VALUES ${rows.join(",")}
       ON CONFLICT (org_id, series_key) DO UPDATE SET series_key = EXCLUDED.series_key
       RETURNING id::text AS id, series_key`,
      params,
    );
    for (const r of res.rows) {
      out.set(r.series_key, r.id);
      c.ids.set(`${orgId}\u0001${r.series_key}`, { id: r.id, at: now });
    }
  }
  return out;
}

/**
 * Write points into the narrow tables: batch-upsert their series (cached in process), then
 * batch-insert (series_id, collected_at, value). Day partitions are ensured at most once per
 * UTC day per process; a failure to create them is logged and never blocks the write because
 * the default partition accepts every row.
 */
export async function writeOtelPoints(
  orgId: string,
  points: NarrowPoint[],
  opts: { now?: number; skipEnsure?: boolean } = {},
): Promise<void> {
  if (points.length === 0) return;
  const now = opts.now ?? Date.now();
  const db = await getDb();
  const c = cacheFor(db);
  const today = dayStamp(now);
  if (!opts.skipEnsure && c.ensuredDay !== today) {
    try {
      await ensureOtelPartitions(now);
      c.ensuredDay = today;
    } catch (err) {
      console.error("[otel] could not ensure metric partitions", err);
    }
  }
  const ids = await resolveSeriesIds(db, c, orgId, points, now);
  for (let i = 0; i < points.length; i += BATCH) {
    const chunk = points.slice(i, i + BATCH);
    const params: unknown[] = [];
    const rows = chunk.map((p, j) => {
      params.push(ids.get(seriesKey(p)), p.collectedAt.toISOString(), p.value);
      const b = j * 3;
      return `($${b + 1}::bigint,$${b + 2}::timestamptz,$${b + 3}::float8)`;
    });
    await db.query(`INSERT INTO ${POINTS} (series_id, collected_at, value) VALUES ${rows.join(",")}`, params);
  }
}

// ---- purge ------------------------------------------------------------------------------

/**
 * Per-org delete of points older than `cutoffIso`. Partition pruning limits this to the
 * boundary partition and the default partition once whole old partitions have been dropped.
 */
export async function purgeOtelPointsForOrg(orgId: string, cutoffIso: string): Promise<number> {
  const db = await getDb();
  const res = await db.query<{ n: number }>(
    `WITH d AS (
       DELETE FROM ${POINTS} p USING otel_metric_series s
        WHERE s.id = p.series_id AND s.org_id = $1 AND p.collected_at < $2
        RETURNING 1)
     SELECT count(*)::int AS n FROM d`,
    [orgId, cutoffIso],
  );
  return Number(res.rows[0]?.n ?? 0);
}

/**
 * Detach and drop whole day partitions that lie fully before every org's guarded retention
 * cutoff (the Phase B rule: never past the rollup high-water mark). The cutoff is the minimum
 * over every org that has a series, so one org that has not been rolled up yet keeps every
 * partition. Returns the dropped partition names.
 */
export async function dropExpiredOtelPartitions(now = Date.now()): Promise<string[]> {
  const db = await getDb();
  const { getMetricsRetentionDays } = await import("@/lib/metrics/retention");
  const { guardedPurgeCutoff } = await import("@/lib/rollups/state");
  const orgs = await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM otel_metric_series`);
  if (orgs.rows.length === 0) return [];
  let limit = Infinity;
  for (const { org_id } of orgs.rows) {
    const days = await getMetricsRetentionDays(org_id);
    const cutoff = await guardedPurgeCutoff(org_id, "otel_metric", new Date(now - days * DAY_MS));
    limit = Math.min(limit, cutoff.getTime());
  }
  const dropped: string[] = [];
  for (const part of await listOtelDayPartitions()) {
    if (part.toMs > limit) continue;
    await db.query(`ALTER TABLE ${POINTS} DETACH PARTITION ${part.name}`);
    await db.query(`DROP TABLE ${part.name}`);
    dropped.push(part.name);
  }
  return dropped;
}

/**
 * Remove series that no longer have any point. Series younger than a day are kept, and the
 * in-process cache is cleared, so a cached id can never outlive its series for long.
 */
export async function cleanupOrphanOtelSeries(now = Date.now()): Promise<number> {
  const db = await getDb();
  const res = await db.query<{ n: number }>(
    `WITH d AS (
       DELETE FROM otel_metric_series s
        WHERE s.created_at < $1
          AND NOT EXISTS (SELECT 1 FROM ${POINTS} p WHERE p.series_id = s.id)
        RETURNING 1)
     SELECT count(*)::int AS n FROM d`,
    [new Date(now - ORPHAN_MIN_AGE_MS).toISOString()],
  );
  const n = Number(res.rows[0]?.n ?? 0);
  if (n > 0) resetNarrowCaches();
  return n;
}
