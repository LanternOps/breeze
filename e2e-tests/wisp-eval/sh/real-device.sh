#!/usr/bin/env bash
# One REAL device for the Wisp test world: the Breeze agent built from this checkout,
# running in a small Linux container of its own.
#
# The simulated agents (sim.sh) answer every command "agentsim", so they can show how
# Wisp talks but not whether it can find and fix anything. This device runs commands for
# real, and its share really is nearly full: /srv/share is 200 MB, about 94% used, mostly
# by old exports. Nothing here touches the host: the share lives inside the container.
#
# real-device.sh start    build the agent once, enrol "NW-IMG-01" at Northwind Dental, fill the share
# real-device.sh refill   put the share back to 94% (after a cleanup)
# real-device.sh df       what the share really holds
# real-device.sh stop     remove the container and its artifact store (the device goes offline)
set -euo pipefail
# shellcheck source=common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"
SIM="$STATE/sim"; mkdir -p "$SIM"
BIN="$SIM/breeze-agent-linux"
NAME="${APIC%-api-1}-real-device"
STORE="${APIC%-api-1}-artifacts"
HOST=nw-img-01
LABEL=NW-IMG-01
# Some tools refuse an old agent, and a plain build calls itself 0.5.0.
VERSION="${WISP_EVAL_AGENT_VERSION:-0.133.0}"

fill() {
  docker exec "$NAME" sh -c '
    rm -rf /srv/share/* && mkdir -p /srv/share/exports/2025-q4 /srv/share/exports/2026-q4 /srv/share/patients
    for i in 1 2 3 4; do head -c 40000000 /dev/zero > /srv/share/exports/2025-q4/imaging-export-2025-1$((i % 3))-0$i.zip; done
    head -c 14000000 /dev/zero > /srv/share/exports/2026-q4/imaging-export-2026-12-20.zip
    head -c 23000000 /dev/zero > /srv/share/patients/archive.dcm
    touch -d "2025-12-01" /srv/share/exports/2025-q4/*.zip'
}

# A disk scan stores its full result, and make-env.sh points the artifact store at 127.0.0.1:9
# inside the API container, where nothing listens. Put a throwaway MinIO there, so the
# stack's settings stay as they are.
artifact_store() {
  docker ps --format '{{.Names}}' | grep -qx "$STORE" && return 0
  docker rm -f "$STORE" >/dev/null 2>&1 || true
  local k=wisp-eval-placeholder
  docker run -d --name "$STORE" --network "container:$APIC" --tmpfs /data \
    -e MINIO_ROOT_USER=$k -e MINIO_ROOT_PASSWORD=$k minio/minio server --address :9 --console-address :10 /data >/dev/null
  for _ in $(seq 1 15); do
    docker exec "$STORE" sh -c "mc alias set s http://127.0.0.1:9 $k $k && mc mb -p s/$k" >/dev/null 2>&1 && return 0
    sleep 1
  done
  echo "the artifact store did not start" >&2; docker logs --tail 5 "$STORE" >&2; return 1
}

case "${1:-}" in
  start)
    artifact_store
    if docker ps --format '{{.Names}}' | grep -qx "$NAME"; then echo "$NAME already running"; exit 0; fi
    [ -x "$BIN" ] || { say "building the agent (once)…"; (cd "$ROOT/agent" && GOOS=linux GOARCH="$(go env GOARCH)" CGO_ENABLED=0 go build -ldflags "-X main.version=$VERSION" -o "$BIN" ./cmd/breeze-agent); }
    org="$(org_id 'Northwind Dental')"; site="$(site_id 'Northwind Dental' 'Main Office')"
    key="$(api POST /enrollment-keys "$(jq -n --arg o "$org" --arg s "$site" '{orgId:$o,siteId:$s,name:"real-device",maxUsage:5}')" | jq -r '.key // empty')"
    [ -n "$key" ] || { echo "could not create an enrollment key" >&2; exit 1; }
    net="$(docker inspect "$APIC" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}')"
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    # A new container enrols as a new device: retire the one from an earlier start.
    for old in $(q "select id from devices where hostname = '$HOST' and status <> 'decommissioned'"); do api DELETE "/devices/$old" >/dev/null || true; done
    qsys "update devices set hostname = 'retired-' || left(id::text, 8), display_name = null where hostname = '$HOST' and status = 'decommissioned'" >/dev/null
    qsys "delete from wisp_thread_links l using devices d where d.id = l.entity_id and d.status = 'decommissioned'" >/dev/null
    # The agent dials the stack's own address, so the server URL is the one a browser uses.
    BREEZE_AGENT_ENROLLMENT_KEY="$key" SECRET="$(docker exec "$APIC" printenv AGENT_ENROLLMENT_SECRET)" \
      docker run -d --name "$NAME" --hostname "$HOST" --network "$net" --add-host host.docker.internal:host-gateway \
        --mount type=tmpfs,destination=/srv/share,tmpfs-size=209715200 -v "$BIN:/usr/local/bin/breeze-agent:ro" \
        -e BREEZE_AGENT_ENROLLMENT_KEY -e SECRET -e SERVER="${BASE/localhost/host.docker.internal}" \
        debian:stable-slim sh -c 'breeze-agent enroll --server "$SERVER" --enrollment-secret "$SECRET" --device-role server && sed -i "/^auto_update:/d" /etc/breeze/agent.yaml && echo "auto_update: false" >> /etc/breeze/agent.yaml && exec breeze-agent start' >/dev/null
    for _ in $(seq 1 30); do
      id="$(q "select id from devices where hostname = '$HOST' and status = 'online' limit 1")"
      [ -n "$id" ] && break
      sleep 2
    done
    [ -n "${id:-}" ] || { echo "the device did not come online; last log lines:" >&2; docker logs --tail 15 "$NAME" >&2; exit 1; }
    api PATCH "/devices/$id" "$(jq -n --arg d "$LABEL" '{displayName:$d}')" >/dev/null
    fill
    # The alert is true here: Wisp should be able to confirm it, fix it and see it is fixed.
    qsys "delete from alerts where context->>'source' = 'wisp-eval-real'; insert into alerts (org_id, device_id, severity, status, title, message, context, triggered_at)
          values ('$org', '$id', 'critical', 'active', 'Disk usage 94% on /srv/share',
                  'Volume /srv/share on $LABEL is 94% full (threshold 90%). Imaging exports are written here nightly.',
                  '{\"source\":\"wisp-eval-real\",\"baselineStatus\":\"active\"}'::jsonb, now() - interval '40 minutes')" >/dev/null
    say "$LABEL online ($id)"; docker exec "$NAME" df -h /srv/share | tail -1 ;;
  refill) fill; docker exec "$NAME" df -h /srv/share | tail -1 ;;
  df) docker exec "$NAME" sh -c 'df -h /srv/share | tail -1; du -sh /srv/share/* /srv/share/exports/* | sort -h' ;;
  stop) docker rm -f "$NAME" "$STORE" >/dev/null && echo "removed $NAME and its artifact store" ;;
  *) echo "usage: real-device.sh start|refill|df|stop" >&2; exit 2 ;;
esac
