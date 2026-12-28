package seedinventory

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/breeze-rmm/agent/internal/securefs"
)

func fixture(t *testing.T) Options {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "inventory")
	if err := securefs.EnsurePrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	return Options{Dir: dir, LayoutFingerprint: "layout", FilterFingerprint: "filter", Roots: []string{t.TempDir()}, segmentSize: 2}
}

func put(t *testing.T, root, name, data string) {
	t.Helper()
	p := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
}

func collect(t *testing.T, o Options, want ...string) []Record {
	t.Helper()
	var got []string
	var records []Record
	err := Run(t.Context(), o, func(r Record) error { got = append(got, r.Path); records = append(records, r); return nil })
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, %v, want %v", got, err, want)
	}
	return records
}

func TestOrderIdentityAndBase(t *testing.T) {
	o := fixture(t)
	root := o.Roots[0]
	for i, name := range []string{"other", "z", "a", "Users/A/Documents/big", "Users/A/tiny"} {
		put(t, root, name, []string{"", "zz", "aa", "long", "1"}[i])
	}
	o.Roots = append(o.Roots, filepath.Join(root, "Users", "A"))
	o.LiveRoots = []string{"C:/data", "C:/data/Users/A"}
	got := collect(t, o, "path_0/Users/A/tiny", "path_1/tiny", "path_0/Users/A/Documents/big", "path_1/Documents/big", "path_0/other", "path_0/a", "path_0/z")
	info, err := os.Stat(filepath.Join(root, "Users", "A", "tiny"))
	if err != nil {
		t.Fatal(err)
	}
	if got[0].Size != 1 || got[0].Mtime != info.ModTime().UnixNano() || got[0].FileID == ([16]byte{}) || got[0].Volume == 0 || got[0].FileID != got[1].FileID || got[0].Volume != got[1].Volume {
		t.Fatal(got)
	}
	o.Done = func(p string) bool { return p != "path_0/a" }
	collect(t, o, "path_0/a")
	o.Done = func(p string) bool { return p != "path_0/z" }
	collect(t, o, "path_0/z")
}

func TestRebuild(t *testing.T) {
	for _, change := range []string{"layout", "filter", "torn", "missing", "cursor"} {
		t.Run(change, func(t *testing.T) {
			o := fixture(t)
			put(t, o.Roots[0], "base", "a")
			collect(t, o, "path_0/base")
			put(t, o.Roots[0], "new", "b")
			o.Done = func(p string) bool { return p == "path_0/base" }
			collect(t, o)
			var err error
			switch change {
			case "layout":
				o.LayoutFingerprint += "2"
			case "filter":
				o.FilterFingerprint += "2"
			case "torn":
				err = os.Truncate(filepath.Join(o.Dir, "segments"), 1)
			case "missing":
				err = os.Remove(filepath.Join(o.Dir, "segments"))
			case "cursor":
				err = os.Truncate(filepath.Join(o.Dir, "cursor"), 5)
			}
			if err != nil {
				t.Fatal(err)
			}
			collect(t, o, "path_0/new")
		})
	}
}

func TestResume(t *testing.T) {
	o := fixture(t)
	for _, p := range []string{"a", "b", "nested/c"} {
		put(t, o.Roots[0], p, "x")
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	o.Progress = func(p Progress) {
		if p.SeedFilesInventoried == 2 {
			cancel()
		}
	}
	if err := Run(ctx, o, func(Record) error { return fmt.Errorf("early visit") }); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	put(t, o.Roots[0], "after", "x")
	o.Progress = func(p Progress) {
		if p.SeedInventoryComplete && (p.SeedFilesInventoried != 3 || p.SeedBytesInventoried != 3) {
			t.Fatal(p)
		}
	}
	collect(t, o, "path_0/a", "path_0/b", "path_0/nested/c")
}

func TestDiskFull(t *testing.T) {
	o := fixture(t)
	for _, p := range []string{"a", "b", "c"} {
		put(t, o.Roots[0], p, "x")
	}
	calls := 0
	o.free = func(string) (uint64, uint64, error) {
		calls++
		if calls <= 2 { // Root queue entry, then the first segment.
			return 1 << 40, 0, nil
		}
		return 0, 0, nil
	}
	if err := Run(t.Context(), o, func(Record) error { return nil }); !errors.Is(err, ErrDiskFull) || err.Error() != "disk_full" {
		t.Fatal(err)
	}
	o.free = nil
	collect(t, o, "path_0/a", "path_0/b", "path_0/c")
}

func TestShadowAndLive(t *testing.T) {
	o := fixture(t)
	live, shadow := o.Roots[0], t.TempDir()
	for _, root := range []string{live, shadow} {
		put(t, root, "state/private", "x")
		put(t, root, "state2/public", "x")
	}
	o.Roots = []string{live, shadow, filepath.Join(shadow, "state")}
	o.StateDirs = []string{filepath.Join(live, "state"), filepath.Join(shadow, "state")}
	collect(t, o, "path_0/state2/public", "path_1/state2/public")
}

func TestEmptyAndStop(t *testing.T) {
	o := fixture(t)
	collect(t, o)
	o.LayoutFingerprint = "new"
	put(t, o.Roots[0], "a", "x")
	stop := errors.New("stop")
	if err := Run(t.Context(), o, func(Record) error { return stop }); !errors.Is(err, stop) {
		t.Fatal(err)
	}
}

func TestProgressWithinDirectory(t *testing.T) {
	o := fixture(t)
	for _, p := range []string{"a", "b", "c", "d", "e"} {
		put(t, o.Roots[0], p, "x")
	}
	var frames []int64
	o.Progress = func(p Progress) { frames = append(frames, p.SeedFilesInventoried) }
	collect(t, o, "path_0/a", "path_0/b", "path_0/c", "path_0/d", "path_0/e")
	if !reflect.DeepEqual(frames, []int64{2, 4, 5}) {
		t.Fatal(frames)
	}
}

func TestResumeMissingDirectory(t *testing.T) {
	for _, n := range []int{1, 2} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			o := fixture(t)
			root := o.Roots[0]
			put(t, root, "a", "x")
			for i := range n {
				put(t, root, fmt.Sprintf("nested%d/b", i), "x")
			}
			put(t, root, "keep/c", "x")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			o.Progress = func(Progress) { cancel() }
			if err := Run(ctx, o, func(Record) error { return errors.New("early visit") }); !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			for i := range n {
				if err := os.Rename(filepath.Join(root, fmt.Sprintf("nested%d", i)), filepath.Join(root, fmt.Sprintf("moved%d", i))); err != nil {
					t.Fatal(err)
				}
			}
			if n == 2 {
				put(t, root, "nested1", "new")
			}
			put(t, root, "a", "changed")
			o.Progress = nil
			o.Skip = func(p string, _ os.FileInfo) bool {
				if p == root {
					t.Fatal("re-walked root")
				}
				return false
			}
			if got := collect(t, o, "path_0/a", "path_0/keep/c"); got[0].Size != 1 {
				t.Fatal(got)
			}
		})
	}
}

func TestBaseJoinedBeforeVisit(t *testing.T) {
	o := fixture(t)
	for _, p := range []string{"a", "b", "c", "d", "e"} {
		put(t, o.Roots[0], p, "x")
	}
	joined := 0
	o.Done = func(path string) bool { joined++; return path != "path_0/a" }
	err := Run(t.Context(), o, func(r Record) error {
		if joined != 5 || r.Path != "path_0/a" {
			return fmt.Errorf("joined %d before %q", joined, r.Path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestWalkScope(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "one", "a")
	active := false
	entered := 0
	o.EnterWalk = func() func() { active = true; entered++; return func() { active = false } }
	o.Skip = func(_ string, _ os.FileInfo) bool {
		if !active {
			t.Fatal("outside walk")
		}
		return false
	}
	for range 2 {
		if err := Run(t.Context(), o, func(Record) error {
			if active {
				t.Fatal("still in walk")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	if entered != 1 {
		t.Fatal(entered)
	}
}

func TestStateBelowRelativeRoot(t *testing.T) {
	o := fixture(t)
	root := filepath.Dir(o.Dir)
	t.Chdir(root)
	put(t, root, "public", "a")
	o.Roots = []string{"."}
	collect(t, o, "path_0/public")
}

func TestProgressAfterPartialSegment(t *testing.T) {
	o := fixture(t)
	for _, p := range []string{"a", "nested/b", "nested/c", "nested/d"} {
		put(t, o.Roots[0], p, "x")
	}
	var frames []int64
	o.Progress = func(p Progress) { frames = append(frames, p.SeedFilesInventoried) }
	collect(t, o, "path_0/a", "path_0/nested/b", "path_0/nested/c", "path_0/nested/d")
	if !reflect.DeepEqual(frames, []int64{1, 3, 4}) {
		t.Fatal(frames)
	}
}

func TestMultiPassMergeDone(t *testing.T) {
	o := fixture(t)
	o.segmentSize = 1
	const count = 2*maxRuns + 1
	wantDone := make(map[string]bool)
	var want, all []string
	for i := range count {
		// Reverse filename order relative to size, one run per file.
		name := fmt.Sprintf("%03d", count-i)
		put(t, o.Roots[0], name, string(make([]byte, i+1)))
		path := "path_0/" + name
		all = append(all, path)
		if i%3 == 0 {
			wantDone[path] = true
		} else {
			want = append(want, path)
		}
	}

	o.Done = func(path string) bool { return wantDone[path] }
	visited := collect(t, o, want...)
	// Infer the skipped set from the complete merged inventory.
	o.Done = nil
	gotDone := make(map[string]bool)
	for _, r := range collect(t, o, all...) {
		gotDone[r.Path] = true
	}
	for _, r := range visited {
		delete(gotDone, r.Path)
	}
	if !reflect.DeepEqual(gotDone, wantDone) {
		t.Fatalf("done set = %v, want %v", gotDone, wantDone)
	}
}
