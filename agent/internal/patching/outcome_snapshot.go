package patching

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Snapshot phases.
const (
	// SnapshotPhaseBefore: the before-read is saved; nothing has been run.
	SnapshotPhaseBefore = "before"
	// SnapshotPhaseInstalling: the install is about to run or running.
	SnapshotPhaseInstalling = "installing"
	// SnapshotPhaseRestoring: the one restore install is about to run or
	// running. A snapshot in this phase is never restored again.
	SnapshotPhaseRestoring = "restoring"
)

// maxSnapshotFileBytes caps one snapshot read. A real one is a few hundred
// bytes; anything larger is not ours and is treated as corrupt.
const maxSnapshotFileBytes = 64 << 10

// OutcomeSnapshot is the before-read of one verified install, saved to disk
// before the install starts so an outcome can still be settled when the
// installer reboots the machine or kills the agent (#14130, plan P5).
type OutcomeSnapshot struct {
	CommandID        string            `json:"commandId"`
	Provider         string            `json:"provider"`
	PackageID        string            `json:"packageId"`
	PatchRef         map[string]string `json:"patchRef,omitempty"` // id, source, externalId, title
	Before           PackageRead       `json:"before"`
	Registry         []RegistryRef     `json:"registry,omitempty"`
	ExpectedVersion  string            `json:"expectedVersion,omitempty"`
	ActedVersion     string            `json:"actedVersion,omitempty"`
	RestoreOnMissing bool              `json:"restoreOnMissing,omitempty"`
	Phase            string            `json:"phase"`
	SavedAt          time.Time         `json:"savedAt"`
}

// SnapshotStore keeps snapshots keyed by command, provider and package, so
// two installs of one package at once never overwrite each other.
type SnapshotStore interface {
	Save(OutcomeSnapshot) error
	ListByCommand(commandID string) ([]OutcomeSnapshot, error)
	ListByPackage(provider, packageID string) ([]OutcomeSnapshot, error) // newest first
	Delete(commandID, provider, packageID string) error
	Prune(olderThan time.Duration) error
}

// FileSnapshotStore keeps one JSON file per command and package under dir,
// written atomically (temp file, fsync, rename), directory 0700, files 0600.
// File names are a hash of the key, so neither a command id nor a package id
// ever becomes a path component.
type FileSnapshotStore struct {
	dir string
	now func() time.Time
	mu  sync.Mutex
}

var _ SnapshotStore = (*FileSnapshotStore)(nil)

// NewFileSnapshotStore returns a store rooted at dir. The directory is created
// on the first save.
func NewFileSnapshotStore(dir string) *FileSnapshotStore {
	return &FileSnapshotStore{dir: dir, now: time.Now}
}

func snapshotFileName(commandID, provider, packageID string) string {
	sum := sha256.Sum256([]byte(commandID + "\x00" + strings.ToLower(provider) + "\x00" + strings.ToLower(packageID)))
	return hex.EncodeToString(sum[:16]) + ".json"
}

// Save writes snap, replacing any snapshot with the same key. SavedAt is set
// to now when zero.
func (s *FileSnapshotStore) Save(snap OutcomeSnapshot) error {
	if snap.CommandID == "" || snap.Provider == "" || snap.PackageID == "" {
		return errors.New("snapshot needs a command id, provider and package id")
	}
	if snap.SavedAt.IsZero() {
		snap.SavedAt = s.now().UTC()
	}
	data, err := json.Marshal(snap)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(s.dir, snapshotFileName(snap.CommandID, snap.Provider, snap.PackageID)), data)
}

// ListByCommand returns every snapshot saved by commandID.
func (s *FileSnapshotStore) ListByCommand(commandID string) ([]OutcomeSnapshot, error) {
	all, err := s.list()
	if err != nil {
		return nil, err
	}
	var out []OutcomeSnapshot
	for _, snap := range all {
		if snap.CommandID == commandID {
			out = append(out, snap)
		}
	}
	return out, nil
}

// ListByPackage returns every snapshot for the package, newest first.
func (s *FileSnapshotStore) ListByPackage(provider, packageID string) ([]OutcomeSnapshot, error) {
	all, err := s.list()
	if err != nil {
		return nil, err
	}
	var out []OutcomeSnapshot
	for _, snap := range all {
		if strings.EqualFold(snap.Provider, provider) && strings.EqualFold(snap.PackageID, packageID) {
			out = append(out, snap)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].SavedAt.After(out[j].SavedAt) })
	return out, nil
}

// Delete removes one snapshot. Deleting one that does not exist is not an
// error.
func (s *FileSnapshotStore) Delete(commandID, provider, packageID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	err := os.Remove(filepath.Join(s.dir, snapshotFileName(commandID, provider, packageID)))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// Prune removes snapshots saved more than olderThan ago. It runs at agent
// start, so a snapshot whose command never came back is not kept forever.
func (s *FileSnapshotStore) Prune(olderThan time.Duration) error {
	all, err := s.list()
	if err != nil {
		return err
	}
	cutoff := s.now().Add(-olderThan)
	var firstErr error
	for _, snap := range all {
		if snap.SavedAt.Before(cutoff) {
			if err := s.Delete(snap.CommandID, snap.Provider, snap.PackageID); err != nil && firstErr == nil {
				firstErr = err
			}
		}
	}
	return firstErr
}

// list reads every snapshot file. A file that cannot be parsed, or whose
// content does not match its own name, is removed and skipped: it can only be
// a torn write from an older crash or something that is not ours. A missing
// directory is an empty store.
func (s *FileSnapshotStore) list() ([]OutcomeSnapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	names, err := filepath.Glob(filepath.Join(s.dir, "*.json"))
	if err != nil {
		return nil, err
	}
	out := make([]OutcomeSnapshot, 0, len(names))
	for _, path := range names {
		snap, corrupt, err := readSnapshotFile(path)
		if err != nil && !corrupt {
			// Could not open or read it (an antivirus lock, a sharing
			// violation): skip it this time and keep it.
			log.Warn("skipping a patch outcome snapshot that could not be read", "file", filepath.Base(path), "error", err.Error())
			continue
		}
		if err != nil {
			log.Warn("removing corrupt patch outcome snapshot", "file", filepath.Base(path), "error", err.Error())
			if rmErr := os.Remove(path); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				log.Warn("removing corrupt patch outcome snapshot failed", "file", filepath.Base(path), "error", rmErr.Error())
			}
			continue
		}
		out = append(out, snap)
	}
	return out, nil
}

// readSnapshotFile reads one snapshot. corrupt is true only when the file was
// read and is not a snapshot of ours (bad JSON, too large, a name that does
// not match its content); an open or read failure is not corrupt.
func readSnapshotFile(path string) (snap OutcomeSnapshot, corrupt bool, err error) {
	f, err := os.Open(path)
	if err != nil {
		return OutcomeSnapshot{}, false, err
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, maxSnapshotFileBytes+1))
	if err != nil {
		return OutcomeSnapshot{}, false, err
	}
	if len(data) > maxSnapshotFileBytes {
		return OutcomeSnapshot{}, true, fmt.Errorf("snapshot larger than %d bytes", maxSnapshotFileBytes)
	}
	if err := json.Unmarshal(data, &snap); err != nil {
		return OutcomeSnapshot{}, true, err
	}
	if snapshotFileName(snap.CommandID, snap.Provider, snap.PackageID) != filepath.Base(path) {
		return OutcomeSnapshot{}, true, errors.New("snapshot content does not match its file name")
	}
	return snap, false, nil
}
