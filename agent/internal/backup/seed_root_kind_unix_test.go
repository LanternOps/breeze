//go:build unix

package backup

import (
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
)

// An empty selected folder is itself an entry of the selected folder around
// it. That entry is no sign of former content.
func TestSeedRootEmptyInsideAnother(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("requires unprivileged listing")
	}
	s := kindSeries(t, "", true, true)
	parent := filepath.Join(s.root, "parent")
	empty := filepath.Join(parent, "empty")
	mustKind(t, os.MkdirAll(empty, 0755))
	settledFile(t, parent, "file", "data")
	s.extraRoots = []string{empty}
	series := s.next.SeriesID
	autoTrial(t, s)
	// The entry then comes from the complete backup, without a folder label.
	mustKind(t, os.Chmod(parent, 0))
	t.Cleanup(func() { _ = os.Chmod(parent, 0755) })
	s.pendingPart(t, "start")
	mustKind(t, os.Chmod(parent, 0755))
	s.next.AutoSlice, s.next.SeriesID = false, series
	s.settleKind(t, "")
}

// Junctions are kept in a list of their own. A folder that held nothing else
// still had content.
func TestSeedRootFolderOfJunctionsReplaced(t *testing.T) {
	for _, fresh := range []bool{false, true} {
		s := kindSeries(t, t.TempDir(), false, false)
		name := s.extraRoots[0]
		stubJunctionClassifier(t, `C:\Users\a\Music`)
		mustKind(t, syscall.Mkfifo(filepath.Join(name, "link"), 0600))
		s.startKind(t, false)
		mustKind(t, os.RemoveAll(name))
		settledFile(t, filepath.Dir(name), filepath.Base(name), "one file")
		if fresh {
			s.stage = privateStreamStage(t, t.TempDir())
		}
		j, err := s.run(t, 100, "")
		if closed := autoManifest(t, s, j, err); j.Status != jobStatusPartial || len(closed.Junctions) != 1 || closed.Junctions[0].SourcePath != filepath.Join(name, "link") {
			t.Errorf("fresh helper %t: status %s junctions %+v", fresh, j.Status, closed.Junctions)
		}
	}
}

// Behind another volume than before, the walk does not see what became of the
// old files. The rule for a folder inside a kept one leaves them alone.
func TestSeedRootInnerVolumeChanged(t *testing.T) {
	s := kindSeries(t, "", false, true)
	outer := filepath.Join(t.TempDir(), "outer")
	inner := filepath.Join(outer, "inner")
	child := newFolder(t, filepath.Join(inner, "mount", "item"), "child", "old")
	s.extraRoots = []string{outer, inner}
	s.mountStat = func(name string) (os.FileInfo, error) { return os.Lstat(name) }
	s.startKind(t, false)
	changeRecordedVolume(t, s.stage, "mount")
	changeRecordedVolume(t, s.stage, filepath.Join("mount", "item"))
	mustKind(t, os.RemoveAll(filepath.Dir(child)))
	settledFile(t, filepath.Join(inner, "mount"), "item", "of another volume")
	j, err := s.run(t, 100, "")
	if names := autoNames(autoManifest(t, s, j, err)); j.ErrorCount != 1 || !slices.Contains(names, ":"+child) {
		t.Errorf("errors %d files %q", j.ErrorCount, names)
	}
}

// A volume can go away during the scan, with a file in place of a folder
// above it. The walk of the folder in between does not decide over its files.
func TestSeedRootInnerGoneDuringScan(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("requires unprivileged listing")
	}
	s := kindSeries(t, "", false, true)
	outer := filepath.Join(t.TempDir(), "outer")
	inner := filepath.Join(outer, "inner")
	child := newFolder(t, filepath.Join(inner, "item", "volume"), "child", "old")
	s.extraRoots = []string{outer, inner, filepath.Dir(child)}
	s.startKind(t, false)
	mustKind(t, os.Chmod(outer, 0300))
	t.Cleanup(func() { _ = os.Chmod(outer, 0755) })
	prev, gone := rawWinAttrsFor, false
	t.Cleanup(func() { rawWinAttrsFor = prev })
	rawWinAttrsFor = func(info os.FileInfo) uint32 {
		if info.Name() == "f000" && !gone {
			gone = true
			mustKind(t, os.RemoveAll(filepath.Join(inner, "item")))
			settledFile(t, inner, "item", "one file")
		}
		return prev(info)
	}
	j, err := s.run(t, 100, "")
	if names := autoNames(autoManifest(t, s, j, err)); !gone || !slices.Contains(names, ":"+child) {
		t.Errorf("files %q", names)
	}
}

// An unfinished part can hold a file together with the old content of the
// folder it replaced. If the folder around them then cannot be listed, the
// backup keeps the content only.
func TestSeedRootBothKindsInPart(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("requires unprivileged listing")
	}
	eachSeries(t, func(t *testing.T, auto bool) {
		s := kindSeries(t, "", auto, true)
		outer := filepath.Join(t.TempDir(), "outer")
		item := filepath.Join(outer, "item")
		child := newFolder(t, filepath.Join(item, "inner"), "child", "")
		twin := settledFile(t, outer, "item-2", "twin")
		s.extraRoots = []string{outer, filepath.Dir(child)}
		replace := func() {
			mustKind(t, os.RemoveAll(item))
			settledFile(t, outer, "item", "1")
		}
		var part *Snapshot
		if auto {
			series := s.next.SeriesID
			autoTrial(t, s)
			replace()
			settledFile(t, outer, "later", "waits for the next part")
			part = s.slice(t, 1, "", "objects")
			s.next.AutoSlice, s.next.SeriesID = false, series
		} else {
			s.slice(t, 1, "", "objects")
			replace()
			s.stage = privateStreamStage(t, t.TempDir())
			part = s.slice(t, 100, "", "inventory_exhausted")
			s.next.SliceKind = "reconcile"
		}
		if names := autoNames(part); !slices.Contains(names, ":"+item) || !slices.Contains(names, ":"+child) {
			t.Fatalf("part %q", names)
		}
		mustKind(t, os.Chmod(outer, 0300))
		t.Cleanup(func() { _ = os.Chmod(outer, 0755) })
		j, err := s.run(t, 100, "")
		closed := autoManifest(t, s, j, err)
		assertRestorable(t, closed)
		names := autoNames(closed)
		if closed.CoverageKind != selectionComplete || j.Status != jobStatusPartial || slices.Contains(names, ":"+item) || !slices.Contains(names, ":"+child) || !slices.Contains(names, ":"+twin) {
			t.Errorf("%s %s files %q", closed.CoverageKind, j.Status, names)
		}
	})
}
