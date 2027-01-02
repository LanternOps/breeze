#!/usr/bin/env bash

set -euo pipefail
umask 077

REMOTE_BASE_OVERRIDE="${BREEZE_SETUP_REMOTE_BASE:-}"
REMOTE_BASE="${REMOTE_BASE_OVERRIDE}"
WORK_DIR="${BREEZE_SETUP_DIR:-$(pwd)}"
ENV_FILE=""
ENV_FILE_CREATED="false"
YES_MODE="false"
NO_UP="false"
DRY_RUN="${BREEZE_SETUP_DRY_RUN:-false}"
INSTALL_SYSTEMD_ONLY="false"
RENDER_SYSTEMD_DIR=""
DOWNLOAD_MODE="ask"
SECRET_MODE="${BREEZE_SETUP_SECRET_MODE:-}"
STORAGE_MODE="${BREEZE_SETUP_STORAGE_MODE:-}"
# What the docker-compose.yml has that this run finds; -y keeps it.
INSTALLED_STORAGE_MODE="docker"
INSTALL_SYSTEMD="${BREEZE_SETUP_INSTALL_SYSTEMD:-}"
SYSTEMD_SERVICE_NAME="${BREEZE_SETUP_SYSTEMD_SERVICE_NAME:-breeze-rmm}"
SYSTEMD_HELPER_FILE="${BREEZE_SETUP_SYSTEMD_HELPER_FILE:-/usr/local/lib/${SYSTEMD_SERVICE_NAME}/breeze-compose-boot.sh}"
# --upgrade [VERSION] (#7024): move an existing install to another signed
# release. See run_upgrade.
UPGRADE_MODE="false"
UPGRADE_TARGET_VERSION=""
ALLOW_DOWNGRADE="false"
UPGRADE_STAGED_ENV=""
# --allow-unverified-release: install a version setup cannot verify anyway (a
# release older than SIGNED_IMAGE_INVENTORY_MIN_VERSION, or a tag that is not
# an exact release), from its unverified image tags. Fresh installs only. See
# require_verifiable_release.
ALLOW_UNVERIFIED_RELEASE="false"

MIN_CPU_CORES="${BREEZE_SETUP_MIN_CPU_CORES:-2}"
MIN_RAM_MB="${BREEZE_SETUP_MIN_RAM_MB:-4096}"
RECOMMENDED_RAM_MB="${BREEZE_SETUP_RECOMMENDED_RAM_MB:-8192}"
MIN_DISK_GB="${BREEZE_SETUP_MIN_DISK_GB:-20}"

BOOTSTRAP_EMAIL=""
BOOTSTRAP_PASSWORD=""
BOOTSTRAP_NAME=""
BOOTSTRAP_SCRUBBED="false"
STACK_STARTED="false"
RELEASE_VERIFY_TMP=""
# A verified release manifest pair waiting for .env to pin its release (#11870).
PENDING_MANIFEST_PAIR_DIR=""
# SHA-256 of the manifest this script kept before this run replaced or removed
# it ("unreadable" when it could not be hashed), so a pair found in the binaries
# volume can be told apart from one this script did not stage.
PREVIOUS_KEPT_MANIFEST_SHA256=""
# The target release's files for several API containers, downloaded and checked
# before they replace the installed ones. See stage_multi_api_files.
MULTI_API_STAGE_DIR=""
REVERSE_PROXY_MODE="caddy"
REVERSE_PROXY_LABEL="Packaged Caddy"
REVERSE_PROXY_EXTERNAL_CIDRS=""
STORAGE_MODE_LABEL="Docker named volumes"
PROXY_BIND_HOST="${BREEZE_SETUP_PROXY_BIND_HOST:-127.0.0.1}"
PROXY_TARGET_HOST="${BREEZE_SETUP_PROXY_TARGET_HOST:-}"
API_HOST_PORT="${BREEZE_SETUP_API_HOST_PORT:-3001}"
WEB_HOST_PORT="${BREEZE_SETUP_WEB_HOST_PORT:-4321}"
# BREEZE_SETUP_VERSION preselects the release (skips the GitHub/GHCR lookups) —
# used by CI to run the installer against locally built images.
SELECTED_BREEZE_VERSION="${BREEZE_SETUP_VERSION:-}"
# First release that publishes release-artifact-manifest.json with signed OCI
# image digests and ships scripts/release/verify-release-images.sh. Releases
# before this floor have nothing to download or verify: template downloads are
# pinned to the SELECTED release tag (resolve_template_remote_base), so an
# older tag's raw.githubusercontent.com tree never contains that script, and
# no older GitHub Release publishes a signed manifest. Release signatures only
# cover the server container images from this floor on, so an older release
# (or a version that is not an exact release) is refused unless the operator
# passes --allow-unverified-release; with it, image refs track the release tag
# unverified. At/above the floor, configure_signed_release_image_refs is the
# fail-closed source of truth.
SIGNED_IMAGE_INVENTORY_MIN_VERSION="0.112.0"
BACK_STATUS=42
BOOTSTRAP_ENV_KEYS=(
  BREEZE_BOOTSTRAP_ADMIN_EMAIL
  BREEZE_BOOTSTRAP_ADMIN_PASSWORD
  BREEZE_BOOTSTRAP_ADMIN_NAME
)

if [[ -t 1 ]]; then
  C_OK=$'\033[32m'
  C_WARN=$'\033[33m'
  C_ERR=$'\033[31m'
  C_BOLD=$'\033[1m'
  C_DIM=$'\033[2m'
  C_RESET=$'\033[0m'
else
  C_OK=""
  C_WARN=""
  C_ERR=""
  C_BOLD=""
  C_DIM=""
  C_RESET=""
fi

usage() {
  cat <<'EOF'
Guided Breeze self-host setup.

Usage:
  bash scripts/guided-setup.sh [options]
  bash scripts/guided-setup.sh --upgrade [VERSION] [-y] [--no-up]

Options:
  --upgrade [VERSION]  Upgrade an existing install to VERSION (default: the latest
                       published release). Verifies that release's signed image
                       inventory, backs up .env, rewrites BREEZE_VERSION and the
                       four BREEZE_*_IMAGE_REF digests together, then pulls and
                       restarts. `docker compose pull` alone never upgrades a
                       digest-pinned install. Does not modify docker-compose.yml.
  --allow-downgrade    With --upgrade, allow a target older than the current
                       BREEZE_VERSION. Migrations are forward-only; restore the
                       matching database backup before running an older release.
  --allow-unverified-release
                       Install a version setup cannot verify: a release older than
                       0.112.0 (release signatures only cover the server container
                       images from 0.112.0 on), or a tag that is not an exact
                       release, such as a locally built image. Refused by default;
                       with this flag setup warns and uses the unverified image
                       tags. Not valid with --upgrade.
  --work-dir DIR       Directory that should contain docker-compose.yml and .env.
                       Defaults to the current directory.
  --env-file FILE      Environment file to create/update. Defaults to WORK_DIR/.env.
  --download           Download docker-compose.yml and .env.example without prompting.
  --no-download        Do not download templates; fail if they are missing.
  --no-up              Generate/validate .env but do not pull images or start Compose.
  --dry-run            Exercise the full guided flow without Docker or systemd changes.
  --install-systemd    Install/update the Linux systemd boot service, then exit.
  --render-systemd-unit DIR
                       Write the systemd unit and Compose boot helper to DIR without
                       installing anything (no root needed), then exit. Used by CI to
                       verify the generated unit with systemd-analyze.
  -y, --yes            Accept safe defaults and non-destructive prompts.
  -h, --help           Show this help.

Environment overrides:
  BREEZE_SETUP_REMOTE_BASE   Override raw GitHub base URL for template testing.
  BREEZE_SETUP_GITHUB_REPO   GitHub repo for latest release lookup.
  BREEZE_SETUP_VERSION       Preselect the Breeze version/tag; skips the GitHub
                             release lookup and the GHCR image check (for pinned,
                             air-gapped, or locally built images). Anything other
                             than an exact release, 0.112.0 or later, also needs
                             --allow-unverified-release.
  BREEZE_SETUP_SECRET_MODE   Secret workflow: auto or manual.
  BREEZE_SETUP_STORAGE_MODE  Storage mode: docker or local. Without it, -y keeps
                             the one of this install (a new install: docker).
  BREEZE_SETUP_DRY_RUN       Exercise prompts without Docker/systemd changes: true or false.
  BREEZE_SETUP_INSTALL_SYSTEMD Install Linux systemd boot service: true or false.
  BREEZE_SETUP_SYSTEMD_HELPER_FILE Root-owned helper path for the systemd unit.
  BREEZE_SETUP_MIN_CPU_CORES Minimum CPU cores before a warning.
  BREEZE_SETUP_MIN_RAM_MB    Minimum RAM before a warning.
  BREEZE_SETUP_MIN_DISK_GB   Minimum free disk before a warning.

Compose files:
  COMPOSE_FILE               The Compose files of this install, docker-compose.yml
                             first, from the environment or .env (preferred). Paths
                             start at WORK_DIR, COMPOSE_PATH_SEPARATOR or ":" is
                             between them, variables are not expanded. Unset, or
                             not usable: docker-compose.yml alone. With several API
                             containers it must name, and be usable with,
                             deploy/docker-compose.multi-api.yml.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --work-dir)
      WORK_DIR="${2:-}"
      shift 2
      ;;
    --env-file)
      ENV_FILE="${2:-}"
      shift 2
      ;;
    --download)
      DOWNLOAD_MODE="always"
      shift
      ;;
    --no-download)
      DOWNLOAD_MODE="never"
      shift
      ;;
    --no-up)
      NO_UP="true"
      shift
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    --install-systemd)
      INSTALL_SYSTEMD_ONLY="true"
      shift
      ;;
    --render-systemd-unit)
      RENDER_SYSTEMD_DIR="${2:-}"
      [[ -n "${RENDER_SYSTEMD_DIR}" ]] || { echo "--render-systemd-unit requires a directory." >&2; exit 2; }
      shift 2
      ;;
    --upgrade)
      UPGRADE_MODE="true"
      if [[ -n "${2:-}" && "${2}" != -* ]]; then
        UPGRADE_TARGET_VERSION="$2"
        shift 2
      else
        shift
      fi
      ;;
    --allow-downgrade)
      ALLOW_DOWNGRADE="true"
      shift
      ;;
    --allow-unverified-release)
      ALLOW_UNVERIFIED_RELEASE="true"
      shift
      ;;
    -y|--yes)
      YES_MODE="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "${DRY_RUN}" in
  true|TRUE|yes|YES|1)
    DRY_RUN="true"
    ;;
  false|FALSE|no|NO|0|"")
    DRY_RUN="false"
    ;;
  *)
    echo "BREEZE_SETUP_DRY_RUN must be true or false." >&2
    exit 2
    ;;
esac

if [[ "${ALLOW_DOWNGRADE}" == "true" && "${UPGRADE_MODE}" != "true" ]]; then
  echo "--allow-downgrade only applies to --upgrade." >&2
  exit 2
fi
if [[ "${ALLOW_UNVERIFIED_RELEASE}" == "true" && "${UPGRADE_MODE}" == "true" ]]; then
  echo "--allow-unverified-release does not apply to --upgrade: --upgrade only moves to a release whose images are covered by release signatures (${SIGNED_IMAGE_INVENTORY_MIN_VERSION} or later)." >&2
  exit 2
fi
if [[ "${UPGRADE_MODE}" == "true" && ( "${INSTALL_SYSTEMD_ONLY}" == "true" || -n "${RENDER_SYSTEMD_DIR}" ) ]]; then
  echo "--upgrade cannot be combined with --install-systemd or --render-systemd-unit." >&2
  exit 2
fi

if [[ -z "${WORK_DIR}" ]]; then
  echo "Working directory cannot be empty." >&2
  exit 1
fi
mkdir -p "${WORK_DIR}"
WORK_DIR="$(cd "${WORK_DIR}" && pwd)"

if [[ -z "${ENV_FILE}" ]]; then
  ENV_FILE="${WORK_DIR}/.env"
fi

# systemd requires absolute ExecStart= paths, and the helper installer derives
# its directory from this value, so a relative override can never work.
if [[ "${SYSTEMD_HELPER_FILE}" != /* ]]; then
  echo "BREEZE_SETUP_SYSTEMD_HELPER_FILE must be an absolute path (got: ${SYSTEMD_HELPER_FILE})." >&2
  exit 2
fi

# Two things share this name. Compose's own COMPOSE_FILE is the install's file
# LIST; the caller's value of it is kept here. From the next line on it is this
# script's variable: the docker-compose.yml that setup generates. COMPOSE_FILES is
# the list Compose runs with; see resolve_install_compose_files.
CALLER_COMPOSE_FILE="${COMPOSE_FILE:-}"
COMPOSE_FILE="${WORK_DIR}/docker-compose.yml"
ENV_EXAMPLE_FILE="${WORK_DIR}/.env.example"
CADDYFILE_FILE="${WORK_DIR}/docker/Caddyfile.prod"
# Default `file:` source for the optional M365 executor signing-key secrets
# (docker-compose.yml, secrets: block) once unset — see
# ensure_m365_jwk_secret_placeholder() and #2991. Not downloaded as a
# template: it must exist regardless of which release's docker-compose.yml is
# in play (older releases still default to /dev/null and never read it; this
# is a harmless no-op for them), so it is created locally instead.
M365_JWK_PLACEHOLDER_FILE="${WORK_DIR}/docker/secrets/.empty-jwk"
COMPOSE_PROXY_OVERRIDE_FILE="${WORK_DIR}/docker-compose.byo-proxy.yml"
PROXY_GUIDE_FILE="${WORK_DIR}/reverse-proxy-setup.md"
RELEASE_IMAGE_VERIFIER_FILE="${WORK_DIR}/scripts/release/verify-release-images.sh"
# The verified release manifest pair setup copies into the binaries volume
# (#11870); see place_release_manifest_pair_in_binaries_volume.
RELEASE_MANIFEST_PAIR_DIR="${WORK_DIR}/release-manifest"
COMPOSE_FILES=("${COMPOSE_FILE}")
# Each file this run has backed up, followed by its backup.
RUN_BACKUPS=()
# .env as this run found it, and an x that keeps its last line ends, when its owner
# wanted no backup file.
ENV_FILE_BEFORE=""
# Several API containers on one host: the override, and the script it mounts into
# the proxy. Names in the release and, by default, paths under WORK_DIR.
MULTI_API_OVERRIDE="deploy/docker-compose.multi-api.yml"
MULTI_API_RENDERER="docker/render-caddy-api-slots.sh"
# The parts of docker/Caddyfile.prod the proxy cannot do without when it serves
# several API containers.
MULTI_API_PROXY_PARTS=(
  '{$CADDY_SITE_ADDRESS'
  '{$TUNNEL_SITE_ADDRESS'
  '  @streaming {'
  '  handle @streaming {'
  '  handle @remoteAccessClosed {'
  '  @api path '
  '  handle @api {'
)
# "true" in the modes that download the multi-API files, so that they may be
# listed before they exist.
FETCHES_MULTI_API_FILES="false"
# Postgres data slots declared in docker-compose.yml. POSTGRES_DATA_VOLUME in
# .env picks the active one (unset = postgres_data); the PostgreSQL
# major-version runbook restores into the other slot and keeps the old one as
# its rollback. Storage checks look at both, so a database in either slot is
# never mistaken for a fresh install.
POSTGRES_DATA_VOLUME_KEYS=(postgres_data postgres_data_alt)

log() {
  printf '%s\n' "$*"
}

section() {
  printf '\n%s============================================================%s\n' "${C_DIM}" "${C_RESET}"
  printf '%s== %s ==%s\n' "${C_BOLD}" "$1" "${C_RESET}"
  printf '%s============================================================%s\n\n' "${C_DIM}" "${C_RESET}"
}

subsection() {
  printf '\n%s-- %s --%s\n' "${C_BOLD}" "$1" "${C_RESET}"
  printf '%s------------------------------------------------------------%s\n' "${C_DIM}" "${C_RESET}"
}

warn() {
  printf '%s[warn]%s %s\n' "${C_WARN}" "${C_RESET}" "$*" >&2
}

fail() {
  printf '%s[error]%s %s\n' "${C_ERR}" "${C_RESET}" "$*" >&2
  exit 1
}

dry_run_enabled() {
  [[ "${DRY_RUN}" == "true" ]]
}

dry_run_log() {
  log "[dry-run] $*"
}

read_prompt() {
  local __var_name="$1"
  local prompt="$2"

  [[ "${__var_name}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || fail "Invalid prompt variable name: ${__var_name}"
  if [[ -t 0 ]]; then
    read -r -e -p "${prompt}" "${__var_name?}"
  else
    read -r -p "${prompt}" "${__var_name?}"
  fi
}

read_secret_prompt() {
  local __var_name="$1"
  local prompt="$2"

  [[ "${__var_name}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || fail "Invalid prompt variable name: ${__var_name}"
  if [[ -t 0 ]]; then
    read -r -s -e -p "${prompt}" "${__var_name?}"
  else
    read -r -s -p "${prompt}" "${__var_name?}"
  fi
}

ask_yes_no() {
  local prompt="$1"
  local default_answer="$2"
  local answer suffix

  if [[ "${YES_MODE}" == "true" ]]; then
    [[ "${default_answer}" == "yes" ]]
    return
  fi

  if [[ "${default_answer}" == "yes" ]]; then
    suffix="[Y/n]"
  else
    suffix="[y/N]"
  fi

  while true; do
    if ! read_prompt answer "${prompt} ${suffix} "; then
      fail "No input received for prompt: ${prompt}"
    fi
    answer="${answer:-${default_answer}}"
    case "${answer}" in
      y|Y|yes|YES|Yes) return 0 ;;
      n|N|no|NO|No) return 1 ;;
      *) log "Please answer yes or no." ;;
    esac
  done
}

is_back_answer() {
  case "$1" in
    b|B|back|Back|BACK|prev|Prev|previous|Previous|PREVIOUS) return 0 ;;
    *) return 1 ;;
  esac
}

select_secret_mode() {
  local choice

  case "${SECRET_MODE}" in
    auto|manual)
      ;;
    "")
      ;;
    *)
      fail "BREEZE_SETUP_SECRET_MODE must be auto or manual."
      ;;
  esac

  section "Secret Workflow"

  if [[ "${YES_MODE}" == "true" && -z "${SECRET_MODE}" ]]; then
    SECRET_MODE="auto"
  fi

  if [[ -n "${SECRET_MODE}" ]]; then
    subsection "Selected Mode"
    if [[ "${SECRET_MODE}" == "auto" ]]; then
      log "Required passwords and application secrets will be generated automatically when missing or still set to example values."
    else
      log "Required passwords and application secrets will be prompted one by one."
    fi
    return
  fi

  subsection "Secret Handling"
  log "Choose how Breeze should fill required passwords and application secrets."
  log "  1) auto   Generate missing/example passwords and secrets"
  log "  2) manual Prompt for each password and secret"
  while true; do
    if ! read_prompt choice "Secret setup mode [1]: "; then
      fail "No input received for secret workflow."
    fi
    choice="${choice:-1}"
    case "${choice}" in
      1|a|A|auto|generate|generated)
        SECRET_MODE="auto"
        log "Required passwords and application secrets will be generated automatically when missing or still set to example values."
        return
        ;;
      2|m|M|manual|enter)
        SECRET_MODE="manual"
        log "Required passwords and application secrets will be prompted one by one."
        return
        ;;
      *)
        log "Choose auto or manual."
        ;;
    esac
  done
}

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    fail "Missing required command: $1"
  fi
}

detect_cpu_cores() {
  if command -v getconf >/dev/null 2>&1; then
    getconf _NPROCESSORS_ONLN 2>/dev/null && return
  fi
  if command -v sysctl >/dev/null 2>&1; then
    sysctl -n hw.ncpu 2>/dev/null && return
  fi
  echo 0
}

detect_ram_mb() {
  if [[ -r /proc/meminfo ]]; then
    awk '/MemTotal:/ { printf "%d\n", $2 / 1024 }' /proc/meminfo
    return
  fi
  if command -v sysctl >/dev/null 2>&1; then
    local bytes
    bytes="$(sysctl -n hw.memsize 2>/dev/null || echo 0)"
    echo $((bytes / 1024 / 1024))
    return
  fi
  echo 0
}

detect_disk_gb() {
  df -Pk "${WORK_DIR}" | awk 'NR == 2 { printf "%d\n", $4 / 1024 / 1024 }'
}

scan_local_ipv4_addresses() {
  {
    if command -v ip >/dev/null 2>&1; then
      ip -4 -o addr show scope global 2>/dev/null | awk '{ split($4, parts, "/"); print parts[1] }'
    fi

    if command -v ifconfig >/dev/null 2>&1; then
      ifconfig 2>/dev/null | awk '
        $1 == "inet" && $2 !~ /^127\./ && $2 != "0.0.0.0" {
          print $2
        }
      '
    fi

    if command -v hostname >/dev/null 2>&1; then
      hostname -I 2>/dev/null | tr ' ' '\n'
    fi
  } | awk '
    /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ && $0 !~ /^127\./ && $0 != "0.0.0.0" {
      if (!seen[$0]++) print
    }
  '
}

port_in_use() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"${port}" -sTCP:LISTEN >/dev/null 2>&1
    return
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -ltn "( sport = :${port} )" 2>/dev/null | awk 'NR > 1 { found=1 } END { exit found ? 0 : 1 }'
    return
  fi
  return 1
}

check_prerequisites() {
  section "Preflight"
  if dry_run_enabled; then
    warn "Dry run enabled: setup will not pull images, start containers, recreate containers, delete Docker storage, or install systemd files."
  fi
  subsection "Required Commands"
  require_command docker
  require_command openssl
  require_command curl
  require_command awk
  require_command sed
  require_command df
  log "Required commands found: docker, openssl, curl, awk, sed, df"

  if ! docker compose version >/dev/null 2>&1; then
    fail "Docker Compose v2 plugin is required. Install Docker Engine/Desktop with the compose plugin."
  fi

  if ! docker info >/dev/null 2>&1 && ! dry_run_enabled; then
    fail "Docker is installed but the daemon is not reachable. Start Docker and rerun this script."
  fi

  local cpu_cores ram_mb disk_gb warning_count
  cpu_cores="$(detect_cpu_cores)"
  ram_mb="$(detect_ram_mb)"
  disk_gb="$(detect_disk_gb)"
  warning_count=0

  subsection "Detected Resources"
  log "Docker: $(docker --version)"
  log "Compose: $(docker compose version)"
  if dry_run_enabled; then
    dry_run_log "Skipping Docker daemon reachability requirement."
  fi
  log "CPU cores: ${cpu_cores}"
  log "RAM: ${ram_mb} MB"
  log "Free disk in ${WORK_DIR}: ${disk_gb} GB"

  if (( cpu_cores > 0 && cpu_cores < MIN_CPU_CORES )); then
    warn "Breeze should have at least ${MIN_CPU_CORES} CPU cores."
    warning_count=$((warning_count + 1))
  fi
  if (( ram_mb > 0 && ram_mb < MIN_RAM_MB )); then
    warn "Breeze should have at least ${MIN_RAM_MB} MB RAM; ${RECOMMENDED_RAM_MB} MB is recommended."
    warning_count=$((warning_count + 1))
  elif (( ram_mb > 0 && ram_mb < RECOMMENDED_RAM_MB )); then
    warn "Breeze can run with ${ram_mb} MB RAM, but ${RECOMMENDED_RAM_MB} MB is recommended."
  fi
  if (( disk_gb < MIN_DISK_GB )); then
    warn "Breeze should have at least ${MIN_DISK_GB} GB free disk for images, volumes, logs, and backups."
    warning_count=$((warning_count + 1))
  fi

  if (( warning_count > 0 )); then
    subsection "Preflight Warnings"
    ask_yes_no "Continue despite preflight warnings?" "no" || exit 1
  fi
}

check_proxy_port_conflicts() {
  local port80_in_use="false"
  local port443_in_use="false"
  local api_port_in_use="false"
  local web_port_in_use="false"

  if [[ "${REVERSE_PROXY_MODE}" == "caddy" ]]; then
    if port_in_use 80; then
      port80_in_use="true"
    fi
    if port_in_use 443; then
      port443_in_use="true"
    fi

    if [[ "${port80_in_use}" == "true" || "${port443_in_use}" == "true" ]]; then
      section "Caddy Ports"
      if [[ "${port80_in_use}" == "true" ]]; then
        warn "Port 80 is already in use. Packaged Caddy direct mode may fail to bind."
      fi
      if [[ "${port443_in_use}" == "true" ]]; then
        warn "Port 443 is already in use. Packaged Caddy direct mode may fail to bind."
      fi
    fi
    return
  fi

  if port_in_use "${API_HOST_PORT}"; then
    api_port_in_use="true"
  fi
  if port_in_use "${WEB_HOST_PORT}"; then
    web_port_in_use="true"
  fi

  if [[ "${api_port_in_use}" == "true" || "${web_port_in_use}" == "true" ]]; then
    section "External Proxy Ports"
    if [[ "${api_port_in_use}" == "true" ]]; then
      warn "Port ${API_HOST_PORT} is already in use. Breeze API may fail to bind for your reverse proxy."
    fi
    if [[ "${web_port_in_use}" == "true" ]]; then
      warn "Port ${WEB_HOST_PORT} is already in use. Breeze Web may fail to bind for your reverse proxy."
    fi
  fi
}

backup_path_for() {
  local file="$1"
  local stamp backup suffix
  stamp="$(date +%Y%m%d%H%M%S)"
  backup="${file}.bak.${stamp}"
  suffix=1
  while [[ -e "${backup}" ]]; do
    backup="${file}.bak.${stamp}.${suffix}"
    suffix=$((suffix + 1))
  done
  printf '%s' "${backup}"
}

backup_file() {
  local file="$1"
  local backup
  backup="$(backup_path_for "${file}")"
  # cp at the process umask can leave a 0644 copy; when the source is .env this
  # backup carries the same secrets, so create it then tighten to 0600. Both are
  # guarded because callers may run with errexit disabled (see start_stack).
  if ! cp "${file}" "${backup}"; then
    fail "Failed to back up ${file} to ${backup}."
  fi
  if ! chmod 600 "${backup}"; then
    fail "Failed to secure permissions on backup ${backup}; it may contain secrets. Remove it manually."
  fi
  RUN_BACKUPS+=("${file}" "${backup}")
  log "Backed up ${file} to ${backup}"
}

download_template() {
  local name="$1"
  local target="${WORK_DIR}/${name}"
  local tmp
  local url

  [[ -n "${REMOTE_BASE}" ]] || fail "Template remote base is not configured."

  if [[ -e "${target}" && ! -f "${target}" ]]; then
    fail "${target} exists but is not a regular file. Remove or rename it before downloading templates."
  fi

  mkdir -p "$(dirname "${target}")"
  tmp="$(mktemp "${target}.tmp.XXXXXX")"

  if [[ -f "${target}" ]]; then
    backup_file "${target}"
  fi

  url="${REMOTE_BASE}/${name}"
  log "Downloading ${name} from ${url}"
  if ! curl -fsSL "${url}" -o "${tmp}"; then
    rm -f "${tmp}"
    fail "Failed to download ${name} from ${url}. Check that the selected Breeze release includes this template."
  fi
  if ! mv "${tmp}" "${target}"; then
    rm -f "${tmp}"
    fail "Failed to install downloaded ${name} at ${target}."
  fi
}

prepare_templates() {
  section "Templates"

  local need_download="false"
  # Below SIGNED_IMAGE_INVENTORY_MIN_VERSION the selected release's tag tree
  # never contains scripts/release/verify-release-images.sh (template
  # downloads are pinned to that tag), so it is neither required nor fetched;
  # neither is it for a tag that is not an exact release. Both are reachable
  # only with --allow-unverified-release.
  local want_verifier="false"
  if release_is_verifiable "${SELECTED_BREEZE_VERSION}"; then
    want_verifier="true"
  fi
  if [[ -n "${REMOTE_BASE}" ]]; then
    log "Template source: ${REMOTE_BASE}"
  fi
  if [[ ! -f "${COMPOSE_FILE}" || ! -f "${ENV_EXAMPLE_FILE}" ]] \
    || { [[ "${want_verifier}" == "true" ]] && [[ ! -f "${RELEASE_IMAGE_VERIFIER_FILE}" ]]; }; then
    need_download="true"
  fi

  case "${DOWNLOAD_MODE}" in
    always)
      subsection "Download Templates"
      download_template "docker-compose.yml"
      download_template ".env.example"
      if [[ "${want_verifier}" == "true" ]]; then
        download_template "scripts/release/verify-release-images.sh"
      fi
      ;;
    never)
      subsection "Use Existing Templates"
      [[ -f "${COMPOSE_FILE}" ]] || fail "Missing ${COMPOSE_FILE}"
      [[ -f "${ENV_EXAMPLE_FILE}" ]] || fail "Missing ${ENV_EXAMPLE_FILE}"
      if [[ "${want_verifier}" == "true" ]]; then
        [[ -f "${RELEASE_IMAGE_VERIFIER_FILE}" ]] || fail "Missing ${RELEASE_IMAGE_VERIFIER_FILE}"
      fi
      log "Using existing docker-compose.yml and .env.example."
      ;;
    ask)
      if [[ "${need_download}" == "true" ]]; then
        subsection "Download Templates"
        download_template "docker-compose.yml"
        download_template ".env.example"
        if [[ "${want_verifier}" == "true" ]]; then
          download_template "scripts/release/verify-release-images.sh"
        fi
      else
        subsection "Template Source"
        if ask_yes_no "Download fresh docker-compose.yml and .env.example into ${WORK_DIR}?" "no"; then
          download_template "docker-compose.yml"
          download_template ".env.example"
          if [[ "${want_verifier}" == "true" ]]; then
            download_template "scripts/release/verify-release-images.sh"
          fi
        else
          log "Using existing docker-compose.yml and .env.example."
        fi
      fi
      ;;
  esac
}

prepare_env_file() {
  section "Environment File"
  subsection "Create Or Update .env"

  if [[ -f "${ENV_FILE}" ]]; then
    log "Using existing ${ENV_FILE}."
    if ask_yes_no "Back up ${ENV_FILE} before updating it?" "yes"; then
      backup_file "${ENV_FILE}"
    else
      ENV_FILE_BEFORE="$(cat "${ENV_FILE}" && printf x)" || fail "Failed to read ${ENV_FILE}."
    fi
  else
    cp "${ENV_EXAMPLE_FILE}" "${ENV_FILE}"
    ENV_FILE_CREATED="true"
    log "Created ${ENV_FILE} from .env.example."
  fi

  chmod 600 "${ENV_FILE}"
}

sanitize_compose_project_name() {
  local name="$1"
  name="$(printf '%s' "${name}" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]//g; s/^[^a-z0-9]*//')"
  printf '%s' "${name}"
}

preserve_existing_compose_project_name() {
  local configured name volume_name key

  name="$(sanitize_compose_project_name "$(basename "${WORK_DIR}")")"
  [[ -n "${name}" && "${name}" != "breeze" ]] || return 0

  configured="$(get_env_value "COMPOSE_PROJECT_NAME")"
  [[ -z "${configured}" || ( "${ENV_FILE_CREATED}" == "true" && "${configured}" == "breeze" ) ]] || return 0

  for key in "${POSTGRES_DATA_VOLUME_KEYS[@]}"; do
    volume_name="${name}_${key}"
    if docker volume inspect "${volume_name}" >/dev/null 2>&1; then
      set_env_value "COMPOSE_PROJECT_NAME" "${name}"
      warn "Found existing Docker volume ${volume_name}; preserving COMPOSE_PROJECT_NAME=${name} so existing data stays attached."
      return 0
    fi
  done
}

shell_quote() {
  local value="$1"
  value="${value//\'/\'\\\'\'}"
  printf "'%s'" "${value}"
}

bash_source_quote() {
  printf '%q' "$1"
}

systemd_available() {
  [[ "$(uname -s 2>/dev/null || true)" == "Linux" ]] || return 1
  command -v systemctl >/dev/null 2>&1 || return 1
  [[ -d /run/systemd/system ]] || return 1
}

run_privileged() {
  if [[ "${EUID}" -eq 0 ]]; then
    "$@"
    return
  fi

  if command -v sudo >/dev/null 2>&1; then
    sudo "$@"
    return
  fi

  fail "Root privileges are required. Rerun with sudo or install the systemd unit manually."
}

# systemd expands %-specifiers (%h, %i, ...) in unit paths and command lines,
# so a literal % in a path must be written as %%.
systemd_escape_specifiers() {
  printf '%s' "${1//%/%%}"
}

# --- The install's Compose files (#15338) -------------------------------------
# The functions listed in BOOT_HELPER_FUNCTIONS also go into the boot helper, so
# a reboot uses the same files and refuses in the same case. They may use only
# each other, `compose`, `warn`, `fail` and the variables render_boot_helper writes.
BOOT_HELPER_FUNCTIONS=(
  strip_wrapping_quotes
  env_file_value
  install_setting
  sanitize_compose_project_name
  compose_project_name
  lists_multi_api_override
  find_api_slots
  compose_files_problem
  unlisted_override_note
  resolve_install_compose_files
  list_is_readable
  use_base_file_alone
  refuse_compose_files
  postgres_data
  listed_services
  start_extra_services
  compose_command_for_display
  bash_source_quote
)

# Prints KEY as Compose reads it: from the caller's environment, else from .env.
install_setting() {
  local key="$1" value="${!1:-}"

  [[ "${key}" != "COMPOSE_FILE" ]] || value="${CALLER_COMPOSE_FILE}"
  if [[ -z "${value}" && -f "${ENV_FILE}" ]]; then
    value="$(env_file_value "${ENV_FILE}" "${key}")" || fail "Failed to read ${key} from ${ENV_FILE}."
  fi
  printf '%s' "${value}"
}

lists_multi_api_override() {
  local file
  for file in "${COMPOSE_FILES[@]}"; do
    [[ "${file##*/}" != "${MULTI_API_OVERRIDE##*/}" ]] || return 0
  done
  return 1
}

# Sets API_SLOTS_EVIDENCE to why this install runs several API containers: a slot
# besides api-1 in BREEZE_API_SLOTS (one name is one API container), the override
# in COMPOSE_FILE, or an api-<number> container of this Compose project. When
# Docker does not answer, nothing can be started either; what needs no Docker goes on.
find_api_slots() {
  local slots slot list project containers labels found=""
  local slot_label='com\.docker\.compose\.service[=:](api-[0-9]+)([^a-zA-Z0-9_.-]|$)'

  API_SLOTS_EVIDENCE=""
  slots="$(install_setting BREEZE_API_SLOTS)" || exit 1
  for slot in ${slots//,/ }; do
    [[ "${slot}" == "api-1" ]] || API_SLOTS_EVIDENCE="BREEZE_API_SLOTS is ${slots}"
  done
  [[ -z "${API_SLOTS_EVIDENCE}" ]] || return 0

  list="${CALLER_COMPOSE_FILE}"
  if [[ -f "${ENV_FILE}" ]]; then
    list+=" $(env_file_value "${ENV_FILE}" COMPOSE_FILE)" || fail "Failed to read COMPOSE_FILE from ${ENV_FILE}."
  fi
  if [[ "${list} ${COMPOSE_FILES[*]}" == *"${MULTI_API_OVERRIDE##*/}"* ]]; then
    API_SLOTS_EVIDENCE="COMPOSE_FILE names ${MULTI_API_OVERRIDE##*/}"
    return 0
  fi

  [[ -f "${ENV_FILE}" ]] || return 0
  project="$(compose_project_name)" || exit 1
  containers="$(docker ps -a --filter "label=com.docker.compose.project=${project}" --format '{{.Labels}}' 2>/dev/null)" || return 0
  while IFS= read -r labels; do
    [[ ! "${labels}" =~ ${slot_label} ]] || found+="${found:+, }${BASH_REMATCH[1]}"
  done <<< "${containers}"
  [[ -z "${found}" ]] || API_SLOTS_EVIDENCE="containers of project ${project}: ${found}"
}

# Prints why the files given as arguments cannot be this install's list, or
# nothing. Compose takes the folder of the FIRST file as the project folder: from
# another folder it would start with new, empty data folders.
compose_files_problem() {
  local file has_base="false" hint=""

  for file in "$@"; do
    [[ "${file}" != "${COMPOSE_FILE}" ]] || has_base="true"
    [[ "${file}" != *'$'* || -f "${file}" ]] || hint=" (write the path out: variables are not expanded here)"
  done
  if [[ "${has_base}" == "false" ]]; then
    [[ "$*" != *';'* ]] || hint=" (files are separated by ':' unless COMPOSE_PATH_SEPARATOR is set)"
    printf '%s' "it does not list ${COMPOSE_FILE}${hint}"
    return 0
  fi
  if [[ ! "$(dirname "$1")" -ef "${WORK_DIR}" ]]; then
    printf '%s' "its first file is $1, so Compose would take that folder for the project folder and start with empty data folders. Put docker-compose.yml first"
    return 0
  fi
  for file in "$@"; do
    [[ -f "${file}" || "${file}" == "${COMPOSE_FILE}" ]] && continue
    if [[ "${FETCHES_MULTI_API_FILES}" == "true" && "${file##*/}" == docker-compose.multi-api*.yml && "$*" == *"${MULTI_API_OVERRIDE##*/}"* ]]; then
      continue
    fi
    printf '%s' "it lists ${file}, which does not exist${hint}"
    return 0
  done
}

# Whether Compose can read the list. When it cannot read docker-compose.yml alone
# either, the list is not at fault. Ask only with the files and the .env that
# Breeze starts with: setup may still have to write them, and a list left out too
# early comes back at the next boot, with its own volumes and ports.
list_is_readable() {
  local file args=()

  (( ${#COMPOSE_FILES[@]} > 1 )) || return 0
  for file in "${COMPOSE_FILES[@]}"; do
    args+=(-f "${file}")
  done
  docker compose "${args[@]}" --env-file "${ENV_FILE}" config --quiet >&2 \
    || ! docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" config --quiet >/dev/null 2>&1
}

# Prints a sentence about docker-compose.override.yml when it exists and is not in
# COMPOSE_FILE. Plain `docker compose` stops reading it once COMPOSE_FILE is set.
unlisted_override_note() {
  local name

  for name in docker-compose.override.yml docker-compose.override.yaml; do
    [[ -f "${WORK_DIR}/${name}" && "$(install_setting COMPOSE_FILE)" != *"${name}"* ]] || continue
    printf ' %s' "${name} is here too: docker compose reads it by itself only while COMPOSE_FILE is unset, so list it if you use it."
  done
}

# Sets COMPOSE_FILES to the files this install runs with, in their order, when
# COMPOSE_FILE names some; otherwise leaves the default. A list that cannot be
# used: with one API container, docker-compose.yml alone, as before this script
# read COMPOSE_FILE; with several, an error. One that can be used is not dropped
# later: Breeze could lose a port or a volume.
resolve_install_compose_files() {
  local configured separator rest entry path problem
  local files=()

  find_api_slots
  configured="$(install_setting COMPOSE_FILE)" || exit 1
  if [[ -n "${configured}" ]]; then
    separator="$(install_setting COMPOSE_PATH_SEPARATOR)" || exit 1
    separator="${separator:-:}"
    rest="${configured}${separator}"
    while [[ -n "${rest}" ]]; do
      entry="${rest%%"${separator}"*}"
      rest="${rest#*"${separator}"}"
      [[ -n "${entry}" ]] || continue
      path="${entry#./}"
      [[ "${path}" == /* ]] || path="${WORK_DIR}/${path}"
      if [[ "${path}" == "${COMPOSE_FILE}" || "${path}" -ef "${COMPOSE_FILE}" ]]; then
        path="${COMPOSE_FILE}"
      fi
      files+=("${path}")
    done
    [[ "${#files[@]}" -gt 0 ]] || files=("${configured}")
  else
    files=("${COMPOSE_FILES[@]}")
  fi

  problem="$(compose_files_problem "${files[@]}")" || exit 1
  if [[ -n "${problem}" ]]; then
    COMPOSE_FILES=("${COMPOSE_FILE}")
    [[ -z "${API_SLOTS_EVIDENCE}" ]] || refuse_compose_files "COMPOSE_FILE cannot be used: ${problem}"
    use_base_file_alone "${problem}"
    return 0
  fi
  COMPOSE_FILES=("${files[@]}")
  if [[ -n "${API_SLOTS_EVIDENCE}" ]] && ! lists_multi_api_override; then
    refuse_compose_files "its Compose files do not include ${MULTI_API_OVERRIDE}"
  fi
}

# For an install with one API container: goes on as before this script read
# COMPOSE_FILE. $1 says why the list is not used.
use_base_file_alone() {
  local source="COMPOSE_FILE is set in ${ENV_FILE}."

  COMPOSE_FILES=("${COMPOSE_FILE}")
  # shellcheck disable=SC2034 # the boot helper reads it
  COMPOSE_FILE_PROBLEM="$1"
  [[ -z "${CALLER_COMPOSE_FILE}" ]] || source="COMPOSE_FILE is set in this shell, which goes before ${ENV_FILE}: unset or correct it there."
  warn "COMPOSE_FILE is not used: $1. Going on with ${COMPOSE_FILE} alone. ${source}$(unlisted_override_note)"
}

# With docker-compose.yml alone, Compose recreates `api` as the process that also
# runs the scheduled jobs, while the worker and api-2 of the override go on: each
# job then runs twice. $1 says what is wrong with the list.
refuse_compose_files() {
  local file separator suggestion="" from_shell="" note

  separator="$(install_setting COMPOSE_PATH_SEPARATOR)" || exit 1
  separator="${separator:-:}"
  for file in "${COMPOSE_FILES[@]}"; do
    suggestion+="${suggestion:+${separator}}${file#"${WORK_DIR}/"}"
    [[ "${file}" != "${COMPOSE_FILE}" ]] || suggestion+="${separator}${MULTI_API_OVERRIDE}"
  done
  [[ -z "${CALLER_COMPOSE_FILE}" ]] \
    || from_shell=$'\n'"The COMPOSE_FILE of this shell goes before the one in .env: unset it."
  note="$(unlisted_override_note)"

  fail "This install runs several API containers (${API_SLOTS_EVIDENCE}), but $1. With docker-compose.yml alone, Compose would start an API container that also runs the scheduled jobs, beside the worker that runs them already. Nothing was changed.
Set this in ${ENV_FILE}, with every other Compose file you start Breeze with (docker-compose.monitoring.yml, for example), then run this again:
  COMPOSE_FILE=${suggestion}${from_shell}${note:+$'\n'${note# }}
If this install is back to one API container, take the override out of COMPOSE_FILE, remove BREEZE_API_SLOTS from ${ENV_FILE} and remove the leftover containers instead: see \"Back to one process\" in ${MULTI_API_OVERRIDE}."
}

# Prints the services that start: Breeze's `own` (of docker-compose.yml and the
# multi-API override) or the `extra` ones. One that another file switches off (a
# profile) is in neither.
listed_services() {
  local kind="$1" file files=() all own

  if (( ${#COMPOSE_FILES[@]} == 1 )); then
    [[ "${kind}" != "own" ]] || compose config --services
    return
  fi
  for file in "${COMPOSE_FILES[@]}"; do
    [[ "${file}" != "${COMPOSE_FILE}" && "${file##*/}" != "${MULTI_API_OVERRIDE##*/}" ]] || files+=(-f "${file}")
  done
  all="$(compose config --services)" || return 1
  own="$(docker compose "${files[@]}" --env-file "${ENV_FILE}" --profile '*' config --services)" || return 1
  if [[ "${kind}" == "own" ]]; then grep -xF -- "${own}" <<< "${all}" || true; fi
  if [[ "${kind}" == "extra" ]]; then grep -vxF -- "${own}" <<< "${all}" || true; fi
}

# Starts the services that only other files have, one by one and without touching
# Breeze's containers. Best effort: never fails. `pull` as $1 pulls their images
# first; other arguments are options for `up`.
start_extra_services() {
  local service services states failed=""

  services="$(listed_services extra)" || warn "Could not list the services of the other Compose files, so they were not started."
  [[ -n "${services}" ]] || return 0
  # shellcheck disable=SC2086 # one word per service
  if [[ "${1:-}" == "pull" ]]; then
    shift
    compose pull --ignore-pull-failures ${services} || true
  fi
  for service in ${services}; do
    compose up -d --no-deps "$@" "${service}" || failed+=" ${service}"
  done
  # One look, after the time a container needs to stop on a bad setting.
  sleep 3
  for service in ${services}; do
    # shellcheck disable=SC2046 # one word per container
    states="$(docker inspect -f '{{.State.Status}}:{{.State.ExitCode}}' $(compose ps -aq "${service}") 2>/dev/null)" || true
    [[ " ${failed} " == *" ${service} "* ]] || ! grep -qvE '^(running:.*|exited:0)?$' <<< "${states}" || failed+=" ${service}"
  done
  [[ -z "${failed}" ]] \
    || warn "Not running:${failed}. Breeze runs without them. See the reason above or in: $(compose_command_for_display) logs${failed}. To try again: $(compose_command_for_display) up -d${failed}"
}

# Prints the volume or the folder in which Compose would keep the Postgres data;
# nothing when postgres has none. Fails when Compose cannot read the files. Older
# versions print the JSON in one line, newer ones in many: grep makes it one
# string or bracket per line.
postgres_data() {
  compose config --format json 2>/dev/null | LC_ALL=C grep -oE '"([^"\\]|\\.)*"( *:)?|[][{}]' | awk '
    { word = $0; sub(/^"/, "", word); sub(/"[ :]*$/, "", word) }
    $0 == "{" || $0 == "[" { depth++; next }
    $0 == "}" || $0 == "]" {
      if (depth == 5) {
        sub(/\/+$/, "", mount["target"])
        if (at == "services/postgres/volumes" && mount["target"] == "/var/lib/postgresql/data") data = mount["source"]
        mount["target"] = mount["source"] = ""
      }
      depth--
      next
    }
    /:$/ { key[depth] = word; at = key[1] "/" key[2] "/" key[3]; next }
    depth == 5 { mount[key[5]] = word }
    depth == 3 && key[1] == "volumes" && key[3] == "name" { name[key[2]] = word }
    END {
      if (data in name) data = name[data]
      gsub(/\\u0026/, "\\&", data); gsub(/\\u003c/, "<", data); gsub(/\\u003e/, ">", data)
      gsub(/\\"/, "\"", data); gsub(/\\\\/, "\\", data)
      gsub(/\$\$/, "$", data)
      print data
    }'
}

# Before anything starts: stops when Compose would start Postgres on another
# volume or folder than breeze-postgres has now.
check_postgres_data() {
  local now next restored files="docker-compose.yml"

  now="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{or .Name .Source}}{{end}}{{end}}' breeze-postgres 2>/dev/null)" || return 0
  next="$(postgres_data)" || next="unknown"
  # A folder can have two paths. Docker Desktop puts /host_mnt before it.
  [[ "${now}" != "${next}" && ! "${now}" -ef "${next}" ]] || return 0
  [[ "${now}" != "/host_mnt${next}" || -e "${now}" ]] || return 0
  if [[ -z "${now}" || -z "${next}" || "${next}" == "unknown" || ( "${now}" == /* && "${next}" == /* && ! -e "${now}" ) ]]; then
    warn "Could not tell whether Postgres keeps its data where it is (breeze-postgres: ${now:-no volume at /var/lib/postgresql/data}, the Compose files: ${next:-no volume there}). Compare them before Breeze starts."
    return 0
  fi
  [[ -z "$(install_setting COMPOSE_FILE)" ]] || files="the files of COMPOSE_FILE"
  restored="$(put_files_back)"
  fail "Compose would now keep the Postgres data in ${next}, but breeze-postgres has it in ${now}: Breeze would start with another database. Nothing was started.${restored:+ Put back as before this run:${restored}.}
Keep the container breeze-postgres until you know which of the two has your data; normally that is ${now}. Then correct the volume of postgres in ${files}, POSTGRES_DATA_VOLUME in .env, or the storage mode chosen here, and run this again.
If you moved the data to ${next} yourself: start only postgres there (docker compose up -d postgres), check that your data is in it, and run this again."
}

# Puts the files back that this run has replaced, from its backups, and prints
# their names. A reboot would start the new ones.
put_files_back() {
  local i names=""

  for (( i = ${#RUN_BACKUPS[@]} - 2; i >= 0; i -= 2 )); do
    cp "${RUN_BACKUPS[i + 1]}" "${RUN_BACKUPS[i]}" || continue
    [[ "${names} " == *" ${RUN_BACKUPS[i]##*/} "* ]] || names+=" ${RUN_BACKUPS[i]##*/}"
  done
  # There is no other copy of this one: write it whole, then move it in place.
  if [[ -n "${ENV_FILE_BEFORE}" ]] && (umask 077 && printf '%s' "${ENV_FILE_BEFORE%x}" > "${ENV_FILE}.tmp.before") \
    && mv "${ENV_FILE}.tmp.before" "${ENV_FILE}"; then
    names+=" ${ENV_FILE##*/}"
  fi
  printf '%s' "${names}"
}

# The script's own entry to resolve_install_compose_files.
use_install_compose_files() {
  local file in_env=""

  resolve_install_compose_files
  (( ${#COMPOSE_FILES[@]} > 1 )) || return 0

  log "Compose files of this install (COMPOSE_FILE):"
  for file in "${COMPOSE_FILES[@]}"; do
    log "  ${file}"
  done
  [[ ! -f "${ENV_FILE}" ]] || in_env="$(env_file_value "${ENV_FILE}" COMPOSE_FILE)" || fail "Failed to read COMPOSE_FILE from ${ENV_FILE}."
  if [[ -n "${CALLER_COMPOSE_FILE}" && "${CALLER_COMPOSE_FILE}" != "${in_env}" ]]; then
    warn "COMPOSE_FILE of this shell is not in ${ENV_FILE}${in_env:+, which has another one}. Put it there, so that every docker compose command and the boot service use the same files."
  fi
  if [[ -f "${SYSTEMD_HELPER_FILE}" ]] && ! grep -q 'resolve_install_compose_files' "${SYSTEMD_HELPER_FILE}"; then
    warn "${SYSTEMD_HELPER_FILE} is from an earlier setup and does not read COMPOSE_FILE. Update it before the next reboot: rerun this script with --install-systemd."
  fi
}

# One "<name in the release><tab><path here>" line for each file that must come
# from the release this install runs. None without the multi-API override.
multi_api_release_files() {
  local file

  lists_multi_api_override || return 0
  for file in "${COMPOSE_FILES[@]}"; do
    case "${file##*/}" in
      docker-compose.multi-api.yml|docker-compose.multi-api.monitoring.yml)
        printf 'deploy/%s\t%s\n' "${file##*/}" "${file}"
        ;;
    esac
  done
  printf '%s\t%s\n' "${MULTI_API_RENDERER}" "${WORK_DIR}/${MULTI_API_RENDERER}"
}

# Downloads the files of multi_api_release_files for SELECTED_BREEZE_VERSION to a
# temporary directory. Changes nothing in the install.
stage_multi_api_files() {
  local name target

  lists_multi_api_override || return 0
  while IFS=$'\t' read -r name target; do
    [[ ! -e "${target}" || -f "${target}" ]] || fail "${target} exists but is not a regular file. Remove it, then run this again."
    [[ "${DOWNLOAD_MODE}" != "never" || -f "${target}" ]] || fail "Missing ${target}. Several API containers need it: rerun without --no-download or provide ${name} of Breeze ${SELECTED_BREEZE_VERSION}."
  done <<< "$(multi_api_release_files)"
  if [[ "${DOWNLOAD_MODE}" == "never" ]]; then
    warn "--no-download: ${MULTI_API_OVERRIDE} and ${MULTI_API_RENDERER} are used as they are. They must be the ones of Breeze ${SELECTED_BREEZE_VERSION}."
    return
  fi

  [[ -n "${REMOTE_BASE}" ]] || resolve_template_remote_base
  MULTI_API_STAGE_DIR="$(mktemp -d)"
  while IFS=$'\t' read -r name target; do
    log "Downloading ${name} from ${REMOTE_BASE}/${name}"
    mkdir -p "$(dirname "${MULTI_API_STAGE_DIR}/${name}")"
    curl -fsSL "${REMOTE_BASE}/${name}" -o "${MULTI_API_STAGE_DIR}/${name}" \
      || fail "Failed to download ${name} from ${REMOTE_BASE}/${name}. A release without it cannot run several API containers: go back to one first (\"Back to one process\" in ${MULTI_API_OVERRIDE})."
    [[ -s "${MULTI_API_STAGE_DIR}/${name}" ]] || fail "${REMOTE_BASE}/${name} did not return ${name} of Breeze ${SELECTED_BREEZE_VERSION}: the answer was empty."
  done <<< "$(multi_api_release_files)"
}

# The helper only checks the fetched files: that each one is there and holds what
# it is for. A proxy or mirror can answer 200 with something else, or with
# nothing; Compose accepts an empty file, and would then start one API container.
check_staged_multi_api_files() {
  local name target

  [[ -n "${MULTI_API_STAGE_DIR}" ]] || return 0
  while IFS=$'\t' read -r name target; do
    case "${name}" in
      "${MULTI_API_OVERRIDE}") grep -q '^  worker:' "${MULTI_API_STAGE_DIR}/${name}" && grep -q '^  api-2:' "${MULTI_API_STAGE_DIR}/${name}" ;;
      "${MULTI_API_RENDERER}") grep -q 'api_pool' "${MULTI_API_STAGE_DIR}/${name}" ;;
      *) grep -q '^services:' "${MULTI_API_STAGE_DIR}/${name}" ;;
    esac || fail "${REMOTE_BASE}/${name} did not return ${name} of Breeze ${SELECTED_BREEZE_VERSION}. Check that address."
  done <<< "$(multi_api_release_files)"
}

# Prints the staged copy of the release file NAME, or FALLBACK when none is staged.
staged_multi_api_file() {
  local name="$1" fallback="$2"
  if [[ -n "${MULTI_API_STAGE_DIR}" && -f "${MULTI_API_STAGE_DIR}/${name}" ]]; then
    printf '%s' "${MULTI_API_STAGE_DIR}/${name}"
  else
    printf '%s' "${fallback}"
  fi
}

# With several API containers the proxy builds its configuration from
# docker/Caddyfile.prod when it starts, and does not start when a part is missing.
# Looks for those parts; runs nothing.
check_multi_api_proxy_file() {
  local part slots ai_slot

  lists_multi_api_override || return 0
  [[ -f "${CADDYFILE_FILE}" ]] || fail "Missing ${CADDYFILE_FILE}. The proxy of several API containers is built from it."
  for part in "${MULTI_API_PROXY_PARTS[@]}"; do
    grep -qF -- "${part}" "${CADDYFILE_FILE}" \
      || fail "${CADDYFILE_FILE} has no '${part}', which the proxy of several API containers needs. Compare it with docker/Caddyfile.prod of the release you run."
  done

  ai_slot="$(install_setting BREEZE_AI_SLOT)" || exit 1
  slots="$(install_setting BREEZE_API_SLOTS)" || exit 1
  slots="${slots:-api-1,api-2}"
  [[ -z "${ai_slot}" || ",${slots// /,}," == *",${ai_slot},"* ]] \
    || fail "BREEZE_AI_SLOT is ${ai_slot}, which is not one of BREEZE_API_SLOTS (${slots}). The proxy does not start with that."
}

# The one place that judges the list of COMPOSE_FILE by its contents. An install
# without one only gets the last step, and not with --upgrade, which leaves its
# docker-compose.yml alone. Reads the list, staged files included, with the .env in $1, before the staged
# files (and, with --upgrade, that .env) replace the installed ones. With several
# API containers a failure is an error, also of the image pull that $2 = `pull`
# asks for; with one, docker-compose.yml goes on alone. Then looks where Postgres
# would keep its data with exactly these files.
check_staged_compose_files() {
  local file problem="" files=() installed=("${COMPOSE_FILES[@]}") real_env="${ENV_FILE}"
  local release="${SELECTED_BREEZE_VERSION:-$(get_env_value BREEZE_VERSION)}"

  if [[ -z "$(install_setting COMPOSE_FILE)" ]]; then
    [[ "${UPGRADE_MODE}" == "true" ]] || ! docker compose version >/dev/null 2>&1 || check_postgres_data
    return 0
  fi
  docker compose version >/dev/null 2>&1 || return 0
  for file in "${COMPOSE_FILES[@]}"; do
    files+=("$(staged_multi_api_file "deploy/${file##*/}" "${file}")")
  done
  COMPOSE_FILES=("${files[@]}")
  ENV_FILE="$1"
  if lists_multi_api_override; then
    compose config --quiet || problem="its files do not render for Breeze ${release} (reason above)"
  elif ! list_is_readable; then
    ENV_FILE="${real_env}"
    use_base_file_alone "its files do not render for Breeze ${release} (reason above)"
    ENV_FILE="$1"
    installed=("${COMPOSE_FILE}")
  fi
  if [[ -z "${problem}" ]]; then
    check_postgres_data
    [[ "${2:-}" != "pull" ]] || ! lists_multi_api_override || compose pull \
      || problem="an image of its files cannot be pulled (reason above)"
  fi
  ENV_FILE="${real_env}"
  COMPOSE_FILES=("${installed[@]}")
  [[ -z "${problem}" ]] \
    || fail "COMPOSE_FILE cannot be used: ${problem}. Nothing was started. Correct that (a listed file may be older than the release), then run this again."
}

# Puts the staged files in place, with a backup of each file that differs.
install_staged_multi_api_files() {
  local name target tmp

  [[ -n "${MULTI_API_STAGE_DIR}" ]] || return 0
  while IFS=$'\t' read -r name target; do
    if cmp -s "${MULTI_API_STAGE_DIR}/${name}" "${target}"; then
      log "${target} is already the one of Breeze ${SELECTED_BREEZE_VERSION}."
      continue
    fi
    [[ ! -f "${target}" ]] || backup_file "${target}"
    tmp=""
    if ! { mkdir -p "$(dirname "${target}")" && tmp="$(mktemp "${target}.tmp.XXXXXX")" \
      && cp "${MULTI_API_STAGE_DIR}/${name}" "${tmp}" && chmod 644 "${tmp}" && mv "${tmp}" "${target}"; }; then
      [[ -z "${tmp}" ]] || rm -f "${tmp}"
      fail "Failed to install ${target} of Breeze ${SELECTED_BREEZE_VERSION}. ${ENV_FILE} already names that release, so do not start Breeze: fix the cause and run this again."
    fi
    log "Installed ${target} from Breeze ${SELECTED_BREEZE_VERSION}."
  done <<< "$(multi_api_release_files)"
  rm -rf "${MULTI_API_STAGE_DIR}"
  MULTI_API_STAGE_DIR=""
}

# Prints the Compose boot helper script to stdout. Kept separate from the
# privileged install so CI (--render-systemd-unit) can exercise the exact text
# self-hosters get.
render_boot_helper() {
  local file files=("${COMPOSE_FILE}") default_files="" list_data=""

  # .env is read at boot. A list that only this shell has must be written down:
  # systemd starts the helper without this shell's environment.
  [[ -z "${CALLER_COMPOSE_FILE}" ]] || files=("${COMPOSE_FILES[@]}")
  for file in "${files[@]}"; do
    default_files+="  $(bash_source_quote "${file}")"$'\n'
  done
  if (( ${#COMPOSE_FILES[@]} > 1 )); then
    if list_data="$(postgres_data)" && [[ "${list_data}" != "$(COMPOSE_FILES=("${COMPOSE_FILE}"); postgres_data)" ]]; then
      list_data="${list_data:-no volume}"
    else
      list_data=""
    fi
  fi

  cat <<EOF
#!/usr/bin/env bash
set -euo pipefail

WORK_DIR=$(bash_source_quote "${WORK_DIR}")
ENV_FILE=$(bash_source_quote "${ENV_FILE}")
MULTI_API_OVERRIDE=$(bash_source_quote "${MULTI_API_OVERRIDE}")
FETCHES_MULTI_API_FILES=false
CALLER_COMPOSE_FILE="\${COMPOSE_FILE:-}"
COMPOSE_FILE=$(bash_source_quote "${COMPOSE_FILE}")
# The Compose files, unless COMPOSE_FILE in .env (or the environment) names some.
COMPOSE_FILES=(
${default_files})
COMPOSE_FILE_PROBLEM=""
# Where the list puts the Postgres data ("no volume" if nowhere), if docker-compose.yml
# alone puts it elsewhere.
LIST_POSTGRES_DATA=$(bash_source_quote "${list_data}")

warn() {
  printf '[warn] %s\n' "\$*" >&2
}

fail() {
  printf '%s\n' "\$*" >&2
  exit 1
}

$(declare -f "${BOOT_HELPER_FUNCTIONS[@]}")

set_compose_command() {
  local file

  resolve_install_compose_files
  [[ -n "\${API_SLOTS_EVIDENCE}" ]] || list_is_readable \\
    || use_base_file_alone "docker compose cannot read its files together (reason above)"
  compose=(docker compose)
  for file in "\${COMPOSE_FILES[@]}"; do
    compose+=(-f "\${file}")
  done
  compose+=(--env-file "\${ENV_FILE}")
  up=("\${compose[@]}" up -d --pull never)
}

compose() {
  "\${compose[@]}" "\$@"
}

wait_for_docker() {
  for _ in \$(seq 1 60); do
    docker info >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}

# Capture the list first: piping into \`grep -q\` lets grep exit at the first
# match, a still-writing docker compose can be killed by SIGPIPE, and pipefail turns
# that into "no such service" (#7960). A failed query exits the helper rather
# than reading as "absent": callers test this in an if, where set -e is off.
service_exists() {
  local services
  if ! services="\$("\${compose[@]}" config --services)"; then
    echo "Failed to read Compose services from docker compose config --services." >&2
    exit 1
  fi
  grep -qx -- "\$1" <<< "\${services}"
}

# Starts the named services, without those another listed file switches off:
# naming one would start it.
start() {
  local word args=() any="false"

  for word in "\$@"; do
    if [[ "\${word}" != --* ]]; then
      (( \${#COMPOSE_FILES[@]} == 1 )) || service_exists "\${word}" || continue
      any="true"
    fi
    args+=("\${word}")
  done
  [[ "\${any}" == "false" ]] || "\${up[@]}" "\${args[@]}"
}

start_remaining_services() {
  local service services

  if ! services="\$(listed_services own)"; then
    echo "Failed to read Compose services from docker compose config --services." >&2
    return 1
  fi

  while IFS= read -r service; do
    [[ -n "\${service}" ]] || continue
    case "\${service}" in
      postgres|redis|binaries-init|api|web|caddy) continue ;;
    esac
    "\${up[@]}" "\${service}"
  done <<< "\${services}"
}

case "\${1:-up}" in
  up)
    wait_for_docker
    set_compose_command
    "\${compose[@]}" config --quiet
    [[ -z "\${COMPOSE_FILE_PROBLEM}" || -z "\${LIST_POSTGRES_DATA}" || "\$(postgres_data)" == "\${LIST_POSTGRES_DATA}" ]] \\
      || fail "Not started: \${COMPOSE_FILE} alone keeps the Postgres data in \$(postgres_data). With COMPOSE_FILE that is \${LIST_POSTGRES_DATA}, so Breeze would start with another database. Correct COMPOSE_FILE (warning above), then start this service again."

    start postgres redis
    start --force-recreate binaries-init
    start --force-recreate api web

    if service_exists caddy; then
      "\${up[@]}" --force-recreate caddy
    fi

    start_remaining_services
    start_extra_services --pull never
    ;;
  down)
    if docker info >/dev/null 2>&1; then
      set_compose_command
      "\${compose[@]}" down --timeout 60 --remove-orphans
    fi
    ;;
  *)
    echo "Usage: \$0 [up|down]" >&2
    exit 2
    ;;
esac
EOF
}

write_boot_helper() {
  local helper_dir helper_tmp

  helper_dir="${SYSTEMD_HELPER_FILE%/*}"
  helper_tmp="$(mktemp)"
  render_boot_helper > "${helper_tmp}"
  run_privileged install -d -m 0755 "${helper_dir}"
  run_privileged install -m 0755 "${helper_tmp}" "${SYSTEMD_HELPER_FILE}"
  rm -f "${helper_tmp}"
}

# Prints the systemd unit to stdout. Every directive here is validated by
# scripts/check-guided-setup-systemd-unit.sh (systemd-analyze verify in CI):
# a unit that systemd rejects surfaces as "bad unit file setting" only at the
# self-hoster's `systemctl enable --now`, which has already shipped twice
# (#4201: Type=oneshot + Restart=, then a quoted WorkingDirectory=).
render_systemd_unit() {
  cat <<EOF
[Unit]
Description=Breeze RMM Docker Compose startup repair
Requires=docker.service
Wants=network-online.target
After=docker.service network-online.target
StartLimitIntervalSec=0

[Service]
Type=oneshot
WorkingDirectory=$(systemd_escape_specifiers "${WORK_DIR}")
ExecStart=$(systemd_escape_specifiers "$(shell_quote "${SYSTEMD_HELPER_FILE}")")
ExecStop=$(systemd_escape_specifiers "$(shell_quote "${SYSTEMD_HELPER_FILE}")") down
RemainAfterExit=yes
TimeoutStartSec=15min
TimeoutStopSec=3min

[Install]
WantedBy=multi-user.target
EOF
}

# --render-systemd-unit DIR: write both generated files unprivileged and stop.
render_systemd_artifacts() {
  local dir="$1" helper_name

  helper_name="${SYSTEMD_HELPER_FILE##*/}"
  mkdir -p "${dir}"
  render_boot_helper > "${dir}/${helper_name}"
  chmod 0755 "${dir}/${helper_name}"
  render_systemd_unit > "${dir}/${SYSTEMD_SERVICE_NAME}.service"
  log "Rendered ${dir}/${SYSTEMD_SERVICE_NAME}.service and ${dir}/${helper_name} (nothing installed)."
}

install_systemd_boot_service() {
  local unit_file unit_tmp

  if dry_run_enabled; then
    dry_run_log "Would install Compose boot helper at ${SYSTEMD_HELPER_FILE}."
    dry_run_log "Would install systemd unit at /etc/systemd/system/${SYSTEMD_SERVICE_NAME}.service."
    dry_run_log "Would run: systemctl daemon-reload"
    dry_run_log "Would run: systemctl enable --now ${SYSTEMD_SERVICE_NAME}.service"
    return
  fi

  write_boot_helper
  unit_file="/etc/systemd/system/${SYSTEMD_SERVICE_NAME}.service"
  unit_tmp="$(mktemp)"
  render_systemd_unit > "${unit_tmp}"

  run_privileged install -m 0644 "${unit_tmp}" "${unit_file}"
  rm -f "${unit_tmp}"
  run_privileged systemctl daemon-reload
  run_privileged systemctl enable --now "${SYSTEMD_SERVICE_NAME}.service"
  # `enable --now` exits 0 when the enable succeeds even if the start did not
  # (a rejected unit prints "Failed to start ... bad unit file setting" and the
  # script used to carry on to "Guided setup complete" — #4201). Verify the
  # unit is actually running before claiming success.
  if ! systemctl is-active --quiet "${SYSTEMD_SERVICE_NAME}.service"; then
    warn "${SYSTEMD_SERVICE_NAME}.service was installed but is not active:"
    systemctl status "${SYSTEMD_SERVICE_NAME}.service" --no-pager -l 2>&1 | sed 's/^/  /' >&2 || true
    fail "The reboot-startup service failed to start. Fix the unit (journalctl -u ${SYSTEMD_SERVICE_NAME}.service) or rerun with --install-systemd; the Breeze stack itself is unaffected."
  fi
  log "${C_OK}Installed ${SYSTEMD_HELPER_FILE}; ${SYSTEMD_SERVICE_NAME}.service is enabled and active.${C_RESET}"
}

configure_boot_start() {
  section "Reboot Startup"

  if ! systemd_available; then
    if dry_run_enabled; then
      warn "systemd is not available on this host; dry run will still show the systemd service choice."
    else
      warn "systemd is not available; Breeze will rely on Docker restart policies after host reboots."
      return
    fi
  fi

  log "After a host reboot, Docker may restart individual containers before dependencies are ready."
  log "Setup can install a small systemd service that gives Breeze a cleaner shutdown and startup path:"
  log "  - on shutdown, it asks Docker Compose to stop the Breeze stack before Docker itself stops"
  log "  - on startup, it reruns Docker Compose after Docker and networking are online"
  log "This helps Breeze stop cleanly and then start Postgres/Redis, API/Web, and optional services in the intended order."

  case "${INSTALL_SYSTEMD}" in
    true|TRUE|yes|YES|1)
      install_systemd_boot_service
      return
      ;;
    false|FALSE|no|NO|0)
      log "Skipping systemd boot service because BREEZE_SETUP_INSTALL_SYSTEMD=${INSTALL_SYSTEMD}."
      return
      ;;
    "")
      ;;
    *)
      fail "BREEZE_SETUP_INSTALL_SYSTEMD must be true or false."
      ;;
  esac

  if [[ "${YES_MODE}" == "true" ]]; then
    warn "Skipping systemd boot service in --yes mode. Set BREEZE_SETUP_INSTALL_SYSTEMD=true to install it non-interactively."
    return
  fi

  if ask_yes_no "Install the Breeze reboot startup service now?" "yes"; then
    install_systemd_boot_service
  else
    warn "Skipped systemd boot service. After a host reboot, rerun docker compose up -d from ${WORK_DIR} if API/Web do not recover cleanly."
  fi
}

install_systemd_only() {
  section "Boot Startup"
  require_command docker

  if ! docker compose version >/dev/null 2>&1; then
    fail "Docker Compose v2 plugin is required. Install Docker Engine/Desktop with the compose plugin."
  fi

  [[ -f "${COMPOSE_FILE}" ]] || fail "Missing ${COMPOSE_FILE}"
  [[ -f "${ENV_FILE}" ]] || fail "Missing ${ENV_FILE}"

  use_install_compose_files
  validate_compose_config

  if ! systemd_available && ! dry_run_enabled; then
    fail "systemd is not available on this host."
  elif ! systemd_available; then
    warn "systemd is not available on this host; dry run will show what would be installed."
  fi

  install_systemd_boot_service
}

remove_generated_proxy_override_if_present() {
  if [[ ! -f "${COMPOSE_PROXY_OVERRIDE_FILE}" ]]; then
    return
  fi

  if ! grep -q 'Generated by scripts/guided-setup.sh' "${COMPOSE_PROXY_OVERRIDE_FILE}"; then
    warn "Leaving existing ${COMPOSE_PROXY_OVERRIDE_FILE}; it was not generated by this setup script."
    return
  fi

  backup_file "${COMPOSE_PROXY_OVERRIDE_FILE}"
  rm -f "${COMPOSE_PROXY_OVERRIDE_FILE}"
  log "Removed legacy external-proxy Compose override. ${COMPOSE_FILE} is now generated as the runnable Compose file."
}

fail_compose_rewrite() {
  local generated_file="$1"
  shift
  rm -f "${generated_file}"
  fail "$*"
}

assert_generated_compose_contains() {
  local generated_file="$1"
  local expected="$2"
  local description="$3"

  if ! grep -Fq -- "${expected}" "${generated_file}"; then
    fail_compose_rewrite "${generated_file}" "Generated Compose file is missing ${description}; ${COMPOSE_FILE} was left unchanged."
  fi
}

assert_generated_compose_absent_regex() {
  local generated_file="$1"
  local unexpected_regex="$2"
  local description="$3"

  if grep -Eq -- "${unexpected_regex}" "${generated_file}"; then
    fail_compose_rewrite "${generated_file}" "Generated Compose file still contains ${description}; ${COMPOSE_FILE} was left unchanged."
  fi
}

assert_external_proxy_compose_rewrite() {
  local generated_file="$1"

  [[ -s "${generated_file}" ]] || fail_compose_rewrite "${generated_file}" "Generated external-proxy Compose file was empty; ${COMPOSE_FILE} was left unchanged."
  assert_generated_compose_absent_regex "${generated_file}" '^  caddy:[[:space:]]*$' "the packaged Caddy service"
  assert_generated_compose_absent_regex "${generated_file}" '^  caddy_(data|config):[[:space:]]*$' "packaged Caddy volumes"
  # shellcheck disable=SC2016
  assert_generated_compose_contains "${generated_file}" '      - "${BREEZE_PROXY_BIND_HOST:-127.0.0.1}:${BREEZE_API_HOST_PORT:-3001}:3001"' "the API host port mapping"
  # shellcheck disable=SC2016
  assert_generated_compose_contains "${generated_file}" '      - "${BREEZE_PROXY_BIND_HOST:-127.0.0.1}:${BREEZE_WEB_HOST_PORT:-4321}:4321"' "the Web host port mapping"
}

write_external_proxy_compose_file() {
  local tmp

  if grep -q 'Generated by scripts/guided-setup.sh for external reverse proxy mode' "${COMPOSE_FILE}" \
    && ! grep -q '^  caddy:' "${COMPOSE_FILE}"; then
    log "${COMPOSE_FILE} is already configured for an external reverse proxy."
    return
  fi

  if ! grep -q '^  caddy:' "${COMPOSE_FILE}"; then
    fail "${COMPOSE_FILE} does not contain the packaged Caddy service. Restore the original Compose file or rerun with --download before switching proxy modes."
  fi

  tmp="$(mktemp "${COMPOSE_FILE}.tmp.XXXXXX")"
  backup_file "${COMPOSE_FILE}"

  if ! awk '
    NR == 1 {
      print "# Generated by scripts/guided-setup.sh for external reverse proxy mode."
      print "# Packaged Caddy has been removed; API/Web host ports are configured from .env."
      print "# Port env vars: BREEZE_PROXY_BIND_HOST, BREEZE_API_HOST_PORT, BREEZE_WEB_HOST_PORT."
    }

    /^services:[[:space:]]*$/ {
      in_volumes = 0
      print
      next
    }

    /^volumes:[[:space:]]*$/ {
      in_volumes = 1
      print
      next
    }

    in_volumes && /^  caddy_(data|config):[[:space:]]*$/ {
      next
    }

    /^  caddy:[[:space:]]*$/ {
      skip_caddy = 1
      next
    }

    skip_caddy && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ {
      skip_caddy = 0
      service = $1
      sub(/:$/, "", service)
      print
      next
    }

    skip_caddy {
      next
    }

    /^  [A-Za-z0-9_-]+:[[:space:]]*$/ {
      service = $1
      sub(/:$/, "", service)
      print
      next
    }

    service == "api" && /^    restart: unless-stopped[[:space:]]*$/ {
      print
      print "    ports:"
      print "      - \"${BREEZE_PROXY_BIND_HOST:-127.0.0.1}:${BREEZE_API_HOST_PORT:-3001}:3001\""
      next
    }

    service == "web" && /^    restart: unless-stopped[[:space:]]*$/ {
      print
      print "    ports:"
      print "      - \"${BREEZE_PROXY_BIND_HOST:-127.0.0.1}:${BREEZE_WEB_HOST_PORT:-4321}:4321\""
      next
    }

    {
      print
    }
  ' "${COMPOSE_FILE}" > "${tmp}"; then
    rm -f "${tmp}"
    fail "Failed to generate external-proxy Compose file; ${COMPOSE_FILE} was left unchanged."
  fi

  assert_external_proxy_compose_rewrite "${tmp}"
  if ! mv "${tmp}" "${COMPOSE_FILE}"; then
    rm -f "${tmp}"
    fail "Failed to replace ${COMPOSE_FILE} with generated external-proxy Compose file."
  fi
}

ensure_local_storage_dirs() {
  mkdir -p \
    "${WORK_DIR}/data/binaries" \
    "${WORK_DIR}/data/api" \
    "${WORK_DIR}/data/postgres" \
    "${WORK_DIR}/data/valkey"
  # A pre-Valkey release's Compose file still mounts redis_data.
  if grep -Eq -- '- (redis_data|\./data/redis):/data' "${COMPOSE_FILE}"; then
    mkdir -p "${WORK_DIR}/data/redis"
  fi

  if grep -q '^  caddy:' "${COMPOSE_FILE}"; then
    mkdir -p \
      "${WORK_DIR}/data/caddy/data" \
      "${WORK_DIR}/data/caddy/config"
  fi
}

assert_local_storage_compose_rewrite() {
  local generated_file="$1"

  [[ -s "${generated_file}" ]] || fail_compose_rewrite "${generated_file}" "Generated local-storage Compose file was empty; ${COMPOSE_FILE} was left unchanged."

  assert_generated_compose_absent_regex "${generated_file}" '^[[:space:]]+- binaries:/target[[:space:]]*$' "the binaries named-volume init mount"
  assert_generated_compose_absent_regex "${generated_file}" '^[[:space:]]+- api_data:/data[[:space:]]*$' "the API named-volume mount"
  assert_generated_compose_absent_regex "${generated_file}" '^[[:space:]]+- binaries:/data/binaries:ro[[:space:]]*$' "the API binaries named-volume mount"
  assert_generated_compose_absent_regex "${generated_file}" '^[[:space:]]+- postgres_data:/var/lib/postgresql/data[[:space:]]*$' "the Postgres named-volume mount"
  assert_generated_compose_absent_regex "${generated_file}" '^[[:space:]]+- [$][{]POSTGRES_DATA_VOLUME' "the Postgres data-volume selector mount"
  assert_generated_compose_absent_regex "${generated_file}" '^[[:space:]]+- (valkey|redis)_data:/data[[:space:]]*$' "a Valkey or Redis named-volume mount"

  assert_generated_compose_contains "${generated_file}" '      - ./data/binaries:/target' "the binaries init bind mount"
  assert_generated_compose_contains "${generated_file}" '      - ./data/api:/data' "the API data bind mount"
  assert_generated_compose_contains "${generated_file}" '      - ./data/binaries:/data/binaries:ro' "the API binaries bind mount"
  assert_generated_compose_contains "${generated_file}" '      - ./data/postgres:/var/lib/postgresql/data' "the Postgres data bind mount"
  grep -Eq '^      - \./data/(valkey|redis):/data$' "${generated_file}" \
    || fail_compose_rewrite "${generated_file}" "Generated local-storage Compose file is missing the Valkey data bind mount; ${COMPOSE_FILE} was left unchanged."

  if grep -Eq '^  caddy:[[:space:]]*$' "${generated_file}"; then
    assert_generated_compose_absent_regex "${generated_file}" '^[[:space:]]+- caddy_data:/data[[:space:]]*$' "the Caddy data named-volume mount"
    assert_generated_compose_absent_regex "${generated_file}" '^[[:space:]]+- caddy_config:/config[[:space:]]*$' "the Caddy config named-volume mount"
    assert_generated_compose_contains "${generated_file}" '      - ./data/caddy/data:/data' "the Caddy data bind mount"
    assert_generated_compose_contains "${generated_file}" '      - ./data/caddy/config:/config' "the Caddy config bind mount"
  fi
}

write_local_storage_compose_file() {
  local tmp

  ensure_local_storage_dirs

  if uses_local_storage; then
    log "${COMPOSE_FILE} is already configured for local ./data storage."
    return
  fi

  tmp="$(mktemp "${COMPOSE_FILE}.tmp.XXXXXX")"
  backup_file "${COMPOSE_FILE}"

  if ! awk '
    NR == 1 {
      print "# Generated by scripts/guided-setup.sh for local storage mode."
      print "# Persistent container data is stored under ./data next to this Compose file."
    }

    /^volumes:[[:space:]]*$/ {
      skip_top_volumes = 1
      next
    }

    skip_top_volumes && /^secrets:[[:space:]]*$/ {
      skip_top_volumes = 0
      print
      next
    }

    skip_top_volumes {
      next
    }

    {
      gsub("- binaries:/target", "- ./data/binaries:/target")
      gsub("- caddy_data:/data", "- ./data/caddy/data:/data")
      gsub("- caddy_config:/config", "- ./data/caddy/config:/config")
      gsub("- api_data:/data", "- ./data/api:/data")
      gsub("- binaries:/data/binaries:ro", "- ./data/binaries:/data/binaries:ro")
      gsub("- postgres_data:/var/lib/postgresql/data", "- ./data/postgres:/var/lib/postgresql/data")
      # The data-volume selector (#11418). Bracket expressions keep the regex
      # literal in every awk (gawk, mawk, BSD awk).
      gsub("- [$][{]POSTGRES_DATA_VOLUME:-postgres_data[}]:/var/lib/postgresql/data", "- ./data/postgres:/var/lib/postgresql/data")
      gsub("- valkey_data:/data", "- ./data/valkey:/data")
      # Compose files from releases before Valkey (the upgrade guide fetches
      # this script from main).
      gsub("- redis_data:/data", "- ./data/redis:/data")
      print
    }
  ' "${COMPOSE_FILE}" > "${tmp}"; then
    rm -f "${tmp}"
    fail "Failed to generate local-storage Compose file; ${COMPOSE_FILE} was left unchanged."
  fi

  assert_local_storage_compose_rewrite "${tmp}"
  if ! mv "${tmp}" "${COMPOSE_FILE}"; then
    rm -f "${tmp}"
    fail "Failed to replace ${COMPOSE_FILE} with generated local-storage Compose file."
  fi
  log "Generated ${COMPOSE_FILE} with local ./data bind mounts."
}

print_npm_advanced_tab_config() {
  cat <<EOF
# Breeze NPM Advanced config.
# Covers Breeze self-host API/Web traffic in NPM-safe syntax.
# If you raise MAX_TRANSFER_SIZE_MB, raise client_max_body_size to match.
client_max_body_size 512m;
proxy_read_timeout 86400s;
proxy_send_timeout 86400s;
proxy_buffering off;
proxy_request_buffering off;

location = /oauth/consent {
    proxy_pass http://${PROXY_TARGET_HOST}:${WEB_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$http_connection;
}

location /oauth/consent/ {
    proxy_pass http://${PROXY_TARGET_HOST}:${WEB_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$http_connection;
}

location = /activate/complete {
    proxy_pass http://${PROXY_TARGET_HOST}:${WEB_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$http_connection;
}

location /activate/complete/ {
    proxy_pass http://${PROXY_TARGET_HOST}:${WEB_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$http_connection;
}

location = /api {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$http_connection;
}

location /api/ {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$http_connection;
}

location = /oauth {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location /oauth/ {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location = /.well-known/oauth-authorization-server {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location = /.well-known/oauth-protected-resource {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location = /.well-known/jwks.json {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location = /s {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location /s/ {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location = /i {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location /i/ {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location = /health {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location /health/ {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location = /ready {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location = /metrics {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location /metrics/ {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location = /activate {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location /activate/ {
    proxy_pass http://${PROXY_TARGET_HOST}:${API_HOST_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
}
EOF
}

write_reverse_proxy_guide() {
  local mode="$1"
  local app_host="$2"
  local tmp
  tmp="$(mktemp "${PROXY_GUIDE_FILE}.tmp.XXXXXX")"

  cat > "${tmp}" <<EOF
# Breeze Reverse Proxy Setup

Generated by \`scripts/guided-setup.sh\` for: ${mode}

## Published Breeze Services

The generated docker-compose.yml removes Breeze's packaged Caddy and publishes
the app services directly on the host. Bind IP and host ports are controlled
from .env:

- API: \`http://${PROXY_TARGET_HOST}:${API_HOST_PORT}\`
- Web dashboard: \`http://${PROXY_TARGET_HOST}:${WEB_HOST_PORT}\`
- Docker bind address: \`${PROXY_BIND_HOST}\`
- Public hostname: \`${app_host}\`

Your reverse proxy must route API/OAuth/agent paths to the API service and all
other dashboard paths to the Web service.

If the reverse proxy is not on the Breeze host, allow ports \`${API_HOST_PORT}\`
and \`${WEB_HOST_PORT}\` through the host firewall only from the proxy's source
IP/CIDR.
EOF

  if [[ "${REVERSE_PROXY_MODE}" == "npm" ]]; then
    cat >> "${tmp}" <<EOF
## Nginx Proxy Manager

Create one Proxy Host for \`${app_host}\`.

Details tab:

- Domain Names: \`${app_host}\`
- Scheme: \`http\`
- Forward Hostname / IP: \`${PROXY_TARGET_HOST}\`
- Forward Port: \`${WEB_HOST_PORT}\`
- Websockets Support: enabled
- Block Common Exploits: enabled
- Cache Assets: disabled
- SSL: request or select the certificate for \`${app_host}\`
- Force SSL: enabled
- HTTP/2 Support: enabled

Advanced tab copy/paste. This includes Breeze's API/Web path routing, so you
do not need to add separate NPM Custom Locations:

\`\`\`nginx
$(print_npm_advanced_tab_config)
\`\`\`
EOF
  fi

  cat >> "${tmp}" <<EOF
## Generic Reverse Proxy Requirements

API upstream: \`http://${PROXY_TARGET_HOST}:${API_HOST_PORT}\`.

Web upstream: \`http://${PROXY_TARGET_HOST}:${WEB_HOST_PORT}\`.

Use your proxy's path matching, middleware, or router rules to split traffic
between those two upstreams.

Route these API paths to the API upstream:

- \`/api/*\`
- \`/s/*\`
- \`/health\`, \`/health/*\`, \`/ready\`
- \`/metrics/*\`
- \`/i/*\`
- \`/oauth/*\`, except \`/oauth/consent\` and \`/oauth/consent/*\`
- \`/.well-known/oauth-authorization-server\`
- \`/.well-known/oauth-protected-resource\`
- \`/.well-known/jwks.json\`
- \`/activate/*\`, except the web activation routes below

Route these web paths to the Web upstream:

- \`/oauth/consent\`
- \`/oauth/consent/*\`
- \`/activate/complete\`
- \`/activate/*\` when the query string includes \`status=...\`
- \`/\` catch-all

Disable buffering and use long read/send timeouts for streaming paths:

- \`/api/v1/mcp/sse\`
- \`/api/v1/helper/chat/sessions/*/messages\`
- \`/api/v1/ai/sessions/*/stream\`

Enable WebSocket upgrades for all proxied paths.

Client address headers:

- Set \`X-Forwarded-For\` and \`X-Real-IP\` to the address of the connection your
  proxy accepted. Replace any value the client sent; do not append to it. The
  API reads the first address in \`X-Forwarded-For\`.
- If another proxy or CDN sits in front of this one, configure this proxy to take
  the client address only from that hop (nginx: \`set_real_ip_from\` and
  \`real_ip_header\`), then set the headers from the result.
EOF

  if [[ -f "${PROXY_GUIDE_FILE}" ]]; then
    backup_file "${PROXY_GUIDE_FILE}"
  fi
  if [[ ! -s "${tmp}" ]]; then
    rm -f "${tmp}"
    fail "Generated reverse proxy guide was empty; ${PROXY_GUIDE_FILE} was left unchanged."
  fi
  if ! mv "${tmp}" "${PROXY_GUIDE_FILE}"; then
    rm -f "${tmp}"
    fail "Failed to replace ${PROXY_GUIDE_FILE} with generated reverse proxy guide."
  fi
}

select_proxy_target_host() {
  local existing detected ips=()
  local index choice manual status

  existing="$(get_env_value "BREEZE_PROXY_TARGET_HOST")"
  if [[ -n "${existing}" ]]; then
    PROXY_TARGET_HOST="${existing}"
  fi

  if [[ -n "${PROXY_TARGET_HOST}" ]]; then
    while true; do
      if ! read_prompt choice "Use existing reverse-proxy target host ${PROXY_TARGET_HOST}? [Y/n] or b to go back: "; then
        fail "No input received for reverse-proxy target host reuse."
      fi
      choice="${choice:-yes}"
      case "${choice}" in
        y|Y|yes|YES|Yes) return ;;
        n|N|no|NO|No) break ;;
        b|B|back|Back|BACK) return "${BACK_STATUS}" ;;
        *) log "Choose yes, no, or b to go back." ;;
      esac
    done
  fi

  while IFS= read -r detected; do
    [[ -n "${detected}" ]] && ips+=("${detected}")
  done < <(scan_local_ipv4_addresses)

  subsection "Reverse Proxy Target"
  log "Select the IP/host your third-party reverse proxy should connect to."
  log "This is the Breeze upstream address used by NPM or another reverse proxy."
  log "Use 127.0.0.1 only when the reverse proxy runs on the same Breeze machine."
  if (( ${#ips[@]} > 0 )); then
    log ""
    log "Detected local IPv4 addresses:"
    index=1
    for detected in "${ips[@]}"; do
      log "  ${index}) ${detected}"
      index=$((index + 1))
    done
  else
    warn "No non-loopback local IPv4 addresses were detected."
  fi
  log ""
  log "  l) 127.0.0.1 (same-host proxy)"
  log "  m) Enter manually"
  log "  b) Back to reverse proxy choice"

  while true; do
    if (( ${#ips[@]} > 0 )); then
      if ! read_prompt choice "Breeze upstream selection [1]: "; then
        fail "No input received for Breeze instance IP."
      fi
      choice="${choice:-1}"
    else
      if ! read_prompt choice "Breeze upstream selection [m]: "; then
        fail "No input received for Breeze instance IP."
      fi
      choice="${choice:-m}"
    fi

    case "${choice}" in
      b|B|back|Back|BACK)
        return "${BACK_STATUS}"
        ;;
      l|L|local|localhost)
        PROXY_TARGET_HOST="127.0.0.1"
        return
        ;;
      m|M|manual)
        if manual="$(prompt_host_or_back "BREEZE_PROXY_TARGET_HOST" "Manual Breeze instance IP or hostname for proxy upstreams" "" true "reverse proxy choice")"; then
          :
        else
          status=$?
          if [[ "${status}" -eq "${BACK_STATUS}" ]]; then
            return "${BACK_STATUS}"
          fi
          return "${status}"
        fi
        PROXY_TARGET_HOST="${manual}"
        return
        ;;
      ''|*[!0-9]*)
        log "Choose a number, l, m, or b."
        ;;
      *)
        if (( choice >= 1 && choice <= ${#ips[@]} )); then
          PROXY_TARGET_HOST="${ips[$((choice - 1))]}"
          return
        fi
        log "Choose a number from the detected list, l, m, or b."
        ;;
    esac
  done
}

docker_bridge_gateway() {
  # Docker assigns the .1 address of a user-defined bridge network's subnet as the
  # gateway; the api container sees that gateway as the source for a same-host
  # proxy's NAT'd packets. Honor an exported BREEZE_DOCKER_SUBNET override (the
  # same var docker-compose.yml reads as ${BREEZE_DOCKER_SUBNET:-172.31.0.0/24});
  # fall back to the compose default when it is unset or not a well-formed
  # A.B.C.D/NN whose .1 is a valid IPv4 address. Users who override the subnet
  # only in .env can instead set TRUSTED_PROXY_CIDRS explicitly (honored above).
  # Parameter expansion, not a regex capture: bash 3.2 (macOS) populates
  # BASH_REMATCH unreliably for this pattern, so strip the CIDR suffix and the
  # last octet with ${var%...} instead. is_ipv4_address then validates the result.
  local subnet base prefix gateway
  subnet="${BREEZE_DOCKER_SUBNET:-172.31.0.0/24}"
  base="${subnet%/*}"   # A.B.C.D/NN -> A.B.C.D
  prefix="${base%.*}"   # A.B.C.D    -> A.B.C  (unchanged if base has no dot)
  gateway="${prefix}.1"
  if [[ "${base}" != "${prefix}" ]] && is_ipv4_address "${gateway}"; then
    printf '%s' "${gateway}"
    return
  fi
  printf '%s' "172.31.0.1"
}

default_external_proxy_cidrs() {
  local existing target

  existing="$(get_env_value "BREEZE_EXTERNAL_PROXY_CIDRS")"
  if looks_like_placeholder "${existing}"; then
    existing=""
  fi
  if [[ -n "${existing}" ]]; then
    printf '%s' "${existing}"
    return
  fi

  target="${PROXY_TARGET_HOST}"
  case "${target}" in
    127.*|localhost)
      # In external-proxy mode the API is reached via a PUBLISHED host port, so a
      # same-host proxy's packets are NAT'd through the breeze bridge network and
      # the api container sees the bridge GATEWAY as the source — not 127.0.0.1,
      # which would match nothing and silently disable real-client-IP trust. Use
      # the gateway (.1) of the breeze network's subnet, honoring a
      # BREEZE_DOCKER_SUBNET override the same way docker-compose.yml does.
      printf '%s/32' "$(docker_bridge_gateway)"
      return
      ;;
  esac

  printf '%s' ""
}

is_ipv4_address() {
  local ip="$1"
  local octet
  local -a octets=()

  [[ "${ip}" =~ ^[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+$ ]] || return 1
  IFS=. read -r -a octets <<< "${ip}"
  [[ "${#octets[@]}" -eq 4 ]] || return 1
  for octet in "${octets[@]}"; do
    [[ "${octet}" =~ ^[0-9]+$ ]] || return 1
    (( 10#${octet} >= 0 && 10#${octet} <= 255 )) || return 1
  done
  return 0
}

proxy_source_to_cidr_default() {
  local source="$1"

  case "${source}" in
    127.*|localhost)
      # A same-host proxy reaches the API via a published port, so the api
      # container sees the breeze bridge network's gateway (.1 of its subnet,
      # default 172.31.0.0/24), never loopback. See default_external_proxy_cidrs
      # and docker_bridge_gateway for the full rationale.
      printf '%s/32' "$(docker_bridge_gateway)"
      return
      ;;
  esac

  if [[ "${source}" == */* || "${source}" == *,* ]]; then
    printf '%s' "${source}"
    return
  fi

  if is_ipv4_address "${source}"; then
    printf '%s/32' "${source}"
    return
  fi

  if [[ "${source}" == *:* ]]; then
    printf '%s/128' "${source}"
    return
  fi

  printf '%s' "${source}"
}

is_private_or_local_ipv4() {
  local ip="$1"
  local first second _third _fourth

  is_ipv4_address "${ip}" || return 1
  IFS=. read -r first second _third _fourth <<< "${ip}"
  (( 10#${first} == 10 )) && return 0
  (( 10#${first} == 127 )) && return 0
  (( 10#${first} == 172 && 10#${second} >= 16 && 10#${second} <= 31 )) && return 0
  (( 10#${first} == 192 && 10#${second} == 168 )) && return 0
  (( 10#${first} == 169 && 10#${second} == 254 )) && return 0
  (( 10#${first} == 100 && 10#${second} >= 64 && 10#${second} <= 127 )) && return 0
  return 1
}

is_private_or_local_ipv6() {
  local lower
  lower="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  [[ "${lower}" == "::1" || "${lower}" == fc* || "${lower}" == fd* || "${lower}" == fe80:* ]]
}

trim_spaces() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "${value}"
}

validate_proxy_cidrs() {
  local value="$1"
  local entry network prefix version max_prefix
  local -a entries=()

  IFS=, read -r -a entries <<< "${value}"
  if [[ "${#entries[@]}" -eq 0 ]]; then
    warn "TRUSTED_PROXY_CIDRS is required for external reverse proxy mode."
    return 1
  fi

  for entry in "${entries[@]}"; do
    entry="$(trim_spaces "${entry}")"
    if [[ -z "${entry}" ]]; then
      warn "TRUSTED_PROXY_CIDRS contains an empty entry."
      return 1
    fi

    case "${entry}" in
      private_ranges|0.0.0.0/0|::/0)
        warn "TRUSTED_PROXY_CIDRS must not trust all private ranges or all source IPs."
        return 1
        ;;
    esac

    network="${entry%%/*}"
    prefix=""
    if [[ "${entry}" == */* ]]; then
      prefix="${entry#*/}"
    fi

    if is_ipv4_address "${network}"; then
      version=4
      max_prefix=32
    elif [[ "${network}" == *:* ]]; then
      version=6
      max_prefix=128
    else
      warn "TRUSTED_PROXY_CIDRS entry is not an IP/CIDR: ${entry}"
      return 1
    fi

    if [[ -n "${prefix}" ]]; then
      if [[ ! "${prefix}" =~ ^[0-9]+$ || "${prefix}" -lt 0 || "${prefix}" -gt "${max_prefix}" ]]; then
        warn "TRUSTED_PROXY_CIDRS entry has an invalid prefix: ${entry}"
        return 1
      fi

      if [[ "${version}" -eq 4 ]] && is_private_or_local_ipv4 "${network}" && [[ "${prefix}" -ne 32 ]]; then
        warn "Private IPv4 reverse proxy sources must be exact hosts. Enter the proxy host IP with /32, not a LAN-wide CIDR like ${entry}."
        return 1
      fi

      if [[ "${version}" -eq 6 ]] && is_private_or_local_ipv6 "${network}" && [[ "${prefix}" -ne 128 ]]; then
        warn "Private IPv6 reverse proxy sources must be exact hosts. Enter the proxy host IP with /128, not a broad CIDR like ${entry}."
        return 1
      fi
    fi
  done

  return 0
}

is_port_number() {
  local value="$1"

  [[ "${value}" =~ ^[0-9]+$ ]] || return 1
  (( 10#${value} >= 1 && 10#${value} <= 65535 ))
}

is_host_name_or_ipv4() {
  local value="$1"

  [[ -n "${value}" ]] || return 1
  [[ ! "${value}" =~ [[:space:]] ]] || return 1
  [[ "${value}" != *[:/?#@]* ]] || return 1
  [[ "${#value}" -le 253 ]] || return 1
  [[ "${value}" == "localhost" ]] && return 0
  is_ipv4_address "${value}" && return 0
  [[ "${value}" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?([.][A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$ ]]
}

is_postgres_identifier() {
  # A safe, unquoted Postgres role/database name. Restricting to this keeps BOTH
  # the .env DATABASE_URL (host tooling) AND the compose-built container URL
  # (postgresql://${POSTGRES_USER}:...@postgres/${POSTGRES_DB}) well-formed —
  # the installer cannot encode the value inside the compose file, so validating
  # here is the only fix that covers both. Max 63 bytes per Postgres identifier.
  local value="$1"
  [[ "${value}" =~ ^[A-Za-z_][A-Za-z0-9_]{0,62}$ ]]
}

is_bind_host() {
  local value="$1"

  is_ipv4_address "${value}"
}

is_http_origin() {
  local value="$1"
  local rest host port

  [[ -n "${value}" ]] || return 1
  [[ ! "${value}" =~ [[:space:]] ]] || return 1
  [[ "${value}" != *,* ]] || return 1

  case "${value}" in
    http://*) rest="${value#http://}" ;;
    https://*) rest="${value#https://}" ;;
    *) return 1 ;;
  esac

  [[ -n "${rest}" ]] || return 1
  [[ "${rest}" != */* && "${rest}" != *\?* && "${rest}" != *#* ]] || return 1

  host="${rest}"
  port=""
  if [[ "${rest}" == *:* ]]; then
    host="${rest%:*}"
    port="${rest##*:}"
    [[ "${host}" != *:* ]] || return 1
    is_port_number "${port}" || return 1
  fi

  is_host_name_or_ipv4 "${host}"
}

validate_origin_list() {
  local value="$1"
  local origin
  local -a origins=()

  IFS=, read -r -a origins <<< "${value}"
  [[ "${#origins[@]}" -gt 0 ]] || return 1

  for origin in "${origins[@]}"; do
    origin="$(trim_spaces "${origin}")"
    is_http_origin "${origin}" || return 1
  done
}

is_bool_value() {
  case "$1" in
    true|false|TRUE|FALSE|True|False) return 0 ;;
    *) return 1 ;;
  esac
}

normalize_bool_value() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

set_proxy_cidr_default_from_source() {
  local source="$1"

  PROXY_CIDR_DEFAULT="$(proxy_source_to_cidr_default "${source}")"
  validate_proxy_cidrs "${PROXY_CIDR_DEFAULT}"
}

select_proxy_cidr_default_or_back() {
  local choice source_host

  PROXY_CIDR_DEFAULT="$(default_external_proxy_cidrs)"
  if [[ -n "${PROXY_CIDR_DEFAULT}" ]]; then
    return
  fi

  subsection "Proxy Location"
  log "Where does ${REVERSE_PROXY_LABEL} run?"
  log "  1) Same machine as Breeze (prefill $(proxy_source_to_cidr_default "${PROXY_TARGET_HOST}"))"
  log "  2) Different machine/VM/container host (you will enter the NPM/proxy IP next)"
  log "  b) Back to reverse proxy choice"

  while true; do
    if ! read_prompt choice "Proxy location [2]: "; then
      fail "No input received for reverse proxy location."
    fi
    choice="${choice:-2}"
    case "${choice}" in
      1|same|same-host|local)
        if set_proxy_cidr_default_from_source "${PROXY_TARGET_HOST}"; then
          return
        fi
        ;;
      2|different|remote|other)
        while true; do
          if ! read_prompt source_host "Proxy source IP as Breeze sees it, or b to go back: "; then
            fail "No input received for reverse proxy source IP."
          fi
          if is_back_answer "${source_host}"; then
            return "${BACK_STATUS}"
          fi
          if [[ -z "${source_host}" ]]; then
            warn "Reverse proxy source IP is required when the proxy runs on another machine."
            continue
          fi
          if set_proxy_cidr_default_from_source "${source_host}"; then
            return
          fi
        done
        ;;
      b|B|back|Back|BACK)
        return "${BACK_STATUS}"
        ;;
      *)
        log "Choose 1, 2, or b."
        ;;
    esac
  done
}

prompt_proxy_cidrs_or_back() {
  local default_value="$1"
  local answer

  while true; do
    if [[ -n "${default_value}" ]]; then
      if ! read_prompt answer "Exact reverse proxy source CIDR(s) allowed to send real client IP headers (BREEZE_EXTERNAL_PROXY_CIDRS) [${default_value}] or b to go back to reverse proxy choice: "; then
        fail "No input received for BREEZE_EXTERNAL_PROXY_CIDRS."
      fi
      if is_back_answer "${answer}"; then
        return "${BACK_STATUS}"
      fi
      answer="${answer:-${default_value}}"
    else
      if ! read_prompt answer "Exact reverse proxy source CIDR(s) allowed to send real client IP headers (BREEZE_EXTERNAL_PROXY_CIDRS) or b to go back to reverse proxy choice: "; then
        fail "No input received for BREEZE_EXTERNAL_PROXY_CIDRS."
      fi
      if is_back_answer "${answer}"; then
        return "${BACK_STATUS}"
      fi
    fi

    if validate_proxy_cidrs "${answer}"; then
      set_env_value "BREEZE_EXTERNAL_PROXY_CIDRS" "${answer}"
      printf '%s' "${answer}"
      return
    fi
  done
}

select_reverse_proxy() {
  if [[ "${YES_MODE}" == "true" ]]; then
    section "Reverse Proxy"
    REVERSE_PROXY_MODE="caddy"
    REVERSE_PROXY_LABEL="Packaged Caddy"
    remove_generated_proxy_override_if_present
    if ! grep -q '^  caddy:' "${COMPOSE_FILE}"; then
      fail "${COMPOSE_FILE} is configured for an external reverse proxy and no longer contains packaged Caddy. Restore a fresh Compose file with --download before selecting packaged Caddy."
    fi
    log "Using packaged Caddy direct mode."
    return
  fi

  while true; do
    local bind_default choice status

    section "Reverse Proxy"
    subsection "Traffic Entry Point"
    log "Choose how public HTTPS traffic reaches Breeze:"
    log "  1) Packaged Caddy direct (automatic HTTPS on ports 80/443)"
    log "  2) Nginx Proxy Manager in front of Breeze"
    log "  3) Other reverse proxy (generic nginx, Traefik, HAProxy, etc. requirements)"
    log "  b) Back to secret workflow"

    while true; do
      if ! read_prompt choice "Reverse proxy option [1]: "; then
        fail "No input received for reverse proxy selection."
      fi
      choice="${choice:-1}"
      case "${choice}" in
        1)
          REVERSE_PROXY_MODE="caddy"
          REVERSE_PROXY_LABEL="Packaged Caddy"
          remove_generated_proxy_override_if_present
          if ! grep -q '^  caddy:' "${COMPOSE_FILE}"; then
            fail "${COMPOSE_FILE} is configured for an external reverse proxy and no longer contains packaged Caddy. Restore a fresh Compose file with --download before selecting packaged Caddy."
          fi
          log "Selected packaged Caddy direct mode."
          return
          ;;
        2)
          REVERSE_PROXY_MODE="npm"
          REVERSE_PROXY_LABEL="Nginx Proxy Manager"
          break
          ;;
        3)
          REVERSE_PROXY_MODE="custom"
          REVERSE_PROXY_LABEL="Other reverse proxy"
          break
          ;;
        b|B|back|Back|BACK)
          return "${BACK_STATUS}"
          ;;
        *)
          log "Choose 1, 2, 3, or b."
          ;;
      esac
    done

    if select_proxy_target_host; then
      :
    else
      status=$?
      if [[ "${status}" -eq "${BACK_STATUS}" ]]; then
        continue
      fi
      return "${status}"
    fi
    set_env_value "BREEZE_PROXY_TARGET_HOST" "${PROXY_TARGET_HOST}"

    section "Breeze Listener"
    subsection "Docker Host Bind"
    log "These settings control where Breeze publishes the API/Web ports for ${REVERSE_PROXY_LABEL}."
    if [[ "${PROXY_TARGET_HOST}" == "127.0.0.1" || "${PROXY_TARGET_HOST}" == "localhost" ]]; then
      log "Use 127.0.0.1 only when ${REVERSE_PROXY_LABEL} runs on this same machine, or 0.0.0.0 for all interfaces."
    else
      log "Use ${PROXY_TARGET_HOST} for LAN access from your proxy host, or 0.0.0.0 for all interfaces."
    fi
    bind_default="${PROXY_TARGET_HOST}"
    if ! is_bind_host "${bind_default}"; then
      bind_default="0.0.0.0"
    fi
    if PROXY_BIND_HOST="$(prompt_bind_host_or_back "BREEZE_PROXY_BIND_HOST" "Breeze bind IP for API/Web host ports" "${bind_default}" true "reverse proxy choice")"; then
      :
    else
      status=$?
      if [[ "${status}" -eq "${BACK_STATUS}" ]]; then
        continue
      fi
      return "${status}"
    fi
    if API_HOST_PORT="$(prompt_port_or_back "BREEZE_API_HOST_PORT" "Breeze API host port" "${API_HOST_PORT}" true "reverse proxy choice")"; then
      :
    else
      status=$?
      if [[ "${status}" -eq "${BACK_STATUS}" ]]; then
        continue
      fi
      return "${status}"
    fi
    if WEB_HOST_PORT="$(prompt_port_or_back "BREEZE_WEB_HOST_PORT" "Breeze Web dashboard host port" "${WEB_HOST_PORT}" true "reverse proxy choice")"; then
      :
    else
      status=$?
      if [[ "${status}" -eq "${BACK_STATUS}" ]]; then
        continue
      fi
      return "${status}"
    fi
    subsection "Proxy Upstreams"
    log "Proxy upstreams:"
    log "  API: http://${PROXY_TARGET_HOST}:${API_HOST_PORT}"
    log "  Web: http://${PROXY_TARGET_HOST}:${WEB_HOST_PORT}"

    section "Trusted Proxy Source"
    subsection "Real Client IP Trust"
    log "This controls which proxy can send real client IP headers to Breeze."
    log "Use the exact proxy host IP/CIDR: /32 for private IPv4, /128 for private IPv6."
    if [[ "${PROXY_TARGET_HOST}" != "127."* && "${PROXY_TARGET_HOST}" != "localhost" ]]; then
      log "For another NPM host, use the NPM machine's IP, not the Breeze IP or LAN subnet."
    fi
    if select_proxy_cidr_default_or_back; then
      :
    else
      status=$?
      if [[ "${status}" -eq "${BACK_STATUS}" ]]; then
        continue
      fi
      return "${status}"
    fi
    if REVERSE_PROXY_EXTERNAL_CIDRS="$(prompt_proxy_cidrs_or_back "${PROXY_CIDR_DEFAULT}")"; then
      :
    else
      status=$?
      if [[ "${status}" -eq "${BACK_STATUS}" ]]; then
        continue
      fi
      return "${status}"
    fi

    return
  done
}

# Whether this script has written local storage into docker-compose.yml.
uses_local_storage() {
  grep -qs 'Generated by scripts/guided-setup.sh for local storage mode' "${COMPOSE_FILE}"
}

select_storage_mode() {
  local choice normalized

  case "${STORAGE_MODE}" in
    docker|volume|volumes|named|named-volumes)
      STORAGE_MODE="docker"
      ;;
    local|bind|bind-mounts|binds)
      STORAGE_MODE="local"
      ;;
    "")
      ;;
    *)
      fail "BREEZE_SETUP_STORAGE_MODE must be docker or local."
      ;;
  esac

  section "Storage"

  if [[ "${YES_MODE}" == "true" && -z "${STORAGE_MODE}" ]]; then
    STORAGE_MODE="${INSTALLED_STORAGE_MODE}"
  fi

  if [[ -z "${STORAGE_MODE}" ]]; then
    subsection "Persistent Data"
    log "Choose where Breeze should store persistent container data:"
    log "  1) Docker named volumes (recommended, Docker manages the data path)"
    log "  2) Local ./data subdirectories beside docker-compose.yml"
    log "  b) Back to reverse proxy choice"

    while true; do
      if ! read_prompt choice "Storage option [1]: "; then
        fail "No input received for storage selection."
      fi
      choice="${choice:-1}"
      normalized="$(printf '%s' "${choice}" | tr '[:upper:]' '[:lower:]')"
      case "${normalized}" in
        1|docker|volume|volumes|named|named-volumes)
          STORAGE_MODE="docker"
          break
          ;;
        2|local|bind|bind-mounts|binds)
          STORAGE_MODE="local"
          break
          ;;
        b|back|prev|previous)
          return "${BACK_STATUS}"
          ;;
        *)
          log "Choose 1 for Docker named volumes, 2 for local ./data subdirectories, or b to go back."
          ;;
      esac
    done
  fi

  if [[ "${STORAGE_MODE}" == "local" ]]; then
    STORAGE_MODE_LABEL="${WORK_DIR}/data subdirectories"
    log "Selected local ./data directory storage."
    return
  fi

  STORAGE_MODE_LABEL="Docker named volumes"
  if uses_local_storage; then
    fail "${COMPOSE_FILE} is already configured for local ./data bind mounts. Restore a fresh Compose file with --download before switching back to Docker named volumes."
  fi
  log "Selected Docker named volume storage."
}

reset_secret_mode_for_back() {
  if [[ -z "${BREEZE_SETUP_SECRET_MODE:-}" && "${YES_MODE}" != "true" ]]; then
    SECRET_MODE=""
  fi
}

reset_storage_mode_for_back() {
  if [[ -z "${BREEZE_SETUP_STORAGE_MODE:-}" && "${YES_MODE}" != "true" ]]; then
    STORAGE_MODE=""
    STORAGE_MODE_LABEL="Docker named volumes"
  fi
}

configure_setup_choices() {
  local step="secret"
  local status

  while true; do
    case "${step}" in
      secret)
        select_secret_mode
        step="proxy"
        ;;
      proxy)
        if select_reverse_proxy; then
          step="storage"
        else
          status=$?
          if [[ "${status}" -eq "${BACK_STATUS}" ]]; then
            reset_secret_mode_for_back
            step="secret"
          else
            return "${status}"
          fi
        fi
        ;;
      storage)
        if select_storage_mode; then
          return
        else
          status=$?
          if [[ "${status}" -eq "${BACK_STATUS}" ]]; then
            reset_storage_mode_for_back
            step="proxy"
          else
            return "${status}"
          fi
        fi
        ;;
      *)
        fail "Unknown setup selection step: ${step}"
        ;;
    esac
  done
}

apply_proxy_compose_file() {
  if [[ "${REVERSE_PROXY_MODE}" != "caddy" ]] && lists_multi_api_override; then
    fail "Several API containers (${MULTI_API_OVERRIDE}) need the packaged Caddy: it balances requests over them. Select packaged Caddy, or go back to one API container first."
  fi

  remove_generated_proxy_override_if_present

  if [[ "${REVERSE_PROXY_MODE}" == "caddy" ]]; then
    if ! grep -q '^  caddy:' "${COMPOSE_FILE}"; then
      fail "${COMPOSE_FILE} is configured for an external reverse proxy and no longer contains packaged Caddy. Restore a fresh Compose file with --download before selecting packaged Caddy."
    fi
    return
  fi

  write_external_proxy_compose_file
  log "Generated ${COMPOSE_FILE} for external reverse proxy mode."
}

# The installer's WORK_DIR only ever gets docker-compose.yml + .env.example
# (plus docker/Caddyfile.prod in packaged-Caddy mode) — it is never a full
# repo checkout. docker-compose.yml's M365 executor signing-key secrets
# default their `file:` source to ./docker/secrets/.empty-jwk when unset (the
# common case; see #2991), so that path must exist here too, or `docker
# compose up` fails with "bind source path does not exist" — a harder,
# guaranteed failure than the /dev/null bug this placeholder was created to
# fix in the first place. Create it locally rather than downloading it as a
# template: an older selected release's docker-compose.yml still defaults to
# /dev/null and never reads this path, so unconditionally creating an unused
# empty file is a harmless no-op for it, whereas downloading a
# release-pinned template that doesn't exist yet in that release would hard
# fail the installer for every release before this fix ships.
ensure_m365_jwk_secret_placeholder() {
  if [[ -e "${M365_JWK_PLACEHOLDER_FILE}" && ! -f "${M365_JWK_PLACEHOLDER_FILE}" ]]; then
    fail "${M365_JWK_PLACEHOLDER_FILE} exists but is not a regular file. Remove it — it must be an empty, ordinary file."
  fi

  mkdir -p "$(dirname "${M365_JWK_PLACEHOLDER_FILE}")"
  : > "${M365_JWK_PLACEHOLDER_FILE}"
}

ensure_packaged_caddy_assets() {
  if [[ "${REVERSE_PROXY_MODE}" != "caddy" ]]; then
    return
  fi

  if [[ -f "${CADDYFILE_FILE}" ]]; then
    log "Using packaged Caddyfile: ${CADDYFILE_FILE}"
    return
  fi

  if [[ -e "${CADDYFILE_FILE}" ]]; then
    fail "${CADDYFILE_FILE} exists but is not a regular file. Remove it before using packaged Caddy."
  fi

  if [[ "${DOWNLOAD_MODE}" == "never" ]]; then
    fail "Missing ${CADDYFILE_FILE}. Packaged Caddy mode requires docker/Caddyfile.prod; rerun without --no-download or provide the file."
  fi

  download_template "docker/Caddyfile.prod"
}

apply_storage_compose_file() {
  if [[ "${STORAGE_MODE}" == "local" ]]; then
    write_local_storage_compose_file
    return
  fi

  if uses_local_storage; then
    fail "${COMPOSE_FILE} is already configured for local ./data bind mounts. Restore a fresh Compose file with --download before switching back to Docker named volumes."
  fi
}

list_existing_breeze_containers() {
  docker ps -a --format '{{.Names}}' \
    | awk '/^breeze-(api|web|postgres|redis|caddy|coturn|binaries-init)$/ { print }'
}

space_join_lines() {
  tr '\n' ' ' | sed 's/[[:space:]]*$//'
}

compose_project_name() {
  local configured name

  configured="$(install_setting "COMPOSE_PROJECT_NAME")" || return 1
  name="${configured:-$(basename "${WORK_DIR}")}"
  name="$(sanitize_compose_project_name "${name}")"
  if [[ -z "${name}" ]]; then
    name="breeze"
  fi
  printf '%s' "${name}"
}

# Every existing Postgres slot volume for this project, space-separated.
postgres_named_volumes() {
  local project key volume_name found=()

  project="$(compose_project_name)"
  for key in "${POSTGRES_DATA_VOLUME_KEYS[@]}"; do
    volume_name="${project}_${key}"
    if docker volume inspect "${volume_name}" >/dev/null 2>&1; then
      found+=("${volume_name}")
    fi
  done
  [[ "${#found[@]}" -gt 0 ]] || return 1
  printf '%s' "${found[*]}"
}

local_postgres_data_has_files() {
  local dir="${WORK_DIR}/data/postgres"
  [[ -d "${dir}" ]] || return 1
  find "${dir}" -mindepth 1 -maxdepth 1 -print -quit | grep -q .
}

detect_existing_postgres_storage() {
  local volume_name

  if [[ "${STORAGE_MODE}" == "local" ]]; then
    if local_postgres_data_has_files; then
      printf '%s' "${WORK_DIR}/data/postgres"
      return 0
    fi
    return 1
  fi

  postgres_named_volumes
}

reset_existing_postgres_storage() {
  local storage="$1"
  if dry_run_enabled; then
    dry_run_log "Would delete existing Postgres storage: ${storage}"
    return
  fi

  if docker container inspect breeze-postgres >/dev/null 2>&1; then
    fail "breeze-postgres already exists. Stop and remove the old Breeze containers before deleting Postgres storage."
  fi

  if [[ "${STORAGE_MODE}" == "local" ]]; then
    rm -rf "${storage}"
    mkdir -p "${storage}"
    log "Deleted and recreated local Postgres data directory: ${storage}"
    return
  fi

  local volumes=() volume_name
  read -r -a volumes <<< "${storage}"
  for volume_name in "${volumes[@]}"; do
    docker volume rm "${volume_name}" >/dev/null
    log "Deleted Docker Postgres volume: ${volume_name}"
  done
}

check_existing_installation_conflicts() {
  local containers storage action

  if dry_run_enabled; then
    section "Existing Installation"
    dry_run_log "Skipping existing container and Postgres storage checks."
    return
  fi

  containers="$(list_existing_breeze_containers | space_join_lines)"
  if [[ -n "${containers}" ]]; then
    section "Existing Breeze Containers"
    warn "Found existing Breeze containers: ${containers}"
    log "The bundled Compose file uses fixed container names, so it cannot run side-by-side with another Breeze stack on this host."
    if [[ "${ENV_FILE_CREATED}" == "true" ]]; then
      fail "This run created a fresh .env while existing Breeze containers are present. Reuse the original .env/passwords, or stop and remove the old test stack before continuing."
    fi
    log "Using an existing .env; setup will preserve existing secrets unless you change them."
  fi

  if ! storage="$(detect_existing_postgres_storage)"; then
    return
  fi

  section "Existing Postgres Data"
  warn "Found existing Postgres storage: ${storage}"
  log "Postgres only uses POSTGRES_PASSWORD when the database is first initialized."
  log "If setup creates a new .env with a new POSTGRES_PASSWORD, the API will fail to log into this existing database."

  if [[ "${ENV_FILE_CREATED}" != "true" ]]; then
    log "Using an existing .env; keep the existing Postgres password unless you intentionally reset the database."
    return
  fi

  if [[ "${YES_MODE}" == "true" ]]; then
    fail "Existing Postgres storage cannot be reused with a freshly generated .env in --yes mode."
  fi

  log ""
  log "Choose what to do:"
  log "  1) Stop setup so you can recover/reuse the old .env or password"
  log "  2) Delete existing Postgres storage and continue with a fresh empty database"

  while true; do
    if ! read_prompt action "Existing Postgres data action [1]: "; then
      fail "No input received for existing Postgres data action."
    fi
    action="${action:-1}"
    case "${action}" in
      1|stop|quit|q)
        fail "Stopped before generating a new database password for existing Postgres storage."
        ;;
      2|delete|reset|fresh)
        warn "This deletes the existing Breeze Postgres database for this Compose project."
        if ask_yes_no "Delete existing Postgres storage now?" "no"; then
          reset_existing_postgres_storage "${storage}"
          return
        fi
        ;;
      *)
        log "Choose 1 to stop or 2 to delete existing Postgres storage."
        ;;
    esac
  done
}

materialize_env_from_example() {
  local tmp
  tmp="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"

  if ! awk '
    function parse_active_key(line, normalized, parts) {
      normalized = line
      sub(/^[[:space:]]+/, "", normalized)
      if (normalized !~ /^[A-Za-z_][A-Za-z0-9_]*=/) return ""
      split(normalized, parts, "=")
      return parts[1]
    }

    function parse_commented_key(line, normalized, parts) {
      normalized = line
      sub(/^[[:space:]]*#/, "", normalized)
      if (normalized ~ /^ /) {
        sub(/^ /, "", normalized)
        if (normalized ~ /^ /) return ""
      }
      if (normalized !~ /^[A-Za-z_][A-Za-z0-9_]*=/) return ""
      split(normalized, parts, "=")
      return parts[1]
    }

    FNR == 1 {
      pass += 1
    }

    pass == 1 {
      key = parse_active_key($0)
      if (key != "") {
        normalized = $0
        sub(/^[[:space:]]+/, "", normalized)
        values[key] = substr(normalized, length(key) + 2)
        if (!(key in ordered)) {
          ordered[key] = 1
          order[++order_count] = key
        }
      }
      next
    }

    pass == 2 {
      key = parse_active_key($0)
      if (key != "") {
        last_active_line[key] = FNR
      }
      next
    }

    pass == 3 {
      key = parse_active_key($0)
      if (key != "") {
        if (last_active_line[key] != FNR) {
          next
        }
        if (key in values) {
          print key "=" values[key]
          consumed[key] = 1
        } else {
          print
        }
        next
      }

      key = parse_commented_key($0)
      if (key != "" && key in values) {
        print
        if (!(key in last_active_line) && !(key in consumed)) {
          print key "=" values[key]
          consumed[key] = 1
        }
        next
      }

      print
    }

    END {
      extra_count = 0
      for (i = 1; i <= order_count; i += 1) {
        key = order[i]
        if (!(key in consumed)) {
          extra[++extra_count] = key
        }
      }

      if (extra_count > 0) {
        print ""
        print "# --------------------------------------------"
        print "# Additional generated settings"
        print "# --------------------------------------------"
        print "# These keys were not present as active or commented entries in .env.example."
        for (i = 1; i <= extra_count; i += 1) {
          key = extra[i]
          print key "=" values[key]
        }
      }
    }
  ' "${ENV_FILE}" "${ENV_EXAMPLE_FILE}" "${ENV_EXAMPLE_FILE}" > "${tmp}"; then
    rm -f "${tmp}"
    fail "Failed to generate updated ${ENV_FILE} from ${ENV_EXAMPLE_FILE}."
  fi

  if ! validate_env_rewrite_candidate "${tmp}" "${ENV_FILE}" "preserve"; then
    rm -f "${tmp}"
    fail "Generated .env candidate failed integrity checks; existing ${ENV_FILE} was left unchanged."
  fi

  if ! mv "${tmp}" "${ENV_FILE}"; then
    rm -f "${tmp}"
    fail "Failed to replace ${ENV_FILE} with verified .env candidate."
  fi
  if ! chmod 600 "${ENV_FILE}"; then
    fail "Failed to set secure permissions on ${ENV_FILE}."
  fi
}

strip_wrapping_quotes() {
  local value="$1" escaped_backslash
  if [[ "${value}" == \"*\" && "${value}" == *\" ]]; then
    value="${value#\"}"
    value="${value%\"}"
    # Reverse format_env_value's double-quote escaping of \ " $ `. Protect an
    # escaped backslash (\\) with a sentinel first so the single-char unescapes
    # below don't consume a backslash that was itself escaped. printf, not
    # $'\x01': `declare -f` writes that as the raw byte into the boot helper.
    escaped_backslash="$(printf '\001')"
    value="${value//\\\\/${escaped_backslash}}"
    value="${value//\\\"/\"}"
    value="${value//\\\$/\$}"
    value="${value//\\\`/\`}"
    value="${value//${escaped_backslash}/\\}"
  elif [[ "${value}" == \'*\' && "${value}" == *\' ]]; then
    value="${value#\'}"
    value="${value%\'}"
  fi
  printf '%s' "${value}"
}

get_env_value() {
  local key="$1"
  local value

  if [[ -e "${ENV_FILE}" && ! -f "${ENV_FILE}" ]]; then
    fail "${ENV_FILE} exists but is not a regular file; cannot read ${key}."
  fi
  [[ -f "${ENV_FILE}" ]] || fail "Missing ${ENV_FILE}; cannot read ${key}."
  [[ -r "${ENV_FILE}" ]] || fail "${ENV_FILE} is not readable; fix permissions before continuing."

  value="$(env_file_value "${ENV_FILE}" "${key}")" || fail "Failed to read ${key} from ${ENV_FILE}."
  printf '%s' "${value}"
}

format_env_value() {
  local value="$1"
  if [[ -z "${value}" ]]; then
    printf ''
    return
  fi

  if [[ "${value}" =~ ^[A-Za-z0-9_@%+=:,./{}-]+$ ]]; then
    printf '%s' "${value}"
    return
  fi

  # Values with special characters must be quoted so docker compose's dotenv
  # parser (and this installer's own read-back) treat them literally.
  #  - No single quote  -> single-quote it: fully literal in godotenv, no
  #    interpolation, nothing to escape (covers spaces, #, $, \, ", tabs).
  #  - Contains a single quote -> godotenv cannot embed one inside a
  #    single-quoted string, so double-quote and escape the chars it treats
  #    specially inside double quotes (\ " $ `); the \$ escape also blocks
  #    $-interpolation. strip_wrapping_quotes is the exact inverse.
  if [[ "${value}" != *"'"* ]]; then
    printf "'%s'" "${value}"
    return
  fi

  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//\$/\\\$}"
  value="${value//\`/\\\`}"
  printf '"%s"' "${value}"
}

set_env_value() {
  local key="$1"
  local value="$2"
  local formatted tmp
  formatted="$(format_env_value "${value}")"
  tmp="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"

  # Pass the formatted value via the environment, not `-v value=`: awk's -v
  # assignment processes backslash escapes, which would corrupt any value
  # containing a backslash (e.g. the \" / \$ escapes above, or a literal '\').
  if ! BREEZE_SET_ENV_VALUE="${formatted}" awk -v key="${key}" '
    BEGIN { seen = 0; value = ENVIRON["BREEZE_SET_ENV_VALUE"] }
    $0 ~ "^[[:space:]]*" key "=" {
      if (seen == 0) {
        print key "=" value
      }
      seen = 1
      next
    }
    { print }
    END {
      if (seen == 0) {
        print ""
        print key "=" value
      }
    }
  ' "${ENV_FILE}" > "${tmp}"; then
    rm -f "${tmp}"
    fail "Failed to update ${key} in ${ENV_FILE}."
  fi

  if ! validate_set_env_candidate "${tmp}" "${ENV_FILE}" "${key}" "${value}"; then
    rm -f "${tmp}"
    fail "Generated .env candidate failed integrity checks while updating ${key}; existing ${ENV_FILE} was left unchanged."
  fi

  if ! mv "${tmp}" "${ENV_FILE}"; then
    rm -f "${tmp}"
    fail "Failed to replace ${ENV_FILE} after updating ${key}."
  fi
  if ! chmod 600 "${ENV_FILE}"; then
    fail "Failed to set secure permissions on ${ENV_FILE}."
  fi
}

# Recognises the placeholder values shipped in .env.example so prompt_secret()
# treats them as "unset" and generates a real secret instead of keeping them.
#
# This is a substring allowlist of the exact wordings used in .env.example, which
# makes it silently brittle: a secret added there with a NEW wording is not
# matched, so `--yes` / auto mode copies the placeholder straight through and the
# API refuses to boot. That is exactly how PARTNER_API_CURSOR_SIGNING_KEY shipped
# broken — it was the only value in the file using `replace-with-...` while every
# other secret used `generate-a-random-...` or `...-change-in-production`.
#
# envExamplePlaceholders.test.ts (required test-api job) asserts every secret
# placeholder in .env.example is matched here, so the next new wording fails CI
# instead of a self-hoster's install.
looks_like_placeholder() {
  local value
  value="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  [[ -z "${value}" ]] && return 0
  [[ "${value}" == *changeme* ]] && return 0
  [[ "${value}" == *change-me* ]] && return 0
  [[ "${value}" == *change_me* ]] && return 0
  [[ "${value}" == *change-in-production* ]] && return 0
  [[ "${value}" == *generate-a-random* ]] && return 0
  [[ "${value}" == *replace-with* ]] && return 0
  [[ "${value}" == *your-super-secret* ]] && return 0
  [[ "${value}" == *your-enrollment-secret* ]] && return 0
  [[ "${value}" == *yourdomain.com* ]] && return 0
  [[ "${value}" == *app.yourdomain.com* ]] && return 0
  [[ "${value}" == *breeze.yourdomain.com* ]] && return 0
  [[ "${value}" == *secure_password_change_me* ]] && return 0
  [[ "${value}" == "__generate_me__" ]] && return 0
  return 1
}

is_bootstrap_env_key() {
  local key="$1"
  local bootstrap_key
  for bootstrap_key in "${BOOTSTRAP_ENV_KEYS[@]}"; do
    [[ "${key}" == "${bootstrap_key}" ]] && return 0
  done
  return 1
}

# Prints the keys set in SOURCE whose lines differ in CANDIDATE. A key with the same
# lines in both has the same value, so only these need reading back one by one.
env_changed_keys() {
  local source="$1" candidate="$2"
  awk '
    /^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=/ {
      key = $0
      sub(/^[[:space:]]+/, "", key)
      split(key, parts, "=")
      key = parts[1]
      if (FILENAME == ARGV[1]) {
        if (!(key in old)) order[++n] = key
        old[key] = old[key] $0 "\n"
      } else {
        new[key] = new[key] $0 "\n"
      }
    }
    END { for (i = 1; i <= n; i++) if (old[order[i]] != new[order[i]]) print order[i] }
  ' "${source}" "${candidate}"
}

env_file_value() {
  local file="$1"
  local key="$2"
  local value

  if ! value="$(
    awk -v key="${key}" '
      $0 ~ "^[[:space:]]*" key "=" {
        raw = substr($0, index($0, "=") + 1)
        sub(/^[[:space:]]+/, "", raw)
        # An inline "# comment" ends an unquoted value; a quoted one may contain
        # " #" and ends at its closing quote (\047 is a single quote). Trailing
        # whitespace is trimmed either way; strip_wrapping_quotes then removes
        # the quotes and reverses any escaping.
        first = substr(raw, 1, 1)
        if (first != "\"" && first != "\047") {
          sub(/[[:space:]]+#.*$/, "", raw)
        } else if (match(raw, "^" first "([^" first "\\\\]|\\\\.)*" first "[[:space:]]+#")) {
          raw = substr(raw, 1, RLENGTH - 1)
        }
        sub(/[[:space:]]+$/, "", raw)
        found = raw
      }
      END {
        if (found != "") print found
      }
    ' "${file}"
  )"; then
    return 1
  fi

  strip_wrapping_quotes "${value}"
}

validate_env_rewrite_candidate() {
  local candidate="$1"
  local source="$2"
  local mode="${3:-preserve}"
  local keys key old_value new_value

  if [[ ! -s "${candidate}" ]]; then
    warn "Generated .env candidate is empty."
    return 1
  fi

  if ! keys="$(env_changed_keys "${source}" "${candidate}")"; then
    warn "Could not compare the keys of ${source}."
    return 1
  fi

  while IFS= read -r key; do
    [[ -n "${key}" ]] || continue

    if [[ "${mode}" == "bootstrap-scrub" ]] && is_bootstrap_env_key "${key}"; then
      if ! new_value="$(env_file_value "${candidate}" "${key}")"; then
        warn "Could not verify ${key} in generated .env candidate."
        return 1
      fi
      if [[ -n "${new_value}" ]]; then
        warn "Bootstrap cleanup candidate still contains ${key}."
        return 1
      fi
      continue
    fi

    if ! old_value="$(env_file_value "${source}" "${key}")"; then
      warn "Could not read existing value for ${key} from ${source}."
      return 1
    fi
    if looks_like_placeholder "${old_value}"; then
      continue
    fi

    if ! new_value="$(env_file_value "${candidate}" "${key}")"; then
      warn "Could not verify ${key} in generated .env candidate."
      return 1
    fi
    if [[ "${new_value}" != "${old_value}" ]]; then
      warn "Generated .env candidate did not preserve existing value for ${key}."
      return 1
    fi
  done <<< "${keys}"

  if [[ "${mode}" == "bootstrap-scrub" ]]; then
    for key in "${BOOTSTRAP_ENV_KEYS[@]}"; do
      if ! new_value="$(env_file_value "${candidate}" "${key}")"; then
        warn "Could not verify ${key} in generated .env candidate."
        return 1
      fi
      if [[ -n "${new_value}" ]]; then
        warn "Bootstrap cleanup candidate still contains ${key}."
        return 1
      fi
    done
  fi

  return 0
}

validate_set_env_candidate() {
  local candidate="$1"
  local source="$2"
  local updated_key="$3"
  local expected_value="$4"
  local keys key old_value new_value

  if [[ ! -s "${candidate}" ]]; then
    warn "Generated .env candidate is empty."
    return 1
  fi

  if ! new_value="$(env_file_value "${candidate}" "${updated_key}")"; then
    warn "Could not verify ${updated_key} in generated .env candidate."
    return 1
  fi
  if [[ "${new_value}" != "${expected_value}" ]]; then
    warn "Generated .env candidate did not set ${updated_key} correctly."
    return 1
  fi

  if ! keys="$(env_changed_keys "${source}" "${candidate}")"; then
    warn "Could not compare the keys of ${source}."
    return 1
  fi

  while IFS= read -r key; do
    [[ -n "${key}" ]] || continue
    [[ "${key}" == "${updated_key}" ]] && continue

    if ! old_value="$(env_file_value "${source}" "${key}")"; then
      warn "Could not read existing value for ${key} from ${source}."
      return 1
    fi
    if looks_like_placeholder "${old_value}"; then
      continue
    fi

    if ! new_value="$(env_file_value "${candidate}" "${key}")"; then
      warn "Could not verify ${key} in generated .env candidate."
      return 1
    fi
    if [[ "${new_value}" != "${old_value}" ]]; then
      warn "Generated .env candidate did not preserve existing value for ${key}."
      return 1
    fi
  done <<< "${keys}"

  return 0
}

write_bootstrap_scrubbed_env_file() {
  local source="$1"
  local target="$2"
  local keys_csv

  keys_csv="$(IFS=,; printf '%s' "${BOOTSTRAP_ENV_KEYS[*]}")"
  awk -v keys="${keys_csv}" '
    BEGIN {
      split(keys, parts, ",")
      for (i in parts) redact[parts[i]] = 1
    }
    function parse_active_key(line, normalized, parts) {
      normalized = line
      sub(/^[[:space:]]+/, "", normalized)
      if (normalized !~ /^[A-Za-z_][A-Za-z0-9_]*=/) return ""
      split(normalized, parts, "=")
      return parts[1]
    }
    {
      key = parse_active_key($0)
      if (key in redact) {
        print key "="
        next
      }
      print
    }
  ' "${source}" > "${target}"
}

prompt_value() {
  local key="$1"
  local label="$2"
  local default_value="$3"
  local required="${4:-true}"
  local current answer

  current="$(get_env_value "${key}")"
  if looks_like_placeholder "${current}"; then
    current=""
  fi
  default_value="${current:-${default_value}}"

  if [[ "${YES_MODE}" == "true" ]]; then
    if [[ -n "${default_value}" || "${required}" == "false" ]]; then
      set_env_value "${key}" "${default_value}"
      printf '%s' "${default_value}"
      return
    fi
    fail "${key} requires a value; rerun without --yes or prefill it in ${ENV_FILE}."
  fi

  while true; do
    if [[ -n "${default_value}" ]]; then
      if ! read_prompt answer "${label} (${key}) [${default_value}]: "; then
        fail "No input received for ${key}."
      fi
      answer="${answer:-${default_value}}"
    else
      if ! read_prompt answer "${label} (${key}): "; then
        fail "No input received for ${key}."
      fi
    fi

    if [[ -n "${answer}" || "${required}" == "false" ]]; then
      set_env_value "${key}" "${answer}"
      printf '%s' "${answer}"
      return
    fi
    warn "${key} is required."
  done
}

prompt_value_or_back() {
  local key="$1"
  local label="$2"
  local default_value="$3"
  local required="${4:-true}"
  local back_label="${5:-previous step}"
  local current answer

  current="$(get_env_value "${key}")"
  if looks_like_placeholder "${current}"; then
    current=""
  fi
  default_value="${current:-${default_value}}"

  if [[ "${YES_MODE}" == "true" ]]; then
    if [[ -n "${default_value}" || "${required}" == "false" ]]; then
      set_env_value "${key}" "${default_value}"
      printf '%s' "${default_value}"
      return
    fi
    fail "${key} requires a value; rerun without --yes or prefill it in ${ENV_FILE}."
  fi

  while true; do
    if [[ -n "${default_value}" ]]; then
      if ! read_prompt answer "${label} (${key}) [${default_value}] or b to go back to ${back_label}: "; then
        fail "No input received for ${key}."
      fi
      if is_back_answer "${answer}"; then
        return "${BACK_STATUS}"
      fi
      answer="${answer:-${default_value}}"
    else
      if ! read_prompt answer "${label} (${key}) or b to go back to ${back_label}: "; then
        fail "No input received for ${key}."
      fi
      if is_back_answer "${answer}"; then
        return "${BACK_STATUS}"
      fi
    fi

    if [[ -n "${answer}" || "${required}" == "false" ]]; then
      set_env_value "${key}" "${answer}"
      printf '%s' "${answer}"
      return
    fi
    warn "${key} is required."
  done
}

prompt_validated_value() {
  local key="$1"
  local label="$2"
  local default_value="$3"
  local required="${4:-true}"
  local validator="$5"
  local expectation="$6"
  local normalizer="${7:-}"
  local current answer

  current="$(get_env_value "${key}")"
  if looks_like_placeholder "${current}"; then
    current=""
  fi
  default_value="${current:-${default_value}}"

  if [[ "${YES_MODE}" == "true" ]]; then
    if [[ -z "${default_value}" && "${required}" == "false" ]]; then
      set_env_value "${key}" ""
      printf '%s' ""
      return
    fi
    [[ -n "${default_value}" ]] || fail "${key} requires a value; rerun without --yes or prefill it in ${ENV_FILE}."
    if ! "${validator}" "${default_value}"; then
      fail "${key} has invalid value '${default_value}'. Expected ${expectation}."
    fi
    if [[ -n "${normalizer}" ]]; then
      default_value="$("${normalizer}" "${default_value}")"
    fi
    set_env_value "${key}" "${default_value}"
    printf '%s' "${default_value}"
    return
  fi

  while true; do
    if [[ -n "${default_value}" ]]; then
      if ! read_prompt answer "${label} (${key}) [${default_value}]: "; then
        fail "No input received for ${key}."
      fi
      answer="${answer:-${default_value}}"
    else
      if ! read_prompt answer "${label} (${key}): "; then
        fail "No input received for ${key}."
      fi
    fi

    answer="$(trim_spaces "${answer}")"
    if [[ -z "${answer}" && "${required}" == "false" ]]; then
      set_env_value "${key}" ""
      printf '%s' ""
      return
    fi
    if [[ -z "${answer}" ]]; then
      warn "${key} is required."
      continue
    fi
    if ! "${validator}" "${answer}"; then
      warn "${key} must be ${expectation}."
      continue
    fi
    if [[ -n "${normalizer}" ]]; then
      answer="$("${normalizer}" "${answer}")"
    fi
    set_env_value "${key}" "${answer}"
    printf '%s' "${answer}"
    return
  done
}

prompt_validated_value_or_back() {
  local key="$1"
  local label="$2"
  local default_value="$3"
  local required="${4:-true}"
  local back_label="${5:-previous step}"
  local validator="$6"
  local expectation="$7"
  local normalizer="${8:-}"
  local current answer

  current="$(get_env_value "${key}")"
  if looks_like_placeholder "${current}"; then
    current=""
  fi
  default_value="${current:-${default_value}}"

  if [[ "${YES_MODE}" == "true" ]]; then
    if [[ -z "${default_value}" && "${required}" == "false" ]]; then
      set_env_value "${key}" ""
      printf '%s' ""
      return
    fi
    [[ -n "${default_value}" ]] || fail "${key} requires a value; rerun without --yes or prefill it in ${ENV_FILE}."
    if ! "${validator}" "${default_value}"; then
      fail "${key} has invalid value '${default_value}'. Expected ${expectation}."
    fi
    if [[ -n "${normalizer}" ]]; then
      default_value="$("${normalizer}" "${default_value}")"
    fi
    set_env_value "${key}" "${default_value}"
    printf '%s' "${default_value}"
    return
  fi

  while true; do
    if [[ -n "${default_value}" ]]; then
      if ! read_prompt answer "${label} (${key}) [${default_value}] or b to go back to ${back_label}: "; then
        fail "No input received for ${key}."
      fi
      if is_back_answer "${answer}"; then
        return "${BACK_STATUS}"
      fi
      answer="${answer:-${default_value}}"
    else
      if ! read_prompt answer "${label} (${key}) or b to go back to ${back_label}: "; then
        fail "No input received for ${key}."
      fi
      if is_back_answer "${answer}"; then
        return "${BACK_STATUS}"
      fi
    fi

    answer="$(trim_spaces "${answer}")"
    if [[ -z "${answer}" && "${required}" == "false" ]]; then
      set_env_value "${key}" ""
      printf '%s' ""
      return
    fi
    if [[ -z "${answer}" ]]; then
      warn "${key} is required."
      continue
    fi
    if ! "${validator}" "${answer}"; then
      warn "${key} must be ${expectation}."
      continue
    fi
    if [[ -n "${normalizer}" ]]; then
      answer="$("${normalizer}" "${answer}")"
    fi
    set_env_value "${key}" "${answer}"
    printf '%s' "${answer}"
    return
  done
}

prompt_port() {
  prompt_validated_value "$1" "$2" "$3" "${4:-true}" is_port_number "a port number from 1 to 65535"
}

prompt_port_or_back() {
  prompt_validated_value_or_back "$1" "$2" "$3" "${4:-true}" "${5:-previous step}" is_port_number "a port number from 1 to 65535"
}

prompt_host() {
  prompt_validated_value "$1" "$2" "$3" "${4:-true}" is_host_name_or_ipv4 "a hostname, domain, localhost, or IPv4 address without a scheme, path, or port"
}

prompt_host_or_back() {
  prompt_validated_value_or_back "$1" "$2" "$3" "${4:-true}" "${5:-previous step}" is_host_name_or_ipv4 "a hostname, domain, localhost, or IPv4 address without a scheme, path, or port"
}

prompt_bind_host_or_back() {
  prompt_validated_value_or_back "$1" "$2" "$3" "${4:-true}" "${5:-previous step}" is_bind_host "an IPv4 bind address such as 127.0.0.1, 0.0.0.0, or the Breeze host IP"
}

prompt_origin() {
  prompt_validated_value "$1" "$2" "$3" "${4:-true}" is_http_origin "an http:// or https:// origin without a path, query string, or fragment"
}

prompt_origin_list() {
  prompt_validated_value "$1" "$2" "$3" "${4:-true}" validate_origin_list "comma-separated http:// or https:// origins without paths"
}

prompt_bool() {
  prompt_validated_value "$1" "$2" "$3" "${4:-true}" is_bool_value "true or false" normalize_bool_value
}

generate_secret() {
  case "$1" in
    hex32) openssl rand -hex 32 ;;
    base64_24) openssl rand -base64 24 | tr -d '\n' ;;
    base64_32) openssl rand -base64 32 | tr -d '\n' ;;
    base64_64) openssl rand -base64 64 | tr -d '\n' ;;
    *)
      fail "Unknown secret generator: $1"
      ;;
  esac
}

# APP_ENCRYPTION_KEY_ID makes the API seal secrets as AAD-bound enc:v3
# envelopes; without it they fall back to unbound enc:v1 (#5568). Generate one
# on first run, but NEVER replace an existing id: envelopes are tagged with it,
# so changing it would orphan them. Any [A-Za-z0-9._-]+ value is valid.
ensure_app_encryption_key_id() {
  local current
  current="$(get_env_value "APP_ENCRYPTION_KEY_ID")"
  if ! looks_like_placeholder "${current}"; then
    printf '%s' "${current}"
    return
  fi
  current="key-$(date +%Y%m%d)"
  set_env_value "APP_ENCRYPTION_KEY_ID" "${current}"
  printf '%s' "${current}"
}

# REDIS_METRICS_PASSWORD is the password of the read-only `breeze-metrics`
# Redis user the monitoring overlay's exporter reads metrics with. Compose
# passes it to Redis with an empty default, so an .env without it still starts
# (the user is then not created). Generated on install and filled in by
# --upgrade; a value that is already set is never replaced.
ensure_redis_metrics_password() {
  local current
  current="$(get_env_value "REDIS_METRICS_PASSWORD")"
  if ! looks_like_placeholder "${current}"; then
    return
  fi
  set_env_value "REDIS_METRICS_PASSWORD" "$(generate_secret hex32)"
  log "Generated REDIS_METRICS_PASSWORD (read-only Redis user for metrics)."
}

prompt_secret() {
  local key="$1"
  local label="$2"
  local generator="$3"
  local required="${4:-true}"
  local current default_action action value confirm

  current="$(get_env_value "${key}")"
  if looks_like_placeholder "${current}"; then
    current=""
  fi

  if [[ "${SECRET_MODE}" == "auto" ]]; then
    if [[ -n "${current}" ]]; then
      printf '%s' "${current}"
      return
    fi
    if [[ "${required}" == "false" ]]; then
      set_env_value "${key}" ""
      printf '%s' ""
      return
    fi
    value="$(generate_secret "${generator}")"
    set_env_value "${key}" "${value}"
    printf '%s' "${value}"
    return
  fi

  if [[ -n "${current}" ]]; then
    if ask_yes_no "Keep existing value for ${key}?" "yes"; then
      printf '%s' "${current}"
      return
    fi
  fi

  default_action="g"
  while true; do
    if [[ "${required}" == "false" ]]; then
      if ! read_prompt action "${label} (${key}) action, g=generate/e=enter/blank=empty [g]: "; then
        fail "No input received for ${key}."
      fi
    else
      if ! read_prompt action "${label} (${key}) action, g=generate/e=enter [g]: "; then
        fail "No input received for ${key}."
      fi
    fi
    action="${action:-${default_action}}"

    case "${action}" in
      g|G|generate)
        value="$(generate_secret "${generator}")"
        break
        ;;
      e|E|enter)
        while true; do
          if ! read_secret_prompt value "Enter ${key}: "; then
            fail "No input received for ${key}."
          fi
          printf '\n'
          if [[ -z "${value}" && "${required}" == "false" ]]; then
            break
          fi
          if [[ -z "${value}" ]]; then
            warn "${key} is required."
            continue
          fi
          if ! read_secret_prompt confirm "Confirm ${key}: "; then
            fail "No confirmation received for ${key}."
          fi
          printf '\n'
          if [[ "${value}" == "${confirm}" ]]; then
            break
          fi
          warn "Values did not match. Try again."
        done
        break
        ;;
      blank|b|B|"")
        if [[ "${required}" == "false" ]]; then
          value=""
          break
        fi
        warn "${key} is required."
        ;;
      *)
        warn "Choose g, e, or blank."
        ;;
    esac
  done

  set_env_value "${key}" "${value}"
  printf '%s' "${value}"
}

urlencode() {
  local raw="$1"
  local length="${#raw}"
  local i char encoded=""

  for ((i = 0; i < length; i += 1)); do
    char="${raw:i:1}"
    case "${char}" in
      [a-zA-Z0-9.~_-]) encoded+="${char}" ;;
      *) printf -v encoded '%s%%%02X' "${encoded}" "'${char}" ;;
    esac
  done
  printf '%s' "${encoded}"
}

# The Compose and .env.example templates stay pinned to the selected Breeze
# release tag. This key is the official release-manifest trust anchor, not an
# app-version setting. Release .env.example files through v0.69.0 can leave it
# blank, so setup intentionally reads the current official trust root from main
# instead of failing older installs that still need agent update verification.
release_manifest_key_main_url() {
  local repo
  repo="$(github_repo_for_release_lookup)"
  printf 'https://raw.githubusercontent.com/%s/main/.env.example' "${repo}"
}

read_release_manifest_key_from_main() {
  local body key url

  url="$(release_manifest_key_main_url)"
  if ! body="$(curl -fsSL --connect-timeout 5 --max-time 15 "${url}")"; then
    return 1
  fi

  key="$(
    awk -F= '
      $1 == "RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS" {
        sub(/^[^=]*=/, "")
        sub(/\r$/, "")
        print
        exit
      }
    ' <<< "${body}"
  )"
  key="$(strip_wrapping_quotes "${key}")"
  [[ -n "${key}" ]] || return 1
  [[ ! "${key}" =~ ^(__|example|change-me|changeme) ]] || return 1
  printf '%s' "${key}"
}

discover_release_manifest_key() {
  local key url

  url="$(release_manifest_key_main_url)"
  if key="$(read_release_manifest_key_from_main)"; then
    printf '%s' "${key}"
    return
  fi

  fail "Could not fetch RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS from ${url}; check network access and rerun setup."
}

configure_release_manifest_trust_root() {
  local current key

  current="$(get_env_value "RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS")"
  if looks_like_placeholder "${current}"; then
    current=""
  fi
  if [[ -n "${current}" ]]; then
    log "Using existing release manifest public key trust root."
    return
  fi

  key="$(discover_release_manifest_key)"
  set_env_value "RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS" "${key}"
  log "Using official Breeze release manifest public key trust root."
}

# Numeric compare of two "MAJOR.MINOR.PATCH[-pre][+build]" version strings —
# only the dotted numeric core decides it, so a pre-release/build suffix never
# flips the result. Returns 0 (true) when "$1" >= "$2".
version_at_least() {
  local version="${1#v}" floor="${2#v}"
  local -a v_parts f_parts
  version="${version%%[-+]*}"
  floor="${floor%%[-+]*}"
  IFS='.' read -r -a v_parts <<< "${version}"
  IFS='.' read -r -a f_parts <<< "${floor}"
  local i v f
  for i in 0 1 2; do
    v="${v_parts[i]:-0}"
    f="${f_parts[i]:-0}"
    if ((10#${v} > 10#${f})); then
      return 0
    elif ((10#${v} < 10#${f})); then
      return 1
    fi
  done
  return 0
}

# True when the selected Breeze release publishes a signed image inventory
# (release-artifact-manifest.json + scripts/release/verify-release-images.sh)
# — i.e. its version is at or above SIGNED_IMAGE_INVENTORY_MIN_VERSION.
# Releases below the floor have nothing to download or verify: template
# downloads are pinned to the selected release tag, so an older tag's tree
# never contains the verifier script, and no older GitHub Release publishes a
# signed manifest.
release_has_signed_image_inventory() {
  local version="$1"
  version_at_least "${version}" "${SIGNED_IMAGE_INVENTORY_MIN_VERSION}"
}

# True when setup can verify the images VERSION would run: an exact release
# version at or above SIGNED_IMAGE_INVENTORY_MIN_VERSION. Anything else has no
# signed image inventory to check the images against.
release_is_verifiable() {
  local version="${1#v}"
  is_exact_release_version "${version}" && release_has_signed_image_inventory "${version}"
}

# Why VERSION cannot be verified; shared by the refusal and the override warning.
unverifiable_release_reason() {
  local version="${1#v}" floor="${SIGNED_IMAGE_INVENTORY_MIN_VERSION}"
  if is_exact_release_version "${version}"; then
    printf 'Breeze %s is older than %s. Release signatures only cover the server container images from %s on, so setup cannot verify the images %s would run.' \
      "${version}" "${floor}" "${floor}" "${version}"
  else
    printf "'%s' is not an exact release version (MAJOR.MINOR.PATCH, for example %s). Release signatures only cover the server container images of exact releases from %s on, so setup cannot verify the images it names." \
      "${version}" "${floor}" "${floor}"
  fi
}

unverifiable_release_choices() {
  local version="${1#v}" floor="${SIGNED_IMAGE_INVENTORY_MIN_VERSION}"
  if is_exact_release_version "${version}"; then
    printf 'Choose %s or later, or rerun with --allow-unverified-release to install %s from its unverified image tags.' \
      "${floor}" "${version}"
  else
    printf "Enter an exact release version, %s or later, or rerun with --allow-unverified-release to use the '%s' image tags unverified." \
      "${floor}" "${version}"
  fi
}

# Refuses a release whose images setup cannot verify, unless the operator
# passed --allow-unverified-release. Called wherever a version is chosen
# (preselected, latest-release lookup, read back from .env, typed) and again
# before image refs are written.
require_verifiable_release() {
  local version="$1"
  if release_is_verifiable "${version}" || [[ "${ALLOW_UNVERIFIED_RELEASE}" == "true" ]]; then
    return 0
  fi
  fail "$(unverifiable_release_reason "${version}") $(unverifiable_release_choices "${version}")"
}

# Pins the four first-party image refs to the selected release's verified
# digests. A release below SIGNED_IMAGE_INVENTORY_MIN_VERSION, or a tag that
# is not an exact release, has no signed image inventory, so it is refused
# here as well as at selection unless --allow-unverified-release was given;
# then its refs keep tracking the unverified tag.
configure_release_image_refs() {
  if release_is_verifiable "${SELECTED_BREEZE_VERSION}"; then
    configure_signed_release_image_refs
    commit_release_manifest_pair
    return
  fi
  require_verifiable_release "${SELECTED_BREEZE_VERSION}"
  warn "Proceeding because --allow-unverified-release was given. $(unverifiable_release_reason "${SELECTED_BREEZE_VERSION}")"
  warn "The API, web, portal and binaries image refs track the ${SELECTED_BREEZE_VERSION#v} tag and are NOT verified."
  warn "Move to ${SIGNED_IMAGE_INVENTORY_MIN_VERSION} or later with guided-setup.sh --upgrade for signed, digest-pinned images."
  # No verified pair exists for an unverified release: drop any kept from an
  # earlier run so it is not placed next to binaries it does not describe.
  PENDING_MANIFEST_PAIR_DIR=""
  commit_release_manifest_pair
}

configure_signed_release_image_refs() {
  local version tag repo base manifest signature resolved key variable value line_count

  version="$(get_env_value "BREEZE_VERSION")"
  version="${version#v}"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]] \
    || fail "BREEZE_VERSION must be an exact semantic version before resolving signed images."
  tag="v${version}"
  repo="$(github_repo_for_release_lookup)"
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] \
    || fail "Release repository must be an owner/repository pair."
  key="$(get_env_value "RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS")"
  [[ -n "$key" ]] || fail "Release manifest public key is required before resolving images."

  RELEASE_VERIFY_TMP="$(mktemp -d)"
  manifest="${RELEASE_VERIFY_TMP}/release-artifact-manifest.json"
  signature="${RELEASE_VERIFY_TMP}/release-artifact-manifest.json.ed25519"
  resolved="${RELEASE_VERIFY_TMP}/images.env"
  base="${BREEZE_SETUP_RELEASE_DOWNLOAD_BASE:-https://github.com/${repo}/releases/download/${tag}}"
  base="${base%/}"

  log "Downloading signed image inventory for ${repo} ${tag}."
  curl -fsSL --connect-timeout 10 --max-time 30 --retry 2 --max-filesize 1048576 \
    "${base}/release-artifact-manifest.json" -o "$manifest" \
    || fail "Could not download the signed release image inventory for ${tag}."
  curl -fsSL --connect-timeout 10 --max-time 30 --retry 2 --max-filesize 4096 \
    "${base}/release-artifact-manifest.json.ed25519" -o "$signature" \
    || fail "Could not download the release image inventory signature for ${tag}."

  RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS="$key" \
    bash "$RELEASE_IMAGE_VERIFIER_FILE" \
      --manifest "$manifest" --signature "$signature" \
      --expected-repository "$repo" --expected-release "$tag" \
      --emit-env "$resolved" \
    || fail "Release image inventory verification failed; no image will be pulled."

  line_count="$(wc -l < "$resolved" | tr -d ' ')"
  [[ "$line_count" -eq 4 ]] || fail "Signed image resolver did not return all four core image refs."
  while IFS='=' read -r variable value; do
    case "$variable" in
      BREEZE_API_IMAGE_REF|BREEZE_WEB_IMAGE_REF|BREEZE_PORTAL_IMAGE_REF|BREEZE_BINARIES_IMAGE_REF) ;;
      *) fail "Signed image resolver returned an unexpected variable: ${variable}" ;;
    esac
    [[ "$value" =~ ^[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?/[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$ ]] \
      || fail "Signed image resolver returned an invalid digest ref for ${variable}."
    set_env_value "$variable" "$value"
  done < "$resolved"

  hold_verified_release_manifest_pair "$manifest" "$signature" "$repo" "$key" "$base"

  rm -rf "$RELEASE_VERIFY_TMP"
  RELEASE_VERIFY_TMP=""
  log "Pinned API, Web, Portal, and binaries images to the verified signed release digests."
}

# --- Release manifest pair for the binaries volume (#11870) -------------------
# With BINARY_SOURCE=local the API looks for release-artifact-manifest.json and
# its .ed25519 signature at the root of the binaries volume (the parent of
# AGENT_BINARY_DIR). The binaries image cannot carry them: the signed manifest
# names that image's own digest. Setup has just verified the pair to pin the
# images, so it keeps that verified copy in RELEASE_MANIFEST_PAIR_DIR and copies
# it into the volume before the stack starts. Only files that passed
# verify-release-images.sh are ever kept or copied.

# Prints the value of a top-level string field of a verified manifest, or
# nothing. The release workflow writes canonical JSON (indent 2, sorted keys),
# the same narrow form verify-release-images.sh parses.
manifest_top_level_string() {
  local file="$1" field="$2" values
  values="$(sed -nE "s/^  \"${field}\": \"([A-Za-z0-9._-]+)\",?$/\\1/p" "$file")"
  [[ -n "$values" && "$values" != *$'\n'* ]] && printf '%s' "$values"
  return 0
}

# Sets PENDING_MANIFEST_PAIR_DIR to a temp copy of the pair that describes the
# binaries image just pinned, or to "" when there is none. A full release's own
# pair describes its binaries. A server-only release carries an earlier full
# release's binaries image and lists no binaries itself, so the carried
# release's pair is downloaded and verified too, and must name the same
# binaries digest. A carried pair that cannot be verified is not kept: the
# server images verified, so setup goes on with a warning.
hold_verified_release_manifest_pair() {
  local manifest="$1" signature="$2" repo="$3" key="$4" base="$5"
  local kind binaries_tag binaries_base binaries_ref source_dir

  [[ -n "${PENDING_MANIFEST_PAIR_DIR}" ]] && rm -rf "${PENDING_MANIFEST_PAIR_DIR}"
  PENDING_MANIFEST_PAIR_DIR=""
  kind="$(manifest_top_level_string "$manifest" "releaseKind")"
  source_dir="$(dirname "$manifest")"
  case "${kind:-full}" in
    full) ;;
    server-only)
      binaries_tag="$(manifest_top_level_string "$manifest" "binariesRelease")"
      if [[ ! "$binaries_tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        warn "The signed manifest is server-only but names no valid binaries release; no release manifest pair will be placed in the binaries volume."
        return 0
      fi
      # BREEZE_SETUP_RELEASE_DOWNLOAD_BASE names the selected release's
      # download directory; the carried release is its sibling.
      if [[ -n "${BREEZE_SETUP_RELEASE_DOWNLOAD_BASE:-}" ]]; then
        binaries_base="${base%/*}/${binaries_tag}"
      else
        binaries_base="https://github.com/${repo}/releases/download/${binaries_tag}"
      fi
      binaries_ref="$(get_env_value "BREEZE_BINARIES_IMAGE_REF")"
      # The kept pair is already the carried release's when the previous
      # release shipped these binaries (or was a server-only release carrying
      # them). Re-verify it rather than download it again, so a network blip
      # does not drop a pair that still describes the volume.
      if verify_carried_release_manifest_pair "${RELEASE_MANIFEST_PAIR_DIR}" "$repo" "$key" "$binaries_tag" "$binaries_ref" quiet; then
        log "The kept release manifest pair is ${binaries_tag}'s and lists the pinned binaries image; keeping it."
        keep_verified_pair_pending "${RELEASE_MANIFEST_PAIR_DIR}"
        return 0
      fi
      source_dir="${RELEASE_VERIFY_TMP}/binaries-release"
      mkdir -p "$source_dir"
      log "Downloading the release manifest pair of ${binaries_tag}, whose binaries this server-only release carries."
      if ! curl -fsSL --connect-timeout 10 --max-time 30 --retry 2 --max-filesize 1048576 \
          "${binaries_base}/release-artifact-manifest.json" -o "${source_dir}/release-artifact-manifest.json" \
        || ! curl -fsSL --connect-timeout 10 --max-time 30 --retry 2 --max-filesize 4096 \
          "${binaries_base}/release-artifact-manifest.json.ed25519" -o "${source_dir}/release-artifact-manifest.json.ed25519" \
        || ! verify_carried_release_manifest_pair "$source_dir" "$repo" "$key" "$binaries_tag" "$binaries_ref"; then
        warn "Could not download and verify the ${binaries_tag} release manifest pair; no release manifest pair will be placed in the binaries volume. BINARY_SOURCE=local needs it: see https://docs.breezermm.com/deploy/binaries/#release-manifest-pair"
        return 0
      fi
      ;;
    *)
      warn "The signed manifest has an unknown releaseKind '${kind}'; no release manifest pair will be placed in the binaries volume."
      return 0
      ;;
  esac

  keep_verified_pair_pending "${source_dir}"
}

# Copies a verified pair from DIR into a fresh PENDING_MANIFEST_PAIR_DIR.
keep_verified_pair_pending() {
  local source_dir="$1" pending

  pending="$(mktemp -d)" || fail "Failed to create a temporary directory for the verified release manifest pair."
  cp "${source_dir}/release-artifact-manifest.json" "${source_dir}/release-artifact-manifest.json.ed25519" \
    "${pending}/" \
    || { rm -rf "${pending}"; fail "Failed to keep the verified release manifest pair."; }
  PENDING_MANIFEST_PAIR_DIR="${pending}"
}

# True when DIR holds a pair signed by KEY for full release TAG of REPO that
# lists BINARIES_REF as its binaries image. Only a full release's manifest lists
# the binaries assets local registration checks: a server-only release's lists
# none, even though it names the same binaries image. The reason goes to stderr
# unless a sixth argument "quiet" is given (the kept-pair probe).
verify_carried_release_manifest_pair() {
  local dir="$1" repo="$2" key="$3" tag="$4" binaries_ref="$5" mode="${6:-}" kind
  [[ -f "${dir}/release-artifact-manifest.json" && -f "${dir}/release-artifact-manifest.json.ed25519" ]] || return 1
  if [[ "${mode}" == "quiet" ]]; then
    verify_carried_release_manifest_pair "$dir" "$repo" "$key" "$tag" "$binaries_ref" 2>/dev/null
    return
  fi
  RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS="$key" \
    bash "$RELEASE_IMAGE_VERIFIER_FILE" \
      --manifest "${dir}/release-artifact-manifest.json" \
      --signature "${dir}/release-artifact-manifest.json.ed25519" \
      --expected-repository "$repo" --expected-release "$tag" \
      --require "binaries=${binaries_ref}" >/dev/null || return 1
  # Read only after the signature verified. An absent releaseKind is a full
  # release (the manifest schema's default); one present but unreadable is not.
  kind="$(manifest_top_level_string "${dir}/release-artifact-manifest.json" "releaseKind")"
  if [[ -z "${kind}" ]] && ! grep -q '"releaseKind"' "${dir}/release-artifact-manifest.json"; then
    kind="full"
  fi
  if [[ "${kind}" != "full" ]]; then
    warn "The ${tag} release manifest has releaseKind '${kind:-unreadable}', not 'full', so it lists no binaries to register."
    return 1
  fi
}

# Makes RELEASE_MANIFEST_PAIR_DIR hold exactly the pending verified pair, or
# removes it when there is none. Called only once .env pins the same release,
# so the kept pair never runs ahead of the images it describes.
commit_release_manifest_pair() {
  local staged

  if [[ -z "${PREVIOUS_KEPT_MANIFEST_SHA256}" && -f "${RELEASE_MANIFEST_PAIR_DIR}/release-artifact-manifest.json" ]]; then
    PREVIOUS_KEPT_MANIFEST_SHA256="$(file_sha256 "${RELEASE_MANIFEST_PAIR_DIR}/release-artifact-manifest.json")"
    PREVIOUS_KEPT_MANIFEST_SHA256="${PREVIOUS_KEPT_MANIFEST_SHA256:-unreadable}"
  fi
  if [[ -z "${PENDING_MANIFEST_PAIR_DIR}" ]]; then
    if [[ -e "${RELEASE_MANIFEST_PAIR_DIR}" ]]; then
      rm -rf "${RELEASE_MANIFEST_PAIR_DIR}" || fail "Failed to remove ${RELEASE_MANIFEST_PAIR_DIR}."
      log "Removed ${RELEASE_MANIFEST_PAIR_DIR}: there is no verified release manifest pair for this release."
    fi
    return 0
  fi

  # Public, signed files: world-readable in a 0755 directory, so any operator
  # account can run the printed copy commands.
  staged="$(mktemp -d "${RELEASE_MANIFEST_PAIR_DIR}.tmp.XXXXXX")" \
    || fail "Failed to create a staging directory next to ${RELEASE_MANIFEST_PAIR_DIR}."
  if ! cp "${PENDING_MANIFEST_PAIR_DIR}/release-artifact-manifest.json" \
      "${PENDING_MANIFEST_PAIR_DIR}/release-artifact-manifest.json.ed25519" "${staged}/" \
    || ! chmod 0755 "${staged}" \
    || ! chmod 0644 "${staged}/release-artifact-manifest.json" "${staged}/release-artifact-manifest.json.ed25519" \
    || ! rm -rf "${RELEASE_MANIFEST_PAIR_DIR}" \
    || ! mv "${staged}" "${RELEASE_MANIFEST_PAIR_DIR}"; then
    rm -rf "${staged}"
    fail "Failed to write the verified release manifest pair to ${RELEASE_MANIFEST_PAIR_DIR}."
  fi
  rm -rf "${PENDING_MANIFEST_PAIR_DIR}"
  PENDING_MANIFEST_PAIR_DIR=""
  log "Kept the verified release manifest pair in ${RELEASE_MANIFEST_PAIR_DIR}."
}

# Release manifest pair files in copy order: signature first, so an interrupted
# copy never leaves a new manifest beside an old signature. Each file goes in by
# rename. The API reads the pair only at boot; one booting mid-copy sees either
# a missing manifest (it falls back to the per-deployment key) or a new
# signature beside the old manifest, which fails its signature check. Neither is
# trusted as the official pair.
RELEASE_MANIFEST_PAIR_FILES=(release-artifact-manifest.json.ed25519 release-artifact-manifest.json)
RELEASE_MANIFEST_PAIR_DOCS_URL="https://docs.breezermm.com/deploy/binaries/#release-manifest-pair"

# The scripts below run inside the binaries image (alpine sh) in a one-shot
# binaries-init container, whose /target is the binaries volume as the compose
# file mounts it. The copy adds no host mount of its own: each file arrives on
# stdin, so with the named binaries volume it works where Docker cannot
# bind-mount a host path (SELinux labels, snap Docker, a folder Docker Desktop
# does not share, a remote DOCKER_HOST). The ./data/binaries layout still needs
# Docker to mount that directory, as every binaries-init run does. None of the
# scripts contains a single quote, so each can be printed inside one for an
# operator to run.

# Prints the script that copies stdin to /target/NAME: written to a temp file in
# the volume, refused when empty or when a directory sits at /target/NAME, made
# readable by the API user, then renamed into place, so the API never reads a
# half-written file. Before the rename it prints "breeze-replaced <sha256>" (or
# "breeze-replaced unreadable") when it replaces a file.
release_manifest_pair_file_place_script() {
  local name="$1"
  # shellcheck disable=SC2016 # expands inside the container, not here
  printf 'set -eu; f=/target/%s; t=/target/.%s.tmp; trap "rm -f $t" EXIT; cat > "$t"; [ -s "$t" ]; [ ! -d "$f" ]; chmod 0644 "$t"; if [ -e "$f" ]; then h=$(sha256sum < "$f") || h=unreadable; echo "breeze-replaced ${h%%%% *}"; fi; mv -f "$t" "$f"' \
    "${name}" "${name}"
}

# Removes any pair (and any temp file an interrupted copy left) from the volume.
# Prints "breeze-removed <sha256 of the manifest>" ("breeze-removed unreadable"
# when it cannot be hashed), or "breeze-removed-signature" when only a
# signature was there. A failed removal exits non-zero, and the host then
# ignores what it printed.
# shellcheck disable=SC2016 # expands inside the container, not here
RELEASE_MANIFEST_PAIR_REMOVE_SCRIPT='set -eu; m=/target/release-artifact-manifest.json; s=$m.ed25519; if [ -e "$m" ]; then h=$(sha256sum < "$m") || h=unreadable; echo "breeze-removed ${h%% *}"; elif [ -e "$s" ]; then echo breeze-removed-signature; fi; rm -f "$m" "$s" /target/.release-artifact-manifest.json.tmp /target/.release-artifact-manifest.json.ed25519.tmp'

release_manifest_pair_kept() {
  [[ -f "${RELEASE_MANIFEST_PAIR_DIR}/release-artifact-manifest.json" \
    && -f "${RELEASE_MANIFEST_PAIR_DIR}/release-artifact-manifest.json.ed25519" ]]
}

# Prints the SHA-256 of FILE, or nothing when it cannot be read.
file_sha256() {
  local digest_line
  digest_line="$(openssl dgst -sha256 -r "$1" 2>/dev/null)" || return 0
  printf '%s' "${digest_line%% *}"
}

# Runs SCRIPT in a one-shot binaries-init container with stdin from FILE
# (default /dev/null). Its "breeze-…" report lines land in
# BINARIES_VOLUME_REPORT; any other output is passed on.
BINARIES_VOLUME_REPORT=""
run_in_binaries_volume() {
  local script="$1" input="${2:-/dev/null}" output status=0

  BINARIES_VOLUME_REPORT=""
  if dry_run_enabled; then
    compose run --rm --no-deps -T --entrypoint sh binaries-init -c "${script}"
    [[ "${input}" == /dev/null ]] || dry_run_log "  (with stdin from ${input})"
    return 0
  fi
  if ! output="$(compose run --rm --no-deps -T --entrypoint sh binaries-init -c "${script}" < "${input}")"; then
    status=1
  fi
  BINARIES_VOLUME_REPORT="$(grep '^breeze-' <<<"${output}" || true)"
  grep -v -e '^breeze-' -e '^$' <<<"${output}" || true
  return "${status}"
}

# Classifies a manifest found in the volume by its SHA-256 HASH. "Staged" means
# byte-identical to a manifest this script kept: "current" is the one kept for
# this release, "previous" the one it kept before this run. "unknown" means a
# hash needed for the comparison could not be computed. "foreign" is anything
# else (placed by hand or by another tool).
release_manifest_pair_origin() {
  local hash="$1" kept="${RELEASE_MANIFEST_PAIR_DIR}/release-artifact-manifest.json" kept_hash=""
  if [[ -z "${hash}" || "${hash}" == "unreadable" ]]; then
    printf 'unknown'
    return
  fi
  [[ -f "${kept}" ]] && kept_hash="$(file_sha256 "${kept}")"
  if [[ -n "${kept_hash}" && "${hash}" == "${kept_hash}" ]]; then
    printf 'current'
  elif [[ "${hash}" == "${PREVIOUS_KEPT_MANIFEST_SHA256}" ]]; then
    printf 'previous'
  elif [[ ( -f "${kept}" && -z "${kept_hash}" ) || "${PREVIOUS_KEPT_MANIFEST_SHA256}" == "unreadable" ]]; then
    printf 'unknown'
  else
    printf 'foreign'
  fi
}

# Copies the kept pair into the volume, one file per run, and says what it
# replaced when the volume held a manifest other than this release's.
place_kept_release_manifest_pair() {
  local name replaced=""
  for name in "${RELEASE_MANIFEST_PAIR_FILES[@]}"; do
    run_in_binaries_volume "$(release_manifest_pair_file_place_script "${name}")" \
      "${RELEASE_MANIFEST_PAIR_DIR}/${name}" || return 1
    if [[ "${name}" == release-artifact-manifest.json ]]; then
      replaced="$(sed -n 's/^breeze-replaced //p' <<<"${BINARIES_VOLUME_REPORT}")"
    fi
  done
  [[ -n "${replaced}" ]] || return 0
  case "$(release_manifest_pair_origin "${replaced}")" in
    current) ;;
    previous) log "Replaced the release manifest pair this script placed for the previous release in the binaries volume." ;;
    unknown) warn "Replaced a release manifest pair in the binaries volume that this script could not tell apart from the pairs it kept (a manifest could not be hashed)." ;;
    *) warn "Replaced a release manifest pair in the binaries volume that this script did not stage (it matches neither this release's pair nor the one this script kept before)." ;;
  esac
  return 0
}

# Removes any pair from the volume and logs what it removed, if anything.
remove_release_manifest_pair_from_binaries_volume() {
  local removed
  run_in_binaries_volume "${RELEASE_MANIFEST_PAIR_REMOVE_SCRIPT}" || return 1
  removed="$(grep -m1 '^breeze-removed' <<<"${BINARIES_VOLUME_REPORT}" || true)"
  case "${removed}" in
    "") ;;
    breeze-removed-signature)
      log "Removed a release manifest signature with no manifest beside it from the binaries volume."
      ;;
    *)
      case "$(release_manifest_pair_origin "${removed#breeze-removed }")" in
        current) log "Removed the release manifest pair this script placed for this release from the binaries volume." ;;
        previous) log "Removed the release manifest pair this script placed for the previous release from the binaries volume; it does not describe these binaries." ;;
        unknown) warn "Removed a release manifest pair from the binaries volume that this script could not tell apart from the pairs it kept (a manifest could not be hashed). To use BINARY_SOURCE=local, place this release's pair: see ${RELEASE_MANIFEST_PAIR_DOCS_URL}" ;;
        *) warn "Removed a release manifest pair from the binaries volume that this script did not stage (it matches neither this release's pair nor the one this script kept before). To use BINARY_SOURCE=local, place this release's pair: see ${RELEASE_MANIFEST_PAIR_DOCS_URL}" ;;
      esac
      ;;
  esac
  return 0
}

# Copies the kept pair to the root of the binaries volume over stdin, replacing
# the previous release's, through the binaries-init service, so whichever
# binaries mount the compose file declares (named volume or ./data/binaries) is
# the one written. With no kept pair, or when
# the copy fails, removes any pair there: an old release's manifest next to new
# binaries makes local registration refuse them. A failure only warns: the
# default BINARY_SOURCE=github never reads the volume.
place_release_manifest_pair_in_binaries_volume() {
  if release_manifest_pair_kept; then
    if place_kept_release_manifest_pair; then
      dry_run_enabled || log "Placed the verified release manifest pair at the root of the binaries volume."
      return 0
    fi
    warn "Could not copy the release manifest pair into the binaries volume."
    if remove_release_manifest_pair_from_binaries_volume; then
      warn "The binaries volume holds no release manifest pair now. BINARY_SOURCE=local needs it; run:"
    else
      warn "Could not remove the release manifest pair from the binaries volume either; if one is there it does not describe these binaries. Run:"
    fi
    warn_release_manifest_pair_place_commands
    return 0
  fi
  if ! remove_release_manifest_pair_from_binaries_volume; then
    warn "Could not remove an earlier release manifest pair from the binaries volume; if one is there it does not describe these binaries. Run:"
    warn_release_manifest_pair_place_commands
  fi
  return 0
}

# The commands that copy the kept pair into the binaries volume over stdin, one
# per file, or with no kept pair the command that removes any pair there. One
# command per line, or joined by SEPARATOR when one is given.
release_manifest_pair_place_command_for_display() {
  local separator="${1:-$'\n'}" run_cmd name path joined="" command
  local commands=()

  run_cmd="$(compose_command_for_display) run --rm --no-deps -T --entrypoint sh binaries-init"
  if release_manifest_pair_kept; then
    for name in "${RELEASE_MANIFEST_PAIR_FILES[@]}"; do
      printf -v path '%q' "${RELEASE_MANIFEST_PAIR_DIR}/${name}"
      commands+=("${run_cmd} -c '$(release_manifest_pair_file_place_script "${name}")' < ${path}")
    done
  else
    commands+=("${run_cmd} -c '${RELEASE_MANIFEST_PAIR_REMOVE_SCRIPT}'")
  fi
  for command in "${commands[@]}"; do
    joined+="${joined:+${separator}}${command}"
  done
  printf '%s' "${joined}"
}

warn_release_manifest_pair_place_commands() {
  local line
  while IFS= read -r line; do
    warn "  ${line}"
  done <<<"$(release_manifest_pair_place_command_for_display)"
}

github_repo_for_release_lookup() {
  local repo

  repo="${BREEZE_SETUP_GITHUB_REPO:-}"
  if [[ -n "${repo}" ]]; then
    printf '%s' "${repo}"
    return
  fi

  if [[ "${REMOTE_BASE}" =~ raw[.]githubusercontent[.]com/([^/]+)/([^/]+)/ ]]; then
    printf '%s/%s' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
    return
  fi

  printf '%s' "lanternops/breeze"
}

strip_release_version_prefix() {
  local version="$1"
  version="${version#refs/tags/}"
  version="${version#v}"
  printf '%s' "${version}"
}

template_ref_for_breeze_version() {
  local version="$1"
  version="${version#v}"
  printf 'v%s' "${version}"
}

resolve_template_remote_base() {
  local repo ref

  if [[ -n "${REMOTE_BASE_OVERRIDE}" ]]; then
    REMOTE_BASE="${REMOTE_BASE_OVERRIDE%/}"
    warn "Using BREEZE_SETUP_REMOTE_BASE override for templates: ${REMOTE_BASE}"
    return
  fi

  [[ -n "${SELECTED_BREEZE_VERSION}" ]] || fail "Select BREEZE_VERSION before downloading templates."

  repo="$(github_repo_for_release_lookup)"
  ref="$(template_ref_for_breeze_version "${SELECTED_BREEZE_VERSION}")"
  REMOTE_BASE="https://raw.githubusercontent.com/${repo}/${ref}"
  log "Template downloads are pinned to Breeze release tag ${ref}."
}

fetch_latest_github_release_version() {
  local repo api_url body tag

  repo="$(github_repo_for_release_lookup)"
  api_url="${BREEZE_SETUP_GITHUB_API:-https://api.github.com}"

  if body="$(curl -fsSL --connect-timeout 5 --max-time 15 "${api_url}/repos/${repo}/releases/latest" 2>/dev/null)"; then
    tag="$(awk -F'"' '/"tag_name"[[:space:]]*:/ { print $4; exit }' <<< "${body}")"
    if [[ -n "${tag}" ]]; then
      strip_release_version_prefix "${tag}"
      return 0
    fi
  fi

  if body="$(curl -fsSL --connect-timeout 5 --max-time 15 "${api_url}/repos/${repo}/tags?per_page=1" 2>/dev/null)"; then
    tag="$(awk -F'"' '/"name"[[:space:]]*:/ { print $4; exit }' <<< "${body}")"
    if [[ -n "${tag}" ]]; then
      strip_release_version_prefix "${tag}"
      return 0
    fi
  fi

  return 1
}

# Returns 0 if every Breeze image for this version is pullable from GHCR, 1 if
# any is definitely absent, and 2 if the registry could not be reached (unknown).
#
# A git tag alone is not proof that the signed release image inventory and its
# exact OCI digests are available. This early availability hint improves the
# prompt, while configure_signed_release_image_refs remains the authoritative
# fail-closed check before any pull or start.
breeze_version_images_published() {
  local version="$1"
  local registry="ghcr.io"
  local namespace="lanternops/breeze"
  local repo token http_status reachable=0 missing=0

  for repo in api web portal binaries; do
    token=""
    token="$(curl -fsSL --connect-timeout 5 --max-time 15 \
      "https://${registry}/token?scope=repository:${namespace}/${repo}:pull&service=${registry}" 2>/dev/null \
      | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')" || true
    if [[ -z "${token}" ]]; then
      continue
    fi

    http_status="$(curl -fsS -o /dev/null -w '%{http_code}' \
      --connect-timeout 5 --max-time 15 \
      -H "Authorization: Bearer ${token}" \
      -H 'Accept: application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.docker.distribution.manifest.v2+json' \
      "https://${registry}/v2/${namespace}/${repo}/manifests/${version}" 2>/dev/null)" || true
    [[ -n "${http_status}" ]] || continue

    reachable=1
    [[ "${http_status}" == "200" ]] || missing=1
  done

  ((reachable == 1)) || return 2
  ((missing == 0)) || return 1
  return 0
}

# Warns (and in unattended mode, aborts) when the chosen version has no images.
# Never blocks on an unreachable registry, and never blocks a deployment using
# custom BREEZE_*_IMAGE_REF overrides — it only reports what GHCR actually has.
confirm_breeze_version_available() {
  local version="$1" rc=0

  breeze_version_images_published "${version}" || rc=$?
  case "${rc}" in
    0) return 0 ;;
    2) return 0 ;;
  esac

  warn "Breeze ${version} is tagged but its container images are not published to GHCR."
  warn "Continuing will fail at 'docker compose up' with: not found."
  warn "Pick the newest version listed at https://github.com/lanternops/breeze/releases"
  warn "that has images, unless you build your own and set BREEZE_*_IMAGE_REF."

  if [[ "${YES_MODE}" == "true" ]]; then
    fail "BREEZE_VERSION=${version} has no published images; re-run without --yes to choose another."
  fi

  ask_yes_no "Use ${version} anyway?" "no"
}

select_breeze_version() {
  local current latest default_value answer

  if [[ -n "${SELECTED_BREEZE_VERSION}" ]]; then
    require_verifiable_release "${SELECTED_BREEZE_VERSION}"
    return
  fi

  section "Breeze Version"

  current=""
  if [[ -f "${ENV_FILE}" ]]; then
    current="$(get_env_value "BREEZE_VERSION")"
    if looks_like_placeholder "${current}"; then
      current=""
    fi
  fi

  if latest="$(fetch_latest_github_release_version)"; then
    default_value="${latest}"
    log "Latest Breeze release available on GitHub: ${latest}"
    log "Press Enter to install the latest release, or type a different version/tag."
  else
    default_value="${current}"
    warn "Could not fetch the latest Breeze release from GitHub."
    if [[ -n "${default_value}" ]]; then
      log "Press Enter to keep ${default_value}, or type the Breeze version/tag to install."
    else
      log "Type the Breeze version/tag to install."
    fi
  fi

  if [[ "${YES_MODE}" == "true" ]]; then
    if [[ -n "${default_value}" ]]; then
      answer="${default_value#v}"
      require_verifiable_release "${answer}"
      confirm_breeze_version_available "${answer}"
      SELECTED_BREEZE_VERSION="${answer}"
      log "Selected Breeze version: ${answer}"
      return
    fi
    fail "BREEZE_VERSION requires a value; rerun without --yes or prefill it in ${ENV_FILE}."
  fi

  while true; do
    if [[ -n "${default_value}" ]]; then
      if ! read_prompt answer "Breeze version to install [${default_value}]: "; then
        fail "No input received for BREEZE_VERSION."
      fi
      answer="${answer:-${default_value}}"
    else
      if ! read_prompt answer "Breeze version to install: "; then
        fail "No input received for BREEZE_VERSION."
      fi
    fi

    if [[ -n "${answer}" ]]; then
      answer="${answer#v}"
      if ! release_is_verifiable "${answer}" && [[ "${ALLOW_UNVERIFIED_RELEASE}" != "true" ]]; then
        warn "$(unverifiable_release_reason "${answer}")"
        warn "$(unverifiable_release_choices "${answer}")"
        # Stop offering a refused default (e.g. an old BREEZE_VERSION from .env).
        if [[ "${answer}" == "${default_value#v}" ]]; then
          default_value=""
        fi
        continue
      fi
      if ! confirm_breeze_version_available "${answer}"; then
        continue
      fi
      SELECTED_BREEZE_VERSION="${answer}"
      log "Selected Breeze version: ${answer}"
      return
    fi
    warn "BREEZE_VERSION is required."
  done
}

prompt_breeze_version() {
  select_breeze_version
  set_env_value "BREEZE_VERSION" "${SELECTED_BREEZE_VERSION}"
  log "Using Breeze version: ${SELECTED_BREEZE_VERSION}"
}

apply_reverse_proxy_env() {
  case "${REVERSE_PROXY_MODE}" in
    caddy)
      set_env_value "FORCE_HTTPS" "true"
      # The bundled Caddy is the API's only trusted proxy peer and is pinned at BREEZE_CADDY_IP
      # (172.31.0.250 in .env.example) so the API can derive REAL client IPs from Caddy's forwarded
      # headers out of the box. This MUST stay true: false makes the API attribute
      # every request to Caddy's container IP, collapsing per-IP rate limiting,
      # partner/admin IP allowlists, and audit IP attribution (SR2-16; locked by
      # apps/api/src/config/proxyTrustCompose.test.ts). Leaving TRUSTED_PROXY_CIDRS
      # empty lets compose re-default it to ${BREEZE_CADDY_IP:-172.31.0.10}/32, also
      # when an older .env has just got BREEZE_CADDY_IP from the template.
      set_env_value "TRUST_PROXY_HEADERS" "true"
      set_env_value "TRUSTED_PROXY_CIDRS" ""
      set_env_value "CADDY_TRUSTED_PROXIES" "127.0.0.1/32 ::1/128"
      set_env_value "CADDY_CLIENT_IP_HEADERS" "CF-Connecting-IP X-Forwarded-For"
      set_env_value "BREEZE_EXTERNAL_PROXY" ""
      set_env_value "BREEZE_PROXY_TARGET_HOST" ""
      set_env_value "BREEZE_PROXY_BIND_HOST" ""
      set_env_value "BREEZE_API_HOST_PORT" ""
      set_env_value "BREEZE_WEB_HOST_PORT" ""
      set_env_value "BREEZE_EXTERNAL_PROXY_CIDRS" ""
      ;;
    npm|custom)
      set_env_value "FORCE_HTTPS" "true"
      set_env_value "TRUST_PROXY_HEADERS" "true"
      set_env_value "TRUSTED_PROXY_CIDRS" "${REVERSE_PROXY_EXTERNAL_CIDRS}"
      set_env_value "CADDY_TRUSTED_PROXIES" ""
      set_env_value "CADDY_CLIENT_IP_HEADERS" ""
      # The bundled Caddy is not the TLS terminator in these modes, so an
      # internal-CA choice left over from a previous caddy-mode run must not
      # survive a switch.
      set_env_value "CADDY_LOCAL_CERTS" ""
      set_env_value "BREEZE_EXTERNAL_PROXY" "${REVERSE_PROXY_LABEL}"
      set_env_value "BREEZE_PROXY_TARGET_HOST" "${PROXY_TARGET_HOST}"
      set_env_value "BREEZE_PROXY_BIND_HOST" "${PROXY_BIND_HOST}"
      set_env_value "BREEZE_API_HOST_PORT" "${API_HOST_PORT}"
      set_env_value "BREEZE_WEB_HOST_PORT" "${WEB_HOST_PORT}"
      set_env_value "BREEZE_EXTERNAL_PROXY_CIDRS" "${REVERSE_PROXY_EXTERNAL_CIDRS}"
      ;;
    *)
      fail "Unknown reverse proxy mode: ${REVERSE_PROXY_MODE}"
      ;;
  esac
}

# Caddy asks Let's Encrypt for a certificate whenever its site address is a
# domain name. That only works when the domain resolves PUBLICLY to this host
# and ports 80/443 are reachable from the internet. When it does not — an
# internal name like breeze.corp.example that only answers on a LAN or VPN, or a
# host behind a firewall — the ACME order fails, Caddy is left with no
# certificate for the SNI, and it aborts the TLS handshake with alert 80
# (internal_error). Browsers render that as ERR_SSL_PROTOCOL_ERROR (Chrome) or
# SSL_ERROR_INTERNAL_ERROR_ALERT (Firefox): it reads as a broken server, not as
# a certificate warning the operator can click through, and the only clue is
# `tls.obtain` in `docker logs breeze-caddy`. So ask up front and switch Caddy
# to its internal CA (CADDY_LOCAL_CERTS=local_certs) when the answer is no.
#
# Skipped for localhost and bare IPv4 addresses: Caddy never attempts ACME for
# either, so it already falls back to its internal CA without being told to.
# The templates this script downloads are pinned to the SELECTED release tag,
# while the script itself is whatever the operator fetched — usually newer. The
# internal-CA opt-in needs two template edits to take effect: the compose
# `caddy` service must pass CADDY_LOCAL_CERTS through, and the Caddyfile's
# global options block must carry the `{$CADDY_LOCAL_CERTS}` placeholder.
# Against a tag that predates both, writing CADDY_LOCAL_CERTS=local_certs to
# .env is a silent no-op: Caddy still attempts the ACME order, fails it, and
# aborts the handshake with SSL_ERROR_INTERNAL_ERROR_ALERT — exactly the
# symptom the prompt exists to prevent (reported on v0.109.0 templates).
#
# So backfill the two lines when they are missing. Idempotent: a template that
# already carries the wiring is left byte-for-byte alone (no backup either).
ensure_caddy_local_certs_template_support() {
  [[ "${REVERSE_PROXY_MODE}" == "caddy" ]] || return 0

  if [[ -f "${COMPOSE_FILE}" ]] && ! grep -q 'CADDY_LOCAL_CERTS' "${COMPOSE_FILE}"; then
    backfill_compose_caddy_local_certs
  fi

  if [[ -f "${CADDYFILE_FILE}" ]] && ! grep -q '{\$CADDY_LOCAL_CERTS' "${CADDYFILE_FILE}"; then
    backfill_caddyfile_local_certs_placeholder
  fi
}

# Adds `CADDY_LOCAL_CERTS: ${CADDY_LOCAL_CERTS:-}` directly after the
# `ACME_EMAIL:` line of the `caddy` service — the same block and indentation the
# current docker-compose.yml uses. Anchored on the service, not on the first
# ACME_EMAIL in the file, so a future service that also takes ACME_EMAIL cannot
# receive the line by mistake.
backfill_compose_caddy_local_certs() {
  local tmp

  if ! grep -Eq '^  caddy:[[:space:]]*$' "${COMPOSE_FILE}"; then
    fail "${COMPOSE_FILE} does not contain the packaged Caddy service; cannot enable the internal CA. Restore a fresh Compose file with --download."
  fi

  tmp="$(mktemp "${COMPOSE_FILE}.tmp.XXXXXX")"
  backup_file "${COMPOSE_FILE}"

  if ! awk '
    /^  caddy:[[:space:]]*$/ { in_caddy = 1; print; next }
    in_caddy && /^  [a-z][a-z0-9_-]*:[[:space:]]*$/ { in_caddy = 0 }
    {
      print
      if (in_caddy && !done && /^      ACME_EMAIL:/) {
        print "      CADDY_LOCAL_CERTS: ${CADDY_LOCAL_CERTS:-}"
        done = 1
      }
    }
  ' "${COMPOSE_FILE}" > "${tmp}"; then
    rm -f "${tmp}"
    fail "Failed to add CADDY_LOCAL_CERTS to the caddy service; ${COMPOSE_FILE} was left unchanged."
  fi

  [[ -s "${tmp}" ]] || fail_compose_rewrite "${tmp}" "Generated Compose file was empty; ${COMPOSE_FILE} was left unchanged."
  assert_generated_compose_contains "${tmp}" '      CADDY_LOCAL_CERTS: ${CADDY_LOCAL_CERTS:-}' "the CADDY_LOCAL_CERTS pass-through on the caddy service"
  if ! mv "${tmp}" "${COMPOSE_FILE}"; then
    rm -f "${tmp}"
    fail "Failed to replace ${COMPOSE_FILE} with the CADDY_LOCAL_CERTS-enabled Compose file."
  fi
  log "Added CADDY_LOCAL_CERTS pass-through to the caddy service in ${COMPOSE_FILE} (release template predates the internal-CA option)."
}

# Inserts the bare `{$CADDY_LOCAL_CERTS}` placeholder as the first entry of the
# global options block — the block that opens the file with a lone `{`. A bare
# placeholder expands to `local_certs` when set and to a blank line when empty,
# which the Caddyfile adapter discards; see docker/Caddyfile.prod.
backfill_caddyfile_local_certs_placeholder() {
  local tmp

  if ! grep -Eq '^\{[[:space:]]*$' "${CADDYFILE_FILE}"; then
    fail "${CADDYFILE_FILE} has no global options block; cannot enable the internal CA. Restore a fresh Caddyfile with --download."
  fi

  tmp="$(mktemp "${CADDYFILE_FILE}.tmp.XXXXXX")"
  backup_file "${CADDYFILE_FILE}"

  if ! awk '
    {
      print
      if (!done && /^\{[[:space:]]*$/) {
        print "  {$CADDY_LOCAL_CERTS}"
        done = 1
      }
    }
  ' "${CADDYFILE_FILE}" > "${tmp}"; then
    rm -f "${tmp}"
    fail "Failed to add the CADDY_LOCAL_CERTS placeholder; ${CADDYFILE_FILE} was left unchanged."
  fi

  if [[ ! -s "${tmp}" ]] || ! grep -Fq -- '  {$CADDY_LOCAL_CERTS}' "${tmp}"; then
    rm -f "${tmp}"
    fail "Generated Caddyfile is missing the CADDY_LOCAL_CERTS placeholder; ${CADDYFILE_FILE} was left unchanged."
  fi
  if ! mv "${tmp}" "${CADDYFILE_FILE}"; then
    rm -f "${tmp}"
    fail "Failed to replace ${CADDYFILE_FILE} with the CADDY_LOCAL_CERTS-enabled Caddyfile."
  fi
  log "Added the CADDY_LOCAL_CERTS placeholder to ${CADDYFILE_FILE} (release template predates the internal-CA option)."
}

configure_caddy_local_certs() {
  local domain="$1"
  local existing default_answer

  [[ "${REVERSE_PROXY_MODE}" == "caddy" ]] || return 0
  [[ "${domain}" != "localhost" ]] || return 0
  if is_ipv4_address "${domain}"; then
    return 0
  fi

  # An operator who already chose the internal CA keeps it on a re-run, including
  # under --yes (ask_yes_no returns the default without prompting in that mode).
  existing="$(get_env_value "CADDY_LOCAL_CERTS")"
  if [[ -n "${existing}" ]]; then
    default_answer="no"
  else
    default_answer="yes"
  fi

  subsection "Certificates"
  if ask_yes_no "Can Let's Encrypt reach this domain? It needs public DNS pointing at this host and ports 80 and 443 open from the internet." "${default_answer}"; then
    if [[ -n "${existing}" ]]; then
      set_env_value "CADDY_LOCAL_CERTS" ""
      log "Caddy will request public certificates from Let's Encrypt for ${domain}."
    fi
    return 0
  fi

  ensure_caddy_local_certs_template_support
  set_env_value "CADDY_LOCAL_CERTS" "local_certs"
  log "Caddy will issue certificates for ${domain} from its own internal CA instead of Let's Encrypt."
  log "Browsers will warn on every visit until that CA root is trusted on each machine. Export it with:"
  log "  docker compose exec caddy cat /data/caddy/pki/authorities/local/root.crt"
  log "PUBLIC_APP_URL must still be https://${domain} — the site is HTTPS either way."
}

configure_core_env() {
  section "Required Settings"

  local domain acme_email app_url dashboard_url public_api_url
  local postgres_user postgres_db postgres_port postgres_password postgres_password_url
  local redis_password redis_password_url app_key mfa_key

  subsection "Public URLs"
  domain="$(prompt_host "BREEZE_DOMAIN" "Public domain, or localhost for local testing" "localhost" true)"

  if [[ "${domain}" == "localhost" ]]; then
    acme_email="admin@example.com"
  else
    acme_email="admin@${domain}"
  fi
  acme_email="$(prompt_value "ACME_EMAIL" "Email for certificate registration notices" "${acme_email}" true)"
  configure_caddy_local_certs "${domain}"

  app_url="$(prompt_origin "PUBLIC_APP_URL" "Public app URL" "https://${domain}" true)"
  dashboard_url="$(prompt_origin "DASHBOARD_URL" "Dashboard URL" "${app_url}" true)"
  set_env_value "DASHBOARD_URL" "${dashboard_url}"
  public_api_url="$(prompt_origin "PUBLIC_API_URL" "Public API URL used by installers and links" "${app_url}" true)"
  set_env_value "API_URL" "${public_api_url}"
  prompt_origin_list "CORS_ALLOWED_ORIGINS" "Allowed browser origins" "${app_url}" true >/dev/null

  set_env_value "NODE_ENV" "production"
  set_env_value "IS_HOSTED" "false"
  apply_reverse_proxy_env
  if [[ "${REVERSE_PROXY_MODE}" != "caddy" ]]; then
    write_reverse_proxy_guide "${REVERSE_PROXY_LABEL}" "${domain}"
    log "Generated ${PROXY_GUIDE_FILE}."
  fi

  subsection "Registration"
  if ask_yes_no "Enable public self-registration?" "no"; then
    set_env_value "ENABLE_REGISTRATION" "true"
    set_env_value "PUBLIC_ENABLE_REGISTRATION" "true"
  else
    set_env_value "ENABLE_REGISTRATION" "false"
    set_env_value "PUBLIC_ENABLE_REGISTRATION" "false"
  fi

  prompt_breeze_version
  configure_release_manifest_trust_root
  configure_release_image_refs

  section "Database And Redis"
  subsection "Postgres"
  postgres_user="$(prompt_validated_value "POSTGRES_USER" "Postgres admin user" "breeze" true is_postgres_identifier "a Postgres identifier: letter/underscore then letters, digits, or underscores (max 63)")"
  postgres_db="$(prompt_validated_value "POSTGRES_DB" "Postgres database name" "breeze" true is_postgres_identifier "a Postgres identifier: letter/underscore then letters, digits, or underscores (max 63)")"
  postgres_port="$(prompt_port "POSTGRES_PORT" "Host Postgres port for local tooling" "5432" true)"
  postgres_password="$(prompt_secret "POSTGRES_PASSWORD" "Postgres password" "hex32" true)"
  postgres_password_url="$(urlencode "${postgres_password}")"
  # DATABASE_URL here is a HOST-side value (localhost:${postgres_port}) for local
  # tooling like `pnpm db:studio`/`db:check-drift`. The root docker-compose.yml
  # ignores it and rebuilds DATABASE_URL as ...@postgres:5432 inside the API
  # container from POSTGRES_USER/PASSWORD/DB.
  set_env_value "DATABASE_URL" "postgresql://${postgres_user}:${postgres_password_url}@localhost:${postgres_port}/${postgres_db}"
  # DATABASE_URL_APP MUST be left empty for the bundled Compose: unlike
  # DATABASE_URL, compose passes DATABASE_URL_APP straight through to the API
  # container (`${DATABASE_URL_APP:-}`), so a localhost value would make the
  # unprivileged request pool dial 127.0.0.1 inside the container and fail with
  # ECONNREFUSED at seed/startup. Empty makes the API derive the breeze_app URL
  # from the container's ...@postgres DATABASE_URL using POSTGRES_PASSWORD
  # (see resolveRequestDatabaseConfig / the compose DATABASE_URL_APP comment).
  # Multi-host/HA deployments that need an explicit request-pool URL set it in
  # .env by hand after setup.
  set_env_value "DATABASE_URL_APP" ""
  set_env_value "BREEZE_APP_DB_PASSWORD" ""

  subsection "Redis"
  redis_password="$(prompt_secret "REDIS_PASSWORD" "Redis password" "hex32" true)"
  redis_password_url="$(urlencode "${redis_password}")"
  set_env_value "REDIS_URL" "redis://:${redis_password_url}@localhost:6379"
  set_env_value "REDIS_PORT" "6379"
  ensure_redis_metrics_password

  section "Application Secrets"
  subsection "Required Runtime Secrets"
  prompt_secret "JWT_SECRET" "JWT signing secret" "base64_64" true >/dev/null
  prompt_secret "AGENT_ENROLLMENT_SECRET" "Agent enrollment secret" "hex32" true >/dev/null
  app_key="$(prompt_secret "APP_ENCRYPTION_KEY" "Application encryption key" "hex32" true)"
  ensure_app_encryption_key_id >/dev/null
  mfa_key="$(prompt_secret "MFA_ENCRYPTION_KEY" "MFA encryption key" "hex32" true)"
  while [[ "${app_key}" == "${mfa_key}" ]]; do
    warn "MFA_ENCRYPTION_KEY must not reuse APP_ENCRYPTION_KEY."
    mfa_key="$(generate_secret hex32)"
    set_env_value "MFA_ENCRYPTION_KEY" "${mfa_key}"
  done
  prompt_secret "ENROLLMENT_KEY_PEPPER" "Enrollment key pepper" "base64_32" true >/dev/null
  prompt_secret "MFA_RECOVERY_CODE_PEPPER" "MFA recovery code pepper" "base64_32" true >/dev/null
  prompt_secret "PARTNER_API_CURSOR_SIGNING_KEY" "Partner API cursor signing key" "base64_32" true >/dev/null
  prompt_secret "SESSION_SECRET" "Session secret" "base64_64" true >/dev/null
  prompt_secret "METRICS_SCRAPE_TOKEN" "Metrics scrape token" "hex32" true >/dev/null
  prompt_secret "GRAFANA_ADMIN_PASSWORD" "Grafana admin password" "base64_24" true >/dev/null

  section "Bootstrap Admin"
  subsection "One-Time Admin Account"
  BOOTSTRAP_EMAIL="$(prompt_value "BREEZE_BOOTSTRAP_ADMIN_EMAIL" "Initial Partner Admin email" "" true)"
  BOOTSTRAP_NAME="$(prompt_value "BREEZE_BOOTSTRAP_ADMIN_NAME" "Initial Partner Admin display name" "Owner Admin" false)"
  BOOTSTRAP_PASSWORD="$(prompt_secret "BREEZE_BOOTSTRAP_ADMIN_PASSWORD" "One-time bootstrap admin password" "base64_32" true)"

  log ""
  log "${C_OK}Bootstrap admin values stored temporarily in ${ENV_FILE}.${C_RESET}"
  log "Setup will show the one-time password only if Breeze starts successfully and the API is healthy."

  set_env_value "EMAIL_FROM" "noreply@${domain}"
  set_env_value "SMTP_FROM" "noreply@${domain}"
  set_env_value "MAILGUN_FROM" "noreply@${domain}"
  set_env_value "TURN_REALM" "${domain}"
}

configure_optional_env() {
  local email_from mailgun_from provider s3_endpoint s3_region smtp_from turn_secret

  section "Optional Integrations"

  subsection "Transactional Email"
  if ask_yes_no "Configure transactional email provider now?" "no"; then
    log "Email provider options:"
    log "  resend"
    log "  smtp"
    log "  mailgun"
    log "  auto"
    while true; do
      if ! read_prompt provider "Email provider [auto]: "; then
        fail "No input received for email provider."
      fi
      provider="${provider:-auto}"
      case "${provider}" in
        resend|smtp|mailgun|auto) break ;;
        *) log "Choose resend, smtp, mailgun, or auto." ;;
      esac
    done
    set_env_value "EMAIL_PROVIDER" "${provider}"
    case "${provider}" in
      resend)
        prompt_secret "RESEND_API_KEY" "Resend API key" "base64_32" true >/dev/null
        email_from="$(get_env_value "EMAIL_FROM")"
        prompt_value "EMAIL_FROM" "From email address" "${email_from}" true >/dev/null
        ;;
      smtp)
        prompt_value "SMTP_HOST" "SMTP host" "" true >/dev/null
        prompt_port "SMTP_PORT" "SMTP port" "587" true >/dev/null
        prompt_value "SMTP_USER" "SMTP username" "" false >/dev/null
        prompt_secret "SMTP_PASS" "SMTP password" "base64_32" false >/dev/null
        smtp_from="$(get_env_value "SMTP_FROM")"
        prompt_value "SMTP_FROM" "SMTP from email address" "${smtp_from}" true >/dev/null
        prompt_bool "SMTP_SECURE" "Use SMTP TLS immediately (true/false)" "false" true >/dev/null
        ;;
      mailgun)
        prompt_secret "MAILGUN_API_KEY" "Mailgun API key" "base64_32" true >/dev/null
        prompt_value "MAILGUN_DOMAIN" "Mailgun domain" "" true >/dev/null
        mailgun_from="$(get_env_value "MAILGUN_FROM")"
        prompt_value "MAILGUN_FROM" "Mailgun from email address" "${mailgun_from}" true >/dev/null
        ;;
      auto)
        ;;
    esac
  else
    set_env_value "EMAIL_PROVIDER" "auto"
  fi

  subsection "Object Storage"
  if ask_yes_no "Configure S3-compatible object storage now?" "no"; then
    s3_endpoint="$(get_env_value "S3_ENDPOINT")"
    s3_region="$(get_env_value "S3_REGION")"
    prompt_value "S3_ENDPOINT" "S3 endpoint URL" "${s3_endpoint}" true >/dev/null
    prompt_value "S3_REGION" "S3 region" "${s3_region}" true >/dev/null
    prompt_value "S3_BUCKET" "S3 bucket" "" true >/dev/null
    prompt_value "S3_ACCESS_KEY" "S3 access key" "" true >/dev/null
    prompt_secret "S3_SECRET_KEY" "S3 secret key" "base64_32" true >/dev/null
  else
    set_env_value "S3_BUCKET" ""
    set_env_value "S3_ACCESS_KEY" ""
    set_env_value "S3_SECRET_KEY" ""
  fi

  subsection "TURN Relay"
  if ask_yes_no "Enable TURN relay for remote desktop across NAT/firewalls?" "no"; then
    set_env_value "COMPOSE_PROFILES" "turn"
    prompt_value "TURN_HOST" "TURN server public IP address" "" true >/dev/null
    prompt_port "TURN_PORT" "TURN port" "3478" true >/dev/null
    prompt_secret "TURN_SECRET" "TURN shared secret" "hex32" true >/dev/null
  else
    set_env_value "COMPOSE_PROFILES" ""
    set_env_value "TURN_HOST" ""
    turn_secret="$(get_env_value "TURN_SECRET")"
    if looks_like_placeholder "${turn_secret}"; then
      turn_secret="$(generate_secret hex32)"
      set_env_value "TURN_SECRET" "${turn_secret}"
    fi
  fi
}

validate_compose_config() {
  section "Compose Validation"
  check_staged_multi_api_files
  check_multi_api_proxy_file
  check_staged_compose_files "${ENV_FILE}"
  install_staged_multi_api_files
  compose config >/dev/null
  log "${C_OK}Compose configuration rendered successfully.${C_RESET}"
}

print_npm_advanced_tab_snippet() {
  cat <<EOF
NPM Advanced tab copy/paste:

$(print_npm_advanced_tab_config)
EOF
}

print_reverse_proxy_console_summary() {
  local app_url public_host

  [[ "${REVERSE_PROXY_MODE}" != "caddy" ]] || return 0

  app_url="$(get_env_value "PUBLIC_APP_URL")"
  public_host="${app_url#http://}"
  public_host="${public_host#https://}"

  section "Reverse Proxy Setup"
  log "Set up ${REVERSE_PROXY_LABEL} before exposing Breeze publicly."
  log "Public app URL: ${app_url}"
  log "API upstream: http://${PROXY_TARGET_HOST}:${API_HOST_PORT}"
  log "Web upstream: http://${PROXY_TARGET_HOST}:${WEB_HOST_PORT}"
  log "Docker bind address: ${PROXY_BIND_HOST}"
  log "Trusted proxy source CIDR(s): ${REVERSE_PROXY_EXTERNAL_CIDRS}"
  log "Full setup guide: ${PROXY_GUIDE_FILE}"
  log ""

  case "${REVERSE_PROXY_MODE}" in
    npm)
      log "Nginx Proxy Manager quick setup:"
      log "  - Create one Proxy Host for ${public_host}."
      log "  - Details tab forwards to ${PROXY_TARGET_HOST}:${WEB_HOST_PORT}."
      log "  - Enable Websockets Support, Force SSL, HTTP/2, and disable asset caching."
      log "  - Paste the generated block into the Advanced tab; it includes the API/Web path routing."
      log ""
      print_npm_advanced_tab_snippet
      ;;
    custom)
      log "Other reverse proxy quick setup:"
      log "  - Route API/OAuth/agent paths to http://${PROXY_TARGET_HOST}:${API_HOST_PORT}."
      log "  - Route dashboard and web exception paths to http://${PROXY_TARGET_HOST}:${WEB_HOST_PORT}."
      log "  - Enable WebSocket upgrades, disable buffering for streaming paths, and use long read/send timeouts."
      ;;
    *)
      ;;
  esac

  log ""
  log "Routing reminder:"
  log "  - API paths: /api, /s, /health, /ready, /metrics, /i, /oauth, /.well-known/*, /activate"
  log "  - Web exceptions: /oauth/consent, /activate/complete"
  if [[ "${REVERSE_PROXY_MODE}" == "custom" ]]; then
    log "  - Custom proxies can also route /activate/* with a status query to Web."
  fi
}

print_generated_config_summary() {
  log ""
  log "${C_OK}Generated and validated Breeze setup files.${C_RESET}"
  log "Environment file: ${ENV_FILE}"
  log "Compose file: ${COMPOSE_FILE}"
  log "Storage mode: ${STORAGE_MODE_LABEL}"
  if dry_run_enabled; then
    log "Dry run: Docker and systemd changes were skipped"
  fi
  if [[ "${REVERSE_PROXY_MODE}" != "caddy" ]]; then
    log "Compose file mode: external reverse proxy, packaged Caddy removed"
    log "External proxy guide: ${PROXY_GUIDE_FILE}"
  fi
  print_reverse_proxy_console_summary
}

print_manual_start_commands() {
  log ""
  log "Run this when ready:"
  log "  $(compose_command_for_display) pull"
  print_release_manifest_pair_place_command
  log "  $(compose_command_for_display) up -d"
  print_upgrade_hint
}

# The copy (or, with no verified pair, the remove) step for BINARY_SOURCE=local,
# shown wherever setup prints the commands it did not run itself (#11870).
print_release_manifest_pair_place_command() {
  local line
  while IFS= read -r line; do
    log "  ${line}"
  done <<<"$(release_manifest_pair_place_command_for_display)"
}

# The images are pinned by digest, so `docker compose pull` re-fetches the
# SAME release forever and editing BREEZE_VERSION alone does not change what
# runs (#7024). Say how to upgrade wherever the installer prints next steps.
print_upgrade_hint() {
  log ""
  log "To upgrade later, run: bash guided-setup.sh --work-dir ${WORK_DIR} --env-file ${ENV_FILE} --upgrade [VERSION]"
  log "Images are pinned by digest: 'docker compose pull' or editing BREEZE_VERSION alone will not upgrade Breeze."
}

print_bootstrap_cleanup_reminder() {
  warn "Bootstrap admin values are still stored in ${ENV_FILE}."
  warn "After the first project start and admin account setup, clear BREEZE_BOOTSTRAP_ADMIN_EMAIL, BREEZE_BOOTSTRAP_ADMIN_PASSWORD, and BREEZE_BOOTSTRAP_ADMIN_NAME from ${ENV_FILE}."
  warn "Then recreate the API container so the one-time bootstrap values are removed from the running environment."
}

print_bootstrap_credentials_for_signin() {
  log "Sign in with the bootstrap admin credentials:"
  log "  Email: ${BOOTSTRAP_EMAIL}"
  log "  Password: ${BOOTSTRAP_PASSWORD}"
  if [[ -n "${BOOTSTRAP_NAME}" ]]; then
    log "  Name: ${BOOTSTRAP_NAME}"
  fi
  warn "This temporary password is visible in terminal scrollback and any captured setup logs until bootstrap cleanup completes."
  warn "Keep this terminal private, sign in once, then let setup remove BREEZE_BOOTSTRAP_ADMIN_* from ${ENV_FILE}."
}

confirm_start_after_generation() {
  local choice

  print_generated_config_summary

  if [[ "${YES_MODE}" == "true" ]]; then
    return 0
  fi

  section "Start Or Quit"
  while true; do
    log "Choose the next step:"
    log "  1) Pull images, start Breeze now, and continue guided admin setup"
    log "  2) Quit now with only the generated files"
    if ! read_prompt choice "Next step [1]: "; then
      fail "No input received for start decision."
    fi
    choice="${choice:-1}"
    case "${choice}" in
      1|s|S|start|continue|c|C)
        return 0
        ;;
      2|q|Q|quit|exit)
        print_manual_start_commands
        print_bootstrap_cleanup_reminder
        if ask_yes_no "Quit setup now? Choose no to go back and start Breeze from this script." "yes"; then
          return 1
        fi
        ;;
      *)
        log "Choose 1 to start or 2 to quit."
        ;;
    esac
  done
}

compose_file_args() {
  local file
  for file in "${COMPOSE_FILES[@]}"; do
    printf '%s\n' "-f"
    printf '%s\n' "${file}"
  done
}

compose() {
  local args=()
  local arg
  while IFS= read -r arg; do
    args+=("${arg}")
  done < <(compose_file_args)

  if dry_run_enabled; then
    case "${1:-}" in
      pull|up|down|stop|restart|rm|run)
        dry_run_log "Would run: $(compose_command_for_display) $*"
        return 0
        ;;
    esac
  fi

  docker compose "${args[@]}" --env-file "${ENV_FILE}" "$@"
}

compose_command_for_display() {
  local cmd="docker compose"
  local file
  for file in "${COMPOSE_FILES[@]}"; do
    cmd+=" -f $(bash_source_quote "${file}")"
  done
  cmd+=" --env-file $(bash_source_quote "${ENV_FILE}")"
  printf '%s' "${cmd}"
}

# Runs `docker compose $@` for Breeze's own services: by name for one API container
# with a list, else without names, which is every service of the files.
compose_breeze() {
  local own=""

  if (( ${#COMPOSE_FILES[@]} > 1 )) && ! lists_multi_api_override; then
    own="$(listed_services own)" && [[ -n "${own}" ]] || return 1
  fi
  # shellcheck disable=SC2086 # one word per service
  compose "$@" ${own}
}

# Starts Breeze, which must succeed, then what else the list has, which need not.
start_containers() {
  compose_breeze up -d || return 1
  lists_multi_api_override || start_extra_services "$@"
}

print_api_logs_for_timeout() {
  log "Recent breeze-api logs:"
  if ! docker logs --tail 80 breeze-api; then
    warn "Could not read breeze-api logs. Inspect manually with: docker logs --tail 80 breeze-api"
  fi
}

wait_for_api_health() {
  local status

  if dry_run_enabled; then
    dry_run_log "Skipping API health wait."
    return 0
  fi

  log "Waiting for breeze-api container health..."
  for _ in $(seq 1 90); do
    status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' breeze-api 2>/dev/null || true)"
    if [[ "${status}" == "healthy" ]]; then
      log "${C_OK}API is healthy.${C_RESET}"
      wait_for_multi_api_health
      return
    fi
    if [[ "${status}" == "unhealthy" ]]; then
      warn "API reports unhealthy. Continuing to wait; inspect with: docker logs breeze-api"
    fi
    sleep 2
  done
  warn "API did not report healthy within the wait window."
  print_api_logs_for_timeout
  return 1
}

# With several API containers, breeze-api alone says little: the worker runs all
# the scheduled jobs and the other slots carry their share of the agents.
wait_for_multi_api_health() {
  local services slots service id status

  lists_multi_api_override || return 0
  slots="$(install_setting BREEZE_API_SLOTS)" || return 1
  slots="${slots:-api-1,api-2}"
  if ! services="$(compose config --services)"; then
    warn "Could not list the other API containers and the worker, so they were not checked."
    return 1
  fi
  for service in ${slots//,/ } worker; do
    [[ "${service}" != "api-1" ]] || continue
    if ! grep -qx -- "${service}" <<< "${services}"; then
      warn "The Compose files start no ${service}. Compare BREEZE_API_SLOTS (${slots}) and COMPOSE_PROFILES in ${ENV_FILE} with the notes in ${MULTI_API_OVERRIDE}."
      return 1
    fi
    log "Waiting for ${service} container health..."
    status=""
    for _ in $(seq 1 90); do
      id="$(compose ps -q "${service}" 2>/dev/null || true)"
      status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "${id:-${service}}" 2>/dev/null || true)"
      [[ "${status}" != "healthy" ]] || break
      sleep 2
    done
    if [[ "${status}" != "healthy" ]]; then
      warn "${service} did not report healthy within the wait window. Inspect it with: $(compose_command_for_display) logs --tail 80 ${service}"
      return 1
    fi
  done
  log "${C_OK}Every API container and the worker are healthy.${C_RESET}"
}

handle_bootstrap_cleanup_prewrite_failure() {
  local backup="$1"

  if rm -f "${backup}"; then
    log "Removed temporary backup ${backup}; ${ENV_FILE} was left unchanged."
  else
    warn "Could not remove temporary backup ${backup}; it may contain bootstrap admin credentials."
  fi
  warn "Edit ${ENV_FILE} manually and clear BREEZE_BOOTSTRAP_ADMIN_EMAIL, BREEZE_BOOTSTRAP_ADMIN_PASSWORD, and BREEZE_BOOTSTRAP_ADMIN_NAME after first login."
}

scrub_bootstrap_env() {
  local backup tmp

  section "Bootstrap Cleanup"

  backup="$(backup_path_for "${ENV_FILE}")"
  if ! cp "${ENV_FILE}" "${backup}"; then
    fail "Failed to back up ${ENV_FILE} before bootstrap cleanup."
  fi
  # Must be guarded: scrub_bootstrap_env runs under `if start_stack; then`, which
  # disables errexit, so a bare chmod failure would leave this secrets-bearing
  # backup world/group-readable while printing a "Backed up..." success line.
  if ! chmod 600 "${backup}"; then
    fail "Failed to secure permissions on ${backup}; it contains secrets. Remove it manually."
  fi
  log "Backed up ${ENV_FILE} to ${backup} before bootstrap cleanup."

  tmp="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"
  if ! write_bootstrap_scrubbed_env_file "${ENV_FILE}" "${tmp}"; then
    rm -f "${tmp}"
    handle_bootstrap_cleanup_prewrite_failure "${backup}"
    fail "Failed to create bootstrap cleanup candidate for ${ENV_FILE}."
  fi

  if ! validate_env_rewrite_candidate "${tmp}" "${ENV_FILE}" "bootstrap-scrub"; then
    rm -f "${tmp}"
    handle_bootstrap_cleanup_prewrite_failure "${backup}"
    fail "Bootstrap cleanup candidate failed integrity checks; existing ${ENV_FILE} was left unchanged."
  fi

  if ! mv "${tmp}" "${ENV_FILE}"; then
    rm -f "${tmp}"
    warn "Leaving backup at ${backup}; it may contain bootstrap admin credentials."
    fail "Failed to replace ${ENV_FILE} with verified bootstrap cleanup candidate."
  fi
  if ! chmod 600 "${ENV_FILE}"; then
    warn "Leaving backup at ${backup}; it may contain bootstrap admin credentials."
    fail "Failed to set secure permissions on ${ENV_FILE}."
  fi
  BOOTSTRAP_SCRUBBED="true"
  log "Removed bootstrap admin values from ${ENV_FILE}."

  if [[ "${STACK_STARTED}" == "true" ]]; then
    if ask_yes_no "Recreate the API container now so bootstrap values are removed from its environment?" "yes"; then
      # With several API containers all of them and the worker hold the values.
      # shellcheck disable=SC2046 # no word, not an empty one
      if ! compose up -d $(lists_multi_api_override || echo api); then
        warn "Leaving backup at ${backup}; it may contain bootstrap admin credentials."
        fail "Failed to recreate the API container after bootstrap cleanup."
      fi
      if dry_run_enabled; then
        dry_run_log "Would recreate the API container without bootstrap env values."
      else
        log "${C_OK}API container updated without bootstrap env values.${C_RESET}"
      fi
    else
      warn "Bootstrap values are removed from ${ENV_FILE}, but the running API container may still have its old environment until it is recreated."
    fi
  fi

  if rm -f "${backup}"; then
    log "Removed temporary backup ${backup}."
  else
    warn "Could not remove temporary backup ${backup}; it may contain bootstrap admin credentials."
  fi
}

start_stack() {
  local pull="pull"

  section "Start Breeze"

  if ! ask_yes_no "Pull Breeze and dependency images now?" "yes"; then
    log "Skipping docker compose pull."
    pull=""
  elif ! compose_breeze pull; then
    # Non-fatal: any images already present locally may still let `up` succeed.
    # But surface it — start_stack runs under `if start_stack; then`, which
    # disables set -e, so a swallowed failure would otherwise be invisible.
    warn "docker compose pull failed (network, registry, or auth). Will still try to start with images already present locally."
  fi

  if ! ask_yes_no "Start Breeze with docker compose up -d?" "yes"; then
    log "Skipping docker compose up -d."
    print_manual_start_commands
    print_bootstrap_cleanup_reminder
    return 1
  fi

  place_release_manifest_pair_in_binaries_volume
  if ! start_containers ${pull:+pull}; then
    warn "docker compose up -d failed; the stack did not start."
    print_manual_start_commands
    print_bootstrap_cleanup_reminder
    return 1
  fi
  STACK_STARTED="true"
  if dry_run_enabled; then
    dry_run_log "Simulating a started stack so the guided admin and boot-start prompts can be reviewed."
  fi
  if ! wait_for_api_health; then
    warn "Skipping guided admin sign-in and bootstrap cleanup because the API did not become healthy."
    warn "Keep the bootstrap admin values in ${ENV_FILE} until you can sign in and finish first setup."
    warn "After fixing startup, rerun setup or manually clear BREEZE_BOOTSTRAP_ADMIN_* after first login."
    return 1
  fi

  local app_url
  app_url="$(get_env_value "PUBLIC_APP_URL")"

  section "Create Admin Account"
  log "Open: ${app_url}"
  print_bootstrap_credentials_for_signin
  log ""
  log "After signing in, finish the initial admin setup in Breeze."
  log "This script will then remove BREEZE_BOOTSTRAP_ADMIN_EMAIL, BREEZE_BOOTSTRAP_ADMIN_PASSWORD, and BREEZE_BOOTSTRAP_ADMIN_NAME from ${ENV_FILE}."

  if ask_yes_no "Have you signed in successfully and finished the initial setup?" "no"; then
    scrub_bootstrap_env
  else
    warn "Leaving bootstrap values in ${ENV_FILE} so you can complete first login."
    warn "Rerun this script after setup or manually clear BREEZE_BOOTSTRAP_ADMIN_* once the admin account is ready."
  fi
}

# --- --upgrade (#7024) --------------------------------------------------------
# A guided install at/above SIGNED_IMAGE_INVENTORY_MIN_VERSION pins the four
# first-party images by digest, so `docker compose pull` only re-fetches the
# release it already runs, and bumping BREEZE_VERSION by hand leaves the old
# digests running while BREEZE_VERSION claims the new release. --upgrade is
# the one supported way to move: it resolves the target's digests through the
# SAME fail-closed path as a fresh install (configure_signed_release_image_refs
# -> scripts/release/verify-release-images.sh) and writes them together with
# BREEZE_VERSION, or writes nothing.

UPGRADE_IMAGE_REF_KEYS=(
  BREEZE_API_IMAGE_REF
  BREEZE_WEB_IMAGE_REF
  BREEZE_PORTAL_IMAGE_REF
  BREEZE_BINARIES_IMAGE_REF
)

is_exact_release_version() {
  [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]
}

resolve_upgrade_target_version() {
  local target="${UPGRADE_TARGET_VERSION:-${SELECTED_BREEZE_VERSION}}"

  if [[ -z "${target}" ]]; then
    # Runs inside $(...): print nothing to stdout except the version.
    target="$(fetch_latest_github_release_version)" \
      || fail "Could not look up the latest Breeze release. Pass the target explicitly: --upgrade <version>."
  fi
  printf '%s' "${target#v}"
}

# The verifier that is already installed is preferred: it is the code the
# operator accepted at install time. It is only fetched (pinned to the TARGET
# release tag, exactly as a fresh install fetches it) when it is missing or
# --download asks for a fresh copy.
ensure_upgrade_verifier() {
  if [[ -f "${RELEASE_IMAGE_VERIFIER_FILE}" && "${DOWNLOAD_MODE}" != "always" ]]; then
    log "Using installed verifier ${RELEASE_IMAGE_VERIFIER_FILE}."
    return
  fi
  if [[ "${DOWNLOAD_MODE}" == "never" ]]; then
    fail "Missing ${RELEASE_IMAGE_VERIFIER_FILE}; rerun without --no-download so --upgrade can fetch it."
  fi
  resolve_template_remote_base
  download_template "scripts/release/verify-release-images.sh"
}

print_upgrade_compose_reminder() {
  local target="$1" repo
  repo="$(github_repo_for_release_lookup)"

  subsection "Compose File"
  log "--upgrade does not change ${COMPOSE_FILE}. Releases can add services, volumes, or"
  log "required variables, so compare it with the v${target} templates before starting:"
  log "  https://raw.githubusercontent.com/${repo}/v${target}/docker-compose.yml"
  log "  https://raw.githubusercontent.com/${repo}/v${target}/.env.example"
  log "Release notes: https://github.com/${repo}/releases/tag/v${target}"
  [[ ! "$(get_env_value REDIS_IMAGE_REF)" =~ ^((index\.)?docker\.io/)?(library/)?redis[:@] ]] \
    || warn "REDIS_IMAGE_REF is a Redis image; a Compose file with Valkey stops the redis service. See UPGRADING.md (Valkey replaces Redis)."
}

# Writes BREEZE_VERSION + the four digests on a staged copy of .env and only
# swaps it in once the signed inventory verified and every ref was written, so
# a failed verification leaves the original .env byte-for-byte unchanged.
stage_upgraded_env() {
  local target="$1" real_env="${ENV_FILE}"

  UPGRADE_STAGED_ENV="$(mktemp "${real_env}.upgrade.XXXXXX")"
  cp "${real_env}" "${UPGRADE_STAGED_ENV}" || fail "Failed to stage a copy of ${real_env}."
  chmod 600 "${UPGRADE_STAGED_ENV}" || fail "Failed to secure permissions on ${UPGRADE_STAGED_ENV}."

  ENV_FILE="${UPGRADE_STAGED_ENV}"
  configure_release_manifest_trust_root
  set_env_value "BREEZE_VERSION" "${target}"
  configure_signed_release_image_refs
  # Settings a newer release generates on install; an older .env gets them here.
  ensure_redis_metrics_password
  # The signed inventory verified: now fetch and check the files that come with it.
  ENV_FILE="${real_env}"
  stage_multi_api_files
  check_staged_multi_api_files
  check_multi_api_proxy_file
  if [[ "${NO_UP}" == "true" ]]; then
    check_staged_compose_files "${UPGRADE_STAGED_ENV}"
  else
    check_staged_compose_files "${UPGRADE_STAGED_ENV}" pull
  fi

  backup_file "${ENV_FILE}"
  local staged="${UPGRADE_STAGED_ENV}"
  if ! mv "${staged}" "${ENV_FILE}"; then
    # Keep the verified copy for the operator: on_exit deletes UPGRADE_STAGED_ENV.
    UPGRADE_STAGED_ENV=""
    fail "Failed to replace ${ENV_FILE}; it is unchanged. The verified upgraded copy is kept at ${staged}."
  fi
  UPGRADE_STAGED_ENV=""
  chmod 600 "${ENV_FILE}" || fail "Failed to set secure permissions on ${ENV_FILE}."
  # .env now pins the target release, so its verified pair may replace the kept one.
  commit_release_manifest_pair
}

run_upgrade() {
  local current target key
  local -a previous_refs=()

  section "Upgrade Breeze"
  require_command curl
  require_command awk
  require_command openssl
  if [[ "${NO_UP}" != "true" ]] && ! dry_run_enabled; then
    require_command docker
    docker compose version >/dev/null 2>&1 \
      || fail "Docker Compose v2 plugin is required. Install Docker Engine/Desktop with the compose plugin."
  fi

  [[ -f "${ENV_FILE}" ]] \
    || fail "Missing ${ENV_FILE}. --upgrade updates an existing install; run this script without --upgrade to install."
  [[ -f "${COMPOSE_FILE}" ]] \
    || fail "Missing ${COMPOSE_FILE}. Run --upgrade from (or --work-dir to) the directory that holds your install."
  FETCHES_MULTI_API_FILES="true"
  use_install_compose_files

  current="$(get_env_value "BREEZE_VERSION")"
  current="${current#v}"
  is_exact_release_version "${current}" \
    || fail "BREEZE_VERSION in ${ENV_FILE} is '${current}', not an exact release version. Set it to the release you are running (for example 0.115.0) and retry."

  target="$(resolve_upgrade_target_version)"
  is_exact_release_version "${target}" \
    || fail "Upgrade target '${target}' is not an exact release version (for example 0.116.0)."
  release_has_signed_image_inventory "${target}" \
    || fail "--upgrade only targets releases with a signed image inventory (${SIGNED_IMAGE_INVENTORY_MIN_VERSION} or later); v${target} has none. Release signatures only cover the server container images from ${SIGNED_IMAGE_INVENTORY_MIN_VERSION} on, and --upgrade never pulls an image it cannot verify."

  log "Current release (BREEZE_VERSION): ${current}"
  log "Target release:                   ${target}"
  if [[ "${target}" == "${current}" ]]; then
    log "Already on ${target}: re-verifying its signed inventory and re-pinning the image digests."
    log "This also repairs an install whose BREEZE_VERSION was edited by hand without new digests."
  elif ! version_at_least "${target}" "${current}"; then
    if [[ "${ALLOW_DOWNGRADE}" != "true" ]]; then
      fail "Refusing to downgrade from ${current} to ${target}. Database migrations are forward-only; restore the matching database backup first, then rerun with --allow-downgrade."
    fi
    warn "Downgrading from ${current} to ${target} (--allow-downgrade). The database must already match ${target}."
  fi

  if ! ask_yes_no "Resolve signed images for ${target} and update ${ENV_FILE}?" "yes"; then
    log "Upgrade cancelled; ${ENV_FILE} was not changed."
    return 1
  fi

  for key in "${UPGRADE_IMAGE_REF_KEYS[@]}"; do
    previous_refs+=("$(get_env_value "${key}")")
  done

  SELECTED_BREEZE_VERSION="${target}"
  ensure_upgrade_verifier
  stage_upgraded_env "${target}"
  install_staged_multi_api_files

  subsection "Updated ${ENV_FILE}"
  log "BREEZE_VERSION: ${current} -> ${target}"
  local i
  for i in "${!UPGRADE_IMAGE_REF_KEYS[@]}"; do
    key="${UPGRADE_IMAGE_REF_KEYS[i]}"
    log "${key}:"
    log "  was ${previous_refs[i]:-<unset>}"
    log "  now $(get_env_value "${key}")"
  done

  print_upgrade_compose_reminder "${target}"

  if [[ "${NO_UP}" == "true" ]]; then
    log ""
    log "Apply the upgrade when ready:"
    log "  $(compose_command_for_display) pull"
    print_release_manifest_pair_place_command
    log "  $(compose_command_for_display) up -d"
    return
  fi

  section "Restart Breeze"
  if ! ask_yes_no "Pull the verified ${target} images and restart Breeze now?" "yes"; then
    log "Not restarting. Apply the upgrade with:"
    log "  $(compose_command_for_display) pull"
    print_release_manifest_pair_place_command
    log "  $(compose_command_for_display) up -d"
    return
  fi
  compose_breeze pull \
    || fail "docker compose pull failed; ${ENV_FILE} now pins ${target}. Fix registry access, then run: $(compose_command_for_display) pull && $(release_manifest_pair_place_command_for_display " && ") && $(compose_command_for_display) up -d"
  place_release_manifest_pair_in_binaries_volume
  start_containers pull \
    || fail "docker compose up -d failed. Inspect with: $(compose_command_for_display) logs api"
  if ! wait_for_api_health; then
    warn "Breeze ${target} did not report healthy. The previous .env is in the backup listed above."
    return 1
  fi
  log ""
  log "${C_OK}Breeze upgraded to ${target}.${C_RESET}"
}

on_exit() {
  local exit_status=$?
  # Remove any leftover atomic-write temp files. Each writer mktemp's
  # "<file>.tmp.XXXXXX" and rm's/mv's it on its own success/handled-failure
  # paths, but a signal or a set -e abort between mktemp and that cleanup would
  # strand one — and the .env temps can hold secrets. Globs stay literal (and
  # rm -f no-ops) when nothing matches; each is guarded on a non-empty base.
  [[ -n "${ENV_FILE:-}" ]] && rm -f "${ENV_FILE}".tmp.* 2>/dev/null
  [[ -n "${COMPOSE_FILE:-}" ]] && rm -f "${COMPOSE_FILE}".tmp.* 2>/dev/null
  [[ -n "${PROXY_GUIDE_FILE:-}" ]] && rm -f "${PROXY_GUIDE_FILE}".tmp.* 2>/dev/null
  [[ -n "${RELEASE_VERIFY_TMP:-}" ]] && rm -rf "${RELEASE_VERIFY_TMP}" 2>/dev/null
  [[ -n "${PENDING_MANIFEST_PAIR_DIR:-}" ]] && rm -rf "${PENDING_MANIFEST_PAIR_DIR}" 2>/dev/null
  [[ -n "${RELEASE_MANIFEST_PAIR_DIR:-}" ]] && rm -rf "${RELEASE_MANIFEST_PAIR_DIR}".tmp.* 2>/dev/null
  # A --upgrade that failed before its swap leaves a staged .env copy (and, if
  # it died mid-write, that copy's own set_env_value temps). ENV_FILE may still
  # point at the staged copy, so the .env temp glob above already covered it.
  [[ -n "${MULTI_API_STAGE_DIR:-}" ]] && rm -rf "${MULTI_API_STAGE_DIR}" 2>/dev/null
  if [[ -n "${UPGRADE_STAGED_ENV:-}" ]]; then
    rm -f "${UPGRADE_STAGED_ENV}" "${UPGRADE_STAGED_ENV}".tmp.* 2>/dev/null
  fi
  if [[ "${STACK_STARTED}" == "true" && "${BOOTSTRAP_SCRUBBED}" != "true" ]]; then
    warn "Bootstrap admin values may still be present in ${ENV_FILE}. Remove BREEZE_BOOTSTRAP_ADMIN_* after first login."
  fi
  return "${exit_status}"
}
trap on_exit EXIT

main() {
  section "Breeze Guided Setup"
  log "Working directory: ${WORK_DIR}"
  log "Environment file: ${ENV_FILE}"

  if [[ -n "${RENDER_SYSTEMD_DIR}" ]]; then
    use_install_compose_files
    render_systemd_artifacts "${RENDER_SYSTEMD_DIR}"
    return
  fi

  if [[ "${INSTALL_SYSTEMD_ONLY}" == "true" ]]; then
    install_systemd_only
    return
  fi

  if [[ "${UPGRADE_MODE}" == "true" ]]; then
    run_upgrade
    return
  fi

  check_prerequisites
  FETCHES_MULTI_API_FILES="true"
  use_install_compose_files
  select_breeze_version
  resolve_template_remote_base
  # Before a download replaces the file.
  ! uses_local_storage || INSTALLED_STORAGE_MODE="local"
  prepare_templates
  stage_multi_api_files
  # Before .env changes. A first install has no Caddyfile yet; validate_compose_config
  # checks the one it gets, and the fetched files.
  [[ ! -f "${CADDYFILE_FILE}" ]] || check_multi_api_proxy_file
  ensure_m365_jwk_secret_placeholder
  prepare_env_file
  preserve_existing_compose_project_name
  materialize_env_from_example
  configure_setup_choices
  apply_proxy_compose_file
  ensure_packaged_caddy_assets
  apply_storage_compose_file
  check_existing_installation_conflicts
  check_proxy_port_conflicts
  configure_core_env
  configure_optional_env
  materialize_env_from_example
  validate_compose_config

  if [[ "${NO_UP}" == "true" ]]; then
    print_generated_config_summary
    print_manual_start_commands
    print_bootstrap_cleanup_reminder
    return
  fi

  if ! confirm_start_after_generation; then
    return
  fi

  if start_stack; then
    configure_boot_start
    log ""
    log "${C_OK}Guided setup complete.${C_RESET}"
    print_upgrade_hint
  else
    log ""
    log "${C_OK}Generated setup files are ready.${C_RESET}"
  fi
}

if [[ "${BREEZE_GUIDED_SETUP_LIBRARY_ONLY:-false}" != "true" ]]; then
  main "$@"
fi
