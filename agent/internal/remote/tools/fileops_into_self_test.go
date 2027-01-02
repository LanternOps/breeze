package tools

import (
	"os"
	"path/filepath"
	"testing"
)

// folderWithFile makes <temp>/Data/report.txt and returns the temp folder and Data.
func folderWithFile(t *testing.T) (parent, folder string) {
	t.Helper()
	parent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	folder = filepath.Join(parent, "Data")
	if err := os.MkdirAll(filepath.Join(folder, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "report.txt"), []byte(sameFileContent), 0o600); err != nil {
		t.Fatal(err)
	}
	return parent, folder
}

func countEntries(t *testing.T, dir string) int {
	t.Helper()
	count := 0
	if err := filepath.WalkDir(dir, func(_ string, _ os.DirEntry, err error) error {
		count++
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return count
}

// The text of the two paths does not say that one lies in the other, so without
// a look at the folders themselves the copy finds its own output and goes on
// until the path is too long.
func TestFolderIntoItselfUnderAnotherSpellingIsRefused(t *testing.T) {
	targets := map[string]func(t *testing.T, parent, folder string) string{
		"another case": func(t *testing.T, parent, _ string) string {
			other := filepath.Join(parent, "DATA")
			if _, err := os.Stat(other); err != nil {
				t.Skip("the file system tells names of different case apart")
			}
			return filepath.Join(other, "Data")
		},
		"through a link to the parent": func(t *testing.T, parent, _ string) string {
			return filepath.Join(link(t, os.Symlink, parent, filepath.Join(t.TempDir(), "up")), "Data", "copy")
		},
		"through a link to the folder": func(t *testing.T, _, folder string) string {
			return filepath.Join(link(t, os.Symlink, folder, filepath.Join(t.TempDir(), "again")), "new", "copy")
		},
		"through a link to a folder in it": func(t *testing.T, _, folder string) string {
			return filepath.Join(link(t, os.Symlink, filepath.Join(folder, "sub"), filepath.Join(t.TempDir(), "sub")), "new", "copy")
		},
		"same spelling": func(_ *testing.T, _, folder string) string { return filepath.Join(folder, "new", "copy") },
	}
	actions := map[string]func(from, to string) CommandResult{
		"copy": func(from, to string) CommandResult {
			return CopyFile(map[string]any{"sourcePath": from, "destPath": to})
		},
		"move": func(from, to string) CommandResult {
			return RenameFile(map[string]any{"oldPath": from, "newPath": to})
		},
	}
	for action, run := range actions {
		for name, target := range targets {
			t.Run(action+"/"+name, func(t *testing.T) {
				parent, folder := folderWithFile(t)
				to := target(t, parent, folder)
				before := countEntries(t, parent)
				wantRefusedAsSame(t, run(folder, to))
				if after := countEntries(t, parent); after != before {
					t.Errorf("the folder holds %d entries, had %d: something was created", after, before)
				}
				wantContent(t, filepath.Join(folder, "report.txt"))
			})
		}
	}
}

func TestFolderBesideItselfIsStillCopiedAndMoved(t *testing.T) {
	// "Data2" starts with the text "Data" and is another folder.
	parent, folder := folderWithFile(t)
	second := filepath.Join(parent, "Data2", "inner")
	if res := CopyFile(map[string]any{"sourcePath": folder, "destPath": second}); res.Status != "completed" {
		t.Fatalf("copy: %q %q", res.Status, res.Error)
	}
	wantContent(t, filepath.Join(second, "report.txt"))
	third := filepath.Join(parent, "Data3")
	if res := RenameFile(map[string]any{"oldPath": second, "newPath": third}); res.Status != "completed" {
		t.Fatalf("move: %q %q", res.Status, res.Error)
	}
	wantContent(t, filepath.Join(third, "report.txt"))
}

// Moving a link into the folder it points to moves the link, not the folder.
func TestLinkMovesIntoTheFolderItPointsTo(t *testing.T) {
	parent, folder := folderWithFile(t)
	from := link(t, os.Symlink, folder, filepath.Join(parent, "shortcut"))
	to := filepath.Join(folder, "shortcut")
	if res := RenameFile(map[string]any{"oldPath": from, "newPath": to}); res.Status != "completed" {
		t.Fatalf("status %q error %q", res.Status, res.Error)
	}
	if _, err := os.Lstat(to); err != nil {
		t.Error(err)
	}
}
