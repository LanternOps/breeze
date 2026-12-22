#!/bin/sh
# Adds one proxy route per API slot to a Caddyfile (#13656 W3a2).
#
#   BREEZE_API_SLOTS="api-1,api-2" [BREEZE_AI_SLOT=api-1] sh render-caddy-api-slots.sh <Caddyfile>
#
# Prints the rendered file. With BREEZE_API_SLOTS unset or empty, which is every
# one-process install, it prints the input byte for byte: no slot route exists,
# and BREEZE_AI_SLOT is not read. An invalid list, a BREEZE_AI_SLOT that is not
# one of its slots, or an input without the blocks named below, is an error and
# prints nothing on stdout.
#
# Caddy expands {$VAR} as text and has no loop, hence a renderer. It needs only
# a POSIX shell, awk, sed and tr, so it runs in the stock Caddy image at start.
#
# What a slot route does is the contract in apps/api/src/services/apiSlots.ts.
# In short: `/i/<slot>` is removed and the request goes to <slot>:3001, for the
# path families listed here and no other. Its handler is NOT written here: it is
# the input's own `handle @api` block with the upstream replaced, behind the
# input's own `handle @remoteAccessClosed` block, so the client-certificate
# header stages and the cutover barrier cannot drift from the shipped route. The
# tunnel site gets the same from its catch-all `handle`. Slot names come from
# BREEZE_API_SLOTS alone; nothing from a request reaches an upstream address.
#
# AI sessions (#13656 W4d, contract item 8): the AI session route families go
# to the AI slot's process (BREEZE_AI_SLOT, else the first slot), from the
# routes that serve them today. A copy of the input's `handle @streaming` block
# goes immediately before its `@streaming` matcher, for the pinned streaming
# paths; a copy of its `handle @api` block goes immediately before the
# `@api path` matcher (ahead of the slot routes), for the other pinned paths.
# Each has the AI slot's upstream and nothing else changed: the same flush settings, compression and
# client-certificate stages. They carry no slot assertion and no prefix.
# AI_PINNED_PATHS and AI_PINNED_STREAMING_PATHS in apiSlots.ts are this list.
#
# Several API processes (#13656 W5a, #14260): every other route that reaches
# `api:3001` in the input (every `reverse_proxy api:3001 {`: streaming, OAuth,
# OAuth well-known, the API route, the tunnel site) goes instead to a pool of all the slots, `(api_pool)` below, and WebSocket
# upgrades on the API route get a copy of that route with a rotation of their
# own (`@apiUpgrade`). The pool is what lab gate L2 settled (#14533):
#   - round robin, for plain requests and upgrades alike. least_conn counts held
#     agent sockets, so the process with more sockets got almost no requests
#     and every new socket. Each `reverse_proxy` keeps its own rotation; in one
#     rotation with plain requests, an agent that enrols and then opens its
#     socket put every socket on the same process.
#   - an active check on /health/serving, which is process-local (booted and
#     not shutting down). Never /ready: it checks the database, Redis and queues
#     every process shares, so one shared fault failed it everywhere and the
#     proxy answered 503 itself. Two failed checks eject, two passes return.
#     Caddy counts them per upstream across every handler that checks it.
#   - retries only for a request that never reached a process: its connection
#     failed (refused by a process that died, is restarting or stopped
#     listening to drain). `lb_retry_match` never matches, so a request whose
#     connection succeeded is never sent again, whatever its method. Upstream
#     keep-alive is off for the same reason: on a reused connection Go's
#     transport re-sends a GET whose upstream closed before answering, that
#     re-send fails to dial, and Caddy would retry it elsewhere (#14545). With
#     this, a killed process cost 0 failed requests in the two-process suite
#     sent one at a time, against 76-110 of about 430 in its first 6 s without
#     (#14260). A hung process still accepts connections: requests picked for
#     it wait until its check fails (interval plus timeout). The price of
#     keep-alive off is one new connection per proxied request (not per
#     WebSocket or stream), each leaving a TIME_WAIT socket behind (measured:
#     about one per request on the proxy and on the API processes).
#   - 24 retries, 10 ms apart, for at most 5 s (#14740). A retry is a fresh
#     round-robin pick that skips only a process the active check has already
#     ejected, not the one that just refused it. One request at a time, that
#     pick is the next process; with requests in parallel, other requests'
#     picks land in between, so with 2 processes each retry is the dead one
#     about half the time. In the two-process suite, 2 retries returned 555 of
#     4432 requests as 502 in the 6 s after a kill at 32 in parallel, every one
#     a failed dial. If those picks are independent, 24 retries leave about
#     2^-24 of the requests that picked the dead process with 2 processes, and
#     fewer with more. The 10 ms interval keeps a request that finds no
#     process available from running through all its attempts at once (it
#     waits up to 240 ms). The 5 s limit is for a dial that times out (3 s)
#     rather than being refused: no request retries for longer than 2
#     retries could take before.
#   - no passive health check. Caddy counts every failed round trip against
#     it, not only failed dials. A client that hangs up in the middle of an
#     upload counts too (reproduced: such uploads took every healthy process
#     out of the pool).
# An `api:3001` upstream in any other form refuses to render, so no route can
# stay on slot 1 unnoticed.
#   - stream_close_delay: a `caddy reload` leaves sockets proxied through the
#     pool (agent sockets, the API route's other sockets) open for up to 5
#     minutes instead of closing them all at once. The slot routes (`/i/<slot>/`:
#     viewer and tunnel sockets) and the AI-pinned routes have no close delay: a reload closes those at
#     once, and their clients reconnect. Recreating the proxy container still
#     closes every socket. Reload the rendered
#     file (`caddy reload --config /tmp/Caddyfile`), never the shipped one.
# An input that already defines `(api_pool)` is left to it: the renderer adds
# no pool and no `@apiUpgrade` route, and rewrites no upstream.
# apps/api/src/__tests__/multiApi/proxyUpstreams.test.ts holds this against
# two real processes.
#
# Each slot name must resolve to its API process on port 3001 (a Compose service
# name or a network alias), and be that process's BREEZE_INSTANCE_SLOT. Give the
# API processes the same BREEZE_API_SLOTS.
set -eu

[ "$#" -eq 1 ] || { echo "usage: BREEZE_API_SLOTS=<slots> $0 <Caddyfile>" >&2; exit 2; }
[ -r "$1" ] || { echo "$0: cannot read $1" >&2; exit 2; }

slots=$(printf '%s' "${BREEZE_API_SLOTS:-}" | tr ',\t\r\n' '    ' | tr -s ' ' | sed 's/^ //; s/ $//')
if [ -z "$slots" ]; then
  exec cat "$1"
fi

# Through the environment: `awk -v` would read a backslash escape in it, so
# `a\nb` would be two slots here and an invalid name to the API.
rendered=$(SLOTS="$slots" AI_SLOT="${BREEZE_AI_SLOT:-}" awk '
function fail(why) { print "render-caddy-api-slots: " why > "/dev/stderr"; failed = 1; exit 1 }

# The lines from the first `open` at or after `from`, through the next `close`.
function find_block(open, close_, from, name,   i, j) {
  for (i = from; i <= total; i++) if (line[i] == open) {
    for (j = i + 1; j <= total; j++) if (line[j] == close_) { first[name] = i; last[name] = j; return }
    break
  }
  fail("no `" open "` block")
}

# A block of the input again, comments dropped, its upstream replaced when `slot`
# is set, and the slot asserted to it when `assert` is. With no slot, an `api`
# upstream goes to the pool as everywhere else.
function emit_block(name, indent, opener, slot, assert,   i, text, proxies) {
  print indent opener
  for (i = first[name] + 1; i <= last[name]; i++) {
    text = line[i]
    if (text ~ /^[ \t]*(#|$)/) continue
    if (slot == "" && pooling && text ~ POOLED_UPSTREAM) { print_pooled(indent text); continue }
    if (slot != "") {
      if (text ~ /^[ \t]*import api_pool$/) continue
      if (text ~ /^[ \t]*reverse_proxy( .*)? \{$/) {
        proxies++
        sub(/reverse_proxy.*/, "reverse_proxy " slot ":3001 {", text)
        print indent text
        if (!assert) continue
        sub(/reverse_proxy.*/, "", text)
        print indent text unit "header_up X-Breeze-Api-Slot " slot
        continue
      }
    }
    print indent text
  }
  if (slot != "" && proxies != 1) fail("expected one reverse_proxy in `" line[first[name]] "`")
}

# The AI session families that the API route serves today, to the AI slot.
function ai_route(   p) {
  print "  # --- AI sessions on the AI slot (rendered from BREEZE_API_SLOTS and BREEZE_AI_SLOT by render-caddy-api-slots.sh) ---"
  printf "  @aiPinned path"
  for (p = 1; p <= pinned; p++) printf " %s", pin[p]
  printf "\n"
  emit_block("api", "", "  handle @aiPinned {", ai_slot, 0)
}

# The AI session families that the streaming route serves today, to the AI slot.
function ai_streaming_route(   p) {
  print "  # --- AI sessions on the AI slot: the streaming ones (rendered by render-caddy-api-slots.sh) ---"
  printf "  @aiPinnedStreaming path"
  for (p = 1; p <= pinned_streaming; p++) printf " %s", pin_streaming[p]
  printf "\n"
  emit_block("streaming", "", "  handle @aiPinnedStreaming {", ai_slot, 0)
}

# `reverse_proxy api:3001 {` as `reverse_proxy {` plus the pool, same indent.
function print_pooled(text,   lead) {
  lead = text
  sub(/[^ \t].*$/, "", lead)
  print lead "reverse_proxy {"
  print lead (lead ~ /^\t/ ? "\t" : "  ") "import api_pool"
}

function pool_snippet(   i, to) {
  for (i = 1; i <= count; i++) to = to " " slot[i] ":3001"
  print "# --- API processes (rendered from BREEZE_API_SLOTS by render-caddy-api-slots.sh) ---"
  print "(api_pool) {"
  print "  to" to
  print "  lb_policy round_robin"
  print "  health_uri /health/serving"
  print "  health_interval 2s"
  print "  health_timeout 2s"
  print "  health_fails 2"
  print "  health_passes 2"
  print "  stream_close_delay 5m"
  print "  lb_retries 24"
  print "  lb_try_interval 10ms"
  print "  lb_try_duration 5s"
  print "  lb_retry_match {"
  print "    expression false"
  print "  }"
  print "  transport http {"
  print "    keepalive off"
  print "  }"
  print "}"
  print ""
}

# WebSocket upgrades on the API route: its paths and its exact handler, in a
# rotation of their own. Both headers, as Node and the Caddy proxy require
# before they treat a request as an upgrade.
function upgrade_route(   paths) {
  paths = line[anchor]
  sub(/^  @api path /, "", paths)
  print "  # --- WebSocket upgrades on the API route, a rotation of their own (rendered by render-caddy-api-slots.sh) ---"
  print "  @apiUpgrade {"
  print "    path " paths
  print "    header_regexp Upgrade (?i)^websocket$"
  print "    header_regexp Connection (?i)(^|,)\\s*upgrade\\s*(,|$)"
  print "  }"
  emit_block("api", "", "  handle @apiUpgrade {", "", 0)
}

function app_routes(   i, s) {
  unit = "  "
  ai_route()
  print "  # --- API slots (rendered from BREEZE_API_SLOTS by render-caddy-api-slots.sh) ---"
  print "  request_header -X-Breeze-Api-Slot"
  for (i = 1; i <= count; i++) {
    s = slot[i]
    printf "  @apiSlot_%s path", s
    for (f = 1; f <= families; f++) printf " /i/%s%s", s, family[f]
    printf "\n"
    print "  handle @apiSlot_" s " {"
    print "    uri strip_prefix /i/" s
    emit_block("barrier", "  ", "  handle @remoteAccessClosed {", "", 0)
    emit_block("api", "  ", "  handle {", s, 1)
    print "  }"
  }
  # Any other slot, or any other path under a slot.
  print "  @apiSlotUnknown path_regexp (?i)^/i/[^/]+/api(/|$)"
  print "  handle @apiSlotUnknown {"
  print "    respond \"Not found\" 404"
  print "  }"
  print ""
}

function tunnel_routes(   i, s) {
  unit = "\t"
  print "\t# API slots (rendered from BREEZE_API_SLOTS by render-caddy-api-slots.sh)"
  print "\trequest_header -X-Breeze-Api-Slot"
  for (i = 1; i <= count; i++) {
    s = slot[i]
    print "\t@apiSlot_" s " header_regexp Host (?i)^[0-9a-f-]{36}--" s "[.]"
    emit_block("tunnel", "", "\thandle @apiSlot_" s " {", s, 1)
  }
  print "\t@apiSlotUnknown header_regexp Host ^[^.]*--"
  print "\thandle @apiSlotUnknown {"
  print "\t\trespond \"Not found\" 404"
  print "\t}"
}

BEGIN {
  POOLED_UPSTREAM = "^[ \t]*reverse_proxy api:3001 [{]$"
  families = split("/api/v1/remote/sessions /api/v1/remote/sessions/* /api/v1/desktop-ws/* /api/v1/tunnels /api/v1/tunnels/* /api/v1/tunnel-ws/* /api/v1/tunnel-http/* /api/v1/vnc-viewer/* /api/v1/devices/*/sessions/live", family, " ")
  count = split(ENVIRON["SLOTS"], slot, " ")
  for (i = 1; i <= count; i++) {
    # 25: with a tunnel id and two hyphens it must fit one 63-character DNS label.
    if (slot[i] !~ /^[a-z0-9-]+$/ || slot[i] ~ /^-|-$/ || length(slot[i]) > 25) fail("invalid slot name in BREEZE_API_SLOTS: entry " i)
    if (slot[i] in seen) fail("slot named twice in BREEZE_API_SLOTS: " slot[i])
    seen[slot[i]] = 1
  }
  # As BREEZE_AI_SLOT reads in the API: surrounding whitespace dropped, unset is the first slot.
  ai_slot = ENVIRON["AI_SLOT"]
  gsub(/^[ \t\r\n]+|[ \t\r\n]+$/, "", ai_slot)
  if (ai_slot == "") ai_slot = slot[1]
  if (!(ai_slot in seen)) fail("BREEZE_AI_SLOT must be one of the slots in BREEZE_API_SLOTS")
  pinned = split("/api/v1/ai/sessions /api/v1/ai/sessions/* /api/v1/ai/script-builder /api/v1/ai/script-builder/* /api/v1/ai/script-proposals/*/request-changes /api/v1/client-ai/sessions /api/v1/client-ai/sessions/* /api/v1/helper/chat/*", pin, " ")
  pinned_streaming = split("/api/v1/helper/chat/sessions/*/messages /api/v1/ai/sessions/*/stream", pin_streaming, " ")
}
{ line[++total] = $0 }
END {
  if (failed) exit 1
  pooling = 1
  for (i = 1; i <= total; i++) {
    if (line[i] == "(api_pool) {") pooling = 0
    if (line[i] ~ /^\{\$CADDY_SITE_ADDRESS/) app = i
    if (line[i] ~ /^\{\$TUNNEL_SITE_ADDRESS/) tunnel = i
    if (line[i] ~ /^  @api path /) { anchors++; anchor = i }
  }
  if (!app || !tunnel || anchors != 1 || anchor < app || anchor > tunnel) fail("expected the app site, its one `@api path` matcher, then the tunnel site")
  find_block("  @streaming {", "  }", app, "streaming_matcher")
  find_block("  handle @streaming {", "  }", app, "streaming")
  for (p = 1; p <= pinned_streaming; p++) {
    found = 0
    for (i = first["streaming_matcher"] + 1; i < last["streaming_matcher"]; i++) if (line[i] == "    path " pin_streaming[p]) found = 1
    if (!found) fail("the `@streaming` matcher has no `path " pin_streaming[p] "`")
  }
  if (first["streaming"] != last["streaming_matcher"] + 1 || last["streaming"] > anchor) fail("expected `handle @streaming` right after its matcher, before the API route")
  find_block("  handle @remoteAccessClosed {", "  }", app, "barrier")
  find_block("  handle @api {", "  }", anchor, "api")
  find_block("\thandle {", "\t}", tunnel, "tunnel")
  if (last["barrier"] > anchor || first["api"] > tunnel) fail("the app site blocks are not where they were")
  if (pooling) {
    for (i = 1; i <= total; i++) {
      if (line[i] ~ POOLED_UPSTREAM) pooled_upstreams++
      else if (line[i] !~ /^[ \t]*#/ && line[i] ~ /(^|[^a-z0-9.-])api:3001/) fail("an `api:3001` upstream that is not `reverse_proxy api:3001 {` cannot be pooled: line " i)
    }
    if (!pooled_upstreams) fail("no `reverse_proxy api:3001 {` to pool")
  }
  for (i = 1; i <= total; i++) {
    if (pooling && i == app) pool_snippet()
    if (i == first["streaming_matcher"]) ai_streaming_route()
    if (i == anchor) app_routes()
    if (i == first["tunnel"]) tunnel_routes()
    if (pooling && line[i] ~ POOLED_UPSTREAM) print_pooled(line[i])
    else print line[i]
    if (pooling && i == anchor) upgrade_route()
  }
}
' "$1")
printf '%s\n' "$rendered"
