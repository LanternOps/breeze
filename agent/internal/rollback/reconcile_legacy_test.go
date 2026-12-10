//go:build !windows

package rollback

import (
	"context"
	"path/filepath"
	"testing"
)

func loadState(t *testing.T, engine *Engine) stateFile {
	t.Helper()
	engine.store.mu.Lock()
	defer engine.store.mu.Unlock()
	state, err := engine.store.loadLocked()
	if err != nil {
		t.Fatal(err)
	}
	return state
}

// TestReconcileEndsARecordWithNoBegunNote: a record that verifies but has no
// note of the agent beginning it (an agent version that wrote no note began
// it) is not acted on, and it still ends: the rollback gets a terminal failed
// outcome to send and a record that stops the same directive being run again.
func TestReconcileEndsARecordWithNoBegunNote(t *testing.T) {
	backend := &recordingBackend{fakeBackend: fakeBackend{healthy: true}}
	engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
	writeRecordOnly(t, engine, record{Digest: digestOf(t, d), Directive: d, Phase: PhaseRestartRequested})

	if err := engine.Reconcile(context.Background()); err == nil {
		t.Fatal("reconcile reported nothing for a record it did not act on")
	}
	if n := backend.touched(); n != 0 {
		t.Fatalf("backend acted %d times on a record with no note", n)
	}
	if backend.setAside.Load() != 1 {
		t.Fatalf("recovery files set aside %d times, want 1", backend.setAside.Load())
	}
	if engine.Active() {
		t.Fatal("record with no note left a rollback active")
	}
	if matches, _ := filepath.Glob(statePath + ".rejected-*"); len(matches) != 1 {
		t.Fatalf("record not kept aside for review: %v", matches)
	}
	state := loadState(t, engine)
	done, ok := state.Tombstones[d.RollbackID]
	if !ok || done.Phase != PhaseFailed {
		t.Fatalf("no terminal record for the rollback: %+v", state.Tombstones)
	}
	observations := drainRollbackObservations(t, engine)
	if len(observations) != 1 || observations[0].Phase != PhaseFailed || observations[0].RollbackID != d.RollbackID || observations[0].ErrorCode == "" {
		t.Fatalf("no failed outcome to send: %+v", observations)
	}
	if err := engine.Execute(context.Background(), d); err != nil {
		t.Fatalf("re-sent directive: %v", err)
	}
	if backend.prepare.Load() != 0 {
		t.Fatal("a re-sent directive for the ended rollback ran again")
	}
}
