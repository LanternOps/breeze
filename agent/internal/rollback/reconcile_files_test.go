//go:build !windows

package rollback

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

var reconcileAt = time.Date(2026, 8, 25, 12, 0, 30, 0, time.UTC)

// requireRefused checks the outcome of a refused state file: nothing acted
// on, the state file and the backend's files set aside, no rollback active.
func requireRefused(t *testing.T, err error, backend *recordingBackend, engine *Engine, statePath string) {
	t.Helper()
	if err == nil {
		t.Error("reconcile accepted a state file it must refuse")
	}
	if n := backend.touched(); n != 0 {
		t.Errorf("backend acted %d times on a refused state file", n)
	}
	if got := backend.setAside.Load(); got != 1 {
		t.Errorf("backend recovery files set aside %d times, want 1", got)
	}
	if _, err := os.Lstat(statePath); !os.IsNotExist(err) {
		t.Errorf("refused state file still in place (err=%v)", err)
	}
	if matches, _ := filepath.Glob(statePath + ".rejected-*"); len(matches) != 1 {
		t.Errorf("refused state file not kept aside for review: %v", matches)
	}
	if engine.Active() {
		t.Error("a refused state file left a rollback active")
	}
}

// TestReconcileRefusesStateFileNotWrittenByAgent: the state file must be a
// regular file with one name. A link, or a file that also has another name,
// is not acted on even when its content is the agent's own.
func TestReconcileRefusesStateFileNotWrittenByAgent(t *testing.T) {
	cases := map[string]func(t *testing.T, statePath string){
		"state file is a link": func(t *testing.T, statePath string) {
			elsewhere := filepath.Join(t.TempDir(), "state.json")
			if err := os.Rename(statePath, elsewhere); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(elsewhere, statePath); err != nil {
				t.Fatal(err)
			}
		},
		"state file has a second name": func(t *testing.T, statePath string) {
			if err := os.Link(statePath, filepath.Join(t.TempDir(), "state.json")); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, arrange := range cases {
		t.Run(name, func(t *testing.T) {
			backend := &recordingBackend{fakeBackend: fakeBackend{healthy: false}}
			engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
			writeActiveRecord(t, engine, record{Digest: digestOf(t, d), Directive: d, Phase: PhaseStaged})
			arrange(t, statePath)

			requireRefused(t, engine.Reconcile(context.Background()), backend, engine, statePath)
		})
	}
}

// TestReconcileSetsAsideStateFileThatDoesNotParse: a state file that cannot
// be read as the agent's own is set aside like a refused one, so it does not
// keep every later update waiting.
func TestReconcileSetsAsideStateFileThatDoesNotParse(t *testing.T) {
	for name, content := range map[string]string{
		"not a state file":      "{not json",
		"another schema":        `{"schemaVersion":2,"active":null}`,
		"empty file":            "",
		"active record is text": `{"schemaVersion":1,"active":"swapped"}`,
	} {
		t.Run(name, func(t *testing.T) {
			backend := &recordingBackend{fakeBackend: fakeBackend{healthy: false}}
			engine, _, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
			if err := os.WriteFile(statePath, []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}

			requireRefused(t, engine.Reconcile(context.Background()), backend, engine, statePath)
		})
	}
}

// TestReconcileActsOnlyForTheDirectiveTheAgentBegan: the agent records the
// directive it begins before its first state record. Reconciliation acts
// only on an active record for that same directive; a record the agent has
// no note of beginning is refused, however well it verifies (a record with
// no note at all: TestReconcileEndsARecordWithNoBegunNote).
func TestReconcileActsOnlyForTheDirectiveTheAgentBegan(t *testing.T) {
	cases := map[string]func(t *testing.T, statePath string, d Directive, digest string){
		"note names another directive": func(t *testing.T, statePath string, d Directive, digest string) {
			writeBegunRecord(t, statePath, "rollback-0", digest)
		},
		"note names another digest": func(t *testing.T, statePath string, d Directive, digest string) {
			writeBegunRecord(t, statePath, d.RollbackID, "0000000000000000000000000000000000000000000000000000000000000000")
		},
		"note is a link": func(t *testing.T, statePath string, d Directive, digest string) {
			elsewhere := filepath.Join(t.TempDir(), "begun.json")
			writeBegunRecord(t, elsewhere, d.RollbackID, digest)
			if err := os.Symlink(begunRecordPath(elsewhere), begunRecordPath(statePath)); err != nil {
				t.Fatal(err)
			}
		},
		"note has a second name": func(t *testing.T, statePath string, d Directive, digest string) {
			writeBegunRecord(t, statePath, d.RollbackID, digest)
			if err := os.Link(begunRecordPath(statePath), filepath.Join(t.TempDir(), "begun.json")); err != nil {
				t.Fatal(err)
			}
		},
		"note does not parse": func(t *testing.T, statePath string, d Directive, digest string) {
			if err := os.WriteFile(begunRecordPath(statePath), []byte("{"), 0o600); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, arrange := range cases {
		t.Run(name, func(t *testing.T) {
			backend := &recordingBackend{fakeBackend: fakeBackend{healthy: false}}
			engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
			digest := digestOf(t, d)
			writeRecordOnly(t, engine, record{Digest: digest, Directive: d, Phase: PhaseStaged})
			arrange(t, statePath, d, digest)

			requireRefused(t, engine.Reconcile(context.Background()), backend, engine, statePath)
			if _, err := os.Lstat(begunRecordPath(statePath)); !os.IsNotExist(err) {
				t.Errorf("note left in place after its record was refused (err=%v)", err)
			}
		})
	}
}

// TestReconcileRecoversTheDirectiveTheAgentBegan: the honest case, including
// a start long after the directive expired (a machine left off for a year),
// recovers, and the note is cleared once the record is terminal.
func TestReconcileRecoversTheDirectiveTheAgentBegan(t *testing.T) {
	for name, now := range map[string]time.Time{
		"start soon after":               reconcileAt,
		"start after a year powered off": reconcileAt.AddDate(1, 0, 0),
	} {
		t.Run(name, func(t *testing.T) {
			backend := &recordingBackend{fakeBackend: fakeBackend{healthy: false}}
			engine, d, statePath := reconcileEngine(t, backend, now, "2.0.0")
			writeActiveRecord(t, engine, record{Digest: digestOf(t, d), Directive: d, Phase: PhaseStaged})

			if err := engine.Reconcile(context.Background()); err != nil {
				t.Fatalf("reconcile: %v", err)
			}
			if backend.recover.Load() != 1 {
				t.Error("interrupted rollback the agent began was not recovered")
			}
			if engine.Active() {
				t.Error("rollback still active after recovery")
			}
			if _, err := os.Lstat(begunRecordPath(statePath)); !os.IsNotExist(err) {
				t.Errorf("note kept after the rollback ended (err=%v)", err)
			}
		})
	}
}

// TestExecuteNotesTheDirectiveItBegins: Execute writes the note before its
// first state record, the restarted agent acts on it, and the note is
// cleared when the rollback ends.
func TestExecuteNotesTheDirectiveItBegins(t *testing.T) {
	backend := &fakeBackend{healthy: true}
	engine, d := testEngine(t, backend)
	if err := engine.Execute(context.Background(), d); err != nil {
		t.Fatalf("execute: %v", err)
	}
	payload, err := os.ReadFile(begunRecordPath(engine.store.path))
	if err != nil {
		t.Fatalf("no note of the begun directive: %v", err)
	}
	var note struct {
		SchemaVersion int    `json:"schemaVersion"`
		RollbackID    string `json:"rollbackId"`
		Digest        string `json:"digest"`
	}
	if err := json.Unmarshal(payload, &note); err != nil {
		t.Fatal(err)
	}
	if note.SchemaVersion != 1 || note.RollbackID != d.RollbackID || note.Digest != digestOf(t, d) {
		t.Fatalf("note = %+v, want directive %s", note, d.RollbackID)
	}
	restarted := NewEngine(engine.store, Environment{DeviceID: d.DeviceID, OrgID: d.OrgID, Platform: d.Platform, Architecture: d.Architecture, CurrentVersion: d.TargetVersion, Now: engine.env.Now, Backend: backend, VerifySignature: engine.env.VerifySignature})
	if err := restarted.Reconcile(context.Background()); err != nil {
		t.Fatalf("reconcile after restart: %v", err)
	}
	if restarted.Active() {
		t.Fatal("rollback still active after the healthy restart")
	}
	if _, err := os.Lstat(begunRecordPath(engine.store.path)); !os.IsNotExist(err) {
		t.Errorf("note kept after the rollback ended (err=%v)", err)
	}
}

// TestReconcileClearsANoteWithNoActiveRecord: a note left without an active
// record (the agent stopped between the two writes) is removed at start, so
// it can never pair with a record written later by anything else.
func TestReconcileClearsANoteWithNoActiveRecord(t *testing.T) {
	backend := &recordingBackend{}
	engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
	if err := engine.store.saveLocked(stateFile{SchemaVersion: 1, Tombstones: map[string]record{}}); err != nil {
		t.Fatal(err)
	}
	writeBegunRecord(t, statePath, d.RollbackID, digestOf(t, d))
	if err := engine.Reconcile(context.Background()); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if _, err := os.Lstat(begunRecordPath(statePath)); !os.IsNotExist(err) {
		t.Errorf("note without an active record kept (err=%v)", err)
	}
}

// TestRefusedStateFilesKeepOnlyTheNewestFew: set-aside copies are bounded,
// so a file written again and again cannot fill the disk.
func TestRefusedStateFilesKeepOnlyTheNewestFew(t *testing.T) {
	backend := &recordingBackend{}
	engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
	var older []string
	for i := range 5 {
		name := statePath + ".rejected-2020010" + string(rune('1'+i)) + "T000000.000000000Z"
		if err := os.WriteFile(name, []byte("old"), 0o600); err != nil {
			t.Fatal(err)
		}
		older = append(older, name)
	}
	writeActiveRecord(t, engine, record{Digest: "0000000000000000000000000000000000000000000000000000000000000000", Directive: d, Phase: PhaseStaged})
	if err := engine.Reconcile(context.Background()); err == nil {
		t.Fatal("reconcile accepted a record whose digest does not match")
	}
	matches, _ := filepath.Glob(statePath + ".rejected-*")
	if len(matches) != 3 {
		t.Fatalf("kept %d set-aside state files, want 3: %v", len(matches), matches)
	}
	for _, gone := range older[:3] {
		if _, err := os.Lstat(gone); !os.IsNotExist(err) {
			t.Errorf("older set-aside file %s kept", filepath.Base(gone))
		}
	}
	for _, kept := range older[3:] {
		if _, err := os.Lstat(kept); err != nil {
			t.Errorf("newer set-aside file %s removed", filepath.Base(kept))
		}
	}
}
