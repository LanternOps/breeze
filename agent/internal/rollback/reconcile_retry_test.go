//go:build !windows

package rollback

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

// TestReconcileRetriesWhenTheBegunNoteCannotBeReadNow: a note that exists
// but cannot be read in this start (here: no read access) is not a refusal.
// Nothing is set aside, the rollback stays active, and a later start that
// can read the note recovers it.
func TestReconcileRetriesWhenTheBegunNoteCannotBeReadNow(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads a file with no read access")
	}
	backend := &recordingBackend{fakeBackend: fakeBackend{healthy: false}}
	engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
	writeActiveRecord(t, engine, record{Digest: digestOf(t, d), Directive: d, Phase: PhaseStaged})
	note := begunRecordPath(statePath)
	if err := os.Chmod(note, 0); err != nil {
		t.Fatal(err)
	}

	if err := engine.Reconcile(context.Background()); err == nil {
		t.Fatal("reconcile reported nothing while the note could not be read")
	}
	if n := backend.touched(); n != 0 || backend.setAside.Load() != 0 {
		t.Fatalf("backend acted %d times, set aside %d times", n, backend.setAside.Load())
	}
	if matches, _ := filepath.Glob(statePath + ".rejected-*"); len(matches) != 0 {
		t.Fatalf("record set aside on a read failure: %v", matches)
	}
	for _, p := range []string{statePath, note} {
		if _, err := os.Lstat(p); err != nil {
			t.Fatalf("%s moved: %v", p, err)
		}
	}
	if !engine.Active() {
		t.Fatal("rollback no longer active after a read failure")
	}

	if err := os.Chmod(note, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := engine.Reconcile(context.Background()); err != nil {
		t.Fatalf("reconcile once the note reads: %v", err)
	}
	if backend.recover.Load() != 1 || engine.Active() {
		t.Fatalf("not recovered once the note reads (recover=%d active=%v)", backend.recover.Load(), engine.Active())
	}
}
