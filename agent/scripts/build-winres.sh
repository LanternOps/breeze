#!/usr/bin/env bash
#
# build-winres.sh — embed VERSIONINFO, the icon and the application manifest
# into every Windows binary we ship, as cmd/<component>/rsrc_windows_amd64.syso
# (the Go linker picks the .syso up on the next `go build`).
#
# This is the ONE home for the go-winres flags. `make build-winres`, the public
# release workflow, the PR manifest guard and the hosted release workflow all
# call it. Do not copy the invocations into a workflow: the hosted workflow
# kept its own copy, missed `--manifest gui`, and shipped system-DPI agents
# whose remote-desktop clicks landed in the wrong place.
#
# Why each piece is here:
#   VERSIONINFO   Without a FileVersion, MSI's default rule ("preserve
#                 user-modified unversioned files") leaves the old exe in place
#                 on upgrade whenever its hash differs (#944).
#   --manifest gui  per-monitor-v2 DPI awareness. A manifest fixes the process
#                 DPI mode before any code runs; go-winres' default manifest is
#                 system-aware, which overrides
#                 internal/remote/desktop/dpi_windows.go and misplaces
#                 remote-desktop input on mixed-scale monitors (#7391). Also
#                 selects comctl32 v6 for themed dialogs.
#   --admin       requireAdministrator. Only breeze-agent: breeze-user-helper
#                 is spawned with the user's filtered token, so an admin
#                 manifest makes CreateProcessAsUser fail with
#                 ERROR_ELEVATION_REQUIRED (#949).
#
# `go-winres simply` (CLI args) rather than `make` + JSON: .ico files work via
# --icon in simply mode but JSON-mode RT_GROUP_ICON entries are rejected by
# go-winres v0.3.x with "image: unknown format".
#
# Usage:
#   agent/scripts/build-winres.sh --version <x.y.z> [--out-root <dir>]
#
#   --version   Version stamped into FileVersion/ProductVersion. Required.
#   --out-root  Directory the cmd/<component>/ tree is written under.
#               Default: the agent directory (where `go build` reads it).
#
# Needs go-winres on PATH or in $(go env GOPATH)/bin:
#   go install github.com/tc-hib/go-winres@v0.3.3

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

VERSION=""
OUT_ROOT="${AGENT_DIR}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:-}"; shift 2 ;;
    --out-root) OUT_ROOT="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,42p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "build-winres.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "${VERSION}" ]; then
  echo "build-winres.sh: --version is required" >&2
  exit 2
fi
if [ -z "${OUT_ROOT}" ]; then
  echo "build-winres.sh: --out-root needs a directory" >&2
  exit 2
fi

WINRES="$(command -v go-winres || true)"
if [ -z "${WINRES}" ]; then
  gobin="$(go env GOPATH)/bin"
  # git-bash on Windows runners: GOPATH is C:\..., which bash cannot execute
  # from or put on PATH as-is.
  if command -v cygpath >/dev/null 2>&1; then
    gobin="$(cygpath -u "${gobin}")"
  fi
  for candidate in "${gobin}/go-winres" "${gobin}/go-winres.exe"; do
    if [ -x "${candidate}" ]; then
      WINRES="${candidate}"
      break
    fi
  done
fi
if [ -z "${WINRES}" ]; then
  echo "build-winres.sh: go-winres not found. Install with: go install github.com/tc-hib/go-winres@v0.3.3" >&2
  exit 1
fi

mkdir -p "${OUT_ROOT}"
OUT_ROOT="$(cd "${OUT_ROOT}" && pwd)"

# winres COMPONENT PRODUCT_NAME [extra go-winres flags...]
winres() {
  local component="$1" product="$2"
  shift 2
  local out="${OUT_ROOT}/cmd/${component}/rsrc_windows_amd64.syso"
  mkdir -p "$(dirname "${out}")"
  # A stale .syso from an earlier run must never survive a failed one.
  rm -f "${out}"
  (
    cd "${AGENT_DIR}/resources"
    "${WINRES}" simply --arch amd64 --no-suffix "$@" \
      --icon icon.ico \
      --file-version "${VERSION}" --product-version "${VERSION}" \
      --product-name "${product}" --file-description "${product}" \
      --copyright "Copyright (c) Breeze RMM" \
      --original-filename "${component}.exe" \
      --out "${out}"
  )
  if [ ! -s "${out}" ]; then
    echo "build-winres.sh: go-winres produced no resource file for ${component}" >&2
    exit 1
  fi
  echo "resources: ${component} -> ${out}"
}

# breeze-agent          service + fallback remote-desktop host; admin
# breeze-user-helper    per-user session, remote-desktop host; asInvoker
# breeze-desktop-helper per-user session; asInvoker
# breeze-watchdog       service; asInvoker, no UI
# breeze-backup         launched by the agent; asInvoker, no UI
winres breeze-agent          "Breeze RMM Agent"          --manifest gui --admin
winres breeze-user-helper    "Breeze RMM User Helper"    --manifest gui
winres breeze-desktop-helper "Breeze RMM Desktop Helper" --manifest gui
winres breeze-watchdog       "Breeze RMM Watchdog"
winres breeze-backup         "Breeze RMM Backup Helper"
