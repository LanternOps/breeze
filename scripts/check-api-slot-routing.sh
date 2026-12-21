#!/usr/bin/env bash
# scripts/check-api-slot-routing.sh
#
# Real-Caddy contract for the API slot routes (#13656 W3a2; the contract is in
# apps/api/src/services/apiSlots.ts). Renders docker/Caddyfile.prod for two
# slots with docker/render-caddy-api-slots.sh, runs it in real Caddy and sends
# forged slots, headers and hosts against stub upstreams that echo
# "<service>|<path>|<slot>|<cert-verified>|<cert-serial>|<raw cert header>|<tunnel-site>".
# It also checks the AI pin (#13656 W4d, contract item 8): the AI session
# families go to the AI slot's process, from the API and the streaming route;
# and the pool of #14260 (W5a): every other API route is balanced over the
# slots' processes ("pool" below: api-1 or api-2), never the one-process `api`.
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
  docker rm -f "${NET}-edge" "${NET}-edge-closed" "${NET}-edge-ai2" "${NET}-api" "${NET}-api-1" "${NET}-api-2" >/dev/null 2>&1 || true
  docker network rm "${NET}" >/dev/null 2>&1 || true
  rm -rf "${WORK}"
}
trap cleanup EXIT

# A list the API refuses at boot (config/env.ts) is refused here too, with nothing printed.
fail=0
refuses() { # refuses <label> <BREEZE_API_SLOTS> [BREEZE_AI_SLOT]
  local out; out="$(tmo 60 docker run --rm -e BREEZE_API_SLOTS="$2" -e BREEZE_AI_SLOT="${3:-}" -v "${REPO_ROOT}/docker:/d:ro" --entrypoint sh "${CADDY_IMAGE}" \
    /d/render-caddy-api-slots.sh /d/Caddyfile.prod 2>/dev/null)" && { echo "FAIL ${1}: accepted"; fail=1; return; }
  if [ -z "${out}" ]; then echo "ok   ${1}"; else echo "FAIL ${1}: printed a file"; fail=1; fi
}
refuses "refused list: a backslash escape is not a separator" 'a\nb'
refuses "refused list: an octal escape is not a character"    'api-\061'
refuses "refused list: a name with a capital"                 'Api-1'
refuses "refused AI slot: not a listed slot"                  'api-1,api-2' 'api-3'
refuses "refused AI slot: two names"                          'api-1,api-2' 'api-1,api-2'
# #14260: slots are separated only by comma, space, tab, CR and LF (as splitApiSlots in config/env.ts);
# any other whitespace stays inside a name, so these lists are refused, under BusyBox as well.
refuses "refused list: a vertical tab is not a separator"      "$(printf 'api-1\013api-2')"
refuses "refused list: a form feed is not a separator"         "$(printf 'api-1\014api-2')"
refuses "refused list: a no-break space is not a separator"    "$(printf 'api-1\302\240api-2')"
refuses "refused AI slot: padded by a no-break space"          'api-1,api-2' "$(printf '\302\240api-2')"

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
start_edge() { # start_edge <alias> <admission-mode> [BREEZE_AI_SLOT]
  tmo 120 docker run -d --name "${NET}-$1" --network "${NET}" --network-alias "$1" \
    -e CADDY_SITE_ADDRESS=':80' -e REMOTE_ACCESS_ADMISSION_MODE="$2" -e BREEZE_API_SLOTS='api-1,api-2' -e BREEZE_AI_SLOT="${3:-}" \
    -e TUNNEL_SITE_ADDRESS="http://*.${SUFFIX}, http://*.*.${SUFFIX}" -e TUNNEL_HOST_SUFFIX="${SUFFIX}" \
    -v "${REPO_ROOT}/docker:/d:ro" --entrypoint sh "${CADDY_IMAGE}" -ec \
    'sh /d/render-caddy-api-slots.sh /d/Caddyfile.prod > /tmp/Caddyfile; exec caddy run --config /tmp/Caddyfile --adapter caddyfile' >/dev/null
}
start_edge edge open
start_edge edge-closed closed
start_edge edge-ai2 open api-2

EDGE=edge
probe() { # probe <host> <path> [extra curl args...] -> "<status> <body>"  (uses $EDGE)
  local host="$1" path="$2"; shift 2
  tmo 60 docker run --rm --network "${NET}" "${CURL_IMAGE}" -s --path-as-is --max-time 5 -w '\n%{http_code}' \
    -H "Host: ${host}" "$@" "http://${EDGE}:80${path}" 2>/dev/null | awk '{ l[NR] = $0 } END { print l[NR] " " l[1] }' || true
}
for alias in edge-closed edge-ai2 edge; do
  EDGE="${alias}"; ready=0
  for _ in $(seq 1 60); do
    case "$(probe app.example.test /x)" in 200*) ready=1; break ;; esac
    sleep 1
  done
  [ "${ready}" = 1 ] || { echo "FAIL ${alias} never became ready" >&2; docker logs "${NET}-${alias}" 2>&1 | tail -20 >&2; exit 1; }
done

expect() { # expect <label> <expected> <host> <path> [extra curl args...]; "200 pool|…" is api-1 or api-2
  local label="$1" expected="$2"; shift 2
  local got; got="$(probe "$@")"
  case "${expected}" in "200 pool|"*) got="$(printf '%s' "${got}" | sed -E 's/^200 api-[12][|]/200 pool|/')" ;; esac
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
expect "API route: the same certificate result"    "200 pool|/api/v1/tunnels||true|0A1B||"      "${APP}" /api/v1/tunnels "${VERIFIED[@]}"
expect "API route: a client's slot is removed"     "200 pool|/api/v1/tunnels||false|||"         "${APP}" /api/v1/tunnels "${FORGED[@]}"

expect "streaming route: a client's slot is removed" "200 pool|/api/v1/mcp/sse|||||"               "${APP}" /api/v1/mcp/sse "${FORGED[@]}"
expect "OAuth route: a client's slot is removed"   "200 pool|/oauth/token|||||"                   "${APP}" /oauth/token "${FORGED[@]}"

# Round robin over both processes; the one-process upstream is never used.
seen=""
for _ in 1 2 3 4; do seen="${seen} $(probe "${APP}" /api/v1/users/me | cut -d'|' -f1)"; done
case "${seen}" in *"200 api-1"*"200 api-2"*|*"200 api-2"*"200 api-1"*) echo "ok   pool: both processes serve the API route" ;; *) echo "FAIL pool: the API route went to${seen}"; fail=1 ;; esac
expect "pool: a WebSocket upgrade takes the API route's handler" "200 pool|/api/v1/users/me||false|||" "${APP}" /api/v1/users/me -H "Upgrade: websocket" -H "Connection: Upgrade"
# The upgrade route is a rotation of its own, so interleaved plain requests do not
# move it. With the route removed both kinds share one rotation, and strict
# alternation sends every upgrade to the same process: the answer above is the
# same either way, this one is not.
upgrades=""
for _ in 1 2 3 4; do
  probe "${APP}" /api/v1/users/me >/dev/null
  upgrades="${upgrades} $(probe "${APP}" /api/v1/users/me -H "Upgrade: websocket" -H "Connection: Upgrade" | cut -d'|' -f1)"
done
case "${upgrades}" in *"200 api-1"*"200 api-2"*|*"200 api-2"*"200 api-1"*) echo "ok   pool: WebSocket upgrades rotate apart from plain requests" ;; *) echo "FAIL pool: upgrades interleaved with plain requests went to${upgrades}"; fail=1 ;; esac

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
expect "a slot under a slot is no slot route (the API has no such path)" "200 pool|/i/api-1/i/api-2/api/v1/tunnels||false|||" "${APP}" /i/api-1/i/api-2/api/v1/tunnels
expect "the invite landing page keeps its route"   "200 pool|/i/api-1||false|||"                "${APP}" /i/api-1
expect "and its download link"                     "200 pool|/i/Ab3/download/win||false|||"     "${APP}" /i/Ab3/download/win

expect "tunnel host with a slot"                   "200 api-2|/x|api-2||||1" "${TUNNEL_ID}--api-2.${SUFFIX}" /x "${FORGED[@]}" "${VERIFIED[@]}"
expect "tunnel host in capitals"                   "200 api-2|/x|api-2||||1" "$(printf '%s' "${TUNNEL_ID}--api-2.${SUFFIX}" | tr '[:lower:]' '[:upper:]')" /x
expect "tunnel host without a slot"                "200 pool|/x|||||1"        "${TUNNEL_ID}.${SUFFIX}" /x "${FORGED[@]}"
expect "tunnel host with an unknown slot"          "${NOT_FOUND}"            "${TUNNEL_ID}--api-9.${SUFFIX}" /x

# AI sessions on one process (#13656 W4d). BREEZE_AI_SLOT is unset on `edge`:
# the first slot, api-1. No slot is asserted; the certificate result is the
# API route's on the families it serves, and the streaming route's (none) on
# the streaming ones.
S=00000000-0000-4000-8000-000000000000
expect "AI pin: a chat message"                    "200 api-1|/api/v1/ai/sessions/${S}/messages||false|||" "${APP}" "/api/v1/ai/sessions/${S}/messages"
expect "AI pin: the chat list"                     "200 api-1|/api/v1/ai/sessions||false|||"             "${APP}" /api/v1/ai/sessions
expect "AI pin: interrupt"                         "200 api-1|/api/v1/ai/sessions/${S}/interrupt||false|||" "${APP}" "/api/v1/ai/sessions/${S}/interrupt"
expect "AI pin: attach, from the streaming route"  "200 api-1|/api/v1/ai/sessions/${S}/stream|||||"  "${APP}" "/api/v1/ai/sessions/${S}/stream"
expect "AI pin: helper chat, from the streaming route" "200 api-1|/api/v1/helper/chat/sessions/${S}/messages|||||" "${APP}" "/api/v1/helper/chat/sessions/${S}/messages"
expect "AI pin: a helper tool result"              "200 api-1|/api/v1/helper/chat/sessions/${S}/tool-results||false|||" "${APP}" "/api/v1/helper/chat/sessions/${S}/tool-results"
expect "AI pin: add-in events"                     "200 api-1|/api/v1/client-ai/sessions/${S}/events||false|||" "${APP}" "/api/v1/client-ai/sessions/${S}/events"
expect "AI pin: the add-in session list"           "200 api-1|/api/v1/client-ai/sessions||false|||"     "${APP}" /api/v1/client-ai/sessions
expect "AI pin: the script builder"                "200 api-1|/api/v1/ai/script-builder/sessions||false|||" "${APP}" /api/v1/ai/script-builder/sessions
expect "AI pin: a proposal's change request"       "200 api-1|/api/v1/ai/script-proposals/${S}/request-changes||false|||" "${APP}" "/api/v1/ai/script-proposals/${S}/request-changes"
expect "AI pin: a client cannot assert a slot or a certificate" "200 api-1|/api/v1/ai/sessions/${S}/messages||false|||" "${APP}" "/api/v1/ai/sessions/${S}/messages" "${FORGED[@]}"
expect "AI pin: a verified certificate is normalized as on the API route" "200 api-1|/api/v1/ai/sessions||true|0A1B||" "${APP}" /api/v1/ai/sessions "${VERIFIED[@]}"
expect "AI pin: a client cannot assert one on the streaming route" "200 api-1|/api/v1/ai/sessions/${S}/stream|||||" "${APP}" "/api/v1/ai/sessions/${S}/stream" "${FORGED[@]}"
expect "not pinned: AI usage"                      "200 pool|/api/v1/ai/usage||false|||"                 "${APP}" /api/v1/ai/usage
expect "not pinned: the model list"                "200 pool|/api/v1/ai/models||false|||"                "${APP}" /api/v1/ai/models
expect "not pinned: a proposal"                    "200 pool|/api/v1/ai/script-proposals/${S}||false|||" "${APP}" "/api/v1/ai/script-proposals/${S}"
expect "not pinned: the add-in sign-in"            "200 pool|/api/v1/client-ai/auth/exchange||false|||"  "${APP}" /api/v1/client-ai/auth/exchange
expect "not pinned: helper config"                 "200 pool|/api/v1/helper/config||false|||"            "${APP}" /api/v1/helper/config
expect "not pinned: legacy MCP SSE (#14366)"       "200 pool|/api/v1/mcp/sse|||||"                       "${APP}" /api/v1/mcp/sse
expect "AI pin: no slot route carries an AI family" "${NOT_FOUND}"                                       "${APP}" "/i/api-2/api/v1/ai/sessions/${S}/messages"
EDGE=edge-ai2
expect "BREEZE_AI_SLOT=api-2: a chat message"      "200 api-2|/api/v1/ai/sessions/${S}/messages||false|||" "${APP}" "/api/v1/ai/sessions/${S}/messages"
expect "BREEZE_AI_SLOT=api-2: attach"              "200 api-2|/api/v1/ai/sessions/${S}/stream|||||"  "${APP}" "/api/v1/ai/sessions/${S}/stream"
expect "BREEZE_AI_SLOT=api-2: nothing else moves"  "200 pool|/api/v1/ai/usage||false|||"                 "${APP}" /api/v1/ai/usage
EDGE=edge

# The cutover barrier holds on a slot route as on the route it stands for.
EDGE=edge-closed
CLOSED='503 {"error":"remote access temporarily unavailable"}'
expect "closed: ticket mint through a slot"        "${CLOSED}" "${APP}" /i/api-1/api/v1/tunnels/t/ws-ticket
expect "closed: viewer socket through a slot"      "${CLOSED}" "${APP}" /i/api-1/api/v1/desktop-ws/d/ws
expect "closed: tunnel host with a slot"           "${CLOSED}" "${TUNNEL_ID}--api-1.${SUFFIX}" /
expect "closed: an unfenced path still answers"    "200 api-1|/api/v1/tunnels|api-1|false|||" "${APP}" /i/api-1/api/v1/tunnels

exit "${fail}"
