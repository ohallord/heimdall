#!/usr/bin/env bash
# install-agent.sh SMART disk health is opt-in: unprivileged unit, drop-in only on request or upgrade.
# No root or network: host commands are stubbed, everything goes under DESTDIR.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/heimdall-smart.XXXXXX")"
trap 'rm -rf "$T"' EXIT

failed=0
bad() { echo "FAIL: $*" >&2; failed=$((failed + 1)); }

mkdir -p "$T/bin"
printf '#!/bin/sh\nexit 0\n' >"$T/agent"
for c in systemctl useradd groupadd usermod; do printf '#!/bin/sh\nexit 0\n' >"$T/bin/$c"; done
printf '#!/bin/sh\nexit 2\n' >"$T/bin/getent"
chmod +x "$T/agent" "$T/bin/"*

UNIT=etc/systemd/system/heimdall-agent.service
DROPIN="$UNIT.d/smart.conf"
SRC="$ROOT/deploy/systemd/heimdall-agent.service"

# install NAME [ENV=…] [-- args]: sets rc, R, out.
install_into() {
  R="$T/$1"; out="$T/$1.out"; shift
  local envs=() args=()
  while [[ $# -gt 0 && "$1" != -- ]]; do envs+=("$1"); shift; done
  [[ $# -gt 0 ]] && { shift; args=("$@"); }
  rc=0
  env -u WITH_SMART -u WITH_TRIVY PATH="$T/bin:$PATH" DESTDIR="$R" BINARY="$T/agent" DOCKER=0 \
    HUB_URL=https://hub.example.com TOKEN=hdt_test ${envs[@]+"${envs[@]}"} \
    bash "$ROOT/scripts/install-agent.sh" ${args[@]+"${args[@]}"} >"$out" 2>&1 || rc=$?
  return 0
}

assert_dropin() {
  local f="$R/$DROPIN"
  [[ -f "$f" ]] || { bad "$1: no SMART drop-in"; return; }
  [[ "$(grep -v '^#' "$f")" == "$(printf '[Service]\nSupplementaryGroups=disk\nAmbientCapabilities=CAP_SYS_ADMIN CAP_SYS_RAWIO\nCapabilityBoundingSet=CAP_SYS_ADMIN CAP_SYS_RAWIO')" ]] \
    || bad "$1: drop-in grants differ: $(cat "$f")"
}

# shipped unit: no extra group, no capabilities
grep -Eq '^SupplementaryGroups=' "$SRC" && bad "shipped unit adds a group"
grep -Eq '^AmbientCapabilities=.*CAP_' "$SRC" && bad "shipped unit grants capabilities"
grep -qx 'CapabilityBoundingSet=' "$SRC" || bad "shipped unit lacks an empty CapabilityBoundingSet"
grep -qx 'NoNewPrivileges=true' "$SRC" || bad "shipped unit lacks NoNewPrivileges"

install_into fresh
[[ $rc -eq 0 ]] || bad "fresh: exit $rc: $(tail -3 "$out")"
[[ ! -e "$R/$DROPIN" ]] || bad "fresh install enabled SMART"

install_into envon WITH_SMART=1
[[ $rc -eq 0 ]] || bad "WITH_SMART=1: exit $rc"
assert_dropin WITH_SMART=1

install_into flag -- --with-smart
assert_dropin --with-smart

# re-run without the option keeps the drop-in
install_into envon
assert_dropin reinstall
grep -qi 'keeping SMART' "$out" || bad "reinstall: did not say SMART was kept"

# upgrade from the old unit that granted disk itself: off unless asked for
mkdir -p "$T/legacy/etc/systemd/system"
printf '[Service]\nSupplementaryGroups=disk\nAmbientCapabilities=CAP_SYS_ADMIN CAP_SYS_RAWIO\n' >"$T/legacy/$UNIT"
install_into legacy
[[ $rc -eq 0 ]] || bad "legacy upgrade: exit $rc"
[[ ! -e "$R/$DROPIN" ]] || bad "legacy upgrade kept SMART access"
grep -qi 'now off' "$out" || bad "legacy upgrade: did not say SMART was turned off"

# upgrade where the operator's own drop-in grants disk
mkdir -p "$T/own/$UNIT.d"
printf '[Service]\nSupplementaryGroups=docker disk\n' >"$T/own/$UNIT.d/override.conf"
install_into own
[[ ! -e "$R/$DROPIN" ]] || bad "own override: installer added its own grant"
[[ -f "$R/$UNIT.d/override.conf" ]] || bad "operator override removed"

# WITH_SMART=0 turns it off, including from the old unit
install_into envon WITH_SMART=0
[[ ! -e "$R/$DROPIN" ]] || bad "WITH_SMART=0 kept the drop-in"
install_into envon
[[ ! -e "$R/$DROPIN" ]] || bad "SMART came back after WITH_SMART=0"
mkdir -p "$T/off/etc/systemd/system"
printf '[Service]\nSupplementaryGroups=disk\n' >"$T/off/$UNIT"
install_into off WITH_SMART=0
[[ ! -e "$R/$DROPIN" ]] || bad "legacy + WITH_SMART=0 wrote a drop-in"

install_into dry DRY_RUN=1 WITH_SMART=1
[[ ! -e "$R/$DROPIN" ]] || bad "DRY_RUN wrote the drop-in"
grep -q 'smart.conf' "$out" || bad "DRY_RUN does not mention the drop-in"

install_into junk WITH_SMART=maybe
[[ $rc -ne 0 ]] || bad "WITH_SMART=maybe accepted"

install_into flag -- --uninstall
[[ $rc -eq 0 ]] || bad "uninstall exit $rc"
[[ ! -e "$R/$DROPIN" ]] || bad "uninstall left the drop-in"
[[ ! -e "$R/$UNIT.d" ]] || bad "uninstall left the empty drop-in dir"

# --- wrappers pass the option through ---
mkdir -p "$T/hub"
FAKE_AGENT=1 AGENT_VERSION=1.0.0-test "$ROOT/scripts/build-dist.sh" "$T/hub/downloads" >"$T/dist.out" 2>&1 \
  || bad "build-dist failed"
for how in env flag; do
  R="$T/host-$how"
  envs=(); args=()
  if [[ $how == env ]]; then envs=(WITH_SMART=1); else args=(--with-smart); fi
  env -u WITH_SMART PATH="$T/bin:$PATH" DESTDIR="$R" DOCKER=0 HUB_URL="file://$T/hub" \
    HEIMDALL_ALLOW_INSECURE=1 HEIMDALL_TTY=/nonexistent TOKEN=hdt_test ${envs[@]+"${envs[@]}"} \
    bash "$ROOT/scripts/install-host.sh" ${args[@]+"${args[@]}"} >"$T/host.out" 2>&1 \
    || bad "install-host $how: $(tail -3 "$T/host.out")"
  assert_dropin "install-host $how"
done

printf 'fake' >"$T/otelcol"; chmod +x "$T/otelcol"
env -u WITH_SMART PATH="$T/bin:$PATH" DRY_RUN=1 HUB_URL=https://hub.example.com TOKEN=hdt_test \
  OTEL_TOKEN=hdo_test OTELCOL_BIN="$T/otelcol" DESTDIR="$T/bare" BINARY="$T/agent" DOCKER=0 \
  bash "$ROOT/scripts/install-baremetal.sh" --with-smart >"$T/bare.out" 2>&1 \
  || bad "install-baremetal --with-smart: $(tail -3 "$T/bare.out")"
grep -q 'smart.conf' "$T/bare.out" || bad "install-baremetal did not forward --with-smart"

[[ $failed -eq 0 ]] || { echo "test-install-agent-smart: $failed failure(s)" >&2; exit 1; }
echo "test-install-agent-smart: ok"
