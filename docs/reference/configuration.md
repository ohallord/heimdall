---
title: Heimdall Monitoring configuration and environment variables
description: Every Heimdall hub and agent environment variable, the installer options, OpenTelemetry filter and sampling settings, and the main Helm values.
---

# Configuration reference

Heimdall is configured through environment variables. Settings stored in the database, such as thresholds, retention and integrations, are changed in the console and listed in the [features tour](../user-guide/features.md#settings-dashboardsettings).

## Hub

### Required in production

| Variable | Description |
| --- | --- |
| `HEIMDALL_SESSION_SECRET` | Key for the sealed session cookie, at least 32 characters. When `NODE_ENV=production`, the hub refuses to start without it, or with a value that has appeared in a published file. Sessions last 12 hours and are re-checked against the database on every request; logout revokes them. |
| `HEIMDALL_SECRET_KEY` | 32-byte key (hex or base64) for AES-256-GCM encryption of stored secrets. Required with Postgres or in production. PGlite dev mode creates `$HEIMDALL_DATA_DIR/secret.key` automatically. **Back it up.** |
| `HEIMDALL_BOOTSTRAP_TOKEN` | Hub-wide token that agents can register with. No default is shipped. Can later be rotated to an `hdb_` value or disabled in the UI. |
| `HEIMDALL_PUBLIC_URL` | Canonical public origin, such as `https://heimdall.example.com`. Used for SSO callbacks, CSRF origin checks, the cookie `Secure` flag, the URL baked into `/install.sh`, and alert deep links. |
| `DATABASE_URL` | `postgres://user:pass@host:5432/db?sslmode=…`. If unset, the hub uses embedded PGlite (development only). |

### Identity and cookies

| Variable | Default | Description |
| --- | --- | --- |
| `HEIMDALL_RP_ID` | — | WebAuthn relying party ID (the hostname, such as `heimdall.example.com`) |
| `HEIMDALL_ORIGIN` | — | WebAuthn expected origin (`https://heimdall.example.com`) |
| `HEIMDALL_COOKIE_SECURE` | derived | `true` or `false`. Overrides the `Secure` cookie flag. Otherwise it is on for `https://` public URLs |
| `HEIMDALL_PUBLIC_BASE_URL` | `HEIMDALL_PUBLIC_URL` | Preferred base for links in alert messages |
| `HEIMDALL_ORG_ID` | auto | Pin bootstrap-token registrations and the read-only MCP to this org ID. By default, the org that has admin users is used |

### Read-only MCP

| Variable | Default | Description |
| --- | --- | --- |
| `HEIMDALL_MCP_TOKEN` | unset | Shared bearer for `POST /mcp`. Unset: only `localhost`, `127.0.0.1`, and `::1` (unless a named `hmcp_` token is used). Generate with `openssl rand -hex 32`. Do not commit it. See [MCP exposure](../runbooks/mcp-exposure.md) |
| `HEIMDALL_MCP_TOKEN_SCOPES` | unset | Comma-separated scope list for the static bearer (`fleet`, `alerts`, `logs`, `metrics`, `uptime`, `forecast`, `traces`). Unset = all tools; only unknown names = no tools |
| `HEIMDALL_OIDC_ALLOWED_DOMAINS` | unset | Comma-separated email domains allowed to sign in with OIDC (verified email only). Unset = any IdP account |
| `HEIMDALL_MCP_ALLOWED_HOSTS` | unset | Comma-separated Host allowlist enforced for all MCP auth paths (static token, named tokens, and OAuth). Localhost is always included. Empty = accept any Host |

### Agents and tokens

| Variable | Default | Description |
| --- | --- | --- |
| `HEIMDALL_LEGACY_TOKENS` | on | Set to `off` to reject agents that still authenticate with shared (non-per-agent) tokens |
| `HEIMDALL_ALLOW_INSECURE` | off | Agent and installers: accept a plain-http hub URL on a public host. Plain http on loopback, in-cluster names and private networks is accepted by the agent with a warning; the root installer always needs this opt-in for non-loopback http |
| `HEIMDALL_DEV` | unset | `1` accepts the well-known development token (see the README quick start) when no bootstrap token is set. Ignored when `NODE_ENV=production` |

### Alerts

| Variable | Default | Description |
| --- | --- | --- |
| `HEIMDALL_ALERTS_PAUSED` | `false` | `true` or `1` starts the hub with all outbound notifications paused |
| `HEIMDALL_ALERT_SUSTAIN_DEFAULT_SECONDS` | `120` | Default sustain window; an org's saved value wins |
| `HEIMDALL_OUTBOX_MAX_ATTEMPTS` | `6` | Delivery attempts before a notification is dead-lettered |

### Request protection

Rate limits are per hub process and held in memory. Format: `max/windowSeconds`.

| Variable | Default | Applies to (key) |
| --- | --- | --- |
| `HEIMDALL_TRUST_PROXY` | unset | Honour `X-Forwarded-For`: `true` = 1 hop, or a number of hops. Only behind a proxy you control |
| `HEIMDALL_RATE_LOGIN` | `10/900` | Failed logins (IP + email) |
| `HEIMDALL_RATE_MFA` | `5/300` | Failed MFA verifications (user) |
| `HEIMDALL_RATE_INGEST` | `600/60` | Agent ingest and OTLP (token hash, else IP) |
| `HEIMDALL_RATE_REGISTER` | `30/60` | Agent registration |
| `HEIMDALL_RATE_WEBHOOK` | `120/60` | UniFi and runtime webhooks |
| `HEIMDALL_MAX_BODY_INGEST` | per route | Bytes. Route defaults: metrics 1 MB, logs 2 MB, vulns 10 MB, OTLP 4 MB, heartbeat 64 KB. Setting it overrides **all** ingest routes |
| `HEIMDALL_MAX_BODY_REGISTER` | 64 KB | Bytes |
| `HEIMDALL_MAX_BODY_WEBHOOK` | 1 MB | Bytes |

### Outbound requests

| Variable | Default | Description |
| --- | --- | --- |
| `HEIMDALL_ALLOW_PRIVATE_HOSTS` | unset | Comma-separated hostnames, IPs and CIDRs the hub may contact even though they resolve to private addresses (LAN IdP, GitLab, webhook relay) |

### Runtime and storage

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` / `HOSTNAME` | `43123` / `0.0.0.0` (image) | Listen address |
| `HEIMDALL_DB_DRIVER` | auto | `pglite` forces the embedded database |
| `HEIMDALL_DATA_DIR` | `./data` | PGlite data and the auto-generated dev secret key |
| `HEIMDALL_DIST_DIR` | `./dist` (`/app/dist` in the image) | Agent binaries and installers served at `/downloads` and `/install.sh` |
| `HEIMDALL_DISABLE_PURGE_JOB` | unset | `1` disables the 6-hourly retention purge |
| `HEIMDALL_DISABLE_ROLLUP_JOB` | unset | `1` disables the hourly rollup job (and the rule that raw rows are only purged once rolled up). Disk forecasts then fall back to raw samples |
| `HEIMDALL_DISABLE_OUTBOX_JOB` | unset | `1` disables the notification retry dispatcher |
| `HEIMDALL_DISABLE_UPTIME_JOB` | unset | `1` disables uptime checks |
| `HEIMDALL_DISABLE_AGENT_OFFLINE_JOB` | unset | `1` disables the agent offline check |
| `HEIMDALL_DISABLE_PREDICTIVE_JOB` | unset | `1` disables disk-forecast, anomaly, certificate and SLO burn-rate alarms |
| `HEIMDALL_DISABLE_SECURITY_SYNC_JOB` | unset | `1` disables the scheduled GitHub/GitLab sync |
| `HEIMDALL_TZ` | `TZ`, else server zone | Time zone for the security sync cron |
| `HEIMDALL_HEARTBEAT_URL` | unset | Outbound dead man's switch URL (Phase 47). When set the hub sends `GET <url>` each tick when healthy and `GET <url>/fail` when degraded (Healthchecks.io convention). **Secret** — keep in a Kubernetes Secret or `.env`; never commit a live value. See [Get alerted when the hub itself is down](../user-guide/how-to.md#get-alerted-when-the-hub-itself-is-down) |
| `HEIMDALL_HEARTBEAT_INTERVAL_S` | `60` | Heartbeat tick interval in seconds. Minimum `30`. Only relevant when `HEIMDALL_HEARTBEAT_URL` is set |
| `HEIMDALL_OTEL_NARROW_WRITE` | on | `0` sends new OTel metric points to the legacy `otel_metric_samples` table instead of the narrow series and day-partitioned points tables. Rollback switch only; readers always see both |
| `HEIMDALL_HOST_SAMPLE_JSON` | off | `1` keeps writing `disks_json` and `mounts_json` into every `agent_metric_samples` row (and no `agent_mount_points`). Default stores `'[]'` there and the per-mount percents in `agent_mount_points`; the full JSON stays in `agent_metric_latest`. Rollback switch only |
| `HEIMDALL_ROLLUP_CHUNK_HOURS` | `24` | Raw hours rolled up per org, per kind, per run (1 to 336). Raise it to backfill faster; each run holds no long lock |

### OTel metric noise filter (org setting)

Not an environment variable. It is stored in the org settings (`otelMetricFilter`) and set in **Settings** or through `PATCH /api/v1/org/settings`.

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch. `false` stores every point again |
| `denyInterfacePrefixes` | `veth`, `lxc`, `cali` | `system.network.*` points whose `device` starts with one of these are dropped |
| `denyInterfaces` | `lo` | Exact `device` names to drop |
| `denyFsTypes` | `squashfs`, `overlay`, `tmpfs`, `devtmpfs`, `proc`, `sysfs`, `cgroup`, `cgroup2`, `nsfs` | `system.filesystem.*` points with this `type` are dropped |
| `denyMountPrefixes` | `/snap/`, `/var/snap/`, `/var/lib/kubelet/`, `/var/lib/containerd/`, `/run/`, `/sys/`, `/proc/`, `/dev/` | `system.filesystem.*` points whose `mountpoint` starts with one of these are dropped |

Each list holds at most 50 entries of at most 100 characters. Bridges (`docker0`, `cni0`, `br-*`, `flannel.1`) and real NICs are kept. Host CPU and memory mirroring is unaffected. Dropped counts per day are in `otel_ingest_drops` and shown in Settings.

### OTel span sampling (org setting)

Stored in the org settings (`otelSpanSampling`) and set in **Settings** or through `PATCH /api/v1/org/settings`. Decisions are made per span in this order: errors are kept, spans at or above `slowMs` are kept, the hub's own SQL spans are dropped, then healthy spans are kept or dropped by a deterministic hash of the trace id.

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch. `false` stores every span with weight 1 |
| `okRate` | `0.1` | Share of healthy, fast traces kept (0.01 to 1). Kept spans store `sample_weight = 1 / okRate` |
| `slowMs` | `1000` | Spans at least this long are always kept (100 to 60000) |
| `dropSelfSql` | `true` | Drop spans from `selfServices` whose name starts with SELECT, INSERT, UPDATE, DELETE, BEGIN, COMMIT or ROLLBACK (unless error or slow) |
| `selfServices` | `heimdall` | Service names treated as the hub itself (at most 20) |

Hashing the trace id keeps whole traces together across batches and services. Service and operation RED stats (count, rate, error %, p50, p95) are weight-corrected, so they stay unbiased. Trace lists and waterfalls show only the stored spans. Dropped counts per day are in `otel_ingest_drops` (`span_self_sql`, `span_sampled`) and shown in Settings.

## Agent

Command-line flags override environment variables. See the [agent CLI](agent-cli.md).

| Variable | Flag | Default | Description |
| --- | --- | --- | --- |
| `HEIMDALL_HUB_URL` | `--hub` | `http://127.0.0.1:43123` | Hub origin |
| `HEIMDALL_BOOTSTRAP_TOKEN` | `--token` | — (required) | Enrollment (`hdt_`) or bootstrap token, used to register |
| `HEIMDALL_HOSTNAME` | `--hostname` | OS hostname | Name shown in the console. Unique per org |
| `HEIMDALL_INTERVAL` | `--interval` | `10s` | Sample interval (Go duration, or a number of seconds) |
| `HEIMDALL_WATCH_MOUNTS` | `--watch-mounts` | the host root (`/`, or `HEIMDALL_HOST_ROOT` / `/host`) | Mounts that must be present; a missing one raises an alarm. All real filesystems are reported |
| `HEIMDALL_LOG_PATHS` | `--log-paths` | — | Files to tail and ship |
| `HEIMDALL_CLUSTER_ID` | `--cluster-id` | `default` | Cluster this agent belongs to |
| `HEIMDALL_ENABLE_K8S` | `--enable-k8s` | `false` | Collect Kubernetes health |
| `KUBECONFIG` / `HEIMDALL_KUBECONFIG` | — | in-cluster | Kubeconfig for K8s collection outside a pod |
| `HEIMDALL_STATE_DIR` | — | `/var/lib/heimdall`, else `~/.heimdall` | Holds `agent-secret` (mode 0600). **Must persist** |
| `HEIMDALL_ALLOW_INSECURE` | — | off | `1` accepts a plain-http hub URL on a public host |
| `HEIMDALL_LOG_FOLLOW_SYMLINKS` | — | off | `1` tails log paths that are symlinks. `/var/log/containers` and `/var/log/pods` are always followed |
| `DOCKER_HOST_SOCKET` | — | `/var/run/docker.sock` | Docker Engine API socket |
| `PODMAN_SOCKET` | — | `/run/podman/podman.sock` | Podman socket (also tried: `$XDG_RUNTIME_DIR/podman/podman.sock`) |
| `HEIMDALL_HOST_POSTURE` | — | off | `1` runs scheduled Trivy rootfs scans |
| `HEIMDALL_HOST_POSTURE_INTERVAL` | — | `24h` | Time between posture scans |
| `HEIMDALL_HOST_ROOT` | `--root` | `/host` if it exists, else `/` | Filesystem root to scan |
| `HEIMDALL_TRIVY_BIN` | — | `trivy` | Trivy binary |
| `HEIMDALL_TRIVY_TIMEOUT` | — | `10m` | Scan timeout |

Installed agents read these from `/etc/heimdall/agent.env`. Restart with `systemctl restart heimdall-agent` after editing.

## Installer (`/install.sh`, `install-agent.sh`, `install-otelcol.sh`)

| Variable | Description |
| --- | --- |
| `HUB_URL` | Hub origin (baked into `/install.sh`) |
| `TOKEN_FILE` / `TOKEN` | Agent enrollment token. Prompted for if unset |
| `OTEL=1`, `OTEL_TOKEN_FILE` / `OTEL_TOKEN` | Also install the OTel collector with this `hdo_` token |
| `HOSTNAME_VALUE`, `CLUSTER_ID`, `ENABLE_K8S`, `LOG_PATHS` | Written to `agent.env` |
| `LOG_UNITS` | journald units for the collector (`sshd.service,nginx.service`) |
| `AGENT_ID` | Bind OTel data to this agent (`heimdall.agent_id`) |
| `OTELCOL_BIN`, `OTELCOL_VERSION`, `OTELCOL_DOWNLOAD_BASE` | Use a local collector binary, pin its version (default `0.167.0`), or download from a mirror |
| `WITH_TRIVY=1` (`--with-trivy`) | Install Trivy and enable host posture scans |
| `TRIVY_VERSION`, `TRIVY_SHA256` | Trivy release (default `0.77.0`); an override requires the tarball SHA256 |
| `DOCKER=0` | Do not add the agent user to the `docker` group |
| `WITH_SMART=1` (`--with-smart`) | Grant the agent what S.M.A.R.T. disk health needs (root-equivalent); `0` removes it |
| `EXPECTED_SHA256` | Pin the SHA256 of the hub's `SHA256SUMS` (`/install.sh`) |
| `DRY_RUN=1` | Print what would happen, change nothing |
| `--uninstall`, `PURGE=1` | Remove, and also delete state |

## Helm values

Main keys of `deploy/helm/heimdall/values.yaml`:

| Key | Default | Description |
| --- | --- | --- |
| `image.hub`, `image.agent` | `ghcr.io/ohallord/heimdall-hub:0.1.1`, `ghcr.io/ohallord/heimdall-agent:0.1.1` | Full image references |
| `image.pullPolicy` | `IfNotPresent` | |
| `hub.replicaCount` | `1` | More than one replica splits rate-limit counters and the WebAuthn challenge store |
| `hub.env.*` | see file | Hub environment (`HEIMDALL_PUBLIC_URL`, `HEIMDALL_SESSION_SECRET`, …) |
| `hub.extraEnv` | `{}` | Any other hub variables |
| `hub.existingSecret.name` / `.key` | `""` / `bootstrap-token` | Bootstrap token from a Secret (preferred) |
| `hub.secretKey.existingSecret` / `.key` | `""` / `key` | Bring your own `HEIMDALL_SECRET_KEY`. Otherwise the chart creates and keeps `<release>-hub-secret-key` |
| `hub.sessionSecret.existingSecret` / `.key` | `""` / `session-secret` | Bring your own session secret |
| `hub.pingSysctl` | `true` | Sysctl that lets ping uptime checks run |
| `hub.service.type` / `.port` | `ClusterIP` / `43123` | |
| `agent.enabled` | `true` | In-cluster agent |
| `agent.hostname`, `agent.clusterId` | `helm-agent-01`, `default` | |
| `agent.enableK8s` | `"true"` | |
| `agent.rbac.create` | `true` | ClusterRole for nodes, pods, deployments, services, namespaces, NetworkPolicies |
| `agent.state.persistence.*` | enabled, `16Mi` | PVC for the agent secret |
| `agent.hostMounts.enabled` | `false` | Mount host `/` read-only at `/host` (`values-host-mounts.yaml` turns it on) |
| `agent.hostMounts.watchMounts` | `[/host]` | YAML list |
| `postgres.enabled` | `true` | Bundled Postgres 16 |
| `postgres.persistence.*` | enabled, `2Gi` | PVC (kept on uninstall) |
| `postgres.auth.*` | user and database `heimdall`; password empty | An empty password is generated once by the chart. Existing installs keep their old password. `existingSecret` wins |
| `postgres.backup.enabled` | `false` | Scheduled `pg_dump` to its own PVC |
| `agent.hostPosture.enabled` / `.trivyImage` | `false` / `aquasec/trivy:0.77.0` | Trivy host scans; needs `agent.hostMounts.enabled` |
| `agent.gpu.nvidia` | `false` | NVIDIA GPU metrics (nvidia RuntimeClass) |
| `hub.mcp.existingSecret.name` / `.key` | `""` / `mcp-token` | `HEIMDALL_MCP_TOKEN` from a Secret |
| `postgres.appArmorProfile` | `""` | `Unconfined` on hosts where AppArmor blocks Postgres signals |
| `otel.collector.enabled` | `false` | Deploy an OTel collector |
| `otel.collector.mode` | `daemonset` | `daemonset` (metrics, pod logs, traces) or `sidecar` (metrics only) |
| `otel.collector.endpoint` | in-cluster hub | External hub origin |
| `otel.collector.existingSecret.name` / `.token` | | `hdo_` token source |
| `otel.collector.logs`, `.traces` | `true`, `true` | DaemonSet pipelines |
| `otel.beyla.enabled` | `false` | eBPF auto-instrumentation (privileged, kernel 5.8+ with BTF) |
| `otel.beyla.namespaces` / `excludeNamespaces` | `["*"]` / `[]` | What to instrument |
| `otel.beyla.resources.limits.memory` | `1Gi` | Beyla DaemonSet limit. `512Mi` OOMKilled on nodes with many short-lived processes. Collector limit stays `256Mi`. |
