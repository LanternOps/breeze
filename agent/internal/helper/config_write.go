package helper

import (
	"fmt"
	"os"
	"path/filepath"
)

const helperConfigTempPattern = "helper_config.*.yaml.tmp"

// chownConfigFile is a test seam over (*os.File).Chown.
var chownConfigFile = func(f *os.File, uid int) error { return f.Chown(uid, -1) }

// writeHelperConfigFile replaces path with data for a per-session config, whose
// directory belongs to the session's user. It uses an exclusive temp so a
// pre-existing path is never opened for writing, and mode is set on the open
// descriptor. The rename swaps the directory entry at path itself, never what
// that entry points to. The file goes to the directory's owner, the session user,
// because Assist runs as that user and must read it (#13233).
func writeHelperConfigFile(path string, data []byte, mode os.FileMode) (err error) {
	f, err := os.CreateTemp(filepath.Dir(path), helperConfigTempPattern)
	if err != nil {
		return fmt.Errorf("create temp config: %w", err)
	}
	tmp := f.Name()
	defer func() {
		if err != nil {
			_ = f.Close() // already closed if the rename failed; harmless
			_ = os.Remove(tmp)
		}
	}()

	if err = f.Chmod(mode); err != nil {
		return fmt.Errorf("set temp config mode: %w", err)
	}
	if uid := dirOwnerUID(filepath.Dir(path)); uid >= 0 {
		if err = chownConfigFile(f, uid); err != nil {
			return fmt.Errorf("set temp config owner: %w", err)
		}
	}
	if _, err = f.Write(data); err != nil {
		return fmt.Errorf("write temp config: %w", err)
	}
	if err = f.Sync(); err != nil {
		return fmt.Errorf("sync temp config: %w", err)
	}
	if err = f.Close(); err != nil {
		return fmt.Errorf("close temp config: %w", err)
	}
	if err = os.Rename(tmp, path); err != nil {
		return fmt.Errorf("rename config: %w", err)
	}
	return nil
}
