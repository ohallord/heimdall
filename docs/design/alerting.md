---
title: Heimdall Monitoring alerting design, rules, and delivery
description: "How Heimdall alerting works: built-in rules, warn and alarm bands, fingerprints, sustain windows, delivery, quiet hours, mute and recovery."
---

# Alerting design

Source: `apps/hub/src/lib/alerts/`, evaluation in `src/lib/metrics/ingest.ts` and `src/lib/logs/ingest.ts` (agent offline: `src/lib/alerts/agent-offline.ts`, on a timer).

## Goals

- **Few, correct notifications.** Notify only when a human should act: red band, abnormal exits, real threats.
- **One identity per problem.** Mute, dedupe and recovery all key off the same fingerprint.
- **Ingest never waits on delivery.** SMTP or webhook slowness must not slow agents.
- **Self-healing console.** Alarms that clear on their own are marked recovered without anyone clicking.

## Vocabulary

| Term | Meaning |
| --- | --- |
| **Rule** | `alert_rules` row: metric, operator (`gt` `gte` `lt` `lte` `eq`), alarm threshold, optional warn threshold, enabled |
| **Threshold sample** | `(metric, value)` derived from an ingest. Some metrics carry a suffix per instance: `disk_percent:/var`, `mount_missing:/boot`, `container_exited:web` |
| **Band** | For rules with a warn threshold: `green` < warn ≤ `yellow` < alarm ≤ `red` |
| **Alert event** | `alert_events` row (an "alarm" in the UI) with `status` `open`, `resolved`, `dismissed`, plus `muted_until` |
| **Fingerprint** | `sha256(org | rule-or-source | agent-or-alarm | metric-or-name)` |

## Built-in rules

These are created per org on first ingest (`ensureHostMetricRules`):

| Rule | Metric | Default |
| --- | --- | --- |
| Agent offline | `agent_offline_minutes` (see [Agent offline](#agent-offline)) | ≥ 5 |
| High CPU | `cpu_percent` | warn 85, alarm 95 |
| High memory | `mem_percent` | warn 90, alarm 98 |
| High disk | `disk_percent` (matches every `disk_percent:<mount>`) | warn 90, alarm 98 |
| Mount missing | `mount_missing` (matches each `mount_missing:<path>`) | ≥ 1 |
| Container exited | `container_exited` (matches each `container_exited:<name>`) | ≥ 1 |
| Container OOM | `container_oom` | ≥ 1 |
| Container restart loop | `container_restart_loop` | ≥ 1 |
| Container memory vs limit | `container_mem_limit_pct` | ≥ 90 |
| K8s API unreachable | `k8s_apiserver_unreachable` | ≥ 1 |
| K8s node not Ready | `k8s_node_not_ready` | ≥ 1 |
| K8s pod Pending | `k8s_pod_pending` | ≥ 1 |
| K8s pod CrashLoop | `k8s_pod_crashloop` | ≥ 1 |
| K8s deployment unhealthy | `k8s_deployment_unhealthy` | ≥ 1 |

The host band defaults follow Netdata's conventions. Operators can change thresholds or disable rules. Operators can also create custom rules (`lib/alerts/custom-rules.ts`): a metric rule (`cpu_percent`, `mem_percent`, `disk_percent`, `container_mem_limit_pct`, `container_cpu_pct`, `container_restart_loop`, `container_oom`) or a case-insensitive log substring rule, each with its own severity and channels. The limit is 100 per org.

Other alarm sources do not use `alert_rules` thresholds but share the event table and dispatch path:

- **Log rules** (`lib/logs/rules.ts`): a matching line with `alert !== false`.
- **UniFi**: critical severity events.
- **Security findings**: new findings at or above `findingsAlarmMinSeverity` (default `high`; `off` disables).
- **Uptime checks** that are down.
- **Predictive** (`lib/alerts/predictive.ts`): disk forecast to reach 95% within 14 days (critical within 3), CPU or memory unusual for the hour, and HTTPS certificate expiry.
- **SLO burn rate** (`lib/slo/evaluator.ts`).

## Evaluation pipeline (per metrics ingest)

```
samples = derive(host, containers, k8s)

# 1. Recovery
for each (sample, enabled matching rule):
    fingerprint → breaching   if band ∈ {yellow, red} or binary rule true
                → healthy     otherwise
    breaching: markBreach (sustain clock) ; healthy: clearBreach
resolve open events that are not breaching (status=resolved, resolved_at):
    cpu / mem / disk only when this ingest has a healthy sample
    event-style metrics (mount, container, k8s, …) also when the metric is absent
queue "Recovered" for resolved events that had notified (not yellow, not muted), one per fingerprint

# 2. New breaches (skipped entirely while paused)
for each (sample, rule) breaching:
    skip unless the breach has lasted the sustain window
        (org default 120s; a rule's own window wins; 0 = first sample)
        agent_offline_minutes is evaluated on a timer instead (see Agent offline)
    cooldown key = org:rule:agent:metric:{warn|alarm}; skip if fired < 15 min ago
    skip if fingerprint muted (muted_until > now)
    insert alert_event (severity critical for red band, warning otherwise)
    if alarm (red or binary): enqueueAlert(...)        # yellow = history only
```

Design notes:

- **Sustain is in-process**, same as cooldown (`apps/hub/src/lib/alerts/sustain.ts`). A healthy sample deletes the clock. A sample missing for longer than 5 minutes (`SUSTAIN_STALE_MS`) starts a new one; a shorter gap continues the old clock. A hub restart restarts the clock. The alert is delayed, not duplicated. The org default is 120 seconds (`DEFAULT_ALERT_SUSTAIN_SECONDS`). Settings → Alert sustain window changes it for the org. CPU, memory and disk rules can override it under Host thresholds.
- **Suffixed metrics give one alarm per instance.** A host with two full disks gets two alarms, and each recovers on its own. The rule still matches by prefix, so one "High disk" rule covers all mounts.
- **Container exits** are decided by the hub, never trusted from the agent (`markContainerExitAlerts`). A stopped container is flagged only if the exit was abnormal (non-zero code, or state `dead`) **and** it happened while monitored: it was running in the previous snapshot, it finished after that snapshot, or it was already flagged. Containers that were stopped before monitoring began, or that exited 0, do not alarm. `container_exited` recovers when the container runs again or is removed.
- **Cooldown** is held in memory per process. It limits both notifications and new event rows for the same identity to one per 15 minutes. It resets when the hub restarts.
- **Warn band** events are recorded so history and the console show trends, but they never notify, and recovering from yellow never sends a recovery notice.

## Agent offline

A silent agent sends no samples, so `agent_offline_minutes` is not part of the ingest pipeline. `lib/alerts/agent-offline.ts` runs once a minute in the hub and compares each agent's `last_seen_at` with the rule (default ≥ 5 minutes).

- One open alarm per agent. It resolves, with a recovery notice, when the agent reports again.
- Silence is counted from the later of `last_seen_at` and the hub's start, so a hub outage does not mark every agent offline. Open alarms are judged on the real silence.
- Dismissing the alarm keeps it quiet until the agent has reported and gone silent again. Muting and maintenance windows apply as for other rules.
- Revoking or deleting an agent closes its alarm without a notice. Disabling the rule stops new alarms.
- `HEIMDALL_DISABLE_AGENT_OFFLINE_JOB=1` stops the check.

## Kubernetes samples

Source: `samplesFromKubernetes` in `apps/hub/src/lib/metrics/ingest.ts`. The five cluster rules above fire at `gte` 1. A missing or negative count is stored as 0. Nodes not Ready is `max(0, nodesTotal - nodesReady)`.

| Collector | Samples emitted |
| --- | --- |
| Kubernetes collection off (`enabled: false`) | None. A disabled collector is not an "API unreachable" alarm. |
| API server reachable | All five metrics, on every ingest. A healthy count is **0**, not left out. |
| API server unreachable | `k8s_apiserver_unreachable` = 1. Each other metric only when its count is **greater than 0**. |

The zeros are what reset the sustain clock. `clearBreach` runs only when that fingerprint's sample is present and under the threshold. If the zero is omitted, a gap shorter than 5 minutes keeps the previous breach, so short repeats add up into one window. CI runner pods that sit Pending for a few seconds every couple of minutes did that, and the pending rule alarmed. Reporting `k8s_pod_pending: 0` between blips restarts the clock, so they stay inside the default 120 seconds. `ingest.test.ts` ("reports healthy kubernetes metrics as 0") and `ingest.sustain.test.ts` (pending, then zero, every two minutes for ten minutes, no alarm) pin this.

While the API server is unreachable, a zero count is omitted: that number is not a real reading, so it is not sent as a healthy sample. Recovery still follows the event-style rule in `resolveRecoveredAlerts` (`isEventMetric` in `apps/hub/src/lib/db/store.ts`). An open alarm for a k8s count this ingest does not report is resolved, the same way a mount or container alarm resolves when it stops being reported. A reported 0 resolves it too, because it is a healthy sample. The unreachable alarm stays open, because that sample is 1.

CPU, memory and disk are the other case. A missing sample does not resolve those alarms. They need an explicit healthy value, so a partial payload cannot clear them.

## Delivery

`enqueueAlert` writes one row per channel to `notification_outbox` without blocking ingest; a dispatcher (every 10 s, and right after enqueue) sends them.

1. **Global pause** (`HEIMDALL_ALERTS_PAUSED` or the runtime toggle) → drop.
2. **Quiet hours**, evaluated at enqueue time: if severity is not `critical` and **every** operator or admin with quiet hours enabled is inside their window (in each user's IANA timezone; windows may wrap midnight; start = end means all day) → drop. Users without quiet hours never block delivery. Viewers' and disabled users' preferences (quiet hours, channel opt-ins, SMS number) never affect delivery to the org's channels.
3. For each enabled channel (`smtp`, `slack`, `discord`, `sms`, `ntfy`, `pushover`, `telegram`, `pagerduty`, `webhook`):
   - skip `smtp`, `slack`, `discord` or `sms` if operator or admin preferences exist and **no** such user wants it (the other kinds have no per-user opt-out);
   - for SMS with no org-level `to`, use the first opted-in operator's or admin's phone;
   - send. Webhook and SMS calls go through `safeFetch` (SSRF guard, 10 s timeout).
4. Failed sends are retried with backoff (30 s, doubling, at most 1 h) up to `HEIMDALL_OUTBOX_MAX_ATTEMPTS` (6), then kept as dead letters. Pending rows survive a restart.

A maintenance window holds back rule notifications while still recording the event. If escalation is configured, an unacknowledged alert notifies one more channel after `delayMinutes` (default 15).

Payloads carry `subject`, a readable `message`, labelled `fields` (host, metric, observed value, threshold, started time), and a `deepLink` to `/dashboard/alerts`. The link base comes from `HEIMDALL_PUBLIC_BASE_URL` or `HEIMDALL_PUBLIC_URL`. Recovery payloads add recovered time and duration, with severity `info`.

## Operator controls

| Control | Scope | Persistence |
| --- | --- | --- |
| Mute (15, 30, 60, 240 min) | One fingerprint | `alert_events.muted_until` |
| Dismiss / bulk dismiss | Event(s) | `status=dismissed`, `dismissed_by` |
| Rule enable / thresholds | Org | `alert_rules` |
| Quiet hours, channel opt-in | User (operator and admin preferences shape delivery) | `user_notification_prefs`; changes are written to the audit log (`notification_prefs.update`) |
| Pause | Hub process | Memory (initialized from env) |
| Acknowledge | Event | `alert_events.acked_at`, `acked_by` |
| Maintenance window | All hosts or one host | `maintenance_windows` |
| Escalation | Org | `org_settings` |

## Retention

Closed events (anything not `open`) are purged after the org's logs retention (default 60 days). Open alarms are never purged.

## Known limitations and future work

- Cooldown, pause and dedupe are per process. Running several replicas multiplies notifications. Moving them to Postgres would fix this.
- Escalation is a single step. There is no on-call rotation or schedule.
- While paused, breaches are not recorded, so the alarm history has a gap for the pause window.
