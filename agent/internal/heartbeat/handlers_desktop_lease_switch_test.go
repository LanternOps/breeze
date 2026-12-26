package heartbeat

import (
	"encoding/json"
	"reflect"
	"sync"
	"testing"
	"time"
	"unsafe"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// A technician who switches to another user session (or reconnects to the same
// one) keeps the remote session id. The new start then holds its own leases while
// the old helper is still about to report that its viewer is gone. That report
// must end what the old helper held, and nothing of the new start (#15302).

const switchSessionID = "desk-switch"

type leaseSwitch struct {
	t   *testing.T
	f   *fakeLifecycle
	h   *Heartbeat
	gen int64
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

// begin is the part of a start before its helper answers. Each is a new generation.
func (s *leaseSwitch) begin(winID uint32, target string) {
	s.t.Helper()
	s.gen++
	s.h.setDesktopTarget(switchSessionID, target)
	if failure := s.h.acquireDesktopLeases(switchSessionID, s.gen, winID, true); failure != nil {
		s.t.Fatalf("lease on session %d: %+v", winID, failure)
	}
}

// answered is the part of a start after its helper answered.
func (s *leaseSwitch) answered(winID uint32, helper string) {
	s.t.Helper()
	s.answeredAs(s.gen, winID, helper)
}

func (s *leaseSwitch) answeredAs(gen int64, winID uint32, helper string) {
	s.h.rememberDesktopOwner(switchSessionID, helper)
	s.h.desktopLeasesLive(switchSessionID, gen, winID, helper)
}

func (s *leaseSwitch) viewerGone(helper string) {
	s.t.Helper()
	payload, err := json.Marshal(ipc.DesktopPeerDisconnectedNotice{SessionID: switchSessionID})
	if err != nil {
		s.t.Fatal(err)
	}
	s.h.handleUserHelperMessage(switchHelper(helper), &ipc.Envelope{ID: "gone", Type: ipc.TypeDesktopPeerDisconnected, Payload: payload})
}

// failed is the end of a start that did not come up.
func (s *leaseSwitch) failed(gen int64) {
	s.h.releaseFailedDesktopStart(switchSessionID, desktopStartFenceInput{Generation: gen, HasGeneration: true})
}

// crash ends the connection of a helper. The helper that takes its place in the
// Windows session is present for the renewal (desktopHelperPresent).
func (s *leaseSwitch) crash(helper string) {
	s.t.Helper()
	field := reflect.ValueOf(s.h.sessionBroker).Elem().FieldByName("mu")
	mu, ok := reflect.TypeAssert[sync.Locker](reflect.NewAt(field.Type(), unsafe.Pointer(field.UnsafeAddr())))
	if !ok {
		s.t.Fatal("the broker's mu is no lock")
	}
	sessions := getUnexportedField(s.t, s.h.sessionBroker, "sessions").(map[string]*sessionbroker.Session)
	mu.Lock()
	defer mu.Unlock()
	delete(sessions, helper)
}

func (s *leaseSwitch) wantNothingLeft(when string) {
	s.t.Helper()
	waitFor(s.t, 2*time.Second, func() bool {
		s.h.mu.Lock()
		defer s.h.mu.Unlock()
		return len(s.h.desktopLeases) == 0 && len(s.h.desktopTargets) == 0
	}, when+": holds or a target are left")
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	for key, owners := range s.f.holders {
		if len(owners) > 0 {
			s.t.Fatalf("%s: %+v is still held by %v", when, key, owners)
		}
	}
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
	s.failed(s.gen)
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
	s.h.desktopLeasesLive(switchSessionID, s.gen, 3, "helper-3")
	s.wantHeld(3, false, "after the viewer left")
	waitFor(t, 2*time.Second, func() bool { return s.target() == "" }, "the target stays after the viewer left")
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

// A helper that crashed reports nothing, and another one takes its place in the same
// session. A reconnect that then fails must not keep the lease of the dead stream.
func TestFailedReconnectAfterAHelperCrashHoldsNothing(t *testing.T) {
	s := newLeaseSwitch(t)
	s.begin(3, "3")
	s.answered(3, "helper-3")
	s.crash("helper-3")

	s.begin(3, "3")
	s.failed(s.gen)
	s.wantNothingLeft("after the failed reconnect")
}

func TestRenewalEndsWhenTheHelperThatStreamsIsGone(t *testing.T) {
	s := newLeaseSwitch(t)
	s.begin(3, "3")
	s.answered(3, "helper-3")
	s.wantRenewing("while the helper is connected")
	s.crash("helper-3")
	waitFor(t, 2*time.Second, func() bool {
		_, _, _, before := s.f.snapshot()
		time.Sleep(50 * time.Millisecond)
		_, _, _, now := s.f.snapshot()
		return now == before
	}, "the lease is still renewed for a helper that is gone")
}

// Two starts for one Windows session overlap: the older one is answered while the
// newer one waits its turn. Each keeps to its own hold.
func TestOverlappingStartsOnOneHelperKeepTheConsentHelper(t *testing.T) {
	s := newLeaseSwitch(t)
	s.begin(3, "3")
	s.begin(3, "3")
	s.answeredAs(1, 3, "helper-3")
	s.viewerGone("helper-3") // the helper replaced the first viewer by the second
	s.answeredAs(2, 3, "helper-3")

	s.wantHeld(3, true, "after both starts")
	s.f.mu.Lock()
	user := len(s.f.holders[sessionbroker.HelperKey{WindowsSessionID: 3, Role: ipc.HelperRoleUser}])
	s.f.mu.Unlock()
	if user != 1 {
		t.Fatalf("%d leases on the consent helper, want the one of the live start", user)
	}
	if got := s.target(); got != "3" {
		t.Fatalf("target = %q, want 3", got)
	}
	s.wantRenewing("after both starts")
	s.viewerGone("helper-3")
	s.wantNothingLeft("after the end")
}

func TestViewerGoneBeforeAReconnectIsRecordedLeavesNothing(t *testing.T) {
	s := newLeaseSwitch(t)
	s.begin(3, "3")
	s.answered(3, "helper-3")
	s.begin(3, "3")
	s.h.rememberDesktopOwner(switchSessionID, "helper-3")
	s.viewerGone("helper-3")
	s.h.desktopLeasesLive(switchSessionID, s.gen, 3, "helper-3")
	s.wantNothingLeft("after the viewer left")
}

// A start that was overtaken gives back its own lease, also when it took it after
// the newer one, and leaves the target alone.
func TestOvertakenStartGivesBackItsOwnLease(t *testing.T) {
	s := newLeaseSwitch(t)
	syncTest(&s.h.desktopStartFence, switchSessionID, desktopFenceSyncInput{})
	for gen := int64(1); gen <= 2; gen++ {
		if d := s.h.desktopStartFence.admitStart(switchSessionID, desktopStartFenceInput{Generation: gen, HasGeneration: true, CommandID: "start"}); !d.Admitted {
			t.Fatalf("setup: generation %d refused: %#v", gen, d)
		}
	}
	for _, start := range []struct {
		gen   int64
		winID uint32
	}{{2, 5}, {1, 3}} {
		if failure := s.h.acquireDesktopLeases(switchSessionID, start.gen, start.winID, false); failure != nil {
			t.Fatalf("lease: %+v", failure)
		}
	}
	s.h.setDesktopTarget(switchSessionID, "5")
	s.failed(1)
	s.wantHeld(3, false, "after the overtaken start")
	s.wantHeld(5, true, "after the overtaken start")
	if got := s.target(); got != "5" {
		t.Fatalf("target = %q, want 5", got)
	}
}

func TestOneCommandDeliveredTwiceSharesItsLease(t *testing.T) {
	s := newLeaseSwitch(t)
	s.begin(3, "3")
	if failure := s.h.acquireDesktopLeases(switchSessionID, s.gen, 3, true); failure != nil {
		t.Fatalf("lease: %+v", failure)
	}
	s.h.mu.Lock()
	holds := len(s.h.desktopLeases[switchSessionID])
	s.h.mu.Unlock()
	if holds != 1 {
		t.Fatalf("%d holds for one command, want 1", holds)
	}
	s.answered(3, "helper-3")
	s.answered(3, "helper-3")
	s.wantRenewing("after both deliveries")
	s.viewerGone("helper-3")
	s.wantNothingLeft("after the end")
}

// The start itself, up to the answer of a helper: from then on its lease is renewed.
func TestAnsweredOnDemandStartIsRenewed(t *testing.T) {
	serverConn, clientConn := createTestSocketPair(t)
	helper := sessionbroker.NewSession(ipc.NewConn(serverConn), 1000, "1000", "alice", "winsta", "helper-3", []string{"desktop"})
	client := ipc.NewConn(clientConn)
	t.Cleanup(func() { _ = helper.Close(); _ = client.Close() })
	go helper.RecvLoop(func(*sessionbroker.Session, *ipc.Envelope) {})
	go func() {
		_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
		env, err := client.Recv()
		if err != nil {
			t.Errorf("the helper got no start: %v", err)
			return
		}
		answer, _ := json.Marshal(ipc.DesktopStartResponse{SessionID: switchSessionID, Answer: "ok"})
		if err := client.Send(&ipc.Envelope{ID: env.ID, Type: ipc.TypeDesktopStart, Payload: answer}); err != nil {
			t.Errorf("answer: %v", err)
		}
	}()

	s := newLeaseSwitch(t)
	s.f.waitResults = map[sessionbroker.HelperKey]sessionbroker.HelperWaitResult{
		{WindowsSessionID: 3, Role: ipc.HelperRoleSystem}: {Status: sessionbroker.HelperWaitReady, Session: helper},
	}
	s.h.sessionBroker = newTestBrokerWithSessions(t, helper)
	if failure := s.h.acquireDesktopLeases(switchSessionID, 0, 3, false); failure != nil {
		t.Fatalf("lease: %+v", failure)
	}
	res := s.h.startDesktopOnDemand(switchSessionID, "3", ipc.DesktopStartRequest{SessionID: switchSessionID}, desktopStartFenceInput{})
	if res.Status != "completed" {
		t.Fatalf("start: %+v", res)
	}
	s.wantRenewing("after the answer")
}

// The notice about the end goes to the user who was viewed, also when the
// technician is on the way to another session.
func TestEndNoticeAfterASwitchGoesToTheUserWhoWasViewed(t *testing.T) {
	left, entered := noticeProbe(t, "dana", 3, false), noticeProbe(t, "sam", 5, false)
	s := newLeaseSwitch(t)
	notices := noticeHeartbeat(t, nil, left, entered)
	s.h.promptHost = notices.promptHost
	s.h.sessionBroker = newTestBrokerWithSessions(t, left.session, entered.session, switchHelper("helper-3"))
	s.begin(3, "3")
	s.answered(3, "helper-3")
	rememberDesktopPrompt(switchSessionID, &ipc.DesktopPrompt{NotifyOnEnd: true})
	s.begin(5, "5")
	s.viewerGone("helper-3")
	eventually(t, func() bool { return len(envelopesOf(left, ipc.TypeNotify)) == 1 }, "the notice for the user who was viewed")
	assertNone(t, entered, ipc.TypeNotify, "the user of the new session was not viewed")
}
