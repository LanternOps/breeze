//go:build linux

package sessionbroker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"syscall"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

func platformOwnerKeySources() ownerKeySources {
	return ownerKeySources{linuxAccount: linuxAccountForUID}
}

// linuxAccountForUID resolves uid through NSS (getent, as systemAccountEntry
// does) to its name and home directory, then reads the home directory's
// inode. A home directory that does not exist yields an error, so no owner key
// is formed for it.
func linuxAccountForUID(uid uint32) (linuxAccountFacts, error) {
	getent := ""
	for _, p := range getentPaths {
		if fi, statErr := os.Stat(p); statErr == nil && fi.Mode().IsRegular() {
			getent = p
			break
		}
	}
	if getent == "" {
		return linuxAccountFacts{}, fmt.Errorf("%w: getent not available", errAccountDirectoryUnavailable)
	}
	ctx, cancel := context.WithTimeout(context.Background(), accountLookupTimeout)
	defer cancel()
	out, err := procspawn.CommandContext(ctx, getent, "passwd", strconv.FormatUint(uint64(uid), 10)).Output()
	if err != nil {
		return linuxAccountFacts{}, classifyGetentError(ctx, err)
	}
	name, home, err := parsePasswdHome(string(out))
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
