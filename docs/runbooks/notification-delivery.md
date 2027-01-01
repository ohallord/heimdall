---
title: Retry Heimdall Monitoring alert delivery from the outbox
description: How the Heimdall notification outbox retries alerts, how to check the queue and replay dead letters, plus webhook signatures and escalation.
---

# Notification delivery (outbox)

Alerts are written to a durable outbox (`notification_outbox`) before they are sent, so a failed send or a hub
restart does not lose them. Added in phase 33.

## How it works

- Each notification becomes one row per channel (`status = pending`). Pause, quiet hours and user channel
  preferences are applied when the row is created.
- A dispatcher in the hub process (started from `instrumentation.ts`) drains due rows every 10 s, and right after
  an alert is enqueued. Rows are claimed with a compare-and-swap on `claimed_until` (60 s lease), so two replicas
  or a restart never send the same row twice. A row whose dispatcher died mid-send is retried after the lease.
- A failed send is retried after 30 s, 60 s, 120 s ... capped at 1 h. After `HEIMDALL_OUTBOX_MAX_ATTEMPTS`
  (default 6) attempts the row becomes `dead` (dead letter). Blocked hosts, a removed or disabled channel, and webhook
  4xx replies (except 408/429) go dead at once.
- An identical notification still pending for the same channel is not queued twice. Delivered rows are purged after 7 days;
  dead rows are kept.
- Delivery is at-least-once: a crash between the remote accepting a message and the hub recording it can repeat one
  send. The webhook channel sends `X-Heimdall-Delivery` (stable per row) so receivers can drop repeats.
- While notifications are paused the dispatcher leaves rows queued; they send after unpause.
- Log lines are prefixed `[outbox]`. **Turn it off:** `HEIMDALL_DISABLE_OUTBOX_JOB=1` (rows then only drain via the
  immediate kick after enqueue).

## Check the queue

Run in the hub database (`psql`):

```sql
SELECT status, channel_kind, count(*), max(attempts) FROM notification_outbox GROUP BY 1, 2;
SELECT id, channel_kind, attempts, last_error, created_at FROM notification_outbox
 WHERE status = 'dead' ORDER BY created_at DESC LIMIT 20;
```

## Replay a dead letter

Fix the cause (channel URL, credentials, receiver down), then requeue:

```sql
UPDATE notification_outbox SET status = 'pending', attempts = 0, next_attempt_at = NOW(), claimed_until = NULL
 WHERE id = '<obx_id>';
```

Do not requeue old alerts in bulk; they can be stale.

## Generic webhook

Channel kind `webhook`, config `{ "url": "...", "secret": "..." }` (see the
[how-to](../user-guide/how-to.md#phone-and-on-call-channels)). Verify a request: compute
`HMAC-SHA256(secret, X-Heimdall-Timestamp + "." + raw body)` as hex and compare with the part after `sha256=` in
`X-Heimdall-Signature`; reject timestamps older than about 5 minutes. Targets go through the same SSRF guard as the other
channels (`HEIMDALL_ALLOW_PRIVATE_HOSTS`).

If you write your own receiver:

- The body arrives with `Transfer-Encoding: chunked` and no `Content-Length`. A server that requires a length answers
  `411`, and like any 4xx except 408 and 429 that is not retried.
- Check the signature against the raw bytes, before parsing the JSON.
- `kind` is `alert` or `recovery`. **Test alert** sends a normal signed `alert`.
- Reply 2xx within 5 seconds and do slow work afterwards.

## Escalation, acknowledge and maintenance windows (Phase 37)

- An escalation is a normal `notification_outbox` row for the escalate-to channel with `next_attempt_at` set N minutes
  ahead and `cancel_key = 'esc:<alert id>'`. Ack, recovery, dismiss and mute delete the pending row; once sent it is
  just a sent row. To see what is scheduled: `SELECT id, channel_id, next_attempt_at FROM notification_outbox
  WHERE status = 'pending' AND cancel_key IS NOT NULL;`.
- **Escalation never arrived:** escalation channel unset or disabled in Settings, the alert was acknowledged, recovered,
  dismissed or muted first, a maintenance window covered the host when the alert opened (no row is created), alerts are
  paused, or the delay has not elapsed. The setting only applies to alerts opened after it was saved.
- **Alert fired but no notification:** check Settings → Maintenance windows for a window on that host (or all hosts).
  The alert is still in the Alarms list. Delete the window to stop suppression for new alerts; alerts already
  suppressed are not re-sent.
- Not covered: uptime, security finding and UniFi alerts do not use windows or escalation yet.
- Audit actions: `alert.ack`, `alert.maintenance.create`, `alert.maintenance.delete`.

## Live check

Point a webhook channel at a test receiver, stop the receiver, fire an alert, restart the hub pod, start the receiver:
the alert arrives once (look for a single delivery id). `/api/v1/health` does not report a version, so verify the feature itself.
Note `POST /api/v1/alerts/test` sends directly and does not use the outbox.
