package tools

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/breeze-rmm/agent/internal/wire"
)

const sameFileContent = "keep me"

func sameFileDir(t *testing.T) (dir, file string) {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file = filepath.Join(dir, "report.txt")
	if err := os.WriteFile(file, []byte(sameFileContent), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir, file
}

func wantContent(t *testing.T, path string) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil || string(got) != sameFileContent {
		t.Errorf("%s = %q, %v; want its content unchanged", path, got, err)
	}
}

func wantRefusedAsSame(t *testing.T, res CommandResult) {
	t.Helper()
	if res.Status == "completed" || res.ErrorCode != wire.ErrCodeCopyIntoSelf {
		t.Errorf("status %q code %q error %q; want a refusal with %q", res.Status, res.ErrorCode, res.Error, wire.ErrCodeCopyIntoSelf)
	}
}

// link makes newName another name of file, or skips where the machine does not
// let the test do so.
func link(t *testing.T, how func(string, string) error, file, newName string) string {
	t.Helper()
	if err := how(file, newName); err != nil {
		t.Skipf("cannot create link: %v", err)
	}
	return newName
}

// upperCased is the same file under a name of another case, or skips on a file
// system where that is another file.
func upperCased(t *testing.T, dir string) string {
	t.Helper()
	other := filepath.Join(dir, "REPORT.TXT")
	if _, err := os.Stat(other); err != nil {
		t.Skip("the file system tells names of different case apart")
	}
	return other
}

func TestCopyFileOntoItselfIsRefused(t *testing.T) {
	sep := string(filepath.Separator)
	for name, other := range map[string]func(t *testing.T, dir, file string) string{
		"same path": func(_ *testing.T, _, file string) string { return file },
		"dot and dot-dot": func(_ *testing.T, dir, _ string) string {
			return dir + sep + "." + sep + "sub" + sep + ".." + sep + "report.txt"
		},
		"other case":    func(t *testing.T, dir, _ string) string { return upperCased(t, dir) },
		"symbolic link": func(t *testing.T, dir, file string) string { return link(t, os.Symlink, file, filepath.Join(dir, "s")) },
		"hard link":     func(t *testing.T, dir, file string) string { return link(t, os.Link, file, filepath.Join(dir, "h")) },
	} {
		t.Run(name, func(t *testing.T) {
			dir, file := sameFileDir(t)
			second := other(t, dir, file)
			wantRefusedAsSame(t, CopyFile(map[string]any{"sourcePath": file, "destPath": second}))
			wantContent(t, file)
			wantRefusedAsSame(t, CopyFile(map[string]any{"sourcePath": second, "destPath": file}))
			wantContent(t, file)
		})
	}
}

func TestCopyDirOntoItsOwnFilesIsRefused(t *testing.T) {
	for name, how := range map[string]func(string, string) error{"symbolic link": os.Symlink, "hard link": os.Link} {
		t.Run(name, func(t *testing.T) {
			dir, file := sameFileDir(t)
			dst := t.TempDir()
			link(t, how, file, filepath.Join(dst, "report.txt"))
			wantRefusedAsSame(t, CopyFile(map[string]any{"sourcePath": dir, "destPath": dst}))
			wantContent(t, file)
		})
	}
	t.Run("the folder is a link to the source", func(t *testing.T) {
		dir, file := sameFileDir(t)
		dst := link(t, os.Symlink, dir, filepath.Join(t.TempDir(), "again"))
		wantRefusedAsSame(t, CopyFile(map[string]any{"sourcePath": dir, "destPath": dst}))
		wantContent(t, file)
	})
}

func TestCopyFileStillReplacesAnotherFile(t *testing.T) {
	dir, file := sameFileDir(t)
	other := filepath.Join(dir, "other.txt")
	if err := os.WriteFile(other, []byte("a longer text that was there before"), 0o600); err != nil {
		t.Fatal(err)
	}
	if res := CopyFile(map[string]any{"sourcePath": file, "destPath": other}); res.Status != "completed" {
		t.Fatalf("status %q error %q", res.Status, res.Error)
	}
	wantContent(t, other)
	wantContent(t, file)
}

// A move onto the same file moves nothing, so it must not answer `renamed`.
func TestRenameFileOntoItselfIsRefused(t *testing.T) {
	move := func(from, to string) CommandResult {
		return RenameFile(map[string]any{"oldPath": from, "newPath": to})
	}
	t.Run("same path", func(t *testing.T) {
		_, file := sameFileDir(t)
		wantRefusedAsSame(t, move(file, file))
		wantContent(t, file)
	})
	t.Run("hard link", func(t *testing.T) {
		dir, file := sameFileDir(t)
		second := link(t, os.Link, file, filepath.Join(dir, "h"))
		wantRefusedAsSame(t, move(file, second))
		wantContent(t, file)
		wantContent(t, second)
	})
	// The link would take the place of the file it points to.
	t.Run("a link onto its own target", func(t *testing.T) {
		dir, file := sameFileDir(t)
		second := link(t, os.Symlink, file, filepath.Join(dir, "s"))
		wantRefusedAsSame(t, move(second, file))
		wantContent(t, file)
	})
	// Nothing is lost here: the file takes the place of the link.
	t.Run("a file onto a link to it", func(t *testing.T) {
		dir, file := sameFileDir(t)
		second := link(t, os.Symlink, file, filepath.Join(dir, "s"))
		if res := move(file, second); res.Status != "completed" {
			t.Fatalf("status %q error %q", res.Status, res.Error)
		}
		wantContent(t, second)
		if _, err := os.Lstat(file); !os.IsNotExist(err) {
			t.Errorf("source still there: %v", err)
		}
	})
	t.Run("only the case of the name", func(t *testing.T) {
		dir, file := sameFileDir(t)
		other := upperCased(t, dir)
		if res := move(file, other); res.Status != "completed" {
			t.Fatalf("status %q error %q", res.Status, res.Error)
		}
		names, err := os.ReadDir(dir)
		if err != nil || len(names) != 1 || names[0].Name() != filepath.Base(other) {
			t.Errorf("names = %v, %v; want %s alone", names, err, filepath.Base(other))
		}
		wantContent(t, other)
	})
}
