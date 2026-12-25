#!/usr/bin/env bash
# Install Heimdall agent + OpenTelemetry Collector on bare metal / VM.
# The collector half is scripts/install-otelcol.sh (downloads + checksum-verifies otelcol-contrib).
#
# Required:
#   HUB_URL      Hub base URL (e.g. https://heimdall.example.com)
#   TOKEN        Agent bootstrap / agent token (hdt_…)
#   OTEL_TOKEN_FILE or OTEL_TOKEN   OTEL ingest token from Settings → Integrations (hdo_…)
#
# Optional:
#   BINARY / INSTALL_DIR / DRY_RUN=1
#   WITH_SMART=1 / --with-smart   S.M.A.R.T. disk health (see install-agent.sh)
#   OTELCOL_BIN / OTELCOL_VERSION / OTELCOL_DOWNLOAD_BASE   see install-otelcol.sh
#   AGENT_ID     agt_… for host metric mirror + log binding
#   LOG_UNITS    comma-separated systemd units for journald (e.g. sshd.service,nginx.service)
#   LOG_PATHS    comma-separated file globs for filelog
#   Plus install-agent.sh options: HOSTNAME_VALUE, CLUSTER_ID, ENABLE_K8S, …
set -euo pipefail

HUB_URL="${HUB_URL:-}"
TOKEN="${TOKEN:-}"
INSTALL_DIR="${INSTALL_DIR:-/usr/local/bin}"
DRY_RUN="${DRY_RUN:-0}"
AGENT_ID="${AGENT_ID:-}"
LOG_UNITS="${LOG_UNITS:-}"
LOG_PATHS="${LOG_PATHS:-}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<'USAGE'
Usage: HUB_URL=… TOKEN=… OTEL_TOKEN_FILE=… ./scripts/install-baremetal.sh

Installs heimdall-agent (via install-agent.sh) and otelcol-contrib (via install-otelcol.sh) with
hostmetrics + journald/filelog → Heimdall /v1/metrics and /v1/logs.

Environment:
  HUB_URL TOKEN                    required
  OTEL_TOKEN_FILE | OTEL_TOKEN     required (file preferred)
  OTELCOL_BIN                      local otelcol-contrib; skips download
  AGENT_ID                         optional agt_… resource attribute
  LOG_UNITS                        comma-separated systemd units for journald
  LOG_PATHS                        comma-separated file globs for filelog
  HEIMDALL_ALLOW_INSECURE=1        accept a plain-http HUB_URL (install-agent.sh refuses it otherwise)
  WITH_TRIVY=1                     download Trivy and enable host posture scans (passed to install-agent.sh)
  TRIVY_VERSION                    Trivy release to download (default: 0.77.0)
  TRIVY_SHA256                     tarball SHA256; required when TRIVY_VERSION is overridden
  WITH_SMART=1 | --with-smart      S.M.A.R.T. disk health (passed to install-agent.sh)
  DRY_RUN=1                        print steps only
USAGE
}

for _arg in "$@"; do
  case "$_arg" in
    -h|--help)    usage; exit 0 ;;
    --with-smart) export WITH_SMART=1 ;;
  esac
done

if [[ -z "$HUB_URL" || -z "$TOKEN" || ( -z "${OTEL_TOKEN:-}" && -z "${OTEL_TOKEN_FILE:-}" ) ]]; then
  echo "error: HUB_URL, TOKEN, and OTEL_TOKEN_FILE (or OTEL_TOKEN) are required" >&2
  usage >&2
  exit 2
fi

HUB_URL="${HUB_URL%/}"

# Variables are exported, not passed as `env NAME=value` arguments: command lines are visible to
# every local user, and both installers need a token.
echo "==> Installing Heimdall agent"
(
  export HUB_URL TOKEN DRY_RUN INSTALL_DIR
  for v in HOSTNAME_VALUE CLUSTER_ID ENABLE_K8S BINARY WITH_TRIVY TRIVY_VERSION TRIVY_SHA256 WITH_SMART; do
    if [[ -n "${!v:-}" ]]; then export "${v?}"; fi
  done
  "$ROOT/scripts/install-agent.sh"
)

echo "==> Installing OpenTelemetry Collector (install-otelcol.sh)"
(
  export HUB_URL DRY_RUN INSTALL_DIR AGENT_ID LOG_UNITS LOG_PATHS
  # Export optional overrides only when set, so install-otelcol.sh keeps its defaults.
  for v in OTEL_TOKEN OTEL_TOKEN_FILE OTELCOL_BIN OTELCOL_VERSION OTELCOL_DOWNLOAD_BASE DESTDIR \
    OTEL_ENV_FILE OTEL_CONFIG_DST COLLECTOR_SRC OTEL_UNIT_SRC OTEL_UNIT_DST; do
    if [[ -n "${!v:-}" ]]; then export "${v?}"; fi
  done
  "$ROOT/scripts/install-otelcol.sh"
)

echo "Done baremetal install."
echo "  Hub:        ${HUB_URL}"
echo "  Agent env:  /etc/heimdall/agent.env"
