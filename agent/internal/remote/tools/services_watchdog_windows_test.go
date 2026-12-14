//go:build windows

package tools

import (
	"strings"
	"testing"
)

// StopService must refuse the watchdog before the service manager is opened
// (#13428), so this never touches a real service.
func TestStopServiceRefusesWindowsWatchdog(t *testing.T) {
	for _, name := range []string{"BreezeWatchdog", "breezewatchdog"} {
		res := StopService(map[string]any{"name": name})
		if res.Status == "completed" || !strings.Contains(res.Error, "cannot stop the Breeze watchdog") {
			t.Errorf("StopService(%q) = status %q, error %q; want refused with the reason", name, res.Status, res.Error)
		}
	}
}
