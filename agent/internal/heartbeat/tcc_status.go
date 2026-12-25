package heartbeat

import (
	"runtime"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/macperm"
	"github.com/breeze-rmm/agent/internal/security"
	"github.com/breeze-rmm/agent/internal/tcc"
)

// macFDASources are the agent's own inputs to the device's Full Disk Access
// status; a seam, so the rule is tested on every OS.
type macFDASources struct {
	applies bool               // running on macOS
	major   func() (int, bool) // macOS major version, false when unreadable
	agent   func() bool        // this process holds Full Disk Access
}

var macFDA = macFDASources{
	applies: runtime.GOOS == "darwin",
	major:   security.MacOSMajorVersion,
	agent:   tcc.CheckFDA,
}

// reportedTCCStatus is a helper's status as the agent reports it to the
// server and reads it for the permission notice: Full Disk Access is
// combined with the agent's own check, because both programs need the grant
// (macperm.CombineFullDiskAccess, #15070). It returns a copy; the session's
// stored status stays what the helper said.
func reportedTCCStatus(st *ipc.TCCStatus) *ipc.TCCStatus {
	if st == nil {
		return nil
	}
	out := *st
	if macFDA.applies {
		major, known := macFDA.major()
		agent := macFDA.agent()
		out.FullDiskAccess = macperm.CombineFullDiskAccess(major, known, st.FullDiskAccess, agent)
		if agent != st.FullDiskAccess {
			log.Debug("Full Disk Access differs between the helper and the agent",
				"helper", st.FullDiskAccess, "agent", agent, "macOSMajor", major, "reported", out.FullDiskAccess)
		}
	}
	return &out
}

// tccStatusForHeartbeat is the macOS permission status the heartbeat sends
// (nil: no helper has reported one). When it has nothing missing, an open
// permission notice for the same person is withdrawn, off this goroutine: a
// helper that takes no messages must not delay the heartbeat.
func (h *Heartbeat) tccStatusForHeartbeat() *ipc.TCCStatus {
	s, stored := h.sessionBroker.TCCStatusSession()
	st := reportedTCCStatus(stored)
	if st != nil && len(macperm.Missing(*st)) == 0 && s.AgentHandlesTCCNotice() {
		if _, open := h.tccNotices.get(noticeOwner(s).Key()); open {
			go h.withdrawTCCNotice(s)
		}
	}
	return st
}

// ownerTimes remembers when something began, per prompt owner.
type ownerTimes struct {
	mu sync.Mutex
	at map[string]time.Time
}

// since returns when owner's entry began, starting it at now if there is none.
func (o *ownerTimes) since(owner string, now time.Time) time.Time {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.at == nil {
		o.at = map[string]time.Time{}
	}
	if _, ok := o.at[owner]; !ok {
		o.at[owner] = now
	}
	return o.at[owner]
}

func (o *ownerTimes) clear(owner string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	delete(o.at, owner)
}

// tccPermissionsToName is missing as the permission notice may name it now.
// Screen Recording and Accessibility are left out until macOS's own dialogs
// for them have had macperm.DialogGrace, counted from the first report that
// misses either one and kept across helper reconnects. answered says the
// person has acknowledged the notice with the whole list: then nothing is
// held back, because a shorter list is a different notice and would get past
// that answer after an agent restart.
func (h *Heartbeat) tccPermissionsToName(owner string, missing []string, now time.Time, answered bool) []string {
	withoutDialogs := macperm.WithoutMacOSDialogs(missing)
	if len(withoutDialogs) == len(missing) {
		h.tccDialogsSince.clear(owner)
		return missing
	}
	if now.Sub(h.tccDialogsSince.since(owner, now)) >= macperm.DialogGrace || answered {
		return missing
	}
	return withoutDialogs
}
