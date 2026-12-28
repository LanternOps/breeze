package tools

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestFolderCopySaysHowManyLinksItLeftOut(t *testing.T) {
	skipped := func(res CommandResult) any {
		t.Helper()
		var got map[string]any
		if err := json.Unmarshal([]byte(res.Stdout), &got); err != nil || res.Status != "completed" {
			t.Fatalf("status %q error %q stdout %q: %v", res.Status, res.Error, res.Stdout, err)
		}
		return got["skippedLinks"]
	}
	parent, folder := folderWithFile(t)
	if got := skipped(CopyFile(map[string]any{"sourcePath": folder, "destPath": filepath.Join(parent, "plain")})); got != nil {
		t.Errorf("without links: skippedLinks = %v, want it left out", got)
	}
	link(t, os.Symlink, filepath.Join(folder, "report.txt"), filepath.Join(folder, "one"))
	link(t, os.Symlink, folder, filepath.Join(folder, "sub", "two"))
	copied := filepath.Join(parent, "copied")
	if got := skipped(CopyFile(map[string]any{"sourcePath": folder, "destPath": copied})); got != float64(2) {
		t.Errorf("skippedLinks = %v, want 2", got)
	}
	if _, err := os.Lstat(filepath.Join(copied, "one")); !os.IsNotExist(err) {
		t.Errorf("a link was copied: %v", err)
	}
}
