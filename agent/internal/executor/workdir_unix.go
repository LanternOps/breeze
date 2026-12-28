//go:build !windows

package executor

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"syscall"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// privateCacheWorkDir returns <user cache dir>/breeze/scripts
// (~/.cache/breeze/scripts on Linux), created 0700 by and for the user running
// this process.
//
// The user cache dir is used rather than $XDG_RUNTIME_DIR or a fixed name
// under /tmp: it is in the user's own home, so no other local account can
// pre-create it (a fixed /tmp name can be squatted), it persists like the
// agent's <data dir>/scripts does, and it depends neither on a session
// variable that is missing outside a logind session nor on a size-limited
// tmpfs.
//
// The cache dir is resolved through links once; the resolved directory must
// belong to this user and must not be world writable, nor group writable
// unless the group is the user's private group (userPrivateGroupWriteAllowed).
// A pre-existing breeze or breeze/scripts directory is refused when it is a
// symlink, is not a directory, belongs to another account, or is group or
// world writable: another account must not be able to plant or swap files in
// the directory scripts start in. The final directory is then created or
// opened without following any link (securefs.EnsurePrivateDir), set to 0700,
// verified owner-only with no extended ACL (securefs.CheckPrivateDir) and
// probed for use.
func privateCacheWorkDir() (string, error) {
	base, err := os.UserCacheDir()
	if err != nil {
		return "", fmt.Errorf("resolve user cache directory: %w", err)
	}
	if !filepath.IsAbs(base) {
		return "", fmt.Errorf("user cache directory %q is not absolute", base)
	}
	if err := os.MkdirAll(base, 0o700); err != nil {
		return "", fmt.Errorf("create user cache directory: %w", err)
	}
	// Resolve links in the home prefix once (for example /home -> /var/home
	// on image-based distributions): securefs refuses any link along the
	// path on Linux. The resolved cache dir itself must then belong to this
	// user and be writable by nobody else, and breeze and breeze/scripts
	// below it are opened without following links.
	base, err = filepath.EvalSymlinks(base)
	if err != nil {
		return "", fmt.Errorf("resolve user cache directory: %w", err)
	}
	breezeDir := filepath.Join(base, "breeze")
	dir := filepath.Join(breezeDir, "scripts")
	if err := refuseUnsafeExistingDir(base, userPrivateGroupWriteAllowed); err != nil {
		return "", err
	}
	for _, d := range []string{breezeDir, dir} {
		if err := refuseUnsafeExistingDir(d, nil); err != nil {
			return "", err
		}
	}
	if err := securefs.EnsurePrivateDir(dir); err != nil {
		return "", fmt.Errorf("create %s: %w", dir, err)
	}
	if err := securefs.CheckPrivateDir(dir); err != nil {
		return "", fmt.Errorf("verify %s: %w", dir, err)
	}
	if err := probeWorkDir(dir); err != nil {
		return "", fmt.Errorf("%s: %w", dir, err)
	}
	return dir, nil
}

// refuseUnsafeExistingDir accepts a missing path (it is created later, 0700,
// by this user) or a real directory this user owns that no other account can
// write to. allowGroupWrite, when set, may accept a group-writable directory
// for its group id; world-writable is always refused. It does not repair
// anything: EnsurePrivateDir tightens an owned, otherwise safe directory to
// 0700 afterwards.
func refuseUnsafeExistingDir(path string, allowGroupWrite func(gid uint32) bool) error {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("inspect %s: %w", path, err)
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		return fmt.Errorf("refusing %s: it is a symlink", path)
	}
	if !info.IsDir() {
		return fmt.Errorf("refusing %s: it is not a directory", path)
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return fmt.Errorf("refusing %s: cannot read its owner", path)
	}
	if int(st.Uid) != os.Geteuid() {
		return fmt.Errorf("refusing %s: it is owned by uid %d, not uid %d", path, st.Uid, os.Geteuid())
	}
	perm := info.Mode().Perm()
	if perm&0o002 != 0 {
		return fmt.Errorf("refusing %s: it is world writable (mode %04o)", path, perm)
	}
	if perm&0o020 != 0 && (allowGroupWrite == nil || !allowGroupWrite(st.Gid)) {
		return fmt.Errorf("refusing %s: it is group writable (mode %04o, gid %d)", path, perm, st.Gid)
	}
	return nil
}

// userPrivateGroupWriteAllowed accepts group write on the user cache dir only
// when its group is this user's private group: the user's primary group,
// named after the user. Distributions that give each user such a group
// (Ubuntu, Debian, Fedora) default to umask 002, so ~/.cache is often 0775
// there. A shared primary group (for example "users") is not accepted. A
// lookup that fails refuses.
//
// The rule relies on the convention that a private group has no other
// member; it does not enumerate members (os/user cannot, and NSS sources
// vary). An administrator who adds another account to a user's private group
// has already given that account write access to the user's group-writable
// files.
func userPrivateGroupWriteAllowed(gid uint32) bool {
	u, err := user.Current()
	if err != nil {
		return false
	}
	g, err := user.LookupGroupId(strconv.FormatUint(uint64(gid), 10))
	if err != nil {
		return false
	}
	return isUserPrivateGroup(gid, uint32(os.Getegid()), u.Username, u.Gid, g.Name, g.Gid)
}

// isUserPrivateGroup is the decision behind userPrivateGroupWriteAllowed,
// separated from the account lookups so each clause can be tested.
func isUserPrivateGroup(gid, egid uint32, username, userGid, groupName, groupGid string) bool {
	return gid == egid && groupName == username && userGid == groupGid
}
