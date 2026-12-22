package backup

import (
	"os"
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
	})
}
