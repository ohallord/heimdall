---
title: "Heimdall Monitoring features: fleet, security, and alerts"
description: "Heimdall Monitoring features: fleet health, uptime checks, SLOs, vulnerability findings, log threats, OpenTelemetry APM and alerting."
---

# Features tour

The console follows one rule: **problems first**. Each page shows what is wrong before it shows what is fine. Status dots are green (healthy), yellow (warning band) or red (alarm). Use the **Light / Dark** toggle in the top right to switch themes.

On phones the console shows cards and a bottom tab bar (**Fleet · Alarms · Security · Logs · More**), and it can be installed to the home screen as a web app.

Navigation: **Fleet · Servers · Kubernetes · Containers · Network · Services · Uptime · Forecast · Security · Logs · Alarms · Settings · Admin**

## Fleet (`/dashboard`)

![Fleet page with problems, counters and the server table](../screenshots/fleet.png)

The home page. It shows:

- **Servers**: every agent, with an online dot (online means a sample arrived in the last ~45 seconds) and the current CPU, memory and disk band. Click a host for its detail page.
- **Kubernetes**: a health summary of the **active cluster**: API reachability, nodes not Ready, pending and crash-looping pods, unhealthy deployments.
- Open problems ranked above healthy items.

### Host detail (`/dashboard/hosts/<agent>`)

![Host detail page](../screenshots/host-detail.png)

A compact, Beszel-style host console organized into tabs:

- **Overview**: 2-column grid of overlaid metric cards with a **1h · 6h · 24h · 7d · 30d** range selector — CPU, Container CPU, Memory, Container Memory, Disk usage, Disk I/O, Network I/O, Load, Swap, Temperature, **NVIDIA GPU** (utilization, VRAM, temperature, power when present), and **S.M.A.R.T. disk health** (health status, temperature, reallocated sectors when `smartctl` is available). Cards with no data for a host are hidden. Metric history is kept for the metrics retention window (default 60 days).
- **Containers**: Docker/Podman containers running on this host (hidden when no container runtime is present).
- **K8s**: Kubernetes nodes, namespace usage, and pods when this agent watches a cluster.
- **Filesystems**: Per-mount disk usage and band status.
- **Security**: Trivy host posture findings for this machine, or copy-paste enable commands (`install-agent.sh --with-trivy` / Helm `agent.hostPosture.enabled=true` with `agent.hostMounts.enabled=true`) when host posture is not yet enabled.
- **Details**: Processes, TCP connections, and host uptime.
- Agent actions for operators and admins: **Revoke**, **Re-enroll**, **Delete**.

## Kubernetes

Built from the in-cluster agent. Pod detail pages (`/dashboard/k8s/pods/<ns>/<name>`) show phase, restarts and reason. Clusters are managed under **Fleet → Kubernetes → Clusters** (`/dashboard/clusters`). There you register cluster IDs and choose which one the fleet summary shows.

On the host page of the agent that watches the cluster, the Kubernetes section also shows:

- **Nodes**: Ready, MemoryPressure, DiskPressure and PIDPressure badges, and pods against capacity, from the latest sample.
- **Per-node charts**: CPU and memory with the node's allocatable as a dashed reference line, and pod count against capacity.
- **CPU and memory by namespace**: stacked area charts.
- **Pod usage**: pick a pod to see its CPU and memory. Pod restart counts are in the Pods table.

Usage comes from metrics-server (`kubectl top`). Without it the usage charts are hidden (nothing is plotted as zero), but node badges and restarts still show. Node and namespace series keep the metrics retention window (60 days by default). Per-pod series keep 14 days.

## Containers (`/dashboard/containers`)

A fleet-wide table of Docker and Podman containers: state, restart count, OOM kills, exit code, CPU %, and memory as a percentage of the container's limit. Alarms fire for containers that **exit abnormally while being monitored**, OOM kills, restart loops (three or more restarts within the last 10 minutes, not the lifetime restart count), and memory at or above 90% of the limit.

## Network (`/dashboard/network`)

- **UniFi alarms**, grouped by category (or alarm name), then by device. See [UniFi setup](../unifi.md).
- **K8s exposure**: Services exposed as NodePort, LoadBalancer or ExternalIP, and NetworkPolicy coverage per namespace. See [network security](../network-security.md).
- **Recent OTel points**: raw OpenTelemetry metric samples.

## Services (`/dashboard/services`)

APM built from OpenTelemetry. Each `service.name` is listed with request rate, error rate, p50 and p95 latency (when it sends traces), **30-day availability / SLO status**, and its metrics. Open a service to see its operations and recent traces. Click a trace for a **span waterfall** (`/dashboard/traces/<id>`). Traces come from app SDKs or, for apps you cannot instrument, from Grafana Beyla eBPF on Kubernetes. See [OpenTelemetry](../otel.md).

## Forecast (`/dashboard/forecast`)

Disk-fill forecasting fitted to up to 90 days of hourly per-mount usage, sorted by soonest 95% full. Shows current usage, daily trend (pp/d), estimated days to 90%, 95% and 100%, and fit confidence (`r²` and span). Forecast alarms warn before a mount fills up, alongside HTTPS certificate expiry forecasts and **baseline anomaly flags** (hourly z-score anomalies averaged over 30 minutes so short deploy bursts do not alarm; API: `GET /api/v1/anomalies`).

## Security (`/dashboard/security`)

One list of findings from every source, with severity tiles at the top. Filter by source:

| Source | Where findings come from |
| --- | --- |
| `trivy` | `heimdall-agent scan-image` (container images) |
| `host_posture` | `heimdall-agent scan-host` or scheduled scans (`--with-trivy` / Helm `agent.hostPosture.enabled`) |
| `osv` | OSV-Scanner JSON reports posted to `/api/v1/security/scan` |
| `github` | Dependabot alerts, code scanning alerts (with source line links), and org security advisories from connected GitHub orgs |
| `gitlab` | Vulnerabilities from connected GitLab projects |
| `runtime` | Falco events through the runtime webhook |
| `smart` | Failing drive health reported by the agent (opt-in, `--with-smart`) |

Open a finding for details and to change its status (resolve). Findings at or above the **Settings → Findings → Alarms** threshold (default high) also open an alarm.

Findings also resolve on their own when a scheduled host scan or a full GitHub or GitLab sync no longer reports them, and their alarms close. Severity tiles count every open finding, even when the list is shortened. Host findings carry a usage label (Running, On demand, Not in use, Not checked) that you can filter by; see [host posture](../host-posture.md#usage-labels).

**Remotes** (`/dashboard/remotes`) lists the GitHub organizations and GitLab projects to sync (on an hourly or custom cron schedule, with a warning when Dependabot is disabled on a repo). Large accounts are synced page by page (up to 20 pages of 100 per list); if a list is cut off the sync reports a `truncated` warning. See the [security sync runbook](../runbooks/security-sync.md).

## Uptime (`/dashboard/uptime`)

![Uptime checks page](../screenshots/uptime.png)

Synthetic checks run from the hub itself (no agent needed):

| Type | Target | Down when |
| --- | --- | --- |
| HTTP(S) | a URL | the status is not the expected one (default: any 2xx/3xx), or it times out |
| TCP | `host:port` | the port does not accept a connection in time |
| Keyword | a URL | the page returns an error status or its body does not contain the keyword |
| DNS | a host name (A, AAAA, CNAME, MX, TXT, NS) | the name does not resolve, or the answer lacks the expected value |
| Ping | host or IP | no ICMP echo reply (needs `CAP_NET_RAW` or `ping_group_range` on the hub container) |
| Heartbeat | none: Heimdall gives you a push URL | your job has not called the URL within the interval |
| TLS | `host` or `host:port` (default 443) | the handshake fails (expired, self-signed, wrong name) or the certificate has fewer than N days left (default 14) |

Each check has an interval (30 s to 24 h, default 60 s) and a timeout. The page lists the last status, latency, **30-day availability**, and error. **Operator or admin** can add, pause and delete checks (`alerts:write`); everyone signed in can read them.

**SLOs and error-budget burn alerts:** attach an SLO target (e.g. 99.9% over 30 days) to an uptime check or service (`GET/POST /api/v1/slos`, `PATCH/DELETE /api/v1/slos/:id`). A multi-window burn-rate evaluator (14.4× fast burn and 6× slow burn) opens an alarm before the error budget is exhausted.

A check is **down** once it has failed for the alert sustain window (Settings, default 120 s; `0` = first failure) and at least two probes in a row. That opens a critical alarm in **Alarms** and notifies your channels. When it passes again the alarm resolves and a recovery message is sent. Private, loopback and link-local targets are refused unless allowed with `HEIMDALL_ALLOW_PRIVATE_HOSTS`. API: `GET/POST/PATCH/DELETE /api/v1/uptime`; heartbeat push `GET|POST /api/v1/uptime/heartbeat/<token>`.

**Public status page:** tick *Show on the public status page* on a check (or use *Show on /status*) and it appears at `/status` with its name and up/down only, no sign-in needed. Targets, errors and unselected checks are never shown. Details: [uptime runbook](../runbooks/uptime-checks.md).

## Logs (`/dashboard/logs`)

Search log lines from agent file tailing and OTel log pipelines. Filter by text, rule, host, or "matches only". Searches cover the **last 7 days** by default; pick **All time** in the Range selector (or add `range=all` to the page URL or to `GET /api/v1/logs/search`) to search older lines. `range` also accepts an ISO date as a lower bound. Every line runs through the built-in threat rules:

| Rule | Severity | Alerts? |
| --- | --- | --- |
| Failed SSH password / invalid user | medium | yes |
| Suspicious sudo (auth failure, not in sudoers) | high | yes |
| sudo command (successful `COMMAND=`) | low | no, tagged for audit only |
| Reverse shell indicator (`/dev/tcp`, `nc -e`, …) | critical | yes |
| Crypto miner indicator | critical | yes |
| Webshell or C2 download indicator | critical | yes |
| Privilege escalation indicator | high | yes |

Heimdall tokens (`hdt_`, `hda_`, `hdb_`, `hdo_`, `hdu_`, `hdr_`, `hmcp_`, `hmo.`) are **redacted** from log lines and Kubernetes pod log tails and event messages before they are stored. Other secrets that appear in your logs (passwords, API keys) are stored as-is, so choose which files and units you ship accordingly.

## Alarms (`/dashboard/alerts`)

![Alarm console](../screenshots/alerts.png)

The alarm console has three tabs — **Open**, **History**, and **Incidents** — covering metric rules, log rules, uptime, SLO burn rates, forecast/anomaly alarms, UniFi and security findings.

- **Incidents tab**: groups related alerts by host or org into incidents with start/end times, duration, and an expandable event timeline. API: `GET /api/v1/incidents`, `GET /api/v1/incidents/:id`; MCP tool: `heimdall_incidents`.
- **Acknowledge, maintenance windows and escalation** (operator or admin): open an alert on the Alarms page and press **Acknowledge** to say you are on it; it stays open and shows who and when. In Settings, **Maintenance windows** take a name, a start, an end (up to 31 days) and a scope of one host or all hosts. An alert that opens inside a window is recorded as usual but no notification is sent, and recoveries are held back too. **Escalation** (Settings → Escalation) picks one channel and a delay in minutes (1 to 1440): if a notified alert is still not acknowledged, and has not recovered or been dismissed or muted, that channel gets one extra "ESCALATED" notice after the delay. The delayed send is stored in the outbox (with automatic retries on transient failures), so it survives a hub restart. API: `POST /api/v1/alerts/:id/ack`, `GET/POST /api/v1/alerts/maintenance`, `DELETE /api/v1/alerts/maintenance/:id`, and `alertEscalation` on `PATCH /api/v1/org/settings`; audit actions `alert.ack`, `alert.maintenance.create`, `alert.maintenance.delete`.
- **Mute** an alarm for 15 minutes, 30 minutes, 1 hour or 4 hours. The mute applies to that alert's identity (same rule, host and metric), so repeats stay quiet.
- **Dismiss** one alarm, or many at once.
- **Recovered** badge: the condition cleared on its own. If the original alarm notified someone, a "Recovered" notice is sent too.
- **Pause all notifications**: a global kill switch for outbound email, Slack, Discord, SMS, ntfy, Pushover, Telegram, PagerDuty and webhook. While paused, metric and log rules also **stop opening new alarms**. Existing alarms still auto-recover.
- **Sustain window** (Settings → Alert sustain window): a threshold breach must last this many seconds (default 120, `0` = immediately) before an alert opens or notifies. A spike that clears sooner never alerts and never sends a "recovered" message. A healthy sample restarts the clock. Offline agents use their own minutes instead. Each host rule (CPU, memory, disk) can override the window in Settings → Host thresholds (**Sustain (s)**, 0–3600; blank = the org window). API: `PATCH /api/v1/alerts/rules/:id` with `sustainSeconds` (`null` clears the override). Kubernetes health counts are sent as 0 while the API server is up, so a pod that is Pending for a few seconds every couple of minutes restarts the clock instead of adding up. While the API server is unreachable, a zero count is left out. Detail: [Kubernetes samples](../design/alerting.md#kubernetes-samples).
- **Custom alert rules** (Settings → Custom alert rules, operator or admin): add your own rules from a form, with no query language. A **metric threshold** rule picks a stored metric (`cpu_percent`, `mem_percent`, `disk_percent`, `container_mem_limit_pct`, `container_cpu_pct`, `container_restart_loop`, `container_oom`), an operator, a threshold, an optional sustain window (blank = the org window), a severity (warning or critical) and the channels to notify (none ticked = all). A **log text** rule fires on any ingested log line that contains your text (up to 120 characters, case-insensitive, matched as plain text, so `.` and `*` mean themselves). Custom rules go through the same sustain window, cooldown, mute, quiet hours, pause and auto-recovery as the built-in rules, and your built-in rules are not changed. Log rules are per-line events: they open an alarm per match, then follow the cooldown. API: `GET/POST /api/v1/alerts/rules`, `PATCH/DELETE /api/v1/alerts/rules/:id` (custom rules only for delete); each change is written to the audit log (`alert.rule.create`, `alert.rule.update`, `alert.rule.delete`).
- **Alert history** with deep links. Notification messages link straight to the alarm.
- **Read-only MCP endpoint**: exposes 11 read-only tools for AI assistants (`heimdall_status`, `heimdall_agents`, `heimdall_agent`, `heimdall_alerts`, `heimdall_incidents`, `heimdall_findings`, `heimdall_logs`, `heimdall_metric_history`, `heimdall_uptime`, `heimdall_forecast`, `heimdall_traces`) with scoped tokens and OAuth support. See the [MCP exposure runbook](../runbooks/mcp-exposure.md).

## Settings (`/dashboard/settings`)

![Settings page with enrollment tokens and MCP tokens](../screenshots/settings.png)

| Section | Who | What |
| --- | --- | --- |
| Notification preferences | Everyone, for themselves | Which channels you want, your SMS number, quiet hours and timezone |
| Host thresholds | Operator, admin | Warn and alarm levels, and an optional per-rule sustain window, for CPU, memory and disk (defaults 85/95, 90/98, 90/98) |
| Metric history retention | Operator, admin | Metrics and logs (30–365 days, default 60; closed alarms follow the logs window), traces (1–60 days, default 7) |
| Findings → Alarms | Operator, admin | Minimum finding severity that opens an alarm (default high) |
| Custom alert rules | Operator, admin | Metric and log-text rules |
| Escalation and maintenance windows | Operator, admin | See Alarms |
| MCP tokens | Admin | Named, scoped, revocable MCP tokens |
| OTel filter and span sampling | Operator, admin | Reduce stored OTel data |
| Scheduled security sync | Admin | Cron schedule for GitHub/GitLab sync |
| Agents | Admin (tokens: operator too) | **+ Add a server**, enrollment tokens (expiry, max uses, replace, revoke), bootstrap token mode |
| Integrations | Admin | Rotate OTel (`hdo_`), UniFi (`hdu_`) and runtime (`hdr_`) tokens; shows endpoint URLs |

## Admin (`/dashboard/admin`)

![Audit log on the Admin page](../screenshots/audit-log.png)

- **Identity**: add OIDC SSO providers (issuer, client ID and secret, scopes).
- **Backup / restore**: export the organization's configuration as JSON (secrets redacted unless you ask for them) and restore it.
- **Audit log**: who changed what (settings, alert rules, enrollment and bootstrap tokens, OIDC, backup export/restore, security remotes, alert channels), filterable by action. Entries are kept for the logs retention window. API: `GET /api/v1/admin/audit?action=&limit=&cursor=` (admin only).

## Settings: users, channels and sign-in security

- **Users** (admin): invite a local user with a role, change roles, disable or enable accounts. API: `/api/v1/org/users`.
- **Alert channels** (admin edits, operators can test): add, edit, disable and delete Slack, Discord, ntfy, webhook, Pushover, Telegram, PagerDuty, email and SMS channels, and send a **Test alert** to one. API: `/api/v1/org/channels`.
- **Your sign-in security** (admin): authenticator app, passkeys and recovery codes. Passkeys can complete the MFA step at sign-in. See [how-to](how-to.md#enroll-mfa).

## Not in the console (yet)

- Changing your own password, or emailing an invitation (an invited user gets a one-time password to hand over)
