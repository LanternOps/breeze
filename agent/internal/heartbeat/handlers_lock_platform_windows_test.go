//go:build windows

package heartbeat

import (
	"context"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// On Windows the lock is requested from the user helper in the signed-in
// session, never from the service in session 0.
func TestHandleLockOnThisPlatform_Windows(t *testing.T) {
	stubWindowsSessions(t, nil, nil)
	r := handleLock(&Heartbeat{}, Command{ID: "c1", Type: tools.CmdLock})
	if r.Status != "failed" || r.Error != errNobodySignedIn.Error() {
		t.Fatalf("no session: got %q %q", r.Status, r.Error)
	}
	stubLockState(t, lockState{locked: true, known: true})
	s := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 0}}}
	r = lockUserSessions(context.Background(), []sessionLockTarget{helperLockTarget("session 1 (ana)", "1", s)})
	if r.Status != "completed" {
		t.Fatalf("with a session: got %q %q", r.Status, r.Error)
	}
	if len(s.calls) != 1 || !strings.HasSuffix(strings.ToLower(s.calls[0].command), `\system32\rundll32.exe`) {
		t.Fatalf("calls = %+v", s.calls)
	}
}
