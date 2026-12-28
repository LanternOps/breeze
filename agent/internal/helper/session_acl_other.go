//go:build !windows

package helper

import (
	"errors"
	"os"
)

// newSessionFolderACL is nil here: writeSessionConfig hands the folder to the
// session's user by ownership.
func newSessionFolderACL() sessionFolderACL { return nil }

func createConfigTemp(dir string) (*os.File, error) {
	return os.CreateTemp(dir, helperConfigTempPattern)
}

func configReaderSID(string) (string, error) { return "", nil }

func grantConfigReader(string, string) error { return nil }

func configReplaceable(string) error { return nil }

// heldByAnotherProcess reports whether err came from a file or folder someone
// else has open. Off Windows an open file does not stop a write.
func heldByAnotherProcess(err error) bool { return errors.Is(err, errFolderBusy) }
