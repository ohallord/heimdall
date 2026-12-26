#!/usr/bin/env bash
# Weekly security review: gather every open security signal into one report.
# Read-only: it changes no dependency, alert, PR or branch.
# Procedure: docs/runbooks/weekly-security-review.md
#
# Exit: 0 nothing to do, 1 action needed, 2 a check could not run (never read as clean).
# Needs: gh (logged in), docker, npm, go.
set -uo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
repo="${SECURITY_REVIEW_REPO:-ohallord/heimdall}"
out="${SECURITY_REVIEW_OUT:-$root/tmp/runner/security-review-$(date -u +%Y%m%dT%H%M%SZ)}"
trivy_image="${SECURITY_REVIEW_TRIVY_IMAGE:-aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36}"
report="$out/report.md"
actions=0
broken=0

mkdir -p "$out" || exit 2
printf '# Security review %s\n' "$(date -u +%F)" >"$report"
printf 'Commit: %s\n' "$(git -C "$root" rev-parse --short HEAD 2>/dev/null || echo unknown)" >>"$report"

# section <title> <status> <log>
section() {
  printf '\n## %s: %s\n\n' "$1" "$2" >>"$report"
  if [[ -s "$3" ]]; then
    { echo '```'; head -n 100 "$3"; echo '```'; } >>"$report"
  fi
  printf '%-32s %s\n' "$1" "$2"
}

# listing <title> <command...> : any output line is something to act on.
listing() {
  local title="$1" log="$out/$2.log"
  shift 2
  if ! "$@" >"$log" 2>"$log.err"; then
    broken=1
    section "$title" "COULD NOT RUN" "$log.err"
  elif [[ -s "$log" ]]; then
    actions=1
    section "$title" "ACTION" "$log"
  else
    section "$title" "clean" "$log"
  fi
}

# gate <title> <name> <command...> : non-zero exit is a finding.
gate() {
  local title="$1" log="$out/$2.log"
  shift 2
  if "$@" >"$log" 2>&1; then
    section "$title" "clean" /dev/null
  else
    actions=1
    section "$title" "ACTION" "$log"
  fi
}

need() {
  command -v "$1" >/dev/null 2>&1 && return 0
  broken=1
  section "$2" "COULD NOT RUN ($1 not found)" /dev/null
  return 1
}

if need gh "GitHub alerts"; then
  listing "Dependabot alerts" dependabot \
    gh api --paginate "repos/$repo/dependabot/alerts?state=open&per_page=100" \
    --jq '.[] | "#\(.number) \(.security_advisory.severity) \(.dependency.package.name) -> \(.security_vulnerability.first_patched_version.identifier // "no fix") (\(.dependency.manifest_path))"'
  listing "Dependabot pull requests" dependabot-prs \
    gh pr list -R "$repo" --state open --author 'app/dependabot' --limit 100 \
    --json number,title --jq '.[] | "#\(.number) \(.title)"'
  listing "Code scanning alerts" code-scanning \
    gh api --paginate "repos/$repo/code-scanning/alerts?state=open&per_page=100" \
    --jq '.[] | "#\(.number) \(.rule.security_severity_level // .rule.severity // "unknown") \(.rule.id) \(.most_recent_instance.category) \(.most_recent_instance.location.path)"'
  listing "Secret scanning alerts" secrets \
    gh api --paginate "repos/$repo/secret-scanning/alerts?state=open&per_page=100" \
    --jq '.[] | "#\(.number) \(.secret_type)"'
fi

if need npm "npm"; then
  gate "npm audit (apps/hub)" npm-audit npm --prefix "$root/apps/hub" audit --audit-level=low
  # npm outdated exits 1 when anything is behind; only unreadable output is a failure.
  npm --prefix "$root/apps/hub" outdated >"$out/npm-outdated.log" 2>"$out/npm-outdated.err"
  if [[ $? -gt 1 || ( -s "$out/npm-outdated.err" && ! -s "$out/npm-outdated.log" ) ]]; then
    broken=1
    section "npm outdated (informational)" "COULD NOT RUN" "$out/npm-outdated.err"
  else
    section "npm outdated (informational)" "see list" "$out/npm-outdated.log"
  fi
fi

if need go "Go"; then
  gate "govulncheck (apps/agent)" govulncheck \
    env -C "$root/apps/agent" go run golang.org/x/vuln/cmd/govulncheck@v1.9.0 ./...
  # shellcheck disable=SC2016
  listing "Go modules behind (direct)" go-outdated \
    env -C "$root/apps/agent" go list -u -m \
    -f '{{if and .Update (not .Indirect)}}{{.Path}} {{.Version}} -> {{.Update.Version}}{{end}}' all
fi

# Rebuild on freshly pulled bases, so CVEs published since the last CI run show up.
if need docker "Image CVE scan"; then
  for image in hub agent; do
    args=(--pull --load -t "heimdall/$image:security-review")
    [[ "$image" == hub ]] && args+=(--build-context "agent=$root/apps/agent"
      --build-context "scripts=$root/scripts" --build-context "deploy=$root/deploy")
    if ! { docker buildx build "${args[@]}" "$root/apps/$image" &&
      docker save -o "$out/$image.tar" "heimdall/$image:security-review"; } >"$out/build-$image.log" 2>&1; then
      broken=1
      tail -n 40 "$out/build-$image.log" >"$out/build-$image.tail"
      section "Image CVE scan ($image)" "COULD NOT RUN (build failed)" "$out/build-$image.tail"
      continue
    fi
    docker run --rm -v "$out:/scan:ro" "$trivy_image" image --input "/scan/$image.tar" \
      --severity CRITICAL,HIGH --ignore-unfixed --exit-code 10 --format table --quiet \
      >"$out/trivy-$image.log" 2>&1
    case $? in
      0) section "Image CVE scan ($image)" "clean" /dev/null ;;
      10) actions=1; section "Image CVE scan ($image)" "ACTION" "$out/trivy-$image.log" ;;
      *) broken=1; section "Image CVE scan ($image)" "COULD NOT RUN" "$out/trivy-$image.log" ;;
    esac
    rm -f "$out/$image.tar"
  done
fi

echo "report: $report"
[[ "$broken" -eq 0 ]] || exit 2
exit "$actions"
