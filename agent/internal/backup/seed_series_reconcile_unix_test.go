//go:build unix

package backup

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

func TestSeedSeriesReconcile(t *testing.T) {
	s := newSeriesServer(t, 7)
	file := func(name string) string { return filepath.Join(s.root, name) }
	createTempFileIn(t, file("excluded"), "cache", "old")
	hidden := createTempFileIn(t, file("hidden"), "keep", "old")
	for _, dir := range []string{"hidden", "excluded"} {
		if err := os.Chmod(file(dir), 0755); err != nil {
			t.Fatal(err)
		}
	}
	// Freeze the inventory with f006 still pending. The next seed slice
	// drains it before the whole-tree reconcile.
	first := s.slice(t, 8, "", "")
	if first.Coverage.RootViews["path_0"] != "live" {
		t.Fatalf("seed view %+v", first.Coverage.RootViews)
	}
	for _, name := range []string{"f001", "f002", "f003"} {
		if err := os.Remove(file(name)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Rename(file("f004"), file("renamed")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("f005", file("f003")); err != nil {
		t.Fatal(err)
	}
	createTempFileIn(t, file("f002"), "child", "new")
	// A non-default mode forces a manifest entry even for a populated directory.
	if err := os.Chmod(file("f002"), 0700); err != nil {
		t.Fatal(err)
	}
	settledFile(t, s.root, "added", "fresh")
	settledFile(t, s.root, "f000", "changed")
	if err := os.Chmod(file("f005"), 0600); err != nil {
		t.Fatal(err)
	}
	s.slice(t, 20, "", "inventory_exhausted")
	s.next.SliceKind = "reconcile"
	s.next.FilterFingerprint = "exclude-cache"
	s.excludes = []string{"excluded/**"}
	if err := os.Chmod(file("hidden"), 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chmod(file("hidden"), 0755); err != nil {
			t.Error(err)
		}
	})
	j, err := s.run(t, 1, "")
	if err != nil {
		t.Fatal(err)
	}
	cp := s.promote(t, j)
	if cp == nil || cp.CoverageKind != checkpointKind || j.SeedResult.StopReason != "objects" {
		t.Fatalf("bounded reconcile %+v", j.SeedResult)
	}
	// Only "added" fit. The changed file, new child and renamed file remain.
	if j.SeedResult.BytesRemaining != 7+3+5 {
		t.Fatalf("remaining bytes %d", j.SeedResult.BytesRemaining)
	}
	drops := j.SeedResult.Outcomes
	if drops.DroppedByFilter != 1 {
		t.Fatalf("filter outcomes %+v", drops)
	}
	if os.Geteuid() != 0 && (j.SeedResult.UnknownSubtrees != 1 || len(cp.Coverage.UnknownSubtrees) != 1) {
		t.Fatalf("unknown %+v", cp.Coverage)
	}
	found := false
	for _, f := range cp.Files {
		if f.SourcePath == hidden && string(s.store.files[f.BackupPath]) == "old" {
			found = true
		}
	}
	if !found {
		t.Fatal("lost unreadable subtree")
	}
	if err := os.Chmod(file("hidden"), 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := s.run(t, 20, "manifest"); err == nil || s.restart == nil {
		t.Fatal("missed lost closing ack")
	}
	j, err = s.run(t, 20, "adopt")
	if err != nil {
		t.Fatal(err)
	}
	closeWire := s.promote(t, j)
	if closeWire == nil || closeWire.CoverageKind != "selection_complete" || j.Status != jobStatusCompleted || j.SeedResult.BytesRemaining != 0 || j.SeedResult.OutstandingFiles != 0 || j.SeedResult.LiveRoots != 1 || closeWire.Coverage.RootViews["path_0"] != "live" {
		t.Fatalf("close %+v %+v", j, j.SeedResult)
	}
	if drops.DroppedDeleted+j.SeedResult.Outcomes.DroppedDeleted != 2 {
		t.Fatalf("deletion outcomes %+v %+v", drops, j.SeedResult.Outcomes)
	}
	if err := filepath.WalkDir(s.stage, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		switch d.Name() {
		case "active.json", "outstanding", "flight":
			return fmt.Errorf("lingering state %s", p)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	out := t.TempDir()
	result, err := RestoreFromSnapshot(s.store, RestoreConfig{SnapshotID: closeWire.ID, TargetPath: out, WorkRoot: t.TempDir()}, nil)
	if err != nil || result.FilesFailed != 0 {
		t.Fatalf("restore %+v: %v", result, err)
	}
	want := seriesTree(t, s.root, true)
	got := seriesTree(t, filepath.Join(out, RestoreKey(SnapshotFile{SourcePath: s.root})), false)
	if !reflect.DeepEqual(want, got) {
		t.Fatalf("restore %v want %v", got, want)
	}
	clear(s.writes)
	j, err = s.run(t, 20, "ordinary")
	if err != nil || j.Snapshot == nil || j.Snapshot.BaseSnapshotID != closeWire.ID || j.ReferencedFiles != 7 || j.ReferencedBytes != closeWire.Size {
		t.Fatalf("incremental %+v: %v", j, err)
	}
	for key := range s.writes {
		if !strings.HasSuffix(key, "/"+snapshotManifestKey) {
			t.Fatal("unexpected upload", key)
		}
	}
}

func seriesTree(t *testing.T, root string, filter bool) map[string]string {
	t.Helper()
	tree := map[string]string{}
	err := filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil || p == root {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		var content string
		if info.Mode().IsRegular() {
			b, e := os.ReadFile(p)
			content, err = string(b), e
		} else if info.Mode()&os.ModeSymlink != 0 {
			content, err = os.Readlink(p)
		}
		tree[p[len(root)+1:]] = fmt.Sprintf("%s %v %s", info.Mode(), fileOwner(info), content)
		// Ordinary restores keep the excluded directory as a placeholder (#5493).
		if filter && d.Name() == "excluded" {
			return filepath.SkipDir
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return tree
}

func TestSeedSeriesReconcileRawName(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("requires a filesystem supporting raw name bytes")
	}
	s := newSeriesServer(t, 2)
	name := filepath.Join(s.root, "invalid-\xff")
	if err := os.WriteFile(name, []byte("data"), 0600); err != nil {
		t.Skipf("filesystem rejected name: %v", err)
	}
	s.slice(t, 10, "", "inventory_exhausted")
	s.next.SliceKind = "reconcile"
	j, err := s.run(t, 10, "")
	if err != nil {
		t.Fatal(err)
	}
	wire := s.promote(t, j)
	if wire == nil || wire.CoverageKind != "selection_complete" || j.ErrorCount != 1 || j.SeedResult.OutstandingFiles != 1 || !reflect.DeepEqual(wire.Coverage.Outstanding, []SeedOutstanding{{Path: fmt.Sprintf("%+q", name), Reason: "unreadable"}}) {
		t.Fatalf("raw name %+v %+v", wire, j)
	}
}
