---
title: Heimdall Monitoring data model, tables, and retention
description: "The Heimdall database: tables for identity, configuration, telemetry, rollups and alarms, with retention, sizing and backup scope."
---

# Data model

Schema source of truth: [`apps/hub/db/schema.sql`](https://github.com/ohallord/heimdall/blob/main/apps/hub/db/schema.sql). The hub applies it on every start. Statements are idempotent, and changes are added as `ALTER TABLE … ADD COLUMN IF NOT EXISTS` so older databases upgrade in place.

IDs are prefixed random strings (`lib/ids.ts`). Most tables carry `org_id` and cascade on organization delete. JSON blobs are stored as `TEXT` (`*_json`) for PGlite and Postgres compatibility.

## Entity overview

```
organizations ─┬─ users ─┬─ recovery_codes
               │         ├─ webauthn_credentials
               │         └─ user_notification_prefs
               ├─ org_settings (active cluster, retention, flags)
               ├─ oidc_providers
               ├─ clusters
               ├─ alert_channels
               ├─ alert_rules ──< alert_events
               ├─ agent_tokens ──< agents ─┬─ agent_metric_samples   (history, numeric only)
               │                           ├─ agent_mount_points     (per-mount used %)
               │                           ├─ agent_metric_latest    (1 row/agent, full JSON)
               │                           ├─ agent_containers_latest
               │                           └─ agent_k8s_latest
               ├─ security_connections
               ├─ vuln_findings (→ agents, optional)
               ├─ log_events     (→ agents, optional)
               ├─ integration_tokens (1 per kind)
               ├─ otel_metric_samples    (legacy, drains)
               ├─ otel_metric_series ──< otel_metric_points   (daily partitions)
               ├─ otel_spans
               ├─ mcp_tokens · audit_log · notification_outbox
               ├─ maintenance_windows · uptime_checks ──< uptime_check_hourly
               ├─ slos · security_sync_schedules
               └─ agent_series_points / _counters / _hourly · agent_smart_latest
hub-wide:  setup_state (singleton) · hub_bootstrap (singleton)
```

## Tables

### Identity and access

| Table | Key columns | Notes |
| --- | --- | --- |
| `organizations` | `id`, `name`, `setup_completed_at` | |
| `users` | `org_id`, `email` (unique per org), `password_hash`, `role` (`admin`, `operator`, `viewer`), `mfa_enrolled`, `totp_secret`*, `totp_pending`*, `oidc_sub`, `oidc_provider_id`, `session_version`, `totp_last_step`, `disabled_at` | * sealed with `enc:v1:` |
| `recovery_codes` | `user_id`, `code_hash`, `used_at` | Single use |
| `webauthn_credentials` | `user_id`, `credential_id` (unique), `public_key`, `counter` | |
| `oidc_providers` | `org_id`, `name`, `issuer`, `client_id`, `client_secret`*, `scopes`, `enabled` | |
| `user_notification_prefs` | `user_id`, notify flags per channel, `sms_phone`, quiet hours, `timezone` | |

### Configuration

| Table | Notes |
| --- | --- |
| `org_settings` | `active_cluster_id`, `settings_json` (`metricsRetentionDays`, `logsRetentionDays`, `tracesRetentionDays`, `findingsAlarmMinSeverity`, sustain, escalation and OTel settings) |
| `clusters` | `(org_id, cluster_id)` unique, `is_active` |
| `alert_channels` | `kind` ∈ `smtp`, `slack`, `discord`, `sms`, `ntfy`, `pushover`, `telegram`, `pagerduty`, `webhook`; `config_json` with sealed secrets |
| `alert_rules` | `metric`, `operator`, `threshold`, `warn_threshold`, `alarm_threshold`, `enabled`, `kind` (`builtin`, `custom_metric`, `custom_log`), `severity`, `channel_ids`, `log_pattern`, `sustain_seconds` |
| `security_connections` | GitHub orgs and GitLab projects, with sealed API tokens |
| `integration_tokens` | `kind` ∈ `otel_ingest`, `unifi_webhook`, `runtime_webhook`; `token_hash` unique; one per kind per org |
| `setup_state` | Wizard progress (singleton) |
| `hub_bootstrap` | Bootstrap mode `env`, `rotated` or `disabled`, plus the rotated token hash (singleton, hub-wide) |
| `mcp_tokens` | Named `hmcp_` tokens: hash, hint, scopes, `last_used_at`, `revoked_at` |
| `security_sync_schedules` | One cron per org, next and last run |
| `audit_log` | Administrative changes; secrets redacted; purged with logs retention |
| `notification_outbox` | One row per notification and channel: `pending`, `sent`, `dead` |
| `maintenance_windows` | Start, end, optional host |
| `uptime_checks`, `uptime_check_hourly` | Synthetic checks and hourly probe and failure tallies |
| `slos` | Objective per uptime check or service |

### Agents and telemetry

| Table | Shape | Notes |
| --- | --- | --- |
| `agent_tokens` | `token_hash`, `token_hint`, `expires_at`, `max_uses`, `use_count`, `revoked_at` | Enrollment tokens |
| `agents` | `(org_id, hostname)` unique, `version`, `cluster_id`, `secret_hash` (unique), `revoked_at`, `last_seen_at`, `token_id` | Online means `last_seen_at` within about 45 s |
| `agent_metric_samples` | one row per ingest | History for charts. Indexed `(agent_id, collected_at)`. Numeric columns only for new rows: `disks_json` and `mounts_json` are `'[]'` (a row whose `disks_json` is not `'[]'` is a legacy row). `HEIMDALL_HOST_SAMPLE_JSON=1` keeps writing the JSON |
| `agent_mount_points` | `(agent_id, mount, collected_at, used_pct REAL)` | Per-mount used percent of each new host sample, one index `(agent_id, mount, collected_at)`. Purged with the samples under the same retention and rollup guard |
| `agent_metric_latest` | one row per agent | CPU, memory, load, `disks_json`, `mounts_json` |
| `agent_containers_latest` | one row per agent | `runtime`, `containers_json` (with hub-computed `exitAlert`) |
| `agent_k8s_latest` | one row per agent | `cluster_id`, `summary_json` |
| `otel_metric_samples` | one row per point | **Legacy wide table.** No longer written unless `HEIMDALL_OTEL_NARROW_WRITE=0`; it drains by itself through the normal purge (see Reclaiming disk) |
| `otel_metric_series` | one row per series, unique `(org_id, series_key)` | Host, service, agent, metric, unit and `attributes_json`. `series_key` is an md5 over those fields plus `md5(attributes_json)`, the same text the rollup `attrs_key` hashes, so series and rollups line up. Series with no points left are removed by the 6-hourly job (never one younger than a day) |
| `otel_metric_points` | `(series_id, collected_at, value)` | Partitioned by UTC day (`otel_metric_points_pYYYYMMDD`), one index `(series_id, collected_at)` per partition, plus `otel_metric_points_default` so an insert can never fail. Estimated at about 70 B per point including the index, against about 330 B in the wide table (not measured on a live install) |
| `otel_metric_samples_all` (view) | legacy column shape | `UNION ALL` of the legacy table and points joined to series. Every reader (services, network page, rollups, verify) reads this view. The `id` of a narrow row is synthetic (`p<series>_<ms>`) |
| `otel_ingest_drops` | one row per `(org_id, day, reason)` | Count of OTel points dropped at ingest (`metric_virtual_iface`, `metric_pseudo_fs`, `span_self_sql`, `span_sampled`). Rows older than 400 days are purged |
| `otel_spans` | one row per span, unique `(org_id, trace_id, span_id)` | Collector retries are idempotent. `sample_weight` (REAL, default 1) is how many real spans the row stands for after ingest sampling; RED aggregates sum it, trace views ignore it |
| `agent_series_points`, `agent_series_counters`, `agent_series_hourly` | per series | Network, disk I/O, swap, uptime, processes, TCP, temperature, GPU and per-container series |
| `agent_smart_latest` | one row per agent disk | Latest S.M.A.R.T. data |
| `log_events` | one row per line | `source`, redacted `line`, rule match, optional `agent_id` |

### Rollups (Phase 26B)

Derived from the raw tables by the rollup job, kept 13 months (purged at 400 days), and the source of long-range trends and the disk forecast. Rollups only cover complete hours or UTC days.

| Table | Key | Notes |
| --- | --- | --- |
| `rollup_state` | `(org_id, kind)` | `high_water`: every raw row before it has been rolled up. `kind` ∈ `agent_metric`, `agent_mount`, `otel_metric`, `otel_span`, `log` |
| `agent_metric_hourly` | `(agent_id, hour)` | `n`, and min, avg, max, p95 for CPU %, memory % and load1 |
| `agent_mount_hourly` | `(agent_id, mount, hour)` | `n`, min, avg, max of used %, extracted from `disks_json` |
| `otel_metric_hourly` | `(org_id, resource_host, resource_service, metric_name, attrs_key, hour)` | `attrs_key` is `md5(attributes_json)`; `''` stands for a missing host or service. `n`, min, avg, max, sum, p95 |
| `otel_span_daily` | `(org_id, service, day)` | Entry spans only. `weighted_count`, `weighted_errors`, weighted `p50_ms`, `p95_ms` (uses `sample_weight`) |
| `log_daily` | `(org_id, day, source, severity)` | `count`; `''` stands for no severity |

### Alarms and findings

| Table | Notes |
| --- | --- |
| `alert_events` | `rule_id` (nullable for non-rule sources), `severity`, `message`, `payload_json`, `status` (`open`, `resolved`, `dismissed`), `fingerprint`, `muted_until`, `dismissed_at/by`, `resolved_at`, `acked_at`, `acked_by` (status can also be `muted`). Indexed `(org, status, created_at)` and `(org, fingerprint, created_at)` |
| `vuln_findings` | `source` ∈ `trivy`, `osv`, `github`, `gitlab`, `host_posture`, `runtime`, `smart`; unique `(org_id, source, external_id, resource, agent_key)`, where `agent_key` is `COALESCE(agent_id, '')` so findings without an agent dedupe correctly; `status`, `resolved_at`. `usage` records whether the host was using the software at scan time (NULL: not checked) |

## Retention

| Data | Window | Job |
| --- | --- | --- |
| `agent_metric_samples`, `agent_series_points`, `agent_mount_points`, `otel_metric_samples`, `otel_metric_points` | `metricsRetentionDays` (default 60, 30–365) | Every 6 h, plus a throttled purge on ingest |
| `log_events`, `audit_log`, closed `alert_events` | `logsRetentionDays` (default 60, 30–365) | Every 6 h |
| `otel_spans` | `tracesRetentionDays` (default 7, 1–60) | Every 6 h |
| Hourly and daily rollups | 400 days (about 13 months) | Rolled up hourly, purged every 6 h |
| `*_latest`, findings, config | Kept | — |
| Open `alert_events` | Never purged | — |

Set `HEIMDALL_DISABLE_PURGE_JOB=1` to turn off the background job (for example during an investigation).

The raw purges are guarded by the rollup high-water mark: a raw row is deleted only once it is older than its retention window **and** its hour (or day) has been rolled up. On an install that has caught up this changes nothing. While a backlog exists (for example the first days after upgrading a large table) older raw rows simply wait. `HEIMDALL_DISABLE_ROLLUP_JOB=1` turns off both the job and the guard.

Narrow OTel points are purged by dropping whole day partitions: a partition is detached and dropped once it lies fully before every org's guarded cutoff (the rollup rule above, taken as the minimum over all orgs that have series, so an org that has not been rolled up yet keeps every partition). Only the boundary partition and the default partition are cleaned with a `DELETE`. The job also creates today-1 to today+2 partitions every run, and ingest does so once per UTC day. A point whose day has no partition (very old, far future, or an existing default row for that day) sits in the default partition and is purged by the `DELETE`. A drop returns its disk immediately; no `VACUUM FULL` is needed.

### Reclaiming disk

Deleting rows does not shrink a Postgres table. New OTel points go to the narrow tables, so the legacy `otel_metric_samples` table drains by itself through the normal purge. Let the rollup job catch up before you lower the raw retention window.

## Sizing guide

These are rough estimates. Measure your own database before relying on them.

| Source | Volume |
| --- | --- |
| One agent at 10 s | 8,640 sample rows a day, about 518k per 60 days |
| OTel hostmetrics | Depends on scrapers. Usually the biggest metrics table |
| Traces (Beyla on busy media servers) | Can reach millions of spans a day. Keep retention short or narrow namespaces |

## Backup scope

| Mechanism | Includes | Excludes |
| --- | --- | --- |
| Admin backup JSON (v1) | active cluster, clusters, alert channels, rules, remotes, OIDC providers, MCP token hashes, user and agent inventory | password hashes, telemetry, findings, events |
| `pg_dump` | Everything | `HEIMDALL_SECRET_KEY`. Back it up separately |
