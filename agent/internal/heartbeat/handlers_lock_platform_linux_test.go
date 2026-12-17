//go:build linux

package heartbeat

import (
	"strings"
	"testing"
)

// On Linux the lock is requested from the user helper as the signed-in user,
// so loginctl resolves that user's session rather than root's (which has none).
func TestHandleLockOnThisPlatform_Linux(t *testing.T) {
	if r := lockUserSessionsHere(nil); r.Status != "failed" || !strings.Contains(r.Error, "no signed-in user session") {
		t.Fatalf("no session: got %q %q", r.Status, r.Error)
	}
	s := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 0}}}
	r := lockUserSessionsHere([]sessionLockTarget{{label: "uid 1000", sender: s}})
	if r.Status != "completed" {
		t.Fatalf("with a session: got %q %q", r.Status, r.Error)
	}
	if len(s.calls) != 1 || s.calls[0].command != "loginctl" {
		t.Fatalf("calls = %+v", s.calls)
	}
}
