package agentfile

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestPruneSetAsideReportsAFolderWithTheSetAsideName: a folder that carries
// the set-aside name is not the agent's copy. It is left in place, not
// counted, reported in the one line, and does not make the pass fail. On
// Windows a folder cannot be opened as a file at all, so it must be told
// apart before the open.
func TestPruneSetAsideReportsAFolderWithTheSetAsideName(t *testing.T) {
	var lines []string
	old := warn
	warn = func(msg string, args ...any) {
		parts := []string{msg}
		for _, a := range args {
			if s, ok := a.(string); ok {
				parts = append(parts, s)
			}
		}
		lines = append(lines, strings.Join(parts, " "))
	}
	defer func() { warn = old }()

	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	folder := path + SetAsideSuffix + "20190101T000000.000000000Z"
	if err := os.Mkdir(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := PruneSetAside(path); err != nil {
		t.Fatalf("PruneSetAside: %v", err)
	}
	if len(lines) != 1 || !strings.Contains(lines[0], "did not make") || !strings.Contains(lines[0], filepath.Base(folder)) {
		t.Fatalf("reported %v, want one line naming %s", lines, filepath.Base(folder))
	}
	if info, err := os.Stat(folder); err != nil || !info.IsDir() {
		t.Fatalf("folder was not left in place: %v", err)
	}
}
