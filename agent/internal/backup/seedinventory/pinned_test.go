package seedinventory

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/breeze-rmm/agent/internal/securefs"
)

func TestInventoryPinnedCursor(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "base", "a")
	original := o.Dir + ".moved"
	o.EnterWalk = func() func() {
		if err := os.Rename(o.Dir, original); err != nil {
			if runtime.GOOS == "windows" {
				t.Skip(err)
			}
			t.Fatal(err)
		}
		if err := securefs.EnsurePrivateDir(o.Dir); err != nil {
			t.Fatal(err)
		}
		return func() {}
	}
	collect(t, o, "path_0/base")
	if files, err := os.ReadDir(o.Dir); err != nil || len(files) != 0 {
		t.Fatalf("replacement received inventory files: %v %v", files, err)
	}
	if _, err := os.Stat(filepath.Join(original, "cursor")); err != nil {
		t.Fatal(err)
	}
}
