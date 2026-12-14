package seedinventory

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

type listedName struct {
	os.DirEntry
	name string
}

func (d listedName) Name() string { return d.name }

func TestUnsafeListedNames(t *testing.T) {
	names := []string{".", "..", "self/..", "a/b"}
	if runtime.GOOS == "windows" {
		names = append(names, "x.", "x ", "...")
	}
	for _, name := range names {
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
	o.Progress = func(p Progress) {
		if p.SeedInventoryComplete {
			return
		}
		if err := os.Rename(filepath.Join(o.Roots[0], "child"), filepath.Join(o.Roots[0], "moved")); err != nil {
			t.Fatal(err)
		}
		put(t, o.Roots[0], "child/new", "")
	}
	collect(t, o)
	checkSkipped(t, o, "path_0/child")
}

func TestQueuedReparseDirectory(t *testing.T) {
	for _, tc := range []struct {
		name string
		tag  uint32
		skip bool
	}{
		{"cloud", 0x9000001a, false}, {"junction", 0xa0000003, true}, {"symlink", 0xa000000c, true}, {"other surrogate", 0x20000001, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := fixture(t)
			put(t, o.Roots[0], "child/file", "")
			o.directoryTag = func(f *os.File, fi os.FileInfo) (uint32, error) {
				if filepath.Base(f.Name()) == "child" {
					return tc.tag, nil
				}
				return 0, nil
			}
			if tc.skip {
				o.readDir = func(f *os.File, n int) ([]os.DirEntry, error) {
					if filepath.Base(f.Name()) == "child" {
						t.Fatal("listed name surrogate")
					}
					return f.ReadDir(n)
				}
				collect(t, o)
				checkSkipped(t, o, "path_0/child")
			} else {
				collect(t, o, "path_0/child/file")
			}
		})
	}
}

func TestResumeNewDirectoryIdentity(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "child/old", "")
	checkpointRoot(t, o)
	if err := os.Rename(filepath.Join(o.Roots[0], "child"), filepath.Join(o.Roots[0], "moved")); err != nil {
		t.Fatal(err)
	}
	put(t, o.Roots[0], "child/new", "")
	collect(t, o, "path_0/child/new")
}

func TestResumeChangedRootVolume(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "base", "")
	put(t, o.Roots[0], "child/file", "")
	checkpointRoot(t, o)
	var c cursor
	if err := json.Unmarshal(cursorBody(t, o), &c); err != nil {
		t.Fatal(err)
	}
	// Simulate a prior device number on both the consumed root and pending child.
	b, err := os.ReadFile(filepath.Join(o.Dir, "directories"))
	if err != nil {
		t.Fatal(err)
	}
	b[8] ^= 1
	b[c.Next+8] ^= 1
	put(t, o.Dir, "directories", string(b))
	sum := sha256.Sum256(b)
	c.QueueHash = sum[:]
	replaceCursor(t, o, c)
	put(t, o.Roots[0], "added", "")
	collect(t, o, "path_0/added", "path_0/base", "path_0/child/file")
	if err := json.Unmarshal(cursorBody(t, o), &c); err != nil || !c.SeedInventoryComplete || c.Skipped != 0 {
		t.Fatal(err, c)
	}
}

func TestResumeNewlyQueuedDirectorySwap(t *testing.T) {
	o := fixture(t)
	root := o.Roots[0]
	put(t, root, "parent/child/old", "")
	checkpointRoot(t, o)
	// The parent came from the checkpoint, but the child was observed
	// during this walk. Swapping it must still trigger the identity check.
	parent := filepath.Join(root, "parent")
	o.readDir = func(f *os.File, n int) ([]os.DirEntry, error) {
		entries, err := f.ReadDir(n)
		if err == io.EOF && f.Name() == parent {
			if e := os.Rename(filepath.Join(parent, "child"), filepath.Join(parent, "moved")); e != nil {
				t.Fatal(e)
			}
			put(t, parent, "child/new", "")
		}
		return entries, err
	}
	collect(t, o)
	checkSkipped(t, o, "path_0/parent/child")
}

func TestResumePendingRootSwap(t *testing.T) {
	o := fixture(t)
	other := filepath.Join(t.TempDir(), "other")
	o.Roots = append(o.Roots, t.TempDir(), other)
	put(t, o.Roots[0], "child/file", "")
	put(t, other, "old", "")
	checkpointRoot(t, o)
	// The volume check observes the pending third root in this run.
	o.readDir = func(f *os.File, n int) ([]os.DirEntry, error) {
		if f.Name() == o.Roots[1] {
			if err := os.Rename(other, other+".old"); err != nil {
				t.Fatal(err)
			}
			put(t, other, "new", "")
		}
		return f.ReadDir(n)
	}
	collect(t, o, "path_0/child/file")
	checkSkipped(t, o, "path_2")
}
