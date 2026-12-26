#!/usr/bin/env bash
#
# quick-support-build_test.sh — proves the Quick Support build of the Windows
# agent leaves out the network-isolation (Windows Filtering Platform) code and
# the management/security product signature list, and that the normal agent
# build still carries both (#14466).
#
# Builds both binaries through build-edition.sh, exactly as the release does,
# then searches the raw bytes. A byte search rather than `go tool nm`: release
# builds are stripped (-s -w), so there is no symbol table to read, but the
# Win32 procedure names and the signature strings are data and survive.
#
# The markers:
#   FwpmFilterAdd0, FwpmGetAppIdFromFileName0 — procedure names resolved by
#     agent/internal/isolation/wfp/api_windows.go.
#   SentinelAgent — one entry of agent/internal/mgmtdetect/signatures.go.
#
# Usage: agent/scripts/quick-support-build_test.sh
# Run by build-edition_test.sh, which the CI test-agent job runs.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_EDITION="${SCRIPT_DIR}/build-edition.sh"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

MARKERS="FwpmFilterAdd0 FwpmGetAppIdFromFileName0 SentinelAgent"

failures=0

fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}

pass() {
  echo "PASS: $*"
}

# contains FILE MARKER — exit 0 when the bytes of FILE contain MARKER.
contains() {
  LC_ALL=C grep -a -q -F -- "$2" "$1"
}

build() {
  local component="$1" out="$2"
  if ! "${BUILD_EDITION}" --edition self-host --component "${component}" \
    --goos windows --goarch amd64 --version 0.0.0-test --out "${out}"; then
    fail "build-edition.sh --component ${component} failed"
    return 1
  fi
  if [ ! -s "${out}" ]; then
    fail "build-edition.sh --component ${component} produced no binary at ${out}"
    return 1
  fi
}

full="${TMP_DIR}/breeze-agent-windows-amd64.exe"
lean="${TMP_DIR}/breeze-quick-support-windows-amd64.exe"

# The control: the normal agent build must still contain every marker. If it
# does not, the search below proves nothing (a renamed marker would make the
# Quick Support assertions pass vacuously).
if build agent "${full}"; then
  for m in ${MARKERS}; do
    if contains "${full}" "${m}"; then
      pass "normal agent build contains ${m}"
    else
      fail "normal agent build does not contain ${m}: the marker no longer identifies the excluded code, update this script"
    fi
  done
fi

if build quick-support "${lean}"; then
  for m in ${MARKERS}; do
    if contains "${lean}" "${m}"; then
      fail "Quick Support build contains ${m}"
    else
      pass "Quick Support build does not contain ${m}"
    fi
  done
fi

if [ "${failures}" -ne 0 ]; then
  echo "quick-support-build_test.sh: ${failures} failure(s)" >&2
  exit 1
fi
echo "quick-support-build_test.sh: all checks passed"
