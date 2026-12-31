//go:build windows

package backup

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

// makeCaseSensitiveDir makes a folder as WSL and developer tools do.
func makeCaseSensitiveDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if out, err := exec.Command("fsutil.exe", "file", "setCaseSensitiveInfo", dir, "enable").CombinedOutput(); err != nil {
		t.Fatalf("make a case-sensitive folder: %v: %s", err, out)
	}
	if foldsNames(t, dir, "probe", "PROBE") {
		t.Fatal("the folder is not case-sensitive")
	}
	return dir
}

// A short name leads to the file with the long one, where the volume makes
// short names.
func TestRestorePlaces_ShortNameOnWindows(t *testing.T) {
	target := t.TempDir()
	const long, short = `C:\s\long file name.txt`, `C:\s\LONGFI~1.TXT`
	if !foldsNames(t, target, filepath.Base(long), filepath.Base(short)) {
		if os.Getenv("CI") != "" {
			t.Fatal("the volume makes no short names: switch them on with fsutil 8dot3name")
		}
		t.Skip("the volume makes no short names")
	}
	provider := writePlaceSnapshot(t, []placeSource{{path: long, content: "long"}, {path: short, content: "short"}})
	res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
	wantPlaceContent(t, target, long, "long")
	wantPlaceResult(t, res, "partial", 1, short)
	if n := len(res.Warnings); n == 0 || !strings.Contains(res.Warnings[n-1], "the target folder takes the two names for one") {
		t.Fatalf("warnings = %q", res.Warnings)
	}
}

// Windows cannot keep a name that ends in a dot or a space. Such a file is
// refused and never lands on the file without it.
func TestRestorePlaces_TrailingDotOnWindows(t *testing.T) {
	target := t.TempDir()
	const file = `C:\s\file`
	provider := writePlaceSnapshot(t, []placeSource{{path: file, content: "file"}, {path: file + ".", content: "dot"}, {path: file + " ", content: "space"}})
	res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
	wantPlaceResult(t, res, "partial", 1, file+".", file+" ")
	wantPlaceContent(t, target, file, "file")
}

func TestRestorePlaces_JunctionsOnWindows(t *testing.T) {
	target := t.TempDir()
	provider := writePlaceSnapshot(t, []placeSource{{path: `C:\s\one\a`, content: "a"}, {path: `C:\s\two\a`, content: "b"}},
		SnapshotJunction{SourcePath: `C:\s\Jump`, Target: `C:\s\one`}, SnapshotJunction{SourcePath: `C:\s\jump`, Target: `C:\s\two`})
	res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
	wantPlaceResult(t, res, "partial", 3, `C:\s\jump`)
	wantClash(t, res, `C:\s\Jump`, `C:\s\jump`)
	if data, err := os.ReadFile(filepath.Join(target, "s", "jump", "a")); err != nil || string(data) != "a" {
		t.Fatalf("content behind the junction = %q %v", data, err)
	}
	if !slices.Contains(res.FailedFiles, `C:\s\jump`) {
		t.Fatal(res.FailedFiles)
	}
}

// A file in the target that gives this process no access is replaced as any
// other, because the folder allows it. It still is not a file of this run.
func TestRestorePlaces_FileWithoutAccessOnWindows(t *testing.T) {
	target := t.TempDir()
	createTempFile(t, target, "file", "old")
	// The whole access list is replaced: a file can carry entries of its own that
	// taking the inherited ones away leaves in place.
	locked := filepath.Join(target, "file")
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;FA;;;BG)")
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(locked, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		t.Fatalf("take the access away: %v", err)
	}
	// Not a read: Go asks for that with backup intent, which can be allowed
	// whatever the access list says.
	if f, err := os.OpenFile(locked, os.O_WRONLY, 0); err == nil {
		_ = f.Close()
		out, _ := exec.Command("icacls.exe", locked).CombinedOutput()
		t.Fatalf("the file can still be written: %s", out)
	}
	provider := writePlaceSnapshot(t, []placeSource{{path: `C:\file`, content: "new"}, {path: `C:\FILE`, content: "second"}})
	res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
	wantPlaceResult(t, res, "partial", 1, `C:\FILE`)
	wantClash(t, res, `C:\file`, `C:\FILE`)
	wantPlaceContent(t, target, `C:\file`, "new")
}
