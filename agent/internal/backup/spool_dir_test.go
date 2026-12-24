package backup

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

func TestFileSpoolExclusion(t *testing.T) {
	for _, tc := range []struct {
		name string
		mode os.FileMode
	}{
		{"private", 0700}, {"shared parent", 0755},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "volume")
			if _, err := TrustedStateDir(root); err != nil {
				t.Fatal(err)
			}
			if runtime.GOOS != "windows" {
				if err := os.Chmod(root, tc.mode); err != nil {
					t.Fatal(err)
				}
			}
			staging := filepath.Join(root, "staging")
			data := filepath.Join(root, "a")
			if err := os.WriteFile(data, []byte("data"), 0600); err != nil {
				t.Fatal(err)
			}
			job, err := openWalkSpool(staging, 1)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := job.Close(); err != nil {
					t.Error(err)
				}
			}()
			// Spill before the root listing, then force additional spills during
			// traversal. A whole-volume walk must never collect its own runs.
			initial := newWalkSink(job.Dir, 1)
			if err := initial.add(backupFile{sourcePath: data}); err != nil {
				t.Fatal(err)
			}
			sink := newWalkSink(job.Dir, 1)
			if _, err := new(BackupManager).walkBackupFiles(t.Context(), []string{root}, nil, []string{staging}, sink); err != nil {
				t.Fatal(err)
			}
			seen := false
			if err := sink.drain(func(f backupFile) error {
				if f.sourcePath != data {
					t.Errorf("collected %q", f.sourcePath)
				}
				seen = seen || f.sourcePath == data
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			if !seen {
				t.Fatal("no user file")
			}
		})
	}
}

func TestFileSpoolExclusive(t *testing.T) {
	staging := filepath.Join(t.TempDir(), "state", "staging")
	if _, err := TrustedStateDir(filepath.Dir(staging)); err != nil {
		t.Fatal(err)
	}
	first, err := openWalkSpool(staging, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := first.Close(); err != nil {
			t.Error(err)
		}
	}()
	// Busy first slots must remain exclusive when another helper opens
	// its own workspace under the same leaf.
	release, err := acquireFileLockInRoot(first.leaf, "run.lock", first.path+".lock")
	if err == nil {
		release()
	}
	if !errors.Is(err, ErrLockBusy) {
		t.Fatalf("second open: %v", err)
	}
}

// Simulate a process killed with a downloaded manifest and a partially
// written sort run. The next helper can reclaim both, never the journal.
func TestFileSpoolCrash(t *testing.T) {
	staging := filepath.Join(t.TempDir(), "state", "staging")
	if _, err := TrustedStateDir(filepath.Dir(staging)); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(staging, ".breeze-file-spool", "run")
	if _, err := TrustedStateDir(path); err != nil {
		t.Fatal(err)
	}
	journal := filepath.Join(staging, "journal.jsonl")
	for _, file := range []string{journal, filepath.Join(path, ".breeze-run-1"), filepath.Join(path, "object-1")} {
		if err := os.WriteFile(file, []byte("customer"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	next, err := openWalkSpool(staging, 1)
	if err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(path)
	if err != nil || len(entries) > 0 {
		t.Errorf("after crash: %v %v", entries, err)
	}
	if err := next.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("after close: %v", err)
	}
	if b, err := os.ReadFile(journal); err != nil || string(b) != "customer" {
		t.Fatalf("journal %q %v", b, err)
	}
}

func TestFileSpoolUnsafeLeaf(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix mode bits")
	}
	staging := filepath.Join(t.TempDir(), "state", "staging")
	if _, err := TrustedStateDir(filepath.Dir(staging)); err != nil {
		t.Fatal(err)
	}
	leaf := filepath.Join(staging, ".breeze-file-spool")
	if err := os.MkdirAll(leaf, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(leaf, 0755); err != nil {
		t.Fatal(err)
	}
	s, err := openWalkSpool(staging, 1)
	if err == nil {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
		t.Fatal("accepted unsafe leaf")
	}
	if fi, err := os.Stat(leaf); err != nil || fi.Mode().Perm() != 0755 {
		t.Fatalf("unsafe leaf changed: %v %v", fi, err)
	}
}

func TestFileSpoolProjection(t *testing.T) {
	for _, tc := range []struct{ previous, base, journal, want uint64 }{
		{0, 0, 0, 0},
		{5000000, 0, 0, 5600000000},
		{0, 5000000, 55, 13100000055},
		{4, 1, 10, 5990},
		{^uint64(0), 0, 0, ^uint64(0)},
		{1, 0, ^uint64(0), ^uint64(0)},
	} {
		if got := projectFileSpool(tc.previous, tc.base, tc.journal); got != tc.want {
			t.Fatalf("%+v: got %d", tc, got)
		}
	}
}

func TestFileSpoolDiskFull(t *testing.T) {
	for _, stage := range []string{"preflight", "walk", "manifest"} {
		t.Run(stage, func(t *testing.T) {
			staging := filepath.Join(t.TempDir(), "staging")
			journal := filepath.Join(staging, "journal.jsonl")
			if err := os.MkdirAll(staging, 0700); err != nil {
				t.Fatal(err)
			}
			initial := corpusJournals(t, 1)["verified"]
			if err := os.WriteFile(journal, initial, 0600); err != nil {
				t.Fatal(err)
			}
			var path string
			full := stage == "preflight"
			free := func(dir string) (uint64, uint64, error) {
				path = dir
				if full {
					return 42, 1 << 32, nil
				}
				return 1 << 32, 1 << 32, nil
			}
			d, err := openFileSpool(staging, 100, free)
			if err == nil {
				full = true
				switch stage {
				case "walk":
					err = newWalkSink(d.Dir, 1).add(backupFile{sourcePath: "a"})
				case "manifest":
					err = d.checkSpace(100)
				}
				if e := d.Close(); e != nil {
					t.Fatal(e)
				}
			}
			if !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: "+path+" needs ") || !strings.Contains(err.Error(), "42 bytes free; nothing was published and the next run resumes") {
				t.Fatal(err)
			}
			if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("spool after failure: %v", err)
			}
			if b, err := os.ReadFile(journal); err != nil || !bytes.Equal(b, initial) {
				t.Fatal("journal changed after disk failure", err)
			}
		})
	}
}

func TestSpoolConcurrentRuns(t *testing.T) {
	staging := t.TempDir()
	first, err := openWalkSpool(staging, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := first.Close(); err != nil {
			t.Error(err)
		}
	}()
	second, err := openWalkSpool(staging, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := second.Close(); err != nil {
			t.Error(err)
		}
	}()
	if first.path == second.path {
		t.Fatal("second run shares workspace")
	}
	sink := newWalkSink(second.Dir, 1)
	if err := sink.add(backupFile{sourcePath: "keep"}); err != nil {
		t.Fatal(err)
	}
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	next, err := openWalkSpool(staging, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := next.Close(); err != nil {
			t.Error(err)
		}
	}()
	if next.path != first.path {
		t.Fatal("did not reuse free slot")
	}
	seen := false
	if err := sink.drain(func(f backupFile) error { seen = f.sourcePath == "keep"; return nil }); err != nil || !seen {
		t.Fatal("lost second workspace", err)
	}
	// A crash in the second slot must be swept even if the first is free.
	if err := second.Close(); err != nil {
		t.Fatal(err)
	}
	if err := next.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := TrustedStateDir(second.path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(second.path, "stale"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	final, err := openWalkSpool(staging, 1)
	if err != nil {
		t.Fatal(err)
	}
	if err := final.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(second.path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("stale slot remains", err)
	}
}

func TestSpoolSharedLockError(t *testing.T) {
	if !errors.Is(ErrLockBusy, extsort.ErrLockBusy) {
		t.Fatal("different busy sentinels")
	}
}

func TestSpoolBaseStagingProjection(t *testing.T) {
	const want = 260 + 260 + 600 + 300 + 600 + 600
	if got := projectFileSpool(1, 1, 0); got != want {
		t.Fatalf("base download and assembly: got %d want %d", got, want)
	}
	if got := projectFileSpool(0, ^uint64(0)/1500+1, 0); got != ^uint64(0) {
		t.Fatalf("projection wrapped: %d", got)
	}
}

func TestSpoolReplayBorrowsWorkspace(t *testing.T) {
	staging := t.TempDir()
	path := filepath.Join(staging, "journal")
	if err := os.WriteFile(path, corpusJournals(t, 3)["verified"], 0600); err != nil {
		t.Fatal(err)
	}
	s, err := openWalkSpool(staging, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	}()
	sink := newWalkSink(s.Dir, 1)
	if err := sink.add(backupFile{sourcePath: "keep"}); err != nil {
		t.Fatal(err)
	}
	b := newJournalReplay(s.Dir, 1)
	r, err := scanJournal(testJournalPath(t, path), b.add)
	if err != nil {
		t.Fatal(err)
	}
	spool, err := b.finish(r)
	if err != nil {
		t.Fatal(err)
	}
	if err := spool.Close(); err != nil {
		t.Fatal(err)
	}
	files, err := fs.Glob(s.run.FS(), ".breeze-run-*")
	if err != nil || len(files) != 1 {
		t.Fatalf("only walk run should remain, got %v %v", files, err)
	}
	if err := sink.add(backupFile{sourcePath: "more", snapshotPath: "more"}); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := sink.drain(func(backupFile) error { count++; return nil }); err != nil || count != 2 {
		t.Fatal(count, err)
	}
}

// Tests without a walk still need a run owner outside the journal.
func openAppendOnlyForTest(t *testing.T, path, identity string, maxAge time.Duration) (*snapshotJournal, bool, error) {
	t.Helper()
	s, err := openWalkSpool(filepath.Dir(path), 0)
	if err != nil {
		return nil, false, err
	}
	t.Cleanup(func() {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	})
	return openSnapshotJournalAt(testJournalPath(t, path), identity, maxAge, s)
}

func TestSpoolJournalLowSpace(t *testing.T) {
	old := fileSpoolFreeSpace
	t.Cleanup(func() { fileSpoolFreeSpace = old })
	fileSpoolFreeSpace = func(string) (uint64, uint64, error) { return 42, 1 << 32, nil }
	path := filepath.Join(t.TempDir(), "journal")
	data := corpusJournals(t, 3)["verified"]
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	j, _, err := openAppendOnlyForTest(t, path, "corpus", time.Hour)
	if j != nil {
		j.Abandon()
	}
	if j != nil || !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ") {
		t.Fatalf("journal open: %v", err)
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, data) {
		t.Fatal("journal modified", err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(path), ".breeze-file-spool", "run")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("workspace not removed", err)
	}
}

func TestSpoolFailedReplayDropsPartialRuns(t *testing.T) {
	staging := t.TempDir()
	path := filepath.Join(staging, "journal")
	data := corpusJournals(t, 3)["verified"]
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	// Allow preflight, each input line and the first collapsed output.
	writes := bytes.Count(data, []byte("\n")) + 1
	s, err := openFileSpool(staging, 0, func(string) (uint64, uint64, error) {
		writes--
		if writes < 0 {
			return 42, 1 << 32, nil
		}
		return 1 << 32, 1 << 32, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	}()
	j, _, err := openSpoolingJournal(testJournalPath(t, path), "corpus", time.Hour, s, 1)
	if j != nil {
		j.Abandon()
	}
	if !errors.Is(err, extsort.ErrDiskFull) {
		t.Fatalf("expected a failed merge, got %v", err)
	}
	files, err := fs.Glob(s.run.FS(), ".breeze-run-*")
	if err != nil || len(files) > 0 {
		t.Fatalf("unfinished replay left runs %v %v", files, err)
	}
}

func TestSpoolJournalLifetime(t *testing.T) {
	for _, exit := range []string{"complete", "abandon"} {
		t.Run(exit, func(t *testing.T) {
			staging := t.TempDir()
			path := filepath.Join(staging, "journal")
			if err := os.WriteFile(path, corpusJournals(t, 3)["verified"], 0600); err != nil {
				t.Fatal(err)
			}
			s, err := openWalkSpool(staging, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := s.Close(); err != nil {
					t.Error(err)
				}
				if _, err := os.Stat(s.path); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("run survived owner close: %v", err)
				}
			}()
			j, resumed, err := openSnapshotJournalAt(testJournalPath(t, path), "corpus", time.Hour, s)
			if err != nil || !resumed {
				t.Fatal("resume", err)
			}
			sink := newWalkSink(s.Dir, 1)
			if err := sink.add(backupFile{sourcePath: "keep"}); err != nil {
				t.Fatal(err)
			}
			if exit == "complete" {
				if err := j.Complete(); err != nil {
					t.Fatal(err)
				}
			} else {
				j.Abandon()
			}
			if s.run == nil || j.replay != nil {
				t.Fatal("journal must release only its replay")
			}
			seen := false
			if err := sink.drain(func(f backupFile) error { seen = f.sourcePath == "keep"; return nil }); err != nil || !seen {
				t.Fatal("lost walk run", err)
			}
		})
	}
}

func TestSpoolSweepFailure(t *testing.T) {
	staging := t.TempDir()
	leaf := filepath.Join(staging, ".breeze-file-spool")
	if _, err := TrustedStateDir(leaf); err != nil {
		t.Fatal(err)
	}
	// Slot 1 cannot be swept safely. Slot 2 still needs reclaiming.
	for _, name := range []string{"run-1.lock", "run-1", "run-2.lock"} {
		if err := os.WriteFile(filepath.Join(leaf, name), []byte("keep"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := TrustedStateDir(filepath.Join(leaf, "run-2")); err != nil {
		t.Fatal(err)
	}
	s, err := openWalkSpool(staging, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(filepath.Join(leaf, "run-1")); err != nil || string(data) != "keep" {
		t.Fatal("changed untrusted entry", err)
	}
	if _, err := os.Stat(filepath.Join(leaf, "run-2")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("sweep stopped early", err)
	}
}

func TestSpoolHelperProcesses(t *testing.T) {
	const child = "BREEZE_TEST_SPOOL_CHILD"
	staging := os.Getenv(child)
	parent := staging == ""
	if parent {
		staging = t.TempDir()
	}
	s, err := openWalkSpool(staging, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	}()
	if !parent {
		if s.name != "run-1" {
			t.Fatal("child slot", s.name)
		}
		return
	}
	sink := newWalkSink(s.Dir, 1)
	if err := sink.add(backupFile{sourcePath: "keep"}); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestSpoolHelperProcesses$")
	cmd.Env = append(os.Environ(), child+"="+staging)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("other helper: %v %s", err, out)
	}
	seen := false
	if err := sink.drain(func(f backupFile) error { seen = f.sourcePath == "keep"; return nil }); err != nil || !seen {
		t.Fatal("other helper removed live run", err)
	}
}

func TestSpoolFirstSlotWipeFailure(t *testing.T) {
	staging := t.TempDir()
	leaf := filepath.Join(staging, ".breeze-file-spool")
	if _, err := TrustedStateDir(leaf); err != nil {
		t.Fatal(err)
	}
	// A leftover that is unsafe to wipe must not prevent opening slot 1.
	run := filepath.Join(leaf, "run")
	if err := os.WriteFile(run, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	s, err := openWalkSpool(staging, 0)
	if err != nil {
		t.Fatal(err)
	}
	if s.name != "run-1" {
		t.Errorf("claimed %q, want run-1", s.name)
	}
	// Even while slot 1 is active the abandoned slot must be unlocked.
	release, err := acquireFileLockInRoot(s.leaf, "run.lock", run+".lock")
	if err != nil {
		t.Error(err)
	} else {
		release()
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if contents, err := os.ReadFile(run); err != nil || string(contents) != "keep" {
		t.Fatalf("untrusted slot changed: %q %v", contents, err)
	}
}

func TestSpoolWipeLimit(t *testing.T) {
	staging := t.TempDir()
	leaf := filepath.Join(staging, ".breeze-file-spool")
	if _, err := TrustedStateDir(leaf); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"run", "run-1", "run-2", "run-3", "run-4", "run-5", "run-6", "run-7"} {
		if err := os.WriteFile(filepath.Join(leaf, name), []byte("keep"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	s, err := openWalkSpool(staging, 0)
	if err == nil {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
		t.Fatal("continued creating lock files after eight failed wipes")
	}
	if !strings.Contains(err.Error(), leaf) || !strings.Contains(err.Error(), "permissions") {
		t.Errorf("not actionable: %v", err)
	}
	if _, err := os.Stat(filepath.Join(leaf, "run-8.lock")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unexpected ninth slot", err)
	}
	// Every failed attempt releases its lock.
	if err := os.Remove(filepath.Join(leaf, "run")); err != nil {
		t.Fatal(err)
	}
	s, err = openWalkSpool(staging, 0)
	if err != nil {
		t.Fatal(err)
	}
	if s.name != "run" {
		t.Error("first slot still locked")
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
}
