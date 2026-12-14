//go:build !windows

package agentfile

import (
	"errors"
	"os"
	"syscall"
)

// openChecked opens path without following a link at its final component and
// checks the opened handle: a regular file, one name, owned by this
// process's effective user (root for the installed agent), and not writable
// by every account. Group write is allowed: it is part of the agent's own
// layout on macOS, and the group of a root-owned file is the installer's
// choice (the start-up take-back uses the same rule).
func openChecked(path string) (*os.File, os.FileInfo, error) {
	before, err := os.Lstat(path)
	if err != nil {
		return nil, nil, err
	}
	if before.Mode()&os.ModeSymlink != 0 || !before.Mode().IsRegular() {
		return nil, nil, refuse(path, "not a regular file")
	}
	// O_NONBLOCK keeps a special file swapped in after the Lstat from
	// blocking the open; it does not change reads of a regular file.
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) {
			return nil, nil, refuse(path, "a link")
		}
		return nil, nil, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	if err := checkOpened(path, before, info); err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	return f, info, nil
}

// checkOpened checks the handle's own metadata.
func checkOpened(path string, before, info os.FileInfo) error {
	if !info.Mode().IsRegular() || !os.SameFile(before, info) {
		return refuse(path, "changed while it was opened")
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return refuse(path, "owner unknown")
	}
	return checkStat(path, st, uint32(os.Geteuid()))
}

func checkStat(path string, st *syscall.Stat_t, agentUID uint32) error {
	if st.Nlink != 1 {
		return refuse(path, "has %d names", st.Nlink)
	}
	if st.Uid != agentUID {
		return refuse(path, "owned by uid %d, not uid %d", st.Uid, agentUID)
	}
	if uint32(st.Mode)&0o002 != 0 {
		return refuse(path, "every account may write it")
	}
	return nil
}

// removeChecked removes path after checking it as openChecked does. The
// data folder these files live in is root's alone, so the name cannot be
// changed between the check and the removal; os.Remove removes a name and
// never follows a link.
func removeChecked(path string) error {
	f, _, err := openChecked(path)
	if err != nil {
		return err
	}
	_ = f.Close()
	return os.Remove(path)
}
