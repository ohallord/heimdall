import { getDb } from "@/lib/db/client";

/** What a rollup covers. Hourly kinds are rolled by hour, daily kinds by UTC day. */
export type RollupKind =
  | "agent_metric"
  | "agent_mount"
  | "agent_series"
  | "otel_metric"
  | "otel_span"
  | "log";

export const HOURLY_KINDS: RollupKind[] = ["agent_metric", "agent_mount", "agent_series", "otel_metric"];
export const DAILY_KINDS: RollupKind[] = ["otel_span", "log"];
export const ALL_KINDS: RollupKind[] = [...HOURLY_KINDS, ...DAILY_KINDS];

/** Hourly and daily rollups are kept 13 months; purged at 400 days. */
export const ROLLUP_RETENTION_DAYS = 400;

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** HEIMDALL_DISABLE_ROLLUP_JOB=1 turns off the job and the purge guard that depends on it. */
export function rollupEnabled(): boolean {
  return process.env.HEIMDALL_DISABLE_ROLLUP_JOB !== "1";
}

/** Everything before the returned instant has been rolled up; null if never run. */
export async function getHighWater(orgId: string, kind: RollupKind): Promise<Date | null> {
  const db = await getDb();
  const res = await db.query<{ high_water: string }>(
    `SELECT high_water FROM rollup_state WHERE org_id = $1 AND kind = $2`,
    [orgId, kind],
  );
  return res.rows[0] ? new Date(res.rows[0].high_water) : null;
}

export async function setHighWater(orgId: string, kind: RollupKind, at: Date): Promise<void> {
  const db = await getDb();
  await db.query(
    `INSERT INTO rollup_state (org_id, kind, high_water) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, kind) DO UPDATE SET high_water = EXCLUDED.high_water, updated_at = NOW()`,
    [orgId, kind, at.toISOString()],
  );
}

/**
 * Safety net for raw purges: never delete rows newer than the rollup high-water mark.
 * Returns the retention cutoff, lowered to the high-water mark if rollups have not
 * caught up (epoch when they never ran). Unchanged when the rollup job is disabled.
 */
export async function guardedPurgeCutoff(
  orgId: string,
  kind: RollupKind,
  cutoff: Date,
): Promise<Date> {
  if (!rollupEnabled()) return cutoff;
  const hw = await getHighWater(orgId, kind);
  const limit = hw ?? new Date(0);
  return limit < cutoff ? limit : cutoff;
}
