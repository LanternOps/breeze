//go:build darwin

package heartbeat

import (
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// ensureDarwinHelperIPCGroupMembership keeps the breeze group in line with the
// accounts that own a graphical login session, so their desktop helper can dial
// the 0660 root:breeze IPC socket (#3133/#3134/#3137).
//
// Which accounts qualify is decided in one place,
// sessionbroker.ReconcileIPCGroupMembers, shared with `breeze-agent service
// install` and (in shell) the installers: the console owner and the system's
// list of graphical login sessions. Accounts are added at once. An account the
// agent added is removed only after two complete answers, at least
// sessionbroker.IPCGroupRemovalConfirmInterval apart, show it without a
// graphical session.
//
// The installers add users who are logged in at install time, which misses
// every later login, hence this runs from the daemon whenever it touches the
// helper LaunchAgents (login, session switch, self-update kickstart, desktop
// requests), so a user who logs in for the first time months after install
// still gets membership.
//
// hostIPCGroupNotices is the daemon's record of warnings already logged.
var hostIPCGroupNotices = &ipcGroupNotices{}

// Called before the daemon's own launchctl kickstart/bootstrap so that a
// helper the daemon starts carries the group. At login, launchd starts the
// user's helper itself before the daemon notices the session (the daemon
// polls the console every 5 s and waits 750 ms more); a helper started that
// way before its account was added keeps the groups it started with. The
// daemon therefore restarts the helper of every account a reconcile adds
// (applyIPCGroupReconcile) and returns those uids, so the caller does not
// restart them again.
//
// While a removal waits for its confirming answer, a timer runs the reconcile
// again one sessionbroker.IPCGroupRemovalConfirmInterval later
// (runDarwinIPCGroupReconcile).
func ensureDarwinHelperIPCGroupMembership() map[string]bool {
	return runDarwinIPCGroupReconcile(sessionbroker.ReconcileIPCGroupMembersOnHost, hostIPCGroupNotices, defaultLaunchAgentReviver, hostIPCGroupConfirm)
}

// hostIPCGroupConfirm holds the daemon's pending confirming reconcile.
var hostIPCGroupConfirm = &ipcGroupConfirmTimer{}
