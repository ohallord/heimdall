---
title: Self-hosted Heimdall Monitoring for servers, Docker and Kubernetes
description: Heimdall Monitoring is self-hosted monitoring for servers, Docker and Kubernetes, with uptime checks, vulnerability scanning, log threats and OpenTelemetry APM.
hide:
  - navigation
  - toc
---

<div class="hm-hero" markdown>

# One console for your whole fleet

Self-hosted monitoring for servers, Docker and Kubernetes. Uptime checks, security findings, OpenTelemetry APM and alerting in a single service. Outbound-only agents work behind NAT, with no inbound ports.

[Get started](user-guide/installation.md){ .md-button .md-button--primary }
[Features tour](user-guide/features.md){ .md-button }
[View on GitHub](https://github.com/ohallord/heimdall){ .md-button }

</div>

![Heimdall Monitoring fleet overview](screenshots/fleet.png){ .hm-shot }

*Screenshots use synthetic demo data.*

## Why Heimdall Monitoring

<div class="grid cards" markdown>

-   **One service, not a stack**

    Fleet health (with NVIDIA GPU and S.M.A.R.T. disk health), security findings, uptime checks and public `/status` page, SLOs, disk-fill forecasts, logs, APM and alerting without wiring together Prometheus, Grafana, an uptime tool and a scanner. The hub and Postgres are the only things to run.

-   **Outbound-only agents**

    Agents dial out to the hub. Host firewalls stay closed and machines behind NAT work.

-   **Security next to health**

    Trivy and OSV findings, one-flag host posture (`--with-trivy`), GitHub Dependabot and code scanning alerts, GitLab security alerts and optional Falco runtime events sit beside CPU, memory and uptime.

-   **Alerts that reach you**

    Sustain windows, custom metric/log rules, anomaly and forecast alarms, SLO burn alerts, incident timelines, acknowledge, maintenance windows, escalation, auto-recovery, mute and quiet hours. Email, Slack, Discord, SMS, ntfy, Pushover, Telegram, PagerDuty and webhooks.

-   **Homelab to small fleet**

    Built for one person or a small team managing tens of servers, with Docker Compose or Helm installs.

-   **Locked down by default**

    OIDC SSO, TOTP and passkey MFA, per-agent tokens and an audit log of administrative changes.

</div>

## See it

<div class="grid" markdown>

![Host detail](screenshots/host-detail.png)

![Alarm console](screenshots/alerts.png)

![Synthetic uptime checks](screenshots/uptime.png)

![Audit log](screenshots/audit-log.png)

</div>

## Install in minutes

```bash
git clone https://github.com/ohallord/heimdall && cd heimdall/deploy/docker
# create .env with your secrets first: see the installation guide
docker compose up -d --build
```

The [installation guide](user-guide/installation.md) has the exact `.env` values to generate.

Then enroll a server from the console with one command:

```bash
curl -fsSL https://<your-hub>/install.sh | sudo bash
```

Prefer Kubernetes? See the [Helm install](user-guide/installation.md). Not sure Heimdall Monitoring is the right fit? Read how it [compares to Prometheus + Grafana, Uptime Kuma, Beszel, Netdata and Datadog](user-guide/comparison.md).

## Where next

<div class="grid cards" markdown>

-   [**User guide**](user-guide/overview.md): concepts, install, upgrades, how-tos
-   [**Reference**](reference/configuration.md): configuration, agent CLI, HTTP API
-   [**Kubernetes monitoring**](topics/kubernetes-monitoring.md): Helm install, pods, exposure
-   [**UniFi alarms to Discord or Slack**](topics/unifi-monitoring.md): Alarm Manager webhooks
-   [**Monitor servers behind NAT**](topics/monitor-behind-nat.md): outbound-only agents, no inbound ports
-   [**Scan Linux servers with Trivy**](host-posture.md): host vulnerability findings
-   [**Passkeys and SSO**](topics/passkey-mfa.md): TOTP, WebAuthn, OIDC
-   [**Alert channels**](topics/webhook-alerts.md): Slack, ntfy, PagerDuty and more
-   [**OpenTelemetry**](otel.md): send metrics, logs and traces
-   [**All documentation**](documentation.md): design, runbooks and contributing

</div>

## Support

- Questions: [GitHub Discussions](https://github.com/ohallord/heimdall/discussions)
- Bugs and feature requests: [GitHub Issues](https://github.com/ohallord/heimdall/issues)
- Anything you would rather not post publicly: [support@drohalloran.dev](mailto:support@drohalloran.dev)
- Security vulnerabilities: see the [security policy](https://github.com/ohallord/heimdall/security/policy)
