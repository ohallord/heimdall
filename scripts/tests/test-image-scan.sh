#!/usr/bin/env bash
# trivy-action ignores `severity` for SARIF output unless limit-severities-for-sarif is set,
# so every SARIF step must set it or the Security tab fills with UNKNOWN/LOW advisories.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

wf=.github/workflows/image-scan.yml
sarif=$(grep -cE '^ +format: sarif$' "$wf")
limited=$(grep -cE '^ +limit-severities-for-sarif: true$' "$wf" || true)
if [[ "$sarif" -eq 0 || "$sarif" -ne "$limited" ]]; then
  echo "FAIL: $wf has $sarif SARIF scans but $limited limit severities" >&2
  exit 1
fi
echo "ok: image scan SARIF is limited to the configured severities"
