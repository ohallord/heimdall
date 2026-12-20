import { getDb } from "@/lib/db/client";
import { listAlertChannels } from "@/lib/db/store";
import { getOrgSettings } from "@/lib/clusters/store";
import { parseSettingsJson } from "@/lib/metrics/retention";
import type { AlertChannelRow, AlertEventRow, NotificationPrefsRow } from "@/lib/db/types";
import type { AlertPayload } from "./channels";
import { isInMaintenance } from "./maintenance";
import { drainOutboxSoon, enqueueOutbox } from "./outbox";
import { areAlertsPaused } from "./pause";
import { enqueueAlert } from "./queue";

/**
 * Phase 37 one-step escalation. If an alert is not acknowledged (and has not recovered) within
 * `delayMinutes`, the escalate-to channel is notified once. The delayed send is an outbox row (Phase 33),
 * so it survives a restart; ack, recovery and dismiss cancel it by deleting the pending row.
 */
export const MAX_ESCALATION_DELAY_MINUTES = 1440;
export const DEFAULT_ESCALATION_DELAY_MINUTES = 15;

export type EscalationSetting = { channelId: string | null; delayMinutes: number };

const cancelKeyFor = (eventId: string) => `esc:${eventId}`;

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { status: 400 });
}

export async function getEscalationSetting(orgId: string): Promise<EscalationSetting> {
  const row = await getOrgSettings(orgId);
  const raw = parseSettingsJson(row.settings_json).alertEscalation as Partial<EscalationSetting> | undefined;
  const delay = Number(raw?.delayMinutes);
  return {
    channelId: typeof raw?.channelId === "string" && raw.channelId ? raw.channelId : null,
    delayMinutes:
      Number.isInteger(delay) && delay >= 1 && delay <= MAX_ESCALATION_DELAY_MINUTES
        ? delay
        : DEFAULT_ESCALATION_DELAY_MINUTES,
  };
}

export async function setEscalationSetting(orgId: string, next: EscalationSetting): Promise<EscalationSetting> {
  if (!Number.isInteger(next.delayMinutes) || next.delayMinutes < 1 || next.delayMinutes > MAX_ESCALATION_DELAY_MINUTES) {
    throw badRequest(`delayMinutes must be 1 to ${MAX_ESCALATION_DELAY_MINUTES}`);
  }
  const db = await getDb();
  if (next.channelId) {
    const ch = await db.query(`SELECT 1 FROM alert_channels WHERE org_id = $1 AND id = $2`, [orgId, next.channelId]);
    if (ch.rows.length === 0) throw badRequest("channelId must belong to this organization");
  }
  const row = await getOrgSettings(orgId);
  const settings = parseSettingsJson(row.settings_json);
  settings.alertEscalation = { channelId: next.channelId, delayMinutes: next.delayMinutes };
  await db.query(`UPDATE org_settings SET settings_json = $2, updated_at = NOW() WHERE org_id = $1`, [
    orgId,
    JSON.stringify(settings),
  ]);
  return { channelId: next.channelId, delayMinutes: next.delayMinutes };
}

/** Delete pending escalation rows for these alerts. Returns how many were cancelled. */
export async function cancelEscalations(orgId: string, eventIds: string[]): Promise<number> {
  if (eventIds.length === 0) return 0;
  const db = await getDb();
  const res = await db.query(
    `DELETE FROM notification_outbox WHERE org_id = $1 AND status = 'pending' AND cancel_key = ANY($2::text[]) RETURNING id`,
    [orgId, eventIds.map(cancelKeyFor)],
  );
  return res.rows.length;
}

/** Acknowledge an alert in this org and cancel its pending escalation. Null when not found in the org. */
export async function ackAlertEvent(input: {
  orgId: string;
  eventId: string;
  ackedBy: string;
}): Promise<AlertEventRow | null> {
  const db = await getDb();
  const res = await db.query<AlertEventRow>(
    `UPDATE alert_events SET acked_at = COALESCE(acked_at, NOW()), acked_by = COALESCE(acked_by, $3)
     WHERE org_id = $1 AND id = $2 RETURNING *`,
    [input.orgId, input.eventId, input.ackedBy],
  );
  const row = res.rows[0] ?? null;
  if (row) await cancelEscalations(input.orgId, [input.eventId]);
  return row;
}

export type NotifyResult = "sent" | "maintenance" | "paused";

/**
 * Notify channels for a fired alert: suppressed inside a maintenance window (the caller still records
 * the event), otherwise sent via the outbox, plus one delayed escalation row when configured.
 */
export async function notifyAlert(input: {
  orgId: string;
  eventId: string;
  hostname?: string | null;
  channels: AlertChannelRow[];
  payload: AlertPayload;
  prefs?: NotificationPrefsRow[];
  now?: Date;
}): Promise<NotifyResult> {
  if (areAlertsPaused()) return "paused";
  const now = input.now ?? new Date();
  if (await isInMaintenance(input.orgId, input.hostname ?? input.payload.hostname, now)) return "maintenance";
  enqueueAlert({ channels: input.channels, payload: input.payload, prefs: input.prefs });
  try {
    const setting = await getEscalationSetting(input.orgId);
    if (!setting.channelId) return "sent";
    const all = await listAlertChannels(input.orgId);
    const target = all.find((c) => c.id === setting.channelId && c.enabled);
    if (!target) return "sent";
    await enqueueOutbox({
      channels: [target],
      payload: {
        ...input.payload,
        subject: `ESCALATED: ${input.payload.subject}`,
        message: `Not acknowledged after ${setting.delayMinutes} min. ${input.payload.message}`,
        dedupKey: `escalation:${input.eventId}`,
      },
      prefs: input.prefs,
      now,
      notBefore: new Date(now.getTime() + setting.delayMinutes * 60_000),
      cancelKey: cancelKeyFor(input.eventId),
    });
    drainOutboxSoon();
  } catch (err) {
    console.error("[escalation] schedule failed:", err instanceof Error ? err.message : err);
  }
  return "sent";
}
