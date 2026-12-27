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
#      run goes on with docker-compose.yml alone, as before there was a list;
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
# docker-compose.monitoring.yml adds to that list, first. STUB_API_STATE: running,
# restart count and health of breeze-api. STUB_FAIL: a pattern (glob) of calls that
# fail; STUB_FAIL_END: of calls that end like that.
STUB_BIN="${TMP_DIR}/stub-bin"
STUB_LOG="${TMP_DIR}/docker.log"
export STUB_LOG
mkdir -p "${STUB_BIN}"
cat > "${STUB_BIN}/docker" <<'STUB'
#!/usr/bin/env bash
line="$(printf '%q ' "$@")"
printf '%s\n' "${line% }" >> "${STUB_LOG:?}"
# shellcheck disable=SC2053 # a glob
if [[ -n "${STUB_FAIL:-}" && " $* " == *${STUB_FAIL}* || -n "${STUB_FAIL_END:-}" && "$*" == *${STUB_FAIL_END} ]]; then
  echo "stub docker: injected failure" >&2
  exit 1
fi
case "$1" in
  ps)
    [[ " $* " == *" label=com.docker.compose.project=${STUB_PROJECT:-none} "* ]] || exit 0
    for service in ${STUB_SERVICES:-}; do
      echo "com.docker.compose.oneoff=False,com.docker.compose.service=${service},com.docker.compose.version=2.40.3"
    done
    ;;
  inspect) if [[ "$*" == *RestartCount* ]]; then echo "${STUB_API_STATE:-true 0 healthy}"; exit 0; fi
    if [[ -n "${STUB_UNHEALTHY:-}" && "$*" == *"id-of-${STUB_UNHEALTHY}" ]]; then echo starting; else echo healthy; fi ;;
  compose)
    if [[ " $* " == *" config --services "* ]]; then
      # shellcheck disable=SC2086 # a word list
      [[ "$*" != *docker-compose.monitoring.yml* || -z "${STUB_EXTRA_SERVICES:-}" ]] || printf '%s\n' ${STUB_EXTRA_SERVICES}
      # shellcheck disable=SC2086 # a word list
      printf '%s\n' ${STUB_CONFIG_SERVICES:-postgres redis binaries-init api web caddy portal}
    elif [[ " $* " == *" ps -q "* ]]; then
      echo "id-of-${*: -1}"
    fi
    ;;
esac
STUB
chmod +x "${STUB_BIN}/docker"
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
  # Podman's docker command prints the labels as a map.
  cp "${STUB_BIN}/docker" "${TMP_DIR}/stub-docker"
  sed 's/echo "com.docker.compose.oneoff=False,com.docker.compose.service=${service},.*/echo "map[com.docker.compose.oneoff:False com.docker.compose.service:${service} com.docker.compose.version:2]"/' "${TMP_DIR}/stub-docker" > "${STUB_BIN}/docker"
  grep -q 'map\[' "${STUB_BIN}/docker" || fail "the stub was not changed"
  STUB_PROJECT=breeze STUB_SERVICES="api api-2" expect_refused "--upgrade, api-2 exists, labels as a map" "${running}" --upgrade 0.135.0
  cp "${TMP_DIR}/stub-docker" "${STUB_BIN}/docker"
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
(
  export STUB_FAIL=" ps -a "
  before="$(snapshot "${running}")"
  if output="$(bash "${SETUP}" --work-dir "${running}" -y --upgrade 0.135.0 2>&1)"; then
    fail "--upgrade must stop when Docker cannot say which containers exist"
  fi
  grep -q 'which containers' <<< "${output}" || fail "unexpected message for a failed container query:\n${output}"
  [[ "$(snapshot "${running}")" == "${before}" ]] || fail "a failed container query changed files"
  # --no-up starts nothing and never needed Docker: no word about it.
  output="$(BREEZE_SETUP_RELEASE_DOWNLOAD_BASE="file://${TMP_DIR}/none" bash "${SETUP}" --work-dir "${running}" -y --upgrade 0.135.0 --no-up 2>&1)" || true
  if grep -Eq 'API containers|which containers|stub docker' <<< "${output}"; then fail "--no-up without Docker must not mention containers:\n${output}"; fi
) || exit 1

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
configure_signed_release_image_refs() { echo "SIGNATURE STEP"; [[ -z "${STUB_BAD_SIGNATURE:-}" ]] || fail "bad signature"; }
commit_release_manifest_pair() { :; }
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
  actual="$(calls | grep -vE '^compose version$|\.yml --env-file .* config --quiet$|\.yml --env-file .*\.env\.upgrade\.[A-Za-z0-9]+ pull$')"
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

# An image of an extra file that cannot be pulled is found before .env is pinned,
# and the upgrade goes on without that file.
dir="$(new_install fallback-pull "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
output="$(STUB_FAIL="docker-compose.monitoring.yml* pull " upgrade "${dir}")" || fail "an image of an extra file must not stop --upgrade:\n${output}"
expect_one_warning "an extra image that cannot be pulled" "${output}"
expect_base_upgrade "an extra image that cannot be pulled" "${dir}"
grep -q '^BREEZE_VERSION=0.135.0$' "${dir}/.env" || fail "--upgrade did not finish without the extra file"
# The same for a container of an extra file that does not start.
dir="$(new_install fallback-up "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
output="$(STUB_FAIL="docker-compose.monitoring.yml*up -d" upgrade "${dir}")" || fail "a container of an extra file must not stop --upgrade:\n${output}"
expect_one_warning "an extra container that does not start" "${output}"
grep -qxF -- "$(with_files "${dir}" docker-compose.yml) up -d" <<< "$(calls)" || fail "--upgrade must start docker-compose.yml alone; got:\n$(calls)"
if output="$(STUB_FAIL="up -d" upgrade "${dir}")"; then fail "--upgrade must fail when docker-compose.yml alone does not start either:\n${output}"; fi
# A container of an extra file alone: Breeze's own are started with the whole list.
dir="$(new_install extra-only "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
output="$(STUB_FAIL_END="docker-compose.monitoring.yml*up -d" upgrade "${dir}")" || fail "a container of an extra file must not stop --upgrade:\n${output}"
grep -q '^\[warn\] Not every container' <<< "${output}" || fail "--upgrade must say that a container did not start:\n${output}"
grep -qxF -- "$(with_files "${dir}" docker-compose.yml docker-compose.monitoring.yml) up -d postgres redis binaries-init api web caddy portal" <<< "$(calls)" \
  || fail "--upgrade must start Breeze's own services with the whole list; got:\n$(calls)"
if grep -qxF -- "$(with_files "${dir}" docker-compose.yml) up -d" <<< "$(calls)"; then fail "the list was dropped although only an extra container failed:\n$(calls)"; fi
# The API takes long to start (a migration): the list is not at fault, and
# docker-compose.yml alone would recreate the container halfway.
for state in "true 0 starting" "true 0 unhealthy"; do
  if output="$(STUB_API_STATE="${state}" STUB_FAIL="up -d" upgrade "${dir}")"; then fail "--upgrade must fail while the API is '${state}':\n${output}"; fi
  [[ "$(calls | grep -c ' up -d')" == 1 ]] || fail "an API that is '${state}' must not be started again:\n$(calls)"
done
# The registry does not answer: no file is at fault, and nothing has changed yet.
dir="$(new_install registry-down "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
before="$(snapshot "${dir}")"
if output="$(STUB_FAIL=" pull " upgrade "${dir}")"; then fail "--upgrade must stop when no image can be pulled:\n${output}"; fi
if grep -q 'COMPOSE_FILE is not used' <<< "${output}"; then fail "a registry that does not answer is not the list's fault:\n${output}"; fi
[[ "$(snapshot "${dir}")" == "${before}" ]] || fail "a registry that does not answer left files changed"
# A list that can be used is used.
dir="$(new_install usable "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
output="$(upgrade "${dir}")" || fail "--upgrade with a usable list failed:\n${output}"
if grep -q '^\[warn\]' <<< "${output}"; then fail "a usable list needs no warning:\n${output}"; fi
args="$(with_files "${dir}" docker-compose.yml docker-compose.monitoring.yml)"
for call in pull "up -d"; do
  grep -qxF -- "${args} ${call}" <<< "$(calls)" || fail "a usable list must be used: expected '${args} ${call}'; got:\n$(calls)"
done
echo "  OK  one API container with a list that cannot be used: one warning, then the calls it got before"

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
# A short one: setup compares every key after each write, and the real file has hundreds.
printf 'BREEZE_VERSION=\nCOMPOSE_PROJECT_NAME=breeze\n# COMPOSE_FILE=docker-compose.yml:other.yml\n' > "${plain}/.env.example"
# shellcheck disable=SC2120 # extra arguments are optional
plain_run() {
  BREEZE_SETUP_VERSION=0.135.0 BREEZE_SETUP_SECRET_MODE=auto BREEZE_SETUP_STORAGE_MODE=docker \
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

# An image of an extra file that cannot be pulled must not keep Breeze from starting.
dir="$(plain_install plain-pull docker-compose.yml:docker-compose.monitoring.yml)"
output="$(STUB_FAIL="docker-compose.monitoring.yml* pull " BREEZE_SETUP_INSTALL_SYSTEMD=false PLAIN_DIR="${dir}" plain_run --no-download)" \
  || fail "a plain run with an extra image that cannot be pulled must go on:\n${output}"
for call in pull "up -d"; do
  grep -qxF -- "$(with_files "${dir}" docker-compose.yml) ${call}" <<< "$(calls)" || fail "a plain run must go on with docker-compose.yml alone; got:\n$(calls)"
done
if grep -q 'docker-compose.monitoring.yml.* up -d$' <<< "$(calls)"; then fail "a plain run started the whole list without its images:\n$(calls)"; fi
# No registry at all: the images may be here already, so the list stays.
output="$(STUB_FAIL=" pull " BREEZE_SETUP_INSTALL_SYSTEMD=false PLAIN_DIR="${dir}" plain_run --no-download)" || fail "a plain run without a registry must go on:\n${output}"
grep -qxF -- "$(with_files "${dir}" docker-compose.yml docker-compose.monitoring.yml) up -d" <<< "$(calls)" || fail "a plain run without a registry must keep the list; got:\n$(calls)"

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
# A service of another file that does not start must not keep Breeze's own down.
extra="$(new_install boot-extra "COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml")"
render_helper "${extra}"
(
  export STUB_EXTRA_SERVICES="grafana loki"
  args="$(with_files "${extra}" docker-compose.yml docker-compose.monitoring.yml)"
  output="$(STUB_FAIL="never grafana" helper up)" || fail "helper up must go on without grafana:\n${output}"
  grep -q '\[warn\].*grafana' <<< "${output}" || fail "helper up must name the service that did not start:\n${output}"
  for service in loki portal; do
    grep -qxF -- "${args} up -d --pull never ${service}" <<< "$(calls)" || fail "helper up did not start ${service} after grafana failed:\n$(calls)"
  done
  if output="$(STUB_FAIL="never portal" helper up)"; then fail "helper up must fail when a service of docker-compose.yml does not start:\n${output}"; fi
) || exit 1
# An extra file can also break a service of docker-compose.yml (a port that is
# taken): the start is repeated with docker-compose.yml alone.
for step in "never postgres redis" "--force-recreate binaries-init" "--force-recreate api web" "--force-recreate caddy" "never portal"; do
  : > "${STUB_LOG}"
  output="$(STUB_FAIL="docker-compose.monitoring.yml*${step}" helper up)" || fail "helper up must go on with docker-compose.yml when '${step}' fails:\n${output}"
  expect_one_warning "boot, '${step}' fails with the extra file" "${output}"
  for call in "--force-recreate api web" "--force-recreate caddy" "portal"; do
    grep -qxF -- "$(with_files "${extra}" docker-compose.yml) up -d --pull never ${call}" <<< "$(calls)" || fail "helper up did not repeat '${call}' after '${step}' failed:\n$(calls)"
  done
done
# Named in the list already: no advice to list it.
printf 'services: {}\n' > "${extra}/docker-compose.override.yml"
printf 'COMPOSE_FILE=docker-compose.yml:docker-compose.override.yml\n' >> "${extra}/.env"
output="$(STUB_FAIL="docker-compose.override.yml*--force-recreate api web" helper up)" || fail "helper up must go on without docker-compose.override.yml:\n${output}"
if grep -q 'is here too' <<< "${output}"; then fail "the warning advises to list a file that is listed:\n${output}"; fi
: > "${STUB_LOG}"
if output="$(STUB_API_STATE="true 0 starting" STUB_FAIL="--force-recreate api web" helper up)"; then fail "helper up must fail while the API is still starting:\n${output}"; fi
[[ "$(calls | grep -c 'force-recreate api web')" == 1 ]] || fail "helper up recreated an API that was still starting:\n$(calls)"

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
  : > "${STUB_LOG}"
  if output="$(STUB_FAIL=" ps -a " helper up)"; then fail "helper up must stop when Docker cannot say which containers exist:\n${output}"; fi
  if grep -q '^compose' <<< "$(calls)"; then fail "helper up called Compose although it could not check:\n$(calls)"; fi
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
run_call="$(calls | grep ' run --rm ')"
[[ "${run_call}" == "${args} run --rm --no-deps -T --entrypoint sh binaries-init -c "* && "${run_call}" != *$'\n'* ]] || fail "--upgrade: unexpected container run:\n${run_call}"
expect_calls "--upgrade" "compose version
${args} pull
${run_call}
${args} up -d
$(calls | grep '^inspect ')"
[[ "$(calls | grep -c '^inspect ')" == 1 ]] || fail "--upgrade must wait for the API container only:\n$(calls)"
[[ "$(snapshot "${single}" | grep -v '^\./\.env')" == "${before}" ]] || fail "--upgrade changed files other than .env"
echo "  OK  a one-container install gets exactly the Compose calls it got before"

printf 'guided setup Compose file list guard passed\n'
