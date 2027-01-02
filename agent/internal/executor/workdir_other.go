//go:build !linux

package executor

import "os"

// userPrivateWorkDir on macOS and Windows is the temp directory, which is
// already private to the user there: launchd gives each user its own $TMPDIR
// and %TEMP% lives in the user's profile. That is where the helper ended up
// before #14737 too, because the agent's data directory does not let the
// helper's user in (0700 root on macOS; on Windows the data folder's
// descriptor grants BUILTIN\Users nothing, permissions_windows.go
// windowsProgramDataDirSDDL), so os.MkdirAll failed and New fell back to the
// temp directory. NewForUserHelper now picks it directly instead of by that
// failure.
func userPrivateWorkDir() (string, error) {
	dir := os.TempDir()
	if err := probeWorkDir(dir); err != nil {
		return "", err
	}
	return dir, nil
}
