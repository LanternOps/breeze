//go:build !windows

package helper

import "os"

// newSessionFolderACL is nil here: writeSessionConfig hands the folder to the
// session's user by ownership.
func newSessionFolderACL() sessionFolderACL { return nil }

// createConfigTemp creates the exclusive temp file for a config in dir. The
// reader SID only means something on Windows.
func createConfigTemp(dir, _ string) (*os.File, error) {
	return os.CreateTemp(dir, helperConfigTempPattern)
}

func configReaderSID(string) (string, error) { return "", nil }

func configReplaceable(string) error { return nil }
