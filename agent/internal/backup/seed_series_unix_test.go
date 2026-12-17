//go:build unix

package backup

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestSeedSeriesRestore(t *testing.T) {
	s := newSeriesServer(t, 12)
	junction := filepath.Join(s.root, "music")
	if err := syscall.Mkfifo(junction, 0600); err != nil {
		t.Fatal(err)
	}
	const target = `C:\Users\a\Music`
	stubJunctionClassifier(t, target)
	for i := range 12 {
		if err := os.Chmod(filepath.Join(s.root, fmt.Sprintf("f%03d", i)), 0600|os.FileMode(i%8)<<3); err != nil {
			t.Fatal(err)
		}
	}
	var last *Snapshot
	for i := range 3 {
		last = s.slice(t, 4, "", "")
		s.once(t, (i+1)*4)
		if len(last.Junctions) != 1 || last.Junctions[0].SourcePath != junction || last.Junctions[0].Target != target {
			t.Fatalf("junctions %+v", last.Junctions)
		}
		// Only the first walk sees the junction. Later checkpoints must carry it.
		if i == 0 {
			if err := os.Remove(junction); err != nil {
				t.Fatal(err)
			}
		}
	}
	out := t.TempDir()
	result, err := RestoreFromSnapshot(s.store, RestoreConfig{SnapshotID: last.ID, TargetPath: out, WorkRoot: t.TempDir()}, nil)
	if err != nil || result.FilesFailed != 0 {
		t.Fatalf("restore %+v: %v", result, err)
	}
	bySource := map[string]SnapshotFile{}
	for _, f := range last.Files {
		bySource[f.SourcePath] = f
	}
	for i := range 12 {
		name := filepath.Join(s.root, fmt.Sprintf("f%03d", i))
		f := bySource[name]
		info, err := os.Stat(name)
		if err != nil {
			t.Fatal(err)
		}
		if f.Size != int64(i+1) || f.Mode != uint32(info.Mode().Perm()) || f.Owner == nil || *f.Owner != *fileOwner(info) {
			t.Fatalf("metadata %q %+v", name, f)
		}
		data, err := os.ReadFile(filepath.Join(out, RestoreKey(f)))
		if err != nil || string(data) != strings.Repeat("x", i+1) {
			t.Fatalf("restore %q got %q: %v", name, data, err)
		}
	}
}

func TestSeedSeriesDrift(t *testing.T) {
	s := newSeriesServer(t, 6)
	s.slice(t, 5, "", "")
	for _, name := range []string{"f001", "f002", "f003"} {
		if err := os.Remove(filepath.Join(s.root, name)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(s.root, "f002"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("f004", filepath.Join(s.root, "f003")); err != nil {
		t.Fatal(err)
	}
	createTempFile(t, s.root, "added", "fresh")
	createTempFile(t, s.root, "f000", "changed")
	last := s.slice(t, 10, "", "")
	// Ordinary slices drain the frozen inventory. The addition waits for
	// reconciliation, and the changed, deleted, directory and link paths
	// keep their already-covered bytes. Only f005 was pending.
	s.once(t, 6)
	if len(last.Files) != 6 {
		t.Fatalf("unexpected inventory %+v", last.Files)
	}
	for i, f := range last.Files {
		if f.SourcePath != filepath.Join(s.root, fmt.Sprintf("f%03d", i)) || f.Kind != "" || string(s.store.files[f.BackupPath]) != strings.Repeat("x", i+1) {
			t.Fatalf("drift entry %d: %+v", i, f)
		}
	}
}
