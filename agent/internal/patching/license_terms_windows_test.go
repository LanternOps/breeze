//go:build windows

package patching

import (
	"testing"

	"github.com/breeze-rmm/agent/internal/config"
)

func TestAutoAcceptLicenseTermsFileOrPolicy(t *testing.T) {
	on := config.Default()
	on.PatchAutoAcceptEula = true
	tests := []struct {
		name         string
		cfg          *config.Config
		policy, want bool
	}{
		{"neither", config.Default(), false, false},
		{"policy", config.Default(), true, true},
		{"file", on, false, true},
		{"no config, policy", nil, true, true},
		{"no config", nil, false, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w := NewWindowsUpdateProvider(tt.cfg)
			w.SetAutoAcceptLicenseTerms(tt.policy)
			if got := w.autoAcceptsLicenseTerms(); got != tt.want {
				t.Errorf("autoAcceptsLicenseTerms() = %v, want %v", got, tt.want)
			}
		})
	}
}
