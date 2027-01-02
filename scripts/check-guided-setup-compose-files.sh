#!/usr/bin/env bash

# Behavioral guard: guided-setup.sh and the boot helper it installs run Compose
# with the install's own file list (#15338).
#
# Why this guard exists
# ---------------------
# Both ran Compose with docker-compose.yml only. On an install that also uses
# deploy/docker-compose.multi-api.yml that recreates `api` with
# BREEZE_ROLE=all, so it runs the scheduled jobs while the worker and api-2 of
# the other file keep running: every job runs twice. The helper's
# `down --remove-orphans` also removes containers of files it does not know.
#
# What it checks, with a stub `docker` that records every call
#   1. the list: COMPOSE_FILE from the environment, else .env, else
#      docker-compose.yml; separators, relative paths, spaces, quotes, order;
#   2. several API containers: a list without the override, or one that cannot
#      be used, stops every mode before it changes anything;
#   3. one API container: a list that cannot be used gives one warning, and the
#      run goes on with docker-compose.yml alone, as before there was a list. One
#      that can be used is used to the end: Breeze's own services first, and they
#      must start; the rest is best effort;
#   4. --upgrade: the override and its renderer come from the target release,
#      are checked before .env changes, and every Compose call has the list;
#   5. a plain run: the same;
#   6. the boot helper: the same list, read at boot, with the same two outcomes;
#   7. a one-container install without a list gets exactly the Compose calls it
#      got before.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SETUP="${REPO_ROOT}/scripts/guided-setup.sh"
TMP_DIR="$(cd "$(mktemp -d)" && pwd)"
trap 'rm -rf "${TMP_DIR}"' EXIT

# The caller's own Compose settings must not reach the cases below.
unset COMPOSE_FILE COMPOSE_PATH_SEPARATOR COMPOSE_PROJECT_NAME COMPOSE_PROFILES BREEZE_API_SLOTS BREEZE_AI_SLOT

fail() {
  printf 'FAIL: %b\n' "$*" >&2
  exit 1
}

OVERRIDE="deploy/docker-compose.multi-api.yml"
RENDERER="docker/render-caddy-api-slots.sh"
SCRAPE_OVERRIDE="deploy/docker-compose.multi-api.monitoring.yml"

# --- stub docker ------------------------------------------------------------
# STUB_PROJECT/STUB_SERVICES: the Compose project that has containers, and their
# services. STUB_CONFIG_SERVICES: what `config --services` lists. STUB_UNHEALTHY:
# a service that never becomes healthy. STUB_EXTRA_SERVICES: what
# docker-compose.monitoring.yml adds to that list, first; STUB_OFF: a service it
# switches off. STUB_NEEDS: variables without which `config` fails, `NAME@TEXT` only
# with a file that has TEXT in its name. STUB_RENDERED: what `config --format json`
# prints with docker-compose.monitoring.yml, _BASE: without; else Postgres is where
# docker-compose.yml puts it. STUB_PG_DATA: where the breeze-postgres container
# keeps its data (unset: there is none). STUB_STATE: "SERVICE=STATE" of a container
# that is not running. STUB_FAIL: a pattern (glob) of calls that fail.
STUB_BIN="${TMP_DIR}/stub-bin"
STUB_LOG="${TMP_DIR}/docker.log"
export STUB_LOG
mkdir -p "${STUB_BIN}"
cat > "${STUB_BIN}/docker" <<'STUB'
#!/usr/bin/env bash
line="$(printf '%q ' "$@")"
printf '%s\n' "${line% }" >> "${STUB_LOG:?}"
# shellcheck disable=SC2053 # a glob
if [[ -n "${STUB_FAIL:-}" && " $* " == *${STUB_FAIL}* ]]; then
  echo "stub docker: injected failure" >&2
  exit 1
fi
files=() env_file="" previous=""
for arg in "$@"; do
  case "${previous}" in
    -f) files+=("${arg}") ;;
    --env-file) env_file="${arg}" ;;
  esac
  previous="${arg}"
done
if [[ " $* " == *" config "* ]]; then
  for file in "${files[@]}"; do
    [[ -f "${file}" ]] || { echo "stub docker: open ${file}: no such file" >&2; exit 1; }
  done
  for need in ${STUB_NEEDS:-}; do
    [[ "${need}" != *@* || "${files[*]}" == *"${need#*@}"* ]] || continue
    grep -Eq "^${need%@*}=['\"]?[^'\"]" "${env_file}" || { echo "stub docker: required variable ${need%@*} is missing a value" >&2; exit 1; }
  done
fi
case "$1" in
  ps)
    [[ " $* " == *" label=com.docker.compose.project=${STUB_PROJECT:-none} "* ]] || exit 0
    # Docker joins the labels with commas, Podman's docker command prints a map.
    for service in ${STUB_SERVICES:-}; do
      if [[ -n "${STUB_PODMAN:-}" ]]; then echo "map[com.docker.compose.service:${service} x:y]"; else echo "a=b,com.docker.compose.service=${service},c=d"; fi
    done
    ;;
  inspect)
    if [[ "$*" == *.Mounts* ]]; then
      [[ -n "${STUB_PG_DATA+set}" ]] || exit 1
      echo "${STUB_PG_DATA}"
      exit 0
    fi
    if [[ "$*" == *State.ExitCode* ]]; then
      for id in "${@:4}"; do
        if [[ "${STUB_STATE:-}" == "${id#id-of-}="* ]]; then echo "${STUB_STATE#*=}"; else echo "running:0"; fi
      done
      exit 0
    fi
    if [[ -n "${STUB_UNHEALTHY:-}" && "$*" == *"id-of-${STUB_UNHEALTHY}" ]]; then echo starting; else echo healthy; fi ;;
  compose)
    if [[ " $* " == *" config --services "* ]]; then
      services=" ${STUB_CONFIG_SERVICES:-postgres redis binaries-init api web caddy portal} "
      [[ "$*" != *docker-compose.monitoring.yml* ]] || services="${STUB_EXTRA_SERVICES:-}${services/ ${STUB_OFF:-none} / }"
      [[ "$*" != *"--profile *"* ]] || services+="coturn "
      # shellcheck disable=SC2086 # a word list
      printf '%s\n' ${services}
    elif [[ "$*" == *"config --format json" ]]; then
      place=postgres_data
      if grep -q -- '- ./data/postgres:' "${files[0]}"; then place="${files[0]%/*}/data/postgres"; fi
      default="{\"services\":{\"postgres\":{\"volumes\":[{\"source\":\"${place}\",\"target\":\"/var/lib/postgresql/data\"}]}},\"volumes\":{\"postgres_data\":{\"name\":\"breeze_postgres_data\"}}}"
      if [[ "$*" == *docker-compose.monitoring.yml* ]]; then echo "${STUB_RENDERED:-${default}}"; else echo "${STUB_RENDERED_BASE:-${default}}"; fi
    elif [[ " $* " == *" ps -q "* || " $* " == *" ps -aq "* ]]; then
      echo "id-of-${*: -1}"
    fi
    ;;
esac
STUB
printf '#!/bin/sh\n' > "${STUB_BIN}/sleep"
chmod +x "${STUB_BIN}/docker" "${STUB_BIN}/sleep"
export PATH="${STUB_BIN}:${PATH}"

# --- fixtures ---------------------------------------------------------------
# An install directory. The name holds a space: every path below must survive it.
new_install() {
  local dir="${TMP_DIR}/$1/breeze install"
  shift
  mkdir -p "${dir}/deploy" "${dir}/docker" "${dir}/scripts/release"
  printf 'services: {}\n' > "${dir}/docker-compose.yml"
  printf '# old override\n' > "${dir}/${OVERRIDE}"
  printf '# old renderer\n' > "${dir}/${RENDERER}"
  printf 'services: {}\n' > "${dir}/docker-compose.monitoring.yml"
  cp "${REPO_ROOT}/docker/Caddyfile.prod" "${dir}/docker/Caddyfile.prod"
  printf 'exit 0\n' > "${dir}/scripts/release/verify-release-images.sh"
  printf '%s\n' "BREEZE_VERSION=0.134.0" "COMPOSE_PROJECT_NAME=breeze" "REDIS_METRICS_PASSWORD=set" "$@" > "${dir}/.env"
  chmod 600 "${dir}/.env"
  printf '%s' "${dir}"
}

# The release's templates, as the raw tag tree serves them.
RELEASE="${TMP_DIR}/release"
mkdir -p "${RELEASE}/deploy" "${RELEASE}/docker"
cp "${REPO_ROOT}/${OVERRIDE}" "${RELEASE}/${OVERRIDE}"
cp "${REPO_ROOT}/${RENDERER}" "${RELEASE}/${RENDERER}"
cp "${REPO_ROOT}/${SCRAPE_OVERRIDE}" "${RELEASE}/${SCRAPE_OVERRIDE}"
cp "${REPO_ROOT}/docker-compose.yml" "${RELEASE}/docker-compose.yml"
# A short one: setup compares every key after each write, and the real file has hundreds.
printf 'BREEZE_VERSION=\nCOMPOSE_PROJECT_NAME=breeze\n# COMPOSE_FILE=docker-compose.yml:other.yml\n' > "${RELEASE}/.env.example"
mkdir -p "${RELEASE}/scripts/release"
printf 'exit 0\n' > "${RELEASE}/scripts/release/verify-release-images.sh"

# Everything under DIR, names and contents.
snapshot() {
  (cd "$1" && find . -type f -print | LC_ALL=C sort | while IFS= read -r file; do
    printf '%s ' "${file}"
    openssl dgst -sha256 -r < "${file}"
  done)
}

# --- 1. the list ------------------------------------------------------------
# Prints one resolved file per line, the work dir replaced by W.
resolved() {
  local dir="$1"
  (
    set -- --work-dir "${dir}" -y
    export BREEZE_GUIDED_SETUP_LIBRARY_ONLY=true
    # shellcheck source=/dev/null
    source "${SETUP}"
    trap - EXIT
    resolve_install_compose_files
    printf '%s\n' "${COMPOSE_FILES[@]}"
  ) 2>&1 | sed "s|^${dir}|W|" || true
}
expect_list() {
  local label="$1" dir="$2" expected="$3" actual
  actual="$(resolved "${dir}")"
  [[ "${actual}" == "$(printf '%b' "${expected}")" ]] || fail "${label}: expected\n${expected}\ngot\n${actual}"
}

dir="$(new_install list-none)"
expect_list "no COMPOSE_FILE" "${dir}" 'W/docker-compose.yml'
dir="$(new_install list-single "COMPOSE_FILE=./docker-compose.yml")"
expect_list "one file" "${dir}" 'W/docker-compose.yml'
dir="$(new_install list-empty "COMPOSE_FILE=")"
expect_list "empty COMPOSE_FILE" "${dir}" 'W/docker-compose.yml'

dir="$(new_install list-env-file "COMPOSE_FILE='docker-compose.yml:${OVERRIDE}:./docker-compose.monitoring.yml:'")"
expect_list "relative paths from .env, in order" "${dir}" "W/docker-compose.yml\nW/${OVERRIDE}\nW/docker-compose.monitoring.yml"

dir="$(new_install list-absolute)"
printf 'COMPOSE_FILE="%s:%s"\n' "${dir}/docker-compose.yml" "${dir}/docker-compose.monitoring.yml" >> "${dir}/.env"
expect_list "absolute paths with a space" "${dir}" 'W/docker-compose.yml\nW/docker-compose.monitoring.yml'

dir="$(new_install list-comment 'COMPOSE_FILE="docker-compose.yml:docker-compose.monitoring.yml" # with "monitoring"')"
expect_list "a comment after the closing quote" "${dir}" 'W/docker-compose.yml\nW/docker-compose.monitoring.yml'

dir="$(new_install list-dots "COMPOSE_FILE=deploy/../docker-compose.yml:docker-compose.monitoring.yml")"
expect_list "docker-compose.yml by another path" "${dir}" 'W/docker-compose.yml\nW/docker-compose.monitoring.yml'
dir="$(new_install list-order "COMPOSE_FILE=docker-compose.monitoring.yml:docker-compose.yml")"
expect_list "another first file in the same directory" "${dir}" 'W/docker-compose.monitoring.yml\nW/docker-compose.yml'

dir="$(new_install list-separator "COMPOSE_PATH_SEPARATOR=;" "COMPOSE_FILE=docker-compose.yml;docker-compose.monitoring.yml")"
expect_list "COMPOSE_PATH_SEPARATOR from .env" "${dir}" 'W/docker-compose.yml\nW/docker-compose.monitoring.yml'
(
  export COMPOSE_PATH_SEPARATOR='||' COMPOSE_FILE='docker-compose.yml||docker-compose.monitoring.yml'
  expect_list "the environment wins over .env" "${dir}" 'W/docker-compose.yml\nW/docker-compose.monitoring.yml'
) || exit 1
dir="$(new_install list-environment "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
(
  export COMPOSE_FILE="docker-compose.yml"
  expect_list "the environment wins over .env (one file)" "${dir}" 'W/docker-compose.yml'
) || exit 1

echo "  OK  the file list comes from COMPOSE_FILE (environment, then .env), else docker-compose.yml"

# --- 2. the refusal ---------------------------------------------------------
# Runs a mode on DIR; asserts it stops with a message that says what to set,
# makes no Compose call that changes anything, and leaves every file as it was.
expect_refused() {
  local label="$1" dir="$2" before after output status=0
  shift 2
  before="$(snapshot "${dir}")"
  : > "${STUB_LOG}"
  output="$(BREEZE_SETUP_REMOTE_BASE="file://${RELEASE}" BREEZE_SETUP_VERSION=0.135.0 \
    bash "${SETUP}" --work-dir "${dir}" -y "$@" 2>&1 < /dev/null)" || status=$?
  [[ "${status}" -ne 0 ]] || fail "${label}: expected a refusal, it succeeded:\n${output}"
  grep -q "COMPOSE_FILE=docker-compose.yml.*${OVERRIDE}" <<< "${output}" \
    || fail "${label}: the message must say what to set; got:\n${output}"
  after="$(snapshot "${dir}")"
  [[ "${after}" == "${before}" ]] || fail "${label}: files changed:\n$(diff <(echo "${before}") <(echo "${after}"))"
  if grep -Eq ' (up|down|pull|run|rm|stop)( |$)' "${STUB_LOG}"; then
    fail "${label}: Compose was called before the refusal:\n$(cat "${STUB_LOG}")"
  fi
}

slots_set="$(new_install refuse-slots "BREEZE_API_SLOTS=api-1,api-2")"
expect_refused "--upgrade, BREEZE_API_SLOTS in .env" "${slots_set}" --upgrade 0.135.0
expect_refused "--upgrade --no-up, BREEZE_API_SLOTS in .env" "${slots_set}" --upgrade 0.135.0 --no-up
expect_refused "plain run, BREEZE_API_SLOTS in .env" "${slots_set}"
expect_refused "--install-systemd, BREEZE_API_SLOTS in .env" "${slots_set}" --install-systemd --dry-run
expect_refused "--render-systemd-unit, BREEZE_API_SLOTS in .env" "${slots_set}" --render-systemd-unit "${slots_set}/render"
one_file="$(new_install refuse-one-file "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml" "BREEZE_API_SLOTS=api-1,api-2")"
expect_refused "a list without the override" "${one_file}" --upgrade 0.135.0
grep -q "COMPOSE_FILE=docker-compose.yml:${OVERRIDE}:docker-compose.monitoring.yml" \
  <<< "$(BREEZE_SETUP_VERSION=0.135.0 bash "${SETUP}" --work-dir "${one_file}" -y --upgrade 2>&1 || true)" \
  || fail "the suggested line must keep the files already listed"

# The override's defaults need nothing in .env, so the containers count as well.
running="$(new_install refuse-running)"
(
  export STUB_PROJECT=breeze STUB_SERVICES="api worker api-2"
  expect_refused "--upgrade, api-2 exists" "${running}" --upgrade 0.135.0
  expect_refused "plain run, api-2 exists" "${running}"
) || exit 1
(
  STUB_PODMAN=1 STUB_PROJECT=breeze STUB_SERVICES="api api-2" expect_refused "--upgrade, api-2 exists in Podman" "${running}" --upgrade 0.135.0
  # Another project's api-2 is not this install's, and a split worker is not a slot.
  export STUB_PROJECT=other STUB_SERVICES="api-2"
  [[ "$(resolved "${running}")" == "W/docker-compose.yml" ]] || fail "another project's api-2 must not refuse this install"
  STUB_PROJECT=breeze STUB_SERVICES="api worker"
  [[ "$(resolved "${running}")" == "W/docker-compose.yml" ]] || fail "one API container with a split worker must not be refused"
  STUB_SERVICES="api api-2fa api-docs my-api-2"
  [[ "$(resolved "${running}")" == "W/docker-compose.yml" ]] || fail "a service of the operator's own is not a slot: $(resolved "${running}")"
) || exit 1
# One name is one API container, whether or not the override is used.
one_slot="$(new_install one-slot "BREEZE_API_SLOTS=api-1")"
[[ "$(resolved "${one_slot}")" == "W/docker-compose.yml" ]] || fail "BREEZE_API_SLOTS=api-1 is one API container: $(resolved "${one_slot}")"
# Lists that cannot be used: "<case> <COMPOSE_FILE>". The literal ${HOME} is
# what an operator writes; Compose expands it, this script does not.
mkdir -p "${TMP_DIR}/other-project"
printf 'services: {}\n' > "${TMP_DIR}/other-project/compose.yml"
# shellcheck disable=SC2016
UNUSABLE=(
  'first-file-elsewhere extra/first.yml:docker-compose.yml'
  'no-base-file docker-compose.monitoring.yml'
  'missing-file docker-compose.yml:gone.yml'
  'variable ${HOME}/docker-compose.yml:docker-compose.monitoring.yml'
  'semicolon docker-compose.yml;docker-compose.monitoring.yml'
  "other-project ${TMP_DIR}/other-project/compose.yml"
)
unusable_install() {
  local name="$1" list="$2" dir
  shift 2
  dir="$(new_install "${name}" "COMPOSE_FILE=${list}" "$@")"
  mkdir -p "${dir}/extra"
  printf 'services: {}\n' > "${dir}/extra/first.yml"
  printf '%s' "${dir}"
}
for entry in "${UNUSABLE[@]}"; do
  dir="$(unusable_install "refuse-${entry%% *}" "${entry#* }" "BREEZE_API_SLOTS=api-1,api-2")"
  expect_refused "slots with a list that cannot be used (${entry%% *})" "${dir}" --upgrade 0.135.0
done
# Naming the override is configuring slots, wherever the list goes wrong.
# shellcheck disable=SC2016
dir="$(new_install refuse-named "COMPOSE_FILE=\${HOME}/docker-compose.yml:${OVERRIDE}")"
expect_refused "an unusable list that names the override" "${dir}" --upgrade 0.135.0
dir="$(new_install refuse-shell "COMPOSE_FILE=docker-compose.yml:${OVERRIDE}")"
(
  export COMPOSE_FILE="${TMP_DIR}/other-project/compose.yml"
  expect_refused "a list of another project in the shell, the override in .env" "${dir}" --upgrade 0.135.0
  grep -q 'unset it' <<< "$(bash "${SETUP}" --work-dir "${dir}" -y --upgrade 0.135.0 2>&1 || true)" || fail "the message must name the COMPOSE_FILE of the shell"
) || exit 1

# Compose reads docker-compose.override.yml by itself only while COMPOSE_FILE is unset.
printf 'services: {}\n' > "${slots_set}/docker-compose.override.yml"
expect_refused "slots with a docker-compose.override.yml" "${slots_set}" --upgrade 0.135.0
grep -q 'docker-compose.override.yml' <<< "$(bash "${SETUP}" --work-dir "${slots_set}" -y --upgrade 0.135.0 2>&1 || true)" \
  || fail "the refusal must name docker-compose.override.yml when it exists"
echo "  OK  several API containers without a usable list that has the override stop every mode, with nothing changed"

# --- the harness -----------------------------------------------------------
# main() itself, with only the signing and network steps stubbed (their guards:
# scripts/release/release-image-consumers.test.mjs). A process of its own: in a
# subshell of `x="$(...)" || fail`, bash would leave errexit off.
HARNESS="${TMP_DIR}/harness.sh"
cat > "${HARNESS}" <<'RUN'
#!/usr/bin/env bash
export BREEZE_GUIDED_SETUP_LIBRARY_ONLY=true
source "${SETUP:?}"
check_prerequisites() { :; }
configure_release_manifest_trust_root() { :; }
configure_release_image_refs() { :; }
configure_signed_release_image_refs() {
  echo "SIGNATURE STEP"
  [[ -z "${STUB_BAD_SIGNATURE:-}" ]] || fail "bad signature"
  [[ -z "${STUB_SIGNED_REF:-}" ]] || set_env_value "${STUB_SIGNED_REF}" signed
}
commit_release_manifest_pair() { :; }
systemd_available() { return 1; }
sleep() { :; }
main
RUN
harness() {
  : > "${STUB_LOG}"
  SETUP="${SETUP}" BREEZE_SETUP_REMOTE_BASE="file://${RELEASE}" bash "${HARNESS}" "$@" 2>&1 < /dev/null
}
upgrade() {
  local dir="$1"
  shift
  harness --work-dir "${dir}" -y --upgrade 0.135.0 "$@"
}
render_helper() {
  local dir="$1"
  bash "${SETUP}" --work-dir "${dir}" --render-systemd-unit "${TMP_DIR}/render" > "${TMP_DIR}/render.log" 2>&1 \
    || fail "--render-systemd-unit failed:\n$(cat "${TMP_DIR}/render.log")"
  : > "${STUB_LOG}"
}
helper() {
  bash "${TMP_DIR}/render/breeze-compose-boot.sh" "$@" 2>&1
}
# The start of a Compose call with these files of DIR.
with_files() {
  local dir="$1" file
  shift
  printf 'compose'
  for file in "$@"; do printf ' -f %q' "${dir}/${file}"; done
  printf ' --env-file %q' "${dir}/.env"
}
# The recorded calls, the read-only container query left out.
calls() {
  grep -v '^ps ' "${STUB_LOG}" || true
}

# The calls of an --upgrade with docker-compose.yml alone, argument for argument
# those of the release before #15338. The read-only calls that looked at the list
# first (ps, version, config) are left out.
expect_base_upgrade() {
  local label="$1" dir="$2" args actual run_call
  args="$(with_files "${dir}" docker-compose.yml)"
  actual="$(calls | grep -vE '^compose version$|\.yml --env-file .* config( --quiet)?$')"
  run_call="$(grep ' run --rm ' <<< "${actual}")"
  [[ "${run_call}" == "${args} run --rm --no-deps -T --entrypoint sh binaries-init -c "* && "${run_call}" != *$'\n'* ]] || fail "${label}: unexpected container run:\n${run_call}"
  [[ "$(grep -c '^inspect .* breeze-api$' <<< "${actual}")" == 1 ]] || fail "${label}: must wait for breeze-api once:\n${actual}"
  [[ "$(grep -v '^inspect ' <<< "${actual}")" == "${args} pull
${run_call}
${args} up -d" ]] || fail "${label}: the calls changed:\n${actual}"
}

# --- 3. one API container, a list that cannot be used ------------------------
# What worked before this script read COMPOSE_FILE goes on working: one warning,
# then docker-compose.yml alone.
expect_one_warning() {
  local label="$1" output="$2"
  [[ "$(grep -c '^\[warn\]' <<< "${output}")" == 1 ]] || fail "${label}: expected exactly one warning:\n${output}"
  grep -q '^\[warn\] COMPOSE_FILE is not used: ' <<< "${output}" || fail "${label}: unexpected warning:\n${output}"
  if grep -q '^\[warn\].*\.env\.upgrade\.' <<< "${output}"; then fail "${label}: the warning names a temporary file:\n${output}"; fi
}
for entry in "${UNUSABLE[@]}"; do
  label="one container, ${entry%% *}"
  dir="$(unusable_install "fallback-${entry%% *}" "${entry#* }")"
  output="$(resolved "${dir}")"
  expect_one_warning "${label}" "${output}"
  [[ "$(grep '^W/' <<< "${output}")" == "W/docker-compose.yml" ]] || fail "${label}: expected docker-compose.yml alone:\n${output}"
  output="$(upgrade "${dir}")" || fail "${label}: --upgrade must go on:\n${output}"
  expect_one_warning "${label}, --upgrade" "${output}"
  expect_base_upgrade "${label}, --upgrade" "${dir}"
  grep -q '^BREEZE_VERSION=0.135.0$' "${dir}/.env" || fail "${label}: --upgrade did not write the version"
done
grep -q "separated by ':'" <<< "$(resolved "${TMP_DIR}/fallback-semicolon/breeze install")" || fail "the warning must name the separator"
dir="$(new_install fallback-shell)"
(
  export COMPOSE_FILE="${TMP_DIR}/other-project/compose.yml"
  output="$(upgrade "${dir}")" || fail "a list exported for another project must not stop --upgrade:\n${output}"
  expect_one_warning "a list exported for another project" "${output}"
  expect_base_upgrade "a list exported for another project" "${dir}"
) || exit 1
dir="$(new_install fallback-render "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
printf 'services: {}\n' > "${dir}/docker-compose.override.yml"
output="$(STUB_FAIL="docker-compose.monitoring.yml*config --quiet" upgrade "${dir}")" || fail "files that do not render together must not stop --upgrade:\n${output}"
expect_one_warning "files that do not render together" "${output}"
expect_base_upgrade "files that do not render together" "${dir}"
grep -q 'docker-compose.override.yml' <<< "${output}" || fail "the warning must name docker-compose.override.yml when it exists:\n${output}"

# A list that can be used is used to the end. First Breeze's own services, by name:
# those of docker-compose.yml that the whole list starts. They must be pulled and
# started. Then the rest, which can fail nothing.
OWN="postgres redis binaries-init api web caddy portal"
# The calls that change something, without the script of `run`.
changes() {
  calls | grep -E ' (pull|up|run|down|stop|rm)( |$)' | sed 's| run --rm .*| run|' || true
}
usable="$(new_install usable "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
args="$(with_files "${usable}" docker-compose.yml docker-compose.monitoring.yml)"
own_start="${args} pull ${OWN}
${args} run
${args} up -d ${OWN}"
extra_start="
${args} pull --ignore-pull-failures grafana loki
${args} up -d --no-deps grafana
${args} up -d --no-deps loki"
# try LABEL done|fails CALLS TEXT [NAME=VALUE...]: an --upgrade of USABLE, how it
# must end, every change it must make, and what it must print.
try() {
  local label="$1" want="$2" expected="$3" text="$4" got="done"
  shift 4
  # shellcheck disable=SC2163 # NAME=VALUE words
  output="$(export STUB_EXTRA_SERVICES="grafana loki" "$@"; upgrade "${usable}")" || got="fails"
  [[ "${got}" == "${want}" ]] || fail "${label}: --upgrade must be '${want}':\n${output}"
  [[ "$(changes)" == "${expected}" ]] || fail "${label}: unexpected calls:\n$(diff <(echo "${expected}") <(changes))"
  grep -qF -- "${text}" <<< "${output}" || fail "${label}: expected '${text}' in:\n${output}"
}
try "a usable list" "done" "${own_start}${extra_start}" "Breeze upgraded to 0.135.0"
if grep -q '^\[warn\]' <<< "${output}"; then fail "a usable list needs no warning:\n${output}"; fi
try "an extra image cannot be pulled" "done" "${own_start}${extra_start}" "Breeze upgraded to 0.135.0" STUB_FAIL=" pull --ignore"
try "an extra container does not start" "done" "${own_start}${extra_start}" \
  "[warn] Not running: grafana. Breeze runs without them. See the reason above or in: docker ${args} logs grafana. To try again: docker ${args} up -d grafana" STUB_FAIL="--no-deps grafana" STUB_STATE="grafana=created:0"
grep -q 'Breeze upgraded to 0.135.0' <<< "${output}" || fail "an extra container that does not start must not stop --upgrade:\n${output}"
# One that starts and then stops is named as well; one that did its work is fine.
for state in exited:1 restarting:1 dead:137; do
  try "an extra container is ${state} after its start" "done" "${own_start}${extra_start}" "[warn] Not running: loki. " STUB_STATE="loki=${state}"
done
try "an extra container that ends well" "done" "${own_start}${extra_start}" "Breeze upgraded to 0.135.0" STUB_STATE="loki=exited:0"
if grep -q '^\[warn\]' <<< "${output}"; then fail "an extra container that ends well needs no warning:\n${output}"; fi
# Breeze's own services failing is a failed run, as with docker-compose.yml alone.
# The list stays: without it Breeze could lose a port or a volume.
try "Breeze's images cannot be pulled" fails "${args} pull ${OWN}" "docker compose pull failed" STUB_FAIL=" pull postgres"
try "Breeze does not start" fails "${own_start}" "docker compose up -d failed" STUB_FAIL=" up -d postgres"
# What another file switches off (a profile) is not started by name; what it
# switches on in docker-compose.yml is Breeze's own.
try "caddy switched off" "done" "${own_start// caddy/}${extra_start}" "" STUB_OFF=caddy
try "coturn switched on" "done" "${own_start//postgres redis/coturn postgres redis}" "" STUB_EXTRA_SERVICES=coturn

# Postgres on another volume or folder than now would come up empty: found before
# anything changes. The same place, by whatever path, is fine. $1 is JSON text.
# Older Compose versions print one line, newer ones many.
rendered() {
  if [[ "${2:-}" == "lines" ]]; then
    printf '%s\n' '{' '  "services": {' '    "postgres": {' '      "volumes": [' '        {' '          "type": "x",' "          \"source\": \"$1\"," \
      '          "target": "/var/lib/postgresql/data",' '          "volume": {}' '        }' '      ]' '    }' '  },' \
      '  "volumes": {' '    "num": {' '      "name": "2024"' '    },' '    "postgres_data": {' '      "name": "breeze_postgres_data"' '    }' '  }' '}'
  else
    printf '%s%s%s\n' '{"services":{"api":{"volumes":[{"type":"volume","source":"api_data","target":"/data","volume":{}}]},"postgres":{"environment":{"X":"a\n \"source\": \"x\"}","source":"s","target":"/var/lib/postgresql/data"},"volumes":[{"type":"bind","source":"/etc/x","target":"/x"},{"type":"x","source":"' \
      "$1" '","target":"/var/lib/postgresql/data/","bind":{"create_host_path":true}},{"type":"bind","source":"/etc/y","target":"/y"}]},"postgres-old":{"volumes":[{"type":"bind","source":"/srv/old","target":"/var/lib/postgresql/data"}]}},"volumes":{"api_data":{"name":"breeze_api_data"},"num":{"name":"2024"},"postgres_data":{"name":"breeze_postgres_data"}}}'
  fi
}
long="/srv/a long folder name with spaces/and another long part of the path/that goes on beyond eighty columns/pg"
mkdir -p "${usable}/data/postgres" "${TMP_DIR}/other${usable}/data/postgres"
ln -s "${usable}/data" "${TMP_DIR}/data-link"
before="$(snapshot "${usable}")"
for entry in "postgres_data|other_postgres_data|breeze_postgres_data" "${TMP_DIR}/pg|breeze_postgres_data|${TMP_DIR}/pg"; do
  IFS='|' read -r text now next <<< "${entry}"
  try "the database moves (${entry})" fails "" "keep the Postgres data in ${next}, but breeze-postgres has it in ${now}:" STUB_RENDERED="$(rendered "${text}")" STUB_PG_DATA="${now}"
  [[ "$(snapshot "${usable}")" == "${before}" ]] || fail "the database moves (${entry}): files changed"
done
# Nobody may lose the old place before they know where the data is.
if grep -q 'docker rm\|remove the old container' <<< "${output}"; then fail "the message must not suggest removing breeze-postgres:\n${output}"; fi
grep -q 'Keep the container breeze-postgres' <<< "${output}" || fail "the message must say to keep breeze-postgres:\n${output}"
# docker-compose.yml alone moves it when the list stops being usable with the .env
# of the new release, or cannot be used at all.
try "the database moves without the list" fails "" "breeze-postgres has it in custom_pg" \
  STUB_FAIL="docker-compose.monitoring.yml*config --quiet" STUB_RENDERED="$(rendered custom_pg)" STUB_PG_DATA=custom_pg
[[ "$(snapshot "${usable}")" == "${before}" ]] || fail "the database moves without the list: files changed"
for list in docker-compose.yml:gone.yml docker-compose.yml; do
  dir="$(new_install "moves-${list##*:}" "COMPOSE_FILE=${list}")"
  before="$(snapshot "${dir}")"
  if output="$(STUB_PG_DATA=custom_pg upgrade "${dir}")"; then fail "COMPOSE_FILE=${list}: the database moves, --upgrade must stop:\n${output}"; fi
  [[ -z "$(changes)" && "$(snapshot "${dir}")" == "${before}" ]] || fail "COMPOSE_FILE=${list}: the database moves, but something changed:\n$(changes)"
done
try "the database stays" "done" "${own_start}${extra_start}" "" STUB_RENDERED="$(rendered postgres_data)" STUB_PG_DATA=breeze_postgres_data
if grep -q '^\[warn\]' <<< "${output}"; then fail "the database stays: no warning is due:\n${output}"; fi
# Every way Compose writes the place, in both layouts:
# "<JSON text>|<where it is now>|<the new place the message names, nothing, or ? for
# a warning>". The one with "volume" is a mount without a source, after another.
places() {
  (
    set -- --work-dir "${usable}" -y
    export BREEZE_GUIDED_SETUP_LIBRARY_ONLY=true
    # shellcheck source=/dev/null
    source "${SETUP}"
    trap - EXIT
    resolve_install_compose_files
    # shellcheck disable=SC2016 # folder names with a dollar sign
    for entry in "postgres_data|breeze_postgres_data|" "${usable}/data/postgres|${TMP_DIR}/data-link/postgres|" "${usable}/data/postgres|/host_mnt${usable}/data/postgres|" \
      "${long}|${long}|" '/srv/pg$$x|/srv/pg$x|' '/srv/pg #1|/srv/pg #1|' 'num|2024|' '/srv/p\"g\\x\u0026\u003cy\u003e: {[,]}|/srv/p"g\x&<y>: {[,]}|' \
      "postgres_data|x_breeze_postgres_data|breeze_postgres_data" "postgres_data|/srv/pg|breeze_postgres_data" 'num|breeze_postgres_data|2024' '/srv/pg$$x|breeze_postgres_data|/srv/pg$x' "/srv/pg|/not-on-this-host/pg|?" "/srv/pg|/not-on-this-host/srv/pg|?" '/etc/x","target":"/x"},{"type":"volume","volume":"|breeze_postgres_data|?' \
      "${usable}/data/postgres|${TMP_DIR}/other${usable}/data/postgres|${usable}/data/postgres"; do
      IFS='|' read -r text now next <<< "${entry}"
      for form in one lines; do
        actual="$(export STUB_RENDERED STUB_PG_DATA="${now}"; STUB_RENDERED="$(rendered "${text}" "${form}")"; check_postgres_data 2>&1)" || true
        case "${next}" in
          "") [[ -z "${actual}" ]] ;;
          "?") [[ "${actual}" == *"Could not tell"* ]] ;;
          *) [[ "${actual}" == *"keep the Postgres data in ${next}, but breeze-postgres has it in ${now}:"* ]] ;;
        esac || printf '%s (%s): %s\n' "${entry}" "${form}" "${actual:-no message}"
      done
    done
  )
}
output="$(places)" || fail "reading the place of the database failed:\n${output}"
[[ -z "${output}" ]] || fail "the place of the database is read wrongly:\n${output}"
# A place that cannot be compared is said, in one line, and stops nothing.
for entry in "config --format json|breeze_postgres_data" "nothing fails|"; do
  try "the database cannot be compared (${entry})" "done" "${own_start}${extra_start}" "[warn] Could not tell whether Postgres keeps its data" STUB_FAIL="${entry%|*}" STUB_PG_DATA="${entry#*|}"
  [[ "$(grep -c '^\[warn\]' <<< "${output}")" == 1 ]] || fail "the database cannot be compared (${entry}): one warning is due:\n${output}"
done
try "no Postgres container" "done" "${own_start}${extra_start}" "" STUB_FAIL="config --format json"
if grep -q '^\[warn\]' <<< "${output}"; then fail "no Postgres container: no warning is due:\n${output}"; fi
echo "  OK  one API container: a list that cannot be used is left out, one that can is used to the end"

# --- 4. --upgrade -----------------------------------------------------------
multi="$(new_install upgrade-multi "COMPOSE_FILE=docker-compose.yml:${OVERRIDE}:docker-compose.monitoring.yml:${SCRAPE_OVERRIDE}")"
printf '# old scrape override\n' > "${multi}/${SCRAPE_OVERRIDE}"
(
  export STUB_PROJECT=breeze STUB_SERVICES="api worker api-2" STUB_CONFIG_SERVICES="api api-2 worker caddy"
  output="$(upgrade "${multi}")" || fail "--upgrade with the override failed:\n${output}"
  args="$(with_files "${multi}" docker-compose.yml "${OVERRIDE}" docker-compose.monitoring.yml "${SCRAPE_OVERRIDE}")"
  for call in pull "up -d"; do
    grep -qxF -- "${args} ${call}" <<< "$(calls)" || fail "expected '${args} ${call}'; got:\n$(calls)"
  done
  if [[ -n "$(calls | grep '^compose -f' | grep -vF -- "${OVERRIDE##*/}")" ]]; then
    fail "a Compose call ran without the override:\n$(calls)"
  fi
  cmp -s "${RELEASE}/${OVERRIDE}" "${multi}/${OVERRIDE}" || fail "--upgrade must fetch the target release's ${OVERRIDE}"
  cmp -s "${RELEASE}/${RENDERER}" "${multi}/${RENDERER}" || fail "--upgrade must fetch the target release's ${RENDERER}"
  cmp -s "${RELEASE}/${SCRAPE_OVERRIDE}" "${multi}/${SCRAPE_OVERRIDE}" || fail "--upgrade must fetch the target release's ${SCRAPE_OVERRIDE}"
  grep -q '^# old override$' "${multi}/${OVERRIDE}".bak.* || fail "--upgrade must back up the previous override"
  grep -q '^BREEZE_VERSION=0.135.0$' "${multi}/.env" || fail "--upgrade did not write the version"
  # Every slot and the worker are waited for, not only `api`.
  for service in api-2 worker; do
    grep -q "inspect .*id-of-${service}" "${STUB_LOG}" || fail "--upgrade did not wait for ${service}:\n$(cat "${STUB_LOG}")"
  done
  output="$(upgrade "${multi}")" || fail "a second --upgrade failed:\n${output}"
  # shellcheck disable=SC2012
  [[ "$(ls "${multi}/deploy" | wc -l | tr -d ' ')" == 4 ]] || fail "an unchanged override must not be backed up again: $(ls "${multi}/deploy")"
  for service in api-2 worker; do
    if output="$(STUB_UNHEALTHY="${service}" upgrade "${multi}")"; then fail "--upgrade reported success while ${service} was not healthy:\n${output}"; fi
    grep -q "${service} did not report healthy" <<< "${output}" || fail "--upgrade must name the service that is not healthy:\n${output}"
  done
  # A start that fails is never repeated with docker-compose.yml alone.
  if output="$(STUB_FAIL="up -d" upgrade "${multi}")"; then fail "--upgrade must fail when the containers do not start:\n${output}"; fi
  if [[ -n "$(calls | grep '^compose -f' | grep -vF -- "${OVERRIDE##*/}")" ]]; then fail "--upgrade went on without the override:\n$(calls)"; fi
  # The database is compared before the images are pulled.
  if output="$(STUB_PG_DATA=/srv/pg upgrade "${multi}")"; then fail "--upgrade must stop when the database moves:\n${output}"; fi
  [[ -z "$(calls | grep -E ' (pull|up|run)( |$)')" ]] || fail "--upgrade pulled or started before it compared the database:\n$(calls)"
  # A boot helper from before the list starts docker-compose.yml only.
  printf '#!/usr/bin/env bash\n' > "${TMP_DIR}/old-helper.sh"
  output="$(BREEZE_SETUP_SYSTEMD_HELPER_FILE="${TMP_DIR}/old-helper.sh" upgrade "${multi}")" || fail "--upgrade failed:\n${output}"
  grep -q 'old-helper.sh is from an earlier setup.*--install-systemd' <<< "${output}" || fail "--upgrade must name an outdated boot helper:\n${output}"
  render_helper "${multi}"
  output="$(BREEZE_SETUP_SYSTEMD_HELPER_FILE="${TMP_DIR}/render/breeze-compose-boot.sh" upgrade "${multi}")" || fail "--upgrade failed:\n${output}"
  if grep -q 'earlier setup' <<< "${output}"; then fail "--upgrade must not warn about a current boot helper:\n${output}"; fi
) || exit 1

# A slot in BREEZE_API_SLOTS that no Compose service runs is not "all healthy".
slot3="$(new_install upgrade-slot3 "COMPOSE_FILE=docker-compose.yml:${OVERRIDE}" "BREEZE_API_SLOTS=api-1,api-2,api-3")"
if output="$(STUB_CONFIG_SERVICES="api api-2 worker" upgrade "${slot3}")"; then fail "--upgrade must not report success without api-3:\n${output}"; fi
grep -q 'start no api-3' <<< "${output}" || fail "--upgrade must name the slot that does not run:\n${output}"

# The list may name an override that is not on disk yet.
fresh="$(new_install upgrade-missing "COMPOSE_FILE=docker-compose.yml:${OVERRIDE}")"
rm -f "${fresh}/${OVERRIDE}" "${fresh}/${RENDERER}"
output="$(STUB_CONFIG_SERVICES="api api-2 worker" upgrade "${fresh}")" || fail "--upgrade with a missing override failed:\n${output}"
[[ -f "${fresh}/${OVERRIDE}" && -f "${fresh}/${RENDERER}" ]] || fail "--upgrade must fetch a missing override and its renderer"

# Whatever is wrong with the new files is found before .env or any file changes.
expect_upgrade_stops() {
  local label="$1" dir="$2" pattern="$3" before output
  shift 3
  before="$(snapshot "${dir}")"
  if output="$(upgrade "${dir}" "$@")"; then fail "${label}: expected a failure:\n${output}"; fi
  grep -Eq -- "${pattern}" <<< "${output}" || fail "${label}: expected /${pattern}/; got:\n${output}"
  [[ "$(snapshot "${dir}")" == "${before}" ]] || fail "${label}: files changed:\n$(diff <(echo "${before}") <(snapshot "${dir}"))"
  if grep -Eq ' (up|pull|run)( |$)' "${STUB_LOG}"; then fail "${label}: Compose was started:\n$(calls)"; fi
}
stops="$(new_install upgrade-stops "COMPOSE_FILE=docker-compose.yml:${OVERRIDE}")"
mv "${RELEASE}/${OVERRIDE}" "${RELEASE}/${OVERRIDE}.away"
expect_upgrade_stops "a release without the override" "${stops}" "Failed to download ${OVERRIDE}"
mv "${RELEASE}/${OVERRIDE}.away" "${RELEASE}/${OVERRIDE}"
# A mirror that answers 200 with nothing: Compose takes an empty file for a valid one.
for name in "${OVERRIDE}" "${RENDERER}"; do
  mv "${RELEASE}/${name}" "${RELEASE}/${name}.away"
  : > "${RELEASE}/${name}"
  expect_upgrade_stops "an empty ${name}" "${stops}" "did not return ${name}"
  mv "${RELEASE}/${name}.away" "${RELEASE}/${name}"
done
STUB_FAIL=" config --quiet " expect_upgrade_stops "files that do not fit together" "${stops}" 'do not render'
# Nothing is fetched for a release whose signature step fails.
output="$(STUB_BAD_SIGNATURE=1 upgrade "${stops}" || true)"
if grep -q "Downloading ${OVERRIDE%/*}" <<< "${output}"; then fail "files were fetched before the signature step passed:\n${output}"; fi
# With slots there is no going on without a file: a failed pull stops it, too.
before="$(snapshot "${stops}")"
if output="$(STUB_FAIL=".env.upgrade.* pull " upgrade "${stops}")"; then fail "an image that cannot be pulled must stop --upgrade:\n${output}"; fi
grep -q 'cannot be pulled' <<< "${output}" || fail "unexpected message for a failed pull:\n${output}"
if grep -q '\[error\].*\.env\.upgrade\.' <<< "${output}"; then fail "the message names a temporary file:\n${output}"; fi
[[ "$(snapshot "${stops}")" == "${before}" ]] || fail "a failed pull left the install half upgraded:\n$(diff <(echo "${before}") <(snapshot "${stops}"))"

# The proxy file: each part looked for is one the renderer cannot do without, and
# a file that lacks it stops --upgrade.
cp "${stops}/docker/Caddyfile.prod" "${TMP_DIR}/Caddyfile.whole"
parts=0
while IFS= read -r part; do
  parts=$((parts + 1))
  grep -vF -- "${part}" "${TMP_DIR}/Caddyfile.whole" > "${stops}/docker/Caddyfile.prod"
  if BREEZE_API_SLOTS=api-1,api-2 sh "${REPO_ROOT}/${RENDERER}" "${stops}/docker/Caddyfile.prod" >/dev/null 2>&1; then
    fail "the renderer does not need '${part}'; setup must not ask for it"
  fi
  expect_upgrade_stops "a proxy file without '${part}'" "${stops}" 'Caddyfile.prod has no'
done < <(BREEZE_GUIDED_SETUP_LIBRARY_ONLY=true bash -c 'setup="$1"; set --; source "${setup}"; trap - EXIT; printf "%s\n" "${MULTI_API_PROXY_PARTS[@]}"' _ "${SETUP}")
[[ "${parts}" -ge 5 ]] || fail "expected the parts of the proxy file setup looks for, got ${parts}"
cp "${TMP_DIR}/Caddyfile.whole" "${stops}/docker/Caddyfile.prod"
printf 'BREEZE_AI_SLOT=api-9\n' >> "${stops}/.env"
expect_upgrade_stops "an AI slot that is not a slot" "${stops}" 'BREEZE_AI_SLOT'
sed '/^BREEZE_AI_SLOT=/d' "${stops}/.env" > "${TMP_DIR}/env" && cat "${TMP_DIR}/env" > "${stops}/.env"

# The helper only checks the fetched files; none of them runs on the host.
mv "${RELEASE}/${RENDERER}" "${RELEASE}/${RENDERER}.away"
{ printf '#!/bin/sh\n: > "%s"\n' "${TMP_DIR}/renderer-ran"; cat "${RELEASE}/${RENDERER}.away"; } > "${RELEASE}/${RENDERER}"
output="$(STUB_CONFIG_SERVICES="api api-2 worker" upgrade "${stops}")" || fail "--upgrade failed:\n${output}"
[[ ! -e "${TMP_DIR}/renderer-ran" ]] || fail "--upgrade ran the fetched renderer on the host"
mv "${RELEASE}/${RENDERER}.away" "${RELEASE}/${RENDERER}"

rm -f "${stops}/${RENDERER}"
expect_upgrade_stops "--no-download without the renderer" "${stops}" "Missing .*${RENDERER}" --no-download
echo "  OK  --upgrade brings the override of the target release and checks it before anything changes"

# --- 5. a plain run ----------------------------------------------------------
# A second plain run over an install with several API containers, up to the
# generated files (--no-up).
plain="$(new_install plain-multi "COMPOSE_FILE=docker-compose.yml:${OVERRIDE}" \
  "BREEZE_BOOTSTRAP_ADMIN_EMAIL=admin@example.test" "BREEZE_BOOTSTRAP_ADMIN_PASSWORD=a-long-enough-bootstrap-secret-1")"
cp "${REPO_ROOT}/docker-compose.yml" "${plain}/"
cp "${RELEASE}/.env.example" "${plain}/"
# shellcheck disable=SC2120 # extra arguments are optional
plain_run() {
  BREEZE_SETUP_VERSION=0.135.0 BREEZE_SETUP_SECRET_MODE=auto BREEZE_SETUP_STORAGE_MODE="${STUB_STORAGE:-docker}" \
    harness --work-dir "${PLAIN_DIR:-${plain}}" -y "${@---no-up}"
}
output="$(plain_run)" || fail "a plain run with the override failed:\n${output}"
cmp -s "${RELEASE}/${OVERRIDE}" "${plain}/${OVERRIDE}" || fail "a plain run must bring the selected release's ${OVERRIDE}"
cmp -s "${RELEASE}/${RENDERER}" "${plain}/${RENDERER}" || fail "a plain run must bring the selected release's ${RENDERER}"
grep -q "^COMPOSE_FILE=docker-compose.yml:${OVERRIDE}$" "${plain}/.env" || fail "a plain run must keep COMPOSE_FILE in .env"
args="$(with_files "${plain}" docker-compose.yml "${OVERRIDE}")"
grep -qxF -- "${args} config" <<< "$(calls)" || fail "a plain run must validate the whole list; got:\n$(calls)"
grep -qF -- "docker ${args} up -d" <<< "${output}" || fail "the printed start command must name the whole list; got:\n${output}"

# A proxy file the release's renderer refuses stops a plain run as well, before
# the override, its renderer or .env changes.
printf 'not a Breeze Caddyfile\n' > "${plain}/docker/Caddyfile.prod"
printf '# old override\n' > "${plain}/${OVERRIDE}"
before="$(snapshot "${plain}")"
if output="$(plain_run)"; then fail "a plain run with an unusable proxy file must stop:\n${output}"; fi
grep -q 'Caddyfile.prod has no' <<< "${output}" || fail "unexpected message for an unusable proxy file:\n${output}"
[[ "$(snapshot "${plain}")" == "${before}" ]] || fail "a plain run changed files before it checked the proxy file:\n$(diff <(echo "${before}") <(snapshot "${plain}"))"

# The one-time admin values are in every API process and the worker: all of them
# are recreated once the values are gone from .env, not only `api`.
scrub() {
  : > "${STUB_LOG}"
  (
    set -- --work-dir "$1" -y
    export BREEZE_GUIDED_SETUP_LIBRARY_ONLY=true
    # shellcheck source=/dev/null
    source "${SETUP}"
    trap - EXIT
    resolve_install_compose_files
    # shellcheck disable=SC2034
    STACK_STARTED=true
    scrub_bootstrap_env
  ) 2>&1
}
output="$(scrub "${plain}")" || fail "removing the admin values failed:\n${output}"
grep -qxF -- "$(with_files "${plain}" docker-compose.yml "${OVERRIDE}") up -d" <<< "$(calls)" || fail "every container must be recreated without the admin values; got:\n$(calls)"
dir="$(new_install scrub-single "BREEZE_BOOTSTRAP_ADMIN_EMAIL=admin@example.test")"
output="$(scrub "${dir}")" || fail "removing the admin values failed:\n${output}"
grep -qxF -- "$(with_files "${dir}" docker-compose.yml) up -d api" <<< "$(calls)" || fail "one container: only api is recreated, as before; got:\n$(calls)"

# Without the packaged Caddy nothing balances over the slots: say so before
# docker-compose.yml is rewritten for an external proxy.
before="$(snapshot "${plain}")"
if output="$(
  set -- --work-dir "${plain}" -y
  export BREEZE_GUIDED_SETUP_LIBRARY_ONLY=true
  # shellcheck source=/dev/null
  source "${SETUP}"
  resolve_install_compose_files
  # shellcheck disable=SC2034
  REVERSE_PROXY_MODE=npm
  apply_proxy_compose_file 2>&1
)"; then fail "an external proxy with several API containers must be refused:\n${output}"; fi
grep -q 'need the packaged Caddy' <<< "${output}" || fail "unexpected message for an external proxy:\n${output}"
[[ "$(snapshot "${plain}")" == "${before}" ]] || fail "the external-proxy refusal changed files"

# A listed file that does not exist: with slots a plain run stops, without it
# goes on with docker-compose.yml alone.
printf 'COMPOSE_FILE=docker-compose.yml:%s:gone.yml\n' "${OVERRIDE}" >> "${plain}/.env"
expect_refused "slots with a missing file, plain run" "${plain}"
plain_install() {
  local dir
  dir="$(new_install "$1" "BREEZE_BOOTSTRAP_ADMIN_EMAIL=admin@example.test" "BREEZE_BOOTSTRAP_ADMIN_PASSWORD=a-long-enough-bootstrap-secret-1" "COMPOSE_FILE=$2")"
  cp "${REPO_ROOT}/docker-compose.yml" "${dir}/"
  cp "${plain}/.env.example" "${dir}/"
  printf '%s' "${dir}"
}
dir="$(plain_install plain-gone docker-compose.yml:gone.yml)"
output="$(PLAIN_DIR="${dir}" plain_run)" || fail "a plain run with a missing file must go on:\n${output}"
grep -q '^\[warn\] COMPOSE_FILE is not used: .*gone.yml' <<< "${output}" || fail "a plain run must say why it does not use the list:\n${output}"
grep -qF -- "docker $(with_files "${dir}" docker-compose.yml) up -d" <<< "${output}" || fail "a plain run with a missing file must print the start command for docker-compose.yml:\n${output}"

# A plain start with a usable list: the same order, and the same rule.
dir="$(plain_install plain-usable docker-compose.yml:docker-compose.monitoring.yml)"
(
  export STUB_EXTRA_SERVICES="grafana" BREEZE_SETUP_INSTALL_SYSTEMD=false PLAIN_DIR="${dir}"
  args="$(with_files "${dir}" docker-compose.yml docker-compose.monitoring.yml)"
  output="$(STUB_FAIL=" pull " plain_run --no-download)" || fail "a plain run without a registry must go on:\n${output}"
  [[ "$(changes)" == "${args} pull ${OWN}
${args} run
${args} up -d ${OWN}
${args} pull --ignore-pull-failures grafana
${args} up -d --no-deps grafana" ]] || fail "a plain run with a usable list: unexpected calls:\n$(changes)"
) || exit 1

# Setup judges the list by the files and the .env it ends with, not by those it
# finds. A run and the next boot then use the same files. A list that is dropped
# on one side only moves Postgres to another volume, or closes a port.
# same_files LABEL DIR RUN...: RUN and a boot after it must start the whole list.
same_files() {
  local label="$1" dir="$2" output args
  shift 2
  args="$(with_files "${dir}" docker-compose.yml docker-compose.monitoring.yml)"
  output="$("$@")" || fail "${label}: the run failed:\n${output}"
  if grep -q 'COMPOSE_FILE is not used' <<< "${output}"; then fail "${label}: a good list was dropped:\n${output}"; fi
  [[ "$(changes | grep -c ' up ')" -gt 1 && -z "$(changes | grep -vF -- "${args} ")" ]] || fail "${label}: the run must start the whole list:\n$(changes)"
  render_helper "${dir}"
  output="$(helper up)" || fail "${label}: the boot failed:\n${output}"
  [[ "$(changes | grep -c ' up ')" -gt 1 && -z "$(changes | grep -vF -- "${args} ")" ]] || fail "${label}: the boot must start the same files as the run:\n$(changes)"
}
(
  export STUB_EXTRA_SERVICES="grafana" BREEZE_SETUP_INSTALL_SYSTEMD=false
  list=docker-compose.yml:docker-compose.monitoring.yml
  dir="$(plain_install same-no-base "${list}")"
  rm -f "${dir}/docker-compose.yml"
  PLAIN_DIR="${dir}" same_files "docker-compose.yml is not there yet" "${dir}" plain_run -y
  dir="$(plain_install same-blank "${list}")"
  printf 'JWT_SECRET=\n' >> "${dir}/.env"
  STUB_NEEDS=JWT_SECRET PLAIN_DIR="${dir}" same_files "a generated secret is blank" "${dir}" plain_run --no-download
  dir="$(plain_install same-extra-blank "${list}")"
  printf 'GRAFANA_ADMIN_PASSWORD=\n' >> "${dir}/.env"
  STUB_NEEDS=GRAFANA_ADMIN_PASSWORD@monitoring PLAIN_DIR="${dir}" same_files "a generated secret of another file is blank" "${dir}" plain_run --no-download
  dir="$(new_install same-refs "COMPOSE_FILE=${list}")"
  STUB_NEEDS=BREEZE_API_IMAGE_REF STUB_SIGNED_REF=BREEZE_API_IMAGE_REF same_files "--upgrade fills the image references" "${dir}" upgrade "${dir}"
  # Files that never render are the list's fault only if docker-compose.yml does.
  dir="$(new_install same-never "COMPOSE_FILE=${list}")"
  if output="$(STUB_NEEDS=NEVER_SET upgrade "${dir}")"; then fail "--upgrade cannot start files that do not render:\n${output}"; fi
  if grep -q 'COMPOSE_FILE is not used' <<< "${output}"; then fail "docker-compose.yml alone does not render either; the list must stay:\n${output}"; fi
) || exit 1

# The database is compared with the files setup ends with. Local storage in the
# old docker-compose.yml, a named volume in the new one: stop, and put the files
# back, because a reboot would start them.
local_install() {
  local dir
  dir="$(plain_install "$1" "$2")"
  { echo '# Generated by scripts/guided-setup.sh for local storage mode.'; sed 's|- ${POSTGRES_DATA_VOLUME:-postgres_data}:|- ./data/postgres:|' "${REPO_ROOT}/docker-compose.yml"; } > "${dir}/docker-compose.yml"
  mkdir -p "${dir}/data/postgres"
  printf '%s' "${dir}"
}
for list in "" docker-compose.yml docker-compose.yml:docker-compose.monitoring.yml; do
  dir="$(local_install "local-${#list}" "${list}")"
  before="$(snapshot "${dir}")"
  if output="$(STUB_PG_DATA="${dir}/data/postgres" PLAIN_DIR="${dir}" plain_run --download)"; then fail "COMPOSE_FILE=${list}: --download moves the database, the run must stop:\n${output}"; fi
  grep -qF "keep the Postgres data in breeze_postgres_data, but breeze-postgres has it in ${dir}/data/postgres:" <<< "${output}" || fail "unexpected message:\n${output}"
  [[ -z "$(changes)" ]] || fail "COMPOSE_FILE=${list}: the run started something before it stopped:\n$(changes)"
  # Backups and an empty key file are new; nothing that Compose starts from may differ.
  [[ "$(snapshot "${dir}" | grep -v '\.bak\.\|/\.empty-jwk')" == "${before}" ]] || fail "COMPOSE_FILE=${list}: a reboot would start the new files:\n$(diff <(echo "${before}") <(snapshot "${dir}"))"
done
# -y without a storage mode keeps the one of the install, also when the download
# replaces its docker-compose.yml (#15393).
for download in --download --no-download; do
  dir="$(local_install "local-kept${download}" "")"
  output="$(STUB_PG_DATA="${dir}/data/postgres" BREEZE_SETUP_INSTALL_SYSTEMD=false BREEZE_SETUP_STORAGE_MODE= BREEZE_SETUP_VERSION=0.135.0 BREEZE_SETUP_SECRET_MODE=auto \
    harness --work-dir "${dir}" -y "${download}")" || fail "${download}: a local-storage install must stay one:\n${output}"
  grep -q -- '- ./data/postgres:/var/lib/postgresql/data' "${dir}/docker-compose.yml" || fail "${download}: the database moved away from ./data:\n${output}"
  [[ "$(changes | grep -c ' up ')" -gt 0 ]] || fail "${download}: Breeze was not started:\n${output}"
done
# A file that setup replaced twice (a download, then local storage written into
# it) goes back to the first one.
dir="$(plain_install local-twice docker-compose.yml)"
printf '# of the previous release\n' >> "${dir}/docker-compose.yml"
before="$(snapshot "${dir}")"
if output="$(STUB_PG_DATA=breeze_postgres_data STUB_STORAGE=local PLAIN_DIR="${dir}" plain_run --download)"; then fail "local storage moves the database, the run must stop:\n${output}"; fi
grep -q 'Put back as before this run:.* docker-compose.yml' <<< "${output}" || fail "the message must name what was put back:\n${output}"
[[ "$(snapshot "${dir}" | grep '/docker-compose.yml \|/\.env ')" == "$(grep '/docker-compose.yml \|/\.env ' <<< "${before}")" ]] || fail "local storage: a reboot would start the new files:\n$(snapshot "${dir}")"
# .env goes back as well when its owner wanted no backup file of it.
(
  set -- --work-dir "${dir}"
  export BREEZE_GUIDED_SETUP_LIBRARY_ONLY=true
  # shellcheck source=/dev/null
  source "${SETUP}"
  trap - EXIT
  ask_yes_no() { return 1; }
  before="$(snapshot "${dir}")"
  prepare_env_file > /dev/null
  printf 'POSTGRES_DATA_VOLUME=other\n' >> "${ENV_FILE}"
  [[ "$(put_files_back)" == " .env" && "$(snapshot "${dir}")" == "${before}" ]] || fail ".env must go back without a backup file:\n$(snapshot "${dir}")"
) || exit 1
# The reverse: a fresh docker-compose.yml, and setup writes local storage into it.
dir="$(plain_install local-again docker-compose.yml)"
mkdir -p "${dir}/data/postgres"
output="$(STUB_PG_DATA="${dir}/data/postgres" BREEZE_SETUP_INSTALL_SYSTEMD=false PLAIN_DIR="${dir}" STUB_STORAGE=local plain_run --no-download)" || fail "setup puts the database where it is, the run must go on:\n${output}"
if grep -q 'Postgres data in\|Could not tell' <<< "${output}"; then fail "setup puts the database where it is:\n${output}"; fi

# An empty download is found before .env changes.
dir="$(plain_install plain-empty "docker-compose.yml:${OVERRIDE}")"
mv "${RELEASE}/${RENDERER}" "${RELEASE}/${RENDERER}.away"
: > "${RELEASE}/${RENDERER}"
before="$(snapshot "${dir}")"
if output="$(PLAIN_DIR="${dir}" plain_run)"; then fail "a plain run with an empty download must stop:\n${output}"; fi
[[ "$(snapshot "${dir}")" == "${before}" ]] || fail "a plain run changed files before it noticed the empty download:\n$(diff <(echo "${before}") <(snapshot "${dir}"))"
mv "${RELEASE}/${RENDERER}.away" "${RELEASE}/${RENDERER}"

output="$(STUB_FAIL=" config --quiet " harness --work-dir "${dir}" --install-systemd --dry-run || true)"
grep -q 'do not render for Breeze 0.134.0' <<< "${output}" || fail "--install-systemd must name the installed release:\n${output}"
echo "  OK  a plain run uses the list, brings the release's override, and refuses an external proxy with it"

# --- 6. the boot helper -----------------------------------------------------
boot="$(new_install boot-multi "COMPOSE_FILE=docker-compose.yml:${OVERRIDE}")"
render_helper "${boot}"
(
  export STUB_PROJECT=breeze STUB_SERVICES="api worker api-2" STUB_CONFIG_SERVICES="postgres redis binaries-init api web caddy portal api-2 worker api-shared-init"
  args="$(with_files "${boot}" docker-compose.yml "${OVERRIDE}")"
  output="$(helper up)" || fail "helper up failed:\n${output}"
  if [[ -n "$(calls | grep '^compose' | grep -vF -- "${args} ")" ]]; then fail "helper up ran Compose without the list:\n$(calls)"; fi
  for service in api-2 worker; do
    grep -qxF -- "${args} up -d --pull never ${service}" <<< "$(calls)" || fail "helper up did not start ${service}:\n$(calls)"
  done
  : > "${STUB_LOG}"
  helper down > /dev/null || fail "helper down failed"
  grep -qxF -- "${args} down --timeout 60 --remove-orphans" <<< "$(calls)" || fail "helper down ran without the list:\n$(calls)"
  # Files that Compose cannot read are an error here, not a reason to leave the
  # override out.
  for action in up down; do
    : > "${STUB_LOG}"
    if output="$(STUB_FAIL="${OVERRIDE} * config --quiet" helper "${action}")" && [[ "${action}" == "up" ]]; then fail "helper up must fail when the files do not render:\n${output}"; fi
    if [[ -n "$(calls | grep '^compose' | grep -vF -- "${args} ")" ]]; then fail "helper ${action} went on without the override:\n$(calls)"; fi
  done
  grep -qxF -- "${args} down --timeout 60 --remove-orphans" <<< "$(calls)" || fail "helper down must stop Breeze when the files do not render:\n$(calls)"
  # The worker runs every scheduled job: a start that lacks it has failed.
  # It is never repeated with docker-compose.yml alone: that runs the jobs twice.
  for step in "never worker" "--force-recreate api web"; do
    : > "${STUB_LOG}"
    if output="$(STUB_FAIL="${step}" helper up)"; then fail "helper up must fail when '${step}' fails:\n${output}"; fi
    if [[ -n "$(calls | grep '^compose' | grep -vF -- "${args} ")" ]]; then fail "helper up went on without the override after '${step}' failed:\n$(calls)"; fi
  done
) || exit 1

if LC_ALL=C grep -q $'[\001-\010]' "${TMP_DIR}/render/breeze-compose-boot.sh"; then fail "the helper contains control bytes"; fi

# The helper reads .env at boot: a list added after the service was installed counts.
later="$(new_install boot-later)"
render_helper "${later}"
printf 'COMPOSE_FILE="docker-compose.yml:docker-compose.\\$\\\\x.yml"\n' >> "${later}/.env"
printf 'services: {}\n' > "${later}/docker-compose.\$\\x.yml"
helper down > /dev/null || fail "helper down failed"
grep -qxF -- "$(with_files "${later}" docker-compose.yml 'docker-compose.$\x.yml') down --timeout 60 --remove-orphans" <<< "$(calls)" \
  || fail "the helper must read COMPOSE_FILE at boot, not at install:\n$(calls)"

# A list that exists only in the installing shell is kept: systemd has no such shell.
shell_only="$(new_install boot-shell)"
(
  export COMPOSE_FILE="docker-compose.yml:docker-compose.monitoring.yml"
  render_helper "${shell_only}"
) || exit 1
: > "${STUB_LOG}"
helper down > /dev/null || fail "helper down failed"
grep -qxF -- "$(with_files "${shell_only}" docker-compose.yml docker-compose.monitoring.yml) down --timeout 60 --remove-orphans" <<< "$(calls)" \
  || fail "the helper must keep the list of the installing shell:\n$(calls)"
# The boot reads .env, so a list of the shell that .env lacks, or has in another
# form, is named.
for entry in "" "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml:extra.yml" "COMPOSE_FILE='docker-compose.yml:docker-compose.monitoring.yml'"; do
  dir="$(new_install "shell-warning-${#entry}" "${entry}")"
  printf 'services: {}\n' > "${dir}/extra.yml"
  output="$(COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml upgrade "${dir}")" || fail "--upgrade with a list of the shell failed:\n${output}"
  if [[ "${entry}" == *\' ]]; then
    if grep -q '^\[warn\]' <<< "${output}"; then fail "the shell and .env have the same list: no warning is due:\n${output}"; fi
  else
    grep -q '^\[warn\] COMPOSE_FILE of this shell is not in ' <<< "${output}" || fail "'${entry}' in .env, another list in the shell: a warning is due:\n${output}"
  fi
done
# A file of that list that is gone at boot, or a list that went wrong in .env,
# must not keep a one-container install down.
expect_base_boot() {
  local label="$1" dir="$2" output args
  args="$(with_files "${dir}" docker-compose.yml)"
  : > "${STUB_LOG}"
  output="$(helper up)" || fail "${label}: helper up must go on:\n${output}"
  expect_one_warning "${label}" "${output}"
  # `version` and `config --quiet` only look at the list.
  if [[ -n "$(calls | grep '^compose' | grep -vE '^compose version$| config --quiet$' | grep -vF -- "${args} ")" ]]; then fail "${label}: expected docker-compose.yml alone:\n$(calls)"; fi
  grep -qxF -- "${args} up -d --pull never portal" <<< "$(calls)" || fail "${label}: not everything was started:\n$(calls)"
}
rm -f "${shell_only}/docker-compose.monitoring.yml"
expect_base_boot "a file of the installing shell's list is gone" "${shell_only}"
for entry in "${UNUSABLE[@]}"; do
  dir="$(unusable_install "boot-${entry%% *}" "${entry#* }")"
  render_helper "${dir}"
  expect_base_boot "boot, ${entry%% *}" "${dir}"
done
dir="$(new_install boot-render "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
render_helper "${dir}"
STUB_FAIL="docker-compose.monitoring.yml*config --quiet" expect_base_boot "boot, files that do not render together" "${dir}"
# But never on another database than the list has: at boot there is no container
# left to compare with, so the helper knows where the list puts Postgres.
dir="$(new_install boot-moves "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
STUB_RENDERED="$(rendered /srv/pg)" render_helper "${dir}"
: > "${STUB_LOG}"
output="$(STUB_RENDERED="$(rendered /srv/new)" helper up)" || fail "a usable list decides, also after the database was moved by hand:\n${output}"
rm -f "${dir}/docker-compose.monitoring.yml"
: > "${STUB_LOG}"
if output="$(helper up)"; then fail "a boot without the list must not start another database:\n${output}"; fi
[[ -z "$(changes)" ]] || fail "a boot without the list started something:\n$(changes)"
grep -q 'breeze_postgres_data.*/srv/pg' <<< "${output}" || fail "the helper must name both places:\n${output}"
: > "${STUB_LOG}"
output="$(helper down)" || fail "a shutdown without the list must still stop Breeze:\n${output}"
grep -q ' down --timeout 60' "${STUB_LOG}" || fail "a shutdown without the list must still stop Breeze:\n$(calls)"
STUB_RENDERED_BASE="$(rendered /srv/pg)" expect_base_boot "boot, docker-compose.yml has the database in the same place" "${dir}"
# A list that switches the bundled Postgres off has its database elsewhere.
dir="$(new_install boot-no-postgres "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
STUB_RENDERED='{"services":{"api":{}}}' render_helper "${dir}"
rm -f "${dir}/docker-compose.monitoring.yml"
if output="$(helper up)"; then fail "a boot without the list must not start a Postgres that the list switches off:\n${output}"; fi
[[ -z "$(changes)" ]] || fail "a boot without the list started something:\n$(changes)"
# With no bundled Postgres in docker-compose.yml either, there is nothing to start wrongly.
printf 'services: {}\n' > "${dir}/docker-compose.monitoring.yml"
(
  export STUB_RENDERED='{"services":{"api":{}}}' STUB_RENDERED_BASE='{"services":{"api":{}}}'
  render_helper "${dir}"
  rm -f "${dir}/docker-compose.monitoring.yml"
  expect_base_boot "boot, no Postgres in any file" "${dir}"
) || exit 1
# A list that leaves Postgres where docker-compose.yml has it changes nothing here,
# also after POSTGRES_DATA_VOLUME has changed.
dir="$(new_install boot-alt "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
render_helper "${dir}"
rm -f "${dir}/docker-compose.monitoring.yml"
STUB_RENDERED_BASE="$(rendered postgres_data_alt)" expect_base_boot "boot, another data volume since the setup run" "${dir}"
# A usable list at boot: Breeze's own services in the order and with the rules of
# docker-compose.yml alone, then the rest, which can fail nothing.
extra="$(new_install boot-extra "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
render_helper "${extra}"
(
  export STUB_EXTRA_SERVICES="grafana loki"
  up="$(with_files "${extra}" docker-compose.yml docker-compose.monitoring.yml) up -d --pull never"
  boot() {
    : > "${STUB_LOG}"
    helper up
  }
  own_boot="${up} postgres redis
${up} --force-recreate binaries-init
${up} --force-recreate api web
${up} --force-recreate caddy
${up} portal"
  up_extra="${up/ -d/ -d --no-deps}"
  extra_boot="
${up_extra} grafana
${up_extra} loki"
  output="$(boot)" || fail "helper up with a usable list failed:\n${output}"
  [[ -z "${output}" && "$(changes)" == "${own_boot}${extra_boot}" ]] || fail "helper up with a usable list: unexpected output or calls:\n${output}\n$(changes)"
  output="$(STUB_FAIL="never grafana" boot)" || fail "helper up must not fail for grafana:\n${output}"
  grep -q '^\[warn\] Not running: grafana\. .*up -d grafana$' <<< "${output}" || fail "helper up must name what did not start and what to try:\n${output}"
  [[ "$(changes)" == "${own_boot}${extra_boot}" ]] || fail "helper up must go on after grafana failed:\n$(changes)"
  for step in "never postgres redis" "--force-recreate binaries-init" "--force-recreate api web" "--force-recreate caddy" "never portal"; do
    if output="$(STUB_FAIL="${step}" boot)"; then fail "helper up must fail when '${step}' fails:\n${output}"; fi
    [[ "$(changes | tail -1)" == *"${step}" && "$(changes | grep -c -- "${step}")" == 1 ]] || fail "helper up must stop at '${step}':\n$(changes)"
  done
  output="$(STUB_OFF=web boot)" || fail "helper up without web failed:\n${output}"
  [[ "$(changes)" == "${own_boot/api web/api}${extra_boot}" ]] || fail "helper up started a service that another file switches off:\n$(changes)"
  output="$(STUB_OFF=binaries-init boot)" || fail "helper up without binaries-init failed:\n${output}"
  if grep -q 'binaries-init\|recreate$' <<< "$(changes)"; then fail "helper up without binaries-init: unexpected calls:\n$(changes)"; fi
) || exit 1

# Slots turned on without the list: neither `up` nor `down` touches the stack.
stale="$(new_install boot-stale)"
render_helper "${stale}"
(
  export STUB_PROJECT=breeze STUB_SERVICES="api worker api-2"
  for action in up down; do
    : > "${STUB_LOG}"
    if output="$(helper "${action}")"; then fail "helper ${action} must refuse:\n${output}"; fi
    grep -q "COMPOSE_FILE=docker-compose.yml:${OVERRIDE}" <<< "${output}" || fail "helper ${action} must say what to set:\n${output}"
    if grep -q '^compose' <<< "$(calls)"; then fail "helper ${action} called Compose before it refused:\n$(calls)"; fi
  done
) || exit 1
echo "  OK  the boot helper uses the same list, read at boot, and goes on or refuses the same way"

# --- 7. a one-container install without a list -------------------------------
# These are the calls of the release before #15338, argument for argument.
single="$(new_install single)"
args="$(with_files "${single}" docker-compose.yml)"
expect_calls() {
  local label="$1" expected="$2"
  [[ "$(calls)" == "${expected}" ]] || fail "${label}: the calls changed:\n$(diff <(echo "${expected}") <(calls))"
}
render_helper "${single}"
output="$(helper up)" || fail "helper up failed:\n${output}"
[[ -z "${output}" ]] || fail "helper up on a one-container install must print nothing; got:\n${output}"
expect_calls "helper up" "info
${args} config --quiet
${args} up -d --pull never postgres redis
${args} up -d --pull never --force-recreate binaries-init
${args} up -d --pull never --force-recreate api web
${args} config --services
${args} up -d --pull never --force-recreate caddy
${args} config --services
${args} up -d --pull never portal"
: > "${STUB_LOG}"
helper down > /dev/null || fail "helper down failed"
expect_calls "helper down" "info
${args} down --timeout 60 --remove-orphans"

before="$(snapshot "${single}" | grep -v ' ./.env ' | grep -v '^\./\.env ')"
output="$(upgrade "${single}")" || fail "--upgrade of a one-container install failed:\n${output}"
if grep -Eqi 'multi-api|COMPOSE_FILE|slot' <<< "${output}"; then
  fail "--upgrade of a one-container install must not talk about several API containers:\n${output}"
fi
expect_base_upgrade "--upgrade" "${single}"
# compose version, pull, run, up and inspect: nothing else is asked either.
[[ "$(calls | grep -c .)" == 5 ]] || fail "--upgrade made another call:\n$(calls)"
[[ "$(snapshot "${single}" | grep -v '^\./\.env')" == "${before}" ]] || fail "--upgrade changed files other than .env"
# When Docker does not list its containers, a run goes on as before it was asked:
# an --upgrade that starts nothing, or the boot service installed with sudo, needs
# no access to Docker.
export STUB_FAIL=" ps -a "
for mode in "--upgrade 0.135.0" "--upgrade 0.135.0 --no-up" "--install-systemd --dry-run"; do
  # shellcheck disable=SC2086 # a word list
  output="$(harness --work-dir "${single}" -y ${mode})" || fail "${mode} must not need the list of containers:\n${output}"
  if grep -q 'stub docker\|API containers' <<< "${output}"; then fail "${mode} must not mention it:\n${output}"; fi
done
render_helper "${single}"
output="$(helper up)" || fail "helper up must not need the list of containers:\n${output}"
echo "  OK  a one-container install gets exactly the Compose calls it got before"

printf 'guided setup Compose file list guard passed\n'
