//go:build linux

package tools

import (
	"os"
	"strings"
	"testing"
)

// StopService must refuse the watchdog unit before any systemctl call
// (#13428); Start and Restart must still reach systemctl.
func TestStopServiceRefusesLinuxWatchdog(t *testing.T) {
	calls := fakeSystemctl(t)

	for _, name := range []string{"breeze-watchdog", "breeze-watchdog.service"} {
		res := StopService(map[string]any{"name": name})
		if res.Status == "completed" || !strings.Contains(res.Error, "cannot stop the Breeze watchdog") {
			t.Errorf("StopService(%q) = status %q, error %q; want refused with the reason", name, res.Status, res.Error)
		}
	}
	if got, _ := os.ReadFile(calls); len(got) != 0 {
		t.Fatalf("StopService(watchdog) reached systemctl: %q", got)
	}

	if res := RestartService(map[string]any{"name": "breeze-watchdog"}); res.Status != "completed" {
		t.Errorf("RestartService(breeze-watchdog) = status %q, error %q; want completed", res.Status, res.Error)
	}
	if res := StartService(map[string]any{"name": "breeze-watchdog.service"}); res.Status != "completed" {
		t.Errorf("StartService(breeze-watchdog.service) = status %q, error %q; want completed", res.Status, res.Error)
	}
	got, _ := os.ReadFile(calls)
	if want := "restart -- breeze-watchdog.service\nstart -- breeze-watchdog.service\n"; string(got) != want {
		t.Errorf("systemctl calls = %q, want %q", got, want)
	}
}
