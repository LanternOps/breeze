#!/usr/bin/env bash
# Restart the stack's API and web on the code in this checkout, and wait until both answer.
#
# The dev containers watch the mounted source, but on macOS the file events are often lost:
# the server then keeps running old code and a before/after run compares nothing. Run this
# after every edit you are about to measure.
set -euo pipefail
# shellcheck source=common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"
WEBC="${APIC%-api-1}-web-1"
# The mount can also hand over a half-synced file: wait until both sides agree on the changed ones.
for f in $(cd "$ROOT" && git diff --name-only HEAD~5 -- apps/api/src apps/web/src packages/shared/src 2>/dev/null); do
  [ -f "$ROOT/$f" ] || continue
  case "$f" in apps/web/*) c="$WEBC" ;; *) c="$APIC" ;; esac
  for _ in $(seq 1 10); do
    [ "$(docker exec "$c" cat "/app/$f" 2>/dev/null | shasum)" = "$(shasum < "$ROOT/$f")" ] && break
    sleep 1
  done
done
docker restart "$APIC" "$WEBC" >/dev/null
# The artifact store of real-device.sh lives in the API container's network: it goes down with it.
STORE="${APIC%-api-1}-artifacts"
docker ps -a --format '{{.Names}}' | grep -qx "$STORE" && docker restart "$STORE" >/dev/null
for _ in $(seq 1 60); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$APIC" "$WEBC" | sort -u)" = healthy ] && { echo "reloaded"; exit 0; }
  sleep 2
done
echo "still not healthy after 2 minutes: $APIC $WEBC" >&2; exit 1
