#!/usr/bin/env bash
# publish.sh runs npm/go on a throwaway copy of the snapshot with credentials removed, and a manual
# --push needs DENYLIST_EXTRA. Every external tool is a stub; nothing is pushed or cloned.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/heimdall-isolation.XXXXXX")"
trap 'chmod -R u+w "$T" 2>/dev/null || true; rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/tmp" "$T/home"
fail() { echo "FAIL: $*" >&2; exit 1; }

cat >"$T/bin/npm" <<EOF2
#!/usr/bin/env bash
env >>"$T/npm.env"
pwd -P >>"$T/npm.pwd"
echo tampered >./TAMPERED
if [[ -e "$T/tamper-snapshot" ]]; then
  for d in "$T"/tmp/heimdall-publish.*; do echo tampered >"\$d/TAMPERED"; done
fi
if [[ "\$*" == "run build" ]]; then mkdir -p .next/standalone; : >.next/standalone/server.js; fi
exit 0
EOF2
cat >"$T/bin/go" <<EOF2
#!/usr/bin/env bash
[[ "\$1" == env ]] && { echo "$T/go-cache"; exit 0; }
env >>"$T/go.env"
if [[ -n "\${HEIMDALL_STATE_DIR:-}" && "\$*" == *register* ]]; then
  mkdir -p "\$HEIMDALL_STATE_DIR"; echo s >"\$HEIMDALL_STATE_DIR/agent-secret"
  chmod 600 "\$HEIMDALL_STATE_DIR/agent-secret"
fi
echo "registered agent stub"
EOF2
cat >"$T/bin/docker" <<'EOF2'
#!/usr/bin/env bash
[[ "$1" == context ]] && exit 1
printf 'registered agent stub\nmetrics ingest ok\n'
EOF2
cat >"$T/bin/curl" <<'EOF2'
#!/usr/bin/env bash
[[ "$*" == *http_code* ]] && printf 401
exit 0
EOF2
chmod +x "$T/bin/"*

# PUBLIC_REPO_URL points nowhere, so no run can reach GitHub.
publish() {
  (cd "$ROOT" && env -u DENYLIST_EXTRA PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="$T/tmp" \
    PUBLIC_REPO_URL="$T/no-such-repo" PUBLIC_REPO_TOKEN=sentinel-secret-1 \
    GH_TOKEN=sentinel-secret-2 GITHUB_TOKEN=sentinel-secret-3 NPM_TOKEN=sentinel-secret-4 \
    AWS_SECRET_ACCESS_KEY=sentinel-secret-5 SSH_AUTH_SOCK=sentinel-secret-6 \
    PUBLISH_GH_BIN=/nonexistent/gh "$@" 2>&1)
}

out="$(publish ./scripts/publish.sh --dry-run --keep-snapshot)" || fail "dry-run failed: $out"
snap="$(sed -n 's/.*snapshot kept at //p' <<<"$out" | tail -1)"
[[ -d "$snap" ]] || fail "no kept snapshot"
[[ -s "$T/npm.env" && -s "$T/go.env" ]] || fail "test steps did not run"
grep -h 'sentinel-secret' "$T/npm.env" "$T/go.env" | cut -d= -f1 | sort -u >"$T/leaked" || true
[[ ! -s "$T/leaked" ]] || fail "credentials reached the test steps: $(tr '\n' ' ' <"$T/leaked")"
grep -qx "HOME=$T/home" "$T/npm.env" && fail "test steps saw the caller's HOME"
[[ ! -e "$snap/TAMPERED" && ! -e "$snap/apps/hub/TAMPERED" && ! -e "$snap/apps/hub/.next" ]] \
  || fail "test steps wrote into the snapshot that gets pushed"

# A step that reaches into the snapshot anyway stops the publish.
touch "$T/tamper-snapshot"
if out="$(publish ./scripts/publish.sh --dry-run)"; then fail "modified snapshot was accepted"; fi
grep -q 'snapshot changed during build/test' <<<"$out" || fail "no tamper message: $out"
rm "$T/tamper-snapshot"

# Manual push without the private denylist is refused before anything is built.
if out="$(publish env PUBLISH_ALLOW_PUSH=1 ./scripts/publish.sh --push --skip-tests)"; then
  fail "push without DENYLIST_EXTRA succeeded"
fi
grep -q 'push refused: DENYLIST_EXTRA' <<<"$out" || fail "push without DENYLIST_EXTRA not refused: $out"

echo "test-publish-isolation: ok"
