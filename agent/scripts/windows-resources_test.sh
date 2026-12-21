#!/usr/bin/env bash
#
# windows-resources_test.sh — exercises build-winres.sh and
# check-windows-manifests.sh, and asserts no build file carries its own copy
# of the go-winres invocations.
#
# The two scripts exist so the Windows resource flags and the manifest guard
# have ONE home. They used to be written inline in release.yml, ci.yml, the
# Makefile and the separately-maintained hosted release workflow; the hosted
# copy missed `--manifest gui` and shipped system-DPI agents for three months.
#
# Needs go-winres on PATH or in $(go env GOPATH)/bin
# (go install github.com/tc-hib/go-winres@v0.3.3).
#
# Usage: agent/scripts/windows-resources_test.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_DIR="$(cd "${AGENT_DIR}/.." && pwd)"
BUILD_WINRES="${SCRIPT_DIR}/build-winres.sh"
CHECK="${SCRIPT_DIR}/check-windows-manifests.sh"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }
pass() { echo "PASS: $*"; }

# ── build-winres.sh: every shipped binary gets the right manifest ──────────

OUT="${TMP_DIR}/syso"
if ! "${BUILD_WINRES}" --version 1.2.3 --out-root "${OUT}" >"${TMP_DIR}/build.log" 2>&1; then
  fail "build-winres.sh exited non-zero: $(cat "${TMP_DIR}/build.log")"
fi

manifest_field() { # FILE REGEX -> first match, or empty
  grep -a -o -E "$2" "$1" 2>/dev/null | head -1 || true
}

# component | execution level | dpiAwareness must contain
expectations='
breeze-agent|requireAdministrator|permonitorv2
breeze-user-helper|asInvoker|permonitorv2
breeze-desktop-helper|asInvoker|permonitorv2
breeze-watchdog|asInvoker|
breeze-backup|asInvoker|
'
while IFS='|' read -r component level dpi; do
  [ -n "$component" ] || continue
  syso="${OUT}/cmd/${component}/rsrc_windows_amd64.syso"
  if [ ! -s "$syso" ]; then
    fail "${component}: no resource file at ${syso}"
    continue
  fi
  got_level="$(manifest_field "$syso" '<requestedExecutionLevel[^/]*/>')"
  case "$got_level" in
    *"$level"*) pass "${component}: execution level ${level}" ;;
    *) fail "${component}: execution level want ${level}, got '${got_level}'" ;;
  esac
  if [ -n "$dpi" ]; then
    got_dpi="$(manifest_field "$syso" '<dpiAwareness[^<]*</dpiAwareness>')"
    case "$got_dpi" in
      *"$dpi"*) pass "${component}: dpiAwareness ${dpi}" ;;
      *) fail "${component}: dpiAwareness want ${dpi}, got '${got_dpi}'" ;;
    esac
  fi
  # VERSIONINFO strings are UTF-16LE in the resource (#944: an exe without
  # a FileVersion is never overwritten by the MSI on upgrade).
  # grep -c, not -q: -q exits at the first match and SIGPIPEs tr, which
  # pipefail then reports as a failure.
  if ! LC_ALL=C tr -d '\000' <"$syso" | LC_ALL=C grep -a -c 'FileVersion1\.2\.3' >/dev/null; then
    fail "${component}: version 1.2.3 not embedded"
  fi
done <<<"$expectations"

if "${BUILD_WINRES}" --out-root "${TMP_DIR}/noversion" >/dev/null 2>&1; then
  fail "build-winres.sh without --version: expected non-zero exit"
else
  pass "build-winres.sh refuses to run without --version"
fi

# ── check-windows-manifests.sh: passes the real thing, fails each regression ─
#
# The guard scans an exe's bytes for the embedded manifest, so the .syso that
# the linker copies in verbatim is a faithful stand-in for the exe.

AGENT_OK="${OUT}/cmd/breeze-agent/rsrc_windows_amd64.syso"
HELPER_OK="${OUT}/cmd/breeze-user-helper/rsrc_windows_amd64.syso"
SYSTEM_DPI="${OUT}/cmd/breeze-watchdog/rsrc_windows_amd64.syso" # asInvoker, system DPI

assert_check() { # NAME WANT(pass|fail) USER_HELPER AGENT
  local name="$1" want="$2" out status=0
  out="$("${CHECK}" --user-helper "$3" --agent "$4" 2>&1)" || status=$?
  if [ "$want" = pass ] && [ "$status" -ne 0 ]; then
    fail "${name}: expected pass, exit ${status}: ${out}"
  elif [ "$want" = fail ] && [ "$status" -eq 0 ]; then
    fail "${name}: expected refusal, got exit 0: ${out}"
  elif [ "$want" = fail ] && [ -z "$out" ]; then
    fail "${name}: refused with no diagnostic"
  else
    pass "${name}"
  fi
}

# An agent-shaped file (requireAdministrator) with a system-DPI manifest: the
# exact regression the hosted lane shipped.
LC_ALL=C sed 's/permonitorv2,system/system/' "$AGENT_OK" >"${TMP_DIR}/agent-system-dpi.syso"
if grep -a -q 'permonitorv2' "${TMP_DIR}/agent-system-dpi.syso"; then
  fail "fixture: agent-system-dpi still contains permonitorv2 (mutation did not land)"
fi

assert_check "check: correct manifests pass" pass "$HELPER_OK" "$AGENT_OK"
assert_check "check: user-helper with system DPI is refused" fail "$SYSTEM_DPI" "$AGENT_OK"
assert_check "check: agent with system DPI is refused" fail "$HELPER_OK" "${TMP_DIR}/agent-system-dpi.syso"
assert_check "check: user-helper requireAdministrator is refused (#949)" fail "$AGENT_OK" "$AGENT_OK"
assert_check "check: agent asInvoker is refused (#949)" fail "$HELPER_OK" "$HELPER_OK"
assert_check "check: missing file is refused" fail "${TMP_DIR}/nope.exe" "$AGENT_OK"

# ── one home: no build file may spell out its own go-winres flags ──────────

for f in .github/workflows/release.yml .github/workflows/ci.yml agent/Makefile; do
  if grep -n -E 'go-winres(\.exe)?"? +simply|\$winres +simply' "${REPO_DIR}/${f}" >"${TMP_DIR}/inline" 2>/dev/null; then
    fail "${f} runs go-winres directly — call agent/scripts/build-winres.sh instead: $(head -3 "${TMP_DIR}/inline")"
  else
    pass "${f} has no inline go-winres invocation"
  fi
  if grep -n -E 'requestedExecutionLevel|dpiAwareness' "${REPO_DIR}/${f}" >"${TMP_DIR}/inline" 2>/dev/null; then
    fail "${f} asserts manifests inline — call agent/scripts/check-windows-manifests.sh instead: $(head -3 "${TMP_DIR}/inline")"
  else
    pass "${f} has no inline manifest assertion"
  fi
done

if [ "$failures" -gt 0 ]; then
  echo "${failures} failure(s)" >&2
  exit 1
fi
echo "All Windows resource checks passed"
