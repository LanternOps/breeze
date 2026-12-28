package patching

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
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

// SnapshotMaxAge is how long a snapshot is kept. One older than this is
// pruned at agent start and never settled.
const SnapshotMaxAge = 30 * 24 * time.Hour

// snapshotFilePrefix names snapshot files. They live directly in the agent's
// data folder, the directory the data-folder trust check covers, beside the
// pending-restart record.
const snapshotFilePrefix = "patch-outcome-"

// snapshotEnvelopeVersion is the on-disk format: the snapshot's JSON bytes
// and an HMAC over exactly those bytes.
const snapshotEnvelopeVersion = 1

type snapshotEnvelope struct {
	Version  int             `json:"version"`
	MAC      string          `json:"mac"`
	Snapshot json.RawMessage `json:"snapshot"`
}

// snapshotMACDomain separates this MAC from any other use of the key.
const snapshotMACDomain = "breeze-patch-outcome-snapshot-v1\x00"

func snapshotMAC(key, raw []byte) string {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(snapshotMACDomain))
	m.Write(raw)
	return hex.EncodeToString(m.Sum(nil))
}

// FileSnapshotStore keeps one JSON file per command and package in dir (the
// agent's data folder), written atomically (temp file, fsync, rename), 0600.
// File names are a hash of the key, so neither a command id nor a package id
// ever becomes a path component.
//
// A snapshot drives a SYSTEM install when it is settled (the restore), so a
// file is honoured only when both hold (Strix review of #14130):
//   - it was read through readTrustedRecordFile, the check the pending-restart
//     record uses: on Windows the folder must have been verified
//     SYSTEM/Administrators-only at this agent start, on unix no other
//     account may be able to write the folder or the file. A refused file is
//     skipped and kept.
//   - its HMAC verifies under key(), a key derived from a secret the agent
//     holds. A file that fails is discarded. The agent's command journal and
//     result outbox drop a command once its result is delivered, so neither
//     can vouch for a snapshot settled hours later; the MAC is the binding.
type FileSnapshotStore struct {
	dir string
	now func() time.Time
	key func() []byte
	// read is readTrustedRecordFile; tests that are not about the trust
	// check replace it, as the reboot manager's stateFileTrusted seam does.
	read func(path string) ([]byte, error)
	mu   sync.Mutex
}

var _ SnapshotStore = (*FileSnapshotStore)(nil)

// NewFileSnapshotStore returns a store in dir authenticated with key. A nil
// key, or one returning no bytes, saves nothing and lists nothing.
func NewFileSnapshotStore(dir string, key func() []byte) *FileSnapshotStore {
	return &FileSnapshotStore{dir: dir, now: time.Now, key: key, read: readTrustedRecordFile}
}

func (s *FileSnapshotStore) macKey() []byte {
	if s.key == nil {
		return nil
	}
	return s.key()
}

func snapshotFileName(commandID, provider, packageID string) string {
	sum := sha256.Sum256([]byte(commandID + "\x00" + strings.ToLower(provider) + "\x00" + strings.ToLower(packageID)))
	return snapshotFilePrefix + hex.EncodeToString(sum[:16]) + ".json"
}

// errNoSnapshotKey: there is no key to authenticate a snapshot with.
var errNoSnapshotKey = errors.New("no key to authenticate patch outcome snapshots")

// Save writes snap, replacing any snapshot with the same key. SavedAt is set
// to now when zero, and stored in UTC.
func (s *FileSnapshotStore) Save(snap OutcomeSnapshot) error {
	if snap.CommandID == "" || snap.Provider == "" || snap.PackageID == "" {
		return errors.New("snapshot needs a command id, provider and package id")
	}
	key := s.macKey()
	if len(key) == 0 {
		return errNoSnapshotKey
	}
	if snap.SavedAt.IsZero() {
		snap.SavedAt = s.now()
	}
	snap.SavedAt = snap.SavedAt.UTC()
	raw, err := json.Marshal(snap)
	if err != nil {
		return err
	}
	data, err := json.Marshal(snapshotEnvelope{Version: snapshotEnvelopeVersion, MAC: snapshotMAC(key, raw), Snapshot: raw})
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

// list reads every snapshot file. A file the trust check refuses, or that
// cannot be read, is skipped and kept. A file that was read but is not an
// authenticated snapshot of ours (bad JSON, a MAC that does not verify, a
// name that does not match its content) is removed. A missing directory is an
// empty store.
func (s *FileSnapshotStore) list() ([]OutcomeSnapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	names, err := filepath.Glob(filepath.Join(s.dir, snapshotFilePrefix+"*.json"))
	if err != nil {
		return nil, err
	}
	if len(names) == 0 {
		return nil, nil
	}
	key := s.macKey()
	if len(key) == 0 {
		log.Warn("patch outcome snapshots not read: no key to authenticate them", "count", len(names))
		return nil, nil
	}
	out := make([]OutcomeSnapshot, 0, len(names))
	untrusted := 0
	var firstUntrusted error
	for _, path := range names {
		data, err := s.read(path)
		if err != nil {
			var refused *untrustedRecordError
			switch {
			case errors.Is(err, os.ErrNotExist):
			case errors.As(err, &refused):
				untrusted++
				if firstUntrusted == nil {
					firstUntrusted = err
				}
			default:
				// An antivirus lock, a sharing violation: skip it this time
				// and keep it.
				log.Warn("skipping a patch outcome snapshot that could not be read", "file", filepath.Base(path), "error", err.Error())
			}
			continue
		}
		snap, err := parseSnapshotFile(data, path, key)
		if err != nil {
			log.Warn("discarding a patch outcome snapshot that is not an authenticated snapshot of this agent",
				"file", filepath.Base(path), "error", err.Error())
			if rmErr := os.Remove(path); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				log.Warn("removing the discarded patch outcome snapshot failed", "file", filepath.Base(path), "error", rmErr.Error())
			}
			continue
		}
		out = append(out, snap)
	}
	if untrusted > 0 {
		// One warning per read, not per file.
		log.Warn("patch outcome snapshots not read: the folder holding them is not trusted", "count", untrusted,
			"error", firstUntrusted.Error())
	}
	return out, nil
}

// parseSnapshotFile verifies and decodes one snapshot file.
func parseSnapshotFile(data []byte, path string, key []byte) (OutcomeSnapshot, error) {
	if len(data) > maxSnapshotFileBytes {
		return OutcomeSnapshot{}, fmt.Errorf("snapshot larger than %d bytes", maxSnapshotFileBytes)
	}
	var env snapshotEnvelope
	if err := json.Unmarshal(data, &env); err != nil {
		return OutcomeSnapshot{}, err
	}
	if env.Version != snapshotEnvelopeVersion || len(env.Snapshot) == 0 {
		return OutcomeSnapshot{}, fmt.Errorf("unknown snapshot format %d", env.Version)
	}
	want, err := hex.DecodeString(snapshotMAC(key, env.Snapshot))
	if err != nil {
		return OutcomeSnapshot{}, err
	}
	got, err := hex.DecodeString(env.MAC)
	if err != nil || !hmac.Equal(got, want) {
		return OutcomeSnapshot{}, errors.New("snapshot MAC does not verify")
	}
	var snap OutcomeSnapshot
	if err := json.Unmarshal(env.Snapshot, &snap); err != nil {
		return OutcomeSnapshot{}, err
	}
	if snapshotFileName(snap.CommandID, snap.Provider, snap.PackageID) != filepath.Base(path) {
		return OutcomeSnapshot{}, errors.New("snapshot content does not match its file name")
	}
	return snap, nil
}
