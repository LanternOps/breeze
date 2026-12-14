package seedinventory

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type listedName struct {
	os.DirEntry
	name string
}

func (d listedName) Name() string { return d.name }

func TestUnsafeListedNames(t *testing.T) {
	for _, name := range []string{"x.", "x ", ".", "..", "...", "self/..", "a/b"} {
		t.Run(name, func(t *testing.T) {
			o := fixture(t)
			put(t, o.Roots[0], "safe/file", "")
			o.readDir = func(f *os.File, n int) ([]os.DirEntry, error) {
				entries, err := f.ReadDir(n)
				if len(entries) > 0 {
					return []os.DirEntry{listedName{entries[0], name}}, io.EOF
				}
				return nil, err
			}
			o.info = func(d os.DirEntry) (os.FileInfo, error) {
				t.Fatalf("resolved unsafe name %q", d.Name())
				return nil, nil
			}
			collect(t, o)
			checkSkipped(t, o, "path_0/"+name)
		})
	}
}

func TestInventoryDepthLimit(t *testing.T) {
	o := fixture(t)
	deep := strings.Repeat("d/", 256)
	put(t, o.Roots[0], deep+"keep", "")
	put(t, o.Roots[0], deep+"d/unreachable", "")
	collect(t, o, "path_0/"+deep+"keep")
	checkSkipped(t, o, "path_0/"+deep+"d")
}

func checkpointRoot(t *testing.T, o Options) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	o.Progress = func(Progress) { cancel() }
	if err := Run(ctx, o, func(Record) error { return errors.New("early visit") }); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestQueuedDirectoryIdentity(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "child/old", "")
	checkpointRoot(t, o)
	if err := os.Rename(filepath.Join(o.Roots[0], "child"), filepath.Join(o.Roots[0], "moved")); err != nil {
		t.Fatal(err)
	}
	put(t, o.Roots[0], "child/new", "")
	collect(t, o)
	checkSkipped(t, o, "path_0/child")
}

func TestQueuedReparseDirectory(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "child/file", "")
	checkpointRoot(t, o)
	o.reparseDir = func(fi os.FileInfo) bool { return fi.Name() == "child" }
	o.readDir = func(*os.File, int) ([]os.DirEntry, error) { t.Fatal("listed reparse point"); return nil, nil }
	collect(t, o)
	checkSkipped(t, o, "path_0/child")
}
