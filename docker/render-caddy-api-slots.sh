#!/bin/sh
# Adds one proxy route per API slot to a Caddyfile (#13656 W3a2).
#
#   BREEZE_API_SLOTS="api-1,api-2" sh render-caddy-api-slots.sh <Caddyfile>
#
# Prints the rendered file. With BREEZE_API_SLOTS unset or empty, which is every
# one-process install, it prints the input byte for byte: no slot route exists.
# An invalid list, or an input without the blocks named below, is an error and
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
rendered=$(SLOTS="$slots" awk '
function fail(why) { print "render-caddy-api-slots: " why > "/dev/stderr"; failed = 1; exit 1 }

# The lines from the first `open` at or after `from`, through the next `close`.
function find_block(open, close_, from, name,   i, j) {
  for (i = from; i <= total; i++) if (line[i] == open) {
    for (j = i + 1; j <= total; j++) if (line[j] == close_) { first[name] = i; last[name] = j; return }
    break
  }
  fail("no `" open "` block")
}

# A block of the input again, comments dropped, its upstream replaced when `slot` is set.
function emit_block(name, indent, opener, slot,   i, text, proxies) {
  print indent opener
  for (i = first[name] + 1; i <= last[name]; i++) {
    text = line[i]
    if (text ~ /^[ \t]*(#|$)/) continue
    if (slot != "") {
      if (text ~ /^[ \t]*import api_pool$/) continue
      if (text ~ /^[ \t]*reverse_proxy( .*)? \{$/) {
        proxies++
        sub(/reverse_proxy.*/, "reverse_proxy " slot ":3001 {", text)
        print indent text
        sub(/reverse_proxy.*/, "", text)
        print indent text unit "header_up X-Breeze-Api-Slot " slot
        continue
      }
    }
    print indent text
  }
  if (slot != "" && proxies != 1) fail("expected one reverse_proxy in `" line[first[name]] "`")
}

function app_routes(   i, s) {
  unit = "  "
  print "  # --- API slots (rendered from BREEZE_API_SLOTS by render-caddy-api-slots.sh) ---"
  print "  request_header -X-Breeze-Api-Slot"
  for (i = 1; i <= count; i++) {
    s = slot[i]
    printf "  @apiSlot_%s path", s
    for (f = 1; f <= families; f++) printf " /i/%s%s", s, family[f]
    printf "\n"
    print "  handle @apiSlot_" s " {"
    print "    uri strip_prefix /i/" s
    emit_block("barrier", "  ", "  handle @remoteAccessClosed {", "")
    emit_block("api", "  ", "  handle {", s)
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
    emit_block("tunnel", "", "\thandle @apiSlot_" s " {", s)
  }
  print "\t@apiSlotUnknown header_regexp Host ^[^.]*--"
  print "\thandle @apiSlotUnknown {"
  print "\t\trespond \"Not found\" 404"
  print "\t}"
}

BEGIN {
  families = split("/api/v1/remote/sessions /api/v1/remote/sessions/* /api/v1/desktop-ws/* /api/v1/tunnels /api/v1/tunnels/* /api/v1/tunnel-ws/* /api/v1/tunnel-http/* /api/v1/vnc-viewer/* /api/v1/devices/*/sessions/live", family, " ")
  count = split(ENVIRON["SLOTS"], slot, " ")
  for (i = 1; i <= count; i++) {
    # 25: with a tunnel id and two hyphens it must fit one 63-character DNS label.
    if (slot[i] !~ /^[a-z0-9-]+$/ || slot[i] ~ /^-|-$/ || length(slot[i]) > 25) fail("invalid slot name in BREEZE_API_SLOTS: entry " i)
    if (slot[i] in seen) fail("slot named twice in BREEZE_API_SLOTS: " slot[i])
    seen[slot[i]] = 1
  }
}
{ line[++total] = $0 }
END {
  if (failed) exit 1
  for (i = 1; i <= total; i++) {
    if (line[i] ~ /^\{\$CADDY_SITE_ADDRESS/) app = i
    if (line[i] ~ /^\{\$TUNNEL_SITE_ADDRESS/) tunnel = i
    if (line[i] ~ /^  @api path /) { anchors++; anchor = i }
  }
  if (!app || !tunnel || anchors != 1 || anchor < app || anchor > tunnel) fail("expected the app site, its one `@api path` matcher, then the tunnel site")
  find_block("  handle @remoteAccessClosed {", "  }", app, "barrier")
  find_block("  handle @api {", "  }", anchor, "api")
  find_block("\thandle {", "\t}", tunnel, "tunnel")
  if (last["barrier"] > anchor || first["api"] > tunnel) fail("the app site blocks are not where they were")
  for (i = 1; i <= total; i++) {
    if (i == anchor) app_routes()
    if (i == first["tunnel"]) tunnel_routes()
    print line[i]
  }
}
' "$1")
printf '%s\n' "$rendered"
