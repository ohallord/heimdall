# Changelog

## [Unreleased]

### Added

- Host findings are labelled Running, On demand, Not in use or Not checked. Labels sort and filter; they never hide or downgrade a finding.
- `HEIMDALL_OIDC_ALLOWED_DOMAINS` restricts SSO to verified email domains.
- Helm: NetworkPolicy limiting the bundled Postgres to the hub and backup pods.

### Changed

- **Upgrade note:** S.M.A.R.T. disk health is now opt-in (`--with-smart`), including on upgrade.
- **Upgrade note:** `/mcp` always needs a bearer token, and MCP OAuth clients must sign in again.
- **Upgrade note:** admins without MFA can only enroll or sign out until they enroll.
- **Upgrade note:** silent agents now raise "Agent offline", including ones already offline at upgrade.
- Compose reads the public URL and cookie settings from the environment.
- Host posture scans run in the background, skip snap, container runtime and temporary directories, and raise one summary alarm for large batches.
- OpenTelemetry Collector 0.167.0, Trivy 0.77.0, Beyla 3.46.0, and updated Go and library dependencies.

### Fixed

- The hub lockfile pins minimatch 11.0.25 so `npm audit --audit-level=moderate` no longer fails on GHSA-p9q2-3w37-w9wr.
- The public docs site uses search-oriented page titles, a working troubleshooting runbooks link, smaller screenshots, and lazy-loaded images below the first screen.
- Homepage and ranking pages use the full name Heimdall Monitoring, answer UniFi, NAT and Trivy searches in the first paragraph, and link those three guides from the homepage.
- The "Agent offline" alarm now fires.
- Backup restore accepts exported alert rules, including custom rules, and MCP tokens.
- Settings shows and keeps the saved findings alarm severity; dead mobile menu links are fixed.
- Finding totals count every open finding, not just the listed ones.
- Alarms close when their finding resolves; host findings no longer reported by a scan are resolved.
- Host posture scans no longer fail on unreadable or short-lived files, or on oversized reports.
- The agent stops promptly during a scan, and drops a log batch only on 400, 413 or 422.
- The host collector installer verifies downloads against the current upstream checksum files.

### Security

- Fixes GHSA-vf52-ppm4-c35w in the OpenTelemetry Collector.
- Sign-out revokes the session; cross-site sign-in posts are refused.
- Kubernetes pod logs and event messages are redacted on ingest.
- Tighter OAuth limits, ingest token visibility, MCP scope handling and OTel metric mirroring.
- Log rule matching is time-bounded, and the certificate probe checks target addresses.
- The host agent has no extra capabilities by default.

## 0.1.1

### Added

- Public signed (cosign) multi-arch images on GHCR; Helm uses them by default and Compose can.
- Alerting: custom metric and log-text rules, acknowledge, maintenance windows, one-step escalation, a durable notification outbox with retry, a generic webhook channel, incident grouping and timeline, baseline anomaly, disk-fill and certificate-expiry alarms, and SLO error-budget burn alerts.
- Uptime: keyword, DNS, ping and heartbeat checks and a public `/status` page.
- Fleet: compact tabbed host page with a range selector; network, disk I/O, swap, temperature, process, TCP and container history; Kubernetes node, namespace and pod usage; NVIDIA GPU and S.M.A.R.T. disk health.
- Security: one-flag host posture (`--with-trivy` / `agent.hostPosture.enabled`), hourly findings sync, and a minimum-severity threshold for findings alarms.
- Data: hourly and daily rollups, disk-fill forecast, narrow metric tables, OTel metric filtering and span sampling.
- User and alert-channel management in Settings, passkey MFA at login.
- MCP: 11 read-only tools with named, scoped tokens.
- Outbound heartbeat and `/api/v1/health/ready`.
- Dark mode, phone layout and installable web app manifest.

### Changed

- The agent image runtime is now distroless Debian 13.
- OTel metric filtering and span sampling are on by default (see `docs/user-guide/upgrading.md`).

### Fixed

- Signed-out visits to `/` redirect to `/login`.
- Concurrent hub starts no longer race on schema apply.

### Security

- Hub image no longer ships npm, npx, or corepack; removes 22 HIGH CVEs in npm's bundled `tar` (CVE-2026-140118 … CVE-2026-140252, fixed in `tar` 8.0.x). Hub runtime is `node server.js` and does not need a package manager.
- CI (`ci.yml` `images` job) now Trivy-gates both the hub and agent images at CRITICAL/HIGH (ignore-unfixed, exit-code 1) before the dist check and after each image build. Agent build now runs with `load: true` so the scan can reach the loaded image.

## 0.1.0

### Fixed

- Container restart-loop alarms only fire for recent restarts, not lifetime restart counts.
- Healthy Kubernetes counts are reported as 0, so short Pending blips no longer add up into an alarm.
- The agent reuses one Docker client, so it no longer leaks socket connections.
- The Beyla DaemonSet memory limit defaults to 1Gi; 512Mi was OOMKilled on nodes with many short-lived processes.
- GitHub and GitLab security sync resolves findings that were closed upstream, syncs code scanning alerts (linked to the source line), and sends a `User-Agent` on GitHub requests.
- The MCP sign-in page is styled and accepts a username.
- The hub bundles IBM Plex so image builds no longer fetch Google Fonts.
- MCP tools follow the org that has an admin (or `HEIMDALL_ORG_ID`), and `heimdall_alerts` can filter by rule and host and returns open counts by rule.

### Added

- Synthetic uptime checks (HTTP, TCP, TLS certificate) run by the hub, with a Dashboard → Uptime page and `/api/v1/uptime`. See `docs/runbooks/uptime-checks.md`.
- Alert channels for ntfy, Pushover, Telegram and PagerDuty.
- Per-rule and org-wide alert sustain window: a breach must last before an alert opens.
- Audit log of administrative changes (Admin page, `/api/v1/admin/audit`). See `docs/runbooks/audit-log.md`.
- Scheduled GitHub and GitLab remote security sync per org (cron expression on Settings), following API pagination.
- Read-only MCP endpoint (including Grok sign-in) so AI assistants can query fleet status, alarms and findings. See `docs/runbooks/mcp-exposure.md`.
- Real, synthetic-data screenshots in the README and docs (`docs/screenshots/`).
- Private→public publish pipeline (`.publish/`, `scripts/publish.sh`) with fail-closed allowlist, replace map, denylist gates, and dry-run default.
- Guided server installer (`scripts/install.sh`) for Docker Compose and Helm values generation; re-runnable `configure`.
- Guided agent enrollment wrapper (`scripts/enroll-agent.sh`) that writes tokens via protected files and never accepts secret CLI args.
- Public README with architecture diagram, compose quick start, installer docs.
- Bifrost Beacon brand (Concept B): SVG masters, PNG/ICO/OG assets, hub favicon/header/OG wiring.

### Security

- Dependencies updated to clear the open `golang.org/x/net`, `semver` and hub lockfile advisories.
- Publish push runs only with `PUBLISH_ALLOW_PUSH=1` and `PUBLIC_REPO_TOKEN`. A dry-run never pushes.
- Installers generate secrets into mode-0600 files and redact secrets from dry-run output.
