package heartbeat

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// A technician who switches to another user session (or reconnects to the same
// one) keeps the remote session id. The new start then holds its own leases while
// the old helper is still about to report that its viewer is gone. That report
// must end what the old helper held, and nothing of the new start (#15302).

const switchSessionID = "desk-switch"

type leaseSwitch struct {
	t *testing.T
	f *fakeLifecycle
	h *Heartbeat
}

func newLeaseSwitch(t *testing.T) *leaseSwitch {
	t.Helper()
	t.Cleanup(shrinkDesktopLeaseRenewEvery(t, 5*time.Millisecond))
	f := &fakeLifecycle{mode: "on-demand"}
	s := &leaseSwitch{t: t, f: f, h: &Heartbeat{
		helperLifecycle:      f,
		sessionBroker:        newTestBrokerWithSessions(t, switchHelper("helper-3"), switchHelper("helper-5")),
		desktopHelperPresent: func(sessionbroker.HelperKey) bool { return true },
	}}
	t.Cleanup(func() { s.h.releaseDesktopLeases(switchSessionID) })
	return s
}

func switchHelper(id string) *sessionbroker.Session {
	return &sessionbroker.Session{SessionID: id, HelperRole: ipc.HelperRoleSystem}
}

// begin is the part of a start before its helper answers.
func (s *leaseSwitch) begin(winID uint32, target string) {
	s.t.Helper()
	s.h.setDesktopTarget(switchSessionID, target)
	if failure := s.h.acquireDesktopLeases(switchSessionID, winID, false); failure != nil {
		s.t.Fatalf("lease on session %d: %+v", winID, failure)
	}
}

// answered is the part of a start after its helper answered.
func (s *leaseSwitch) answered(winID uint32, helper string) {
	s.h.rememberDesktopOwner(switchSessionID, helper)
	s.h.desktopLeasesLive(switchSessionID, winID, helper)
}

func (s *leaseSwitch) viewerGone(helper string) {
	s.t.Helper()
	payload, err := json.Marshal(ipc.DesktopPeerDisconnectedNotice{SessionID: switchSessionID})
	if err != nil {
		s.t.Fatal(err)
	}
	s.h.handleUserHelperMessage(switchHelper(helper), &ipc.Envelope{ID: "gone", Type: ipc.TypeDesktopPeerDisconnected, Payload: payload})
}

func (s *leaseSwitch) wantHeld(winID uint32, want bool, when string) {
	s.t.Helper()
	if got := s.f.held(winID); got != want {
		s.t.Fatalf("%s: lease on session %d held=%v, want %v", when, winID, got, want)
	}
}

func (s *leaseSwitch) target() string {
	s.h.mu.Lock()
	defer s.h.mu.Unlock()
	return s.h.desktopTargets[switchSessionID]
}

func (s *leaseSwitch) wantRenewing(when string) {
	s.t.Helper()
	_, _, _, before := s.f.snapshot()
	waitFor(s.t, 2*time.Second, func() bool {
		_, _, _, now := s.f.snapshot()
		return now > before+1
	}, when+": the lease is not renewed")
}

func TestSwitchedSessionKeepsItsLeaseWhenTheOldHelperReportsLate(t *testing.T) {
	s := newLeaseSwitch(t)
	s.begin(3, "3")
	s.answered(3, "helper-3")

	s.begin(5, "5")
	s.viewerGone("helper-3")
	s.wantHeld(5, true, "after the old helper's report")
	s.wantHeld(3, false, "after the old helper's report")
	if got := s.target(); got != "5" {
		t.Fatalf("target = %q, want the new session 5", got)
	}

	s.answered(5, "helper-5")
	s.wantHeld(5, true, "after the new start")
	s.wantRenewing("after the new start")

	s.viewerGone("helper-5")
	s.wantHeld(5, false, "after the end")
	if got := s.target(); got != "" {
		t.Fatalf("target = %q after the end, want none", got)
	}
}

func TestReconnectToTheSameSessionKeepsItsLease(t *testing.T) {
	s := newLeaseSwitch(t)
	s.begin(3, "3")
	s.answered(3, "helper-3")

	s.begin(3, "3")
	s.viewerGone("helper-3")
	s.wantHeld(3, true, "after the report about the old viewer")

	s.answered(3, "helper-3")
	s.wantRenewing("after the reconnect")
	if got := s.target(); got != "3" {
		t.Fatalf("target = %q, want 3", got)
	}
	s.viewerGone("helper-3")
	s.wantHeld(3, false, "after the end")
}

// The old helper may never report: its session is owned by the new helper by then,
// and the report of a helper that is not the owner is dropped.
func TestSwitchReleasesTheLeaseOfTheSessionThatWasLeft(t *testing.T) {
	s := newLeaseSwitch(t)
	s.begin(3, "3")
	s.answered(3, "helper-3")

	s.begin(5, "5")
	s.wantHeld(3, true, "while the new start is on its way")
	s.answered(5, "helper-5")
	s.wantHeld(3, false, "after the new start")
	s.viewerGone("helper-3")
	s.wantHeld(5, true, "after the late report of the old helper")
	s.wantRenewing("after the late report of the old helper")
}

func TestFailedSwitchLeavesTheOldSessionAsItWas(t *testing.T) {
	s := newLeaseSwitch(t)
	s.begin(3, "3")
	s.answered(3, "helper-3")

	s.begin(5, "5")
	s.h.releaseFailedDesktopStart(switchSessionID, desktopStartFenceInput{})
	s.wantHeld(5, false, "after the failed start")
	s.wantHeld(3, true, "after the failed start")
	s.wantRenewing("after the failed start")
	if got := s.target(); got != "3" {
		t.Fatalf("target = %q, want the session that is still viewed", got)
	}
	s.viewerGone("helper-3")
	s.wantHeld(3, false, "after the end")
}

// The viewer of the new start can be gone before the start is recorded as live.
// Then nothing is left to renew.
func TestStartWhoseHelperIsNoLongerTheOwnerHoldsNothing(t *testing.T) {
	s := newLeaseSwitch(t)
	s.begin(3, "3")
	s.h.rememberDesktopOwner(switchSessionID, "helper-3")
	s.viewerGone("helper-3")
	s.h.desktopLeasesLive(switchSessionID, 3, "helper-3")
	s.wantHeld(3, false, "after the viewer left")
	waitFor(t, 2*time.Second, func() bool { return s.target() == "" }, "the target stays after the viewer left")
}

func TestStartedSessionWithoutALeaseTakesOne(t *testing.T) {
	s := newLeaseSwitch(t)
	s.answered(3, "helper-3")
	s.wantHeld(3, true, "after the start")
	s.wantRenewing("after the start")
}

func TestStopEndsEveryLeaseOfTheRemoteSession(t *testing.T) {
	s := newLeaseSwitch(t)
	s.begin(3, "3")
	s.answered(3, "helper-3")
	s.begin(5, "5")
	s.h.releaseDesktopLeases(switchSessionID)
	s.wantHeld(3, false, "after a stop")
	s.wantHeld(5, false, "after a stop")
}
