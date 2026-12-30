---
title: Create custom metric and log alert rules in Heimdall Monitoring
description: How custom metric and log alert rules are stored and evaluated in Heimdall, and what to check when a rule does not fire or notify.
---

# Custom alert rules

User-defined rules from Dashboard → Settings → Custom alert rules (API `/api/v1/alerts/rules`).

## How they are stored and evaluated

- Rows live in `alert_rules` with `kind` = `custom_metric` or `custom_log` (built-ins are `builtin`, the default),
  plus `severity`, `channel_ids` (JSON array of `alert_channels` ids, NULL = all) and `log_pattern`.
- Metric rules run in the same loop as the built-ins in metrics ingest: sustain window (the rule's own, else the org's),
  cooldown, mute by fingerprint, global pause, auto-recovery and the recovery notice. Fingerprints use the rule id, so
  a custom rule on `cpu_percent` has its own alert identity next to the built-in High CPU rule.
- Log rules run in logs ingest after the built-in pack: a case-insensitive literal substring match (no regex, 120 chars
  max, so ingest cannot be slowed by a pattern), then cooldown, mute and pause. Event style, no sustain window.
- Notifications go through the outbox, filtered to the rule's channels first. Quiet hours suppress warning rules;
  critical rules still notify.
- Built-in seeding (`ensureRules`, band migration, log pack) only looks at `kind = 'builtin'`, so a custom rule on the
  same metric never blocks a built-in.

## Troubleshooting

- **Rule never fires:** check it is enabled, the metric is reported by the agent, the sustain window has elapsed, and
  alerts are not paused. A muted fingerprint and the 15 minute cooldown also hold repeats back.
- **Fired but nothing arrived:** quiet hours (warning severity), the rule's channel selection, or the outbox
  (see [notification-delivery.md](notification-delivery.md)).
- **Delete a rule:** `DELETE /api/v1/alerts/rules/<id>`. Old alarms stay in history with no rule name. Built-in rules
  cannot be deleted (404).
- Audit trail: `alert.rule.create`, `alert.rule.update`, `alert.rule.delete` in the audit log.
