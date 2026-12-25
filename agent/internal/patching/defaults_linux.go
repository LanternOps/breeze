//go:build linux

package patching

import (
	"os/exec"

	"github.com/breeze-rmm/agent/internal/config"
)

// NewDefaultManager creates a patch manager with providers available on Linux.
func NewDefaultManager(_ *config.Config) *PatchManager {
	return NewPatchManager(linuxProviders(exec.LookPath, "/var/lib/dpkg")...)
}
