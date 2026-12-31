package heartbeat

import (
	"strconv"
	"sync"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// What the daemon does with the result of a breeze group reconcile on macOS:
// log it, and restart the desktop helper of every account it just added. No
// darwin build tag, so the tests run in the Linux agent job; launchctl is
// reached only through launchAgentReviver.

// minHelperUID is the first uid whose desktop helper the daemon restarts; the
// rule never adds an account below it.
const minHelperUID = 500

// ipcGroupNotices remembers, for one agent process, which session owners it
// has already warned about, so each is logged once per daemon start rather
// than on every reconcile.
type ipcGroupNotices struct {
	mu   sync.Mutex
	seen map[string]bool
}

// first reports whether this is the first notice of kind for uid.
func (n *ipcGroupNotices) first(kind string, uid int) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	key := kind + "/" + strconv.Itoa(uid)
	if n.seen[key] {
		return false
	}
	if n.seen == nil {
		n.seen = map[string]bool{}
	}
	n.seen[key] = true
	return true
}

// applyIPCGroupReconcile logs what a reconcile of the breeze group did and
// restarts, once each, the desktop helper of every account it just added. It
// returns the uids whose helper it restarted, so a caller about to start or
// revive helpers does not restart them a second time.
//
// A helper that launchd started at login, before its account joined the
// group, keeps the groups it started with and cannot dial the agent socket
// until it is restarted. The restart is a `launchctl kickstart -k` of that
// uid's helper only, bounded by launchctlTimeout, made once per addition.
func applyIPCGroupReconcile(res sessionbroker.IPCGroupReconcileResult, notices *ipcGroupNotices, r launchAgentReviver) map[string]bool {
	group := sessionbroker.IPCGroupName
	for _, name := range res.Added {
		log.Info("added a user with a graphical login session to the IPC group for desktop-helper socket access",
			"user", name, "group", group)
	}
	for _, name := range res.Removed {
		log.Info("removed a user with no graphical login session from the IPC group; it is added again when it next has one",
			"user", name, "group", group)
	}
	for _, name := range res.AwaitingRemoval {
		log.Debug("a user the agent added has no graphical login session; it is removed if a later answer confirms it",
			"user", name, "group", group)
	}
	for _, name := range res.RemovalVetoed {
		log.Debug("the session list leaves out a user the agent added, but launchd still holds a graphical session for it; keeping it",
			"user", name, "group", group)
	}
	for _, o := range res.Refused {
		if notices.first("refused", o.UID) {
			log.Warn("a user with a graphical login session cannot join the IPC group, so their desktop helper is refused the agent socket; while they are signed in no account is removed from the group",
				"uid", o.UID, "reason", o.Reason, "group", group)
		}
	}
	for _, uid := range res.Unconfirmed {
		if notices.first("unconfirmed", uid) {
			log.Warn("the session list names a user for whom launchd holds no graphical session; not adding it to the IPC group",
				"uid", uid, "group", group)
		}
	}
	for _, w := range res.Warnings {
		log.Warn("IPC group membership", "group", group, "error", w.Error())
	}
	return restartHelpersOfAddedMembers(r, res.AddedUIDs)
}

// restartHelpersOfAddedMembers kickstarts (-k) the desktop helper in the
// graphical session of each uid, once per uid, skipping uids below
// minHelperUID. A failed kickstart is logged and left to the caller's own
// start or bootstrap path. It returns the uids it restarted.
func restartHelpersOfAddedMembers(r launchAgentReviver, uids []int) map[string]bool {
	restarted := map[string]bool{}
	tried := map[int]bool{}
	for _, uid := range uids {
		if uid < minHelperUID || tried[uid] {
			continue
		}
		tried[uid] = true
		t := darwinUserHelperTarget(strconv.Itoa(uid))
		if code, out := r.launchctl("kickstart", "-k", t.service()); code != 0 {
			log.Warn("could not restart the desktop helper of a user just added to the IPC group; it may not reach the agent until it restarts",
				"uid", t.uid, "service", t.service(), "exitCode", code, "output", out)
			continue
		}
		log.Info("restarted the desktop helper of a user just added to the IPC group", "uid", t.uid)
		restarted[t.uid] = true
	}
	return restarted
}

// withoutUIDs returns uids without those in skip, in order.
func withoutUIDs(uids []string, skip map[string]bool) []string {
	out := make([]string, 0, len(uids))
	for _, uid := range uids {
		if !skip[uid] {
			out = append(out, uid)
		}
	}
	return out
}
