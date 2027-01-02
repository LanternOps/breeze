package tools

import (
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func plainWrite(t *testing.T, path, content string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func plainContent(t *testing.T, path, want string) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != want {
		t.Fatalf("%s holds %q, want %q", path, got, want)
	}
}

// The temp folder of macOS is reached through /var, one of its own links.
func TestFolderPlainOpensAnOrdinaryPath(t *testing.T) {
	dir := t.TempDir()
	file := plainWrite(t, filepath.Join(dir, "docs", "report.txt"), "text")
	folder, err := OpenPlainFolder("restore", file, PlainFolderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer folder.Close()

	src, info, err := folder.OpenFile()
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(src)
	if err != nil || string(got) != "text" {
		t.Fatalf("read %q, %v", got, err)
	}
	if err := src.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := folder.CreateNew(0o600); err == nil || !strings.Contains(err.Error(), "there is already a file at "+file) {
		t.Fatalf("a file is there: %v", err)
	}
	plainContent(t, file, "text")
	if err := folder.Remove(info); err != nil {
		t.Fatal(err)
	}
	dst, err := folder.CreateNew(0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := dst.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestFolderPlainCreatesMissingFoldersOnlyWhenAsked(t *testing.T) {
	file := filepath.Join(t.TempDir(), "a", "b", "tool.bin")
	if _, err := OpenPlainFolder("restore", file, PlainFolderOptions{}); err == nil {
		t.Fatal("the folder is missing")
	}
	folder, err := OpenPlainFolder("restore", file, PlainFolderOptions{Create: true})
	if err != nil {
		t.Fatal(err)
	}
	defer folder.Close()
	if info, err := os.Stat(filepath.Dir(file)); err != nil || !info.IsDir() {
		t.Fatalf("%v, %v", info, err)
	}
}

func TestFolderPlainRefusesPathsThatNameNoFile(t *testing.T) {
	top := string(filepath.Separator)
	if runtime.GOOS == "windows" {
		top = `C:\`
	}
	for _, path := range []string{"", "relative.txt", top, "//host/share/x"} {
		if _, err := OpenPlainFolder("restore", path, PlainFolderOptions{Create: true}); err == nil {
			t.Errorf("%q was accepted", path)
		}
	}
}

// linkInTheWay checks every place a link can have on the way to the file.
func linkInTheWay(t *testing.T, makeLink func(t *testing.T, at, target string)) {
	t.Helper()
	other := t.TempDir()
	plainWrite(t, filepath.Join(other, "sub", "tool.bin"), "other")
	for name, opts := range map[string]PlainFolderOptions{
		"strict": {Create: true},
		"cloud":  {Create: true, AllowCloudFolders: true},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			makeLink(t, filepath.Join(dir, "first"), other)
			if err := os.Mkdir(filepath.Join(dir, "plain"), 0o755); err != nil {
				t.Fatal(err)
			}
			writableForAll(t, dir)
			writableForAll(t, filepath.Join(dir, "plain"))
			makeLink(t, filepath.Join(dir, "plain", "last"), filepath.Join(other, "sub"))
			for _, path := range []string{
				filepath.Join(dir, "first", "sub", "tool.bin"),
				filepath.Join(dir, "first", "new", "tool.bin"),
				filepath.Join(dir, "plain", "last", "new.bin"),
			} {
				_, err := OpenPlainFolder("restore", path, opts)
				if err == nil || !strings.Contains(err.Error(), "is a link to another place") {
					t.Errorf("%s: %v", path, err)
				}
			}
		})
	}
	if entries, err := os.ReadDir(other); err != nil || len(entries) != 1 {
		t.Fatalf("something was made in the other folder: %v, %v", entries, err)
	}
}

// writableForAll makes sure that no link in dir is an administrator's own,
// also when the tests run as root.
func writableForAll(t *testing.T, dir string) {
	t.Helper()
	if err := os.Chmod(dir, 0o777); err != nil {
		t.Fatal(err)
	}
}

func symlinkOrSkip(t *testing.T, at, target string) {
	t.Helper()
	if err := os.Symlink(target, at); err != nil {
		t.Skipf("no symbolic link can be made here: %v", err)
	}
}

func TestFolderPlainRefusesASymbolicLinkOnTheWay(t *testing.T) {
	linkInTheWay(t, symlinkOrSkip)
}

// A folder that becomes a link after it was looked at is another object.
func TestFolderPlainRefusesAFolderReplacedBeforeItIsOpened(t *testing.T) {
	dir, other := t.TempDir(), t.TempDir()
	plainWrite(t, filepath.Join(other, "tool.bin"), "other")
	file := plainWrite(t, filepath.Join(dir, "docs", "tool.bin"), "mine")
	testHookBeforeFolderOpen = func(path string) {
		if filepath.Base(path) != "docs" {
			return
		}
		if err := os.Rename(path, path+".old"); err != nil {
			t.Fatal(err)
		}
		symlinkOrSkip(t, path, other)
	}
	defer func() { testHookBeforeFolderOpen = nil }()
	_, err := OpenPlainFolder("restore", file, PlainFolderOptions{Create: true})
	if err == nil || !strings.Contains(err.Error(), "was replaced during the operation") {
		t.Fatalf("%v", err)
	}
}

func TestFolderPlainDoesNotFollowALinkInThePlaceOfTheFile(t *testing.T) {
	dir := t.TempDir()
	target := plainWrite(t, filepath.Join(dir, "elsewhere.txt"), "elsewhere")
	file := filepath.Join(dir, "docs", "tool.bin")
	if err := os.Mkdir(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, to := range []string{target, filepath.Join(dir, "missing.txt")} {
		symlinkOrSkip(t, file, to)
		folder, err := OpenPlainFolder("restore", file, PlainFolderOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := folder.CreateNew(0o600); err == nil || !strings.Contains(err.Error(), "there is already a file") {
			t.Errorf("create over a link to %s: %v", to, err)
		}
		if _, _, err := folder.OpenFile(); err == nil || !strings.Contains(err.Error(), "is not a file") {
			t.Errorf("open a link to %s: %v", to, err)
		}
		folder.Close()
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
	}
	plainContent(t, target, "elsewhere")
	if _, err := os.Lstat(filepath.Join(dir, "missing.txt")); !os.IsNotExist(err) {
		t.Fatalf("a file was made at the end of the link: %v", err)
	}
}

func TestFolderPlainRemovesOnlyTheFileThatWasOpened(t *testing.T) {
	file := plainWrite(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "first")
	folder, err := OpenPlainFolder("quarantine", file, PlainFolderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer folder.Close()
	src, info, err := folder.OpenFile()
	if err != nil {
		t.Fatal(err)
	}
	if err := src.Close(); err != nil {
		t.Fatal(err)
	}
	// Renamed, not removed: a removed file can give its number to the next one.
	if err := os.Rename(file, file+".old"); err != nil {
		t.Fatal(err)
	}
	plainWrite(t, file, "second")
	if err := folder.Remove(info); err == nil || !strings.Contains(err.Error(), "was replaced") {
		t.Fatalf("%v", err)
	}
	plainContent(t, file, "second")
}

// The file that is read is the one that was looked at.
func TestFolderPlainRefusesAFileReplacedBeforeItIsOpened(t *testing.T) {
	file := plainWrite(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "first")
	folder, err := OpenPlainFolder("quarantine", file, PlainFolderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer folder.Close()
	testHookBeforeFileOpen = func(path string) {
		if err := os.Rename(path, path+".old"); err != nil {
			t.Fatal(err)
		}
		plainWrite(t, path, "second")
	}
	defer func() { testHookBeforeFileOpen = nil }()
	if _, _, err := folder.OpenFile(); err == nil || !strings.Contains(err.Error(), "was replaced during the operation") {
		t.Fatalf("%v", err)
	}
}

func TestFolderPlainNeverReplacesWithAnAddedName(t *testing.T) {
	file := plainWrite(t, filepath.Join(t.TempDir(), "docs", "part"), "text")
	folder, err := OpenPlainFolder("restore", filepath.Join(filepath.Dir(file), "tool.bin"), PlainFolderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer folder.Close()
	part := folder.Beside("part")
	src, info, err := part.OpenFile()
	if err != nil {
		t.Fatal(err)
	}
	if err := src.Close(); err != nil {
		t.Fatal(err)
	}
	if err := folder.AddName(part, info); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(filepath.Dir(file), "tool.bin")
	plainContent(t, target, "text")
	if err := part.Clear(); err != nil {
		t.Fatal(err)
	}
	plainContent(t, target, "text")

	// Another file has the name of the part by now.
	plainWrite(t, file, "other")
	if err := folder.Beside("new.bin").AddName(part, info); err == nil || !strings.Contains(err.Error(), "was replaced") {
		t.Errorf("another file: %v", err)
	}
	if err := folder.Beside("new.bin").CheckFree(); err != nil {
		t.Errorf("another file got the name: %v", err)
	}
	if src, info, err = part.OpenFile(); err != nil {
		t.Fatal(err)
	}
	if err := src.Close(); err != nil {
		t.Fatal(err)
	}
	if err := folder.AddName(part, info); err == nil || !strings.Contains(err.Error(), "there is already a file at "+target) {
		t.Errorf("the name is taken: %v", err)
	}
	plainContent(t, target, "text")
}

func TestFolderPlainRefusesAProtectedFolder(t *testing.T) {
	previous := agentConfigDirFunc
	dir := t.TempDir()
	agentConfigDirFunc = func() string { return dir }
	defer func() { agentConfigDirFunc = previous }()
	_, err := OpenPlainFolder("restore", filepath.Join(dir, "agent.yaml"), PlainFolderOptions{})
	if err == nil || !strings.Contains(err.Error(), "sensitive path") {
		t.Fatalf("%v", err)
	}
}
