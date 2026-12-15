package helper

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/atomicrename"
)

const helperConfigTempPattern = "helper_config.*.yaml.tmp"

// chownConfigFile is a test seam over (*os.File).Chown.
var chownConfigFile = func(f *os.File, uid int) error { return f.Chown(uid, -1) }

// writeHelperConfigFile replaces path with data for a per-session config, in a
// directory the session's user can add files to. It uses an exclusive temp so a
// pre-existing path is never opened for writing, and mode is set on the open
// descriptor. The rename swaps the directory entry at path itself, never what
// that entry points to. Off Windows the file goes to the directory's owner, the
// session user, because Assist runs as that user and must read it (#13233). If that chown
// fails, the file stays the Agent's and is still written: Assist then starts
// with its defaults rather than not at all.
//
// On Windows the file instead carries its own access list: SYSTEM and
// Administrators, plus read for the user the folder is already open to (#14048).
// When that user cannot be read, the file is still written, without them: the
// service opens it again on its first heartbeat after a restart.
func writeHelperConfigFile(path string, data []byte, mode os.FileMode) error {
	reader, err := configReaderSID(filepath.Dir(path))
	if err != nil {
		log.Warn("could not tell which user reads the Assist config; writing it without them", "path", path, "error", err.Error())
	}
	return writeHelperConfigFileFor(path, data, mode, reader)
}

// writeHelperConfigFileFor is writeHelperConfigFile with the Windows reader
// named by the caller ("" for none).
func writeHelperConfigFileFor(path string, data []byte, mode os.FileMode, readerSID string) (err error) {
	f, err := createConfigTemp(filepath.Dir(path), readerSID)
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
		if cerr := chownConfigFile(f, uid); cerr != nil {
			log.Warn("could not give the Assist config to its session user", "path", path, "uid", uid, "error", cerr.Error())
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
	if err = configReplaceable(path); err != nil {
		return fmt.Errorf("replace config: %w", err)
	}
	// Assist reads this file while it runs. Replace does not fail on such a
	// reader where Windows supports POSIX renames (build 14393 and later).
	if err = atomicrename.Replace(tmp, path); err != nil {
		return fmt.Errorf("rename config: %w", err)
	}
	return nil
}
