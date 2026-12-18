//go:build linux

package heartbeat

import (
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/patching/linuxsession"
	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// On Linux the daemon asks logind to lock each graphical session by ID; root
// belongs to no session, so an ID-less lock-session would lock nothing.
func TestHandleLockOnThisPlatform_Linux(t *testing.T) {
	stubLinuxSessions(t, nil, false, nil, nil)
	r := handleLock(&Heartbeat{}, Command{ID: "c1", Type: tools.CmdLock})
	if r.Status != "failed" || !strings.Contains(r.Error, "no signed-in graphical session") {
		t.Fatalf("no session: got %q %q", r.Status, r.Error)
	}

	var locked []string
	stubLinuxSessions(t, []linuxsession.GraphicalSession{{ID: "5", Username: "ana", UID: "1000"}}, false, nil,
		func(id string) error { locked = append(locked, id); return nil })
	r = handleLock(&Heartbeat{}, Command{ID: "c2", Type: tools.CmdLock})
	if r.Status != "completed" {
		t.Fatalf("with a session: got %q %q", r.Status, r.Error)
	}
	if strings.Join(locked, ",") != "5" {
		t.Fatalf("locked = %v, want session 5", locked)
	}
}
