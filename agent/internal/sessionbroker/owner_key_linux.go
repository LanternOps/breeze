//go:build linux

package sessionbroker

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"syscall"
)

func platformOwnerKeySources() ownerKeySources {
	return ownerKeySources{linuxAccount: linuxAccountForUID}
}

// linuxAccountForUID resolves uid through NSS (getent, as systemAccountEntry
// does) to its name and home directory, then reads the home directory's
// inode. A home directory that does not exist yields an error, so no owner key
// is formed for it.
func linuxAccountForUID(uid uint32) (linuxAccountFacts, error) {
	id := strconv.FormatUint(uint64(uid), 10)
	out, err := lookupPasswdRecord(id)
	if err != nil {
		return linuxAccountFacts{}, err
	}
	name, home, err := parsePasswdHome(out, id)
	if err != nil {
		return linuxAccountFacts{}, err
	}
	fi, err := os.Stat(home)
	if err != nil {
		return linuxAccountFacts{}, fmt.Errorf("home directory: %w", err)
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || !fi.IsDir() {
		return linuxAccountFacts{}, errors.New("home directory is not a directory")
	}
	return linuxAccountFacts{Username: name, HomeInode: uint64(st.Ino)}, nil //nolint:unconvert // Ino width differs by arch
}
