//go:build linux

package tools

import (
	"testing"

	"github.com/breeze-rmm/agent/internal/wire"
)

// #13646: each refusal carries a code, so the API answers 422 and not 500.
func TestRefuseSystemStateUnitCarriesCode(t *testing.T) {
	for name, want := range map[string]wire.CommandErrorCode{
		"*.service":     wire.ErrCodeInvalidArgument,
		"reboot.target": wire.ErrCodeProtectedService,
		"system.slice":  wire.ErrCodeProtectedService,
	} {
		if got := errorCodeOf(refuseSystemStateUnit(name)); got != want {
			t.Errorf("refuseSystemStateUnit(%q) code = %q, want %q", name, got, want)
		}
	}
}
