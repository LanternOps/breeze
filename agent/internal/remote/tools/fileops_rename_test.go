package tools

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The API sends a rename as {oldPath, newPath} (aiToolsFilesystem.ts and
// fileBrowser.ts). The AI tool used to send the source as `path`, and every
// rename a person approved failed here.
func TestRenameFilePayloadContract(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	from, to := filepath.Join(dir, "report.txt"), filepath.Join(dir, "report-2026.txt")
	write := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(from, "new")
	write(to, "old")

	res := RenameFile(map[string]any{"path": from, "newPath": to})
	if res.Status == "completed" || !strings.Contains(res.Error, "oldPath is required") {
		t.Fatalf("source under `path`: status %q error %q, want an oldPath error", res.Status, res.Error)
	}

	res = RenameFile(map[string]any{"oldPath": from, "newPath": to})
	if res.Status != "completed" {
		t.Fatalf("rename: status %q error %q", res.Status, res.Error)
	}
	if _, err := os.Stat(from); !os.IsNotExist(err) {
		t.Fatalf("source still there: %v", err)
	}
	// The approval card tells the approver that a file already there is replaced.
	got, err := os.ReadFile(to)
	if err != nil || string(got) != "new" {
		t.Fatalf("destination = %q, %v; want the renamed file's content", got, err)
	}
}
