//go:build !windows

package rollback

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

// TestRefusedRecordKeepsEarlierOutcomes: when the state file is the agent's
// own and readable but its active record is refused, only that record is set
// aside. The outcomes of earlier rollbacks still waiting to be sent, and the
// record of rollbacks already done (which stops a re-sent directive), stay
// in the state file a later start reads.
func TestRefusedRecordKeepsEarlierOutcomes(t *testing.T) {
	backend := &recordingBackend{fakeBackend: fakeBackend{healthy: false}}
	engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
	earlier := d
	earlier.RollbackID = "rollback-earlier"
	done := record{Digest: digestOf(t, earlier), Directive: earlier, Phase: PhaseRecovered}
	waiting := Observation{SchemaVersion: 1, ObservationID: "observation-earlier", RollbackID: earlier.RollbackID, DeviceID: d.DeviceID, Phase: PhaseRecovered, ObservedAt: reconcileAt}
	active := record{Digest: digestOf(t, d), Directive: d, Phase: PhaseStaged}
	state := stateFile{SchemaVersion: 1, Active: &active, Tombstones: map[string]record{earlier.RollbackID: done}, Pending: []Observation{waiting}}
	if err := engine.store.saveLocked(state); err != nil {
		t.Fatal(err)
	}
	// No note of beginning it: the active record is refused.

	if err := engine.Reconcile(context.Background()); err == nil {
		t.Fatal("reconcile accepted a record the agent has no note of beginning")
	}
	if n := backend.touched(); n != 0 {
		t.Fatalf("backend acted %d times on a refused record", n)
	}
	if engine.Active() {
		t.Fatal("refused record left a rollback active")
	}
	if matches, _ := filepath.Glob(statePath + ".rejected-*"); len(matches) != 1 {
		t.Errorf("refused record not kept aside for review: %v", matches)
	}
	obs, err := engine.PendingObservation()
	if err != nil || obs == nil || obs.ObservationID != waiting.ObservationID {
		t.Errorf("earlier outcome waiting to be sent was lost: %+v, %v", obs, err)
	}
	engine.store.mu.Lock()
	kept, err := engine.store.loadLocked()
	engine.store.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := kept.Tombstones[earlier.RollbackID]; !ok {
		t.Errorf("record of the earlier rollback was lost: %v", kept.Tombstones)
	}
	if kept.Active != nil {
		t.Error("refused record still active in the kept state")
	}
}

// TestUnreadableStateFileKeepsNothing: a state file that does not parse has
// nothing to keep; it is set aside whole and no state file is written.
func TestUnreadableStateFileKeepsNothing(t *testing.T) {
	backend := &recordingBackend{}
	engine, _, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
	if err := os.WriteFile(statePath, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	requireRefused(t, engine.Reconcile(context.Background()), backend, engine, statePath)
}
