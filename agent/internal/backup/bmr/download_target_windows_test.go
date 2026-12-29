//go:build windows

package bmr

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

// A file that another program holds costs no request and stays as it is.
func TestRecoveryDownload_TargetInUseOnWindows(t *testing.T) {
	provider, asked := objectServer(t)
	target := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(target, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(target)
	if err != nil {
		t.Fatal(err)
	}
	held, err := windows.CreateFile(name, windows.GENERIC_READ, 0, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	restored, failed, warnings := restoreOne(t, target, provider)
	if err := windows.CloseHandle(held); err != nil {
		t.Fatal(err)
	}
	if restored != 0 || failed != 1 || asked.Load() != 0 || !strings.Contains(warnings, target) {
		t.Fatalf("restored %d, failed %d, asked %d, %q", restored, failed, asked.Load(), warnings)
	}
	wantFile(t, target, "old")
}

// While the attributes of a restored file are set, its name cannot be given
// to anything else.
func TestPinRestored_HoldsTheNameOnWindows(t *testing.T) {
	target := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(target, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := pinRestored(target, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(target, target+"2"); err == nil {
		t.Error("the file was renamed")
	}
	if err := os.Remove(target); err == nil {
		t.Error("the file was removed")
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
}
