/**
 * The "Agent offline" rule. Every other host rule is evaluated when a sample arrives; a silent
 * agent sends nothing, so this one runs on a timer and compares `agents.last_seen_at`.
 */
import { channelsForRule } from "@/lib/alerts/custom-rules";
import { evaluateRule } from "@/lib/alerts/engine";
import { cancelEscalations, notifyAlert } from "@/lib/alerts/escalation";
import { alertFingerprint } from "@/lib/alerts/fingerprint";
import { alertDeepLink, formatDuration, formatTimestamp } from "@/lib/alerts/format";
import { isInMaintenance } from "@/lib/alerts/maintenance";
import { areAlertsPaused } from "@/lib/alerts/pause";
import { enqueueAlert } from "@/lib/alerts/queue";
import { buildRecoveryPayloads } from "@/lib/alerts/recovery";
import { getDb } from "@/lib/db/client";
import {
  insertAlertEvent,
  isFingerprintMuted,
  listAlertChannels,
  listNotificationPrefs,
  type ResolvedAlertEvent,
} from "@/lib/db/store";
import type { AgentRow, AlertEventStatus, AlertRuleRow } from "@/lib/db/types";
import { newId } from "@/lib/ids";

export const AGENT_OFFLINE_METRIC = "agent_offline_minutes";

type EventRow = {
  id: string;
  status: AlertEventStatus;
  created_at: string | Date;
  payload_json: string;
  fingerprint: string;
  severity: string;
};

/** Newest event for this agent's offline identity, in any status. */
async function latestEvent(orgId: string, fingerprint: string): Promise<EventRow | null> {
  const db = await getDb();
  const r = await db.query<EventRow>(
    `SELECT id, status, created_at, payload_json, fingerprint, severity FROM alert_events
     WHERE org_id = $1 AND fingerprint = $2 ORDER BY created_at DESC LIMIT 1`,
    [orgId, fingerprint],
  );
  return r.rows[0] ?? null;
}

async function openAlarm(rule: AlertRuleRow, agent: AgentRow, minutes: number, fingerprint: string): Promise<void> {
  const orgId = rule.org_id;
  const lastSeen = new Date(agent.last_seen_at);
  if (await isFingerprintMuted(orgId, fingerprint)) return;
  const latest = await latestEvent(orgId, fingerprint);
  if (latest?.status === "open" || latest?.status === "muted") return;
  // A dismissed alarm stays quiet for the rest of that outage.
  if (latest?.status === "dismissed" && new Date(latest.created_at) > lastSeen) return;

  const eventId = newId("evt");
  // Insert first: a failed insert must not notify for an alarm that does not exist.
  await insertAlertEvent({
    id: eventId,
    orgId,
    ruleId: rule.id,
    severity: "warning",
    message: `${AGENT_OFFLINE_METRIC} ${rule.operator} ${rule.alarm_threshold ?? rule.threshold} (observed ${minutes})`,
    fingerprint,
    payload: {
      agentId: agent.id,
      hostname: agent.hostname,
      sample: { metric: AGENT_OFFLINE_METRIC, value: minutes },
      band: "alarm",
    },
  });
  const [channels, prefs] = await Promise.all([listAlertChannels(orgId), listNotificationPrefs(orgId)]);
  await notifyAlert({
    orgId,
    eventId,
    hostname: agent.hostname,
    channels: channelsForRule(rule, channels),
    prefs,
    payload: {
      subject: `${rule.name} on ${agent.hostname}`,
      message: `${agent.hostname} has not reported for ${minutes} minutes.`,
      severity: "warning",
      hostname: agent.hostname,
      deepLink: alertDeepLink(eventId),
      fields: [
        { label: "Host", value: agent.hostname },
        { label: "Last seen", value: formatTimestamp(lastSeen) },
        { label: "Silent for", value: formatDuration(minutes * 60_000) },
      ],
    },
  });
}

/** Close open offline alarms for agents that are back, revoked or deleted. */
async function closeAlarms(rule: AlertRuleRow, agents: Map<string, AgentRow>, now: Date): Promise<void> {
  const orgId = rule.org_id;
  const db = await getDb();
  const open = await db.query<EventRow>(
    `SELECT id, status, created_at, payload_json, fingerprint, severity FROM alert_events
     WHERE org_id = $1 AND rule_id = $2 AND status IN ('open', 'muted') AND fingerprint IS NOT NULL`,
    [orgId, rule.id],
  );
  for (const row of open.rows) {
    const payload = JSON.parse(row.payload_json) as ResolvedAlertEvent["payload"];
    if (!payload.agentId) continue;
    const agent = agents.get(payload.agentId);
    // Judged on the real silence, so a hub restart never resolves an alarm for a dead agent.
    if (agent && isSilent(rule, silentMinutes(new Date(agent.last_seen_at), now))) continue;
    // Conditional on status so a concurrent metrics ingest cannot resolve (and notify) twice.
    const res = await db.query<{ id: string }>(
      `UPDATE alert_events SET status = 'resolved', resolved_at = $3, muted_until = NULL
       WHERE org_id = $1 AND id = $2 AND status IN ('open', 'muted') RETURNING id`,
      [orgId, row.id, now.toISOString()],
    );
    if (res.rows.length === 0) continue;
    await cancelEscalations(orgId, [row.id]).catch(() => 0);
    if (!agent || (await isInMaintenance(orgId, agent.hostname, now))) continue;
    const [channels, prefs] = await Promise.all([listAlertChannels(orgId), listNotificationPrefs(orgId)]);
    const payloads = buildRecoveryPayloads({
      resolved: [
        {
          id: row.id,
          ruleId: rule.id,
          fingerprint: row.fingerprint,
          severity: row.severity,
          previousStatus: row.status,
          createdAt: new Date(row.created_at).toISOString(),
          payload,
        },
      ],
      rules: [rule],
      hostname: agent.hostname,
      samples: [],
      now,
    });
    for (const recovery of payloads) {
      enqueueAlert({ channels: channelsForRule(rule, channels), payload: recovery, prefs });
    }
  }
}

function silentMinutes(since: Date, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - since.getTime()) / 60_000));
}

/** Threshold comparison alone; whether the rule may raise is decided separately. */
function isSilent(rule: AlertRuleRow, minutes: number): boolean {
  return evaluateRule({ ...rule, enabled: true }, { metric: AGENT_OFFLINE_METRIC, value: minutes });
}

/**
 * One pass over every org. `startedAt` is when this hub began listening: silence is only counted
 * from then when raising, so an outage of the hub does not mark every agent offline.
 */
export async function evaluateOfflineAgents(now: Date, opts: { startedAt: Date }): Promise<void> {
  const db = await getDb();
  const rules = (
    await db.query<AlertRuleRow>(`SELECT * FROM alert_rules WHERE metric = $1 AND kind = 'builtin'`, [
      AGENT_OFFLINE_METRIC,
    ])
  ).rows;
  for (const rule of rules) {
    try {
      const agents = (
        await db.query<AgentRow>(`SELECT * FROM agents WHERE org_id = $1 AND revoked_at IS NULL`, [rule.org_id])
      ).rows;
      await closeAlarms(rule, new Map(agents.map((a) => [a.id, a])), now);
      if (!rule.enabled || areAlertsPaused()) continue;
      for (const agent of agents) {
        const lastSeen = new Date(agent.last_seen_at);
        const heardFrom = lastSeen > opts.startedAt ? lastSeen : opts.startedAt;
        if (!isSilent(rule, silentMinutes(heardFrom, now))) continue;
        const fingerprint = alertFingerprint({
          orgId: rule.org_id,
          ruleOrSource: rule.id,
          agentOrAlarmId: agent.id,
          metricOrName: AGENT_OFFLINE_METRIC,
        });
        await openAlarm(rule, agent, silentMinutes(lastSeen, now), fingerprint);
      }
    } catch (err) {
      console.error(`[agent-offline] org=${rule.org_id} pass failed`, err instanceof Error ? err.message : err);
    }
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
let busy = false;

/** Poll once a minute from instrumentation. Overlapping passes in one process are skipped. */
export function startAgentOfflineScheduler(intervalMs = 60_000): void {
  if (timer) return;
  const startedAt = new Date();
  timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await evaluateOfflineAgents(new Date(), { startedAt });
    } catch (err) {
      console.error("[agent-offline] scheduler pass failed", err);
    } finally {
      busy = false;
    }
  }, intervalMs);
  timer.unref?.();
  console.log("[agent-offline] scheduler started");
}
