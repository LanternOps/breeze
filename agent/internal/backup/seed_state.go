package backup

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// Persistent state must survive staging changes, under a parent that
// other accounts cannot replace entries in. Never use configured staging.
func (m *BackupManager) protectedJournalDir() (string, bool) {
	if m.seedJournalForTest != "" {
		return m.seedJournalForTest, true
	}
	return resolveJournalDir("")
}

// Both walks must exclude the entire journal trees, including the probe
// shared across configurations. Callers also map these paths through VSS.
func (m *BackupManager) journalExclusions() []string {
	var dirs []string
	if dir, ok := resolveJournalDir(m.GetStagingDir()); ok {
		dirs = append(dirs, dir)
	}
	if dir, ok := m.protectedJournalDir(); ok && (len(dirs) == 0 || dirs[0] != dir) {
		dirs = append(dirs, dir)
	}
	return dirs
}

// A VSS snapshot includes the whole volume, including journals that
// existed when the snapshot was taken. Keep live paths too for mixed walks.
func withJournalShadows(dirs []string, shadows map[string]string) []string {
	if len(shadows) == 0 {
		return dirs
	}
	mapped, _ := rewritePathsForVSS(dirs, shadows, noStagingIdx)
	for i, dir := range mapped {
		if dir != dirs[i] {
			dirs = append(dirs, dir)
		}
	}
	return dirs
}

type seedState struct {
	probe, config *os.Root
}

func (s *seedState) close() {
	_ = s.config.Close()
	_ = s.probe.Close()
}

// Pin both levels before the provider can block. Stale cleanup or delayed
// completion must not create state for an absent series.
func openSeedState(dir string, create bool) (*seedState, error) {
	journalPath := filepath.Dir(filepath.Dir(dir))
	if !create {
		if _, err := os.Lstat(journalPath); err != nil {
			return nil, err
		}
	}
	journal, err := openStateRoot(journalPath)
	if err != nil {
		return nil, err
	}
	defer func() { _ = journal.Close() }()
	if create {
		if err := checkSeedSpace(journal, 0); err != nil {
			return nil, err
		}
	}
	probe, err := openStateChild(journal, "seed", create)
	if err != nil {
		return nil, err
	}
	config, err := openStateChild(probe, filepath.Base(dir), create)
	if err != nil {
		_ = probe.Close()
		return nil, err
	}
	return &seedState{probe, config}, nil
}

func openStateRoot(path string) (*os.Root, error) {
	return openPrivateRoot(path, true)
}

// Only seed inventory requires a reserve before creating the folder.
func openPrivateRoot(path string, reserve bool) (*os.Root, error) {
	if !filepath.IsAbs(path) {
		return nil, &StateDirError{Path: path, Reason: "the state folder path is not absolute"}
	}
	// Before first use, check the volume that will hold the missing tree.
	// Once opened, all further checks use pinned handles.
	if _, err := os.Lstat(path); reserve && errors.Is(err, os.ErrNotExist) {
		parent := filepath.Dir(path)
		for {
			err = extsort.CheckSpace(parent, 0, seedParentFreeSpace)
			if !errors.Is(err, os.ErrNotExist) || filepath.Dir(parent) == parent {
				break
			}
			parent = filepath.Dir(parent)
		}
		if err != nil {
			return nil, err
		}
	}
	root, err := openSpoolLeaf(path)
	if localDiskFull(err) {
		return nil, localWriteError(err)
	}
	if err != nil {
		return nil, &StateDirError{Path: path, Reason: "Cannot use this backup folder. Ask your administrator to check that the backup service owns it and only the service and administrators can access it. (reason: " + err.Error() + ")"}
	}
	return root, nil
}

// Only create missing children. Never tighten permissions on an existing
// directory and thereby trust files planted while it was shared.
func openStateChild(parent *os.Root, name string, create bool) (*os.Root, error) {
	path := filepath.Join(parent.Name(), name)
	info, err := parent.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		if !create {
			return nil, err
		}
		if err := checkSeedSpace(parent, 0); err != nil {
			return nil, err
		}
		if err := securefs.EnsurePrivateDirInRoot(parent, name); err != nil {
			return nil, localWriteError(err)
		}
		info, err = parent.Lstat(name)
	}
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || isReparsePoint(info) {
		return nil, &StateDirError{Path: path, Reason: "expected a private directory"}
	}
	root, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	if err := verifySpoolRoot(root, info); err != nil {
		_ = root.Close()
		return nil, &StateDirError{Path: path, Reason: err.Error()}
	}
	return root, nil
}

func stateFileExists(root *os.Root, name string) (bool, error) {
	info, err := root.Lstat(name)
	return regularOrMissing(filepath.Join(root.Name(), name), info, err)
}

// Use the spool lock's process claim and OS lock, with a strict no-follow
// open even for links pointing back into the same private directory.
func lockSeedFile(root *os.Root, name string) (func(), error) {
	return acquireFileLock(filepath.Join(root.Name(), name), func() (*os.File, error) {
		exists, err := stateFileExists(root, name)
		if err != nil {
			return nil, err
		}
		if !exists {
			if err := checkSeedSpace(root, 0); err != nil {
				return nil, err
			}
			f, err := root.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
			if !errors.Is(err, os.ErrExist) {
				return f, localWriteError(err)
			}
		}
		return securefs.OpenRegularInRoot(root, name, true)
	})
}

var seedParentFreeSpace extsort.FreeSpace
var checkSeedSpace = seedinventory.CheckStateSpace
var syncSeedFile = (*os.File).Sync

var errDamagedRecord = errors.New("damaged seed state record")

// readSeedRecord reads one of our own records. A power cut can leave it empty,
// cut off or full of zero bytes, and it must not end every later run. Warn
// and return errDamagedRecord, so that the caller goes on without the record.
// A file that cannot be read stays an error of the run.
func readSeedRecord(dir *os.Root, name string, decode func([]byte) error) error {
	if exists, err := stateFileExists(dir, name); err != nil {
		return err
	} else if !exists {
		return os.ErrNotExist
	}
	data, err := securefs.ReadRegularInRoot(dir, name)
	if err != nil {
		return err
	}
	if err := decode(data); err != nil {
		log.Warn("a saved backup state file is damaged, continuing without it", "path", filepath.Join(dir.Name(), name), "error", err)
		return errDamagedRecord
	}
	return nil
}

// Install a complete record in the same pinned directory. Only remove
// temporary files we created. The caller checks any stale or final entry.
func writeSeedRecord(dir *os.Root, tmp, name string, value any, syncFile bool) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return writeSeedBytes(dir, tmp, name, data, syncFile)
}

func writeSeedBytes(dir *os.Root, tmp, name string, data []byte, syncFile bool) error {
	if err := checkSeedSpace(dir, uint64(len(data))); err != nil {
		return err
	}
	f, err := dir.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return localWriteError(err)
	}
	_, err = f.Write(data)
	if err == nil && syncFile {
		err = syncSeedFile(f)
	}
	err = errors.Join(err, f.Close())
	if err == nil {
		_, err = stateFileExists(dir, name)
	}
	if err == nil {
		err = dir.Rename(tmp, name)
	}
	if err != nil {
		_ = dir.Remove(tmp)
	}
	return localWriteError(err)
}
