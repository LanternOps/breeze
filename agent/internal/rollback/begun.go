package rollback

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/agentfile"
)

// begunNote records the directive this agent began: written by Execute
// before the first state record of a rollback and removed when the rollback
// ends. Reconciliation acts on an active record only when the note names the
// same directive and digest.
//
// The note is never kept once it is cleared (it is removed, not set aside,
// when its rollback ends), so no earlier copy of it exists to be put back
// beside an earlier state record. A state record that comes back from
// elsewhere (a copy left in a temporary file, a second name taken while it
// was live) therefore finds either no note or a note for another directive.
type begunNote struct {
	SchemaVersion int    `json:"schemaVersion"`
	RollbackID    string `json:"rollbackId"`
	Digest        string `json:"digest"`
}

// begunNoteName is the note's file name, beside the state file.
const begunNoteName = "agent-rollback-begun.json"

func (s *Store) begunPath() string {
	return filepath.Join(filepath.Dir(s.path), begunNoteName)
}

func (s *Store) writeBegunLocked(rollbackID, digest string) error {
	payload, err := json.Marshal(begunNote{SchemaVersion: 1, RollbackID: rollbackID, Digest: digest})
	if err != nil {
		return err
	}
	return writeStateFile(s.begunPath(), ".rollback-begun-*.tmp", payload)
}

// clearBegunLocked removes the note (the name only, never a link's target).
func (s *Store) clearBegunLocked() error {
	if err := os.Remove(s.begunPath()); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// setAsideBegunLocked moves the note aside with the record it belonged to.
// A missing note is not an error.
func (s *Store) setAsideBegunLocked() error {
	if _, err := os.Lstat(s.begunPath()); os.IsNotExist(err) {
		return nil
	}
	_, err := setAsideFile(s.begunPath())
	return err
}

// errBegunRefused marks a note check that refuses the record: the note does
// not qualify (agentfile.Open), does not parse, or names another directive.
// Reconciliation sets such a record aside.
var errBegunRefused = errors.New("record refused by the note of the begun rollback")

// errBegunMissing marks a refusal because no note exists.
var errBegunMissing = errors.New("no note of the begun rollback")

// checkBegunLocked requires the note to be the agent's own file (see
// agentfile.Open) naming the record's directive and digest. A refusal wraps
// errBegunRefused; a missing note wraps errBegunMissing too. Any other error
// (the note exists but cannot be read in this start) wraps neither, and the
// caller leaves the record as it is for a later start.
func (s *Store) checkBegunLocked(rec record) error {
	payload, err := agentfile.ReadFile(s.begunPath())
	if os.IsNotExist(err) {
		return fmt.Errorf("%w: %w: the agent has no note of beginning this rollback", errBegunRefused, errBegunMissing)
	}
	if errors.Is(err, agentfile.ErrRefused) {
		return fmt.Errorf("%w: %w", errBegunRefused, err)
	}
	if err != nil {
		return fmt.Errorf("note of the begun rollback cannot be read now: %w", err)
	}
	var note begunNote
	if err := json.Unmarshal(payload, &note); err != nil || note.SchemaVersion != 1 {
		return fmt.Errorf("%w: the note cannot be read as the agent's own", errBegunRefused)
	}
	if note.RollbackID != rec.Directive.RollbackID || note.Digest != rec.Digest {
		return fmt.Errorf("%w: the agent began rollback %q, not this one", errBegunRefused, note.RollbackID)
	}
	return nil
}
