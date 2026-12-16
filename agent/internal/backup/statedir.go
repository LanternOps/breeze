package backup

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// ErrUntrustedStateDir reports a state folder, or a file in it, that a
// SYSTEM/root helper must not act on: the folder is not private to SYSTEM and
// Administrators (root off Windows), or a path in it is a link, a reparse
// point or not a regular file. Nothing at such a path is repaired, followed or
// removed; an operator decides.
var ErrUntrustedStateDir = errors.New("state folder is not trusted")

// StateDirError is a refused state folder or state file. It wraps
// ErrUntrustedStateDir.
type StateDirError struct {
	// Path is the folder or the file that was refused.
	Path string
	// Reason says why, without the path.
	Reason string
}

func (e *StateDirError) Error() string {
	return fmt.Sprintf("%s: %s", e.Path, e.Reason)
}

func (e *StateDirError) Unwrap() error { return ErrUntrustedStateDir }

// TrustedStateDir makes dir usable as a private state folder of a privileged
// helper, or says why it is not.
//
// A missing dir is created, with any missing parents, by
// securefs.EnsurePrivateDir (no symlink or reparse point accepted anywhere in
// its path; private to its owner, which must be this process's account). A
// folder this call created is empty, so it holds nothing planted: created is
// true.
//
// An existing dir is only verified, with securefs.CheckPrivateDir (owner,
// privacy, no symlink or reparse point), and never repaired: repairing the
// permissions of a folder someone else could write would bless whatever was
// planted in it meanwhile. Every refusal is a *StateDirError.
func TrustedStateDir(dir string) (created bool, err error) {
	if !filepath.IsAbs(dir) {
		return false, &StateDirError{Path: dir, Reason: "the state folder path is not absolute"}
	}
	fi, err := os.Lstat(dir)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		if err := securefs.EnsurePrivateDir(dir); err != nil {
			return false, &StateDirError{Path: dir, Reason: fmt.Sprintf("it could not be created private: %v", err)}
		}
		return true, nil
	case err != nil:
		return false, &StateDirError{Path: dir, Reason: fmt.Sprintf("it cannot be inspected: %v", err)}
	case fi.Mode()&fs.ModeSymlink != 0 || isReparsePoint(fi):
		return false, &StateDirError{Path: dir, Reason: "it is a link or reparse point, not a folder"}
	case !fi.IsDir():
		return false, &StateDirError{Path: dir, Reason: "it is not a folder"}
	}
	if err := securefs.CheckPrivateDir(dir); err != nil {
		return false, &StateDirError{Path: dir, Reason: err.Error()}
	}
	return false, nil
}

// LstatRegularOrMissing checks a state file's path without following it:
// missing is (false, nil), a regular file is (true, nil). A symlink, a
// reparse point, a directory or any other non-regular file is a
// *StateDirError, and it is left where it is (never removed or followed).
func LstatRegularOrMissing(path string) (exists bool, err error) {
	fi, err := os.Lstat(path)
	return regularOrMissing(path, fi, err)
}

// regularOrMissing classifies an Lstat result (from os.Lstat or Root.Lstat)
// the way LstatRegularOrMissing documents.
func regularOrMissing(path string, fi os.FileInfo, err error) (exists bool, _ error) {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return false, nil
	case err != nil:
		return false, &StateDirError{Path: path, Reason: fmt.Sprintf("it cannot be inspected: %v", err)}
	case fi.Mode()&fs.ModeSymlink != 0 || isReparsePoint(fi):
		return false, &StateDirError{Path: path, Reason: "it is a link or reparse point, not a regular file (left as is)"}
	case !fi.Mode().IsRegular():
		return false, &StateDirError{Path: path, Reason: fmt.Sprintf("it is not a regular file (%s; left as is)", fi.Mode().Type())}
	}
	return true, nil
}
