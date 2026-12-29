//go:build !windows

package bmr

import (
	"path/filepath"
	"testing"
)

func TestIsVolumeRoot(t *testing.T) {
	dir := t.TempDir()
	for path, want := range map[string]bool{"/": true, "/dev": true, dir: false, filepath.Join(dir, "missing"): false} {
		if path == "/dev" {
			if a, okA := identity("/"); !okA {
				t.Fatal("no identity of /")
			} else if b, okB := identity("/dev"); !okB || a[0] == b[0] {
				continue // Nothing is mounted there.
			}
		}
		if got := isVolumeRoot(path); got != want {
			t.Errorf("isVolumeRoot(%s) = %v, want %v", path, got, want)
		}
	}
}
