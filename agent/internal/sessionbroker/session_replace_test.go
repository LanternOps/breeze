package sessionbroker

import (
	"errors"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// Between the last check and the kill, a start or a command would be sent to a
// process that is about to end, and lost. It is refused instead, unsent.

// probingPeer runs probe when the broker terminates the helper.
type probingPeer struct {
	terminatingPeer
	probe func()
}

func (p probingPeer) Terminate() error {
	p.probe()
	return p.terminatingPeer.Terminate()
}

func TestWorkSentWhileAHelperIsReplacedIsRefused(t *testing.T) {
	h := newRecycleHarness(t)
	calls := map[string]func() error{
		"SendCommand": func() error {
			_, err := h.session.SendCommand("late", ipc.TypeDesktopStart, struct{}{}, time.Second)
			return err
		},
		"sendCommandAbandoningLateReply": func() error {
			_, err := h.session.sendCommandAbandoningLateReply("late", ipc.TypeCommand, struct{}{}, time.Second)
			return err
		},
		"sendCommandWithQuiescence": func() error {
			_, _, err := h.session.sendCommandWithQuiescence("late", ipc.TypeCommand, struct{}{}, time.Second)
			return err
		},
		"OpenCommandStream": func() error {
			_, err := h.session.OpenCommandStream("late", ipc.TypeConsentRequest, struct{}{})
			return err
		},
		"SendNotify": func() error { return h.session.SendNotify("late", ipc.TypeBannerShow, struct{}{}) },
	}
	got := map[string]error{}
	h.session.peerProcess = newOwnedPeerProcessRef(probingPeer{terminatingPeer{h.peer, h.proc}, func() {
		for name, call := range calls {
			res := make(chan error, 1)
			go func() { res <- call() }()
			select {
			case got[name] = <-res:
			case <-time.After(200 * time.Millisecond):
				got[name] = errors.New("was sent to the helper")
			}
		}
	}})
	if err := h.m.RecycleHelper(h.session, "leaked", ready); err != nil {
		t.Fatal(err)
	}
	for name := range calls {
		if err := got[name]; !errors.Is(err, ErrHelperReplacing) {
			t.Errorf("%s just before the kill: %v, want ErrHelperReplacing", name, err)
		}
	}
}

// A command that got in first wins.
func TestRecycleHelperYieldsToACommandThatGotInFirst(t *testing.T) {
	h := newRecycleHarness(t)
	err := h.m.RecycleHelper(h.session, "leaked", func() error {
		h.session.mu.Lock()
		h.session.pending["first"] = pendingResponse{ch: make(chan *ipc.Envelope, 1)}
		h.session.mu.Unlock()
		return nil
	})
	if !errors.Is(err, ErrHelperRecycleBusy) {
		t.Fatalf("err = %v, want ErrHelperRecycleBusy", err)
	}
	if n, _ := h.peer.counts(); n != 0 {
		t.Error("terminated a helper that a command waits for")
	}
	if h.session.BeingReplaced() {
		t.Error("the helper was left alone but takes no more work")
	}
	h.session.releasePendingForTest("first")
	if err := h.m.RecycleHelper(h.session, "leaked", ready); err != nil {
		t.Fatalf("once nothing waits: %v", err)
	}
	h.m.mu.Lock()
	used := len(h.m.recycles[h.key])
	h.m.mu.Unlock()
	if used != 1 {
		t.Errorf("used %d of the budget, want 1", used)
	}
}

func TestStaleRecycleLeavesTheSessionUsable(t *testing.T) {
	h := newRecycleHarness(t)
	successor := newOwnedSession(t, h.b, h.key, newFakeOwnedPeerProcess(4200))
	h.b.mu.Lock()
	h.b.helperByKey[h.key] = h.session
	h.b.mu.Unlock()
	err := h.m.RecycleHelper(h.session, "leaked", func() error {
		h.b.mu.Lock()
		h.b.helperByKey[h.key] = successor
		h.b.mu.Unlock()
		return nil
	})
	if !errors.Is(err, ErrHelperRecycleStale) {
		t.Fatalf("err = %v, want ErrHelperRecycleStale", err)
	}
	if h.session.BeingReplaced() {
		t.Error("a session that is not replaced refuses work")
	}
}

func (s *Session) releasePendingForTest(id string) {
	s.mu.Lock()
	delete(s.pending, id)
	s.mu.Unlock()
}
