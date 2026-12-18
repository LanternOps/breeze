#!/usr/bin/env bash
#
# build-edition.sh — edition-aware `go build` driver for the Breeze agent
# binary family (agent, backup, watchdog, user-helper, desktop-helper,
# quick-support).
#
# Every release/CI go-build call site should route through this script
# instead of invoking `go build` directly, so the fail-closed edition rules
# below are enforced in exactly one place rather than duplicated (and
# potentially drifted) across release.yml, ci.yml, and dev-build-agent.yml.
#
# Editions:
#   self-host     — repo default. BREEZE_ALLOWED_HOSTS must be EMPTY/unset.
#                    No hostpolicy -X flags are emitted; the build is
#                    unrestricted (agent/internal/hostpolicy is inert).
#   hosted-gap    — BREEZE_ALLOWED_HOSTS must be set (non-empty). Emits
#                    -X .../hostpolicy.allowedHosts=<value>. Existing-fleet
#                    violations are reported but not hard-enforced.
#   hosted-strict — same as hosted-gap, plus -X .../hostpolicy.strictMode=1.
#
# The self-host / hosted-* checks are deliberately fail-closed in BOTH
# directions: a self-host build refuses to run if BREEZE_ALLOWED_HOSTS is
# set (a hosted allowlist must never leak into a public, unsigned artifact),
# and a hosted-* build refuses to run if it is NOT set (an accidentally-empty
# allowlist would silently ship an "unrestricted" build under a hosted label).
#
# This script never echoes the CONTENTS of BREEZE_ALLOWED_HOSTS. Use
# --print-ldflags for a dry run that prints the assembled -ldflags string
# with the host list redacted.
#
# Usage:
#   build-edition.sh --edition self-host|hosted-gap|hosted-strict \
#     --component agent|backup|watchdog|user-helper|desktop-helper|quick-support \
#     --goos GOOS --goarch GOARCH --version VERSION --out PATH \
#     [--windowsgui] [--print-ldflags]
#
# Runs on ubuntu/macos/windows GitHub runners via `shell: bash`.

set -euo pipefail

HOSTPOLICY_PKG="github.com/breeze-rmm/agent/internal/hostpolicy"
BRANDING_PKG="github.com/breeze-rmm/agent/internal/branding"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

usage() {
  cat <<'EOF'
Usage: build-edition.sh --edition <self-host|hosted-gap|hosted-strict> \
         --component <agent|backup|watchdog|user-helper|desktop-helper|quick-support> \
         --goos <GOOS> --goarch <GOARCH> --version <VERSION> --out <PATH> \
         [--windowsgui] [--print-ldflags]

  --edition        Build edition. Controls hostpolicy ldflag injection.
  --component      Which agent-family binary to build. quick-support is
                     cmd/breeze-agent built with the `quicksupport` tag: a
                     Windows Quick Support client that runs only `support`
                     and leaves out network isolation and management
                     posture detection (#14466).
  --goos            GOOS to cross-compile for (exported to the build).
  --goarch          GOARCH to cross-compile for (exported to the build).
  --version         Value baked into -X main.version=.
  --out             Output path for the built binary. Resolved the same way
                     `go build -C agent -o <PATH>` resolves it: relative to
                     the agent/ module directory, not the caller's cwd.
                     Required unless --print-ldflags is given.
  --windowsgui       Add -H windowsgui to -ldflags (GUI-subsystem builds).
  --print-ldflags     Dry run: print the assembled -ldflags string, with any
                     BREEZE_ALLOWED_HOSTS value redacted, and exit without
                     invoking `go build`. Still enforces the fail-closed
                     edition rules below.

Environment:
  BREEZE_ALLOWED_HOSTS   Comma-separated hosted control-plane allowlist.
                         Required (non-empty) for hosted-gap/hosted-strict;
                         forbidden (must be empty/unset) for self-host.
  CGO_ENABLED             Passed through if already set by the caller;
                         defaults to 0 otherwise.
  BREEZE_BRAND_*          Optional display strings baked into the binary (see
                         agent/internal/branding). Set any of BREEZE_BRAND_ plus
                         AGENT_DISPLAY_NAME, AGENT_DESCRIPTION,
                         WATCHDOG_DISPLAY_NAME, WATCHDOG_DESCRIPTION,
                         AGENT_CLI_SHORT or WATCHDOG_CLI_SHORT. Unset or blank
                         adds no flag. A value over 256 bytes, or holding a
                         control character, single quote, double quote, backslash or
                         percent sign, is refused.
EOF
}

edition=""
component=""
goos=""
goarch=""
version=""
out=""
windowsgui=0
print_ldflags=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --edition)
      edition="${2:-}"
      shift 2
      ;;
    --component)
      component="${2:-}"
      shift 2
      ;;
    --goos)
      goos="${2:-}"
      shift 2
      ;;
    --goarch)
      goarch="${2:-}"
      shift 2
      ;;
    --version)
      version="${2:-}"
      shift 2
      ;;
    --out)
      out="${2:-}"
      shift 2
      ;;
    --windowsgui)
      windowsgui=1
      shift
      ;;
    --print-ldflags)
      print_ldflags=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "build-edition.sh: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$edition" in
  self-host|hosted-gap|hosted-strict) ;;
  "")
    echo "build-edition.sh: --edition is required" >&2
    exit 2
    ;;
  *)
    echo "build-edition.sh: unknown --edition '${edition}' (want self-host, hosted-gap, or hosted-strict)" >&2
    exit 2
    ;;
esac

# Component -> package path map. A function (not an associative array) so
# this stays portable to bash 3.2, which is still what `shell: bash` can
# resolve to on some macOS runner images.
component_package() {
  case "$1" in
    agent) echo "./cmd/breeze-agent" ;;
    backup) echo "./cmd/breeze-backup" ;;
    watchdog) echo "./cmd/breeze-watchdog" ;;
    user-helper) echo "./cmd/breeze-user-helper" ;;
    desktop-helper) echo "./cmd/breeze-desktop-helper" ;;
    quick-support) echo "./cmd/breeze-agent" ;;
    *) return 1 ;;
  esac
}

# Component -> Go build tags. Empty for every component except quick-support.
component_tags() {
  case "$1" in
    quick-support) echo "quicksupport" ;;
    *) echo "" ;;
  esac
}

if [ -z "$component" ]; then
  echo "build-edition.sh: --component is required" >&2
  exit 2
fi

pkg_path="$(component_package "$component")" || {
  echo "build-edition.sh: unknown --component '${component}' (want agent, backup, watchdog, user-helper, desktop-helper, or quick-support)" >&2
  exit 2
}

build_tags="$(component_tags "$component")"

pkg_dir="${AGENT_DIR}/${pkg_path#./}"
if [ ! -d "$pkg_dir" ]; then
  echo "build-edition.sh: package directory for component '${component}' not found: ${pkg_dir}" >&2
  exit 2
fi

if [ -z "$goos" ]; then
  echo "build-edition.sh: --goos is required" >&2
  exit 2
fi
# The quicksupport tag only removes the Windows isolation backend; the Linux
# and macOS ones are untouched, so a non-Windows quick-support build would not
# be what its name says.
if [ "$component" = "quick-support" ] && [ "$goos" != "windows" ]; then
  echo "build-edition.sh: --component quick-support is Windows-only (got --goos '${goos}')" >&2
  exit 2
fi
if [ -z "$goarch" ]; then
  echo "build-edition.sh: --goarch is required" >&2
  exit 2
fi
if [ -z "$version" ]; then
  echo "build-edition.sh: --version is required" >&2
  exit 2
fi
if [ -z "$out" ] && [ "$print_ldflags" -ne 1 ]; then
  echo "build-edition.sh: --out is required (unless --print-ldflags is given)" >&2
  exit 2
fi

host_var="${BREEZE_ALLOWED_HOSTS:-}"

ldflags="-s -w -X main.version=${version}"
display_ldflags="-s -w -X main.version=${version}"

case "$edition" in
  self-host)
    if [ -n "$host_var" ]; then
      echo "build-edition.sh: BREEZE_ALLOWED_HOSTS is set but --edition is self-host — refusing to build a public self-host artifact with a hosted allowlist embedded. Unset BREEZE_ALLOWED_HOSTS, or pass --edition hosted-gap/hosted-strict." >&2
      exit 1
    fi
    ;;
  hosted-gap|hosted-strict)
    if [ -z "$host_var" ]; then
      echo "build-edition.sh: --edition ${edition} requires BREEZE_ALLOWED_HOSTS to be set (non-empty) — refusing to build a hosted artifact with no allowlist (would silently ship unrestricted)." >&2
      exit 1
    fi
    ldflags="${ldflags} -X ${HOSTPOLICY_PKG}.allowedHosts=${host_var}"
    display_ldflags="${display_ldflags} -X ${HOSTPOLICY_PKG}.allowedHosts=<redacted>"
    if [ "$edition" = "hosted-strict" ]; then
      ldflags="${ldflags} -X ${HOSTPOLICY_PKG}.strictMode=1"
      display_ldflags="${display_ldflags} -X ${HOSTPOLICY_PKG}.strictMode=1"
    fi
    ;;
esac

# Optional operator display strings (see agent/internal/branding). Each
# BREEZE_BRAND_* variable set to a non-blank value becomes one quoted -X flag;
# unset or blank adds nothing, so a build with no brand is exactly what it was
# before. The value is validated here because it travels through -ldflags and
# ends up in files the service manager reads: it is refused if it holds a
# control character (a newline would inject directives into a systemd unit),
# a single quote or backslash (they break the -ldflags quoting), a double
# quote (PowerShell drops it on the way to wix, so the MSI would carry
# altered text), a percent sign (systemd expands it as a specifier) or is
# longer than 256 bytes (Windows caps service display names at 256 characters;
# bytes are counted so the rule does not depend on the shell's locale). The
# value is never echoed in an error message (--print-ldflags does show it: a
# brand is not a secret).
# eval, not ${!name}: indirect expansion with a default is not reliable on
# bash 3.2; env_name always comes from the fixed calls below.
add_brand_flag() {
  local env_name="$1" go_var="$2" value bytes
  eval "value=\"\${${env_name}:-}\""
  case "$value" in
    *[![:space:]]*) ;;
    *) return 0 ;;
  esac
  bytes=$(( $(printf '%s' "$value" | LC_ALL=C wc -c) ))
  if [ "$bytes" -gt 256 ]; then
    echo "build-edition.sh: ${env_name} is longer than 256 bytes — refusing to build" >&2
    exit 1
  fi
  case "$value" in
    *[[:cntrl:]]*|*"'"*|*'\'*|*'%'*|*'"'*)
      echo "build-edition.sh: ${env_name} contains a control character, single quote, double quote, backslash or percent sign — refusing to build" >&2
      exit 1
      ;;
  esac
  ldflags="${ldflags} -X '${BRANDING_PKG}.${go_var}=${value}'"
  display_ldflags="${display_ldflags} -X '${BRANDING_PKG}.${go_var}=${value}'"
}

add_brand_flag BREEZE_BRAND_AGENT_DISPLAY_NAME AgentServiceDisplayName
add_brand_flag BREEZE_BRAND_AGENT_DESCRIPTION AgentServiceDescription
add_brand_flag BREEZE_BRAND_WATCHDOG_DISPLAY_NAME WatchdogServiceDisplayName
add_brand_flag BREEZE_BRAND_WATCHDOG_DESCRIPTION WatchdogServiceDescription
add_brand_flag BREEZE_BRAND_AGENT_CLI_SHORT AgentCLIShort
add_brand_flag BREEZE_BRAND_WATCHDOG_CLI_SHORT WatchdogCLIShort

if [ "$windowsgui" -eq 1 ]; then
  ldflags="${ldflags} -H windowsgui"
  display_ldflags="${display_ldflags} -H windowsgui"
fi

if [ "$print_ldflags" -eq 1 ]; then
  echo "$display_ldflags"
  exit 0
fi

: "${CGO_ENABLED:=0}"
export CGO_ENABLED
export GOOS="$goos"
export GOARCH="$goarch"

echo "build-edition.sh: component=${component} edition=${edition} goos=${goos} goarch=${goarch} cgo_enabled=${CGO_ENABLED} tags=${build_tags:-none} out=${out}" >&2

exec go build -C "$AGENT_DIR" -trimpath -tags="$build_tags" -ldflags="$ldflags" -o "$out" "$pkg_path"
