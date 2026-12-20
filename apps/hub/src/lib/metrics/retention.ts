import { getDb } from "@/lib/db/client";
import { getOrgSettings } from "@/lib/clusters/store";
import type { OtelMetricFilterConfig } from "@/lib/otel/filter";
import type { OtelSpanSamplingConfig } from "@/lib/otel/sampling";
import {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TRACES_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  MAX_TRACES_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  MIN_TRACES_RETENTION_DAYS,
} from "./retention-constants";

export {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TRACES_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  MAX_TRACES_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  MIN_TRACES_RETENTION_DAYS,
} from "./retention-constants";

export type OrgSettingsJson = {
  metricsRetentionDays?: number;
  /** Retention for log_events and closed alert_events (Phase 25). */
  logsRetentionDays?: number;
  /** Retention for otel_spans (Phase 29), 1–60 days, default 7. */
  tracesRetentionDays?: number;
  /** When true (default), new critical findings open Alarms. Superseded by findingsAlarmMinSeverity (Phase 40). */
  criticalFindingsToAlarms?: boolean;
  /**
   * Phase 40: minimum finding severity that opens an Alarm.
   * 'off' | 'low' | 'medium' | 'high' (default) | 'critical'
   * Back-compat: criticalFindingsToAlarms=false → 'off'; true/absent → 'high'.
   */
  findingsAlarmMinSeverity?: string;
  /** Seconds a breach must last before an alert opens (0 = immediately). Default 120. */
  alertSustainSeconds?: number;
  /** Phase 37 one-step escalation: channel to re-notify and minutes to wait for an ack. */
  alertEscalation?: { channelId: string | null; delayMinutes: number };
  /** Ingest-time OTel host-metric noise filter (partial override of the defaults). */
  otelMetricFilter?: Partial<OtelMetricFilterConfig>;
  /** Ingest-time OTel span sampling (partial override of the defaults). */
  otelSpanSampling?: Partial<OtelSpanSamplingConfig>;
};

export function clampRetentionDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_RETENTION_DAYS;
  return Math.min(
    MAX_RETENTION_DAYS,
    Math.max(MIN_RETENTION_DAYS, Math.round(days)),
  );
}

export function parseSettingsJson(raw: string | null | undefined): OrgSettingsJson {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as OrgSettingsJson;
  } catch {
    return {};
  }
}

export async function getMetricsRetentionDays(orgId: string): Promise<number> {
  const row = await getOrgSettings(orgId);
  const settings = parseSettingsJson(row.settings_json);
  if (settings.metricsRetentionDays == null) return DEFAULT_RETENTION_DAYS;
  return clampRetentionDays(settings.metricsRetentionDays);
}

export async function setMetricsRetentionDays(
  orgId: string,
  days: number,
): Promise<number> {
  const clamped = clampRetentionDays(days);
  const row = await getOrgSettings(orgId);
  const settings = parseSettingsJson(row.settings_json);
  settings.metricsRetentionDays = clamped;
  const db = await getDb();
  await db.query(
    `UPDATE org_settings
     SET settings_json = $2, updated_at = NOW()
     WHERE org_id = $1`,
    [orgId, JSON.stringify(settings)],
  );
  return clamped;
}

export async function getLogsRetentionDays(orgId: string): Promise<number> {
  const row = await getOrgSettings(orgId);
  const settings = parseSettingsJson(row.settings_json);
  if (settings.logsRetentionDays == null) return DEFAULT_RETENTION_DAYS;
  return clampRetentionDays(settings.logsRetentionDays);
}

export async function setLogsRetentionDays(
  orgId: string,
  days: number,
): Promise<number> {
  const clamped = clampRetentionDays(days);
  const row = await getOrgSettings(orgId);
  const settings = parseSettingsJson(row.settings_json);
  settings.logsRetentionDays = clamped;
  const db = await getDb();
  await db.query(
    `UPDATE org_settings
     SET settings_json = $2, updated_at = NOW()
     WHERE org_id = $1`,
    [orgId, JSON.stringify(settings)],
  );
  return clamped;
}

/**
 * Delete log lines, closed (non-open) alert events and audit entries older than the
 * org's logs retention. Open alarms are never purged.
 */
export async function purgeOrgLogsAndAlerts(
  orgId: string,
  now = Date.now(),
): Promise<{ logs: number; alerts: number }> {
  const days = await getLogsRetentionDays(orgId);
  const cutoff = new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
  const { guardedPurgeCutoff } = await import("@/lib/rollups/state");
  // Raw log lines wait for their daily rollup; alerts and audit follow the plain cutoff.
  const logCutoff = (await guardedPurgeCutoff(orgId, "log", new Date(cutoff))).toISOString();
  const db = await getDb();
  const logs = await db.query(
    `DELETE FROM log_events WHERE org_id = $1 AND observed_at < $2 RETURNING id`,
    [orgId, logCutoff],
  );
  const alerts = await db.query(
    `DELETE FROM alert_events
     WHERE org_id = $1 AND created_at < $2 AND status <> 'open'
     RETURNING id`,
    [orgId, cutoff],
  );
  // Audit entries share the logs retention window.
  const { purgeAudit } = await import("@/lib/audit/log");
  await purgeAudit(orgId, cutoff);
  return { logs: logs.rowCount ?? 0, alerts: alerts.rowCount ?? 0 };
}

/** Purge every org; used by the scheduled job so idle orgs are cleaned too. */
export async function purgeAllOrgs(now = Date.now()): Promise<void> {
  const db = await getDb();
  const orgs = await db.query<{ id: string }>(`SELECT id FROM organizations`);
  const { purgeOtelMetrics } = await import("@/lib/otel/ingest");
  const { purgeOtelSpans } = await import("@/lib/otel/traces");
  const { runOrgRollups, purgeOldRollups } = await import("@/lib/rollups");
  const narrow = await import("@/lib/otel/narrow");
  // Roll up first: the purges below only delete raw rows that are already rolled up.
  for (const { id } of orgs.rows) {
    try {
      await runOrgRollups(id, { now });
      await purgeOldRollups(id, now);
    } catch (err) {
      console.error(`[rollups] org ${id} failed`, err);
    }
  }
  // Narrow OTel points (Phase 26C): keep the next days' partitions ready, drop whole expired
  // day partitions (guarded by the rollup high-water mark), then purge the boundary below.
  try {
    await narrow.ensureOtelPartitions(now);
    await narrow.dropExpiredOtelPartitions(now);
  } catch (err) {
    console.error("[otel] partition maintenance failed", err);
  }
  for (const { id } of orgs.rows) {
    await maybePurgeOrgMetrics(id, now);
    await purgeOtelMetrics(id, now);
    await purgeOrgLogsAndAlerts(id, now);
    await purgeOtelSpans(id, now);
  }
  try {
    await narrow.cleanupOrphanOtelSeries(now);
  } catch (err) {
    console.error("[otel] orphan series cleanup failed", err);
  }
}

const lastPurgeByOrg = new Map<string, number>();
const PURGE_COOLDOWN_MS = 60 * 60 * 1000;

/** Throttled purge of samples older than org retention. */
export async function maybePurgeOrgMetrics(
  orgId: string,
  now = Date.now(),
): Promise<number> {
  const prev = lastPurgeByOrg.get(orgId);
  if (prev != null && now - prev < PURGE_COOLDOWN_MS) return 0;
  lastPurgeByOrg.set(orgId, now);

  const days = await getMetricsRetentionDays(orgId);
  const retentionCutoff = new Date(now - days * 24 * 60 * 60 * 1000);
  const { guardedPurgeCutoff } = await import("@/lib/rollups/state");
  const hourly = await guardedPurgeCutoff(orgId, "agent_metric", retentionCutoff);
  const mounts = await guardedPurgeCutoff(orgId, "agent_mount", retentionCutoff);
  const cutoff = new Date(Math.min(hourly.getTime(), mounts.getTime())).toISOString();
  const db = await getDb();
  const result = await db.query(
    `DELETE FROM agent_metric_samples
     WHERE org_id = $1 AND collected_at < $2`,
    [orgId, cutoff],
  );
  // Per-mount points follow the sample rows: same cutoff, same rollup guard (agent_mount).
  await db.query(
    `DELETE FROM agent_mount_points m USING agents a
     WHERE a.id = m.agent_id AND a.org_id = $1 AND m.collected_at < $2`,
    [orgId, cutoff],
  );
  // Phase 45: prune uptime hourly tally with the same retention window.
  await db.query(
    `DELETE FROM uptime_check_hourly WHERE org_id = $1 AND hour < $2`,
    [orgId, cutoff],
  );
  // Phase 38 tier 2 series: org window (60d default) for most, 14d for disk I/O and containers.
  const { purgeSeries } = await import("./series");
  await purgeSeries(orgId, days, now);
  return result.rowCount ?? 0;
}

/** Test helper */
export function resetPurgeCooldowns(): void {
  lastPurgeByOrg.clear();
}

export function clampTracesRetentionDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_TRACES_RETENTION_DAYS;
  return Math.min(
    MAX_TRACES_RETENTION_DAYS,
    Math.max(MIN_TRACES_RETENTION_DAYS, Math.round(days)),
  );
}

export async function getTracesRetentionDays(orgId: string): Promise<number> {
  const row = await getOrgSettings(orgId);
  const settings = parseSettingsJson(row.settings_json);
  if (settings.tracesRetentionDays == null) return DEFAULT_TRACES_RETENTION_DAYS;
  return clampTracesRetentionDays(settings.tracesRetentionDays);
}

export async function setTracesRetentionDays(
  orgId: string,
  days: number,
): Promise<number> {
  const clamped = clampTracesRetentionDays(days);
  const row = await getOrgSettings(orgId);
  const settings = parseSettingsJson(row.settings_json);
  settings.tracesRetentionDays = clamped;
  const db = await getDb();
  await db.query(
    `UPDATE org_settings
     SET settings_json = $2, updated_at = NOW()
     WHERE org_id = $1`,
    [orgId, JSON.stringify(settings)],
  );
  return clamped;
}

export async function getOtelMetricFilter(
  orgId: string,
): Promise<OtelMetricFilterConfig> {
  const { resolveFilterConfig } = await import("@/lib/otel/filter");
  const row = await getOrgSettings(orgId);
  return resolveFilterConfig(parseSettingsJson(row.settings_json));
}

export async function setOtelMetricFilter(
  orgId: string,
  patch: Partial<OtelMetricFilterConfig>,
): Promise<OtelMetricFilterConfig> {
  const { resolveFilterConfig } = await import("@/lib/otel/filter");
  const row = await getOrgSettings(orgId);
  const settings = parseSettingsJson(row.settings_json);
  settings.otelMetricFilter = { ...(settings.otelMetricFilter ?? {}), ...patch };
  const db = await getDb();
  await db.query(
    `UPDATE org_settings
     SET settings_json = $2, updated_at = NOW()
     WHERE org_id = $1`,
    [orgId, JSON.stringify(settings)],
  );
  return resolveFilterConfig(settings);
}

export async function getOtelSpanSampling(
  orgId: string,
): Promise<OtelSpanSamplingConfig> {
  const { resolveSamplingConfig } = await import("@/lib/otel/sampling");
  const row = await getOrgSettings(orgId);
  return resolveSamplingConfig(parseSettingsJson(row.settings_json));
}

export async function setOtelSpanSampling(
  orgId: string,
  patch: Partial<OtelSpanSamplingConfig>,
): Promise<OtelSpanSamplingConfig> {
  const { resolveSamplingConfig } = await import("@/lib/otel/sampling");
  const row = await getOrgSettings(orgId);
  const settings = parseSettingsJson(row.settings_json);
  settings.otelSpanSampling = { ...(settings.otelSpanSampling ?? {}), ...patch };
  const db = await getDb();
  await db.query(
    `UPDATE org_settings
     SET settings_json = $2, updated_at = NOW()
     WHERE org_id = $1`,
    [orgId, JSON.stringify(settings)],
  );
  return resolveSamplingConfig(settings);
}
