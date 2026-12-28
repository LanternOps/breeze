package backup

import (
	"bytes"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

func TestCheckpointJournalLocation(t *testing.T) {
	for _, mode := range []string{"staging", "private", "shared"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			state := seedTestHome(t, root)
			stage := filepath.Join(root, "stage")
			for _, dir := range []string{state, stage} {
				if _, err := TrustedStateDir(dir); err != nil {
					t.Fatal(err)
				}
				createTempFile(t, dir, "excluded", "private")
			}
			for _, name := range []string{"one.txt", "two.txt"} {
				createTempFile(t, root, name, name)
				old := time.Now().Add(-time.Hour)
				if err := os.Chtimes(filepath.Join(root, name), old, old); err != nil {
					t.Fatal(err)
				}
			}
			cfg := BackupConfig{Paths: []string{root}, StagingDir: stage, Provider: newMockProvider()}
			first, err := NewBackupManager(cfg).RunBackup()
			if err != nil {
				t.Fatal(err)
			}
			store := newMockProvider()
			cfg.Provider = store
			dir := state
			if mode == "staging" {
				dir = stage
			}
			j, _, err := openSnapshotJournal(dir, journalIdentity(store, cfg.Paths), journalMaxAge)
			if err != nil {
				t.Fatal(err)
			}
			before, err := j.file.Stat()
			if err != nil {
				t.Fatal(err)
			}
			count := 0
			for _, f := range first.Snapshot.Files {
				if !strings.HasSuffix(f.SourcePath, ".txt") {
					continue
				}
				f.BackupPath = strings.Replace(f.BackupPath, first.Snapshot.ID, j.snapshotID, 1)
				if err := j.Record(f); err != nil {
					t.Fatal(err)
				}
				count++
			}
			j.Abandon()
			if err := os.Remove(j.path + journalLockSuffix); err != nil {
				t.Fatal(err)
			}
			info, err := os.Stat(j.path)
			if err != nil || count != 2 {
				t.Fatal(count, err)
			}
			t.Logf("%d bytes for %d entries", info.Size()-before.Size(), count)
			if mode == "shared" {
				defer shareSeedParent(t, dir)()
				cfg.StagingDir = ""
				if err := os.Remove(filepath.Join(stage, "excluded")); err != nil {
					t.Fatal(err)
				}
			}
			var logs bytes.Buffer
			oldLog := log
			log = slog.New(slog.NewTextHandler(&logs, nil))
			defer func() { log = oldLog }()
			job, err := NewBackupManager(cfg).RunBackup()
			if mode == "shared" {
				if strings.Count(logs.String(), "level=WARN") != 1 || !strings.Contains(logs.String(), filepath.Base(state)) || !strings.Contains(logs.String(), "error=") {
					t.Errorf("expected one folder warning: %s", logs.String())
				}
				if !strings.Contains(logs.String(), "pass=streaming") {
					t.Errorf("expected streaming: %s", logs.String())
				}
				if job == nil || strings.Count(job.Warning, state) != 1 || !strings.Contains(job.Warning, "start over") || !strings.Contains(job.Warning, "permissions") {
					t.Errorf("expected one actionable checkpoint warning: %+v", job)
				}
			}
			if err != nil || job.Status != jobStatusCompleted {
				t.Fatal(job, err)
			}
			resume := mode == "private"
			if !resume {
				if _, err := os.Stat(j.path + journalLockSuffix); !os.IsNotExist(err) {
					t.Error("created lock in unused folder")
				}
			}
			if (job.Snapshot.ID == j.snapshotID) != resume {
				t.Errorf("unexpected snapshot %s", job.Snapshot.ID)
			}
			uploaded := 0
			for _, f := range job.Snapshot.Files {
				if filepath.Base(f.SourcePath) == "excluded" {
					t.Fatal("included journal folder")
				}
				if _, ok := store.files[f.BackupPath]; ok && strings.HasSuffix(f.SourcePath, ".txt") {
					uploaded++
				}
			}
			if resume && uploaded != 0 || !resume && uploaded != 2 {
				t.Errorf("uploaded %d", uploaded)
			}
			if !resume {
				if after, err := os.Stat(j.path); err != nil || !os.SameFile(info, after) || after.Size() != info.Size() {
					t.Error("changed old journal", err)
				}
			}
		})
	}
}

func testJournalPath(t *testing.T, path string) journalPath {
	t.Helper()
	root, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = root.Close() })
	return journalPath{root, filepath.Base(path)}
}

func readJournal(path string) (*journalRead, error) {
	root, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	return scanJournal(journalPath{root, filepath.Base(path)}, nil)
}

// Low-level fixtures use temporary directories with platform default permissions.
func openSnapshotJournal(dir, identity string, maxAge time.Duration) (*snapshotJournal, bool, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, false, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, false, err
	}
	j, resumed, err := openRunJournal(root, identity, maxAge, nil)
	if j == nil {
		_ = root.Close()
	} else {
		j.lock.ownedRoot = root
	}
	return j, resumed, err
}

func defaultTestJournal(t *testing.T) string {
	t.Helper()
	dir, ok := resolveJournalDir("")
	if !ok {
		t.Fatal("no journal directory")
	}
	if _, err := TrustedStateDir(dir); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestCheckpointJournalEntrySize(t *testing.T) {
	j, _, err := openSnapshotJournal(t.TempDir(), "size", journalMaxAge)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	before, err := j.file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	const n = 1000
	for i := range n {
		if err := j.Record(memoryEntry(i, brokeredJournalID)); err != nil {
			t.Fatal(err)
		}
	}
	after, err := j.file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%d bytes for %d entries without the header", after.Size()-before.Size(), n)
}

func TestCheckpointJournalReserve(t *testing.T) {
	old := seedParentFreeSpace
	t.Cleanup(func() { seedParentFreeSpace = old })
	seedParentFreeSpace = func(string) (uint64, uint64, error) { return 1, 100 << 30, nil }
	state := seedTestHome(t, t.TempDir())
	seed := seedStateManager(t, t.TempDir(), func() { t.Fatal("unexpected seed probe") })
	seed.seedJournalForTest = state
	if _, err := seed.RunBackup(); !errors.Is(err, extsort.ErrDiskFull) {
		t.Fatalf("seed reserve: %v", err)
	}
	if _, err := os.Stat(state); !os.IsNotExist(err) {
		t.Fatalf("seed should leave the folder missing: %v", err)
	}
	src := t.TempDir()
	createTempFile(t, src, "file", "content")
	cfg := BackupConfig{Paths: []string{src}, StagingDir: t.TempDir(), Provider: newMockProvider()}
	if _, err := NewBackupManager(cfg).RunBackup(); err != nil {
		t.Fatal(err)
	}
	name := journalFileName(journalIdentity(cfg.Provider, cfg.Paths))
	if _, err := os.Stat(filepath.Join(state, name+journalLockSuffix)); err != nil {
		t.Errorf("ordinary run did not open checkpoint: %v", err)
	}
}

type checkpointWriteFunc func([]byte) (int, error)

func (w checkpointWriteFunc) Write(p []byte) (int, error) { return w(p) }

func TestCheckpointJournalFull(t *testing.T) {
	full := syscall.ENOSPC
	if runtime.GOOS == "windows" {
		full = syscall.Errno(112)
	}
	for _, site := range []string{"open", "header", "record", "verification", "tail", "restart"} {
		for _, layout := range []string{"default", "staged"} {
			t.Run(site+"/"+layout, func(t *testing.T) {
				state := seedTestHome(t, t.TempDir())
				src := t.TempDir()
				for _, name := range []string{"one", "two", "three"} {
					settledFile(t, src, name, name)
				}
				store := newMockProvider()
				cfg := BackupConfig{Paths: []string{src}, Provider: store}
				if layout == "staged" {
					cfg.StagingDir = t.TempDir()
				}
				failed := false
				wantUploads := 3
				identity := journalIdentity(store, cfg.Paths)
				if _, err := TrustedStateDir(state); err != nil {
					t.Fatal(err)
				}
				switch site {
				case "verification":
					entry := journaledEntry(t, filepath.Join(src, "one"), brokeredJournalID, "one")
					seedBrokeredJournal(t, state, identity, brokeredJournalID, "", "", entry)
					wantUploads--
				case "restart":
					seedBrokeredJournal(t, state, identity, brokeredJournalID, brokeredOtherJob, "")
				case "tail":
					seedBrokeredJournal(t, state, identity, brokeredJournalID, "", "")
					appendRaw(t, filepath.Join(state, journalFileName(identity)), "{")
					defer setJournalTailRepairFnForTest(func(path string, _ int64, _ journalHeader) error {
						if filepath.Dir(path) != state {
							t.Fatal(path)
						}
						failed = true
						return full
					})()
				}
				old := journalOutput
				defer func() { journalOutput = old }()
				journalOutput = func(f *os.File) io.Writer {
					if filepath.Dir(f.Name()) != state {
						return f
					}
					return checkpointWriteFunc(func(p []byte) (int, error) {
						if failed {
							t.Error("retried checkpoint write")
						}
						if site == "open" || site == "restart" ||
							site == "header" && bytes.HasPrefix(p, journalHeaderUpdatePrefix) ||
							site == "verification" && bytes.Contains(p, []byte(`"verification"`)) ||
							site == "record" && bytes.Contains(p, []byte(`"sourcePath"`)) {
							failed = true
							return checkpointFull{full}.Write(p)
						}
						return f.Write(p)
					})
				}
				job, err := NewBackupManager(cfg).RunBackup()
				if !failed {
					t.Fatalf("missed injection: %v", err)
				}
				if layout == "default" && site != "restart" && site != "tail" {
					if !errors.Is(err, extsort.ErrDiskFull) || job.Status != jobStatusFailed || countManifestUploads(store) != 0 {
						t.Fatalf("status=%s err=%v", job.Status, err)
					}
					return
				}
				if err != nil || job.Status != jobStatusCompleted {
					t.Fatalf("status=%s err=%v", job.Status, err)
				}
				wants := []string{state, "start over", "free up space"}
				if layout == "default" {
					wants = []string{warnJournalCheckpointingDisabled}
				}
				for _, want := range wants {
					if strings.Count(strings.ToLower(job.Warning), strings.ToLower(want)) != 1 {
						t.Errorf("expected %q once in %q", want, job.Warning)
					}
				}
				uploaded := 0
				for _, f := range job.Snapshot.Files {
					if _, ok := store.files[f.BackupPath]; ok && f.HasContent() {
						uploaded++
					}
				}
				if uploaded != wantUploads || countManifestUploads(store) != 1 {
					t.Fatalf("uploaded %d files, %d manifests", uploaded, countManifestUploads(store))
				}
			})
		}
	}
}

func TestCheckpointReplayWorkspaceFull(t *testing.T) {
	state := seedTestHome(t, t.TempDir())
	if _, err := TrustedStateDir(state); err != nil {
		t.Fatal(err)
	}
	store := newMockProvider()
	src := t.TempDir()
	cfg := BackupConfig{Paths: []string{src}, Provider: store, StagingDir: t.TempDir()}
	var entries []SnapshotFile
	for _, name := range []string{"one", "two"} {
		entries = append(entries, journaledEntry(t, settledFile(t, src, name, name), brokeredJournalID, name))
	}
	seedBrokeredJournal(t, state, journalIdentity(store, cfg.Paths), brokeredJournalID, "", "", entries...)
	// Let preflight pass, then fail the first sort spill during replay.
	run := &streamRun{budget: 1}
	old := fileSpoolFreeSpace
	defer func() { fileSpoolFreeSpace = old }()
	failed := false
	fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
		if run.spilled && isWithinDir(dir, cfg.StagingDir) {
			failed = true
			return 0, 1 << 34, nil
		}
		return 1 << 34, 1 << 34, nil
	}
	job, err := NewBackupManager(cfg).runWithPass(t.Context(), nil, run)
	if !failed || !errors.Is(err, extsort.ErrDiskFull) || job.Status != jobStatusFailed || countManifestUploads(store) != 0 {
		t.Fatalf("spill=%v status=%s error=%v", failed, job.Status, err)
	}
}
