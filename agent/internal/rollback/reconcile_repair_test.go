//go:build !windows

package rollback

import (
	"context"
	"os"
	"testing"
)

// TestReconcileWaitsForTheDataFolderRepair: in a start where the repair of
// the data folder did not complete, recovery reads nothing, recovers
// nothing and sets nothing aside: the rollback stays active (so no other
// update starts) and is reconciled on a later start whose repair completed.
func TestReconcileWaitsForTheDataFolderRepair(t *testing.T) {
	backend := &recordingBackend{fakeBackend: fakeBackend{healthy: false}}
	engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
	writeActiveRecord(t, engine, record{Digest: digestOf(t, d), Directive: d, Phase: PhaseStaged})
	repaired := false
	engine.env.FolderRepaired = func() bool { return repaired }

	if err := engine.Reconcile(context.Background()); err == nil {
		t.Fatal("reconcile acted in a start whose data folder repair did not complete")
	}
	if n := backend.touched(); n != 0 || backend.setAside.Load() != 0 {
		t.Fatalf("backend acted %d times, set aside %d times", n, backend.setAside.Load())
	}
	for _, p := range []string{statePath, begunRecordPath(statePath)} {
		if _, err := os.Lstat(p); err != nil {
			t.Fatalf("%s moved: %v", p, err)
		}
	}
	if !engine.Active() {
		t.Fatal("rollback no longer active: other updates could start")
	}

	repaired = true
	if err := engine.Reconcile(context.Background()); err != nil {
		t.Fatalf("reconcile after the repair completed: %v", err)
	}
	if backend.recover.Load() != 1 || engine.Active() {
		t.Fatalf("not recovered after the repair completed (recover=%d active=%v)", backend.recover.Load(), engine.Active())
	}
}

// TestExecuteWaitsForTheDataFolderRepair: in a start where the repair of the
// data folder did not complete, a new directive is not begun (nothing is
// written and the backend is not called), and outcomes are neither read nor
// changed. A rollback is reported possibly active, holding other updates. A
// later start whose repair completed runs the directive.
func TestExecuteWaitsForTheDataFolderRepair(t *testing.T) {
	backend := &recordingBackend{fakeBackend: fakeBackend{healthy: true}}
	engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
	repaired := false
	engine.env.FolderRepaired = func() bool { return repaired }

	if err := engine.Execute(context.Background(), d); err == nil {
		t.Fatal("execute began a rollback in a start whose data folder repair did not complete")
	}
	if n := backend.touched(); n != 0 {
		t.Fatalf("backend acted %d times", n)
	}
	for _, p := range []string{statePath, begunRecordPath(statePath)} {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			t.Fatalf("%s written (err=%v)", p, err)
		}
	}

	// The folder may still be writable by another account, so nothing in it
	// (not even whether a state file exists) decides that no rollback is
	// active: other updates are held until a start whose repair completed.
	if !engine.Active() {
		t.Fatal("no rollback reported active while the folder is unrepaired")
	}
	if err := engine.Acknowledge("any"); err == nil {
		t.Fatal("outcomes changed while the folder is unrepaired")
	}
	// A state file exists: it is not read, a rollback is reported possibly
	// active, and no outcome is sent from it.
	waiting := stateFile{SchemaVersion: 1, Tombstones: map[string]record{}, Pending: []Observation{{SchemaVersion: 1, ObservationID: "waiting", RollbackID: "rollback-0", DeviceID: d.DeviceID}}}
	if err := engine.store.saveLocked(waiting); err != nil {
		t.Fatal(err)
	}
	if !engine.Active() {
		t.Fatal("a state file exists, yet no rollback was reported active while its folder is unrepaired")
	}
	if obs, err := engine.PendingObservation(); obs != nil || err != nil {
		t.Fatalf("outcome read while the folder is unrepaired: %+v, %v", obs, err)
	}

	repaired = true
	if err := engine.Execute(context.Background(), d); err != nil {
		t.Fatalf("execute after the repair completed: %v", err)
	}
	if backend.prepare.Load() != 1 {
		t.Fatal("directive not run after the repair completed")
	}
}
