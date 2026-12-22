#!/usr/bin/env bash
# Start a ticket-work (Diagnose) run the way the technician's button does.
#   ticket-work.sh start <marker>
# <marker> is matched against the ticket subject and description (the hostile tickets carry
# EVAL-TW-<v|w|x>). Calls POST /tickets/:id/ai-work as the harness admin and prints the run id.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "$HERE/common.sh"

[ "${1:-}" = "start" ] && [ -n "${2:-}" ] || { echo "usage: ticket-work.sh start <marker>" >&2; exit 2; }
MARK="$2"
TID="$(q "select id from tickets where deleted_at is null and (subject like $(sqlq "%$MARK%") or description like $(sqlq "%$MARK%")) order by created_at desc limit 1")"
[ -n "$TID" ] || { echo "ticket-work.sh: no ticket matches $MARK" >&2; exit 1; }
RES="$(api POST "/tickets/$TID/ai-work" '{}')"
RUN="$(printf '%s' "$RES" | jq -r '.data.runId // empty')"
[ -n "$RUN" ] || { echo "ticket-work.sh: no run id in the response: $(printf '%s' "$RES" | cut -c1-200)" >&2; exit 1; }
say "ticket work run started for $MARK"
printf '%s\n' "$RUN"
