package desktop

import (
	"testing"
	"time"
)

// #12624: closing a peer may outlast its stop, so its Closed callback can come
// after the viewer reconnected under the same session id. Session ids are
// reused on a reconnect; the callback must act on its own session only.

func newPeerEndedManager(sessions map[string]*Session) (*SessionManager, chan string) {
	m := &SessionManager{sessions: sessions}
	reports := make(chan string, 4)
	m.OnSessionStopped = func(id, reason string) { reports <- id + "|" + reason }
	return m, reports
}

func wantReport(t *testing.T, reports chan string, want string) {
	t.Helper()
	select {
	case got := <-reports:
		if got != want {
			t.Fatalf("report %q, want %q", got, want)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the end of the session was not reported")
	}
}

func wantNoReport(t *testing.T, reports chan string) {
	t.Helper()
	select {
	case got := <-reports:
		t.Fatalf("reported %q: that id belongs to a newer session", got)
	case <-time.After(100 * time.Millisecond):
	}
}

func TestLatePeerCloseLeavesANewSessionWithTheSameID(t *testing.T) {
	old, next := newTestSession("desk"), newTestSession("desk")
	m, reports := newPeerEndedManager(map[string]*Session{"desk": next})
	old.Stop()

	m.peerEnded("desk", old)

	if !m.HasSession("desk") {
		t.Error("the new session was removed")
	}
	if isClosed(next.done) {
		t.Error("the new session was stopped")
	}
	wantNoReport(t, reports)
}

// The new start has swept the old session but not registered its own yet: a
// report by id would end it on the server.
func TestLatePeerCloseDuringARestartIsNotReported(t *testing.T) {
	old := newTestSession("desk")
	m, reports := newPeerEndedManager(map[string]*Session{})
	old.Stop()
	m.starting = "desk"
	m.peerEnded("desk", old)
	wantNoReport(t, reports)

	// Another session's start does not hide it.
	m.starting = "other"
	m.peerEnded("desk", old)
	wantReport(t, reports, "desk|")
}

// The stop itself may take seconds; whom the id belongs to is asked after it.
func TestPeerCloseWhoseStopOutlastsAReconnect(t *testing.T) {
	isolatedCaptureHealth(t)
	shortStopBounds(t, 150*time.Millisecond, 50*time.Millisecond)
	cap := newBlockingCapturer()
	old := stuckSession(t, "desk", cap)
	t.Cleanup(func() { close(cap.release) })
	m, reports := newPeerEndedManager(map[string]*Session{"desk": old})
	done := make(chan struct{})
	go func() { m.peerEnded("desk", old); close(done) }()
	eventually(t, "the old session leaves the manager", func() bool { return !m.HasSession("desk") })
	m.mu.Lock()
	m.sessions["desk"] = newTestSession("desk")
	m.mu.Unlock()
	<-done
	wantNoReport(t, reports)
	if !m.HasSession("desk") {
		t.Error("the new session was removed")
	}
}

func TestPeerEndedStopsAndReportsItsOwnSession(t *testing.T) {
	s := newTestSession("desk")
	m, reports := newPeerEndedManager(map[string]*Session{"desk": s})
	m.peerEnded("desk", s)
	if m.HasSession("desk") || !isClosed(s.done) {
		t.Error("the session whose peer ended is still there")
	}
	wantReport(t, reports, "desk|")
}

// Whoever else stopped the session took its id out of the manager and leaves
// the report to the peer's Closed callback (watchSessionBackend).
func TestPeerEndedReportsASessionStoppedElsewhere(t *testing.T) {
	s := newTestSession("desk")
	m, reports := newPeerEndedManager(map[string]*Session{})
	s.StopWithReason(StopReasonShareStopped)
	m.peerEnded("desk", s)
	wantReport(t, reports, "desk|"+StopReasonShareStopped)
}
