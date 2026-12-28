//go:build !windows

package agentfile

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestPruneSetAsideReportsWhatItLeavesOnce: entries with the set-aside name
// that the agent did not make are reported in one line per pass, not one
// per entry and not when there are none.
func TestPruneSetAsideReportsWhatItLeavesOnce(t *testing.T) {
	var lines []string
	restore := swapWarn(func(msg string, args ...any) { lines = append(lines, msg) })
	defer restore()

	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	for _, n := range []string{"1", "2", "3", "4"} {
		write(t, path+SetAsideSuffix+"2020010"+n+"T000000.000000000Z", "own")
	}
	if err := PruneSetAside(path); err != nil {
		t.Fatal(err)
	}
	if len(lines) != 0 {
		t.Fatalf("reported %d lines with nothing left: %v", len(lines), lines)
	}
	for _, n := range []string{"5", "6"} {
		name := path + SetAsideSuffix + "2020010" + n + "T000000.000000000Z"
		write(t, name, "another account's")
		t.Cleanup(SimulateForeignOwnerForTesting(name))
	}
	if err := os.Symlink(filepath.Join(dir, "nowhere"), path+SetAsideSuffix+"20200107T000000.000000000Z"); err != nil {
		t.Fatal(err)
	}
	if err := PruneSetAside(path); err != nil {
		t.Fatal(err)
	}
	if len(lines) != 1 || !strings.Contains(lines[0], "did not make") {
		t.Fatalf("reported %v, want one line", lines)
	}
}

func swapWarn(f func(string, ...any)) (restore func()) {
	old := warn
	warn = f
	return func() { warn = old }
}
