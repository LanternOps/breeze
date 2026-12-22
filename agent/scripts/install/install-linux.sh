#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BINARY="/usr/local/bin/breeze-agent"
WATCHDOG_BINARY="/usr/local/bin/breeze-watchdog"
BACKUP_BINARY="/usr/local/bin/breeze-backup"
SERVICE_SRC="$SCRIPT_DIR/../../service/systemd/breeze-agent.service"
SERVICE_DST="/etc/systemd/system/breeze-agent.service"
CONFIG_DIR="/etc/breeze"
DATA_DIR="/var/lib/breeze"
LOG_DIR="/var/log/breeze"
RECOVERY_ROOT="/usr/local/lib/breeze"

if [ "$(id -u)" -ne 0 ]; then
    echo "Error: must run as root (sudo $0)" >&2
    exit 1
fi

echo "Installing Breeze Agent..."

# Whether the agent is RUNNING is sampled before anything changes: this script
# decides at the end whether to (re)start it. Asking after a stop only ever
# reports the state the stop produced — that inversion stranded a remote host
# in #5252 (the installer stopped the agent, printed "Next steps: 1. Start",
# and left the box offline with no management path back in).
#
# The agent is deliberately NOT stopped here any more (#13234). Binaries are
# renamed into place, which works while the old ones are running, so the old
# agent keeps running until the `systemctl restart` at the very end. If this
# script dies anywhere in between, the host still has a running agent and a
# complete binary on disk, never a stopped service.
AGENT_WAS_RUNNING=0
if [ -f "$SERVICE_DST" ] && systemctl is-active --quiet breeze-agent; then
    AGENT_WAS_RUNNING=1
fi

# Replace installed executables without ever writing into them (#13234).
#
# `cp new /usr/local/bin/breeze-agent` opens the installed file for writing.
# While any process is executing it — a signed-in user's autostarted
# `breeze-agent user-helper`, which no service stop reaches — Linux refuses
# with ETXTBSY ("Text file busy") and `set -e` aborts the install part-way.
# Instead each new binary is copied to a temporary file in the SAME directory
# (same filesystem, so the rename is atomic) and renamed over the target. A
# running process keeps the old inode; the next start uses the new file.
#
# All binaries are staged before any is replaced, so the likely failures (a
# missing or unreadable source, a full disk) change nothing on the host.
# BEGIN BREEZE BINARY INSTALL
STAGED_BINARIES=""
STAGED_PATH=""

# Removes staged copies that were never renamed into place. Runs from the
# EXIT trap; after a successful commit the name no longer exists.
cleanup_staged_binaries() {
    for _staged in $STAGED_BINARIES; do
        rm -f "$_staged"
    done
    STAGED_BINARIES=""
}

# stage_binary SRC DST: copy SRC to a new temporary file beside DST, mode 755.
# Sets STAGED_PATH. Every step is checked by hand: a caller's `if !` turns
# errexit off inside the function.
stage_binary() {
    _src="$1"
    _dst="$2"
    STAGED_PATH=""
    if ! _tmp="$(mktemp "$(dirname "$_dst")/.$(basename "$_dst").XXXXXX")"; then
        echo "Error: could not create a temporary file beside $_dst" >&2
        return 1
    fi
    STAGED_BINARIES="$STAGED_BINARIES $_tmp"
    if ! cp "$_src" "$_tmp" || ! chmod 755 "$_tmp"; then
        rm -f "$_tmp"
        echo "Error: could not stage $_src for $_dst" >&2
        return 1
    fi
    STAGED_PATH="$_tmp"
}

# commit_staged_binary TMP DST: rename the staged copy over DST.
commit_staged_binary() {
    _tmp="$1"
    _dst="$2"
    if ! mv -f "$_tmp" "$_dst"; then
        echo "Error: could not move the new binary into place at $_dst" >&2
        return 1
    fi
    # The temporary file was created in the target's own directory, so it
    # already carries that directory's default SELinux type; restore the
    # path's context anyway, as the server-generated installer does. A no-op
    # where SELinux tooling is absent or disabled.
    if command -v restorecon >/dev/null 2>&1 && command -v selinuxenabled >/dev/null 2>&1 && selinuxenabled; then
        restorecon "$_dst" || echo "Warning: restorecon failed for $_dst; check its SELinux context" >&2
    fi
}
# END BREEZE BINARY INSTALL

trap cleanup_staged_binaries EXIT
# Make an interrupt run the EXIT trap too, so no staged copy is left behind.
trap 'exit 130' INT
trap 'exit 143' TERM

# Create directories
mkdir -p "$CONFIG_DIR" "$DATA_DIR" "$LOG_DIR"
chmod 700 "$CONFIG_DIR"
chmod 755 "$DATA_DIR" "$LOG_DIR"

# Locate the binaries to install.
if [ -f bin/breeze-agent ]; then
    AGENT_SRC="bin/breeze-agent"
elif [ -f breeze-agent ]; then
    AGENT_SRC="breeze-agent"
else
    echo "Error: breeze-agent binary not found. Run 'make build' first." >&2
    exit 1
fi

WATCHDOG_SRC=""
if [ -f "bin/breeze-watchdog" ]; then
    WATCHDOG_SRC="bin/breeze-watchdog"
elif [ -f "breeze-watchdog" ]; then
    WATCHDOG_SRC="breeze-watchdog"
elif [ ! -f "$WATCHDOG_BINARY" ]; then
    # Nothing bundled and nothing installed: say so instead of finishing
    # silently. The enrolled agent installs the watchdog itself (#8621).
    echo "Warning: no watchdog bundled; the agent installs one after enrollment when the control plane offers a watchdog build for this platform" >&2
fi

# Backup helper. The agent spawns breeze-backup from its own directory
# (os.Executable dir), and neither the updater nor the heartbeat delivers it, so
# it MUST be on disk next to breeze-agent or every backup fails with
# "backup binary not found at /usr/local/bin/breeze-backup". The macOS .pkg and
# Windows MSI already bundle it; this shell-script install path is the Linux
# install path, so it has to install it too.
BACKUP_SRC=""
if [ -f "bin/breeze-backup" ]; then
    BACKUP_SRC="bin/breeze-backup"
elif [ -f "breeze-backup" ]; then
    BACKUP_SRC="breeze-backup"
else
    echo "Warning: breeze-backup binary not found — backups will fail with" \
         "'backup binary not found'. Run 'make build' (or 'make build-backup') first." >&2
fi

# Stage everything first; nothing on the host has changed if this fails.
if ! stage_binary "$AGENT_SRC" "$BINARY"; then
    echo "Error: nothing was changed; the existing agent keeps running." >&2
    exit 1
fi
AGENT_STAGED="$STAGED_PATH"
WATCHDOG_STAGED=""
if [ -n "$WATCHDOG_SRC" ]; then
    if ! stage_binary "$WATCHDOG_SRC" "$WATCHDOG_BINARY"; then
        echo "Error: nothing was changed; the existing agent keeps running." >&2
        exit 1
    fi
    WATCHDOG_STAGED="$STAGED_PATH"
fi
BACKUP_STAGED=""
if [ -n "$BACKUP_SRC" ]; then
    if ! stage_binary "$BACKUP_SRC" "$BACKUP_BINARY"; then
        echo "Error: nothing was changed; the existing agent keeps running." >&2
        exit 1
    fi
    BACKUP_STAGED="$STAGED_PATH"
fi

# The service unit is needed after the binaries are replaced; check it now,
# while a missing file still changes nothing.
if [ ! -f "$SERVICE_SRC" ]; then
    echo "Error: systemd unit file not found at $SERVICE_SRC; nothing was changed." >&2
    exit 1
fi

# Then rename each into place. The running agent, watchdog and any user
# helper keep their old inodes until they restart below.
if ! commit_staged_binary "$AGENT_STAGED" "$BINARY"; then
    echo "Error: the agent binary was not replaced; the existing agent keeps running." >&2
    exit 1
fi
if [ -n "$WATCHDOG_STAGED" ]; then
    echo "Installing watchdog..."
    if ! commit_staged_binary "$WATCHDOG_STAGED" "$WATCHDOG_BINARY"; then
        echo "Error: the watchdog binary was not replaced. The new agent binary is installed and the" >&2
        echo "       existing agent keeps running; re-run this installer to finish." >&2
        exit 1
    fi
fi
if [ -n "$BACKUP_STAGED" ]; then
    echo "Installing backup helper..."
    if ! commit_staged_binary "$BACKUP_STAGED" "$BACKUP_BINARY"; then
        echo "Error: the backup helper was not replaced. The new agent binary is installed and the" >&2
        echo "       existing agent keeps running; re-run this installer to finish." >&2
        exit 1
    fi
fi

# Install the network-isolation recovery binary. It runs from systemd timers when
# the agent cannot (a broken or half-upgraded agent must still release isolation),
# so it lives in its own versioned directory and an installed version is never
# replaced: a timer may be pointing at it. Link, not cp or mv: link is the
# create-exclusive step, so an existing file can never be overwritten.
# BEGIN BREEZE ISOLATION RECOVERY INSTALL
install_isolation_recovery() {
    _recovery_src="$1"
    _recovery_root="$2"
    if ! _recovery_version="$("$_recovery_src" --version)"; then
        echo "Error: $_recovery_src --version failed" >&2
        return 1
    fi
    # The version becomes a path component.
    case "$_recovery_version" in
        "" | *[!0-9A-Za-z.+-]* | .* | *..*)
            echo "Error: refusing isolation recovery version '$_recovery_version'" >&2
            return 1
            ;;
    esac
    _recovery_dir="$_recovery_root/isolation-recovery/$_recovery_version"
    _recovery_dst="$_recovery_dir/breeze-isolation-recovery"
    if [ -e "$_recovery_dst" ]; then
        echo "Isolation recovery $_recovery_version already installed; left in place."
        return 0
    fi
    # Every step is checked by hand: the caller's `if !` turns errexit off here,
    # and publishing a partial copy would leave a broken binary no one replaces.
    mkdir -p "$_recovery_dir" || return 1
    chmod 700 "$_recovery_root/isolation-recovery" "$_recovery_dir" || return 1
    _recovery_tmp="$(mktemp "$_recovery_dir/.recovery.XXXXXX")" || return 1
    if ! cp "$_recovery_src" "$_recovery_tmp" || ! chmod 700 "$_recovery_tmp"; then
        rm -f "$_recovery_tmp"
        echo "Error: could not stage isolation recovery $_recovery_version" >&2
        return 1
    fi
    if ! ln "$_recovery_tmp" "$_recovery_dst"; then
        rm -f "$_recovery_tmp"
        [ -e "$_recovery_dst" ] && return 0
        echo "Error: could not install isolation recovery $_recovery_version" >&2
        return 1
    fi
    rm -f "$_recovery_tmp"
    echo "Isolation recovery $_recovery_version installed."
}
# END BREEZE ISOLATION RECOVERY INSTALL

# A recovery problem must never stop the agent being installed: it only leaves
# this host unable to report network-isolation readiness (fail closed).
RECOVERY_SRC=""
if [ -f "bin/breeze-isolation-recovery" ]; then
    RECOVERY_SRC="bin/breeze-isolation-recovery"
elif [ -f "breeze-isolation-recovery" ]; then
    RECOVERY_SRC="./breeze-isolation-recovery"
fi
if [ -n "$RECOVERY_SRC" ]; then
    if ! install_isolation_recovery "$RECOVERY_SRC" "$RECOVERY_ROOT"; then
        echo "Warning: isolation recovery was not installed; network isolation stays unavailable on this host." >&2
    fi
fi

# (Re)install the watchdog systemd unit on EVERY install/upgrade.
#
# `breeze-watchdog service install` always rewrites the unit file (and runs
# daemon-reload + enable). Re-running it on an existing host is how unit changes
# — e.g. the RuntimeDirectory=breeze / RuntimeDirectoryPreserve=yes additions
# for #1297 — reach already-deployed watchdogs. The old "rewrite only when
# absent, else just restart" path silently skipped those edits, so an upgraded
# host kept its stale watchdog unit and stayed one reboot away from a
# 226/NAMESPACE wedge. `service install` is idempotent, so always calling it is
# safe. Since #5252 `service install` restarts the unit itself, but this script
# also runs against hosts where no NEW watchdog binary was staged above — in
# which case the OLD binary's install still only enables — so the explicit
# restart stays as the belt-and-braces path.
#
# The call is GUARDED. Since #5252 `breeze-watchdog service install` exits
# non-zero when it cannot restart the watchdog, and this script runs under
# `set -e` — so a bare call would abort the installer here, long before the
# breeze-agent restart at the bottom. When the agent was still stopped at this
# point (before #13234) that stranded the host; the old agent now keeps running
# until that restart, but the new agent must still be started. A watchdog
# problem must never block the agent.
if [ -f "/usr/local/bin/breeze-watchdog" ]; then
    echo "Registering watchdog service..."
    if ! /usr/local/bin/breeze-watchdog service install; then
        echo "Warning: watchdog service install failed — continuing so the agent is still installed and started." >&2
        echo "         Recover the watchdog with: sudo /usr/local/bin/breeze-watchdog service install" >&2
    fi
    echo "Starting watchdog service..."
    systemctl restart breeze-watchdog || true
fi

# Install systemd unit
if [ -f "$SERVICE_SRC" ]; then
    cp "$SERVICE_SRC" "$SERVICE_DST"
else
    echo "Error: systemd unit file not found at $SERVICE_SRC" >&2
    exit 1
fi
chmod 644 "$SERVICE_DST"

systemctl daemon-reload
systemctl enable breeze-agent

# Install user helper systemd user unit
USER_SERVICE_SRC="$SCRIPT_DIR/../../service/systemd/breeze-agent-user.service"
USER_SERVICE_DST="/etc/systemd/user/breeze-agent-user.service"

if [ -f "$USER_SERVICE_SRC" ]; then
    mkdir -p "$(dirname "$USER_SERVICE_DST")"
    cp "$USER_SERVICE_SRC" "$USER_SERVICE_DST"
    chmod 644 "$USER_SERVICE_DST"
    echo "User helper systemd user unit installed."
fi

# Install XDG autostart desktop file (fallback for non-systemd)
XDG_SRC="$SCRIPT_DIR/../../service/xdg/breeze-agent-user.desktop"
XDG_DST="/etc/xdg/autostart/breeze-agent-user.desktop"

if [ -f "$XDG_SRC" ]; then
    mkdir -p "$(dirname "$XDG_DST")"
    cp "$XDG_SRC" "$XDG_DST"
    chmod 644 "$XDG_DST"
    echo "XDG autostart desktop file installed."
fi

# Create breeze group for IPC socket access (idempotent)
if ! getent group breeze &>/dev/null; then
    groupadd --system breeze 2>/dev/null || true
    echo "Created 'breeze' group for IPC socket access."
fi

# Install tmpfiles.d snippet so /run/breeze is recreated on every boot.
# /run is tmpfs-backed and wiped across reboots. The breeze-agent.service and
# breeze-watchdog.service units now declare RuntimeDirectory=breeze, so systemd
# recreates /run/breeze before each ExecStart even without this snippet — that
# is the primary, self-contained fix for #1297. The snippet remains as defense-
# in-depth so /run/breeze also exists for tooling that runs before the units
# start. Runs AFTER groupadd because the snippet references the breeze group.
TMPFILES_SRC="$SCRIPT_DIR/../../service/tmpfiles.d/breeze-agent.conf"
TMPFILES_DST="/usr/lib/tmpfiles.d/breeze-agent.conf"
if [ -f "$TMPFILES_SRC" ]; then
    cp "$TMPFILES_SRC" "$TMPFILES_DST"
    chmod 644 "$TMPFILES_DST"
    if ! systemd-tmpfiles --create "$TMPFILES_DST"; then
        echo "Warning: systemd-tmpfiles --create failed; relying on RuntimeDirectory=breeze in the unit to recreate /run/breeze on next start" >&2
    fi
    echo "tmpfiles.d snippet installed (recreates /run/breeze on reboot)."
fi

# Create IPC socket directory
IPC_DIR="/var/run/breeze"
mkdir -p "$IPC_DIR"
chown root:breeze "$IPC_DIR"
chmod 770 "$IPC_DIR"

# Verify /run/breeze exists post-install. With RuntimeDirectory=breeze on both
# units this is normally redundant, but a failed mkdir/chown above (e.g. a
# read-only /run) would otherwise ship a host one reboot away from a silent
# 226/NAMESPACE wedge (#1297 / #502). Fail loudly instead of warn-and-continue.
if [ ! -d "$IPC_DIR" ]; then
    echo "Error: $IPC_DIR does not exist after install — the service will fail to start." >&2
    echo "       Check that /run is writable and re-run the installer." >&2
    exit 1
fi

# Membership of the breeze group is left to the agent: it adds an account
# only while systemd-logind reports that the account owns a graphical login
# session, and removes accounts it added once they no longer have one. SSH
# and text-console logins never qualify, so the installer adds nobody.

echo "Breeze Agent installed."
echo ""

# If the agent is already enrolled, skip the enrollment step in Next Steps.
AGENT_ENROLLED=0
if [ -f "$CONFIG_DIR/agent.yaml" ] && grep -q 'agent_id:' "$CONFIG_DIR/agent.yaml" 2>/dev/null; then
    AGENT_ENROLLED=1
fi

# Restart signed-in users' helpers onto the new binary (#13234).
#
# A desktop user's `breeze-agent user-helper` (started by the XDG autostart
# entry, or by the breeze-agent-user systemd user unit) keeps executing the
# replaced inode. Once the agent restarts it reconnects, is refused (its
# /proc/<pid>/exe now reads "... (deleted)", which matches no allowed helper
# path) and exits, so without this step the user is left with no helper until
# they next sign in. Nothing here logs anyone out, and nothing here can fail
# the install.
#
# The helpers are recorded BEFORE the agent restart (pid, user, owning unit,
# session environment) and acted on after it, so a helper that is refused and
# exits in between is still brought back.
# BEGIN BREEZE STALE USER HELPER SCAN
# stale_user_helper_pids BINARY: PIDs of `BINARY user-helper` processes still
# executing a copy of BINARY that has since been replaced on disk.
stale_user_helper_pids() {
    for _proc in /proc/[0-9]*; do
        _exe="$(readlink "$_proc/exe" 2>/dev/null)" || continue
        [ "$_exe" = "$1 (deleted)" ] || continue
        _arg1="$({ tr '\0' '\n' < "$_proc/cmdline" | sed -n 2p; } 2>/dev/null)" || continue
        [ "$_arg1" = "user-helper" ] || continue
        echo "${_proc#/proc/}"
    done
}
# END BREEZE STALE USER HELPER SCAN

# BEGIN BREEZE USER HELPER RESTART
# is_stale_helper PID: still the same stale helper (guards against the PID
# being reused, and treats a zombie, whose exe is unreadable, as gone).
is_stale_helper() {
    [ "$(readlink "/proc/$1/exe" 2>/dev/null)" = "$BINARY (deleted)" ]
}

# live_helper_on_new_binary UID: UID already has a `breeze-agent user-helper`
# running the new binary (the agent relaunched it, or a user unit restarted it).
live_helper_on_new_binary() {
    for _proc in /proc/[0-9]*; do
        [ "$(readlink "$_proc/exe" 2>/dev/null)" = "$BINARY" ] || continue
        [ "$(stat -c %u "$_proc" 2>/dev/null)" = "$1" ] || continue
        _arg1="$({ tr '\0' '\n' < "$_proc/cmdline" | sed -n 2p; } 2>/dev/null)" || continue
        [ "$_arg1" = "user-helper" ] && return 0
    done
    return 1
}

HELPER_PIDS=()
HELPER_UIDS=()
HELPER_USERS=()
HELPER_UNITS=()
HELPER_ENVS=()

# plan_user_helper_restarts: record every stale helper. HELPER_UNITS holds the
# Breeze-owned systemd user service to restart, or "" to stop the helper and
# start it again in the user's systemd manager.
plan_user_helper_restarts() {
    _pids="$(stale_user_helper_pids "$BINARY")" || _pids=""
    for _pid in $_pids; do
        _uid="$(stat -c %u "/proc/$_pid" 2>/dev/null)" || continue
        _user="$(id -nu "$_uid" 2>/dev/null)" || continue
        _cgroup="$({ sed -n 's/^0::\(.*\)$/\1/p; s/^[0-9]*:name=systemd:\(.*\)$/\1/p' "/proc/$_pid/cgroup" | head -n 1; } 2>/dev/null)" || _cgroup=""
        _unit=""
        case "$_cgroup" in
            */user@"$_uid".service/*.service)
                # Only units that exist to run the helper: the shipped unit, a
                # unit this script started earlier, or the one
                # systemd-xdg-autostart-generator made from the autostart entry.
                # Never a session or compositor service that happens to hold it.
                case "${_cgroup##*/}" in
                    breeze-agent-user.service | breeze-agent-user-relaunch-*.service | app-*breeze*agent*user*@autostart.service)
                        _unit="${_cgroup##*/}"
                        ;;
                esac
                ;;
        esac
        # The same variables, and the same filter, as the agent's relaunch
        # (#13367): first occurrence only; no empty, over-long (>1024) or
        # control-character values.
        _env=""
        _seen=" "
        while IFS= read -r _kv; do
            _key="${_kv%%=*}"
            _val="${_kv#*=}"
            case "$_key" in
                DISPLAY | WAYLAND_DISPLAY | XAUTHORITY | DBUS_SESSION_BUS_ADDRESS | XDG_SESSION_TYPE | XDG_CURRENT_DESKTOP | XDG_SESSION_ID) ;;
                *) continue ;;
            esac
            [ "$_kv" != "$_key" ] && [ -n "$_val" ] && [ "${#_val}" -le 1024 ] || continue
            case "$_val" in *[[:cntrl:]]*) continue ;; esac
            case "$_seen" in *" $_key "*) continue ;; esac
            _seen="$_seen$_key "
            _env="$_env$_kv"$'\n'
        done < <({ tr '\0' '\n' < "/proc/$_pid/environ"; } 2>/dev/null)
        HELPER_PIDS+=("$_pid")
        HELPER_UIDS+=("$_uid")
        HELPER_USERS+=("$_user")
        HELPER_UNITS+=("$_unit")
        HELPER_ENVS+=("$_env")
    done
}

# restart_user_helper INDEX: move one recorded helper onto the new binary.
#  - Owned by a Breeze user unit: restart that unit, the mechanism that
#    already manages it.
#  - Otherwise (a desktop's own autostart scope): stop it if it is still
#    running and start the new binary in the same user's systemd manager, the
#    way the agent launches Linux desktop helpers, with the old helper's display
#    and session bus so notifications and prompts keep working. It returns to
#    its usual autostart at the next sign-in.
#  - No reachable user manager: leave it and say so.
RESTARTED_HELPER_UNITS=""
restart_user_helper() {
    _pid="${HELPER_PIDS[$1]}"
    _uid="${HELPER_UIDS[$1]}"
    _user="${HELPER_USERS[$1]}"
    _unit="${HELPER_UNITS[$1]}"
    _env="${HELPER_ENVS[$1]}"

    if [ -n "$_unit" ]; then
        case " $RESTARTED_HELPER_UNITS " in
            *" $_user:$_unit "*) return 0 ;;
        esac
        RESTARTED_HELPER_UNITS="$RESTARTED_HELPER_UNITS $_user:$_unit"
        if systemctl -M "$_user@" --user restart "$_unit"; then
            echo "  Restarted the user helper for $_user ($_unit) on the new version."
        else
            echo "Warning: could not restart the user helper for $_user ($_unit). It picks up the new version" >&2
            echo "         when $_user signs out and back in, or with: systemctl --user restart $_unit" >&2
        fi
        return 0
    fi

    if ! command -v systemd-run >/dev/null 2>&1 || ! systemctl -M "$_user@" --user show-environment >/dev/null 2>&1; then
        if is_stale_helper "$_pid"; then
            echo "Notice: the user helper for $_user (pid $_pid) still runs the previous version and cannot be restarted" >&2
            echo "        from here (no reachable systemd user manager). It picks up the new version when $_user" >&2
            echo "        signs out and back in." >&2
        else
            echo "Notice: the user helper for $_user stopped and cannot be started from here (no reachable systemd" >&2
            echo "        user manager). It returns when $_user signs out and back in." >&2
        fi
        return 0
    fi

    if is_stale_helper "$_pid"; then
        kill -TERM "$_pid" 2>/dev/null || true
        for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
            is_stale_helper "$_pid" || break
            sleep 0.5
        done
        if is_stale_helper "$_pid"; then
            echo "Warning: the user helper for $_user (pid $_pid) did not exit; it keeps running the previous version" >&2
            echo "         until $_user signs out and back in." >&2
            return 0
        fi
    fi

    # The agent (#13367) relaunches stale helpers at its own startup, under
    # the same unit name, and may have got here first. Do not start a second
    # helper, and do not report its existing unit as a failure.
    _relaunch_unit="breeze-agent-user-relaunch-$_pid.service"
    if live_helper_on_new_binary "$_uid"; then
        echo "  The user helper for $_user already runs the new version; not starting another."
        return 0
    fi
    if [ "$(systemctl -M "$_user@" --user show -p LoadState --value "$_relaunch_unit" 2>/dev/null)" = loaded ]; then
        echo "  The user helper for $_user was already restarted on the new version ($_relaunch_unit)."
        return 0
    fi

    _env_args=()
    while IFS= read -r _kv; do
        [ -n "$_kv" ] && _env_args+=("--setenv=$_kv")
    done <<< "$_env"
    # Same argv as the agent's relaunch (#13367). --service-type=exec:
    # systemd-run fails if the binary cannot be executed. Exit 2 is the
    # helper's permanent-refusal code (policy, platform, identity); never
    # restart it, or a refused helper loops every 10 s forever.
    if systemd-run -M "$_user@" --user --collect --quiet \
        --unit="$_relaunch_unit" --service-type=exec \
        --property=Restart=on-failure --property=RestartSec=10 \
        --property=RestartPreventExitStatus=2 \
        ${_env_args[@]+"${_env_args[@]}"} \
        -- "$BINARY" user-helper; then
        echo "  Started the user helper for $_user on the new version (unit $_relaunch_unit)."
    else
        echo "Warning: the user helper for $_user was stopped but could not be started again; it returns when" >&2
        echo "         $_user signs out and back in." >&2
    fi
}

restart_user_helpers() {
    _i=0
    while [ "$_i" -lt "${#HELPER_PIDS[@]}" ]; do
        restart_user_helper "$_i" || true
        _i=$((_i + 1))
    done
}

# END BREEZE USER HELPER RESTART

plan_user_helper_restarts || echo "Warning: could not check signed-in users' helpers; they pick up the new version at their next sign-in." >&2

# Start the agent when it was running before this install, or when the host is
# already enrolled. Deliberately AFTER the breeze group, /run/breeze and the
# tmpfiles snippet above: the agent inherits its group list and opens its IPC
# socket at startup. A fresh un-enrolled host is left stopped — there is
# nothing for it to talk to yet. `restart` stops the old agent (still running
# the previous binary until now) and starts the new one.
AGENT_START=skipped
if [ "$AGENT_WAS_RUNNING" -eq 1 ] || [ "$AGENT_ENROLLED" -eq 1 ]; then
    echo "Starting Breeze Agent service..."
    if systemctl restart breeze-agent; then
        AGENT_START=ok
        echo "Breeze Agent service started."
    else
        AGENT_START=failed
    fi
fi

if [ "$AGENT_START" = failed ]; then
    if [ "${#HELPER_PIDS[@]}" -gt 0 ]; then
        echo "Signed-in users' helpers were left alone: there is no running agent for them to connect to." >&2
    fi
    echo "ERROR: the Breeze Agent service could NOT be started on the new version." >&2
    echo "       This host is not being managed until it starts. Recover with:" >&2
    echo "         sudo systemctl start breeze-agent" >&2
    echo "         sudo journalctl -u breeze-agent -n 100 --no-pager" >&2
    exit 1
fi

# After the agent, so a restarted helper connects to the new agent.
restart_user_helpers || echo "Warning: could not restart every signed-in user's helper; the rest pick up the new version at their next sign-in." >&2

if [ "$AGENT_START" = ok ]; then
    echo ""
    echo "Helpful commands:"
    echo "  Status:  sudo systemctl status breeze-agent"
    echo "  Logs:    journalctl -u breeze-agent -f"
    [ -f "$XDG_DST" ] || echo "  User helper: systemctl --user enable breeze-agent-user (per-user)"
    exit 0
fi

echo "Next steps:"
echo "  1. Enroll:  sudo breeze-agent enroll <enrollment-key> --server https://your-server [--enrollment-secret <secret>]"
echo "  2. Start:   sudo systemctl start breeze-agent"
echo "  3. Status:  sudo systemctl status breeze-agent"
echo "  4. Logs:    journalctl -u breeze-agent -f"
[ -f "$XDG_DST" ] || echo "  5. User helper: systemctl --user enable breeze-agent-user (per-user)"
