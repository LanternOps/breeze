#!/usr/bin/env bash
# scripts/check-api-slot-routing.sh
#
# Real-Caddy contract for the API slot routes (#13656 W3a2; the contract is in
# apps/api/src/services/apiSlots.ts). Renders docker/Caddyfile.prod for two
# slots with docker/render-caddy-api-slots.sh, runs it in real Caddy and sends
# forged slots, headers and hosts against stub upstreams that echo
# "<service>|<path>|<slot>|<cert-verified>|<cert-serial>|<raw cert header>|<tunnel-site>".
# A missing prerequisite is a hard failure under CI and a skip locally (same
# policy as check-tunnel-site-routing.sh).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
CADDY_IMAGE="${CADDY_IMAGE_REF:-caddy:2-alpine}"
CURL_IMAGE="${CURL_IMAGE_REF:-curlimages/curl:8.10.1}"
SUFFIX="us.breezetunnel.test"
TUNNEL_ID="eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
NET="breeze-slot-routing-$$"

skip_or_fail() {
  if [ -n "${CI:-}" ]; then echo "FAIL: $1" >&2; exit 1; fi
  echo "SKIP: $1"; exit 0
}
tmo() { # tmo <seconds> <command...>; macOS may lack `timeout`
  local secs="$1"; shift
  if command -v timeout >/dev/null 2>&1; then timeout "${secs}" "$@"; else "$@"; fi
}
command -v docker >/dev/null 2>&1 || skip_or_fail "docker CLI not found"
tmo 60 docker info >/dev/null 2>&1 || skip_or_fail "docker daemon unreachable"

WORK="$(mktemp -d)"
cleanup() {
  docker rm -f "${NET}-edge" "${NET}-edge-closed" "${NET}-api" "${NET}-api-1" "${NET}-api-2" >/dev/null 2>&1 || true
  docker network rm "${NET}" >/dev/null 2>&1 || true
  rm -rf "${WORK}"
}
trap cleanup EXIT

# A list the API refuses at boot (config/env.ts) is refused here too, with nothing printed.
fail=0
refuses() { # refuses <label> <BREEZE_API_SLOTS>
  local out; out="$(tmo 60 docker run --rm -e BREEZE_API_SLOTS="$2" -v "${REPO_ROOT}/docker:/d:ro" --entrypoint sh "${CADDY_IMAGE}" \
    /d/render-caddy-api-slots.sh /d/Caddyfile.prod 2>/dev/null)" && { echo "FAIL ${1}: accepted"; fail=1; return; }
  if [ -z "${out}" ]; then echo "ok   ${1}"; else echo "FAIL ${1}: printed a file"; fail=1; fi
}
refuses "refused list: a backslash escape is not a separator" 'a\nb'
refuses "refused list: an octal escape is not a character"    'api-\061'
refuses "refused list: a name with a capital"                 'Api-1'

tmo 120 docker network create "${NET}" >/dev/null
for service in api api-1 api-2; do
  printf '{\n\tadmin off\n\tauto_https off\n}\n:3001, :4321 {\n\trespond "%s|{path}|{header.X-Breeze-Api-Slot}|{header.X-Breeze-Client-Cert-Verified}|{header.X-Breeze-Client-Cert-Serial}|{header.Cf-Client-Cert-Verified}|{header.X-Breeze-Tunnel-Site}"\n}\n' \
    "${service}" > "${WORK}/${service}.Caddyfile"
  # `web` answers the catch-all; it is not an API process.
  extra=(); [ "${service}" = api ] && extra=(--network-alias web)
  tmo 120 docker run -d --name "${NET}-${service}" --network "${NET}" --network-alias "${service}" ${extra[@]+"${extra[@]}"} \
    -v "${WORK}/${service}.Caddyfile:/etc/caddy/Caddyfile:ro" "${CADDY_IMAGE}" >/dev/null
done

# Rendered inside the stock Caddy image, as a deployment does at start.
start_edge() { # start_edge <alias> <admission-mode>
  tmo 120 docker run -d --name "${NET}-$1" --network "${NET}" --network-alias "$1" \
    -e CADDY_SITE_ADDRESS=':80' -e REMOTE_ACCESS_ADMISSION_MODE="$2" -e BREEZE_API_SLOTS='api-1,api-2' \
    -e TUNNEL_SITE_ADDRESS="http://*.${SUFFIX}, http://*.*.${SUFFIX}" -e TUNNEL_HOST_SUFFIX="${SUFFIX}" \
    -v "${REPO_ROOT}/docker:/d:ro" --entrypoint sh "${CADDY_IMAGE}" -ec \
    'sh /d/render-caddy-api-slots.sh /d/Caddyfile.prod > /tmp/Caddyfile; exec caddy run --config /tmp/Caddyfile --adapter caddyfile' >/dev/null
}
start_edge edge open
start_edge edge-closed closed

EDGE=edge
probe() { # probe <host> <path> [extra curl args...] -> "<status> <body>"  (uses $EDGE)
  local host="$1" path="$2"; shift 2
  tmo 60 docker run --rm --network "${NET}" "${CURL_IMAGE}" -s --path-as-is --max-time 5 -w '\n%{http_code}' \
    -H "Host: ${host}" "$@" "http://${EDGE}:80${path}" 2>/dev/null | awk '{ l[NR] = $0 } END { print l[NR] " " l[1] }' || true
}
for alias in edge-closed edge; do
  EDGE="${alias}"; ready=0
  for _ in $(seq 1 60); do
    case "$(probe app.example.test /x)" in 200*) ready=1; break ;; esac
    sleep 1
  done
  [ "${ready}" = 1 ] || { echo "FAIL ${alias} never became ready" >&2; docker logs "${NET}-${alias}" 2>&1 | tail -20 >&2; exit 1; }
done

expect() { # expect <label> <expected> <host> <path> [extra curl args...]
  local label="$1" expected="$2"; shift 2
  local got; got="$(probe "$@")"
  if [ "${got}" = "${expected}" ]; then echo "ok   ${label}"; else echo "FAIL ${label}: expected '${expected}' got '${got}'"; fail=1; fi
}
APP=app.example.test
NOT_FOUND="404 Not found"
FORGED=(-H "X-Breeze-Api-Slot: api-2" -H "X-Breeze-Client-Cert-Verified: true" -H "X-Breeze-Client-Cert-Serial: DEADBEEF" -H "X-Breeze-Tunnel-Site: 1")
VERIFIED=(-H "Cf-Client-Cert-Verified: true" -H "Cf-Client-Cert-Serial: 0A1B")

expect "slot 1: prefix removed, slot asserted"     "200 api-1|/api/v1/tunnels|api-1|false|||"  "${APP}" /i/api-1/api/v1/tunnels
expect "slot 2"                                    "200 api-2|/api/v1/remote/sessions/x/ws|api-2|false|||" "${APP}" '/i/api-2/api/v1/remote/sessions/x/ws?ticket=t'
for family in remote/sessions desktop-ws/d/ws tunnel-ws/t/ws tunnel-http/t/x vnc-viewer/downgrade-to-vnc; do
  expect "slot: /${family}"                        "200 api-1|/api/v1/${family}|api-1|false|||" "${APP}" "/i/api-1/api/v1/${family}"
done
expect "slot: the live session list"               "200 api-2|/api/v1/devices/d/sessions/live|api-2|false|||" "${APP}" /i/api-2/api/v1/devices/d/sessions/live
expect "slot: a client cannot assert a slot, a certificate or a tunnel" "200 api-1|/api/v1/tunnels|api-1|false|||" "${APP}" /i/api-1/api/v1/tunnels "${FORGED[@]}"
expect "slot: a verified certificate is normalized as on the API route" "200 api-1|/api/v1/tunnels|api-1|true|0A1B||" "${APP}" /i/api-1/api/v1/tunnels "${VERIFIED[@]}"
expect "API route: the same certificate result"    "200 api|/api/v1/tunnels||true|0A1B||"      "${APP}" /api/v1/tunnels "${VERIFIED[@]}"
expect "API route: a client's slot is removed"     "200 api|/api/v1/tunnels||false|||"         "${APP}" /api/v1/tunnels "${FORGED[@]}"

expect "streaming route: a client's slot is removed" "200 api|/api/v1/mcp/sse|||||"               "${APP}" /api/v1/mcp/sse "${FORGED[@]}"
expect "OAuth route: a client's slot is removed"   "200 api|/oauth/token|||||"                   "${APP}" /oauth/token "${FORGED[@]}"

expect "unknown slot"                              "${NOT_FOUND}" "${APP}" /i/api-9/api/v1/tunnels
expect "a slot that is another host and port"      "${NOT_FOUND}" "${APP}" /i/web:4321/api/v1/tunnels
expect "a slot with an encoded character"          "${NOT_FOUND}" "${APP}" /i/api%2D9/api/v1/tunnels
expect "unknown slot, other case"                  "${NOT_FOUND}" "${APP}" /I/api-9/API/v1/tunnels
expect "unknown slot, doubled slash"               "${NOT_FOUND}" "${APP}" //i//api-9//api/v1/tunnels
AGENT="$(printf 'a%.0s' $(seq 1 64))"
expect "an agent route is not routed by slot"      "${NOT_FOUND}" "${APP}" "/i/api-1/api/v1/agents/${AGENT}/heartbeat"
expect "an agent socket is not routed by slot"     "${NOT_FOUND}" "${APP}" "/i/api-1/api/v1/agent-ws/${AGENT}/ws"
expect "nor through a dot segment"                 "${NOT_FOUND}" "${APP}" "/i/api-1/api/v1/tunnels/../agents/${AGENT}/heartbeat"
expect "nor through an encoded dot segment"        "${NOT_FOUND}" "${APP}" "/i/api-1/api/v1/tunnels/%2e%2e/agents/${AGENT}/heartbeat"
expect "nor any other API route"                   "${NOT_FOUND}" "${APP}" /i/api-1/api/v1/users/me
expect "nor another device route"                  "${NOT_FOUND}" "${APP}" /i/api-1/api/v1/devices/d/sessions/active
expect "a slot under a slot is no slot route (the API has no such path)" "200 api|/i/api-1/i/api-2/api/v1/tunnels||false|||" "${APP}" /i/api-1/i/api-2/api/v1/tunnels
expect "the invite landing page keeps its route"   "200 api|/i/api-1||false|||"                "${APP}" /i/api-1
expect "and its download link"                     "200 api|/i/Ab3/download/win||false|||"     "${APP}" /i/Ab3/download/win

expect "tunnel host with a slot"                   "200 api-2|/x|api-2||||1" "${TUNNEL_ID}--api-2.${SUFFIX}" /x "${FORGED[@]}" "${VERIFIED[@]}"
expect "tunnel host in capitals"                   "200 api-2|/x|api-2||||1" "$(printf '%s' "${TUNNEL_ID}--api-2.${SUFFIX}" | tr '[:lower:]' '[:upper:]')" /x
expect "tunnel host without a slot"                "200 api|/x|||||1"        "${TUNNEL_ID}.${SUFFIX}" /x "${FORGED[@]}"
expect "tunnel host with an unknown slot"          "${NOT_FOUND}"            "${TUNNEL_ID}--api-9.${SUFFIX}" /x

# The cutover barrier holds on a slot route as on the route it stands for.
EDGE=edge-closed
CLOSED='503 {"error":"remote access temporarily unavailable"}'
expect "closed: ticket mint through a slot"        "${CLOSED}" "${APP}" /i/api-1/api/v1/tunnels/t/ws-ticket
expect "closed: viewer socket through a slot"      "${CLOSED}" "${APP}" /i/api-1/api/v1/desktop-ws/d/ws
expect "closed: tunnel host with a slot"           "${CLOSED}" "${TUNNEL_ID}--api-1.${SUFFIX}" /
expect "closed: an unfenced path still answers"    "200 api-1|/api/v1/tunnels|api-1|false|||" "${APP}" /i/api-1/api/v1/tunnels

exit "${fail}"
