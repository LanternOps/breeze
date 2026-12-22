//go:build darwin

package heartbeat

import (
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// macOS has no supported way for the agent to lock a signed-in user's screen,
// so lock is refused with a clear reason, whether or not anyone is signed in.
func TestHandleLockOnThisPlatform_Darwin(t *testing.T) {
	r := handleLock(&Heartbeat{}, Command{ID: "c1", Type: tools.CmdLock})
	if r.Status != "failed" || !strings.Contains(r.Error, "not supported on macOS") {
		t.Fatalf("got %q %q", r.Status, r.Error)
	}
}
