package heartbeat

import (
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// A desktop start that reaches a helper in the moment it is being replaced
// (#12624) is refused unsent, and must then run on the new helper.

func TestOnDemandStartMovesToTheReplacedHelper(t *testing.T) {
	old, next := newHelperBarrierRig(t, true, ""), newHelperBarrierRig(t, true, "")
	if !old.session.BeginReplacement() {
		t.Fatal("an idle helper was not given up")
	}
	f := &fakeLifecycle{mode: "on-demand", waitSeq: []sessionbroker.HelperWaitResult{
		{Status: sessionbroker.HelperWaitReady, Session: old.session},
		{Status: sessionbroker.HelperWaitReady, Session: next.session},
	}}
	h := &Heartbeat{helperLifecycle: f, stopChan: make(chan struct{})}
	h.setDesktopTarget("desktop-1", "3")
	if res := h.acquireDesktopLeases("desktop-1", 3, false); res != nil {
		t.Fatalf("acquire failed: %+v", res)
	}
	result := h.startDesktopViaHelper("desktop-1", "offer", nil, 0, desktop.DefaultSessionPolicy(), map[string]any{"targetSessionId": float64(3)})
	if result.Status != "completed" {
		t.Fatalf("status = %q, error %q", result.Status, result.Error)
	}
	if _, released, _, _ := f.snapshot(); len(released) != 0 {
		t.Errorf("released the leases of a running session: %+v", released)
	}
	h.releaseDesktopLeases("desktop-1")
}

// A helper that keeps being replaced must not keep the start going round.
func TestOnDemandStartRetriesOnce(t *testing.T) {
	old := newHelperBarrierRig(t, true, "")
	old.session.BeginReplacement()
	ready := sessionbroker.HelperWaitResult{Status: sessionbroker.HelperWaitReady, Session: old.session}
	f := &fakeLifecycle{mode: "on-demand", waitSeq: []sessionbroker.HelperWaitResult{ready, ready, ready}}
	h := &Heartbeat{helperLifecycle: f, stopChan: make(chan struct{})}
	h.setDesktopTarget("desktop-1", "3")
	if res := h.acquireDesktopLeases("desktop-1", 3, false); res != nil {
		t.Fatalf("acquire failed: %+v", res)
	}
	result := h.startDesktopViaHelper("desktop-1", "offer", nil, 0, desktop.DefaultSessionPolicy(), map[string]any{"targetSessionId": float64(3)})
	if result.Status != "failed" {
		t.Fatalf("status = %q", result.Status)
	}
	if _, released, waited, _ := f.snapshot(); len(waited) != 2 || len(released) != 1 {
		t.Errorf("waited %d times and released %d leases, want 2 and 1", len(waited), len(released))
	}
}

func TestAlwaysOnStartMovesToTheReplacedHelper(t *testing.T) {
	prev := desktopStartRetryBackoff
	desktopStartRetryBackoff = time.Millisecond
	t.Cleanup(func() { desktopStartRetryBackoff = prev })
	old, next := newHelperBarrierRig(t, true, ""), newHelperBarrierRig(t, true, "")
	old.session.BeginReplacement()
	sessions := []*sessionbroker.Session{old.session, next.session}
	h := &Heartbeat{stopChan: make(chan struct{}), helperFinder: func(string) *sessionbroker.Session {
		s := sessions[0]
		sessions = sessions[1:]
		return s
	}}
	result := h.startDesktopAlwaysOn("desktop-1", "", fenceStartRequest(""))
	if result.Status != "completed" {
		t.Fatalf("status = %q, error %q", result.Status, result.Error)
	}
}
