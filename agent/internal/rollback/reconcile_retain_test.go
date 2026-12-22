//go:build !windows

package rollback

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
)

// TestSetAsideKeepsEarlierOutcomesWhenTheWriteBackFails: setting a refused
// record aside never leaves a moment where the record of earlier rollbacks
// exists only in the set-aside copy. If writing the kept state fails, the
// state file still holds it.
func TestSetAsideKeepsEarlierOutcomesWhenTheWriteBackFails(t *testing.T) {
	backend := &recordingBackend{}
	engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
	earlier := d
	earlier.RollbackID = "rollback-earlier"
	refused := resign(t, d)
	active := record{Digest: digestOf(t, refused), Directive: refused, Phase: PhaseStaged}
	state := stateFile{SchemaVersion: 1, Active: &active, Tombstones: map[string]record{earlier.RollbackID: {Digest: digestOf(t, earlier), Directive: earlier, Phase: PhaseRecovered}}}
	if err := engine.store.saveLocked(state); err != nil {
		t.Fatal(err)
	}
	writeBegunRecord(t, statePath, active.Directive.RollbackID, active.Digest)

	rename := renameStateFile
	renameStateFile = func(source, target string) error {
		if target == statePath {
			return errors.New("simulated failure writing the kept state")
		}
		return rename(source, target)
	}
	err := engine.Reconcile(context.Background())
	renameStateFile = rename
	if err == nil {
		t.Fatal("reconcile reported no failure")
	}

	kept := loadState(t, engine)
	if _, ok := kept.Tombstones[earlier.RollbackID]; !ok {
		t.Fatalf("record of the earlier rollback lost after a failed write-back: %+v", kept.Tombstones)
	}
}

// TestSetAsideSetsCompanionsAsideWhenOnlyTheFolderSyncFails: a refused record
// with no earlier outcomes to keep is renamed aside. A folder sync that fails
// after that rename still sets the note and recovery files aside, and the
// renamed copy is kept.
func TestSetAsideSetsCompanionsAsideWhenOnlyTheFolderSyncFails(t *testing.T) {
	backend := &recordingBackend{}
	engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
	refused := resign(t, d)
	active := record{Digest: digestOf(t, refused), Directive: refused, Phase: PhaseStaged}
	if err := engine.store.saveLocked(stateFile{SchemaVersion: 1, Active: &active}); err != nil {
		t.Fatal(err)
	}
	writeBegunRecord(t, statePath, active.Directive.RollbackID, active.Digest)

	sync := syncReplacedStateDir
	syncReplacedStateDir = func(path string) error {
		if path == statePath {
			return errors.New("simulated folder sync failure")
		}
		return sync(path)
	}
	err := engine.Reconcile(context.Background())
	syncReplacedStateDir = sync
	if err == nil {
		t.Fatal("reconcile reported no failure")
	}

	if matches, _ := filepath.Glob(statePath + ".rejected-*"); len(matches) != 1 {
		t.Fatalf("set-aside copy of the refused state: %v, want one", matches)
	}
	if backend.setAside.Load() != 1 {
		t.Fatalf("recovery files set aside %d times, want 1", backend.setAside.Load())
	}
}

// TestSetAsideKeepsTheArchiveWhenOnlyTheFolderSyncFails: once the kept state
// has replaced the refused one, the set-aside copy is the only copy of the
// refused bytes. A folder sync that fails after that rename must not remove
// it, and the note and recovery files are still set aside.
func TestSetAsideKeepsTheArchiveWhenOnlyTheFolderSyncFails(t *testing.T) {
	backend := &recordingBackend{}
	engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
	earlier := d
	earlier.RollbackID = "rollback-earlier"
	refused := resign(t, d)
	active := record{Digest: digestOf(t, refused), Directive: refused, Phase: PhaseStaged}
	state := stateFile{SchemaVersion: 1, Active: &active, Tombstones: map[string]record{earlier.RollbackID: {Digest: digestOf(t, earlier), Directive: earlier, Phase: PhaseRecovered}}}
	if err := engine.store.saveLocked(state); err != nil {
		t.Fatal(err)
	}
	writeBegunRecord(t, statePath, active.Directive.RollbackID, active.Digest)

	sync := syncReplacedStateDir
	syncReplacedStateDir = func(path string) error {
		if path == statePath {
			return errors.New("simulated folder sync failure")
		}
		return sync(path)
	}
	err := engine.Reconcile(context.Background())
	syncReplacedStateDir = sync
	if err == nil {
		t.Fatal("reconcile reported no failure")
	}

	if matches, _ := filepath.Glob(statePath + ".rejected-*"); len(matches) != 1 {
		t.Fatalf("set-aside copy of the refused state: %v, want one", matches)
	}
	kept := loadState(t, engine)
	if kept.Active != nil {
		t.Fatalf("refused record still active: %+v", kept.Active)
	}
	if _, ok := kept.Tombstones[earlier.RollbackID]; !ok {
		t.Fatalf("record of the earlier rollback lost: %+v", kept.Tombstones)
	}
	if backend.setAside.Load() != 1 {
		t.Fatalf("recovery files set aside %d times, want 1", backend.setAside.Load())
	}
}
