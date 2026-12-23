//go:build windows

package bmr

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

// The facts of Windows that emulateWindowsLinks (link_kind_unix_test.go)
// gives to the other systems.
func TestWindowsLinkKinds(t *testing.T) {
	root := t.TempDir()
	folder, toFile, toFolder := filepath.Join(root, "folder"), filepath.Join(root, "file link"), filepath.Join(root, "folder link")
	symlinkOrSkip(t, "folder", toFile)
	if err := createFolderLink("folder", toFolder); err != nil {
		t.Fatal(err)
	}
	if isFolderLink(toFile) || !isFolderLink(toFolder) {
		t.Fatal("wrong kinds")
	}
	if err := os.Mkdir(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "a"), []byte("a"), 0o600); err != nil {
		t.Fatal(err)
	}
	wantOpenFolder(t, toFolder)
	wantLinkTo(t, toFolder, "folder")
	if info, err := os.Stat(toFile); err == nil {
		t.Fatalf("a link to a file opened a folder: %v", info)
	}
	wantFile(t, filepath.Join(toFile, "a"), "a")
	wantFile(t, filepath.Join(toFolder, "a"), "a")
}

func TestCreateFolderLink_LongPath(t *testing.T) {
	dir := t.TempDir()
	for len(dir) < 300 {
		dir = filepath.Join(dir, strings.Repeat("n", 50))
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	link := filepath.Join(dir, "link")
	if err := createFolderLink("missing", link); err != nil {
		t.Fatal(err)
	}
	wantLinkTo(t, link, "missing")
}

func TestExpandShortNames(t *testing.T) {
	dir := filepath.Join(expandShortNames(t.TempDir()), "a folder with a long name")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	from, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]uint16, 512)
	n, err := windows.GetShortPathName(from, &buf[0], uint32(len(buf)))
	if err != nil {
		t.Fatal(err)
	}
	short := windows.UTF16ToString(buf[:n]) // The same if the volume keeps no short names.
	t.Logf("short form: %s", short)
	for _, rest := range []string{"", "missing", filepath.Join("missing", "deeper")} {
		if got := expandShortNames(filepath.Join(short, rest)); got != filepath.Join(dir, rest) {
			t.Errorf("%q = %s", rest, got)
		}
	}
}
