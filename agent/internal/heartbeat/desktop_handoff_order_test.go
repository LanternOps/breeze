package heartbeat

import (
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type handoffLog struct {
	mu    sync.Mutex
	steps []string
}

func (l *handoffLog) add(step string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.steps = append(l.steps, step)
}

func (l *handoffLog) snapshot() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.steps)
}

func (l *handoffLog) helper(id string) leavingHelper {
	return leavingHelper{id: id, close: func() { l.add("close " + id) }}
}

func (l *handoffLog) logout(helpers []leavingHelper, inUse func(string) bool) desktopLogout {
	return desktopLogout{
		helpers:  helpers,
		announce: func() { l.add("announce") },
		inUse:    inUse,
		closed:   func() { l.add("closed") },
	}
}

func waitForSteps(t *testing.T, l *handoffLog, want ...string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !slices.Equal(l.snapshot(), want) {
		if time.Now().After(deadline) {
			t.Fatalf("steps = %v, want %v", l.snapshot(), want)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestDesktopLogoutTellsHelpersBeforeClosingThem(t *testing.T) {
	h := &Heartbeat{}
	h.desktopOwners.Store("desk-1", "helper-1")
	d := &h.desktopLogout
	d.grace, d.poll = time.Hour, time.Millisecond
	var l handoffLog

	d.begin(l.logout([]leavingHelper{l.helper("helper-1")}, h.ownsAnyDesktop))

	// The desktop session is still on the helper: it stays open.
	time.Sleep(30 * time.Millisecond)
	if got := l.snapshot(); !slices.Equal(got, []string{"announce"}) {
		t.Fatalf("steps while the session is live = %v, want only the announcement", got)
	}
	if !d.isLeaving("helper-1") {
		t.Fatal("the helper must be marked as leaving during its grace")
	}

	// The viewer left the session, so the helper is closed at once.
	h.desktopOwners.Delete("desk-1")
	waitForSteps(t, &l, "announce", "close helper-1", "closed")
	if d.isLeaving("helper-1") {
		t.Fatal("a closed helper must not stay marked as leaving")
	}
}

func TestDesktopLogoutClosesIdleHelpersAtOnce(t *testing.T) {
	d := desktopLogoutHandoff{grace: time.Hour, poll: time.Hour}
	var l handoffLog
	d.begin(l.logout([]leavingHelper{l.helper("a"), l.helper("b")}, func(string) bool { return false }))
	waitForSteps(t, &l, "announce", "close a", "close b", "closed")
}

func TestDesktopLogoutGraceIsBounded(t *testing.T) {
	d := desktopLogoutHandoff{grace: 20 * time.Millisecond, poll: time.Millisecond}
	var l handoffLog
	d.begin(l.logout([]leavingHelper{l.helper("a")}, func(string) bool { return true }))
	waitForSteps(t, &l, "announce", "close a", "closed")
}

func TestDesktopLogoutGraceEndsWhenAUserLogsIn(t *testing.T) {
	d := desktopLogoutHandoff{grace: time.Hour, poll: time.Millisecond}
	var l handoffLog
	d.begin(l.logout([]leavingHelper{l.helper("a")}, func(string) bool { return true }))
	d.end()
	waitForSteps(t, &l, "announce", "close a")

	// The next logout has a grace of its own.
	d.begin(l.logout([]leavingHelper{l.helper("b")}, func(string) bool { return true }))
	time.Sleep(30 * time.Millisecond)
	if got := l.snapshot(); slices.Contains(got, "close b") {
		t.Fatalf("steps = %v: an earlier login must not cut a later grace", got)
	}
	d.end()
	d.end()
	waitForSteps(t, &l, "announce", "close a", "announce", "close b")
}

func TestDesktopLogoutWithoutHelpersStillSettles(t *testing.T) {
	var d desktopLogoutHandoff
	var l handoffLog
	d.begin(l.logout(nil, func(string) bool { return true }))
	waitForSteps(t, &l, "announce", "closed")
}

// The console went from one user straight to another: viewers must not hear of
// a login window, and the login event that follows brings up the next helper.
func TestDesktopLogoutToAnotherUserHasNoLoginWindow(t *testing.T) {
	d := desktopLogoutHandoff{grace: time.Hour, poll: time.Millisecond}
	var l handoffLog
	logout := l.logout([]leavingHelper{l.helper("a")}, func(string) bool { return true })
	logout.nextUser = "bob"
	d.begin(logout)
	time.Sleep(20 * time.Millisecond)
	waitForSteps(t, &l, "close a")
}

func TestDesktopLogoutGraceStopsWithTheAgent(t *testing.T) {
	d := desktopLogoutHandoff{grace: 50 * time.Millisecond, poll: time.Millisecond}
	stop := make(chan struct{})
	close(stop)
	var closed atomic.Bool
	d.begin(desktopLogout{
		helpers:  []leavingHelper{{id: "a", close: func() { closed.Store(true) }}},
		announce: func() {},
		inUse:    func(string) bool { return true },
		closed:   func() { closed.Store(true) },
		stop:     stop,
	})
	time.Sleep(100 * time.Millisecond)
	if closed.Load() {
		t.Fatal("no helper is closed after the agent stops")
	}
}

func TestReconcileDesktopOwnerStep(t *testing.T) {
	cases := []struct {
		name             string
		owner, preferred string
		leaving          bool
		want             desktopOwnerStep
	}{
		{"helper gone", "", "b", false, desktopOwnerReport},
		{"still preferred", "a", "a", false, desktopOwnerKeep},
		{"another is preferred", "a", "b", false, desktopOwnerDisconnect},
		{"none is preferred", "a", "", false, desktopOwnerDisconnect},
		{"in its logout grace", "a", "b", true, desktopOwnerKeep},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := reconcileDesktopOwnerStep(tc.owner, tc.preferred, tc.leaving); got != tc.want {
				t.Fatalf("step = %v, want %v", got, tc.want)
			}
		})
	}
}
