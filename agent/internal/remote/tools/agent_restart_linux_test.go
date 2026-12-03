//go:build linux

package tools

import (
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
	result := StopService(map[string]any{"name": "breeze-agent.service"})
	if result.Status != "failed" || !strings.Contains(result.Error, "cannot stop the Breeze agent service") {
		t.Errorf("StopService(breeze-agent.service) = status %q error %q, want the agent guard refusal", result.Status, result.Error)
	}
}
