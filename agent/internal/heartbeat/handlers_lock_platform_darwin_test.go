//go:build darwin

package heartbeat

import (
	"strings"
	"testing"
)

// macOS has no supported way for the agent to lock a signed-in user's screen,
// so lock is refused with a clear reason, with or without a session, and no
// helper is asked to run anything.
func TestHandleLockOnThisPlatform_Darwin(t *testing.T) {
	if r := lockUserSessionsHere(nil); r.Status != "failed" || !strings.Contains(r.Error, "not supported on macOS") {
		t.Fatalf("no session: got %q %q", r.Status, r.Error)
	}
	s := &scriptedLockSender{t: t}
	r := lockUserSessionsHere([]sessionLockTarget{{label: "uid 501", sender: s}})
	if r.Status != "failed" || !strings.Contains(r.Error, "not supported on macOS") {
		t.Fatalf("with a session: got %q %q", r.Status, r.Error)
	}
	if len(s.calls) != 0 {
		t.Fatalf("calls = %+v, want none", s.calls)
	}
}
