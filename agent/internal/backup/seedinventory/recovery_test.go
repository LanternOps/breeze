package seedinventory

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestMissingRoot(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "ok", "")
	o.Roots = append(o.Roots, filepath.Join(o.Roots[0], "gone"))
	collect(t, o, "path_0/ok")
	checkSkipped(t, o, "path_1")
}

func checkSkipped(t *testing.T, o Options, path string) {
	t.Helper()
	b, e := os.ReadFile(filepath.Join(o.Dir, "skipped"))
	var entry struct{ Path, Reason string }
	if e != nil || json.Unmarshal(b, &entry) != nil || entry.Path != path || entry.Reason == "" {
		t.Fatalf("%s: %v", b, e)
	}
	var c struct{ Skipped int64 }
	if json.Unmarshal(cursorBody(t, o), &c) != nil || c.Skipped != 1 {
		t.Fatal(c)
	}
}

func cursorBody(t *testing.T, o Options) []byte {
	b, e := os.ReadFile(filepath.Join(o.Dir, "cursor"))
	if e != nil {
		t.Fatal(e)
	}
	return b[sha256.Size:]
}

func replaceCursor(t *testing.T, o Options, c any) {
	b, e := json.Marshal(c)
	if e != nil {
		t.Fatal(e)
	}
	h := sha256.Sum256(b)
	put(t, o.Dir, "cursor", string(append(h[:], b...)))
}

func TestCursorBinding(t *testing.T) {
	for _, which := range []string{"version", "roots", "ordinal"} {
		t.Run(which, func(t *testing.T) {
			o := fixture(t)
			o.Roots = append(o.Roots, t.TempDir())
			put(t, o.Roots[1], "old", "")
			collect(t, o, "path_1/old")
			put(t, o.Roots[0], "new", "")
			var c cursor
			if e := json.Unmarshal(cursorBody(t, o), &c); e != nil {
				t.Fatal(e)
			}
			switch which {
			case "version":
				c.Version = 999
			case "roots":
				o.Roots = o.Roots[:1]
			case "ordinal":
				b, e := os.ReadFile(filepath.Join(o.Dir, "segments"))
				if e != nil {
					t.Fatal(e)
				}
				b[width+5] = '9'
				put(t, o.Dir, "segments", string(b))
				h := sha256.Sum256(b)
				c.DataHash = h[:]
			}
			replaceCursor(t, o, c)
			defer func() {
				if r := recover(); r != nil {
					t.Fatalf("panic: %v", r)
				}
			}()
			if which == "roots" {
				collect(t, o, "path_0/new")
			} else {
				collect(t, o, "path_0/new", "path_1/old")
			}
		})
	}
}

func TestReserve(t *testing.T) {
	for _, at := range []string{"queue", "cursor", "segment", "skipped"} {
		t.Run(at, func(t *testing.T) {
			o := fixture(t)
			switch at {
			case "segment":
				put(t, o.Roots[0], "x", "")
			case "skipped":
				o.Roots[0] += "/missing"
			}
			calls := 0
			o.free = func(string) (uint64, uint64, error) {
				calls++
				if calls == 1 && at != "queue" {
					return 1 << 40, 0, nil
				}
				return (1 << 30) + 8, 0, nil
			}
			if err := Run(t.Context(), o, func(Record) error { return nil }); !errors.Is(err, ErrDiskFull) {
				t.Fatal(err)
			}
		})
	}
}

func TestSmallDirectories(t *testing.T) {
	for _, size := range []int{32768, 5} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			o := fixture(t)
			o.segmentSize = size
			var want []string
			for i := range 780 {
				p := fmt.Sprintf("%04d/x", i)
				put(t, o.Roots[0], p, "")
				want = append(want, "path_0/"+p)
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var reported int64
			o.Progress = func(p Progress) { reported = p.SeedFilesInventoried }
			seen := 0
			o.Skip = func(_ string, f os.FileInfo) bool {
				if !f.IsDir() {
					seen++
					if seen == 333 {
						cancel()
					}
				}
				return false
			}
			if e := Run(ctx, o, func(Record) error { return errors.New("early") }); !errors.Is(e, context.Canceled) {
				t.Fatal(e)
			}
			if reported == 0 {
				t.Fatal("no progress before interruption")
			}
			o.Skip = nil
			collect(t, o, want...)
			collect(t, o, want...)
			b := cursorBody(t, o)
			var c cursor
			if json.Unmarshal(b, &c) != nil || len(c.Runs) > 64 || len(b) > 4096 || size > 780 && len(c.Runs) != 1 {
				t.Fatalf("%d runs, %d bytes", len(c.Runs), len(b))
			}
		})
	}
}

func TestWideID(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "file", "")
	id := [16]byte{0: 1, 7: 2, 8: 3, 15: 4}
	o.identify = func(string, os.FileInfo) (uint64, [16]byte, error) { return math.MaxUint64, id, nil }
	for range 2 {
		r := collect(t, o, "path_0/file")[0]
		if r.FileID != id || r.Volume != math.MaxUint64 {
			t.Fatal(r)
		}
	}
	if width != 44 {
		t.Fatal(width)
	}
}

func TestEntryFailures(t *testing.T) {
	for _, op := range []string{"directory", "info", "identity"} {
		t.Run(op, func(t *testing.T) {
			o := fixture(t)
			put(t, o.Roots[0], "ok", "")
			if op == "directory" {
				put(t, o.Roots[0], "bad/sub", "")
			} else {
				put(t, o.Roots[0], "bad", "")
			}
			o.readDir = func(f *os.File, n int) ([]os.DirEntry, error) {
				if filepath.Base(f.Name()) == "bad" {
					return nil, os.ErrPermission
				}
				return f.ReadDir(n)
			}
			o.info = func(d os.DirEntry) (os.FileInfo, error) {
				if op == "info" && d.Name() == "bad" {
					return nil, os.ErrNotExist
				}
				return d.Info()
			}
			o.identify = func(p string, f os.FileInfo) (uint64, [16]byte, error) {
				if op == "identity" && f.Name() == "bad" {
					return 0, [16]byte{}, os.ErrPermission
				}
				return identity(p, f)
			}
			collect(t, o, "path_0/ok")
			collect(t, o, "path_0/ok")
			checkSkipped(t, o, "path_0/bad")
		})
	}
}

func TestInventoryMtime(t *testing.T) {
	for _, n := range []int64{math.MinInt64, math.MaxInt64, -1, 0, 1} {
		if inventoryMtime(time.Unix(0, n)) != n {
			t.Fatal(n)
		}
	}
	for _, v := range []time.Time{{}, time.Unix(0, math.MinInt64).Add(-1), time.Unix(0, math.MaxInt64).Add(1)} {
		if inventoryMtime(v) != 0 {
			t.Errorf("%v", v)
		}
	}
}

func TestExtendedPath(t *testing.T) {
	for p, w := range map[string]string{`C:\a`: `\\?\C:\a`, `\\host\share\a`: `\\?\UNC\host\share\a`, `\\?\C:\a`: `\\?\C:\a`, `\\?\GLOBALROOT\Device\x`: `\\?\GLOBALROOT\Device\x`} {
		if extendedPath(p) != w {
			t.Errorf("%q", p)
		}
	}
}

func TestQueuedOrdinal(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "a/b", "")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	o.Progress = func(Progress) { cancel() }
	if err := Run(ctx, o, func(Record) error { return errors.New("early") }); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	var c cursor
	if err := json.Unmarshal(cursorBody(t, o), &c); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(o.Dir, "directories"))
	if err != nil {
		t.Fatal(err)
	}
	order.PutUint32(b[c.Next:], math.MaxUint32)
	put(t, o.Dir, "directories", string(b))
	sum := sha256.Sum256(b)
	c.QueueHash = sum[:]
	replaceCursor(t, o, c)
	put(t, o.Roots[0], "new", "")
	o.Progress = nil
	collect(t, o, "path_0/a/b", "path_0/new")
}

func TestReservePercent(t *testing.T) {
	for _, total := range []uint64{10 << 30, 100 << 30} {
		floor := max(uint64(1<<30), total/50)
		if spendable(floor-1, total) != 0 || spendable(floor+9, total) != 9 {
			t.Fatal(total)
		}
	}
}

func TestSkipCap(t *testing.T) {
	s := store{cursor: cursor{SkipEnd: maxSkipBytes - 1}}
	if err := s.skipEntry(0, "x", "info", os.ErrPermission); err != nil || s.Skipped != 1 || s.SkipEnd != maxSkipBytes-1 {
		t.Fatal(err, s.cursor)
	}
}

func TestExtendedRootPath(t *testing.T) {
	const shadow = `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy7\`
	for root, want := range map[string]string{
		shadow: shadow, `C:\`: `\\?\C:\`, `\\?\C:\`: `\\?\C:\`,
		`\\server\share\`: `\\?\UNC\server\share\`,
	} {
		if got := extendedPath(root); got != want {
			t.Errorf("%q = %q, want %q", root, got, want)
		}
	}
}
