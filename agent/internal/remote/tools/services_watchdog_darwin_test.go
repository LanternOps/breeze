//go:build darwin

package tools

import (
	"strings"
	"testing"
)

// StopService must refuse the watchdog before any launchctl call (#13357),
// so this never touches a real job.
func TestStopServiceRefusesMacOSWatchdog(t *testing.T) {
	res := StopService(map[string]any{"name": "com.breeze.watchdog"})
	if res.Status == "completed" || !strings.Contains(res.Error, "watchdog") {
		t.Fatalf("StopService(watchdog) = status %q, error %q; want refused with the reason", res.Status, res.Error)
	}
}
