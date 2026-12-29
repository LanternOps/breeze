//go:build windows

package backup

import (
	"path/filepath"
	"testing"
)

func TestWindowsWalkCorpus(t *testing.T) {
	t.Run("junction and shared and unique descriptors", func(t *testing.T) {
		dir := t.TempDir()
		for _, n := range []string{"same1", "same2", "different"} {
			createTempFile(t, dir, n, "data")
		}
		setFileSDDLForTest(t, filepath.Join(dir, "different"), "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)")
		makeJunction(t, filepath.Join(dir, "junction"), t.TempDir())
		checkWindowsOracle(t, corpusCase{roots: []string{dir}, security: true})
	})
	t.Run("cloud", func(t *testing.T) {
		dir := newTestSyncRoot(t)
		createPlaceholder(t, dir, "offline", 4096)
		checkWindowsOracle(t, corpusCase{roots: []string{dir}})
	})
}

func checkWindowsOracle(t *testing.T, c corpusCase) { checkWalkOracle(t, c); checkSpilledOracle(t, c) }
