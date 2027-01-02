package tools

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/wire"
)

func putFile(t *testing.T, path, content string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func wantText(t *testing.T, path, want string) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != want {
		t.Errorf("%s holds %q, want %q", path, got, want)
	}
}

func copyTo(from, to string) CommandResult {
	return CopyFile(map[string]any{"sourcePath": from, "destPath": to})
}

func moveTo(from, to string) CommandResult {
	return RenameFile(map[string]any{"oldPath": from, "newPath": to})
}

// /x/foo/foo sent to /x would replace /x/foo, the folder it lies in. A folder
// copy then writes over its own source: foo/foo/z.txt gets the text of
// foo/foo/foo/z.txt.
func TestReplacingAFolderAroundTheSourceIsRefused(t *testing.T) {
	for name, target := range map[string]func(t *testing.T, x string) string{
		"by name": func(_ *testing.T, x string) string { return filepath.Join(x, "foo") },
		"through a link above it": func(t *testing.T, x string) string {
			return filepath.Join(link(t, os.Symlink, x, filepath.Join(t.TempDir(), "x")), "foo")
		},
	} {
		for action, run := range map[string]func(from, to string) CommandResult{"copy": copyTo, "move": moveTo} {
			for _, source := range []string{"foo", "a.txt"} {
				t.Run(action+"/"+name+"/"+source, func(t *testing.T) {
					x, err := filepath.EvalSymlinks(t.TempDir())
					if err != nil {
						t.Fatal(err)
					}
					outer := putFile(t, filepath.Join(x, "foo", "foo", "z.txt"), "outer")
					inner := putFile(t, filepath.Join(x, "foo", "foo", "foo", "z.txt"), "inner")
					putFile(t, filepath.Join(x, "foo", "a.txt"), "file")
					before := countEntries(t, x)

					res := run(filepath.Join(x, "foo", source), target(t, x))

					wantRefusedAsSame(t, res)
					if !strings.Contains(res.Error, "lies in the destination") {
						t.Errorf("the reason is %q", res.Error)
					}
					wantText(t, outer, "outer")
					wantText(t, inner, "inner")
					if after := countEntries(t, x); after != before {
						t.Errorf("%d entries, had %d", after, before)
					}
				})
			}
		}
	}
}

func TestFolderIsStillCopiedOverAFolderBesideIt(t *testing.T) {
	x := t.TempDir()
	putFile(t, filepath.Join(x, "foo", "sub", "z.txt"), "new")
	old := putFile(t, filepath.Join(x, "bar", "foo", "sub", "z.txt"), "old")
	kept := putFile(t, filepath.Join(x, "bar", "foo", "only-there.txt"), "kept")
	if res := copyTo(filepath.Join(x, "foo"), filepath.Join(x, "bar", "foo")); res.Status != "completed" {
		t.Fatal(res.Error)
	}
	wantText(t, old, "new")
	wantText(t, kept, "kept")
}

// The target folder is another folder, but something in it leads back to the source.
func TestLinkInTheTargetThatLeadsIntoTheSourceIsRefused(t *testing.T) {
	for name, arrange := range map[string]func(t *testing.T, x string){
		"to the source": func(t *testing.T, x string) {
			link(t, os.Symlink, filepath.Join(x, "src"), filepath.Join(x, "dst", "sub"))
		},
		"to a folder in the source": func(t *testing.T, x string) {
			link(t, os.Symlink, filepath.Join(x, "src", "sub"), filepath.Join(x, "dst", "sub"))
		},
		"to the folder around the source": func(t *testing.T, x string) {
			link(t, os.Symlink, x, filepath.Join(x, "dst", "sub"))
		},
		"to a file in the source": func(t *testing.T, x string) {
			link(t, os.Symlink, filepath.Join(x, "src", "b.txt"), filepath.Join(x, "dst", "a.txt"))
		},
	} {
		t.Run(name, func(t *testing.T) {
			x, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			putFile(t, filepath.Join(x, "src", "a.txt"), "a")
			b := putFile(t, filepath.Join(x, "src", "b.txt"), "b")
			putFile(t, filepath.Join(x, "src", "sub", "sub", "c.txt"), "c")
			if err := os.Mkdir(filepath.Join(x, "dst"), 0o755); err != nil {
				t.Fatal(err)
			}
			arrange(t, x)
			before := countEntries(t, x)
			wantRefusedAsSame(t, copyTo(filepath.Join(x, "src"), filepath.Join(x, "dst")))
			wantText(t, b, "b")
			if after := countEntries(t, x); after != before {
				t.Errorf("%d entries, had %d: something was written", after, before)
			}
		})
	}
}

func TestLinkInTheTargetThatLeadsElsewhereIsStillUsed(t *testing.T) {
	x := t.TempDir()
	putFile(t, filepath.Join(x, "src", "sub", "c.txt"), "c")
	elsewhere := filepath.Join(x, "elsewhere")
	for _, dir := range []string{elsewhere, filepath.Join(x, "dst")} {
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	link(t, os.Symlink, elsewhere, filepath.Join(x, "dst", "sub"))
	if res := copyTo(filepath.Join(x, "src"), filepath.Join(x, "dst")); res.Status != "completed" {
		t.Fatal(res.Error)
	}
	wantText(t, filepath.Join(elsewhere, "c.txt"), "c")
}

func TestCopyOfALinkToAFolderIsRefused(t *testing.T) {
	x := t.TempDir()
	putFile(t, filepath.Join(x, "real", "a.txt"), "a")
	from := link(t, os.Symlink, filepath.Join(x, "real"), filepath.Join(x, "shortcut"))
	to := filepath.Join(x, "new", "shortcut")
	res := copyTo(from, to)
	if res.Status != "failed" || !strings.Contains(res.Error, "a link to a folder is not copied") {
		t.Errorf("status %q error %q", res.Status, res.Error)
	}
	if _, err := os.Lstat(filepath.Dir(to)); err == nil {
		t.Error("the target's parent was created")
	}
}

// An id of dots and spaces names the trash folder itself, or the folder around it.
func TestTrashIDThatNamesTheTrashItselfIsRefused(t *testing.T) {
	ids := []string{".", "..", "/", "./", "x/..", " ", ". ", ".. ", "..."}
	for _, id := range ids {
		t.Run("purge "+id, func(t *testing.T) {
			parent := t.TempDir()
			trash := filepath.Join(parent, "trash")
			orig := getTrashDirFunc
			getTrashDirFunc = func() (string, error) { return trash, nil }
			t.Cleanup(func() { getTrashDirFunc = orig })
			outside := putFile(t, filepath.Join(parent, "outside.txt"), "outside")
			kept := putFile(t, filepath.Join(trash, "1-kept", "content"), "kept")
			putFile(t, filepath.Join(trash, "2-gone", "content"), "gone")

			res := TrashPurge(map[string]any{"trashIds": []any{id, "2-gone"}})

			wantText(t, kept, "kept")
			wantText(t, outside, "outside")
			if _, err := os.Lstat(filepath.Join(trash, "2-gone")); err == nil {
				t.Error("the other item was not purged")
			}
			if !strings.Contains(res.Stdout, `"purged":1`) || !strings.Contains(res.Stdout, "not a trash item") {
				t.Errorf("answer %q %q", res.Status, res.Stdout)
			}
		})
		t.Run("restore "+id, func(t *testing.T) {
			parent := t.TempDir()
			trash := filepath.Join(parent, "trash")
			orig := getTrashDirFunc
			getTrashDirFunc = func() (string, error) { return trash, nil }
			t.Cleanup(func() { getTrashDirFunc = orig })
			// Metadata in the wrong place makes the folder look like an item.
			back := filepath.Join(parent, "back.txt")
			meta := `{"originalPath":"` + filepath.ToSlash(back) + `","trashId":"x"}`
			for _, dir := range []string{trash, parent} {
				putFile(t, filepath.Join(dir, "metadata.json"), meta)
				putFile(t, filepath.Join(dir, "content"), "content")
			}
			kept := putFile(t, filepath.Join(trash, "1-kept", "content"), "kept")
			res := TrashRestore(map[string]any{"trashId": id})
			if res.Status != "failed" || !strings.Contains(res.Error, "not a trash item") {
				t.Errorf("answer %q %q", res.Status, res.Error)
			}
			wantText(t, kept, "kept")
		})
	}
}

// Windows opens "Report of the year.txt" for the name REPORT~1.TXT too, and the
// folder does not list that name.
func TestShortNameOfAnotherFileIsNotReplaced(t *testing.T) {
	orig := listedNameFunc
	t.Cleanup(func() { listedNameFunc = orig })
	listed := "Report of the year.txt"
	listedNameFunc = func(string) (string, bool) { return listed, true }

	x := t.TempDir()
	short := putFile(t, filepath.Join(x, "REPORT~1.TXT"), "year")
	from := putFile(t, filepath.Join(x, "from", "REPORT~1.TXT"), "new")
	actions := map[string]func() CommandResult{
		"upload": func() CommandResult { return WriteFile(map[string]any{"path": short, "content": "new"}) },
		"copy":   func() CommandResult { return copyTo(from, short) },
		"move":   func() CommandResult { return moveTo(from, short) },
	}
	for name, run := range actions {
		res := run()
		if res.Status != "failed" || res.ErrorCode != wire.ErrCodePathExists || !strings.Contains(res.Error, listed) {
			t.Errorf("%s: %q %q %q", name, res.Status, res.ErrorCode, res.Error)
		}
		wantText(t, short, "year")
	}
	other := filepath.Join(t.TempDir(), "other")
	inOther := putFile(t, filepath.Join(other, "REPORT~1.TXT"), "year")
	if res := copyTo(filepath.Dir(from), other); res.Status != "failed" {
		t.Errorf("copy of a folder: %q", res.Status)
	}
	wantText(t, inOther, "year")

	// The file really has this name, whatever its case.
	listed = "report~1.txt"
	if res := actions["upload"](); res.Status != "completed" {
		t.Error(res.Error)
	}
	wantText(t, short, "new")
}
