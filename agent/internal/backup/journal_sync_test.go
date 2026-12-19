package backup

import (
	"fmt"
	"os"
	"testing"
	"time"
)

func TestJournalSyncCountSurvivesPowerLoss(t *testing.T) {
	dir := t.TempDir()
	j, _, err := openSnapshotJournal(dir, "count", journalMaxAge)
	if err != nil {
		t.Fatal(err)
	}
	var durable int64
	var calls int
	j.syncFile = func() error {
		if err := j.file.Sync(); err != nil {
			return err
		}
		info, err := j.file.Stat()
		if err != nil {
			return err
		}
		durable = info.Size()
		calls++
		return nil
	}
	for i := range 1150 {
		if err := j.Record(SnapshotFile{SourcePath: fmt.Sprint(i), Size: 1}); err != nil {
			t.Fatal(err)
		}
	}
	j.syncState.mu.Lock()
	offset, n := durable, calls
	j.syncState.mu.Unlock()
	j.Abandon()
	if n != 2 {
		t.Fatalf("syncs = %d, want 2", n)
	}
	// Keep only the bytes through the last completed sync before the crash.
	if err := os.Truncate(j.path, offset); err != nil {
		t.Fatal(err)
	}
	resumed, ok, err := openSnapshotJournal(dir, "count", journalMaxAge)
	if err != nil {
		t.Fatal(err)
	}
	defer resumed.Abandon()
	if !ok || resumed.ResumedBytes() != 1024 {
		t.Fatalf("resumed %d bytes, want 1024", resumed.ResumedBytes())
	}
}

func TestJournalSyncWhileIdle(t *testing.T) {
	j, _, err := openSnapshotJournal(t.TempDir(), "idle", journalMaxAge)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	synced := make(chan error, 1)
	j.syncFile = func() error { synced <- j.file.Sync(); return nil }
	if err := j.Record(SnapshotFile{SourcePath: "one", Size: 1}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-synced:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("idle journal was not synced")
	}
}

func TestJournalSyncBeforeOverwrite(t *testing.T) {
	j, _, err := openSnapshotJournal(t.TempDir(), "clear", journalMaxAge)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	calls := 0
	j.syncFile = func() error { calls++; return j.file.Sync() }
	if err := j.BindRun("job", ""); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Errorf("run binding not synced")
	}
	if err := j.Record(SnapshotFile{SourcePath: "a", Size: 1}); err != nil {
		t.Fatal(err)
	}
	j.verifications = map[string]journalVerification{"a": {StoredObjectCheck: storedCheckOK}}
	j.clearVerification("a")
	if calls != 2 {
		t.Errorf("retraction not synced before returning")
	}
}
