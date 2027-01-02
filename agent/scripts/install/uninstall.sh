#!/usr/bin/env bash
set -euo pipefail

AGENT_BINARY="/usr/local/bin/breeze-agent"
AGENT_BINARY_TRUSTED="/Library/Breeze/bin/breeze-agent"
WATCHDOG_BINARY="/usr/local/bin/breeze-watchdog"
BACKUP_BINARY="/usr/local/bin/breeze-backup"
ISOLATION_RECOVERY_ROOT="/usr/local/lib/breeze"
ISOLATION_DATA_DIR="/var/lib/breeze"

fatal() {
  echo "Error: $*" >&2
  exit 1
}

warn() {
  echo "Warning: $*" >&2
}

require_root() {
  if [[ "$(id -u)" -ne 0 ]]; then
    fatal "must run as root (sudo $0)"
  fi
}

# Package-owned macOS teardown. Embedded in Go; copied into download scripts.
# BEGIN BREEZE MACOS UNINSTALL FUNCTIONS
breeze_bootout() {
  target="$1"
  command -v launchctl >/dev/null 2>&1 || return 1
  if launchctl bootout "$target" 2>/dev/null; then
    return 0
  fi
  # An absent job is already stopped; a job that remains loaded is a failure.
  status=0
  launchctl print "$target" >/dev/null 2>&1 || status=$?
  # launchctl uses 113 (service not found) for an absent service target.
  if [ "$status" -ne 113 ]; then
    echo "Error: could not confirm $target stopped (launchctl status $status)" >&2
    return 1
  fi
}

breeze_stop_watchdog() {
  breeze_bootout system/com.breeze.watchdog
}

breeze_stop_helpers() {
  # Include fast-user-switched sessions, not just the foreground console user.
  sessions="$(ps -axo pid=,uid=,comm=)" || return 1
  uids="$(printf '%s\n' "$sessions" | awk '$1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ && $2 >= 500 && $NF ~ /(^|\/)loginwindow$/ {print $2}' | sort -u)"
  for uid in $uids; do
    breeze_bootout "gui/$uid/com.breeze.desktop-helper-user" || return 1
  done
  # LoginWindow is a session type, not a launchctl domain name. Address each
  # actual loginwindow process's domain, including the root login-screen session.
  pids="$(printf '%s\n' "$sessions" | awk '$1 ~ /^[0-9]+$/ && $1 > 0 && $2 ~ /^[0-9]+$/ && $NF ~ /(^|\/)loginwindow$/ {print $1}' | sort -u)"
  for pid in $pids; do
    breeze_bootout "pid/$pid/com.breeze.desktop-helper-loginwindow" || return 1
  done
}

# Callers stop every job and remove the live agent binary first. This removes
# every Breeze binary from BOTH install directories: an agent relocated to
# /Library/Breeze/bin can still leave a pre-relocation copy in /usr/local/bin.
# Logs in /Library/Logs/Breeze are kept on purpose (they record the uninstall).
breeze_remove_auxiliary() {
  rm -f /Library/LaunchDaemons/com.breeze.watchdog.plist \
    /Library/LaunchAgents/com.breeze.desktop-helper-user.plist \
    /Library/LaunchAgents/com.breeze.desktop-helper-loginwindow.plist \
    /usr/local/bin/breeze-agent /usr/local/bin/breeze-watchdog \
    /usr/local/bin/breeze-desktop-helper /usr/local/bin/breeze-backup \
    /Library/Breeze/bin/breeze-agent /Library/Breeze/bin/breeze-watchdog \
    /Library/Breeze/bin/breeze-desktop-helper /Library/Breeze/bin/breeze-backup \
    /Library/Breeze/pkg-staging/breeze-agent \
    /Library/Breeze/pkg-staging/breeze-watchdog \
    /Library/Breeze/pkg-staging/breeze-backup \
    "/Library/Application Support/Breeze/agent.sock" || return 1
  # Remove the tree only while empty: anything else in it is not ours to delete.
  rmdir /Library/Breeze/pkg-staging /Library/Breeze/bin /Library/Breeze 2>/dev/null || true
  if [ -d /Library/Breeze ]; then
    echo "Note: left /Library/Breeze in place because it is not empty" >&2
  fi
  # self_uninstall disables the agent label so a reboot mid-teardown cannot
  # restart it. With the plists gone that is no longer needed, and a label left
  # disabled makes the next install's bootstrap fail with EIO 5 (#7831).
  # POSIX sh has no `local`: prefixed names keep these out of callers' way.
  for _breeze_label in com.breeze.agent com.breeze.watchdog; do
    _breeze_out="$(launchctl enable "system/$_breeze_label" 2>&1)" ||
      echo "Warning: could not clear the launchd disable for $_breeze_label ($_breeze_out); the .pkg and 'breeze-agent service install' re-enable it" >&2
  done
  # Only forget this package's receipt; configuration and logs retain their policy.
  receipts="$(pkgutil --pkgs)" || return 1
  # Consume all input: grep -q can SIGPIPE printf under Bash pipefail.
  if printf '%s\n' "$receipts" | grep -Fx com.breeze.agent >/dev/null; then
    pkgutil --forget com.breeze.agent || return 1
  fi
}
# END BREEZE MACOS UNINSTALL FUNCTIONS

uninstall_macos() {
  echo "Uninstalling Breeze Agent for macOS..."
  breeze_stop_watchdog || return 1
  breeze_stop_helpers || return 1
  breeze_bootout system/com.breeze.agent || return 1
  rm -f /Library/LaunchDaemons/com.breeze.agent.plist "$AGENT_BINARY" "$AGENT_BINARY_TRUSTED" || return 1
  breeze_remove_auxiliary || return 1

  echo "Breeze Agent uninstalled."
  echo "Config at /Library/Application Support/Breeze/ was preserved."
  echo "To remove config: sudo rm -rf '/Library/Application Support/Breeze'"
  echo "Logs at /Library/Logs/Breeze/ were kept. To remove them: sudo rm -rf /Library/Logs/Breeze"
}

# Network isolation is released before anything it depends on is touched:
# removing the agent or the recovery timers first would leave this host cut off
# with nothing left to undo it. Returns non-zero when the release cannot be
# confirmed. A host that was never isolated has no journal and no table.
release_isolation_linux() {
  local data_dir="$ISOLATION_DATA_DIR"
  local journal=0 rules="absent" tables
  if [[ -e "$data_dir/isolation.json" ]]; then
    journal=1
  fi
  # A failed listing is "unknown", never "absent": only a listing that ran and
  # lacks our table proves the rules are gone.
  if command -v nft >/dev/null 2>&1; then
    if tables="$(nft list tables 2>/dev/null)"; then
      # Not grep -q: it can SIGPIPE printf under pipefail.
      if printf '%s\n' "$tables" | grep -Fx 'table inet breeze_isolation' >/dev/null; then
        rules="present"
      fi
    else
      rules="unknown"
    fi
  fi
  # No journal: no build that isolates has run here, so nothing is ours to
  # release, even when the engine cannot be asked (a kernel without nf_tables).
  if [[ "$journal" -eq 0 && "$rules" != "present" ]]; then
    return 0
  fi
  if [[ -x "$AGENT_BINARY" ]] && "$AGENT_BINARY" containment release-all --reason uninstall; then
    return 0
  fi
  # A broken agent must not block this: the recovery binary is installed
  # separately for exactly that case.
  local recovery
  for recovery in "$ISOLATION_RECOVERY_ROOT"/isolation-recovery/*/breeze-isolation-recovery; do
    if [[ -x "$recovery" ]] && "$recovery" release-all --data-dir "$data_dir" --reason uninstall; then
      return 0
    fi
  done
  # Nothing could run. A journal alone is harmless once the rules are observably
  # gone (a half-removed install); rules still in place, or an engine that cannot
  # be asked, are not.
  if [[ "$rules" == "absent" ]] && command -v nft >/dev/null 2>&1; then
    warn "no agent or recovery binary to record the release; no isolation rules are installed"
    return 0
  fi
  return 1
}

uninstall_linux() {
  local agent_service="/etc/systemd/system/breeze-agent.service"
  local watchdog_service="/etc/systemd/system/breeze-watchdog.service"
  local user_service="/etc/systemd/user/breeze-agent-user.service"
  local user_service_wants="/etc/systemd/user/graphical-session.target.wants/breeze-agent-user.service"
  local legacy_user_service="/usr/lib/systemd/user/breeze-agent-user.service"
  local xdg_autostart="/etc/xdg/autostart/breeze-agent-user.desktop"
  local ipc_dir="/var/run/breeze"

  echo "Uninstalling Breeze Agent for Linux..."

  release_isolation_linux || fatal "network isolation could not be released; nothing was removed. Release it from the console or with: sudo breeze-agent containment release --force"

  if command -v systemctl >/dev/null 2>&1; then
    systemctl stop breeze-isolation-poll.timer 2>/dev/null || true
    systemctl disable breeze-isolation-poll.timer breeze-isolation.service 2>/dev/null || true
    if systemctl is-active --quiet breeze-agent 2>/dev/null; then
      systemctl stop breeze-agent
      echo "Service stopped."
    fi
    if systemctl is-enabled --quiet breeze-agent 2>/dev/null; then
      systemctl disable breeze-agent
    fi
    if systemctl is-active --quiet breeze-watchdog 2>/dev/null; then
      systemctl stop breeze-watchdog
      echo "Watchdog service stopped."
    fi
    if systemctl is-enabled --quiet breeze-watchdog 2>/dev/null; then
      systemctl disable breeze-watchdog
    fi
  else
    warn "systemctl not found; skipping service stop and disable"
  fi

  rm -f "$agent_service"
  rm -f "$watchdog_service"
  rm -f "$user_service_wants" "$user_service" "$legacy_user_service"
  rm -f "$xdg_autostart"
  rm -f "$AGENT_BINARY"
  rm -f "$WATCHDOG_BINARY"
  rm -f "$BACKUP_BINARY"
  rm -f /etc/systemd/system/breeze-isolation.service \
    /etc/systemd/system/breeze-isolation-poll.service \
    /etc/systemd/system/breeze-isolation-poll.timer
  rm -rf "$ISOLATION_RECOVERY_ROOT/isolation-recovery"
  rmdir "$ISOLATION_RECOVERY_ROOT" 2>/dev/null || true
  rmdir "$ipc_dir" 2>/dev/null || true

  if command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload
  fi

  echo "Breeze Agent uninstalled."
  echo "Config at /etc/breeze/ was preserved."
  echo "To remove config: sudo rm -rf /etc/breeze"
}

require_root

uname_s="$(uname -s)"
case "$uname_s" in
  Darwin*) uninstall_macos ;;
  Linux*) uninstall_linux ;;
  *) fatal "unsupported operating system: $uname_s. Only Linux and macOS are supported by this uninstaller." ;;
esac
