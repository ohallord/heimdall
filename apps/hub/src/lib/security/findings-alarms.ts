import { alertFingerprint } from "@/lib/alerts/fingerprint";
import type { AlertPayload } from "@/lib/alerts/channels";
import { alertDeepLink } from "@/lib/alerts/format";
import { enqueueAlert } from "@/lib/alerts/queue";
import { getDb } from "@/lib/db/client";
import {
  insertAlertEvent,
  isFingerprintMuted,
  listAlertChannels,
  listNotificationPrefs,
} from "@/lib/db/store";
import type { VulnFindingRow } from "@/lib/db/types";
import { newId } from "@/lib/ids";
import {
  findingMeetsThreshold,
  findingToAlarmSeverity,
  getMinSeverityForAlarms,
  SEVERITY_ORDER,
} from "./settings";

export function findingAlertFingerprint(input: {
  orgId: string;
  source: string;
  agentId: string | null;
  resource: string | null;
  externalId: string;
}): string {
  return alertFingerprint({
    orgId: input.orgId,
    ruleOrSource: `finding:${input.source}`,
    agentOrAlarmId: input.agentId?.trim() || input.resource?.trim() || "none",
    metricOrName: input.externalId,
  });
}

/** More alarms than this from one batch become a summary instead. */
const SUMMARY_THRESHOLD = 10;

async function hasActiveFingerprintAlarm(
  orgId: string,
  fingerprint: string,
): Promise<boolean> {
  const db = await getDb();
  const result = await db.query<{ id: string }>(
    `SELECT id FROM alert_events
     WHERE org_id = $1 AND fingerprint = $2 AND status IN ('open', 'muted')
     ORDER BY created_at DESC
     LIMIT 1`,
    [orgId, fingerprint],
  );
  return Boolean(result.rows[0]);
}

type AlarmFinding = Pick<
  VulnFindingRow,
  | "id"
  | "source"
  | "external_id"
  | "title"
  | "severity"
  | "resource"
  | "cve"
  | "agent_id"
  | "package_name"
>;

/** True when the fingerprint is muted or already has an active alarm. */
async function isSuppressed(orgId: string, fingerprint: string): Promise<boolean> {
  return (
    (await isFingerprintMuted(orgId, fingerprint)) ||
    (await hasActiveFingerprintAlarm(orgId, fingerprint))
  );
}

async function notify(orgId: string, payload: AlertPayload): Promise<void> {
  const [channels, prefs] = await Promise.all([
    listAlertChannels(orgId),
    listNotificationPrefs(orgId),
  ]);
  enqueueAlert({ channels, prefs, payload });
}

/**
 * Raise the Alarms for one upsert batch's new, reopened and severity-raised findings. Up to
 * SUMMARY_THRESHOLD each gets its own; beyond that there is one summary per source and agent and
 * no per-finding alarm, so a first scan does not flood the channels. Returns the alarms raised.
 */
export async function raiseFindingAlarms(
  orgId: string,
  findings: AlarmFinding[],
): Promise<number> {
  // Keyed by fingerprint: the same CVE on two targets is one alarm.
  const eligible = new Map<string, AlarmFinding>();
  if (findings.length > SUMMARY_THRESHOLD) {
    const minSeverity = await getMinSeverityForAlarms(orgId);
    for (const finding of findings) {
      if (!findingMeetsThreshold(finding.severity, minSeverity)) continue;
      const fingerprint = findingAlertFingerprint({
        orgId,
        source: finding.source,
        agentId: finding.agent_id,
        resource: finding.resource,
        externalId: finding.external_id,
      });
      if (eligible.has(fingerprint) && finding.severity !== "critical") continue;
      if (await isSuppressed(orgId, fingerprint)) continue;
      eligible.set(fingerprint, finding);
    }
  }

  if (eligible.size <= SUMMARY_THRESHOLD) {
    let raised = 0;
    for (const finding of findings) {
      if ((await maybeRaiseFindingAlarm(orgId, finding)).raised) raised += 1;
    }
    return raised;
  }

  const groups = new Map<string, AlarmFinding[]>();
  for (const finding of eligible.values()) {
    const key = JSON.stringify([finding.source, finding.agent_id]);
    const group = groups.get(key);
    if (group) group.push(finding);
    else groups.set(key, [finding]);
  }
  let raised = 0;
  for (const group of groups.values()) {
    if (await raiseSummaryAlarm(orgId, group)) raised += 1;
  }
  return raised;
}

async function raiseSummaryAlarm(orgId: string, group: AlarmFinding[]): Promise<boolean> {
  const { source, agent_id: agentId } = group[0]!;
  // The prefix keeps this apart from finding fingerprints, which are bare hashes.
  const fingerprint = `finding-summary:${alertFingerprint({
    orgId,
    ruleOrSource: `finding-summary:${source}`,
    agentOrAlarmId: agentId ?? "none",
    metricOrName: "summary",
  })}`;
  // Only a mute holds a summary back. An open one must not: this group is all new, reopened or
  // raised findings, which an earlier summary did not report.
  if (await isFingerprintMuted(orgId, fingerprint)) return false;

  let hostname: string | null = null;
  if (agentId) {
    const db = await getDb();
    const agent = await db.query<{ hostname: string }>(
      `SELECT hostname FROM agents WHERE org_id = $1 AND id = $2`,
      [orgId, agentId],
    );
    hostname = agent.rows[0]?.hostname ?? agentId;
  }
  const counts = SEVERITY_ORDER.toReversed()
    .map((severity) => ({
      severity,
      count: group.filter((f) => f.severity === severity).length,
    }))
    .filter((c) => c.count > 0);
  const alarmSeverity = findingToAlarmSeverity(counts[0]!.severity);
  const subject = `${group.length} new or raised ${source} findings${hostname ? ` on ${hostname}` : ""}`;
  const message = `${subject}: ${counts.map((c) => `${c.count} ${c.severity}`).join(", ")}`;
  const eventId = newId("evt");
  await insertAlertEvent({
    id: eventId,
    orgId,
    ruleId: null,
    severity: alarmSeverity,
    message,
    fingerprint,
    payload: {
      source: "finding",
      summary: true,
      findingSource: source,
      agentId,
      hostname,
      counts: Object.fromEntries(counts.map((c) => [c.severity, c.count])),
    },
  });
  await notify(orgId, {
    subject: subject.slice(0, 200),
    message: message.slice(0, 500),
    severity: alarmSeverity,
    deepLink: alertDeepLink(eventId),
    fields: [
      { label: "Source", value: source },
      ...counts.map((c) => ({
        label: c.severity[0]!.toUpperCase() + c.severity.slice(1),
        value: String(c.count),
      })),
      ...(hostname ? [{ label: "Host", value: hostname }] : []),
    ],
  });
  return true;
}

/**
 * Raise an Alarm for a finding that meets the org's minimum-severity threshold.
 * Also handles reopened findings and severity-raised findings.
 * No-ops for sub-threshold, muted fingerprints, or existing open alarms.
 */
export async function maybeRaiseFindingAlarm(
  orgId: string,
  finding: AlarmFinding,
): Promise<{ raised: boolean; eventId?: string; suppressed?: boolean }> {
  const minSeverity = await getMinSeverityForAlarms(orgId);
  if (!findingMeetsThreshold(finding.severity, minSeverity)) {
    return { raised: false };
  }

  const fingerprint = findingAlertFingerprint({
    orgId,
    source: finding.source,
    agentId: finding.agent_id,
    resource: finding.resource,
    externalId: finding.external_id,
  });

  if (await isFingerprintMuted(orgId, fingerprint)) {
    return { raised: false, suppressed: true };
  }
  if (await hasActiveFingerprintAlarm(orgId, fingerprint)) {
    return { raised: false, suppressed: true };
  }

  const alarmSeverity = findingToAlarmSeverity(finding.severity);
  const eventId = newId("evt");
  const message = `${finding.severity} ${finding.source}: ${finding.title}`.slice(
    0,
    2000,
  );
  await insertAlertEvent({
    id: eventId,
    orgId,
    ruleId: null,
    severity: alarmSeverity,
    message,
    fingerprint,
    payload: {
      source: "finding",
      findingId: finding.id,
      findingSource: finding.source,
      externalId: finding.external_id,
      cve: finding.cve,
      resource: finding.resource,
      agentId: finding.agent_id,
      packageName: finding.package_name,
    },
  });

  await notify(orgId, {
    subject: `${finding.severity} finding: ${finding.title}`.slice(0, 200),
    message: message.slice(0, 500),
    severity: alarmSeverity,
    deepLink: alertDeepLink(eventId),
    fields: [
      { label: "Source", value: finding.source },
      { label: "Severity", value: finding.severity },
      ...(finding.cve ? [{ label: "CVE", value: finding.cve }] : []),
      ...(finding.resource
        ? [{ label: "Resource", value: finding.resource }]
        : []),
      ...(finding.package_name
        ? [{ label: "Package", value: finding.package_name }]
        : []),
      ...(finding.agent_id
        ? [{ label: "Agent", value: finding.agent_id }]
        : []),
      { label: "Finding", value: finding.id },
    ],
  });

  return { raised: true, eventId };
}
