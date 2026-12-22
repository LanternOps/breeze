//go:build unix

package backup

import (
	"os"
	"path/filepath"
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
