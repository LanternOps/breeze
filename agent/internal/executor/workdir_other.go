//go:build !linux

package executor

import "os"

// userPrivateWorkDir on macOS and Windows is the temp directory, which is
// already private to the user there: launchd gives each user its own $TMPDIR
// and %TEMP% lives in the user's profile. That is where the helper has always
// worked on these platforms. The agent's data directory is not usable by the
// helper's user there either (0700 root on macOS, no access for BUILTIN\Users
// on Windows), so os.MkdirAll failed and New fell back to the temp directory;
// NewForUserHelper now picks it directly instead of by that failure.
func userPrivateWorkDir() (string, error) {
	dir := os.TempDir()
	if err := probeWorkDir(dir); err != nil {
		return "", err
	}
	return dir, nil
}
