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
	d := desktopLogoutHandoff{grace: time.Hour, poll: time.Millisecond}
	var l handoffLog

	d.begin([]leavingHelper{l.helper("helper-1")}, func() { l.add("announce") }, h.ownsAnyDesktop, nil)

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
	waitForSteps(t, &l, "announce", "close helper-1")
	if d.isLeaving("helper-1") {
		t.Fatal("a closed helper must not stay marked as leaving")
	}
}

func TestDesktopLogoutClosesIdleHelpersAtOnce(t *testing.T) {
	d := desktopLogoutHandoff{grace: time.Hour, poll: time.Hour}
	var l handoffLog
	d.begin([]leavingHelper{l.helper("a"), l.helper("b")}, func() { l.add("announce") }, func(string) bool { return false }, nil)
	waitForSteps(t, &l, "announce", "close a", "close b")
}

func TestDesktopLogoutGraceIsBounded(t *testing.T) {
	d := desktopLogoutHandoff{grace: 20 * time.Millisecond, poll: time.Millisecond}
	var l handoffLog
	d.begin([]leavingHelper{l.helper("a")}, func() { l.add("announce") }, func(string) bool { return true }, nil)
	waitForSteps(t, &l, "announce", "close a")
}

func TestDesktopLogoutGraceEndsWhenAUserLogsIn(t *testing.T) {
	d := desktopLogoutHandoff{grace: time.Hour, poll: time.Millisecond}
	var l handoffLog
	d.begin([]leavingHelper{l.helper("a")}, func() { l.add("announce") }, func(string) bool { return true }, nil)
	d.end()
	waitForSteps(t, &l, "announce", "close a")

	// The next logout has a grace of its own.
	d.begin([]leavingHelper{l.helper("b")}, func() { l.add("announce") }, func(string) bool { return true }, nil)
	time.Sleep(30 * time.Millisecond)
	if got := l.snapshot(); slices.Contains(got, "close b") {
		t.Fatalf("steps = %v: an earlier login must not cut a later grace", got)
	}
	d.end()
	d.end()
	waitForSteps(t, &l, "announce", "close a", "announce", "close b")
}

func TestDesktopLogoutGraceStopsWithTheAgent(t *testing.T) {
	d := desktopLogoutHandoff{grace: 50 * time.Millisecond, poll: time.Millisecond}
	stop := make(chan struct{})
	close(stop)
	var closed atomic.Bool
	d.begin([]leavingHelper{{id: "a", close: func() { closed.Store(true) }}}, func() {}, func(string) bool { return true }, stop)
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
