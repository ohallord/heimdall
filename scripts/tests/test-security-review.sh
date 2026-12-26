#!/usr/bin/env bash
# security-review.sh must never report "clean" for a check that found something or could not run.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"

cat >"$tmp/bin/gh" <<'EOF'
#!/bin/sh
case "$*" in
  *dependabot/alerts*)
    [ "$FAKE" = gh-broken ] && { echo "HTTP 403" >&2; exit 1; }
    [ "$FAKE" = alert ] && echo "#1 high leftpad -> 1.0.1" ;;
esac
exit 0
EOF
cat >"$tmp/bin/npm" <<'EOF'
#!/bin/sh
exit 0
EOF
cat >"$tmp/bin/go" <<'EOF'
#!/bin/sh
exit 0
EOF
cat >"$tmp/bin/docker" <<'EOF'
#!/bin/sh
case "$1" in
  run) [ "$FAKE" = cve ] && exit 10; [ "$FAKE" = trivy-broken ] && exit 1 ;;
  buildx) [ "$FAKE" = build-broken ] && exit 1 ;;
esac
exit 0
EOF
chmod +x "$tmp/bin/"*

fail=0
expect() {
  local mode="$1" want="$2" got=0
  FAKE="$mode" PATH="$tmp/bin:$PATH" SECURITY_REVIEW_OUT="$tmp/$mode" \
    "$root/scripts/security-review.sh" >"$tmp/$mode.out" 2>&1 || got=$?
  if [[ "$got" -ne "$want" ]]; then
    echo "FAIL $mode: exit $got, want $want"
    cat "$tmp/$mode.out"
    fail=1
  fi
}

expect clean 0
expect alert 1
expect cve 1
expect gh-broken 2
expect trivy-broken 2
expect build-broken 2
grep -q 'leftpad' "$tmp/alert/report.md" || { echo "FAIL: alert missing from report"; fail=1; }

[[ "$fail" -eq 0 ]] && echo "ok security-review"
exit "$fail"
