package backup

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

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
	other, err := openWalkSpool(staging, 1)
	if err == nil {
		if err := other.Close(); err != nil {
			t.Error(err)
		}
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
		{0, 5000000, 55, 7100000055},
		{4, 1, 10, 4790},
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
