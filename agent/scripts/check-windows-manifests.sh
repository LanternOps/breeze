#!/usr/bin/env bash
#
# check-windows-manifests.sh — assert the manifests embedded in the BUILT
# breeze-user-helper.exe and breeze-agent.exe. The one home for this guard:
# the PR manifest guard, the public release workflow and the hosted release
# workflow all call it (see build-winres.sh for why there is only one copy).
#
# Asserted, in both directions:
#   breeze-user-helper.exe  asInvoker, never requireAdministrator. It is
#                           spawned with the user's filtered token; an admin
#                           manifest fails with ERROR_ELEVATION_REQUIRED (#949).
#   breeze-agent.exe        requireAdministrator, never asInvoker (#949).
#   both                    per-monitor-v2 DPI aware. Both host remote-desktop
#                           capture and input (the agent is the fallback when
#                           the user helper is missing); a weaker mode misplaces
#                           clicks on mixed-scale monitors (#7391).
#
# The manifest is plain XML inside the exe, so this scans the file's bytes;
# it runs the same on Linux, macOS and git-bash on Windows.
#
# Usage:
#   agent/scripts/check-windows-manifests.sh --user-helper <exe> --agent <exe>

set -euo pipefail

USER_HELPER=""
AGENT=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --user-helper) USER_HELPER="${2:-}"; shift 2 ;;
    --agent) AGENT="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "check-windows-manifests.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "${USER_HELPER}" ] || [ -z "${AGENT}" ]; then
  echo "check-windows-manifests.sh: --user-helper and --agent are both required" >&2
  exit 2
fi

failures=0
err() {
  # ::error:: renders as an annotation in GitHub Actions and is plain text elsewhere.
  echo "::error::$*" >&2
  failures=$((failures + 1))
}

for f in "${USER_HELPER}" "${AGENT}"; do
  if [ ! -s "$f" ]; then
    err "$f is missing or empty — nothing to check"
  fi
done
[ "$failures" -eq 0 ] || exit 1

# All matches, not the first: a second manifest block must not hide behind a
# correct one.
levels() { LC_ALL=C grep -a -o -E '<requestedExecutionLevel[^>]*>' "$1" || true; }
dpi() { LC_ALL=C grep -a -o -E '<dpiAwareness[^<]*</dpiAwareness>' "$1" || true; }

uh_levels="$(levels "${USER_HELPER}")"
ag_levels="$(levels "${AGENT}")"
uh_dpi="$(dpi "${USER_HELPER}")"
ag_dpi="$(dpi "${AGENT}")"

echo "user-helper execution level: ${uh_levels:-<none>}"
echo "agent execution level:       ${ag_levels:-<none>}"
echo "user-helper dpiAwareness:    ${uh_dpi:-<none>}"
echo "agent dpiAwareness:          ${ag_dpi:-<none>}"

has() { LC_ALL=C grep -q -E "$2" <<<"$1"; }
level_is() { has "$1" "level[[:space:]]*=[[:space:]]*[\"']$2"; }

level_is "$uh_levels" asInvoker \
  || err "breeze-user-helper.exe is not asInvoker — would reintroduce #949 (ERROR_ELEVATION_REQUIRED on filtered-token sessions)"
if level_is "$uh_levels" requireAdministrator; then
  err "breeze-user-helper.exe is requireAdministrator — wrong manifest (#949)"
fi
level_is "$ag_levels" requireAdministrator \
  || err "breeze-agent.exe lost its requireAdministrator manifest"
if level_is "$ag_levels" asInvoker; then
  err "breeze-agent.exe is asInvoker — lost its requireAdministrator manifest (#949)"
fi
has "$uh_dpi" '[Pp]er[Mm]onitor[Vv]2' \
  || err "breeze-user-helper.exe manifest is not per-monitor-v2 DPI aware — remote-desktop clicks misalign on mixed-scale monitors (#7391)"
has "$ag_dpi" '[Pp]er[Mm]onitor[Vv]2' \
  || err "breeze-agent.exe manifest is not per-monitor-v2 DPI aware — remote-desktop clicks misalign on mixed-scale monitors (#7391)"

if [ "$failures" -gt 0 ]; then
  exit 1
fi
echo "Manifest guard OK: user-helper=asInvoker, agent=requireAdministrator, both per-monitor-v2"
