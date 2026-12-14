//go:build !windows

package seedinventory

import (
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestQueuedDirectorySymlink(t *testing.T) {
	for _, rel := range []string{"a", "a/deep"} {
		t.Run(rel, func(t *testing.T) {
			o := fixture(t)
			root, out := o.Roots[0], t.TempDir()
			put(t, root, rel+"/original", "")
			put(t, out, "deep/secret", "")
			put(t, out, "secret", "")
			// Swap after the last entry is queued, before the next listing.
			o.readDir = func(f *os.File, n int) ([]os.DirEntry, error) {
				entries, err := f.ReadDir(n)
				if err == io.EOF && f.Name() == filepath.Dir(filepath.Join(root, rel)) {
					a := filepath.Join(root, "a")
					if e := os.Rename(a, a+".old"); e != nil {
						t.Fatal(e)
					}
					if e := os.Symlink(out, a); e != nil {
						t.Fatal(e)
					}
				}
				return entries, err
			}
			collect(t, o)
			checkSkipped(t, o, "path_0/"+rel)
		})
	}
}

// DirEntry.Info can lazily stat by pathname after ReadDir returned.
func TestListedDirectorySwappedBeforeInfo(t *testing.T) {
	o := fixture(t)
	root, out := o.Roots[0], t.TempDir()
	put(t, root, "a/file", "original")
	put(t, out, "file", "other")
	a := filepath.Join(root, "a")
	o.readDir = func(f *os.File, n int) ([]os.DirEntry, error) {
		entries, err := f.ReadDir(n)
		if len(entries) > 0 && f.Name() == a {
			if e := os.Rename(a, a+".old"); e != nil {
				t.Fatal(e)
			}
			if e := os.Symlink(out, a); e != nil {
				t.Fatal(e)
			}
		}
		return entries, err
	}
	collect(t, o)
	checkSkipped(t, o, "path_0/a/file")
}
