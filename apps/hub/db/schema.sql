-- Heimdall Phase 1 schema

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  setup_completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
  mfa_enrolled BOOLEAN NOT NULL DEFAULT FALSE,
  totp_secret TEXT,
  oidc_sub TEXT,
  oidc_provider_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS webauthn_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  counter BIGINT NOT NULL DEFAULT 0,
  transports TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS alert_channels (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('smtp', 'slack', 'discord', 'sms')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_tokens (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);

-- Phase 48: per-client named MCP tokens (mirrors agent_tokens).
CREATE TABLE IF NOT EXISTS mcp_tokens (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL,
  scopes TEXT NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  UNIQUE (org_id, name)
);

-- Multi-cluster registry (activated in Phase 8 UX).
CREATE TABLE IF NOT EXISTS clusters (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  cluster_id TEXT NOT NULL,
  name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, cluster_id)
);

CREATE TABLE IF NOT EXISTS org_settings (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  active_cluster_id TEXT NOT NULL DEFAULT 'default',
  settings_json TEXT NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS oidc_providers (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT 'openid profile email',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  token_id TEXT REFERENCES agent_tokens(id) ON DELETE SET NULL,
  hostname TEXT NOT NULL,
  version TEXT NOT NULL,
  cluster_id TEXT NOT NULL DEFAULT 'default',
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, hostname)
);

-- Phase 24: per-agent credentials.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS secret_hash TEXT;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
-- Phase 62: last native metrics report (hub clock). OTel host mirroring yields to it.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS metrics_reported_at TIMESTAMPTZ;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS legacy_warned_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS agents_secret_hash_idx ON agents (secret_hash) WHERE secret_hash IS NOT NULL;
ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS max_uses INTEGER;
ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS use_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS alert_rules (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  metric TEXT NOT NULL,
  operator TEXT NOT NULL CHECK (operator IN ('gt', 'gte', 'lt', 'lte', 'eq')),
  threshold DOUBLE PRECISION NOT NULL,
  warn_threshold DOUBLE PRECISION,
  alarm_threshold DOUBLE PRECISION,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Additive for DBs created before Phase 10 dual thresholds
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS warn_threshold DOUBLE PRECISION;
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS alarm_threshold DOUBLE PRECISION;

CREATE TABLE IF NOT EXISTS alert_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  rule_id TEXT REFERENCES alert_rules(id) ON DELETE SET NULL,
  severity TEXT NOT NULL DEFAULT 'warning',
  message TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Phase 16 alarm ops
  status TEXT NOT NULL DEFAULT 'open',
  fingerprint TEXT,
  muted_until TIMESTAMPTZ,
  dismissed_at TIMESTAMPTZ,
  dismissed_by TEXT
);

-- Additive for DBs created before Phase 16 alarm ops
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS fingerprint TEXT;
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS muted_until TIMESTAMPTZ;
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS dismissed_at TIMESTAMPTZ;
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS dismissed_by TEXT;
-- Phase 26 auto-recovery
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS alert_events_org_status_created_idx
  ON alert_events (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS alert_events_org_fingerprint_idx
  ON alert_events (org_id, fingerprint, created_at DESC);

-- Phase 5: per-user notification preferences + quiet hours
CREATE TABLE IF NOT EXISTS user_notification_prefs (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  notify_smtp BOOLEAN NOT NULL DEFAULT TRUE,
  notify_slack BOOLEAN NOT NULL DEFAULT TRUE,
  notify_discord BOOLEAN NOT NULL DEFAULT TRUE,
  notify_sms BOOLEAN NOT NULL DEFAULT TRUE,
  sms_phone TEXT,
  quiet_hours_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  quiet_start TEXT NOT NULL DEFAULT '22:00',
  quiet_end TEXT NOT NULL DEFAULT '07:00',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS setup_state (
  id TEXT PRIMARY KEY DEFAULT 'singleton',
  current_step TEXT NOT NULL DEFAULT 'org_admin',
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_metric_samples (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  collected_at TIMESTAMPTZ NOT NULL,
  cpu_percent DOUBLE PRECISION NOT NULL,
  mem_percent DOUBLE PRECISION NOT NULL,
  mem_used_bytes BIGINT NOT NULL DEFAULT 0,
  mem_total_bytes BIGINT NOT NULL DEFAULT 0,
  load1 DOUBLE PRECISION NOT NULL DEFAULT 0,
  load5 DOUBLE PRECISION NOT NULL DEFAULT 0,
  load15 DOUBLE PRECISION NOT NULL DEFAULT 0,
  disks_json TEXT NOT NULL DEFAULT '[]',
  mounts_json TEXT NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Phase 11: range history queries
CREATE INDEX IF NOT EXISTS agent_metric_samples_agent_collected_idx
  ON agent_metric_samples (agent_id, collected_at DESC);

-- Phase 26C: per-mount used percent of each host sample. New agent_metric_samples rows keep
-- disks_json = '[]' and mounts_json = '[]'; the full JSON lives only in agent_metric_latest.
CREATE TABLE IF NOT EXISTS agent_mount_points (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  mount TEXT NOT NULL,
  collected_at TIMESTAMPTZ NOT NULL,
  used_pct REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS agent_mount_points_agent_mount_collected_idx
  ON agent_mount_points (agent_id, mount, collected_at);

CREATE TABLE IF NOT EXISTS agent_metric_latest (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  collected_at TIMESTAMPTZ NOT NULL,
  cpu_percent DOUBLE PRECISION NOT NULL,
  mem_percent DOUBLE PRECISION NOT NULL,
  mem_used_bytes BIGINT NOT NULL DEFAULT 0,
  mem_total_bytes BIGINT NOT NULL DEFAULT 0,
  load1 DOUBLE PRECISION NOT NULL DEFAULT 0,
  load5 DOUBLE PRECISION NOT NULL DEFAULT 0,
  load15 DOUBLE PRECISION NOT NULL DEFAULT 0,
  disks_json TEXT NOT NULL DEFAULT '[]',
  mounts_json TEXT NOT NULL DEFAULT '[]',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_containers_latest (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  runtime TEXT NOT NULL DEFAULT 'none',
  containers_json TEXT NOT NULL DEFAULT '[]',
  collected_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_k8s_latest (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  cluster_id TEXT NOT NULL DEFAULT 'default',
  summary_json TEXT NOT NULL DEFAULT '{}',
  collected_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Phase 6: remote SCM credentials + unified vulnerability findings
CREATE TABLE IF NOT EXISTS security_connections (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('github', 'gitlab')),
  name TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  token_hint TEXT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, kind, name)
);

CREATE TABLE IF NOT EXISTS vuln_findings (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('trivy', 'osv', 'github', 'gitlab', 'host_posture', 'runtime')),
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'unknown',
  package_name TEXT,
  package_version TEXT,
  fixed_version TEXT,
  resource TEXT,
  cve TEXT,
  url TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  raw_json TEXT NOT NULL DEFAULT '{}',
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  -- Denormalized COALESCE(agent_id,'') so UNIQUE treats NULL agent like remotes/images
  agent_key TEXT NOT NULL DEFAULT '',
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  UNIQUE (org_id, source, external_id, resource, agent_key)
);

-- Phase 13 additive for DBs created before host posture
ALTER TABLE vuln_findings ADD COLUMN IF NOT EXISTS agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE vuln_findings ADD COLUMN IF NOT EXISTS agent_key TEXT NOT NULL DEFAULT '';
ALTER TABLE vuln_findings DROP CONSTRAINT IF EXISTS vuln_findings_source_check;
ALTER TABLE vuln_findings ADD CONSTRAINT vuln_findings_source_check
  CHECK (source IN ('trivy', 'osv', 'github', 'gitlab', 'host_posture', 'runtime'));
-- Replace pre-Phase-13 unique (4-col) and recreate named 5-col unique
ALTER TABLE vuln_findings DROP CONSTRAINT IF EXISTS vuln_findings_org_id_source_external_id_resource_key;
ALTER TABLE vuln_findings DROP CONSTRAINT IF EXISTS vuln_findings_org_id_source_external_id_resource_agent_key_key;
ALTER TABLE vuln_findings DROP CONSTRAINT IF EXISTS vuln_findings_org_source_ext_res_agent_key;
ALTER TABLE vuln_findings ADD CONSTRAINT vuln_findings_org_source_ext_res_agent_key
  UNIQUE (org_id, source, external_id, resource, agent_key);

-- Phase 18: operator resolve timestamp
ALTER TABLE vuln_findings ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;

-- Phase 73: whether the host was using the software at scan time (NULL: not checked)
ALTER TABLE vuln_findings ADD COLUMN IF NOT EXISTS usage TEXT;

-- Phase 7: streamed log lines + rule matches
CREATE TABLE IF NOT EXISTS log_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  source TEXT NOT NULL,
  line TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  matched_rules_json TEXT NOT NULL DEFAULT '[]',
  severity TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS log_events_org_observed_idx
  ON log_events (org_id, observed_at DESC);

CREATE INDEX IF NOT EXISTS log_events_org_source_idx
  ON log_events (org_id, source);

-- The Logs page default view shows only lines that matched a rule. Matches are a tiny fraction of
-- the table, so a partial index makes that query instant. On a large existing database build it by
-- hand first with CREATE INDEX CONCURRENTLY (same name and definition), check it is valid, then deploy:
-- this plain statement would otherwise lock writes while it builds on first boot.
CREATE INDEX IF NOT EXISTS log_events_org_matched_observed_idx
  ON log_events (org_id, observed_at DESC)
  WHERE matched_rules_json <> '[]';

-- Phase 14: UniFi webhook + OTEL ingest shared secrets
-- Phase 20: runtime_webhook (Falco/sidekick optional adapter)
CREATE TABLE IF NOT EXISTS integration_tokens (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('unifi_webhook', 'otel_ingest', 'runtime_webhook')),
  token_hash TEXT NOT NULL,
  token_hint TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, kind),
  UNIQUE (token_hash)
);

ALTER TABLE integration_tokens DROP CONSTRAINT IF EXISTS integration_tokens_kind_check;
ALTER TABLE integration_tokens ADD CONSTRAINT integration_tokens_kind_check
  CHECK (kind IN ('unifi_webhook', 'otel_ingest', 'runtime_webhook'));

-- Phase 14: OTLP HTTP JSON metric points
CREATE TABLE IF NOT EXISTS otel_metric_samples (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  resource_service TEXT,
  resource_host TEXT,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  metric_name TEXT NOT NULL,
  unit TEXT,
  attributes_json TEXT NOT NULL DEFAULT '{}',
  value DOUBLE PRECISION NOT NULL,
  collected_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS otel_metric_samples_org_collected_idx
  ON otel_metric_samples (org_id, collected_at DESC);

CREATE INDEX IF NOT EXISTS otel_metric_samples_org_metric_idx
  ON otel_metric_samples (org_id, metric_name, collected_at DESC);

CREATE INDEX IF NOT EXISTS otel_metric_samples_org_service_idx
  ON otel_metric_samples (org_id, resource_service, collected_at DESC);

-- Phase 26C: narrow OTel metric schema. One row per series (host, service, metric, unit,
-- attributes), then (series_id, ts, value) points partitioned by UTC day. Day partitions are
-- created by the hub (ensureOtelPartitions); the default partition means an insert never fails.
-- otel_metric_samples above stays as the legacy table and drains by itself.
CREATE TABLE IF NOT EXISTS otel_metric_series (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  resource_service TEXT,
  resource_host TEXT,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  metric_name TEXT NOT NULL,
  unit TEXT,
  attributes_json TEXT NOT NULL DEFAULT '{}',
  series_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, series_key)
);

CREATE TABLE IF NOT EXISTS otel_metric_points (
  series_id BIGINT NOT NULL,
  collected_at TIMESTAMPTZ NOT NULL,
  value DOUBLE PRECISION NOT NULL
) PARTITION BY RANGE (collected_at);

CREATE TABLE IF NOT EXISTS otel_metric_points_default PARTITION OF otel_metric_points DEFAULT;

CREATE INDEX IF NOT EXISTS otel_metric_points_series_ts_idx
  ON otel_metric_points (series_id, collected_at);

-- Every reader sees legacy rows and narrow points through this view (legacy column shape).
-- The id of a narrow point is synthetic and only used for display.
CREATE OR REPLACE VIEW otel_metric_samples_all AS
SELECT id, org_id, resource_service, resource_host, agent_id, metric_name, unit,
       attributes_json, value, collected_at
FROM otel_metric_samples
UNION ALL
SELECT 'p' || p.series_id::text || '_' || (extract(epoch FROM p.collected_at) * 1000)::bigint::text,
       s.org_id, s.resource_service, s.resource_host, s.agent_id, s.metric_name, s.unit,
       s.attributes_json, p.value, p.collected_at
FROM otel_metric_points p
JOIN otel_metric_series s ON s.id = p.series_id;

-- Daily count of OTel points dropped at ingest by the noise filter
CREATE TABLE IF NOT EXISTS otel_ingest_drops (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  reason TEXT NOT NULL,
  dropped BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, day, reason)
);

INSERT INTO setup_state (id, current_step, completed)
VALUES ('singleton', 'org_admin', FALSE)
ON CONFLICT (id) DO NOTHING;

-- pending TOTP replacement (old secret stays active until confirm)
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending TEXT;

-- Phase 29: OTLP trace spans (APM foundation)
CREATE TABLE IF NOT EXISTS otel_spans (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  service_name TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'unspecified',
  status_code TEXT NOT NULL DEFAULT 'unset',
  status_message TEXT,
  start_at TIMESTAMPTZ NOT NULL,
  duration_ms DOUBLE PRECISION NOT NULL,
  resource_host TEXT,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  attributes_json TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, trace_id, span_id)
);

-- Ingest-time sampling: each kept span stands for sample_weight real spans (1 = unsampled)
ALTER TABLE otel_spans ADD COLUMN IF NOT EXISTS sample_weight REAL NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS otel_spans_org_start_idx
  ON otel_spans (org_id, start_at DESC);

CREATE INDEX IF NOT EXISTS otel_spans_org_trace_idx
  ON otel_spans (org_id, trace_id);

CREATE INDEX IF NOT EXISTS otel_spans_org_service_idx
  ON otel_spans (org_id, service_name, start_at DESC);

-- Phase 32: hub-wide bootstrap token override (rotate / disable from Settings → Agents)
CREATE TABLE IF NOT EXISTS hub_bootstrap (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'env' CHECK (mode IN ('env', 'rotated', 'disabled')),
  token_hash TEXT,
  token_hint TEXT,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Security review: server-side session revocation. Bumped on logout; cookies carry the
-- version they were issued at and stop working once it moves.
ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0;
-- Security review: last accepted TOTP time step (blocks code replay inside the window).
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT;

-- Scheduled GitHub/GitLab remote security sync (per org, crontab in the hub time zone).
-- next_run_at is claimed with a conditional UPDATE so a tick runs once, across restarts.
CREATE TABLE IF NOT EXISTS security_sync_schedules (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  cron TEXT NOT NULL DEFAULT '0 8 * * *',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  time_zone TEXT,
  next_run_at TIMESTAMPTZ,
  last_run_at TIMESTAMPTZ,
  last_run_status TEXT CHECK (last_run_status IN ('running', 'ok', 'warnings', 'error')),
  last_run_written INTEGER,
  last_run_warnings TEXT NOT NULL DEFAULT '[]',
  last_run_duration_ms INTEGER,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Audit log of administrative changes (who changed what). Detail is JSON text with secrets
-- redacted; actor columns are copies (no FK) so rows survive user deletion. Purged with logs retention.
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor_user_id TEXT,
  actor_email TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT NOT NULL DEFAULT '{}',
  ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_log_org_created ON audit_log (org_id, created_at DESC);

-- Per-rule sustain window in seconds (NULL = use the org default, see alertSustainSeconds).
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS sustain_seconds INTEGER;

-- Phase 36: user-defined rules. kind 'builtin' = seeded host/log/k8s rules (unchanged); 'custom_metric'
-- = threshold on a stored metric; 'custom_log' = bounded literal substring on log lines (metric holds 'log_pattern').
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'builtin';
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS severity TEXT;
-- JSON array of alert_channels ids; NULL = every enabled channel.
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS channel_ids TEXT;
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS log_pattern TEXT;

-- Alert channel kinds: add ntfy, pushover, telegram, pagerduty (idempotent: drop and re-add the CHECK).
ALTER TABLE alert_channels DROP CONSTRAINT IF EXISTS alert_channels_kind_check;
ALTER TABLE alert_channels ADD CONSTRAINT alert_channels_kind_check
  CHECK (kind IN ('smtp', 'slack', 'discord', 'sms', 'ntfy', 'pushover', 'telegram', 'pagerduty'));

-- Synthetic uptime checks (http / tcp / tls), run by the in-hub scheduler. last_run_at doubles as the
-- claim token (compare-and-swap) so a tick runs once across restarts. failing_since starts the
-- sustain window for the "down" alarm.
CREATE TABLE IF NOT EXISTS uptime_checks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('http', 'tcp', 'tls', 'keyword', 'dns', 'ping', 'heartbeat')),
  target TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL DEFAULT 60,
  timeout_ms INTEGER NOT NULL DEFAULT 5000,
  expected_status INTEGER,
  tls_warn_days INTEGER NOT NULL DEFAULT 14,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  last_status TEXT CHECK (last_status IN ('up', 'down')),
  last_latency_ms INTEGER,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  failing_since TIMESTAMPTZ,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_uptime_checks_org ON uptime_checks (org_id);

-- Phase 35: keyword, dns, ping and heartbeat checks, plus per-check opt-in to the public /status page.
-- heartbeat_token_hash is sha256 of the push token (the plaintext is shown once at creation).
ALTER TABLE uptime_checks DROP CONSTRAINT IF EXISTS uptime_checks_kind_check;
ALTER TABLE uptime_checks ADD CONSTRAINT uptime_checks_kind_check
  CHECK (kind IN ('http', 'tcp', 'tls', 'keyword', 'dns', 'ping', 'heartbeat'));
ALTER TABLE uptime_checks ADD COLUMN IF NOT EXISTS keyword TEXT;
ALTER TABLE uptime_checks ADD COLUMN IF NOT EXISTS dns_record_type TEXT;
ALTER TABLE uptime_checks ADD COLUMN IF NOT EXISTS dns_expected TEXT;
ALTER TABLE uptime_checks ADD COLUMN IF NOT EXISTS heartbeat_token_hash TEXT;
ALTER TABLE uptime_checks ADD COLUMN IF NOT EXISTS heartbeat_last_ping_at TIMESTAMPTZ;
ALTER TABLE uptime_checks ADD COLUMN IF NOT EXISTS status_public BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_uptime_checks_heartbeat_token ON uptime_checks (heartbeat_token_hash) WHERE heartbeat_token_hash IS NOT NULL;

-- Phase 26B: rollups (13 months of trends once raw windows shrink). Additive only.
-- rollup_state.high_water: every raw row with a timestamp before it has been rolled up.
CREATE TABLE IF NOT EXISTS rollup_state (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  high_water TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, kind)
);

CREATE TABLE IF NOT EXISTS agent_metric_hourly (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  hour TIMESTAMPTZ NOT NULL,
  n INTEGER NOT NULL,
  cpu_min DOUBLE PRECISION NOT NULL,
  cpu_avg DOUBLE PRECISION NOT NULL,
  cpu_max DOUBLE PRECISION NOT NULL,
  cpu_p95 DOUBLE PRECISION NOT NULL,
  mem_min DOUBLE PRECISION NOT NULL,
  mem_avg DOUBLE PRECISION NOT NULL,
  mem_max DOUBLE PRECISION NOT NULL,
  mem_p95 DOUBLE PRECISION NOT NULL,
  load1_min DOUBLE PRECISION NOT NULL,
  load1_avg DOUBLE PRECISION NOT NULL,
  load1_max DOUBLE PRECISION NOT NULL,
  load1_p95 DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (agent_id, hour)
);

CREATE INDEX IF NOT EXISTS agent_metric_hourly_org_hour_idx
  ON agent_metric_hourly (org_id, hour);

CREATE TABLE IF NOT EXISTS agent_mount_hourly (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  mount TEXT NOT NULL,
  hour TIMESTAMPTZ NOT NULL,
  n INTEGER NOT NULL,
  used_pct_min DOUBLE PRECISION NOT NULL,
  used_pct_avg DOUBLE PRECISION NOT NULL,
  used_pct_max DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (agent_id, mount, hour)
);

CREATE INDEX IF NOT EXISTS agent_mount_hourly_org_hour_idx
  ON agent_mount_hourly (org_id, hour);

-- resource_host / resource_service are '' (not NULL) so they can sit in the primary key.
-- attrs_key = md5(attributes_json) identifies the series; attributes_json is kept for readback.
CREATE TABLE IF NOT EXISTS otel_metric_hourly (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  resource_host TEXT NOT NULL DEFAULT '',
  resource_service TEXT NOT NULL DEFAULT '',
  metric_name TEXT NOT NULL,
  attrs_key TEXT NOT NULL,
  hour TIMESTAMPTZ NOT NULL,
  attributes_json TEXT NOT NULL DEFAULT '{}',
  unit TEXT,
  n INTEGER NOT NULL,
  min DOUBLE PRECISION NOT NULL,
  avg DOUBLE PRECISION NOT NULL,
  max DOUBLE PRECISION NOT NULL,
  sum DOUBLE PRECISION NOT NULL,
  p95 DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (org_id, resource_host, resource_service, metric_name, attrs_key, hour)
);

CREATE INDEX IF NOT EXISTS otel_metric_hourly_org_hour_idx
  ON otel_metric_hourly (org_id, hour);

-- Entry spans only (server/consumer/root), counts weighted by sample_weight.
CREATE TABLE IF NOT EXISTS otel_span_daily (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  service TEXT NOT NULL,
  day DATE NOT NULL,
  weighted_count DOUBLE PRECISION NOT NULL,
  weighted_errors DOUBLE PRECISION NOT NULL,
  p50_ms DOUBLE PRECISION NOT NULL,
  p95_ms DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (org_id, service, day)
);

-- severity is '' (not NULL) when a line matched no rule.
CREATE TABLE IF NOT EXISTS log_daily (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  source TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT '',
  count BIGINT NOT NULL,
  PRIMARY KEY (org_id, day, source, severity)
);

-- Phase 33: webhook channel kind (idempotent: drop and re-add the CHECK).
ALTER TABLE alert_channels DROP CONSTRAINT IF EXISTS alert_channels_kind_check;
ALTER TABLE alert_channels ADD CONSTRAINT alert_channels_kind_check
  CHECK (kind IN ('smtp', 'slack', 'discord', 'sms', 'ntfy', 'pushover', 'telegram', 'pagerduty', 'webhook'));

-- Phase 33: durable notification outbox. One row per (notification, channel). The dispatcher claims due
-- rows with a compare-and-swap on claimed_until, retries with backoff, and dead-letters after the max
-- attempts. Channel config is read at send time (it is encrypted in alert_channels), never copied here.
CREATE TABLE IF NOT EXISTS notification_outbox (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  channel_kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  overrides_json TEXT NOT NULL DEFAULT '{}',
  dedupe_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_until TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_notification_outbox_due ON notification_outbox (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_notification_outbox_org ON notification_outbox (org_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_outbox_dedupe ON notification_outbox (dedupe_key) WHERE status = 'pending';

-- Phase 34: admins can disable a user (kept for audit; cannot sign in, sessions revoked).
ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;

-- Phase 37: acknowledge, maintenance windows, escalation.
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS acked_at TIMESTAMPTZ;
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS acked_by TEXT;
-- An escalation row is delayed (next_attempt_at) and cancelled by deleting it while pending (ack, recovery).
ALTER TABLE notification_outbox ADD COLUMN IF NOT EXISTS cancel_key TEXT;
CREATE INDEX IF NOT EXISTS idx_notification_outbox_cancel ON notification_outbox (org_id, cancel_key) WHERE status = 'pending' AND cancel_key IS NOT NULL;

-- scope_host NULL means every host.
CREATE TABLE IF NOT EXISTS maintenance_windows (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  scope_host TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS idx_maintenance_windows_org ON maintenance_windows (org_id, ends_at DESC);

-- Phase 38 tier 2: one narrow series table for the extra host signals (network and disk I/O
-- rates, swap, uptime, process count, TCP, temperatures, per-container CPU and memory).
-- One row per (agent, series key, sample). Keys look like "net_rx:eth0" or "ctr_cpu:web".
-- Additive and idempotent: applied on an existing database by the normal startup schema run.
CREATE TABLE IF NOT EXISTS agent_series_points (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  series TEXT NOT NULL,
  collected_at TIMESTAMPTZ NOT NULL,
  value DOUBLE PRECISION NOT NULL
);

CREATE INDEX IF NOT EXISTS agent_series_points_agent_series_collected_idx
  ON agent_series_points (agent_id, series, collected_at);
CREATE INDEX IF NOT EXISTS agent_series_points_org_collected_idx
  ON agent_series_points (org_id, collected_at);

-- Last cumulative counter per series, so the hub can turn counters into per-second rates.
CREATE TABLE IF NOT EXISTS agent_series_counters (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  series TEXT NOT NULL,
  collected_at TIMESTAMPTZ NOT NULL,
  value DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (agent_id, series)
);

CREATE TABLE IF NOT EXISTS agent_series_hourly (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  series TEXT NOT NULL,
  hour TIMESTAMPTZ NOT NULL,
  n INTEGER NOT NULL,
  min DOUBLE PRECISION NOT NULL,
  avg DOUBLE PRECISION NOT NULL,
  max DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (agent_id, series, hour)
);

CREATE INDEX IF NOT EXISTS agent_series_hourly_org_hour_idx
  ON agent_series_hourly (org_id, hour);

-- Phase 43: S.M.A.R.T. disk health latest snapshot per agent.
CREATE TABLE IF NOT EXISTS agent_smart_latest (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  collected_at TIMESTAMPTZ NOT NULL,
  data_json TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Phase 43: extend vuln_findings source to include 'smart'.
ALTER TABLE vuln_findings DROP CONSTRAINT IF EXISTS vuln_findings_source_check;
ALTER TABLE vuln_findings ADD CONSTRAINT vuln_findings_source_check
  CHECK (source IN ('trivy', 'osv', 'github', 'gitlab', 'host_posture', 'runtime', 'smart'));

-- Phase 45: hourly tally for uptime probes (SLO error-budget tracking).
-- PK is (check_id, hour) so a single upsert increments atomically.
CREATE TABLE IF NOT EXISTS uptime_check_hourly (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  check_id TEXT NOT NULL REFERENCES uptime_checks(id) ON DELETE CASCADE,
  hour TIMESTAMPTZ NOT NULL,
  probes INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (check_id, hour)
);
CREATE INDEX IF NOT EXISTS idx_uptime_check_hourly_org ON uptime_check_hourly (org_id, hour);

-- Phase 45: opt-in SLO definitions.
-- objective is in (0, 1), e.g. 0.999 for 99.9%.
CREATE TABLE IF NOT EXISTS slos (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('uptime', 'service')),
  target_id TEXT NOT NULL,
  objective DOUBLE PRECISION NOT NULL CHECK (objective > 0 AND objective < 1),
  window_days INTEGER NOT NULL DEFAULT 30,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, target_kind, target_id)
);
CREATE INDEX IF NOT EXISTS idx_slos_org ON slos (org_id);
