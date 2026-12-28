//go:build linux

package tools

import (
	"os"
	"strings"
	"testing"
)

func TestIsAgentServiceUnitSuffix(t *testing.T) {
	tests := []struct {
		input string
		want  bool
	}{
		{"breeze-agent", true},
		{"breeze-agent.service", true},
		{"BREEZE-AGENT.SERVICE", true},
		{"breeze-agent.socket", false},
		{"nginx", false},
		{"nginx.service", false},
	}
	for _, tt := range tests {
		if got := isAgentService(tt.input); got != tt.want {
			t.Errorf("isAgentService(%q) = %v, want %v", tt.input, got, tt.want)
		}
	}
}

func TestStopServiceBlocksAgentServiceUnitName(t *testing.T) {
	// If the guard breaks, the stop must not reach the real agent on the test machine.
	calls := fakeSystemctl(t)
	result := StopService(map[string]any{"name": "breeze-agent.service"})
	if result.Status != "failed" || !strings.Contains(result.Error, "cannot stop the Breeze agent service") {
		t.Errorf("StopService(breeze-agent.service) = status %q error %q, want the agent guard refusal", result.Status, result.Error)
	}
	if got, _ := os.ReadFile(calls); len(got) != 0 {
		t.Errorf("systemctl was called: %s", got)
	}
}
