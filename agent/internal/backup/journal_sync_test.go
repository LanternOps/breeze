package backup

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"runtime"
	"strings"
	"syscall"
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

func TestJournalDirectorySync(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows syncs only the journal file")
	}
	original := syncJournalHandle
	defer func() { syncJournalHandle = original }()
	for _, code := range []syscall.Errno{syscall.EINVAL, syscall.ENOTSUP, syscall.EIO} {
		t.Run(code.Error(), func(t *testing.T) {
			syncJournalHandle = func(f *os.File) error {
				info, err := f.Stat()
				if err != nil {
					return err
				}
				if !info.IsDir() {
					return original(f)
				}
				return &os.PathError{Op: "sync", Path: f.Name(), Err: code}
			}
			j, _, err := openSnapshotJournal(t.TempDir(), "dir", journalMaxAge)
			if j != nil {
				j.Abandon()
			}
			if code == syscall.EIO {
				if !errors.Is(err, code) {
					t.Fatalf("sync failure = %v", err)
				}
			} else if err != nil || j == nil {
				t.Fatal("expected writable journal", err)
			}
		})
	}
}

func TestJournalPoisonSync(t *testing.T) {
	j, _ := openTornTestJournal(t, t.TempDir())
	defer j.Abandon()
	original := syncJournalHandle
	defer func() { syncJournalHandle = original }()
	syncJournalHandle = func(f *os.File) error {
		info, err := f.Stat()
		if err != nil || info.Size() != 0 {
			t.Fatal("expected open truncated journal", err)
		}
		return syscall.EIO
	}
	if err := poisonJournalFile(j.location); !errors.Is(err, syscall.EIO) {
		t.Fatalf("expected sync error, got %v", err)
	}
}

func TestJournalTornProofCount(t *testing.T) {
	for _, n := range []int{0, 1, 2} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			path, _ := seedTornTestJournal(t, t.TempDir(), true)
			j, _, err := openSnapshotJournalAt(testJournalPath(t, path), tornTestIdentity, journalMaxAge)
			if err != nil {
				t.Fatal(err)
			}
			switch n {
			case 0:
				err = j.Record(tornTestEntry("b"))
			case 2:
				err = j.recordVerification(tornTestEntry("a"), journalVerification{
					StoredObjectCheck: storedCheckOK,
					VerifiedAt:        time.Now().UTC(),
					BaseGeneration:    j.baseGeneration(),
				})
			}
			j.Abandon()
			if err != nil {
				t.Fatal(err)
			}
			appendRaw(t, path, longFragment(t))
			var logged bytes.Buffer
			previous := slog.Default()
			slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
			defer slog.SetDefault(previous)
			j, resumed, err := openAppendOnlyForTest(t, path, tornTestIdentity, journalMaxAge)
			if err != nil || !resumed {
				t.Fatal(resumed, err)
			}
			defer j.Abandon()
			if !strings.Contains(logged.String(), fmt.Sprintf("verificationRecordsDropped=%d", n)) {
				t.Fatal(logged.String())
			}
		})
	}
}

func TestJournalSyncResumedHandle(t *testing.T) {
	dir := t.TempDir()
	path, _ := seedTornTestJournal(t, dir, false)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	j, resumed := openTornTestJournal(t, dir)
	defer j.Abandon()
	if !resumed {
		t.Fatal("expected resume")
	}
	if at, err := j.file.Seek(0, io.SeekCurrent); err != nil || at != info.Size() {
		t.Fatal("expected end of journal", at, err)
	}
	// Go rejects WriteAt even for a zero-length write on an O_APPEND handle.
	if _, err := j.file.WriteAt(nil, 0); err != nil {
		t.Fatal(err)
	}
	if err := j.Record(tornTestEntry("c")); err != nil {
		t.Fatal(err)
	}
	if err := j.syncFile(); err != nil {
		t.Fatal(err)
	}
}
