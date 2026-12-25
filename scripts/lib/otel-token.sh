# shellcheck shell=bash
# Shared by the OTel install scripts.
#
# read_otel_token
#   Sets OTEL_TOKEN from OTEL_TOKEN_FILE (preferred: keeps the token out of shell history)
#   or leaves the OTEL_TOKEN env value. Returns 1 if neither yields a token.
read_otel_token() {
  if [[ -n "${OTEL_TOKEN_FILE:-}" ]]; then
    [[ -r "${OTEL_TOKEN_FILE}" ]] || { echo "error: OTEL_TOKEN_FILE not readable: ${OTEL_TOKEN_FILE}" >&2; return 1; }
    OTEL_TOKEN="$(tr -d '[:space:]' <"${OTEL_TOKEN_FILE}")"
  fi
  if [[ -z "${OTEL_TOKEN:-}" ]]; then
    echo "error: set OTEL_TOKEN_FILE (preferred) or OTEL_TOKEN to the hdo_… ingest token" >&2
    return 1
  fi
}

# Same rule as install-agent.sh and the agent (apps/agent/internal/config/huburl.go): https, or
# plain http only on loopback, an in-cluster / single-label name, or a private-network address or
# LAN name. Keep identical to install-agent.sh (test-install-otelcol.sh checks).
hub_url_secure() {
  local rest host
  case "$1" in https://*) return 0 ;; http://*) ;; *) return 1 ;; esac
  rest="${1#http://}"; rest="${rest%%/*}"; rest="${rest##*@}"
  case "$rest" in "[::1]"|"[::1]:"*) return 0 ;; esac
  host="${rest%%:*}"
  [[ "$host" == localhost || "$host" =~ ^127\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && return 0
  # RFC 1918, CGNAT (tailnets), IPv6 ULA, LAN-only names.
  [[ "$host" =~ ^10\. || "$host" =~ ^192\.168\. || "$host" =~ ^172\.(1[6-9]|2[0-9]|3[01])\. ]] && return 0
  [[ "$host" =~ ^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\. ]] && return 0
  [[ "$rest" =~ ^\[f[cd][0-9a-fA-F]*: ]] && return 0
  [[ "$host" == *.lan || "$host" == *.local || "$host" == *.home.arpa || "$host" == *.internal ]] && return 0
  [[ "$host" =~ ^[0-9.]+$ ]] && return 1
  [[ "$host" != *.* || "$host" == *.svc || "$host" == *.svc.cluster.local ]]
}

# require_hub_url SCRIPT
#   Exits 2 if HUB_URL is empty, or is plain http to a public host without
#   HEIMDALL_ALLOW_INSECURE=1 (the ingest token would cross the network unencrypted). Under sudo the usual cause is that sudo dropped the caller's env
#   (sudo-rs has no -E), so say how to pass it.
require_hub_url() {
  if [[ -n "${HUB_URL:-}" ]]; then
    hub_url_secure "$HUB_URL" && return 0
    case "${HEIMDALL_ALLOW_INSECURE:-0}" in
      1|true|yes|on)
        echo "warning: ${HUB_URL} is not https (HEIMDALL_ALLOW_INSECURE=1)" >&2
        return 0 ;;
    esac
    echo "error: refusing non-https HUB_URL ${HUB_URL}: the ingest token would cross the network unencrypted." >&2
    echo "       Use https, or on a trusted LAN set HEIMDALL_ALLOW_INSECURE=1." >&2
    exit 2
  fi
  echo "error: HUB_URL is required" >&2
  if [[ -n "${SUDO_USER:-}" ]]; then
    echo "  sudo resets the environment. Pass variables after 'sudo env':" >&2
    echo "  sudo env HUB_URL=https://hub.example.com OTEL_TOKEN_FILE=\$HOME/hdo.txt ./scripts/$1" >&2
  fi
  exit 2
}
