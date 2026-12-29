//go:build !windows

package security

import (
	"os"
	"syscall"
)

const recordedModeBits = os.ModePerm | os.ModeSetuid | os.ModeSetgid | os.ModeSticky

// rightsOf reads the mode and the owner of a file from its open handle's info.
func rightsOf(info os.FileInfo) fileRights {
	mode := uint32(info.Mode() & recordedModeBits)
	rights := fileRights{Mode: &mode}
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		uid, gid := st.Uid, st.Gid
		rights.UID, rights.GID = &uid, &gid
	}
	return rights
}

// applyRights gives an open file the recorded owner, then the recorded mode: a
// change of the owner clears the set-ID bits. What was not recorded, or is
// right already, is not touched; not every volume keeps owners.
func applyRights(f *os.File, want fileRights) error {
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if st, ok := info.Sys().(*syscall.Stat_t); ok && want.UID != nil && want.GID != nil &&
		(st.Uid != *want.UID || st.Gid != *want.GID) {
		if err := f.Chown(int(*want.UID), int(*want.GID)); err != nil {
			return err
		}
	}
	if want.Mode == nil {
		return nil
	}
	mode := os.FileMode(*want.Mode) & recordedModeBits
	if info, err = f.Stat(); err != nil {
		return err
	}
	if info.Mode()&recordedModeBits == mode {
		return nil
	}
	return f.Chmod(mode)
}
