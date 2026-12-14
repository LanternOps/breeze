//go:build !windows

package backup

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// An existing folder another account can write is refused and NEVER
// repaired: repairing it would bless whatever was planted in it.
func TestTrustedStateDir_RefusesAndNeverRepairsAnOpenFolder(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "hyperv-checkpoints")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o777); err != nil {
		t.Fatal(err)
	}
	_, err := TrustedStateDir(dir)
	var se *StateDirError
	if !errors.Is(err, ErrUntrustedStateDir) || !errors.As(err, &se) || se.Path != dir || se.Reason == "" {
		t.Fatalf("TrustedStateDir(0777) = %v, want a StateDirError naming the folder", err)
	}
	fi, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	if perm := fi.Mode().Perm(); perm != 0o777 {
		t.Fatalf("the folder's mode was changed to %o; it must be left as found", perm)
	}
}

// A folder path that is a symbolic link is refused, and the link and its
// target are left as they are.
func TestTrustedStateDir_RefusesASymlinkedFolder(t *testing.T) {
	base := t.TempDir()
	target := filepath.Join(base, "elsewhere")
	if err := os.Mkdir(target, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "hyperv-checkpoints")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if _, err := TrustedStateDir(link); !errors.Is(err, ErrUntrustedStateDir) {
		t.Fatalf("TrustedStateDir(symlink) = %v, want ErrUntrustedStateDir", err)
	}
	if fi, err := os.Lstat(link); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("the link was changed: %v %v", fi, err)
	}
}

// A state file that is a symbolic link is refused, never followed or
// removed.
func TestLstatRegularOrMissing_RefusesASymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "elsewhere.json")
	if err := os.WriteFile(target, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "journal.json")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if _, err := LstatRegularOrMissing(link); !errors.Is(err, ErrUntrustedStateDir) {
		t.Fatalf("LstatRegularOrMissing(symlink) = %v, want ErrUntrustedStateDir", err)
	}
	if fi, err := os.Lstat(link); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("the link was removed or replaced: %v %v", fi, err)
	}
	if b, _ := os.ReadFile(target); string(b) != "keep" {
		t.Fatalf("the link's target was touched: %q", b)
	}
}
