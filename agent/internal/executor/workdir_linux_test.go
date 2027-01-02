//go:build linux

package executor

import (
	"os"
	"path/filepath"
	"testing"
)

// On Linux the unprivileged helper works in <user cache dir>/breeze/scripts,
// never in the agent's data dir, even when that directory exists.
func TestNewForUserHelperUsesTheUserCacheDirOnLinux(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("a privileged helper keeps the agent's directory")
	}
	base := isolateUserDirs(t)
	e := NewForUserHelper()
	if want := filepath.Join(base, "breeze", "scripts"); e.workDir != want {
		t.Fatalf("workDir = %q, want %q", e.workDir, want)
	}
	requirePrivateOwnedDir(t, e.workDir)
}
