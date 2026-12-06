//go:build linux

package sessionbroker

import (
	"errors"
	"fmt"
	"strconv"
	"time"

	"golang.org/x/sys/unix"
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
	return linuxHomeFacts(name, home)
}

func linuxHomeFacts(name, home string) (linuxAccountFacts, error) {
	fd, err := unix.Open(home, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return linuxAccountFacts{}, fmt.Errorf("home directory: %w", err)
	}
	defer func() { _ = unix.Close(fd) }()
	var stat unix.Statx_t
	err = unix.Statx(fd, "", unix.AT_EMPTY_PATH, unix.STATX_INO|unix.STATX_BTIME, &stat)
	facts := linuxAccountFacts{Username: name}
	if err == nil {
		if stat.Mask&unix.STATX_BTIME != 0 {
			birth := time.Unix(stat.Btime.Sec, int64(stat.Btime.Nsec)).UTC()
			facts.HomeBirthTime = &birth
		}
		if stat.Mask&unix.STATX_INO != 0 {
			facts.HomeInode = stat.Ino
			return facts, nil
		}
	} else if !errors.Is(err, unix.ENOSYS) && !errors.Is(err, unix.EOPNOTSUPP) && !errors.Is(err, unix.EPERM) {
		return linuxAccountFacts{}, err
	}
	var basic unix.Stat_t
	if err := unix.Fstat(fd, &basic); err != nil {
		return linuxAccountFacts{}, err
	}
	facts.HomeInode = uint64(basic.Ino)
	return facts, nil
}
