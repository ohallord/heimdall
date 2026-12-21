import { createHash } from "node:crypto";
import { getDb } from "@/lib/db/client";
import { listAlertChannels } from "@/lib/db/store";
import { newId } from "@/lib/ids";
import type { AlertChannelRow, NotificationPrefsRow } from "@/lib/db/types";
import { createChannel, type AlertPayload, type ChannelSendResult } from "./channels";
import { planDeliveries } from "./engine";
import { areAlertsPaused } from "./pause";

/** A claimed row stays ours for this long; a dispatcher that dies mid-send frees it after the lease. */
const CLAIM_LEASE_SECONDS = 60;
const DEFAULT_MAX_ATTEMPTS = 6;
const BATCH = 25;

export type OutboxRow = {
  id: string;
  org_id: string;
  channel_id: string;
  channel_kind: string;
  payload_json: string;
  overrides_json: string;
  dedupe_key: string;
  status: "pending" | "sent" | "dead";
  attempts: number;
  next_attempt_at: string;
  claimed_until: string | null;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
};

export function maxAttempts(): number {
  const n = Number(process.env.HEIMDALL_OUTBOX_MAX_ATTEMPTS);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_ATTEMPTS;
}

/** Seconds to wait after the nth failed attempt: 30, 60, 120, ... capped at one hour. */
export function backoffSeconds(attempts: number): number {
  return Math.min(30 * 2 ** Math.max(0, attempts - 1), 3600);
}

function dedupeKey(channelId: string, payload: AlertPayload): string {
  const basis = payload.dedupKey ?? `${payload.hostname ?? ""}|${payload.subject}|${payload.message}`;
  return createHash("sha256")
    .update(`${channelId}|${payload.kind ?? "alert"}|${basis}`)
    .digest("hex");
}

export type EnqueueOutboxInput = {
  channels: AlertChannelRow[];
  payload: AlertPayload;
  prefs?: NotificationPrefsRow[];
  now?: Date;
  /** Hold the rows until this time (escalation delay). */
  notBefore?: Date;
  /** Lets a pending row be cancelled later (ack, recovery). */
  cancelKey?: string;
};

/**
 * Persist one pending row per channel that should receive this notification (pause, quiet hours and
 * user preferences apply as for direct dispatch). An identical notification still pending for the same
 * channel is not queued twice. Returns the ids of rows created.
 */
export async function enqueueOutbox(input: EnqueueOutboxInput): Promise<string[]> {
  const now = input.now ?? new Date();
  const plan = planDeliveries(input.channels, input.payload, { prefs: input.prefs, now });
  if (plan.early || plan.deliveries.length === 0) return [];
  const db = await getDb();
  const ids: string[] = [];
  for (const { row, overrides } of plan.deliveries) {
    const id = newId("obx");
    const res = await db.query<{ id: string }>(
      `INSERT INTO notification_outbox
         (id, org_id, channel_id, channel_kind, payload_json, overrides_json, dedupe_key, next_attempt_at, created_at, cancel_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $9, $8, $10)
       ON CONFLICT (dedupe_key) WHERE status = 'pending' DO NOTHING
       RETURNING id`,
      [id, row.org_id, row.id, row.kind, JSON.stringify(input.payload), JSON.stringify(overrides), dedupeKey(row.id, input.payload), now.toISOString(), (input.notBefore ?? now).toISOString(), input.cancelKey ?? null],
    );
    if (res.rows[0]) ids.push(id);
  }
  return ids;
}

export async function listOutbox(orgId: string, status?: OutboxRow["status"], limit = 100): Promise<OutboxRow[]> {
  const db = await getDb();
  const res = await db.query<OutboxRow>(
    `SELECT * FROM notification_outbox WHERE org_id = $1 AND ($2::text IS NULL OR status = $2)
     ORDER BY created_at DESC, id DESC LIMIT $3`,
    [orgId, status ?? null, limit],
  );
  return res.rows;
}

export type DrainResult = { sent: number; retried: number; dead: number };
export type DrainOptions = { now?: Date; maxAttempts?: number; limit?: number };

async function attemptSend(row: OutboxRow, channels: Map<string, AlertChannelRow[]>): Promise<ChannelSendResult> {
  let list = channels.get(row.org_id);
  if (!list) {
    list = await listAlertChannels(row.org_id);
    channels.set(row.org_id, list);
  }
  const channelRow = list.find((c) => c.id === row.channel_id);
  if (!channelRow || !channelRow.enabled) {
    return { ok: false, channel: row.channel_kind, detail: "channel removed or disabled", retryable: false };
  }
  const config = {
    ...(JSON.parse(channelRow.config_json) as Record<string, unknown>),
    ...(JSON.parse(row.overrides_json) as Record<string, unknown>),
  };
  const payload = JSON.parse(row.payload_json) as AlertPayload;
  try {
    return await createChannel(channelRow.kind, config).send(payload, { deliveryId: row.id });
  } catch (err) {
    return { ok: false, channel: row.channel_kind, detail: err instanceof Error ? err.message : "send failed" };
  }
}

/**
 * Claim due rows and send them. Safe to run from several processes and after a restart: a row is
 * claimed with a compare-and-swap, success marks it sent, and only a row whose claim lease has
 * expired (dispatcher died mid-send) is picked up again. Leaves everything queued while paused.
 */
export async function drainOutbox(options: DrainOptions = {}): Promise<DrainResult> {
  const result: DrainResult = { sent: 0, retried: 0, dead: 0 };
  if (areAlertsPaused()) return result;
  const now = options.now ?? new Date();
  const max = options.maxAttempts ?? maxAttempts();
  const db = await getDb();
  const lease = new Date(now.getTime() + CLAIM_LEASE_SECONDS * 1000).toISOString();
  const claimed = await db.query<OutboxRow>(
    `UPDATE notification_outbox SET claimed_until = $2
     WHERE status = 'pending' AND next_attempt_at <= $1 AND (claimed_until IS NULL OR claimed_until <= $1)
       AND id IN (
         SELECT id FROM notification_outbox
         WHERE status = 'pending' AND next_attempt_at <= $1 AND (claimed_until IS NULL OR claimed_until <= $1)
         ORDER BY next_attempt_at ASC LIMIT $3 FOR UPDATE SKIP LOCKED
       )
     RETURNING *`,
    [now.toISOString(), lease, options.limit ?? BATCH],
  );
  const channels = new Map<string, AlertChannelRow[]>();
  for (const row of claimed.rows) {
    const r = await attemptSend(row, channels);
    const attempts = row.attempts + 1;
    if (r.ok) {
      await db.query(
        `UPDATE notification_outbox SET status = 'sent', attempts = $2, sent_at = $3, claimed_until = NULL, last_error = NULL WHERE id = $1`,
        [row.id, attempts, now.toISOString()],
      );
      result.sent++;
      continue;
    }
    const error = (r.detail ?? "send failed").slice(0, 500);
    if (r.retryable === false || attempts >= max) {
      await db.query(
        `UPDATE notification_outbox SET status = 'dead', attempts = $2, claimed_until = NULL, last_error = $3 WHERE id = $1`,
        [row.id, attempts, error],
      );
      console.error(`[outbox] dead letter ${row.id} (${row.channel_kind}) after ${attempts} attempt(s): ${error}`);
      result.dead++;
    } else {
      const next = new Date(now.getTime() + backoffSeconds(attempts) * 1000).toISOString();
      await db.query(
        `UPDATE notification_outbox SET attempts = $2, next_attempt_at = $3, claimed_until = NULL, last_error = $4 WHERE id = $1`,
        [row.id, attempts, next, error],
      );
      result.retried++;
    }
  }
  return result;
}

const g = globalThis as { __heimdallOutboxTimer?: ReturnType<typeof setInterval> };

// Last time the outbox dispatcher interval fired; used by deepHealth() (Phase 47).
let _outboxLastTickAt: Date | null = null;
let _outboxIntervalMs = 10_000;

/** Returns the last tick time and interval for the outbox dispatcher (Phase 47 deep health). */
export function outboxLastTick(): { lastTickAt: Date | null; intervalMs: number } {
  return { lastTickAt: _outboxLastTickAt, intervalMs: _outboxIntervalMs };
}

/** Drain now without blocking the caller (used right after enqueue so the common case is immediate). */
export function drainOutboxSoon(): void {
  void drainOutbox().catch((err) => {
    console.error("[outbox] drain failed:", err instanceof Error ? err.message : err);
  });
}

/** Periodic drain from instrumentation.ts: picks up retries and anything left by a previous process. */
export function startOutboxDispatcher(intervalMs = 10_000): void {
  if (g.__heimdallOutboxTimer) return;
  _outboxIntervalMs = intervalMs;
  let ticks = 0;
  g.__heimdallOutboxTimer = setInterval(() => {
    _outboxLastTickAt = new Date();
    drainOutboxSoon();
    // Roughly hourly: drop delivered rows past the keep window.
    if (++ticks % Math.ceil(3_600_000 / intervalMs) === 0) {
      void purgeSentOutbox().catch(() => {});
    }
  }, intervalMs);
  g.__heimdallOutboxTimer.unref?.();
  console.log("[outbox] dispatcher started");
  drainOutboxSoon();
}

/** Delete sent rows older than `days` (dead letters are kept for the admin to inspect). */
export async function purgeSentOutbox(days = 7): Promise<number> {
  const db = await getDb();
  const res = await db.query(
    `DELETE FROM notification_outbox WHERE status = 'sent' AND sent_at < NOW() - ($1::int * INTERVAL '1 day')`,
    [days],
  );
  return res.rowCount ?? 0;
}
