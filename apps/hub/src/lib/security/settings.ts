import { getDb } from "@/lib/db/client";
import { getOrgSettings } from "@/lib/clusters/store";
import {
  parseSettingsJson,
  type OrgSettingsJson,
} from "@/lib/metrics/retention";

/** Ordered severity levels from least to most severe. */
export const SEVERITY_ORDER = ["off", "low", "medium", "high", "critical"] as const;
export type FindingsAlarmMinSeverity = (typeof SEVERITY_ORDER)[number];

export const DEFAULT_FINDINGS_ALARM_MIN_SEVERITY: FindingsAlarmMinSeverity = "high";

/** Legacy default: critical-only was equivalent to 'high' (high + critical both alarm). */
export const DEFAULT_CRITICAL_FINDINGS_TO_ALARMS = true;

/**
 * Derive FindingsAlarmMinSeverity from stored settings.
 * - `findingsAlarmMinSeverity` wins if present and valid.
 * - Otherwise back-compat: `criticalFindingsToAlarms: false` → 'off', true/absent → 'high'.
 */
export function minSeverityFromSettings(
  settings: OrgSettingsJson,
): FindingsAlarmMinSeverity {
  const stored = settings.findingsAlarmMinSeverity;
  if (stored && (SEVERITY_ORDER as readonly string[]).includes(stored)) {
    return stored as FindingsAlarmMinSeverity;
  }
  // Back-compat
  if (settings.criticalFindingsToAlarms === false) return "off";
  return DEFAULT_FINDINGS_ALARM_MIN_SEVERITY;
}

/** True when finding severity meets or exceeds the threshold. 'off' always returns false. */
export function findingMeetsThreshold(
  severity: string,
  min: FindingsAlarmMinSeverity,
): boolean {
  if (min === "off") return false;
  const minIdx = SEVERITY_ORDER.indexOf(min);
  const sevIdx = SEVERITY_ORDER.indexOf(severity as FindingsAlarmMinSeverity);
  if (minIdx < 0 || sevIdx < 0) return false;
  return sevIdx >= minIdx;
}

/** Map a finding severity to the alarm severity vocabulary ('critical' | 'warning'). */
export function findingToAlarmSeverity(severity: string): "critical" | "warning" {
  return severity === "critical" ? "critical" : "warning";
}

export async function getMinSeverityForAlarms(
  orgId: string,
): Promise<FindingsAlarmMinSeverity> {
  const row = await getOrgSettings(orgId);
  return minSeverityFromSettings(parseSettingsJson(row.settings_json));
}

export async function setMinSeverityForAlarms(
  orgId: string,
  min: FindingsAlarmMinSeverity,
): Promise<FindingsAlarmMinSeverity> {
  const row = await getOrgSettings(orgId);
  const settings = parseSettingsJson(row.settings_json);
  settings.findingsAlarmMinSeverity = min;
  // Keep criticalFindingsToAlarms in sync for back-compat readers
  settings.criticalFindingsToAlarms = min !== "off";
  const db = await getDb();
  await db.query(
    `UPDATE org_settings
     SET settings_json = $2, updated_at = NOW()
     WHERE org_id = $1`,
    [orgId, JSON.stringify(settings)],
  );
  return min;
}

// ---------------------------------------------------------------------------
// Legacy API surface kept for back-compat callers
// ---------------------------------------------------------------------------

/** @deprecated Use getMinSeverityForAlarms instead. */
export function criticalFindingsToAlarmsEnabled(
  settings: OrgSettingsJson,
): boolean {
  return minSeverityFromSettings(settings) !== "off";
}

/** @deprecated Use getMinSeverityForAlarms instead. */
export async function getCriticalFindingsToAlarms(
  orgId: string,
): Promise<boolean> {
  return (await getMinSeverityForAlarms(orgId)) !== "off";
}

/** @deprecated Use setMinSeverityForAlarms instead. Maps false→off, true→high. */
export async function setCriticalFindingsToAlarms(
  orgId: string,
  enabled: boolean,
): Promise<boolean> {
  await setMinSeverityForAlarms(orgId, enabled ? DEFAULT_FINDINGS_ALARM_MIN_SEVERITY : "off");
  return enabled;
}
