---
title: Heimdall Monitoring HTTP API endpoints and authentication
description: "Heimdall HTTP API reference: every endpoint with its authentication method, required permission, error codes and body limits."
---

# HTTP API reference

All endpoints take and return JSON, except `/install.sh`, `/downloads/*`, the `/status` page and the OAuth endpoints under `/oauth/`. Base path: `https://<hub>`.

## Authentication

| Kind | How | Used by |
| --- | --- | --- |
| **Session** | `heimdall_session` cookie from `/api/v1/auth/login` (plus MFA) or OIDC | The console, scripts acting as a user |
| **Agent** | `Authorization: Bearer <hda_ secret>` (or `X-Heimdall-Token`) | Agents after registration |
| **Registration** | `token` field in the request body (`hdt_` enrollment, bootstrap or `hdb_`) | `POST /api/v1/agents/register` |
| **Integration** | `Authorization: Bearer <hdo_/hdu_/hdr_>` (or `X-Heimdall-Token`) | OTLP, UniFi, Falco |
| **Public** | none | Health, setup status, installer, downloads, OIDC redirects |

Session requests that change state (`POST`, `PUT`, `PATCH`, `DELETE`) must come from the hub's own origin. The `Origin` or `Sec-Fetch-Site` header is checked against `HEIMDALL_PUBLIC_URL`. A cross-origin request gets `403 csrf`.

**Permissions** (see [roles](../user-guide/overview.md#core-concepts)): `viewer` has `org:read`, `agents:read`, `alerts:read`. `operator` adds `agents:write`, `alerts:write`. `admin` adds `org:write`, `users:invite`, `settings:write`, `setup:run`.

**Errors** are `{"error": "<code or message>"}` with a matching status: `400` validation, `401` unauthenticated, `403` forbidden, CSRF or revoked, `404`, `409` conflict (such as `hostname_in_use`), `413` body too large, `415` unsupported content type, `429` rate limited (with `Retry-After`).

## Public

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v1/health` | `{"status":"ok","service":"heimdall-hub","time":…}` — shallow; used by liveness/readiness probes |
| GET | `/api/v1/health/ready` | Deep health: DB round trip + scheduler tick freshness. `{"status":"ok"\|"degraded","db","outbox","uptime","version","time"}`. 200 when ok, 503 when degraded. |
| GET | `/api/v1/setup/status` | Wizard progress |
| GET | `/install.sh` | Host installer with the hub URL baked in |
| GET | `/downloads/<name>` | Agent binaries, installers, `SHA256SUMS` (only names listed in the manifest are served) |
| GET | `/status` | Public status page (HTML; `?format=json`). Lists only uptime checks opted in with `statusPublic`, as name and up/down/unknown |
| GET / POST | `/api/v1/uptime/heartbeat/{token}` | Push endpoint for `heartbeat` uptime checks. The token in the URL is the credential |

## Auth

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| POST | `/api/v1/auth/login` | — | `{email, password}`; `email` may also be a username. May answer that MFA is required |
| POST | `/api/v1/auth/mfa/verify` | partial session | `{method: "totp"\|"recovery", code}` |
| POST | `/api/v1/auth/mfa/totp/enroll` | admin session (MFA verified if a factor already exists) | `{"action":"start"}` then confirm with a code |
| POST | `/api/v1/auth/mfa/webauthn/register/options` | admin session (MFA verified if a factor already exists) | Passkey registration options |
| POST | `/api/v1/auth/mfa/webauthn/register/verify` | admin session (MFA verified if a factor already exists) | Finish passkey registration |
| GET | `/api/v1/auth/mfa/status` | session | Which factors the signed-in user has |
| POST | `/api/v1/auth/mfa/recovery` | admin session, MFA verified | Replace all recovery codes; returned once |
| POST | `/api/v1/auth/mfa/webauthn/authenticate/options` | partial session | Passkey assertion options |
| POST | `/api/v1/auth/mfa/webauthn/authenticate/verify` | partial session | Verify the passkey assertion |
| DELETE | `/api/v1/auth/mfa/webauthn/{id}` | admin session, MFA verified | Remove a passkey (never the only second factor) |
| POST | `/api/v1/auth/logout` | session | |
| GET | `/api/v1/auth/me` | session | Current user, role, org |
| GET | `/api/v1/auth/oidc/start` | — | Redirect to the IdP (PKCE) |
| GET | `/api/v1/auth/oidc/callback` | — | IdP redirect target |
| GET / POST | `/api/v1/auth/oidc/providers` | GET public (admins see full config) · POST `settings:write` | Login-page provider list; manage SSO providers |

## Setup wizard

| Method | Path | Permission |
| --- | --- | --- |
| POST | `/api/v1/setup/org-admin` | bootstrap token in `setupToken` (first run only, one admin) |
| POST | `/api/v1/setup/channels` | `setup:run`. Upserts SMTP, Slack, Discord, SMS, ntfy, Pushover, Telegram, PagerDuty and webhook channels; works after setup too |
| POST | `/api/v1/setup/agent-token` | `setup:run` |
| POST | `/api/v1/setup/remotes` | `setup:run` |
| POST | `/api/v1/setup/complete` | `setup:run` |

## Agent ingest (agent auth)

| Method | Path | Body cap | Notes |
| --- | --- | --- | --- |
| POST | `/api/v1/agents/register` | 64 KB | `{token, hostname, version, agentSecret?}` → `201 {agentId, hostname, version, registeredAt, protocol:"heimdall.handshake.v0", agentSecret?}`. `agentSecret` is returned only when a new one is minted |
| POST | `/api/v1/agents/heartbeat` | 64 KB | |
| POST | `/api/v1/agents/metrics` | 1 MB | Host sample + `containers` + `k8s` |
| POST | `/api/v1/agents/logs` | 2 MB | `{lines:[{source,line,observedAt}]}` → `{lines, matches, alertsFired}` |
| POST | `/api/v1/agents/vulns` | 10 MB | Trivy report; `scanKind` `host_posture`, otherwise treated as `image` |

## Agents and tokens (session)

| Method | Path | Permission |
| --- | --- | --- |
| GET | `/api/v1/agents` | `agents:read` |
| DELETE | `/api/v1/agents/{agentId}` | `agents:write` |
| POST | `/api/v1/agents/{agentId}/revoke` | `agents:write` |
| POST | `/api/v1/agents/{agentId}/reenroll` | `agents:write` |
| GET | `/api/v1/agents/{agentId}/metrics/history` | `agents:read` (`metric`: `cpu`, `memory`, `disk`, or `series` such as `net_rx:eth0`; `list=series`, `from`, `to`, `mount`, `maxPoints`) |
| GET | `/api/v1/agents/{agentId}/metrics/overview` | `agents:read` |
| GET / POST | `/api/v1/agents/tokens` | `agents:read` / `agents:write`. POST `{name, ttlHours?, maxUses?}` returns the plaintext once |
| POST | `/api/v1/agents/tokens/{tokenId}/replace` | `agents:write` |
| DELETE | `/api/v1/agents/tokens/{tokenId}` | `agents:write` (revoke) |
| GET / POST | `/api/v1/admin/bootstrap-token` | `agents:read` / `settings:write` (rotate, disable, use env) |

## Alerts

| Method | Path | Permission | Notes |
| --- | --- | --- | --- |
| GET / POST | `/api/v1/alerts/rules` | `agents:read` / `alerts:write` | POST creates a custom rule: `{kind:"metric", name, metric, operator, threshold, severity, sustainSeconds?, channelIds?}` or `{kind:"log", name, logPattern, severity, channelIds?}` |
| PATCH / DELETE | `/api/v1/alerts/rules/{ruleId}` | `alerts:write` | PATCH `{warnThreshold?, alarmThreshold?, enabled?, sustainSeconds?}`; custom rules also `name`, `metric`, `operator`, `threshold`, `severity`, `channelIds`, `logPattern`. DELETE custom rules only |
| POST | `/api/v1/alerts/{id}/ack` | `alerts:write` | Acknowledge; cancels a pending escalation |
| GET / POST | `/api/v1/alerts/maintenance` | `agents:read` / `alerts:write` | POST `{name, startsAt, endsAt, scopeHost?}` |
| DELETE | `/api/v1/alerts/maintenance/{windowId}` | `alerts:write` | |
| GET | `/api/v1/alerts/history` | `alerts:read` | |
| POST | `/api/v1/alerts/{id}/mute` | `alerts:write` | `{minutes: 15|30|60|240}` |
| POST | `/api/v1/alerts/{id}/unmute` | `alerts:write` | |
| POST | `/api/v1/alerts/{id}/dismiss` | `alerts:write` | |
| POST | `/api/v1/alerts/dismiss-bulk` | `alerts:write` | |
| GET / POST | `/api/v1/alerts/pause` | `alerts:read` / `alerts:write` | Global notification pause |
| POST | `/api/v1/alerts/test` | `alerts:write` | `{metric?, value?, dryRun?, channel?}`. `dryRun` defaults to `true`; send `false` to deliver |
| GET | `/api/v1/org/channels` | `alerts:read` | Configured channels, no secrets |
| PUT / DELETE | `/api/v1/org/channels/{kind}` | `settings:write` | PUT `{config?, enabled?}` |
| GET / PUT | `/api/v1/notifications/prefs` | `alerts:read` | Your own channel flags, SMS number, quiet hours, timezone |

## Org, clusters, logs

| Method | Path | Permission | Notes |
| --- | --- | --- | --- |
| GET / PATCH | `/api/v1/org/settings` | `agents:read` / `alerts:write` | `metricsRetentionDays`, `logsRetentionDays`, `tracesRetentionDays`, `findingsAlarmMinSeverity` (`off`, `low`, `medium`, `high`, `critical`; `criticalFindingsToAlarms` is deprecated), `alertSustainSeconds`, `alertEscalation` (`{channelId, delayMinutes}`), `otelMetricFilter`, `otelSpanSampling`. Changing a retention field also needs `settings:write` |
| GET / POST / PATCH | `/api/v1/clusters` | `agents:read` / `settings:write` | |
| POST | `/api/v1/clusters/active` | `settings:write` | |
| GET | `/api/v1/logs/search` | `agents:read` | `q`, `rule`, `agentId`, `matchesOnly=1`, `limit` (default 50), `range` (`7d` default, `all`, or an ISO time) |
| GET | `/api/v1/forecast/disk` | `agents:read` | `days` (7 to 90, default 90). Per host mount: `currentPct`, `slopePerDay`, `r2`, `daysTo90`, `daysTo95`, `daysTo100` (null when the mount is not filling), `confidence` (`low` under 7 days of data or r² under 0.5), `basis` (`hourly` or `raw`). Soonest 95% first |

## Users, uptime, SLOs, incidents, audit

| Method | Path | Permission | Notes |
| --- | --- | --- | --- |
| GET / POST | `/api/v1/org/users` | `users:invite` | POST `{email, name, role}` returns a temporary password once |
| PATCH | `/api/v1/org/users/{userId}` | `users:invite` | `{role?, disabled?}` |
| GET / POST / PATCH / DELETE | `/api/v1/uptime` | `agents:read` / `alerts:write` | Checks of kind `http`, `tcp`, `tls`, `keyword`, `dns`, `ping`, `heartbeat`. PATCH `{id, enabled?, statusPublic?}`, DELETE `?id=` |
| GET / POST | `/api/v1/slos` | `agents:read` / `alerts:write` | `{targetKind: "uptime"\|"service", targetId, objective, windowDays?}` |
| PATCH / DELETE | `/api/v1/slos/{id}` | `alerts:write` | |
| GET | `/api/v1/incidents` | `agents:read` | `status`, `hours` (default 168), `limit`, `includeTimeline` |
| GET | `/api/v1/incidents/{id}` | `agents:read` | |
| GET | `/api/v1/anomalies` | `agents:read` | Open disk-forecast, anomaly and certificate-expiry alarms |
| GET | `/api/v1/admin/audit` | `settings:write` | `action`, `limit`, `cursor` |
| GET / PUT | `/api/v1/admin/security-sync-schedule` | `settings:write` | PUT `{cron, enabled}` for the GitHub/GitLab sync |

## Security

| Method | Path | Permission | Notes |
| --- | --- | --- | --- |
| GET | `/api/v1/security/findings` | `agents:read` | Filter by `source`, `agentId`, `limit` |
| GET / PATCH | `/api/v1/security/findings/{id}` | `agents:read` / `alerts:write` | PATCH `{"status":"resolved"}` (the only accepted change) |
| POST | `/api/v1/security/scan` | `alerts:write` | `{trivyReport?, osvReport?, syncRemotes?}` |
| GET / POST | `/api/v1/security/connections` | `agents:read` / `settings:write` | GitHub orgs and GitLab projects |

## Integrations

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| GET / POST | `/api/v1/integrations/otel` | `agents:read` / `settings:write` | Token hint / rotate `hdo_` |
| GET / POST | `/api/v1/integrations/unifi` | `agents:read` / `settings:write` | Token hint / rotate `hdu_` |
| GET / POST | `/api/v1/integrations/runtime` | `agents:read` / `settings:write` | Token hint / rotate `hdr_` |
| POST | `/api/v1/integrations/unifi/webhook` | `hdu_` | UniFi Network or Protect alarm JSON. 1 MB cap |
| POST | `/api/v1/integrations/runtime/webhook` | `hdr_` | Falco event, array, or `{events:[…]}` |
| POST | `/v1/metrics` | `hdo_` | OTLP/HTTP JSON, ≤ 500 points |
| POST | `/v1/logs` | `hdo_` | OTLP/HTTP JSON, ≤ 500 records |
| POST | `/v1/traces` | `hdo_` | OTLP/HTTP JSON, ≤ 1,000 spans (extras reported in `partialSuccess`) |

The OTLP endpoints reject protobuf with `415`. Configure collectors with `encoding: json`.

## Read-only MCP

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| POST | `/mcp` | Bearer (see below) | Stateless streamable HTTP. Tools only report state. No writes. Session cookies do not authorize this path. Missing or wrong bearer is `401` with `WWW-Authenticate: Bearer realm="heimdall"`. See [MCP exposure](../runbooks/mcp-exposure.md) |
| GET | `/api/v1/mcp/tokens` | `settings:write` | List named MCP tokens (hints only, never plaintext) |
| POST | `/api/v1/mcp/tokens` | `settings:write` | Mint a named `hmcp_` token; body `{"name":"…","scopes":["fleet","alerts"]}`. Scopes must be non-empty and from the known groups. Token returned once |
| DELETE | `/api/v1/mcp/tokens/{tokenId}` | `settings:write` | Revoke a named MCP token |
| POST | `/oauth/register` | public | OAuth dynamic client registration |
| GET / POST | `/oauth/authorize` | user sign-in | Authorization code with PKCE (S256) |
| POST | `/oauth/token` | — | `authorization_code` and `refresh_token` grants |
| GET | `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` | public | OAuth discovery; also with an `/mcp` suffix |

Scope groups: `fleet`, `alerts`, `logs`, `metrics`, `uptime`, `forecast`, `traces`.

**MCP auth order:** (1) `HEIMDALL_MCP_ALLOWED_HOSTS` allowlist enforced when set. (2) `hmcp_` bearer → DB lookup by hash; not found or revoked → `401`. Scopes from the token row; `last_used_at` updated at most once per minute. Works from non-local hosts even when `HEIMDALL_MCP_TOKEN` is unset. (3) OAuth access token (1 h). (4) Static `HEIMDALL_MCP_TOKEN` bearer; scopes from `HEIMDALL_MCP_TOKEN_SCOPES`. Anything else is `401`: `/mcp` always needs a bearer token. OAuth sign-ins and tokens end when the user is disabled, deleted or signs out.

Tools report `HEIMDALL_ORG_ID` when that org exists, otherwise the org that has an admin, otherwise the oldest org. `heimdall_alerts` returns open counts grouped by rule and one page of events. Optional arguments are `rule` and `host` (case-insensitive substrings) and `offset`. Each event includes severity, source, and a short message. Heimdall tokens in that message are redacted.

## Backup

| Method | Path | Permission | Notes |
| --- | --- | --- | --- |
| GET | `/api/v1/admin/backup` | `settings:write` | `?includeSecrets=1` to include plaintext secrets |
| POST | `/api/v1/admin/backup` | `settings:write` | `{"backup": {…}}`, upserts into the session's org |
