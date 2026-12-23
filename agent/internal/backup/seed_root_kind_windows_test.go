package backup

import (
	"os"
	"path/filepath"
	"testing"
)

// Only Windows has junctions. The ordinary walk records a selected one as a
// link and never follows it.
func TestSeedRootJunction(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		t.Run("instead of file", func(t *testing.T) {
			name := settledFile(t, t.TempDir(), "selected", "one file")
			s := kindSeries(t, name, auto, false)
			s.startKind(t, auto)
			target := t.TempDir()
			settledFile(t, target, "inner", "not followed")
			mustKind(t, os.Remove(name))
			makeJunction(t, name, target)
			s.pendingPart(t, "part")
			s.settleKind(t, "")
		})
		t.Run("instead of folder", func(t *testing.T) {
			name := filepath.Join(t.TempDir(), "selected")
			child := newFolder(t, name, "child", "data")
			s := kindSeries(t, name, auto, false)
			s.startKind(t, auto)
			mustKind(t, os.RemoveAll(name))
			makeJunction(t, name, t.TempDir())
			j, err := s.run(t, 100, "")
			closed := autoManifest(t, s, j, err)
			if closed.CoverageKind != selectionComplete || j.Status != jobStatusPartial || entryFor(t, closed, child).Size != 4 || len(closed.Junctions) != 0 {
				t.Errorf("status %s junctions %v files %q", j.Status, closed.Junctions, autoNames(closed))
			}
		})
	})
}
