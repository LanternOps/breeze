#!/usr/bin/env bash
# Roll the API processes of a multi-API stack (deploy/docker-compose.multi-api.yml)
# onto the images and settings of .env, one at a time, or even out their agent
# sockets. The runbook is docs/agents/merge-and-deploy.md, "Several API processes".
#
#   multi-api-roll.sh roll [--no-drain] [--no-pull]
#   multi-api-roll.sh rebalance [--fleet N]
#
# Run it in the directory that holds docker-compose.yml and .env. From a
# checkout, over ssh:
#
#   ssh <host> 'cd /opt/breeze && bash -s -- roll' < scripts/prod/multi-api-roll.sh
#
# roll       drain, replace and wait for each slot, the AI slot last, then
#            recreate worker, web and portal. Before the first replacement it
#            moves the volume of agent binaries to the same release. A slot that
#            needs no change is skipped, so after a stop run it again.
#   --no-drain   stop each process instead: its agents reconnect at once
#   --no-pull    the images are already here
# rebalance  wait until the agents are back, then shed from the fuller slots.
#   --fleet N    the agents to wait for (`roll` prints the number)
#
# On every exit this run cancels its drain or shed, and starts a slot that it
# has stopped. SIGKILL and a host that goes down leave no time for that: the
# alerts BreezeApiProcessLeftDrained and APIServiceDown see those.
set -uo pipefail

RETRIES=5            # more tries after a refusal for load, 30 s apart
SERVE_TIMEOUT=600    # seconds for a replaced process to serve
SETTLE_TIMEOUT=600   # seconds for the socket counts to settle
LOCKFILE=.multi-api-roll.lock
# Seconds without a word from a running drain or shed, which reports every 2 s.
SILENCE=${MULTI_API_ROLL_SILENCE:-60}

TMP=
LOCKED=
BUSY=                # the slot whose drain or shed this run has to cancel
CHILD=               # the process of that drain or shed
DOWN=                # the slot this run has stopped, or is replacing
OLD=                 # its container before that
ROLLING=             # some slots may be on the target release and others not
BINARIES=            # the target image of binaries-init; empty without that service
MOVED=               # this run has begun to move the binaries volume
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

# --- What the configuration says ---

# "<service> <image>" and, for an API process, "<service> <image> <slot>".
read_config() {
  dc config | awk '
    function flush() { if (s != "" && image != "") print s, image, slot; s = image = slot = "" }
    /^services:$/ {on = 1; next}
    /^[^ ]/ {if (on) flush(); on = 0}
    on && /^  [^ ].*:$/ {flush(); s = substr($1, 1, length($1) - 1)}
    on && /^    image: / {image = $2}
    on && /^      BREEZE_INSTANCE_SLOT: / {slot = $2}' > "$TMP/config"
}

svc() { awk -v s="$1" '$3 == s {print $1; exit}' "$TMP/config"; }
# The id of the image that the configuration names for service $1. Ids, not
# names: a tag can move.
target() { docker image inspect -f '{{.Id}}' "$(awk -v s="$1" '$1 == s {print $2; exit}' "$TMP/config")" 2>/dev/null; }

# The list in .env and the API processes of the configuration are the same.
check_slots() {
  local wrong
  wrong=$(sort <<< "$SLOTS" | uniq -d | tr '\n' ' ')
  [ -z "$wrong" ] || stop "named twice in BREEZE_API_SLOTS: $wrong"
  read_config || stop "Compose cannot read the configuration"
  wrong=$(awk 'NR == FNR {have[$3] = 1; next} !($1 in have)' "$TMP/config" - <<< "$SLOTS" | tr '\n' ' ')
  [ -z "$wrong" ] || stop "in BREEZE_API_SLOTS, but the Compose configuration has no such API process: $wrong"
  wrong=$(awk 'NR == FNR {listed[$1] = 1; next} $3 != "" && !($3 in listed) {print $3}' - "$TMP/config" <<< "$SLOTS" | tr '\n' ' ')
  [ -z "$wrong" ] || stop "an API process of the Compose configuration that is not in BREEZE_API_SLOTS: $wrong"
}

# --- What runs. Every call has a time limit: a process can accept and never answer. ---

serving() { [ "$(dc exec -T "$(svc "$1")" wget -T 5 -qO- http://127.0.0.1:3001/health/serving 2>/dev/null)" = '{"status":"ok"}' ]; }

api_drain() { dc exec -T "$(svc "$1")" timeout 20 node dist/scripts/api-drain.cjs "$2" 2>&1; }

# The container of service $1: the one that runs, else one that has. A
# `docker compose up` killed in the middle leaves a second one, only created.
container_id() {
  local ids id state found=''
  ids=$(dc ps -a -q "$1") || return 1
  for id in $ids; do
    state=$(docker inspect -f '{{.State.Status}}' "$id") || return 1
    [ "$state" = created ] || found=$id
    [ "$state" != running ] || break
  done
  echo "$found"
}

# "<state> <image id>" of that container, "none" without one; "exited:<code>
# <image id>" when it has ended. Fails when docker does.
container() {
  local id
  id=$(container_id "$1") || return 1
  if [ -z "$id" ]; then echo none; return; fi
  docker inspect -f '{{.State.Status}}{{if eq .State.Status "exited"}}:{{.State.ExitCode}}{{end}} {{.Image}}' "$id"
}

# Slot $1 holds no agents: it does not run, or its process answers nothing (it
# cannot start). A docker that gives no answer is not that: stop.
dead() {
  local state try
  for try in 1 2 3; do
    state=$(container "$(svc "$1")") || stop "docker says nothing about $1"
    [ "${state%% *}" = running ] || return 0
    serving "$1" && return 1
    api_drain "$1" status > "$TMP/status"
    grep -q '"state"' "$TMP/status" && return 1
    # The tool ran, and the process did not answer it. (Without a token nothing can be drained.)
    grep -q -e '^\[api-drain\] failed' -e '^BREEZE_API_DRAIN_TOKEN' "$TMP/status" && return 0
    [ "$try" = 3 ] || sleep 5 # it may have restarted just now
  done
  stop "cannot tell whether $1 holds agents: it hangs, or docker does not reach it. If it hangs: docker stop it, and run this again. $(tail -n 1 "$TMP/status")"
}

# Would Compose recreate service $1? Asked as a dry run: it compares image and
# configuration as the real `up` will. Its config-hash label cannot be compared
# from outside: on Compose 2.24, `up --no-deps` writes another one.
outdated() {
  local plan
  [ "$(container "$1")" = "running $(target "$1")" ] || return 0
  plan=$(dc up -d --no-deps --pull never --dry-run "$1" 2>&1)
  case $plan in *Recreate*) return 0 ;; *Running*) return 1 ;; esac
  say "WARNING: this Compose does not say whether the configuration of $1 changed. Only its image was compared"
  return 1
}

wait_serving() {
  local end=$(($(now) + SERVE_TIMEOUT))
  until serving "$1"; do
    [ "$(now)" -lt "$end" ] || return 1
    sleep 5
  done
}

others_serve() { # every slot but $1 (none: every slot)
  local o
  for o in $SLOTS; do
    [ "$o" = "${1:-}" ] || serving "$o" || stop "$o is not serving. If an earlier run left it drained: $(undrain_by_hand "$o")"
  done
}

# --- One drain or shed ---

# A wait that no signal has to wait for, and that needs no process.
nap() { [ -p "$TMP/never" ] && { read -r -t 1 _ <> "$TMP/never" || :; }; }

# Ends process $1 when $TMP/out has not grown for $SILENCE seconds.
watchdog() {
  local size last='' since=$SECONDS
  while nap && kill -0 "$1" 2>/dev/null; do
    size=$(wc -c < "$TMP/out")
    if [ "$size" != "$last" ]; then last=$size since=$SECONDS; fi
    if [ $((SECONDS - since)) -ge "$SILENCE" ]; then
      : > "$TMP/silent"
      kill "$1"
      return
    fi
  done
}

# Runs `api-drain $2...` for slot $1 with its output on the screen and in
# $TMP/out. In the background, so a signal reaches this script at once, not
# when the drain ends minutes later.
watched() {
  local reader dog rc slot=$1
  BUSY=$slot
  shift
  rm -f "$TMP/silent"
  : > "$TMP/out"
  tee "$TMP/out" < "$TMP/pipe" &
  reader=$!
  docker compose exec -T "$(svc "$slot")" node dist/scripts/api-drain.cjs "$@" </dev/null > "$TMP/pipe" 2>&1 &
  CHILD=$!
  watchdog "$CHILD" &
  dog=$!
  { wait "$CHILD"; rc=$?; kill "$dog"; wait "$dog"; } 2>/dev/null
  wait "$reader"
  [ ! -e "$TMP/silent" ] || say "$slot has said nothing for $SILENCE s"
  return "$rc"
}

undrain_by_hand() { echo "cd $PWD && COMPOSE_FILE=$COMPOSE_FILE docker compose exec -T $(svc "$1") node dist/scripts/api-drain.cjs cancel"; }

cancel() {
  local try=0 done='' end
  # A drain call still on its way would land after the cancel: wait for its answer.
  until ! kill -0 "$CHILD" 2>/dev/null || grep -q '^{' "$TMP/out" || [ "$try" -ge 10 ]; do nap; try=$((try + 1)); done
  end=$(($(now) + 60))
  while :; do
    # A shedding process serves all the time: only the tool's answer shows the cancel.
    api_drain "$1" cancel > "$TMP/cancel" && done=1
    # It is being replaced: bring_back takes it from here.
    if [ -z "$done" ] && [ -n "$DOWN" ]; then return 1; fi
    sleep 3
    if [ -n "$done" ] && serving "$1"; then say "cancelled: $1 serves again"; return 0; fi
    [ "$(now)" -lt "$end" ] || break
  done
  say "WARNING: ${done:+the cancel went through, but }$1 ${done:+does not serve}${done:-did not take the cancel}: $(tail -n 1 "$TMP/cancel" | cut -c 1-300)"
  say "Look at its log. If it is still drained: $(undrain_by_hand "$1")"
  return 1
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

# --- Replacing ---

# The volume of agent binaries is at the target release: the last binaries-init ran that image to its end.
volume_moved() { [ -z "$BINARIES" ] || [ "$(container binaries-init)" = "exited:0 $BINARIES" ]; }

# A new API process can refuse to start over the binaries of another release,
# and so can an old one (services/binarySync.ts). So the volume moves as late as
# it can: when a slot is out of service and about to be replaced.
move_volume() {
  local end
  volume_moved && return 0
  MOVED=1
  say "binaries-init: the volume of agent binaries moves to the target release"
  dc up -d --no-deps --pull never --force-recreate binaries-init || return 1
  end=$(($(now) + SERVE_TIMEOUT))
  while [[ $(container binaries-init) != exited:* ]] && [ "$(now)" -lt "$end" ]; do sleep 2; done
  volume_moved
}

# `up` for service $1, with the further flags $2...
start_new() {
  local id
  # Of two containers, `up` can keep the second one, under its temporary name.
  for id in $(dc ps -a -q "$1"); do
    [ "$(docker inspect -f '{{.State.Status}}' "$id")" != created ] || docker rm "$id" >/dev/null || return 1
  done
  dc up -d --no-deps --pull never "${@:2}" "$1"
}

# Slot $1 was stopped, or its replacement was: start it. Before the volume has
# moved, that is the container it had; after that, only the new release starts.
# No --force-recreate here: the replacement may have gone through, and replacing it
# again would only start the boot over. (A release from before #15349 does not hear
# SIGTERM while it boots, so there it would also take the whole stop grace.)
# shellcheck disable=SC2317,SC2329  # runs from the trap
bring_back() {
  local v; v=$(svc "$1")
  if [ -z "$MOVED" ] && ! volume_moved; then
    dc stop "$v" && docker start "$OLD"
  else
    move_volume && start_new "$v"
  fi
}

LOOK="Look at its log. To go back, put the previous images and version in .env and run roll again"

roll_slot() {
  local s=$1 v now
  v=$(svc "$s")
  if ! outdated "$v"; then
    say "$s already runs the target image and configuration: skipped"
    # An earlier run may have left it drained.
    serving "$s" || cancel "$s"
    wait_serving "$s" || stop "$s runs the target image but does not serve. $LOOK"
    return
  fi
  say "== $s"
  OLD=$(container_id "$v") || stop "docker says nothing about $s"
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
  move_volume || stop "the volume of agent binaries did not move to the target release. $s was not replaced"
  DOWN=$s
  start_new "$v" --force-recreate || stop "$s was not replaced"
  DOWN='' BUSY='' # a new process: nothing of it is drained
  now=$(container "$v")
  [ "${now#* }" = "$(target "$v")" ] || stop "$s does not run the target image"
  [ "${now%% *}" = running ] || stop "$s ended right after its start (${now%% *}). $LOOK"
  wait_serving "$s" || stop "$s runs the target image but did not serve within $((SERVE_TIMEOUT / 60)) minutes. $LOOK"
  sleep 12 # one refresh of the live-instance registry, which the next drain reads
}

roll() {
  local s first fleet='' ai order='' last='' others=()
  ai=$(setting BREEZE_AI_SLOT)
  first=${SLOTS%%$'\n'*}
  ai=${ai:-$first}
  grep -qxF -- "$ai" <<< "$SLOTS" || stop "BREEZE_AI_SLOT ($ai) is not in BREEZE_API_SLOTS"
  for s in worker web portal; do
    if grep -q "^$s " "$TMP/config"; then others+=("$s"); fi
  done
  if grep -q '^binaries-init ' "$TMP/config"; then BINARIES=binaries-init; fi
  if [ -z "$NO_PULL" ]; then
    dc pull api ${BINARIES:+"$BINARIES"} ${others[@]+"${others[@]}"} || stop "the pull failed; nothing changed"
  fi
  for s in $(awk '$3 != "" {print $1}' "$TMP/config") $BINARIES ${others[@]+"${others[@]}"}; do
    target "$s" >/dev/null || stop "the image of $s is not here; nothing changed"
  done
  [ -z "$BINARIES" ] || BINARIES=$(target binaries-init)
  if read_counts; then fleet=$SUM; fi
  # A dead slot goes first: it holds no agents, and the drain of every other
  # slot waits for it to serve. The AI slot goes last.
  for s in $(grep -vxF -- "$ai" <<< "$SLOTS") "$ai"; do
    if dead "$s"; then order="$order $s"; else last="$last $s"; fi
  done
  ROLLING=1
  for s in $order $last; do roll_slot "$s"; done
  # Nothing was replaced, and an earlier run had moved the volume: a rollback.
  move_volume || stop "the volume of agent binaries did not move to the target release. Run roll again before any API process restarts"
  if [ "${#others[@]}" -gt 0 ]; then
    say "== ${others[*]} (this restarts them)"
    dc up -d --no-deps --pull never --wait --wait-timeout 300 "${others[@]}" || stop "not all of these came up: ${others[*]}. Look at their logs"
  fi
  for s in $SLOTS; do
    { [ "$(container "$(svc "$s")")" = "running $(target "$(svc "$s")")" ] && serving "$s"; } || stop "$s does not serve on the target image any more. $LOOK"
  done
  for s in ${others[@]+"${others[@]}"}; do
    [ "$(container "$s")" = "running $(target "$s")" ] || stop "$s does not run the target image"
  done
  ROLLING=
  say "Done: every API process serves on the target image${others[*]+. Also on their target images: ${others[*]}}."
  if read_counts; then
    say "agent sockets now: $(tr '\n' ' ' < "$TMP/counts")"
    say "Next: rebalance${fleet:+ --fleet $fleet}"
  else
    say "$WHY"
  fi
}

# --- Evening out ---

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

# --- Start and end of a run ---

# One run at a time in this directory. The file holds the process id of the run;
# a file whose run is gone is stale and is taken over.
lock() {
  local pid try a_run='bash.* (roll|rebalance)( |$)'
  for try in 1 2 3; do
    if (set -C; echo $$ > "$LOCKFILE") 2>/dev/null; then
      sleep 1 # two runs that found the same stale file: the later one has it
      [ "$(cat "$LOCKFILE" 2>/dev/null)" = "$$" ] || break
      LOCKED=1
      return
    fi
    pid=$(cat "$LOCKFILE" 2>/dev/null)
    # The number can belong to another program by now.
    if [ -n "$pid" ] && [[ $(ps -o command= -p "$pid" 2>/dev/null) =~ $a_run ]]; then break; fi
    rm -f "$LOCKFILE" || stop "cannot remove $PWD/$LOCKFILE"
  done
  [ -e "$LOCKFILE" ] || stop "cannot write $PWD/$LOCKFILE"
  stop "another run is at work here (process $(cat "$LOCKFILE" 2>/dev/null))"
}

# shellcheck disable=SC2317,SC2329  # runs from the trap
restore() {
  if [ -n "$BUSY" ] && cancel "$BUSY"; then DOWN=; fi
  # A stop that was on its way arrives, though nobody waits for it any more.
  [ -z "$DOWN" ] || sleep 2
  if [ -n "$DOWN" ] && ! serving "$DOWN"; then
    if bring_back "$DOWN" >/dev/null 2>&1 && sleep 3 && [[ $(container "$(svc "$DOWN")") = running* ]]; then
      say "$DOWN was down: started again. Check in a minute that it serves"
    else
      say "WARNING: $DOWN is down, and starting it again failed. Run roll again: it starts with that slot"
    fi
  fi
}

# A roll that ends early can leave API processes over the binaries of another release.
# shellcheck disable=SC2317,SC2329  # runs from the trap
note_volume() {
  local s v where='is at'
  [ -n "$BINARIES" ] || return
  volume_moved || { [ -n "$MOVED" ] && where='was on its way to'; } || return
  for s in $SLOTS; do
    v=$(svc "$s")
    [[ $(container "$v") = *" $(target "$v")" ]] && continue
    say "NOTE: the volume of agent binaries $where the target release, and $s is not. Do not restart $s by hand, it may refuse to start. Run roll again: to go on, or with the previous images and version in .env to go back"
    return
  done
}

# shellcheck disable=SC2317,SC2329  # runs from the trap
cleanup() {
  local rc=$?
  trap '' HUP INT TERM PIPE
  # In a process group of its own: a second Ctrl-C, or the terminal closing,
  # must not end the docker command that starts a slot again.
  if [ -n "$BUSY$DOWN" ]; then
    set -m
    restore 2>/dev/null 3> "$TMP/over" &
    # Its end, by the pipe it holds open: after a SIGHUP, bash returns from every `wait` at once.
    read -r _ < "$TMP/over"
  fi
  [ -z "$ROLLING" ] || note_volume 2>/dev/null
  [ -z "$LOCKED" ] || rm -f "$LOCKFILE"
  [ -z "$TMP" ] || rm -rf "$TMP"
  exit "$rc"
}

main() {
  local cmd=${1:-} arg
  NO_DRAIN='' NO_PULL='' FLEET=''
  [ $# -eq 0 ] || shift
  while [ $# -gt 0 ]; do
    arg=$1; shift
    case "$cmd $arg" in
      'roll --no-drain') NO_DRAIN=1 ;;
      'roll --no-pull') NO_PULL=1 ;;
      'rebalance --fleet') FLEET=${1:-}; [[ $FLEET =~ ^[0-9]+$ ]] || stop "--fleet needs a number"; shift ;;
      *) stop "unknown: $arg" ;;
    esac
  done
  case $cmd in roll | rebalance) ;; *) stop "usage: roll [--no-drain] [--no-pull] | rebalance [--fleet N]" ;; esac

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
  mkfifo "$TMP/pipe" "$TMP/never" "$TMP/over" || stop "no temporary files"
  lock
  check_slots
  if [ "$cmd" = roll ]; then roll; else rebalance; fi
}

# One line, so that a script on standard input is read to its end before main runs.
main "$@" </dev/null; exit
