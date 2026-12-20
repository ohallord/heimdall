/**
 * Phase 45 — SLO store: CRUD for `slos` and tally reads.
 */

import { getDb } from "@/lib/db/client";
import { newId } from "@/lib/ids";

export type SloRow = {
  id: string;
  org_id: string;
  target_kind: "uptime" | "service";
  target_id: string;
  objective: number;
  window_days: number;
  created_at: string;
  updated_at: string;
};

export type CreateSloInput = {
  targetKind: "uptime" | "service";
  targetId: string;
  /** Must be in (0, 1), e.g. 0.999 for 99.9%. */
  objective: number;
  windowDays?: number;
};

export async function createSlo(orgId: string, input: CreateSloInput): Promise<SloRow> {
  const db = await getDb();
  const id = newId("slo");
  const r = await db.query<SloRow>(
    `INSERT INTO slos (id, org_id, target_kind, target_id, objective, window_days)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [id, orgId, input.targetKind, input.targetId, input.objective, input.windowDays ?? 30],
  );
  return r.rows[0];
}

export async function listSlos(orgId: string): Promise<SloRow[]> {
  const db = await getDb();
  const r = await db.query<SloRow>(
    `SELECT * FROM slos WHERE org_id = $1 ORDER BY created_at ASC`,
    [orgId],
  );
  return r.rows;
}

export async function getSlo(orgId: string, id: string): Promise<SloRow | null> {
  const db = await getDb();
  const r = await db.query<SloRow>(
    `SELECT * FROM slos WHERE org_id = $1 AND id = $2`,
    [orgId, id],
  );
  return r.rows[0] ?? null;
}

export async function updateSlo(
  orgId: string,
  id: string,
  patch: { objective?: number; windowDays?: number },
): Promise<SloRow | null> {
  const db = await getDb();
  const r = await db.query<SloRow>(
    `UPDATE slos
     SET objective   = COALESCE($3, objective),
         window_days = COALESCE($4, window_days),
         updated_at  = NOW()
     WHERE org_id = $1 AND id = $2
     RETURNING *`,
    [orgId, id, patch.objective ?? null, patch.windowDays ?? null],
  );
  return r.rows[0] ?? null;
}

export async function deleteSlo(orgId: string, id: string): Promise<boolean> {
  const db = await getDb();
  const r = await db.query(
    `DELETE FROM slos WHERE org_id = $1 AND id = $2 RETURNING id`,
    [orgId, id],
  );
  return (r.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Availability reads for the UI columns
// ---------------------------------------------------------------------------

export type TallyAggregate = { total: number; failures: number };

/**
 * Return 30-day (or windowDays) probe totals per check for all checks in an org.
 * Used by the uptime page to show availability.
 */
export async function listUptimeAvailability(
  orgId: string,
  windowDays = 30,
): Promise<Map<string, TallyAggregate>> {
  const db = await getDb();
  const r = await db.query<{ check_id: string; total: string; failures: string }>(
    `SELECT check_id,
            SUM(probes)   AS total,
            SUM(failures) AS failures
     FROM uptime_check_hourly
     WHERE org_id = $1 AND hour >= NOW() - ($2 || ' days')::interval
     GROUP BY check_id`,
    [orgId, windowDays],
  );
  const map = new Map<string, TallyAggregate>();
  for (const row of r.rows) {
    map.set(row.check_id, { total: Number(row.total), failures: Number(row.failures) });
  }
  return map;
}

/**
 * Return 30-day (or windowDays) weighted span totals per service for an org.
 * Uses otel_span_daily (entry spans only: kind='server'|'consumer').
 */
export async function listServiceAvailability(
  orgId: string,
  windowDays = 30,
): Promise<Map<string, TallyAggregate>> {
  const db = await getDb();
  // otel_span_daily has pre-summed weighted_count / weighted_errors for all entry spans
  // (the rollup filters kind IN ('server','consumer')).
  const r = await db.query<{ service: string; total: string; failures: string }>(
    `SELECT service,
            SUM(weighted_count)  AS total,
            SUM(weighted_errors) AS failures
     FROM otel_span_daily
     WHERE org_id = $1 AND day >= CURRENT_DATE - $2::int
     GROUP BY service`,
    [orgId, windowDays],
  );
  const map = new Map<string, TallyAggregate>();
  for (const row of r.rows) {
    map.set(row.service, { total: Number(row.total), failures: Number(row.failures) });
  }
  return map;
}

// ---------------------------------------------------------------------------
// Burn-rate window reads for the evaluator
// ---------------------------------------------------------------------------

/** Hourly tally rows for the last N hours for one uptime check. */
export async function getUptimeTallyWindow(
  orgId: string,
  checkId: string,
  hours: number,
  now: Date,
): Promise<TallyAggregate> {
  const db = await getDb();
  const since = new Date(now.getTime() - hours * 3_600_000).toISOString();
  const r = await db.query<{ total: string; failures: string }>(
    `SELECT SUM(probes) AS total, SUM(failures) AS failures
     FROM uptime_check_hourly
     WHERE org_id = $1 AND check_id = $2 AND hour >= $3`,
    [orgId, checkId, since],
  );
  return { total: Number(r.rows[0]?.total ?? 0), failures: Number(r.rows[0]?.failures ?? 0) };
}

/** Weighted entry-span totals for a service over the given window. */
export async function getServiceSpanWindow(
  orgId: string,
  service: string,
  durationMs: number,
  now: Date,
): Promise<TallyAggregate> {
  const db = await getDb();
  const since = new Date(now.getTime() - durationMs).toISOString();
  const r = await db.query<{ total: string; failures: string }>(
    `SELECT SUM(sample_weight)                                             AS total,
            SUM(CASE WHEN status_code = 'error' THEN sample_weight ELSE 0 END) AS failures
     FROM otel_spans
     WHERE org_id = $1
       AND service_name = $2
       AND kind IN ('server', 'consumer')
       AND start_at >= $3
       AND start_at <= $4`,
    [orgId, service, since, now.toISOString()],
  );
  return { total: Number(r.rows[0]?.total ?? 0), failures: Number(r.rows[0]?.failures ?? 0) };
}
