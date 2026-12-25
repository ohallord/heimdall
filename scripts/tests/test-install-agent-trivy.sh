#!/usr/bin/env bash
# install-agent.sh Trivy download: pinned checksums, arch selection, upgrade, env file.
# No root or network: curl/uname/sha256sum/systemctl/… are stubbed, everything goes under DESTDIR.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/heimdall-trivy.XXXXXX")"
trap 'rm -rf "$T"' EXIT

PIN_AMD64=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6
PIN_ARM64=fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595

failed=0
bad() { echo "FAIL: $*" >&2; failed=$((failed + 1)); }

mkdir -p "$T/bin" "$T/pkg"
# shellcheck disable=SC2016  # literal text on purpose
printf '#!/bin/sh\necho "Version: ${FAKE_VERSION:-new}"\n' >"$T/pkg/trivy"
chmod +x "$T/pkg/trivy"
tar -czf "$T/trivy.tar.gz" -C "$T/pkg" trivy
printf '#!/bin/sh\nexit 0\n' >"$T/agent"
chmod +x "$T/agent"
for c in systemctl useradd groupadd usermod; do printf '#!/bin/sh\nexit 0\n' >"$T/bin/$c"; done
printf '#!/bin/sh\nexit 2\n' >"$T/bin/getent"
cat >"$T/bin/curl" <<'EOS'
#!/usr/bin/env bash
out=""; url=""
while [[ $# -gt 0 ]]; do
  case "$1" in -o) out="$2"; shift ;; -*) ;; *) url="$1" ;; esac
  shift
done
echo "$url" >>"$STUB_DIR/curl.log"
if [[ -n "$out" ]]; then cp "$STUB_DIR/trivy.tar.gz" "$out"; else cat "$STUB_DIR/trivy.tar.gz"; fi
EOS
cat >"$T/bin/uname" <<'EOS'
#!/usr/bin/env bash
if [[ "${1:-}" == -m ]]; then echo "${STUB_ARCH:-x86_64}"; else exec /usr/bin/uname "$@"; fi
EOS
# STUB_SHA fakes the digest (the pinned release tarballs are not available offline).
cat >"$T/bin/sha256sum" <<'EOS'
#!/usr/bin/env bash
if [[ -n "${STUB_SHA:-}" ]]; then echo "$STUB_SHA  $1"; else shasum -a 256 "$1"; fi
EOS
chmod +x "$T/bin/"*
REAL_SHA="$(shasum -a 256 "$T/trivy.tar.gz" | awk '{print $1}')"

# install NAME [ENV=…]: run the installer into $T/NAME; sets rc, R, out.
install_into() {
  R="$T/$1"; out="$T/$1.out"; shift
  : >"$T/curl.log"
  rc=0
  env -u TRIVY_VERSION -u TRIVY_SHA256 -u TRIVY_BIN -u HEIMDALL_HOST_ROOT \
    PATH="$T/bin:$PATH" STUB_DIR="$T" DESTDIR="$R" BINARY="$T/agent" DOCKER=0 \
    HUB_URL=https://hub.example.com TOKEN=hdt_test WITH_TRIVY=1 "$@" \
    bash "$ROOT/scripts/install-agent.sh" >"$out" 2>&1 || rc=$?
}
installed_version() { "$R/usr/local/bin/trivy" --version 2>/dev/null || true; }

# default version, x86_64: pinned digest accepted, clean exit
install_into amd64 STUB_SHA="$PIN_AMD64"
[[ $rc -eq 0 ]] || bad "amd64 install exit $rc: $(tail -3 "$out")"
grep -q '/v0\.77\.0/trivy_0\.77\.0_Linux-64bit\.tar\.gz$' "$T/curl.log" || bad "amd64 URL: $(cat "$T/curl.log")"
[[ -x "$R/usr/local/bin/trivy" ]] || bad "amd64 trivy not installed"
grep -qx 'HEIMDALL_HOST_ROOT=/' "$R/etc/heimdall/agent.env" || bad "HEIMDALL_HOST_ROOT not expanded"

install_into arm64 STUB_ARCH=aarch64 STUB_SHA="$PIN_ARM64" HEIMDALL_HOST_ROOT=/host
[[ $rc -eq 0 ]] || bad "arm64 install exit $rc"
grep -q 'trivy_0\.77\.0_Linux-ARM64\.tar\.gz$' "$T/curl.log" || bad "arm64 URL: $(cat "$T/curl.log")"
grep -qx 'HEIMDALL_HOST_ROOT=/host' "$R/etc/heimdall/agent.env" || bad "HEIMDALL_HOST_ROOT override not written"

# tampered download: refused, nothing installed
install_into mismatch
[[ $rc -ne 0 ]] || bad "checksum mismatch accepted"
grep -qi 'checksum mismatch' "$out" || bad "mismatch not explained"
[[ ! -e "$R/usr/local/bin/trivy" ]] || bad "mismatched tarball installed"

install_into arch STUB_ARCH=riscv64
[[ $rc -ne 0 ]] || bad "riscv64 accepted"
grep -q 'unsupported architecture.*riscv64' "$out" || bad "arch error not explained"
[[ ! -s "$T/curl.log" ]] || bad "riscv64 downloaded anyway"

install_into nosha TRIVY_VERSION=9.9.9
[[ $rc -ne 0 ]] || bad "TRIVY_VERSION override without TRIVY_SHA256 accepted"
grep -q 'TRIVY_SHA256' "$out" || bad "missing TRIVY_SHA256 not explained"
[[ ! -s "$T/curl.log" ]] || bad "override without TRIVY_SHA256 downloaded anyway"

install_into override TRIVY_VERSION=9.9.9 TRIVY_SHA256="$REAL_SHA"
[[ $rc -eq 0 ]] || bad "override with TRIVY_SHA256 exit $rc"
[[ -x "$R/usr/local/bin/trivy" ]] || bad "override not installed"

# existing binary: replaced when its version differs, kept when it matches
for v in 0.70.0 0.77.0; do
  mkdir -p "$T/have-$v/usr/local/bin"
  printf '#!/bin/sh\necho "Version: %s"\n' "$v" >"$T/have-$v/usr/local/bin/trivy"
  chmod +x "$T/have-$v/usr/local/bin/trivy"
  install_into "have-$v" STUB_SHA="$PIN_AMD64" FAKE_VERSION=0.77.0
  [[ $rc -eq 0 ]] || bad "existing $v: exit $rc"
  [[ "$(FAKE_VERSION=0.77.0 installed_version)" == "Version: 0.77.0" ]] || bad "existing $v not at 0.77.0"
  if [[ "$v" == 0.77.0 ]]; then
    [[ ! -s "$T/curl.log" ]] || bad "current binary downloaded again"
  fi
done

# install-baremetal.sh forwards the digest with the version
grep -qE '^  for v in .* TRIVY_SHA256 ' "$ROOT/scripts/install-baremetal.sh" \
  || bad "install-baremetal.sh does not pass TRIVY_SHA256"

[[ $failed -eq 0 ]] || { echo "test-install-agent-trivy: $failed failure(s)" >&2; exit 1; }
echo "test-install-agent-trivy: ok"
