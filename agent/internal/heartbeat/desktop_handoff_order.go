package heartbeat

import (
	"sync"
	"time"
)

// The order of events at a macOS logout (#15058). A viewer changes to VNC when
// the desktop_state message "loginwindow" reaches it, and it needs its desktop
// session to do so. The helpers of the user who logged out host that session,
// so they are told first and closed after a grace. The grace is bounded, and
// it ends early once no desktop session is left on them or a user logs in.

const (
	desktopLogoutGrace     = 5 * time.Second
	desktopLogoutGracePoll = 100 * time.Millisecond
)

// leavingHelper is a helper of the user who logged out.
type leavingHelper struct {
	id    string
	close func()
}

// desktopLogoutHandoff tracks the helpers that are in their grace. The zero
// value is ready to use.
type desktopLogoutHandoff struct {
	mu      sync.Mutex
	leaving map[string]struct{}
	cut     chan struct{}

	// Tests shorten these; zero means the constants above.
	grace, poll time.Duration
}

// begin tells the helpers about the logout and then, in the background, closes
// them when their grace ends. inUse reports whether a helper still hosts a
// desktop session. A closed stop abandons the grace: the agent is going down
// and its connections with it.
func (d *desktopLogoutHandoff) begin(helpers []leavingHelper, announce func(), inUse func(helperID string) bool, stop <-chan struct{}) {
	d.mu.Lock()
	if d.leaving == nil {
		d.leaving = make(map[string]struct{})
	}
	if d.cut == nil {
		d.cut = make(chan struct{})
	}
	for _, helper := range helpers {
		d.leaving[helper.id] = struct{}{}
	}
	cut := d.cut
	grace, poll := d.grace, d.poll
	d.mu.Unlock()
	if grace <= 0 {
		grace = desktopLogoutGrace
	}
	if poll <= 0 {
		poll = desktopLogoutGracePoll
	}

	announce()
	if len(helpers) == 0 {
		return
	}

	go func() {
		limit := time.NewTimer(grace)
		defer limit.Stop()
		ticker := time.NewTicker(poll)
		defer ticker.Stop()
		for anyInUse(helpers, inUse) {
			select {
			case <-ticker.C:
				continue
			case <-limit.C:
			case <-cut:
			case <-stop:
				return
			}
			break
		}
		// Unmarked before the close: the close reconciles the owners, and by
		// then these helpers are ordinary dead ones.
		d.mu.Lock()
		for _, helper := range helpers {
			delete(d.leaving, helper.id)
		}
		d.mu.Unlock()
		for _, helper := range helpers {
			helper.close()
		}
		log.Info("closed stale user_session helpers after logout", "count", len(helpers))
	}()
}

// end cuts every running grace short: a user logged in, so a desktop start may
// arrive and must not find a helper of the previous user.
func (d *desktopLogoutHandoff) end() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.cut != nil {
		close(d.cut)
		d.cut = nil
	}
}

func (d *desktopLogoutHandoff) isLeaving(helperID string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	_, ok := d.leaving[helperID]
	return ok
}

func anyInUse(helpers []leavingHelper, inUse func(string) bool) bool {
	for _, helper := range helpers {
		if inUse(helper.id) {
			return true
		}
	}
	return false
}

// ownsAnyDesktop reports whether a desktop session is hosted by this helper.
func (h *Heartbeat) ownsAnyDesktop(helperID string) bool {
	found := false
	h.desktopOwners.Range(func(_, owner any) bool {
		found = owner == helperID
		return !found
	})
	return found
}

type desktopOwnerStep int

const (
	desktopOwnerKeep desktopOwnerStep = iota
	// desktopOwnerReport: the helper is gone; tell the API the peer dropped.
	desktopOwnerReport
	// desktopOwnerDisconnect: another helper is preferred; stop this one first.
	desktopOwnerDisconnect
)

// reconcileDesktopOwnerStep decides what a console change means for one desktop
// session. An empty id means that there is no such helper.
func reconcileDesktopOwnerStep(ownerID, preferredID string, leaving bool) desktopOwnerStep {
	switch {
	case ownerID == "":
		return desktopOwnerReport
	case leaving || ownerID == preferredID:
		return desktopOwnerKeep
	default:
		return desktopOwnerDisconnect
	}
}
