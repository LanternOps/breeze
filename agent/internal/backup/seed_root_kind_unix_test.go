//go:build unix

package backup

import (
	"os"
	"path/filepath"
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
