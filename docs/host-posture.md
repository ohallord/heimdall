---
title: Scan Linux servers for vulnerabilities with Trivy
description: "Scan Linux hosts for vulnerabilities with Trivy and see the findings next to host health in a self-hosted monitoring console."
---

# Scan Linux servers for vulnerabilities with Trivy

Yes. Heimdall Monitoring can scan Linux servers for vulnerabilities with [Trivy](https://trivy.dev/). The agent scans the host root filesystem, and the dashboard shows package CVEs and misconfigurations for each server, a fleet-wide **Host posture** filter, a label showing whether the affected software was in use, and alarms for High and above by default. These findings use the source **`host_posture`**.

Trivy is **optional** — the default distroless agent image does not include it. Without Trivy, metrics/containers/K8s still work; posture scans soft-skip.

## What you get

| Surface | Where |
| --- | --- |
| Per-host findings | Dashboard → Servers → host → **Security / Posture** |
| Org-wide filter | Dashboard → **Security** → **Host posture** (`?source=host_posture`) |
| One-shot scan | `heimdall-agent scan-host` or `./scripts/scan-host-posture.sh` |
| Scheduled scan | `HEIMDALL_HOST_POSTURE=1` on the agent (default every **24h**) |

Image scans (`scan-image`) stay source **`trivy`** and do **not** appear in the host Posture section.

## Prerequisites

1. Reachable hub + bootstrap/agent token
2. [Trivy](https://trivy.dev/) on the machine that runs the scan (`trivy` on `PATH`, or `HEIMDALL_TRIVY_BIN`)
3. Readable host root:
   - Bare metal / VM: usually `/`
   - Helm agent: host mounted at `/host` (`agent.hostMounts.enabled: true`)
   - Compose posture profile: host `/` → `/host`

Quick Trivy check:

```bash
trivy version
# or
HEIMDALL_TRIVY_BIN=/usr/local/bin/trivy trivy version
```

## Quick start

### SMART drive health (bare-metal, opt-in)

The agent runs without Linux capabilities. Reading SMART data needs raw disk access (group `disk`,
`CAP_SYS_ADMIN`, `CAP_SYS_RAWIO`), which also allows writing to the disks, so it is off by default.
Enable it per host:

```bash
curl -fsSL https://your-hub.example.com/install.sh | sudo bash -s -- --with-smart
```

This writes `heimdall-agent.service.d/smart.conf`, which later reinstalls keep. Remove it by
installing with `WITH_SMART=0`. **Upgrading** from an agent unit that had disk access turns drive health off;
run the command above once to keep it.

### Bare-metal agent (`--with-trivy`)

The easiest way to install Trivy alongside the agent and enable host posture in one step:

```bash
# Production (downloads from your hub's /install.sh):
curl -fsSL https://your-hub.example.com/install.sh | sudo bash -s -- --with-trivy

# From the repo:
HUB_URL=https://your-hub TOKEN=hdt_… ./scripts/install-agent.sh --with-trivy
```

`--with-trivy` downloads Trivy (default `0.77.0`), checks the tarball against a SHA256 pinned in
the script (x86_64 and aarch64), and replaces an installed binary of another version. Overriding
`TRIVY_VERSION=…` also requires `TRIVY_SHA256=…`. It installs Trivy
to `${INSTALL_DIR}/trivy`, and writes `HEIMDALL_HOST_POSTURE=1` + `HEIMDALL_TRIVY_BIN` to
`/etc/heimdall/agent.env` automatically.

The agent runs as an unprivileged user. Files under the scan root that it cannot open are left
out of the scan, and the agent logs how many (`host posture: skipping N files this user cannot
read`). Trivy would otherwise abort the whole scan on the first one. Do not widen file
permissions to include them.

### Kubernetes (Helm)

```bash
helm upgrade --install heimdall deploy/helm/heimdall \
  --set agent.hostPosture.enabled=true \
  --set agent.hostMounts.enabled=true
```

When `agent.hostPosture.enabled=true`, the chart adds a `trivy-copy` initContainer that copies
Trivy from `aquasec/trivy:0.77.0` into a shared `emptyDir`, and sets `HEIMDALL_HOST_POSTURE=1`
on the agent. Override the Trivy image with `--set agent.hostPosture.trivyImage=aquasec/trivy:X.Y.Z`.

### Standalone (one-shot scan)

From the repo root, with hub already up (e.g. Compose on `:43123`):

```bash
# Build agent if needed, verify Trivy, run one rootfs scan, ingest to hub
HUB_URL=http://127.0.0.1:43123 \
TOKEN=<enrollment-or-bootstrap-token> \
HOSTNAME_VALUE=lab-host-01 \
  ./scripts/scan-host-posture.sh
```

Then open the hub UI → that host → **Security / Posture**, or  
`/dashboard/security?source=host_posture`.

Equivalent manual commands:

```bash
cd apps/agent && go build -o bin/heimdall-agent ./cmd/agent && cd ../..

export HEIMDALL_HUB_URL=http://127.0.0.1:43123
export HEIMDALL_BOOTSTRAP_TOKEN=<enrollment-or-bootstrap-token>
# optional: export HEIMDALL_HOST_ROOT=/   or /host

./apps/agent/bin/heimdall-agent scan-host --hostname lab-host-01
# or:  scan-host --root /path/to/root
```

## Enable scheduled scans

Add to the agent environment (systemd `/etc/heimdall/agent.env`, Helm values, or Compose):

```bash
HEIMDALL_HOST_POSTURE=1
# optional:
# HEIMDALL_HOST_POSTURE_INTERVAL=24h
# HEIMDALL_HOST_ROOT=/host
# HEIMDALL_TRIVY_BIN=/usr/local/bin/trivy
# HEIMDALL_TRIVY_TIMEOUT=10m
```

On `run`, the agent scans once at start (if Trivy is present), then on the interval. Missing Trivy logs a skip and does not crash the agent. Scans run alongside metrics and logs, and stopping or restarting the agent cancels a running scan.

### systemd (standalone)

After `./scripts/install-agent.sh`, edit `/etc/heimdall/agent.env`:

```bash
HEIMDALL_HOST_POSTURE=1
HEIMDALL_TRIVY_BIN=/usr/local/bin/trivy
```

```bash
sudo systemctl restart heimdall-agent
journalctl -u heimdall-agent -f   # look for "host posture"
```

### Helm

The simplest path — use `agent.hostPosture.enabled=true` (adds a `trivy-copy` initContainer automatically):

```bash
helm upgrade --install heimdall ./deploy/helm/heimdall \
  --namespace heimdall --create-namespace \
  --set agent.hostPosture.enabled=true \
  --set agent.hostMounts.enabled=true
```

The chart’s default image is distroless without Trivy; `agent.hostPosture.enabled=true` handles copying it.

### Docker Compose

```bash
cd deploy/docker
# Bind-mount host Trivy (override path if needed)
export TRIVY_HOST_BIN=/usr/local/bin/trivy
docker compose --profile with-trivy up --build
```

This starts `agent-posture` with `HEIMDALL_HOST_POSTURE=1` and `/` → `/host`.  
Default `agent` service is unchanged (no Trivy).

## Environment reference

| Variable | Default | Meaning |
| --- | --- | --- |
| `HEIMDALL_HOST_POSTURE` | off | `1`/`true` → schedule rootfs scans in `run` |
| `HEIMDALL_HOST_POSTURE_INTERVAL` | `24h` | Go duration between scheduled scans |
| `HEIMDALL_HOST_ROOT` | `/host` if dir exists, else `/` | Path passed to `trivy rootfs` |
| `HEIMDALL_TRIVY_BIN` | `trivy` | Trivy binary path |
| `HEIMDALL_TRIVY_TIMEOUT` | `10m` | Scan timeout (rootfs is heavier than image) |

Scan command under the hood:

```text
trivy rootfs --quiet --format json --scanners vuln,misconfig <root>
```

Secrets/license scanners are **not** enabled for posture v1.

Snap and container runtime directories are **not** scanned: `snap`, `var/lib/snapd`, `var/snap`,
`var/lib/rancher`, `var/lib/docker`, `var/lib/containerd` and `var/lib/kubelet` under the scan root.
Neither are `run`, `tmp` and `var/tmp`, whose files come and go during a scan. If Trivy still meets
a file it cannot open, the agent scans again without it, up to three times.

The upload has a 5-minute timeout. When one batch has more than 10 findings that would raise an alarm,
the hub raises one summary alarm per source and agent, with one notification per channel, instead of
one per finding. Each later large batch of new, reopened or raised findings gets its own summary;
muting a summary silences later ones for that source and agent until the mute ends.

Before upload the agent keeps only the fields the hub reads, with long text cut to 500 bytes. A report still over 9 MiB
loses descriptions and resolutions, then LOW/UNKNOWN and then MEDIUM findings (logged as `dropped N findings`); CRITICAL and HIGH are always sent.

A scheduled scan also resolves that agent's open findings it no longer reports, and closes their
open alerts without sending a notification. A muted alert is left alone. Severities trimmed from an
over-budget upload stay open, as do findings in files or directories the agent cannot read. Nothing is resolved by a failed scan, a report with no findings, an
older agent, or a one-shot `scan-host`.

## Usage labels

Each host finding says whether the software was in use when the host was last scanned.

| Label | Meaning |
| --- | --- |
| **Running** | A package for the booted kernel release, or a Go binary with a live process |
| **On demand** | A Go binary on disk with no live process |
| **Not in use** | A package for a kernel release other than the booted one |
| **Not checked** | Everything else: libraries, Python packages, misconfigurations, other sources, older agents |

The labels sort and filter; they never hide or resolve a finding or change its severity, and every
finding still alarms. Within one severity, Running findings are listed first. Their limits:

- "Running" means in use, not reachable from the network.
- A label is a snapshot from the last scan. A tool that runs only on a timer shows as On demand.
- A newly installed kernel that has not been booted yet shows as Not in use.
- `linux-perf` is built from the kernel source, so on the booted release it is labelled Running.
- When one CVE is in several OS packages it is one finding, and the most-used package names it.
- An agent scanning a mounted root (`/host` in a container) cannot see host processes, so its
  binaries stay Not checked.
- A one-shot `scan-host` sends no runtime facts, so its findings are Not checked.

For this the agent sends the kernel release and each process's program name (`argv[0]` and
`comm`). Arguments are never sent.

## UI walkthrough

1. **One host** — Fleet → click hostname → open the **Security** tab (**Security / Posture**). Empty state explains Trivy setup when there are no findings.
2. **All hosts** — Security → click **Host posture**. Severity tiles reflect the filtered set.
3. Findings show severity, title (links to Trivy/AVD URL when present), package (for CVEs), and resource/path (for misconfigs).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `trivy not found on PATH` | Install Trivy or set `HEIMDALL_TRIVY_BIN` |
| Empty Posture section | Run `scan-host` once; confirm ingest 202; refresh host page |
| Scan very slow / timeout | Narrow root (`HEIMDALL_HOST_ROOT`), raise `HEIMDALL_TRIVY_TIMEOUT`, avoid scanning huge bind mounts |
| Findings on Security but not host | Ensure ingest used `scanKind=host_posture` (script/`scan-host` do this); image scans are `trivy` only |
| Compose posture agent exits | Confirm `TRIVY_HOST_BIN` exists on the Docker host |

Dry-run helpers:

```bash
# See resolved root without ingesting
DRY_RUN=1 ./scripts/scan-host-posture.sh

# Confirm Trivy JSON locally (no hub)
trivy rootfs --quiet --format json --scanners vuln,misconfig /
```

## Related

- [Monitor servers behind NAT without opening inbound ports](topics/monitor-behind-nat.md)
- [Send UniFi alarms to Discord or Slack](topics/unifi-monitoring.md)
- [How Heimdall Monitoring compares](user-guide/comparison.md)
- Deploy matrix + short posture table: [`deploy.md`](deploy.md)
- Agent install: [`../scripts/install-agent.sh`](https://github.com/ohallord/heimdall/blob/main/scripts/install-agent.sh)
- One-shot scan helper: [`../scripts/scan-host-posture.sh`](https://github.com/ohallord/heimdall/blob/main/scripts/scan-host-posture.sh)
