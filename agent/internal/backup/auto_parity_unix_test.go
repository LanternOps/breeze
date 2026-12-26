//go:build unix

package backup

import (
	"path/filepath"
	"syscall"
	"testing"
)

func TestAutoSliceParityJunction(t *testing.T) {
	root := t.TempDir()
	settledFile(t, root, "same", "unchanged")
	link := filepath.Join(root, "link")
	stubJunctionClassifier(t, `C:\Users\a\Music`)
	checkAutoParity(t, root, func() {
		if err := syscall.Mkfifo(link, 0600); err != nil {
			t.Fatal(err)
		}
	}, func(s *Snapshot, _ autoParityTrace) {
		if len(s.Junctions) != 1 || s.Junctions[0].SourcePath != link {
			t.Fatal("missing junction")
		}
	})
}
