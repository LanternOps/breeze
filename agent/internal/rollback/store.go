package rollback

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/agentfile"
)

// errStateRefused marks a state file the agent will not act on: not its own
// regular file (agentfile.Open), or content it cannot read as its own state.
// Reconciliation sets such a file aside.
var errStateRefused = errors.New("rollback state file refused")

type record struct {
	Digest      string      `json:"digest"`
	Directive   Directive   `json:"directive"`
	Phase       Phase       `json:"phase"`
	Observation Observation `json:"observation"`
}

type stateFile struct {
	SchemaVersion int               `json:"schemaVersion"`
	Active        *record           `json:"active,omitempty"`
	Tombstones    map[string]record `json:"tombstones"`
	Pending       []Observation     `json:"pendingObservations,omitempty"`
	LegacyPending *Observation      `json:"pendingObservation,omitempty"`
}

type Store struct {
	path string
	mu   sync.Mutex
}

func NewStore(path string) *Store { return &Store{path: path} }

func (s *Store) loadLocked() (stateFile, error) {
	state := stateFile{SchemaVersion: 1, Tombstones: map[string]record{}}
	payload, err := agentfile.ReadFile(s.path)
	if os.IsNotExist(err) {
		return state, nil
	}
	if errors.Is(err, agentfile.ErrRefused) {
		return state, fmt.Errorf("%w: %w", errStateRefused, err)
	}
	if err != nil {
		return state, err
	}
	if err := json.Unmarshal(payload, &state); err != nil {
		return state, fmt.Errorf("%w: decode rollback state: %w", errStateRefused, err)
	}
	if state.SchemaVersion != 1 {
		return state, fmt.Errorf("%w: unsupported rollback state schema", errStateRefused)
	}
	if state.Tombstones == nil {
		state.Tombstones = map[string]record{}
	}
	if len(state.Pending) == 0 && state.LegacyPending != nil {
		state.Pending = append(state.Pending, *state.LegacyPending)
	}
	state.LegacyPending = nil
	return state, nil
}

// setAsideLocked renames the state file to <path>.rejected-<time>, where it
// is kept for review and no longer read, and keeps only the newest
// agentfile.SetAsideKeep such copies. It returns the new path.
func (s *Store) setAsideLocked() (string, error) {
	return setAsideFile(s.path)
}

// setAsideKeepingLocked sets the state file aside as setAsideLocked does,
// for a file that is the agent's own and parses, writing kept (the outcomes
// still to send and the record of rollbacks already done) in its place. The
// state file never lacks them: its bytes are first copied to the set-aside
// name, then kept replaces it in one rename. If a step before that rename
// fails the original file stays in place and is reconciled again at the next
// start. If only the folder sync after the rename fails, the set-aside copy
// is kept and its path is returned with the error (a *stateReplacedError).
func (s *Store) setAsideKeepingLocked(kept stateFile) (string, error) {
	payload, err := agentfile.ReadFile(s.path)
	if err != nil {
		return "", err
	}
	moved := setAsideName(s.path)
	if err := writeNewStateFile(moved, payload); err != nil {
		return "", err
	}
	if err := s.saveLocked(kept); err != nil {
		var replaced *stateReplacedError
		if errors.As(err, &replaced) {
			return moved, err
		}
		_ = os.Remove(moved)
		return "", err
	}
	_ = agentfile.PruneSetAside(s.path)
	return moved, nil
}

// writeNewStateFile creates path, which must not exist, with payload, synced.
func writeNewStateFile(path string, payload []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(payload)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = syncStateDir(path)
	}
	if err != nil {
		_ = os.Remove(path)
	}
	return err
}

func setAsideName(path string) string {
	return path + agentfile.SetAsideSuffix + time.Now().UTC().Format("20060102T150405.000000000Z")
}

// renameStateFile is replaceStateFile; tests replace it to make one step fail.
var renameStateFile = replaceStateFile

func setAsideFile(path string) (string, error) {
	moved := setAsideName(path)
	if err := renameStateFile(path, moved); err != nil {
		return "", err
	}
	if err := syncReplacedStateDir(path); err != nil {
		// Renamed, but not synced: the caller goes on as if set aside.
		return moved, &stateReplacedError{err: err}
	}
	// Best effort: an older copy that cannot be removed now is removed the
	// next time a file is set aside.
	_ = agentfile.PruneSetAside(path)
	return moved, nil
}

func (s *Store) saveLocked(state stateFile) error {
	payload, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return writeStateFile(s.path, ".rollback-state-*.tmp", payload)
}

// writeStateFile replaces path with payload through a synced temporary file
// in the same folder, so a reader sees the old or the new content, never a
// partial one.
func writeStateFile(path, tempPattern string, payload []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), tempPattern)
	if err != nil {
		return err
	}
	name := tmp.Name()
	ok := false
	defer func() {
		_ = tmp.Close()
		if !ok {
			_ = os.Remove(name)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		return err
	}
	if _, err := tmp.Write(payload); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := renameStateFile(name, path); err != nil {
		return err
	}
	ok = true
	if err := syncReplacedStateDir(path); err != nil {
		return &stateReplacedError{err: err}
	}
	return nil
}

// stateReplacedError is a writeStateFile failure after the rename: the new
// content may already be in place, so nothing the caller removes on failure
// may be the only copy of the old content.
type stateReplacedError struct{ err error }

func (e *stateReplacedError) Error() string {
	return "state file replaced, but its folder could not be synced: " + e.err.Error()
}

func (e *stateReplacedError) Unwrap() error { return e.err }

// syncReplacedStateDir is syncStateDir after a replacing rename; tests
// replace it to make that step fail.
var syncReplacedStateDir = syncStateDir
