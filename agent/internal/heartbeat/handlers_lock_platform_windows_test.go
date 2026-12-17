//go:build windows

package heartbeat

import (
	"strings"
	"testing"
)

// On Windows the lock is requested from the user helper in the signed-in
// session, never from the service in session 0.
func TestHandleLockOnThisPlatform_Windows(t *testing.T) {
	if r := lockUserSessionsHere(nil); r.Status != "failed" || !strings.Contains(r.Error, "no signed-in user session") {
		t.Fatalf("no session: got %q %q", r.Status, r.Error)
	}
	s := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 0}}}
	r := lockUserSessionsHere([]sessionLockTarget{{label: "session 1", sender: s}})
	if r.Status != "completed" {
		t.Fatalf("with a session: got %q %q", r.Status, r.Error)
	}
	if len(s.calls) != 1 || !strings.HasSuffix(strings.ToLower(s.calls[0].command), `\system32\rundll32.exe`) {
		t.Fatalf("calls = %+v", s.calls)
	}
}
