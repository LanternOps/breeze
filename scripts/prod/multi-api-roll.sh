#!/usr/bin/env bash
# Roll the API processes of a multi-API stack (deploy/docker-compose.multi-api.yml)
# onto the image .env names, one at a time, or even out their agent sockets.
# The runbook is docs/agents/merge-and-deploy.md, "Several API processes".
#
#   multi-api-roll.sh roll [--no-drain] [--recreate] [--no-pull]
#   multi-api-roll.sh rebalance [--fleet N]
#
# Run it in the directory that holds docker-compose.yml and .env. From a
# checkout, over ssh:
#
#   ssh <host> 'cd /opt/breeze && bash -s -- roll' < scripts/prod/multi-api-roll.sh
#
# roll       drain, replace and wait for each slot, the AI slot last, then
#            recreate worker, web and portal. A slot whose container already
#            runs the target image is skipped, so after a stop run it again.
#   --no-drain   stop each process instead: its agents reconnect at once
#   --recreate   also roll a slot on the same image (a change of .env only)
#   --no-pull    the images are already here
# rebalance  wait until the agents are back, then shed from the fuller slots.
#   --fleet N    the agents to wait for (`roll` prints the number)
#
# Every exit cancels a drain or shed that this run started. A killed host
# session (SIGKILL) cannot: the BreezeApiProcessLeftDrained alert covers that.
set -uo pipefail

RETRIES=5            # more tries after a refusal for load, 30 s apart
SERVE_TIMEOUT=600    # seconds for a replaced process to serve
SETTLE_TIMEOUT=600   # seconds for the socket counts to settle

TMP=
BUSY=                # the slot whose drain or shed this run has to cancel

# The session is gone. Bash keeps the text it could not write and would hand it
# to the next $(...): send it nowhere.
gone() { exec >/dev/null 2>&1; echo; }
say() { printf '%s\n' "$*" 2>/dev/null || gone; }
stop() { say "STOP: $*"; exit 1; }
now() { date +%s; }

dc() { docker compose "$@" </dev/null; }

# The value of $1: from the environment, as Compose reads it first, else the
# last such line of .env. The file is read as data; nothing in it runs.
setting() {
  if [ -n "${!1:-}" ]; then printf '%s' "${!1}"; return; fi
  [ -r .env ] || return 0
  tr -d '\r' < .env | sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" | tail -n 1 \
    | sed -e "s/^\"\([^\"]*\)\".*/\1/;t" -e "s/^'\([^']*\)'.*/\1/;t" -e 's/[[:space:]]#.*//' -e 's/[[:space:]]*$//'
}

svc() { if [ "$1" = api-1 ]; then echo api; else echo "$1"; fi; }

serving() { [ "$(dc exec -T "$(svc "$1")" wget -qO- http://127.0.0.1:3001/health/serving 2>/dev/null)" = '{"status":"ok"}' ]; }

api_drain() { # <slot> <arguments of api-drain>
  local s; s=$(svc "$1"); shift
  dc exec -T "$s" node dist/scripts/api-drain.cjs "$@" 2>&1
}

# Runs `api-drain` for slot $1 with its output on the screen and in $TMP/out.
# In the background, so a signal reaches this script at once, not when the
# drain ends minutes later.
watched() {
  BUSY=$1
  : > "$TMP/out"; rm -f "$TMP/rc"
  { api_drain "$@"; echo $? > "$TMP/rc"; } | tee "$TMP/out" &
  wait $!
  return "$(cat "$TMP/rc" 2>/dev/null || echo 1)"
}

undrain_by_hand() { echo "COMPOSE_FILE=$COMPOSE_FILE docker compose exec -T $(svc "$1") node dist/scripts/api-drain.cjs cancel"; }

cancel() {
  local try=0
  # A drain call still on its way would land after the cancel: wait for its answer.
  until [ -z "$BUSY" ] || [ -s "$TMP/out" ] || [ "$try" -ge 10 ]; do sleep 1; try=$((try + 1)); done
  # Ten tries: a process that is being replaced takes a while to serve.
  for ((try = 0; try < 10; try++)); do
    api_drain "$1" cancel >/dev/null
    sleep 3
    if serving "$1"; then say "cancelled: $1 serves again"; return 0; fi
  done
  say "WARNING: $1 does not serve. If it is drained: $(undrain_by_hand "$1")"
}

# shellcheck disable=SC2317,SC2329  # runs from the trap
cleanup() {
  local rc=$?
  trap '' HUP INT TERM PIPE
  [ -z "$BUSY" ] || cancel "$BUSY" 2>/dev/null
  [ -z "$TMP" ] || rm -rf "$TMP"
  exit "$rc"
}

others_serve() { # every slot but $1 (none: every slot)
  local o
  for o in $SLOTS; do
    [ "$o" = "${1:-}" ] || serving "$o" || stop "$o is not serving. If an earlier run left it drained: $(undrain_by_hand "$o")"
  done
}

wait_serving() {
  local end=$(($(now) + SERVE_TIMEOUT))
  until serving "$1"; do
    [ "$(now)" -lt "$end" ] || return 1
    sleep 5
  done
}

target_image() { # the image id that the configuration names for service $1
  local ref
  ref=$(dc config | awk -v s="  $1:" '/^services:$/ {on = 1; next} /^[^ ]/ {on = 0} on && /^  [^ ]/ {hit = ($0 == s)} on && hit && /^    image: / {print $2; exit}')
  [ -n "$ref" ] && docker image inspect -f '{{.Id}}' "$ref"
}

running_image() { # the image id that service $1 runs; nothing when it is not running
  local cid
  cid=$(dc ps -q "$1") && [ -n "$cid" ] && docker inspect -f '{{.Image}}' "$cid"
}

drain() {
  local try=0
  until watched "$1" drain --wait; do
    # A refusal changed nothing. These two pass by themselves: the others are
    # still taking the agents of the last drain.
    if grep -Eq '"error":"(survivors_overloaded|survivor_load_unknown)"' "$TMP/out"; then
      BUSY=
      [ "$try" -lt "$RETRIES" ] || stop "the other processes still shed load after $RETRIES more tries. $1 was not replaced. Wait for a quieter time, add capacity, or use --no-drain"
      try=$((try + 1))
      say "$1: the other processes are loaded; try $try of $RETRIES in 30 s"
      sleep 30
      continue
    fi
    # A drain that stopped at its hold bound serves again by itself.
    if serving "$1"; then BUSY=; fi
    stop "the drain of $1 did not finish, and $1 was not replaced. If the others cannot carry its agents, add capacity or use --no-drain"
  done
}

roll_slot() {
  local s=$1 v target running flags=()
  v=$(svc "$s")
  target=$(target_image "$v") || stop "the target image of $v is not here"
  running=$(running_image "$v")
  if [ "$running" = "$target" ] && [ -z "$RECREATE" ]; then
    say "$s already runs the target image: skipped"
    # An earlier run may have left it drained.
    serving "$s" || cancel "$s"
    wait_serving "$s" || stop "$s runs the target image but does not serve"
    return
  fi
  others_serve "$s"
  say "== $s"
  if [ -z "$running" ]; then
    say "$s is not running: nothing to drain"
  elif [ -n "$NO_DRAIN" ]; then
    dc stop "$v" || stop "$s did not stop"
  elif ! serving "$s" && ! api_drain "$s" status >/dev/null; then
    say "$s answers nothing: nothing to drain"
  else
    drain "$s"
  fi
  [ -z "$RECREATE" ] || flags=(--force-recreate)
  dc up -d --no-deps ${flags[@]+"${flags[@]}"} "$v" || stop "$s was not replaced"
  wait_serving "$s" || stop "$s did not come back serving within $((SERVE_TIMEOUT / 60)) minutes"
  [ "$(running_image "$v")" = "$target" ] || stop "$s does not run the target image"
  BUSY=
  sleep 12 # one refresh of the live-instance registry, which the next drain reads
}

# Reads "slot sockets" lines into $TMP/counts, and SUM. Fails when a process gives no count.
read_counts() {
  local s n
  SUM=0
  : > "$TMP/counts"
  for s in $SLOTS; do
    n=$(api_drain "$s" status | sed -n 's/.*"sockets":\([0-9]*\).*/\1/p' | head -n 1)
    [ -n "$n" ] || return 1
    echo "$s $n" >> "$TMP/counts"
    SUM=$((SUM + n))
  done
}

# Until the sum of the counts reaches the fleet ($1, when given), or stays within 1 % for 30 s.
settle() {
  local end=$(($(now) + SETTLE_TIMEOUT)) ref='' since=0 off
  while :; do
    if read_counts; then
      say "agent sockets: $SUM${1:+ of $1} ($(tr '\n' ' ' < "$TMP/counts"))"
      if [ -n "$1" ] && [ "$SUM" -ge "$1" ]; then return 0; fi
      off=$((SUM - ${ref:-0}))
      if [ -z "$ref" ] || [ "${off#-}" -gt $((SUM / 100)) ]; then
        ref=$SUM since=$(now)
      elif [ $(($(now) - since)) -ge 30 ]; then
        return 0
      fi
    else
      say "a process gives no socket count"
      ref=
    fi
    [ "$(now)" -lt "$end" ] || return 1
    sleep 10
  done
}

roll() {
  local s first fleet='' ai order services others=()
  ai=$(setting BREEZE_AI_SLOT)
  first=${SLOTS%%$'\n'*}
  ai=${ai:-$first}
  grep -qxF -- "$ai" <<< "$SLOTS" || stop "BREEZE_AI_SLOT ($ai) is not in BREEZE_API_SLOTS"
  order="$(grep -vxF -- "$ai" <<< "$SLOTS") $ai"
  services=$(dc config --services) || stop "Compose cannot read the configuration"
  for s in worker web portal; do
    if grep -qx "$s" <<< "$services"; then others+=("$s"); fi
  done
  if [ -z "$NO_PULL" ]; then
    dc pull api ${others[@]+"${others[@]}"} || stop "the pull failed; nothing changed"
  fi
  if read_counts; then fleet=$SUM; fi
  for s in $order; do roll_slot "$s"; done
  if [ "${#others[@]}" -gt 0 ]; then
    say "== ${others[*]} (this restarts them)"
    dc up -d --no-deps "${others[@]}" || stop "${others[*]}: not all of them were replaced"
  fi
  say "Done. The slot replaced last holds few agents. Next: rebalance${fleet:+ --fleet $fleet}"
}

rebalance() {
  local s n min
  others_serve
  settle "$FLEET" || stop "the socket counts did not settle within $((SETTLE_TIMEOUT / 60)) minutes; nothing was shed"
  cp "$TMP/counts" "$TMP/plan"
  min=$(awk '{print $2}' "$TMP/plan" | sort -n | head -n 1)
  # Every closed agent redials by round robin, so each slot, the shedding one
  # included, gets 1/N of all the closes. `count - min` from every slot is the
  # least that leaves them equal.
  while read -r s n <&3; do
    [ "$n" -gt "$min" ] || continue
    say "== shed $((n - min)) of $n from $s"
    watched "$s" shed "$((n - min))" --wait || stop "the shed of $s stopped short. Run rebalance again when the processes are quiet"
    BUSY=
  done 3< "$TMP/plan"
  settle "$SUM" || say "the agents are still coming back"
}

main() {
  local cmd=${1:-} arg
  NO_DRAIN='' RECREATE='' NO_PULL='' FLEET=''
  [ $# -eq 0 ] || shift
  while [ $# -gt 0 ]; do
    arg=$1; shift
    case "$cmd $arg" in
      'roll --no-drain') NO_DRAIN=1 ;;
      'roll --recreate') RECREATE=1 ;;
      'roll --no-pull') NO_PULL=1 ;;
      'rebalance --fleet') FLEET=${1:-}; [[ $FLEET =~ ^[0-9]+$ ]] || stop "--fleet needs a number"; shift ;;
      *) stop "unknown: $arg" ;;
    esac
  done
  case $cmd in roll | rebalance) ;; *) stop "usage: roll [--no-drain] [--recreate] [--no-pull] | rebalance [--fleet N]" ;; esac

  COMPOSE_FILE=$(setting COMPOSE_FILE)
  export COMPOSE_FILE=${COMPOSE_FILE:-docker-compose.yml:deploy/docker-compose.multi-api.yml}
  SLOTS=$(setting BREEZE_API_SLOTS)
  SLOTS=$(tr -s ', \t' '\n' <<< "${SLOTS:-api-1,api-2}" | grep .)
  if grep -qvE '^[a-z0-9-]+$' <<< "$SLOTS"; then stop "BREEZE_API_SLOTS is not a list of slots"; fi
  [ "$(wc -l <<< "$SLOTS")" -ge 2 ] || stop "one API process: there is no other one to take its agents"

  TMP=$(mktemp -d) || stop "no temporary directory"
  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'gone; exit 141' PIPE
  if [ "$cmd" = roll ]; then roll; else rebalance; fi
}

# One line, so that a script on standard input is read to its end before main runs.
main "$@" </dev/null; exit
