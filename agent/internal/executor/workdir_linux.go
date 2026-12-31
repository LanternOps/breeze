//go:build linux

package executor

// userPrivateWorkDir on Linux is <user cache dir>/breeze/scripts. The temp
// directory is not private here: os.TempDir is usually the shared /tmp.
func userPrivateWorkDir() (string, error) {
	return privateCacheWorkDir()
}
