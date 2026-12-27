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
#      docker-compose.yml; separators, relative paths, spaces, quotes;
#   2. the refusal: several API containers but no multi-API override in the
#      list stops every mode before it changes anything;
#   3. --upgrade: the override and its renderer come from the target release,
#      are checked before .env changes, and every Compose call has the list;
#   4. the boot helper: the same list and the same refusal at boot;
#   5. a one-container install gets exactly the Compose calls it got before.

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
# a service that never becomes healthy. STUB_FAIL: a pattern of calls that fail.
STUB_BIN="${TMP_DIR}/stub-bin"
STUB_LOG="${TMP_DIR}/docker.log"
export STUB_LOG
mkdir -p "${STUB_BIN}"
cat > "${STUB_BIN}/docker" <<'STUB'
#!/usr/bin/env bash
line="$(printf '%q ' "$@")"
printf '%s\n' "${line% }" >> "${STUB_LOG:?}"
if [[ -n "${STUB_FAIL:-}" && " $* " == *"${STUB_FAIL}"* ]]; then
  echo "stub docker: injected failure" >&2
  exit 1
fi
case "$1" in
  ps)
    [[ " $* " == *" label=com.docker.compose.project=${STUB_PROJECT:-none} "* ]] || exit 0
    # shellcheck disable=SC2086 # a word list
    printf '%s\n' ${STUB_SERVICES:-}
    ;;
  inspect) if [[ -n "${STUB_UNHEALTHY:-}" && "$*" == *"id-of-${STUB_UNHEALTHY}" ]]; then echo starting; else echo healthy; fi ;;
  compose)
    if [[ " $* " == *" config --services "* ]]; then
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

dir="$(new_install list-separator "COMPOSE_PATH_SEPARATOR=;" "COMPOSE_FILE=docker-compose.yml;docker-compose.monitoring.yml")"
expect_list "COMPOSE_PATH_SEPARATOR from .env" "${dir}" 'W/docker-compose.yml\nW/docker-compose.monitoring.yml'
(
  export COMPOSE_PATH_SEPARATOR='||' COMPOSE_FILE='docker-compose.yml||docker-compose.monitoring.yml'
  expect_list "the environment wins over .env" "${dir}" 'W/docker-compose.yml\nW/docker-compose.monitoring.yml'
) || exit 1
dir="$(new_install list-environment "COMPOSE_FILE=docker-compose.yml:${OVERRIDE}")"
(
  export COMPOSE_FILE="docker-compose.yml"
  expect_list "the environment wins over .env (one file)" "${dir}" 'W/docker-compose.yml'
) || exit 1

dir="$(new_install list-foreign "COMPOSE_FILE=docker-compose.monitoring.yml")"
grep -q 'does not list .*docker-compose.yml' <<< "$(resolved "${dir}")" \
  || fail "a list without docker-compose.yml must be refused; got:\n$(resolved "${dir}")"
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
  STUB_SERVICES="api api-shared-init"
  expect_refused "--upgrade, api-shared-init exists" "${running}" --upgrade 0.135.0
) || exit 1
(
  # Another project's api-2 is not this install's, and a split worker is not a slot.
  export STUB_PROJECT=other STUB_SERVICES="api-2"
  [[ "$(resolved "${running}")" == "W/docker-compose.yml" ]] || fail "another project's api-2 must not refuse this install"
  STUB_PROJECT=breeze STUB_SERVICES="api worker"
  [[ "$(resolved "${running}")" == "W/docker-compose.yml" ]] || fail "one API container with a split worker must not be refused"
) || exit 1
(
  export STUB_FAIL=" ps -a "
  before="$(snapshot "${running}")"
  if output="$(bash "${SETUP}" --work-dir "${running}" -y --upgrade 0.135.0 2>&1)"; then
    fail "--upgrade must stop when Docker cannot say which containers exist"
  fi
  grep -q 'which containers' <<< "${output}" || fail "unexpected message for a failed container query:\n${output}"
  [[ "$(snapshot "${running}")" == "${before}" ]] || fail "a failed container query changed files"
  # --no-up starts nothing and never needed Docker: it goes on, but says that the
  # commands it prints are for one API container.
  status=0
  output="$(BREEZE_SETUP_RELEASE_DOWNLOAD_BASE="file://${TMP_DIR}/none" bash "${SETUP}" --work-dir "${running}" -y --upgrade 0.135.0 --no-up 2>&1)" || status=$?
  grep -q 'do not use the start commands' <<< "${output}" || fail "--no-up must warn when Docker cannot say which containers exist:\n${output}"
) || exit 1
echo "  OK  several API containers without the override in the list stop every mode, with nothing changed"

# --- 3. --upgrade -----------------------------------------------------------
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
configure_signed_release_image_refs() { :; }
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
printf 'not a Breeze Caddyfile\n' > "${stops}/docker/Caddyfile.prod"
expect_upgrade_stops "a proxy file the renderer refuses" "${stops}" 'Caddyfile.prod'
rm -f "${stops}/${RENDERER}"
expect_upgrade_stops "--no-download without the renderer" "${stops}" "Missing .*${RENDERER}" --no-download
gone="$(new_install upgrade-gone "COMPOSE_FILE=docker-compose.yml:other.yml")"
expect_upgrade_stops "a listed file that does not exist" "${gone}" 'other.yml'
echo "  OK  --upgrade brings the override of the target release and checks it before anything changes"

# --- 3b. a plain run ---------------------------------------------------------
# A second plain run over an install with several API containers, up to the
# generated files (--no-up).
plain="$(new_install plain-multi "COMPOSE_FILE=docker-compose.yml:${OVERRIDE}" \
  "BREEZE_BOOTSTRAP_ADMIN_EMAIL=admin@example.test" "BREEZE_BOOTSTRAP_ADMIN_PASSWORD=a-long-enough-bootstrap-secret-1")"
cp "${REPO_ROOT}/docker-compose.yml" "${plain}/"
# A short one: setup compares every key after each write, and the real file has hundreds.
printf 'BREEZE_VERSION=\nCOMPOSE_PROJECT_NAME=breeze\n# COMPOSE_FILE=docker-compose.yml:other.yml\n' > "${plain}/.env.example"
plain_run() {
  BREEZE_SETUP_VERSION=0.135.0 BREEZE_SETUP_SECRET_MODE=auto BREEZE_SETUP_STORAGE_MODE=docker \
    harness --work-dir "${plain}" -y --no-up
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
grep -q 'Caddyfile.prod (reason above)' <<< "${output}" || fail "unexpected message for an unusable proxy file:\n${output}"
[[ "$(snapshot "${plain}")" == "${before}" ]] || fail "a plain run changed files before it checked the proxy file:\n$(diff <(echo "${before}") <(snapshot "${plain}"))"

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
echo "  OK  a plain run uses the list, brings the release's override, and refuses an external proxy with it"

# --- 4. the boot helper -----------------------------------------------------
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
) || exit 1

if LC_ALL=C grep -q $'[\001-\010]' "${TMP_DIR}/render/breeze-compose-boot.sh"; then fail "the helper contains control bytes"; fi

# The helper reads .env at boot: a list added after the service was installed counts.
later="$(new_install boot-later)"
render_helper "${later}"
printf 'COMPOSE_FILE="docker-compose.yml:docker-compose.\\$\\\\x.yml"\n' >> "${later}/.env"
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
echo "  OK  the boot helper uses the same list, read at boot, and refuses the same way"

# --- 5. a one-container install ---------------------------------------------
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
