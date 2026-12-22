package tools

import (
	"slices"
	"testing"

	"github.com/breeze-rmm/agent/internal/flashguard"
)

// #14541 item 4: a flash guard restart hold admits restarts by the name each
// caller passes to the guard. A renamed command would be held by the hold it
// is meant to end; safe mode and shutdown must stay held.
func TestRestartHoldNamesMatchTheCommands(t *testing.T) {
	for _, name := range []string{CmdReboot, CmdForceReboot} {
		if !slices.Contains(flashguard.RestartActions, name) {
			t.Errorf("%q is not admitted during a restart hold", name)
		}
	}
	for _, name := range []string{CmdShutdown, CmdRebootSafeMode} {
		if slices.Contains(flashguard.RestartActions, name) {
			t.Errorf("%q must stay held during a restart hold", name)
		}
	}
}
