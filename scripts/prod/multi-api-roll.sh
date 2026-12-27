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
DOWN=                # the slot this run has stopped, or is replacing
WHY=                 # why the socket counts could not be read

# The session is gone. Bash keeps the text it could not write and would hand it
# to the next $(...): send it nowhere.
gone() { exec >/dev/null 2>&1; echo; }
say() { printf '%s\n' "$*" 2>/dev/null || gone; }
stop() { say "STOP: $*"; exit 1; }
now() { date +%s; }

dc() { docker compose "$@" </dev/null; }

# The value of $1: from the environment, as Compose reads it first, else the
# last such line of .env, in the forms Compose takes (`A=1`, `export A=1`,
# `A: 1`). The file is read as data; nothing in it runs.
setting() {
  if [ -n "${!1:-}" ]; then printf '%s' "${!1}"; return; fi
  [ -r .env ] || return 0
  tr -d '\r' < .env | sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*[=:][[:space:]]*//p" | tail -n 1 \
    | sed -e "s/^\"\([^\"]*\)\".*/\1/;t" -e "s/^'\([^']*\)'.*/\1/;t" -e 's/[[:space:]]#.*//' -e 's/[[:space:]]*$//'
}

svc() { if [ "$1" = api-1 ]; then echo api; else echo "$1"; fi; }

serving() { [ "$(dc exec -T "$(svc "$1")" wget -qO- http://127.0.0.1:3001/health/serving 2>/dev/null)" = '{"status":"ok"}' ]; }

api_drain() { # <slot> <arguments of api-drain>
  local s; s=$(svc "$1"); shift
  dc exec -T "$s" node dist/scripts/api-drain.cjs "$@" 2>&1
}

# "<state> <image id>" of the container of slot $1, "none" without one. Fails when docker does.
container() {
  local ids
  ids=$(dc ps -a -q "$(svc "$1")") || return 1
  if [ -z "$ids" ]; then echo none; else docker inspect -f '{{.State.Status}} {{.Image}}' "${ids%%$'\n'*}"; fi
}

# Slot $1 holds no agents: it does not run, or its process answers nothing (it
# cannot start). A docker that gives no answer is not that: stop.
dead() {
  local state try
  for try in 1 2 3; do
    state=$(container "$1") || stop "docker says nothing about $1"
    [ "${state%% *}" = running ] || return 0
    serving "$1" && return 1
    api_drain "$1" status > "$TMP/status"
    grep -q '"state"' "$TMP/status" && return 1
    # The tool ran, and the process did not answer it. (Without a token nothing can be drained.)
    grep -q -e '^\[api-drain\] failed' -e '^BREEZE_API_DRAIN_TOKEN' "$TMP/status" && return 0
    [ "$try" = 3 ] || sleep 5 # it may have restarted just now
  done
  stop "cannot tell whether $1 holds agents: $(tail -n 1 "$TMP/status")"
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

undrain_by_hand() { echo "cd $PWD && COMPOSE_FILE=$COMPOSE_FILE docker compose exec -T $(svc "$1") node dist/scripts/api-drain.cjs cancel"; }

cancel() {
  local try=0 done=''
  # A drain call still on its way would land after the cancel: wait for its answer.
  until [ -z "$BUSY" ] || [ -e "$TMP/rc" ] || grep -q '^{' "$TMP/out" || [ "$try" -ge 10 ]; do sleep 1; try=$((try + 1)); done
  # Ten tries: a process that is being replaced takes a while to serve.
  for ((try = 0; try < 10; try++)); do
    # A shedding process serves all the time: only the tool's answer shows the cancel.
    api_drain "$1" cancel > "$TMP/cancel" && done=1
    sleep 3
    if [ -n "$done" ] && serving "$1"; then say "cancelled: $1 serves again"; return 0; fi
  done
  say "WARNING: ${done:+the cancel went through, but }$1 ${done:+does not serve}${done:-did not take the cancel}: $(tail -n 1 "$TMP/cancel" | cut -c 1-300)"
  say "Look at its log. If it is still drained: $(undrain_by_hand "$1")"
}

# shellcheck disable=SC2317,SC2329  # runs from the trap
cleanup() {
  local rc=$?
  trap '' HUP INT TERM PIPE
  [ -z "$BUSY" ] || cancel "$BUSY" 2>/dev/null
  [ -z "$DOWN" ] || serving "$DOWN" || say "WARNING: $DOWN is stopped or was not replaced. The same command again starts it on the target image."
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

LOOK="Look at its log. To go back, set the previous version in .env and run roll again"

roll_slot() {
  local s=$1 v target have flags=()
  v=$(svc "$s")
  target=$(target_image "$v") || stop "the target image of $v is not here"
  have=$(container "$s") || stop "docker says nothing about $s"
  if [ "$have" = "running $target" ] && [ -z "$RECREATE" ]; then
    say "$s already runs the target image: skipped"
    # An earlier run may have left it drained.
    serving "$s" || cancel "$s"
    wait_serving "$s" || stop "$s runs the target image but does not serve. $LOOK"
    return
  fi
  say "== $s"
  if dead "$s"; then
    say "$s does not run, or answers nothing: it holds no agents to drain"
  else
    others_serve "$s"
    if [ -z "$NO_DRAIN" ]; then
      drain "$s"
    else
      DOWN=$s
      dc stop "$v" || stop "$s did not stop"
    fi
  fi
  DOWN=$s
  [ -z "$RECREATE" ] || flags=(--force-recreate)
  dc up -d --no-deps ${flags[@]+"${flags[@]}"} "$v" || stop "$s was not replaced"
  DOWN=
  have=$(container "$s")
  [ "${have#* }" = "$target" ] || stop "$s does not run the target image"
  BUSY= # a new process: nothing of it is drained
  wait_serving "$s" || stop "$s runs the target image but did not serve within $((SERVE_TIMEOUT / 60)) minutes. $LOOK"
  sleep 12 # one refresh of the live-instance registry, which the next drain reads
}

# Reads "slot sockets" lines into $TMP/counts, and SUM. Fails when a process gives no count.
read_counts() {
  local s n
  SUM=0
  : > "$TMP/counts"
  for s in $SLOTS; do
    api_drain "$s" status > "$TMP/status"
    n=$(sed -n 's/.*"sockets":\([0-9]*\).*/\1/p' "$TMP/status" | head -n 1)
    [ -n "$n" ] || { WHY="$s gives no socket count: $(tail -n 1 "$TMP/status")"; return 1; }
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
        [ -z "$1" ] || say "NOTE: $(($1 - SUM)) of $1 agents are not back, and no more are coming: going on without them"
        return 0
      fi
    else
      case $WHY in *BREEZE_API_DRAIN_TOKEN*) stop "$WHY" ;; esac
      say "$WHY"
      ref=
    fi
    [ "$(now)" -lt "$end" ] || return 1
    sleep 10
  done
}

roll() {
  local s first fleet='' ai order='' last='' services others=()
  ai=$(setting BREEZE_AI_SLOT)
  first=${SLOTS%%$'\n'*}
  ai=${ai:-$first}
  grep -qxF -- "$ai" <<< "$SLOTS" || stop "BREEZE_AI_SLOT ($ai) is not in BREEZE_API_SLOTS"
  services=$(dc config --services) || stop "Compose cannot read the configuration"
  for s in worker web portal; do
    if grep -qx "$s" <<< "$services"; then others+=("$s"); fi
  done
  if [ -z "$NO_PULL" ]; then
    dc pull api ${others[@]+"${others[@]}"} || stop "the pull failed; nothing changed"
  fi
  for s in $SLOTS; do target_image "$(svc "$s")" >/dev/null || stop "Compose has no service, or no image here, for $s; nothing was replaced"; done
  if read_counts; then fleet=$SUM; fi
  # A dead slot goes first: it holds no agents, and the drain of every other
  # slot waits for it to serve. The AI slot goes last.
  for s in $(grep -vxF -- "$ai" <<< "$SLOTS") "$ai"; do
    if dead "$s"; then order="$order $s"; else last="$last $s"; fi
  done
  for s in $order $last; do roll_slot "$s"; done
  if [ "${#others[@]}" -gt 0 ]; then
    say "== ${others[*]} (this restarts them)"
    dc up -d --no-deps "${others[@]}" || stop "${others[*]}: not all of them were replaced"
  fi
  say "Done: every API process serves on the target image."
  if read_counts; then
    say "agent sockets now: $(tr '\n' ' ' < "$TMP/counts")"
    say "Next: rebalance${fleet:+ --fleet $fleet}"
  else
    say "$WHY"
  fi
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
  settle "$SUM" || say "the socket counts did not settle yet; look again later"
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
  COMPOSE_PROFILES=$(setting COMPOSE_PROFILES)
  SLOTS=$(setting BREEZE_API_SLOTS)
  SLOTS=$(tr -s ', \t' '\n' <<< "${SLOTS:-api-1,api-2}" | grep .)
  if grep -qvE '^[a-z0-9-]+$' <<< "$SLOTS"; then stop "BREEZE_API_SLOTS is not a list of slots"; fi
  [ "$(wc -l <<< "$SLOTS")" -ge 2 ] || stop "one API process: there is no other one to take its agents"

  # api-3 and api-4 are behind profiles of their own names.
  export COMPOSE_PROFILES="$COMPOSE_PROFILES,${SLOTS//$'\n'/,}"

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
