//go:build !windows

package securefs

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// A Windows snapshot restored on a non-Windows host cannot recreate its
// junctions. The caller reports that; it must not be mistaken for an I/O error.
func TestInstallJunction_UnsupportedOffWindows(t *testing.T) {
	_, err := InstallJunction(t.TempDir(), "My Music", `C:\Users\a\Music`, 0)
	if !errors.Is(err, ErrJunctionUnsupported) {
		t.Fatalf("err = %v, want ErrJunctionUnsupported", err)
	}
}

// A symlink on the path is reported as ErrReparsePointAlong, so a caller can
// tell it from a failure to check the path at all.
func TestEnsureNoReparsePointsAlong_SymlinkIsErrReparsePointAlong(t *testing.T) {
	base := t.TempDir()
	if err := os.Symlink(t.TempDir(), filepath.Join(base, "link")); err != nil {
		t.Fatal(err)
	}
	if err := EnsureNoReparsePointsAlong(base, filepath.Join("link", "x")); !errors.Is(err, ErrReparsePointAlong) {
		t.Fatalf("err = %v, want ErrReparsePointAlong", err)
	}
	if err := EnsureNoReparsePointsAlong(base, filepath.Join("real", "x")); err != nil {
		t.Fatalf("a missing all-real path must pass: %v", err)
	}
}
