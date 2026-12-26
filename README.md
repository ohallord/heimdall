<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/heimdall-wordmark-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/brand/heimdall-wordmark-light.svg">
  <img src="assets/brand/heimdall-wordmark-light.svg" alt="Heimdall — Bifrost Beacon" width="520">
</picture>

# Heimdall Monitoring

> Not to be confused with the [linuxserver.io Heimdall](https://heimdall.site/) application dashboard.

[![CI](https://github.com/ohallord/heimdall/actions/workflows/ci.yml/badge.svg)](https://github.com/ohallord/heimdall/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)

Self-hosted, all-in-one monitoring for servers, Docker and Kubernetes: uptime checks, vulnerability scanning, log threat detection, OpenTelemetry APM and alerting — with outbound-only agents that work behind NAT and firewalls, no inbound ports required.

I built this because I needed a single place to monitor my homelab. It started as a handful of scripts for routine tasks, then grew as I kept adding debugging tools and wanted proper alerting. I had looked at multi-tool monitoring setups before but they always meant running and maintaining several servers, and the overhead was not worth it for a home setup. Working with AI — both in my day job and at home — made it practical to build something more complete. It now alerts me to problems on my servers, my Kubernetes cluster, and external sites I care about. This has been a fun project and I plan to keep adding to it. If you find it useful and have suggestions, please open a request — I'd be glad to hear from you.

## Why Heimdall Monitoring

- **One console instead of several tools.** Fleet health (including NVIDIA GPU and S.M.A.R.T. disk health), security findings, uptime checks and public `/status` page, SLOs, disk-fill forecasts, log threats, APM and alerting in a single self-hosted service — no need to wire together Prometheus, Grafana, an uptime tool, a vulnerability scanner, and a SIEM.
- **Outbound-only agents.** Agents dial out to the hub; your host firewalls stay closed. Hosts behind NAT work too.
- **Security findings next to health.** Trivy and OSV findings, one-flag host posture (`--with-trivy` / Helm `agent.hostPosture.enabled`), GitHub Dependabot and code scanning alerts, GitLab security alerts, and optional Falco runtime events appear in the same console as CPU, memory and uptime.
- **Homelab to small fleet.** Designed for one person or a small team managing tens of servers, not a cloud-scale platform.
- **Docker Compose or Helm.** One guided installer covers both: the hub plus Postgres, with no message queue to operate.

**Docs:** [ohallord.github.io/heimdall](https://ohallord.github.io/heimdall/) · [How it compares to Prometheus, Uptime Kuma, Beszel, Netdata and Datadog](https://ohallord.github.io/heimdall/user-guide/comparison/)

## What it does

- **Fleet:** servers (compact Beszel-style host page with NVIDIA GPU and S.M.A.R.T. disk health), containers and Kubernetes clusters with problems-first status bands and 60-day metric history.
- **Alerting:** per-rule sustain window, custom metric and log-text rules, anomaly & disk-fill forecast alarms, incident grouping & timelines, acknowledge, maintenance windows, one-step escalation, auto-recovery, mute, quiet hours, and a durable notification outbox with retry. Channels: email, Slack, Discord, SMS, ntfy, Pushover, Telegram, PagerDuty and generic webhooks.
- **Uptime & SLOs:** synthetic HTTP, keyword, TCP, TLS-certificate, DNS, ICMP ping and heartbeat checks run by the hub, 30-day availability, multi-window SLO error-budget burn alerts, and an optional public `/status` page.
- **Security:** Trivy findings, one-flag host posture, scheduled GitHub (Dependabot & code scanning) and GitLab sync (paginated; findings closed upstream resolve here), runtime and network exposure.
- **Observability:** OTLP metrics, logs and traces, with an APM service list, 30-day availability, and span waterfalls.
- **Operations:** light/dark mode, user and alert-channel management in the console, audit log of administrative changes, backup/restore, OIDC SSO, MFA (TOTP and passkeys), per-agent tokens.
- **Integrations:** UniFi Alarm Manager webhooks and a read-only MCP endpoint (11 tools, scoped tokens & OAuth) for AI assistants.
- **Images:** signed multi-arch hub and agent images on GHCR (`ghcr.io/ohallord/heimdall-hub`, `heimdall-agent`); the Helm chart uses them by default.
- **Self-monitoring and mobile:** outbound dead man's switch heartbeat and `/api/v1/health/ready`; phone layout with an installable web app manifest.

## Screenshots

All captures use synthetic demo data (fake hosts, `example.com` targets).

![Fleet overview](docs/screenshots/fleet.png)

![Host detail](docs/screenshots/host-detail.png)

![Alarm console](docs/screenshots/alerts.png)

![Synthetic uptime checks](docs/screenshots/uptime.png)

![Settings: enrollment tokens and MCP tokens](docs/screenshots/settings.png)

![Audit log](docs/screenshots/audit-log.png)

The brand mark is **Bifrost Beacon**; the master sheet is in `assets/brand/`.

![Bifrost Beacon brand sheet](docs/screenshots/brand-sheet.png)

## Architecture

```mermaid
flowchart LR
  subgraph fleet [Fleet]
    A1[Agent host]
    A2[Agent container host]
    A3[Agent Kubernetes node]
  end
  H[Heimdall hub]
  DB[(Postgres or PGlite)]
  AL[Alerts: email, chat, push, SMS, PagerDuty]
  A1 -->|HTTPS register + metrics + logs| H
  A2 -->|HTTPS outbound only| H
  A3 -->|HTTPS outbound only| H
  H --> DB
  H --> AL
```

Agents connect **out** to the hub. The hub stores samples, evaluates alert rules, and fans out notifications. The hub also runs synthetic uptime checks itself. Optional OpenTelemetry Collector sidecars send OTLP/HTTP JSON to `/v1/metrics`, `/v1/logs` and `/v1/traces`.

## Quick start (Docker Compose)

Requires Docker with Compose v2. From a clone:

```bash
# Guided install (default dry-run; add --apply to write files)
./scripts/install.sh --non-interactive --mode compose --dry-run
./scripts/install.sh --non-interactive --mode compose --apply \
  --public-url http://127.0.0.1:43123 --port 43123 --storage postgres

cd deploy/docker
docker compose --env-file .env.heimdall up --build
```

Open `http://127.0.0.1:43123` and finish the first-run wizard in the UI (admin user, alert channels, first agent token, MFA). The installer does **not** recreate those wizard steps.

Generated secrets land in `deploy/docker/.env.heimdall` (mode `0600`). The installer never prints them.

### Enroll an agent

After the wizard mints an agent token (or you set a bootstrap token in the hub env), on each host:

```bash
# Token via file — never pass secrets as CLI args
printf '%s' 'hdt_…' > /tmp/heimdall-token
chmod 600 /tmp/heimdall-token

./scripts/enroll-agent.sh --non-interactive --dry-run \
  --hub-url http://127.0.0.1:43123 \
  --token-file /tmp/heimdall-token

# --apply needs root and a built agent binary
(cd apps/agent && go build -o bin/heimdall-agent ./cmd/agent)
sudo ./scripts/enroll-agent.sh --non-interactive --apply \
  --hub-url http://127.0.0.1:43123 \
  --token-file /tmp/heimdall-token
```

`enroll-agent.sh` wraps `scripts/install-agent.sh` (systemd unit + `/etc/heimdall/agent.env`). From a released hub that serves `SHA256SUMS`, hosts can also use the one-line `scripts/install-host.sh` bootstrap (see [docs/deploy.md](docs/deploy.md)). For agent + host OTEL collector, use `scripts/install-baremetal.sh` after you mint an OTEL token under Settings → Integrations in the UI.

### Helm (values only)

```bash
./scripts/install.sh --non-interactive --mode helm --dry-run \
  --public-url https://heimdall.example.com --storage postgres
./scripts/install.sh --non-interactive --mode helm --apply \
  --public-url https://heimdall.example.com --storage postgres
helm upgrade --install heimdall deploy/helm/heimdall \
  -f deploy/helm/heimdall/values-heimdall-generated.yaml
```

The installer writes a values overlay and secret file. It does not talk to your cluster API unless you run `helm` yourself.

## Server configure (re-runnable)

Server-side knobs that belong in files / env (not the web UI):

```bash
./scripts/install.sh configure --non-interactive --apply \
  --mode compose \
  --public-url https://heimdall.example.com \
  --tls on \
  --storage postgres \
  --otel-collector on
```

The installer records these values in the generated file. The stock `compose.yaml` reads the public URL and TLS cookie setting from it; the port (43123) and storage (Postgres) are fixed, so change those in a `compose.override.yaml` (see [installation](docs/user-guide/installation.md#option-a-docker-compose)).

| Knob | What it sets |
| --- | --- |
| `--public-url` / `--port` | `HEIMDALL_PUBLIC_URL`; `--port` sets the service port in Helm values only |
| `--tls on\|off` | `HEIMDALL_COOKIE_SECURE`, reminds you to terminate TLS at a reverse proxy |
| `--storage postgres\|pglite` | Compose Postgres service vs hub PGlite |
| `--otel-collector on\|off` | Prints a hint for wiring `deploy/otel/collector-docker-compose.yaml` |

Leave alert routing, MFA, OIDC, remotes, and token minting to the hub UI.

## Design notes

### Outbound-only agents

Each agent dials the hub. Host firewalls stay closed for Heimdall. That matches how I run labs where inbound SSH is already the exception.

### Security model

- Session auth with RBAC; admins must enroll TOTP (in the wizard) and can add passkeys under Settings.
- Agent ingest uses hashed agent tokens (or a bootstrap token for smoke installs).
- OTEL ingest uses a separate `hdo_…` token from Settings → Integrations.
- Production fails closed when `HEIMDALL_SESSION_SECRET` is missing.
- Publish pipeline strips private paths, lab hostnames, and agent-control files before any public snapshot.

## Known limits

- OTLP: HTTP JSON only (metrics, logs, traces). No gRPC, no protobuf.
- Default agent image is distroless and does not bundle Trivy; enable host posture with `install-agent.sh --with-trivy` (bare-metal) or `agent.hostPosture.enabled=true` with `agent.hostMounts.enabled=true` (Helm).
- Compose sample agent keeps Kubernetes scrape **off**. Helm chart defaults K8s scrape **on** for in-cluster agents.
- Public releases are squashed snapshot commits from the private repo; they are not a 1:1 private history mirror.
- Guided installer modes claimed here: **Compose** (file generation + documented `docker compose up`) and **Helm values overlay**. Full in-cluster verification is left to your `helm`/`kubectl` environment. Bare-metal **hub** install is not automated; bare-metal **agent** install is.

## Development

```bash
(cd apps/hub && npm ci && npm test && npm run lint && npm run build)
(cd apps/agent && go test ./...)
./scripts/handshake-smoke.sh   # needs Linux /proc; on macOS: ./scripts/handshake-smoke-linux.sh
```

Full documentation: [docs/documentation.md](docs/documentation.md) (user guide, API and configuration reference, design, runbooks).

More detail: [docs/development.md](docs/development.md), [docs/deploy.md](docs/deploy.md), [docs/architecture.md](docs/architecture.md).

## Support

- Questions: [GitHub Discussions](https://github.com/ohallord/heimdall/discussions)
- Bugs and feature requests: [GitHub Issues](https://github.com/ohallord/heimdall/issues)
- Anything you would rather not post publicly: [support@drohalloran.dev](mailto:support@drohalloran.dev)
- Security vulnerabilities: see the [security policy](SECURITY.md)

## License

Apache License 2.0. See [LICENSE](LICENSE).
