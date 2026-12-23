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
// old files. What it finds there does not decide over them.
func TestSeedRootVolumeChangedKinds(t *testing.T) {
	for _, mount := range []string{"", "mount"} {
		s := kindSeries(t, "", false, true)
		root := filepath.Join(t.TempDir(), "outer", "inner")
		item := filepath.Join(root, mount, "item")
		child := newFolder(t, item, "child", "old")
		s.extraRoots = []string{filepath.Dir(root), root}
		s.mountStat = func(name string) (os.FileInfo, error) { return os.Lstat(name) }
		s.startKind(t, false)
		for _, rel := range []string{mount, filepath.Join(mount, "item")} {
			changeRecordedVolume(t, s.stage, rel)
		}
		mustKind(t, os.RemoveAll(item))
		settledFile(t, filepath.Dir(item), "item", "of another volume")
		j, err := s.run(t, 100, "")
		if names := autoNames(autoManifest(t, s, j, err)); j.ErrorCount == 0 || !slices.Contains(names, ":"+child) {
			t.Errorf("mount %q: errors %d files %q", mount, j.ErrorCount, names)
		}
	}
}

// A volume can go away during the scan, with a file in place of a folder
// above it. The walk of the folder in between does not decide over its files.
func TestSeedRootInnerGoneDuringScan(t *testing.T) {
	for _, selected := range []string{"folder", "file"} {
		t.Run(selected, func(t *testing.T) {
			s := kindSeries(t, "", false, true)
			outer := filepath.Join(t.TempDir(), "outer")
			inner := filepath.Join(outer, "inner")
			item := filepath.Join(inner, "item")
			child := newFolder(t, filepath.Join(item, "volume"), "child", "old")
			s.extraRoots = []string{outer, inner, filepath.Dir(child)}
			if selected == "file" {
				s.extraRoots[2] = child
			}
			s.startKind(t, false)
			notListed(t, outer)
			prev, gone := rawWinAttrsFor, false
			t.Cleanup(func() { rawWinAttrsFor = prev })
			rawWinAttrsFor = func(info os.FileInfo) uint32 {
				if info.Name() == "f000" && !gone {
					gone = true
					mustKind(t, os.RemoveAll(item))
					settledFile(t, inner, "item", "one file")
				}
				return prev(info)
			}
			_, closed := s.closeKinds(t, "", item)
			if !gone {
				t.Fatal("nothing changed during the scan")
			}
			wantNames(t, closed, []string{":" + item, ":" + child}, nil)
		})
	}
}
