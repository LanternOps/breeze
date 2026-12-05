//go:build windows

package backup

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"golang.org/x/sys/windows"
)

// grantEveryoneWrite adds an explicit Everyone (WD) read/write entry to dir's
// DACL, keeping the entries it has.
func grantEveryoneWrite(t *testing.T, dir string) {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	broader, err := windows.SecurityDescriptorFromString(sd.String() + "(A;OICI;0x1301bf;;;WD)")
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := broader.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		t.Fatal(err)
	}
}

func assertStillReparsePoint(t *testing.T, p string) {
	t.Helper()
	fi, err := os.Lstat(p)
	if err != nil {
		t.Fatalf("%s was removed: %v", p, err)
	}
	attrs, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	if !ok || attrs.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 {
		t.Fatalf("%s is no longer a reparse point", p)
	}
}

func daclString(t *testing.T, dir string) string {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	return sd.String()
}

// TestTrustedStateDir_RefusesUserWritableDirOnWindows runs in Windows CI
// (ci.yml names it): an existing state folder whose DACL lets Everyone write
// is refused, and the agent leaves its DACL exactly as it found it (a repair
// would bless a file planted while it was open).
func TestTrustedStateDir_RefusesUserWritableDirOnWindows(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "hyperv-checkpoints")
	if created, err := TrustedStateDir(dir); err != nil || !created {
		t.Fatalf("create the private folder: %v %v", created, err)
	}
	grantEveryoneWrite(t, dir)
	before := daclString(t, dir)
	if !strings.Contains(before, ";;;WD)") {
		t.Fatalf("fixture DACL has no Everyone entry: %s", before)
	}

	_, err := TrustedStateDir(dir)
	var se *StateDirError
	if !errors.Is(err, ErrUntrustedStateDir) || !errors.As(err, &se) || se.Path != dir || se.Reason == "" {
		t.Fatalf("TrustedStateDir(Everyone-writable) = %v, want a StateDirError naming the folder", err)
	}
	if after := daclString(t, dir); after != before {
		t.Fatalf("the folder's DACL was changed:\nbefore %s\nafter  %s", before, after)
	}
}

// TestTrustedStateDir_RefusesAJunctionOnWindows runs in Windows CI (ci.yml
// names it): a state folder path that is a junction is refused, even when
// its target is private, and the junction is left in place.
func TestTrustedStateDir_RefusesAJunctionOnWindows(t *testing.T) {
	base := t.TempDir()
	target := filepath.Join(base, "elsewhere")
	if _, err := TrustedStateDir(target); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "hyperv-checkpoints")
	makeJunction(t, link, target)
	if _, err := TrustedStateDir(link); !errors.Is(err, ErrUntrustedStateDir) {
		t.Fatalf("TrustedStateDir(junction) = %v, want ErrUntrustedStateDir", err)
	}
	assertStillReparsePoint(t, link)
}

// TestLstatRegularOrMissing_RefusesAJunctionOnWindows runs in Windows CI
// (ci.yml names it): a junction at a state file's path is refused, never
// followed or removed.
func TestLstatRegularOrMissing_RefusesAJunctionOnWindows(t *testing.T) {
	base := t.TempDir()
	target := filepath.Join(base, "elsewhere")
	if err := os.Mkdir(target, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "journal.json")
	makeJunction(t, link, target)
	if _, err := LstatRegularOrMissing(link); !errors.Is(err, ErrUntrustedStateDir) {
		t.Fatalf("LstatRegularOrMissing(junction) = %v, want ErrUntrustedStateDir", err)
	}
	assertStillReparsePoint(t, link)
}
