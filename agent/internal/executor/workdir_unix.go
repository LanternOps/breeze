//go:build !windows

package executor

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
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
// The cache dir itself, and a pre-existing breeze or breeze/scripts
// directory, is refused when it is a symlink, is not a directory, belongs to another account, or is group or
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
	for _, d := range []string{base, breezeDir, dir} {
		if err := refuseUnsafeExistingDir(d); err != nil {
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
// write to. It does not repair anything: EnsurePrivateDir tightens an owned,
// otherwise safe directory to 0700 afterwards.
func refuseUnsafeExistingDir(path string) error {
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
	if perm := info.Mode().Perm(); perm&0o022 != 0 {
		return fmt.Errorf("refusing %s: it is group or world writable (mode %04o)", path, perm)
	}
	return nil
}
