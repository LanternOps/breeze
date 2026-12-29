# shellcheck shell=sh
# `local` is not POSIX but every shell this runs under has it: macOS /bin/sh
# (bash), bash, and dash (/bin/sh in the Linux CI job that tests this file).
# shellcheck disable=SC3043
# `test -O` is likewise outside POSIX but supported by all three.
# shellcheck disable=SC3067
#
# ensure_breeze_group: make sure the local `breeze` group — owner of the agent's
# 0660 IPC socket — exists AND carries a numeric PrimaryGroupID.
#
# This file is the single source of truth for that rule on macOS. It is used by:
#   - the daemon, on every start, and `breeze-agent service install`
#     (go:embed'ed into sessionbroker and run under /bin/sh by EnsureIPCGroup);
#   - the .pkg postinstall (installer/macos/build-pkg.sh copies it next to the
#     postinstall script, which sources it under bash `set -e`);
#   - scripts/install/install-darwin.sh (sources it under bash `set -euo pipefail`).
# Both installers also take the breeze group membership rule from the end of
# this file (add_graphical_session_users_to_breeze_group).
# Keep it POSIX sh, free of `set` changes that would leak into a sourcing
# script, and free of pipelines whose exit status matters (pipefail).
#
# #7829: a `breeze` record without a PrimaryGroupID (left by an earlier failed
# install) used to pass as "already exists" forever, so the daemon could never
# resolve the group and agent.sock stayed root:wheel. `dscl . -read <rec> <attr>`
# for a key the record lacks prints "No such key: <attr>" and still exits 0, so
# the GID has to be parsed — the exit status cannot tell "has one" from "none".
#
# Never touches a record that already has a numeric GID, and never writes when
# the record cannot be read.

# breeze_group_read prints one word describing the breeze record:
#   absent  no such record (dscl's eDSRecordNotFound)
#   <n>     its numeric PrimaryGroupID
#   nogid   the record exists but PrimaryGroupID is missing or not a number
# Any other read failure (wedged opendirectoryd, timeout, permissions) returns
# 1 with dscl's output on stderr, so a transient error is never mistaken for
# "absent" or "nogid" — which would overwrite a valid GID.
breeze_group_read() {
    local _bg_out _bg_val
    if ! _bg_out=$(dscl . -read /Groups/breeze PrimaryGroupID 2>&1); then
        case "$_bg_out" in
            *eDSRecordNotFound*)
                echo absent
                return 0
                ;;
        esac
        printf '%s\n' "$_bg_out" >&2
        return 1
    fi
    # Handles "PrimaryGroupID: 350" and dscl's folded "PrimaryGroupID:\n 350";
    # "No such key: PrimaryGroupID" (which exits 0) yields nothing. awk rather
    # than word splitting, so nothing is glob-expanded.
    _bg_val=$(printf '%s\n' "$_bg_out" | awk '
        $1 == "PrimaryGroupID:" { if (NF >= 2) print $2; else if ((getline) > 0) print $1; exit }')
    case "$_bg_val" in
        '' | *[!0-9]*) echo nogid ;;
        *) printf '%s\n' "$_bg_val" ;;
    esac
    return 0
}

# ensure_breeze_group creates the group, or repairs one without a valid GID,
# using the first GID in the local system range 350-499 no other group holds.
# Returns non-zero, with the reason on stderr, when it cannot — including when
# the record cannot be read, in which case nothing is written.
ensure_breeze_group() {
    local _bg_state _bg_existing _bg_list _bg_used _bg_gid
    if ! _bg_state=$(breeze_group_read); then
        echo "Error: could not read the breeze group; leaving it untouched" >&2
        return 1
    fi
    case "$_bg_state" in
        absent) _bg_existing=0 ;;
        nogid) _bg_existing=1 ;;
        *) return 0 ;; # numeric GID: never touched
    esac

    if ! _bg_list=$(dscl . -list /Groups PrimaryGroupID); then
        echo "Error: could not list local group IDs; cannot ensure the breeze group" >&2
        return 1
    fi
    # The listing is a second, independent read of the record. If it shows
    # breeze holding a numeric GID, the -read above misread it (a spurious
    # not-found, or empty output); writing now would move a valid group to a
    # new GID and orphan everything owned by the old one.
    case "$(printf '%s\n' "$_bg_list" | awk '$1 == "breeze" && $2 ~ /^[0-9]+$/ { print "has-gid"; exit }')" in
        has-gid)
            echo "Error: inconsistent directory read: the group listing shows breeze with a GID but reading it returned '$_bg_state'; leaving it untouched" >&2
            return 1
            ;;
    esac
    # One space-delimited line of every assigned GID; a candidate is free when
    # it does not appear there as a whole word.
    _bg_used=" $(printf '%s\n' "$_bg_list" | awk '{ printf "%s ", $2 }')"

    _bg_gid=350
    while [ "$_bg_gid" -le 499 ]; do
        case "$_bg_used" in
            *" $_bg_gid "*)
                _bg_gid=$((_bg_gid + 1))
                continue
                ;;
        esac
        if [ "$_bg_existing" -eq 0 ]; then
            dscl . -create /Groups/breeze || {
                echo "Error: could not create the breeze group" >&2
                return 1
            }
        fi
        dscl . -create /Groups/breeze PrimaryGroupID "$_bg_gid" || {
            echo "Error: could not set PrimaryGroupID $_bg_gid on the breeze group" >&2
            return 1
        }
        # Re-read rather than trust dscl's exit status. A failing re-read
        # prints dscl's own error, so the cause is not hidden behind the
        # message below.
        if [ "$(breeze_group_read)" != "$_bg_gid" ]; then
            echo "Error: breeze group PrimaryGroupID did not take (wanted $_bg_gid)" >&2
            return 1
        fi
        if [ "$_bg_existing" -eq 1 ]; then
            echo "Repaired breeze group: it had no valid PrimaryGroupID; assigned gid $_bg_gid"
        else
            echo "Created breeze group for IPC socket access (gid $_bg_gid)"
        fi
        return 0
    done

    echo "Error: no free local system GID (350-499) available for the breeze group" >&2
    return 1
}

# ---------------------------------------------------------------------------
# breeze group membership
#
# The one rule for which local accounts join the breeze group, as the
# installers apply it before the agent exists. The agent applies the same rule
# in Go (sessionbroker.ResolveGraphicalSessionUsers); the two are held in step
# by TestGraphicalSessionUIDsShellMatchesGo. An account qualifies only when the
# operating system reports that it owns a graphical login session: the owner
# of /dev/console, or a session owner in the State:/Users/ConsoleUser session
# list (every graphical login, fast user switching included; SSH logins are not
# listed) for which launchd also holds a graphical session domain. Root and
# accounts below uid 500 never qualify. The installers only add; removals are
# left to the agent.
#
# The functions below call the system tools by absolute path through
# _breeze_bounded, with an empty environment and a time limit.

# BREEZE_GROUP_ADDED_RECORD lists, one per line, the accounts an installer or
# the agent added to the group. The agent may remove a listed account again
# once it no longer has a graphical session, and never removes an unlisted one.
BREEZE_GROUP_ADDED_RECORD="${BREEZE_GROUP_ADDED_RECORD:-/Library/Application Support/Breeze/breeze_group_added_members}"

# Seconds any one system query may take before it is killed.
_BREEZE_QUERY_TIMEOUT=5

# _breeze_bounded INPUT COMMAND [ARG...] runs COMMAND with an empty
# environment (a fixed PATH aside) and INPUT on its standard input, and prints
# its output. A command still running after _BREEZE_QUERY_TIMEOUT seconds is
# killed. Returns the command's status; a killed command returns non-zero.
#
# The time limit is a watchdog subshell around a background sleep. When the
# command returns first, the watchdog is told to stop (TERM); its trap kills
# its sleep, and it is waited for, so no timer outlives the call. The trap is
# set before the sleep starts and the stop flag is checked after, so a TERM
# arriving at any point still ends the sleep.
_breeze_bounded() {
    local _bb_in _bb_pid _bb_dog _bb_rc
    _bb_in=$1
    shift
    printf '%s' "$_bb_in" | /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin "$@" &
    _bb_pid=$!
    (
        _bb_sleep=
        _bb_stop=
        trap '_bb_stop=1; [ -z "$_bb_sleep" ] || kill "$_bb_sleep" 2>/dev/null' TERM
        /bin/sleep "$_BREEZE_QUERY_TIMEOUT" &
        _bb_sleep=$!
        [ -z "$_bb_stop" ] || { kill "$_bb_sleep" 2>/dev/null; exit 0; }
        wait "$_bb_sleep"
        [ -z "$_bb_stop" ] || exit 0
        kill -9 "$_bb_pid"
    ) >/dev/null 2>&1 &
    _bb_dog=$!
    if wait "$_bb_pid"; then _bb_rc=0; else _bb_rc=$?; fi
    kill "$_bb_dog" 2>/dev/null || true
    wait "$_bb_dog" 2>/dev/null || true
    return "$_bb_rc"
}

# breeze_valid_account_name succeeds when $1 is a name the agent accepts
# (validIPCGroupMember in Go): 1 to 255 bytes, not starting with '-', and
# without an ASCII control byte, a space, ':' or '/'. Any other byte is
# accepted (an apostrophe, letters outside ASCII). Bytes are counted and
# compared in the C locale so the answer does not depend on the caller's.
breeze_valid_account_name() {
    local _vn_len
    case "$1" in
        '' | -*) return 1 ;;
    esac
    [ "$(printf '%s' "$1" | /usr/bin/env LC_ALL=C /usr/bin/tr -d '\000-\040\177:/')" = "$1" ] || return 1
    _vn_len=$(printf '%s' "$1" | /usr/bin/env LC_ALL=C /usr/bin/wc -c) || return 1
    [ "$((_vn_len))" -le 255 ]
}

# breeze_graphical_session_answer reads the system's answers and prints, on
# its first line, "complete" or "incomplete", then the qualifying uids, sorted,
# one per line. Prints "incomplete" alone (and still succeeds) when neither the
# console owner nor the session list can be read. Same reading as the agent's
# Go rule (graphicalSessionAnswer / parseConsoleSessionUIDs):
#   - every line of the session list must be one of the shapes scutil prints
#     (the top-level "<dictionary> {", "<key> : <dictionary> {" or
#     "<key> : <array> {", "}", or "<key> : <value>"), an array's entries
#     carry their index counting from 0, and no value may contain a brace or a
#     lone ":", "<dictionary>" or "<array>";
#   - an owner counts only from a session entry, a dictionary directly inside
#     the top-level SessionInfo array, that holds exactly one line of exactly
#     "kCGSSessionUserIDKey : <digits>"; no other value is used;
#   - the console owner qualifies on its own; a session-list owner qualifies
#     only when launchd also holds a graphical session domain for it
#     (`launchctl print gui/<uid>` exits 0; only the status is read);
#   - complete only when both reads succeed, every line has one of those
#     shapes, the output is one closed top-level dictionary with nothing after
#     it, SessionInfo is present once as a closed array, every entry yields its
#     owner, a console owner at or above uid 500 is among those owners, and
#     launchd confirms every other listed owner at or above uid 500.
# The installers only add, so they use the uids and not the verdict; the
# verdict is printed so the parity test can hold both copies to one reading.
breeze_graphical_session_answer() {
    local _gs_owner _gs_query _gs_state _gs_stateok _gs_parsed _gs_verdict _gs_out _gs_word _gs_n
    _gs_owner=$(_breeze_bounded '' /usr/bin/stat -f %u /dev/console 2>/dev/null) || _gs_owner=
    _gs_query='show State:/Users/ConsoleUser
'
    _gs_stateok=1
    _gs_state=$(_breeze_bounded "$_gs_query" /usr/sbin/scutil 2>/dev/null) || {
        _gs_state=
        _gs_stateok=0
    }
    # Line 1 is the console owner, line 2 whether scutil succeeded, the rest
    # is scutil's output. The parser prints the verdict so far, the console
    # owner if it qualifies (or "-"), then every other listed owner at or
    # above uid 500, once each, for launchd to confirm below.
    _gs_parsed=$(printf '%s\n%s\n%s\n' "$_gs_owner" "$_gs_stateok" "$_gs_state" | /usr/bin/awk '
        function structural(    i) {
            for (i = 3; i <= NF; i++)
                if ($i == ":" || $i == "<dictionary>" || $i == "<array>" || $i ~ /[{}]/) return 1
            return 0
        }
        NR == 1 { ownerok = (NF == 1 && $1 ~ /^[0-9]+$/); if (ownerok) owner = $1 + 0; next }
        NR == 2 { stateok = ($1 == "1"); next }
        NF == 0 || dead { next }
        !started {
            if (NF == 2 && $1 == "<dictionary>" && $2 == "{") { started = 1; depth = 1; role[1] = "top"; level_is_array[1] = 0; next }
            dead = 1; next
        }
        closed { bad = 1; dead = 1; next }
        NF == 1 && $1 == "}" {
            if (role[depth] == "session") {
                if (owners[depth] == 1 && !malformed[depth]) uids[++n] = ownerv[depth]; else bad = 1
            } else if (role[depth] == "list") listclosed = 1
            depth--
            if (depth == 0) closed = 1
            next
        }
        NF < 2 || $2 != ":" { bad = 1; next }
        {
            if (level_is_array[depth]) {
                if ($1 != (nextidx[depth] "")) bad = 1
                nextidx[depth]++
            }
        }
        NF == 4 && $4 == "{" && ($3 == "<dictionary>" || $3 == "<array>") {
            parent = role[depth]; depth++
            role[depth] = "other"; owners[depth] = 0; malformed[depth] = 0
            level_is_array[depth] = ($3 == "<array>"); nextidx[depth] = 0
            if (parent == "top" && $1 == "SessionInfo") {
                if ($3 != "<array>" || sawlist) bad = 1; else role[depth] = "list"
                sawlist = 1
            } else if (parent == "list") {
                if ($3 == "<dictionary>" && $1 ~ /^[0-9]+$/) role[depth] = "session"; else bad = 1
            }
            next
        }
        structural() { bad = 1; next }
        role[depth] == "list" { bad = 1; next }
        role[depth] == "top" && $1 == "SessionInfo" { bad = 1; sawlist = 1; next }
        role[depth] == "session" && $1 == "kCGSSessionUserIDKey" {
            if (NF == 3 && $3 ~ /^[0-9]+$/) { owners[depth]++; ownerv[depth] = $3 + 0 } else malformed[depth] = 1
            next
        }
        END {
            complete = stateok && started && closed && !bad && sawlist && listclosed
            if (ownerok) {
                listed = 0
                for (i = 1; i <= n; i++) if (uids[i] == owner) listed = 1
                if (owner >= 500 && !listed) complete = 0
            } else complete = 0
            print (complete ? "complete" : "incomplete")
            print ((ownerok && owner >= 500) ? owner : "-")
            for (i = 1; i <= n; i++) {
                v = uids[i]
                if (v < 500 || (ownerok && v == owner) || (v in printed)) continue
                printed[v] = 1
                print v
            }
        }
    ')
    _gs_verdict=incomplete
    _gs_out=
    _gs_n=0
    for _gs_word in $_gs_parsed; do
        _gs_n=$((_gs_n + 1))
        case $_gs_n in
            1) _gs_verdict=$_gs_word ;;
            2) [ "$_gs_word" = - ] || _gs_out=$_gs_word ;;
            *)
                if _breeze_bounded '' /bin/launchctl print "gui/$_gs_word" >/dev/null 2>&1; then
                    _gs_out="$_gs_out
$_gs_word"
                else
                    _gs_verdict=incomplete
                fi
                ;;
        esac
    done
    printf '%s\n' "$_gs_verdict"
    # Sort numerically (a handful of uids at most).
    printf '%s\n' "$_gs_out" | /usr/bin/awk '
        NF == 1 { v[++m] = $1 + 0 }
        END {
            for (i = 2; i <= m; i++) {
                x = v[i]
                for (j = i - 1; j >= 1 && v[j] > x; j--) v[j + 1] = v[j]
                v[j + 1] = x
            }
            for (i = 1; i <= m; i++) print v[i]
        }
    '
}

# breeze_graphical_session_uids prints the qualifying uids, sorted, one per
# line, without the verdict line. Prints nothing (and still succeeds) when
# neither answer can be read.
breeze_graphical_session_uids() {
    breeze_graphical_session_answer | /usr/bin/awk 'NR > 1'
}

# breeze_group_has_member reports whether $1 is in the breeze group: status 0
# when it is, 1 when the group was read and it is not (a group with no members
# has no GroupMembership key, which dscl reports as "No such key", with exit
# status 0 or, in some versions, non-zero), and 2 when the membership could
# not be read. Matches whole names only, and reads the full list before
# matching so no early exit can turn into a SIGPIPE under a sourcing script's
# pipefail. Callers under `set -e` test it in a condition or with `||`.
breeze_group_has_member() {
    local _gm_out _gm_rc
    _gm_rc=0
    _gm_out=$(_breeze_bounded '' /usr/bin/dscl . -read /Groups/breeze GroupMembership 2>&1) || _gm_rc=$?
    case $_gm_out in
        *"No such key: GroupMembership"*) return 1 ;;
    esac
    [ "$_gm_rc" -eq 0 ] || return 2
    case " $(printf '%s\n' "$_gm_out" | /usr/bin/tr '\n' ' ') " in
        *" $1 "*) return 0 ;;
    esac
    return 1
}

# breeze_group_record_added adds $1 to BREEZE_GROUP_ADDED_RECORD (mode 0600).
# It runs as root, so it never writes through whatever already sits at that
# path: the new record is written to a fresh temporary file and renamed into
# place, and prior entries are kept only from a regular, single-link file this
# user owns. Anything else at the path is replaced, except a directory.
breeze_group_record_added() {
    local _ra_file _ra_tmp
    if ! breeze_valid_account_name "$1"; then
        echo "Warning: not recording an invalid account name" >&2
        return 0
    fi
    _ra_file=$BREEZE_GROUP_ADDED_RECORD
    if [ -d "$_ra_file" ] && [ ! -L "$_ra_file" ]; then
        echo "Warning: could not record that $1 was added to the breeze group: $_ra_file is a directory" >&2
        return 0
    fi
    if ! _ra_tmp=$(/usr/bin/mktemp "$_ra_file.XXXXXX" 2>/dev/null); then
        echo "Warning: could not record that $1 was added to the breeze group" >&2
        return 0
    fi
    if [ -f "$_ra_file" ] && [ ! -L "$_ra_file" ] && [ -O "$_ra_file" ] &&
        [ "$(/bin/ls -ld "$_ra_file" | /usr/bin/awk '{ print $2 }')" = 1 ]; then
        /bin/cat "$_ra_file" >>"$_ra_tmp" 2>/dev/null || true
    fi
    if printf '%s\n' "$1" >>"$_ra_tmp" && /bin/chmod 600 "$_ra_tmp" &&
        /bin/rm -f "$_ra_file" && /bin/mv -f "$_ra_tmp" "$_ra_file"; then
        return 0
    fi
    /bin/rm -f "$_ra_tmp"
    echo "Warning: could not record that $1 was added to the breeze group" >&2
    return 0
}

# add_graphical_session_users_to_breeze_group adds every qualifying account
# that is not yet a member, verifies each addition by re-reading, and records
# it. An account whose membership could not be read is not added: it may
# already have been a member an administrator added, and an addition that
# cannot be recorded could never be removed. The agent adds it on a pass whose
# read succeeds. Never fails the caller: the agent re-applies the rule before
# it starts any desktop helper.
add_graphical_session_users_to_breeze_group() {
    local _ag_uid _ag_user _ag_prior
    for _ag_uid in $(breeze_graphical_session_uids); do
        _ag_user=$(_breeze_bounded '' /usr/bin/id -un "$_ag_uid" 2>/dev/null) || continue
        if ! breeze_valid_account_name "$_ag_user"; then
            echo "Warning: uid $_ag_uid has an account name the agent does not accept; not adding it to the breeze group" >&2
            continue
        fi
        _ag_prior=0
        breeze_group_has_member "$_ag_user" || _ag_prior=$?
        if [ "$_ag_prior" -eq 0 ]; then
            continue
        fi
        if [ "$_ag_prior" -ne 1 ]; then
            echo "Warning: could not read the breeze group membership; not adding $_ag_user now (the agent adds it once the membership can be read)" >&2
            continue
        fi
        _breeze_bounded '' /usr/bin/dscl . -append /Groups/breeze GroupMembership "$_ag_user" >/dev/null 2>&1 || true
        if breeze_group_has_member "$_ag_user"; then
            breeze_group_record_added "$_ag_user"
            echo "Added $_ag_user to the breeze group for desktop-helper socket access"
        else
            echo "Warning: could not add $_ag_user to the breeze group; that user's desktop helper will be denied the agent socket" >&2
        fi
    done
    return 0
}
