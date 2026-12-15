package extsort

import (
	"bytes"
	"cmp"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"testing"
	"unsafe"

	"github.com/breeze-rmm/agent/internal/securefs"
)

func privateDir(t *testing.T) string {
	dir := filepath.Join(t.TempDir(), "spool")
	if err := securefs.EnsurePrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestStable(t *testing.T) {
	for _, budget := range []int{64, 1 << 20} {
		dir := privateDir(t)
		d, err := Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		s := d.New(budget, func(a, b []byte) bool { return a[0] < b[0] })
		rng := rand.New(rand.NewSource(4))
		var want [][]byte
		for i := range 2000 {
			r := []byte{byte(rng.Intn(7)), byte(i), byte(i >> 8)}
			want = append(want, r)
			if err := s.Add(r); err != nil {
				t.Fatal(err)
			}
		}
		sort.SliceStable(want, func(i, j int) bool { return want[i][0] < want[j][0] })
		i := 0
		if err := s.Drain(func(r []byte) error {
			if !bytes.Equal(want[i], r) {
				t.Fatalf("record %d", i)
			}
			i++
			return nil
		}); err != nil || i != len(want) {
			t.Fatal(i, err)
		}
		if s.Spilled() != (budget == 64) {
			t.Fatal("unexpected spill")
		}
		if err := d.Close(); err != nil {
			t.Fatal(err)
		}
		files, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range files {
			if budget != 64 || strings.HasPrefix(f.Name(), runPrefix) {
				t.Fatal(f.Name())
			}
		}
	}
}

func TestRecovery(t *testing.T) {
	dir := privateDir(t)
	stale := filepath.Join(dir, runPrefix+"123")
	if err := os.WriteFile(stale, nil, 0600); err != nil {
		t.Fatal(err)
	}
	d, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	d.free = func(string) (uint64, uint64, error) { return 1, 2, nil }
	s := d.New(1, bytesLess)
	if err := s.Add([]byte("abc")); !errors.Is(err, ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ") || !strings.Contains(err.Error(), dir) {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
}

func bytesLess(a, b []byte) bool { return bytes.Compare(a, b) < 0 }

func TestRunDamageAndLock(t *testing.T) {
	dir := privateDir(t)
	d, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	s := d.New(3, bytesLess)
	if err := s.Add([]byte("abc")); err != nil {
		t.Fatal(err)
	}
	if other, err := Open(dir); err == nil {
		t.Fatalf("second open took live runs: %v", other)
	} else if !errors.Is(err, ErrLockBusy) || err.Error() != "lock is held by another run" {
		t.Fatalf("unclassified lock contention: %v", err)
	}
	names, err := filepath.Glob(filepath.Join(dir, runPrefix+"*"))
	if err != nil || len(names) != 1 {
		t.Fatal(names, err)
	}
	if err := os.Truncate(names[0], 0); err != nil {
		t.Fatal(err)
	}
	if err := s.Drain(func([]byte) error { return nil }); err == nil {
		t.Fatal("accepted truncated spool")
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestFailedWrite(t *testing.T) {
	d, err := Open(privateDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	}()
	s := d.New(4, bytesLess)
	_, err = s.write(32, func(func(record) error) error { return os.ErrPermission })
	if !errors.Is(err, os.ErrPermission) || len(d.files) != 0 {
		t.Fatal(err, d.files)
	}
}

func TestStableCompaction(t *testing.T) {
	const fanIn = 4
	for _, seed := range []int64{1, 42, 14089} {
		for _, runs := range []int{1, fanIn - 1, fanIn, fanIn + 1, fanIn * fanIn, fanIn*fanIn + 1, 64} {
			t.Run(fmt.Sprintf("seed%d/runs%d", seed, runs), func(t *testing.T) {
				d, err := Open(privateDir(t))
				if err != nil {
					t.Fatal(err)
				}
				defer func() {
					if err := d.Close(); err != nil {
						t.Error(err)
					}
				}()
				const perRun = 5
				s := d.New(3*perRun, func(a, b []byte) bool { return a[0] < b[0] })
				s.maxRuns = 2 * fanIn
				rng := rand.New(rand.NewSource(seed))
				var want [][]byte
				for i := range runs * perRun {
					b := []byte{byte(rng.Intn(4)), byte(i), byte(i >> 8)}
					want = append(want, b)
					if err := s.Add(b); err != nil {
						t.Fatal(err)
					}
				}
				if runs == 64 && !slices.ContainsFunc(s.runs, func(r run) bool { return r.count > fanIn*perRun }) {
					t.Fatal("expected nested compaction")
				}
				slices.SortStableFunc(want, func(a, b []byte) int { return cmp.Compare(a[0], b[0]) })
				i := 0
				err = s.Drain(func(b []byte) error {
					if i >= len(want) {
						t.Fatal("extra record")
					}
					if !bytes.Equal(b, want[i]) {
						t.Fatalf("record %d: got %v want %v", i, b, want[i])
					}
					i++
					return nil
				})
				if err != nil || i != len(want) {
					t.Fatal(i, err)
				}
			})
		}
	}
}

func TestRetainedBatchBudget(t *testing.T) {
	d, err := Open(privateDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	}()
	const budget = 4096
	s := d.New(budget, bytesLess)
	for range 128 {
		if err := s.Add(make([]byte, 1, 16)); err != nil {
			t.Fatal(err)
		}
		retained := cap(s.batch) * int(unsafe.Sizeof(record{}))
		for _, r := range s.batch {
			retained += cap(r.data)
		}
		if retained > budget {
			t.Fatalf("batch retained %d bytes with a %d byte budget", retained, budget)
		}
	}
	if !s.Spilled() {
		t.Fatal("small records never spilled")
	}
}

func TestRunDiskCharge(t *testing.T) {
	const size = headerSize + 1
	d, err := Open(privateDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	}()
	d.free = func(string) (uint64, uint64, error) { return 1<<30 + size + 1, 2 << 30, nil }
	s := d.New(100, bytesLess)
	if err := s.Add(make([]byte, 1, 100)); err != nil {
		t.Fatal(err)
	}
	if len(s.runs) != 1 || s.runs[0].size != size {
		t.Fatalf("want a single %d-byte run, got %v", size, s.runs)
	}
}

func TestNestedMergeDescriptors(t *testing.T) {
	d, err := Open(privateDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	}()
	s := d.New(1, bytesLess)
	for i := range 24 {
		if err := s.Add(bytes.Repeat([]byte{byte(i)}, 33<<10)); err != nil {
			t.Fatal(err)
		}
	}
	count := func() int {
		fds, err := os.ReadDir("/dev/fd")
		if err != nil {
			t.Skipf("descriptor counts unavailable: %v", err)
		}
		return len(fds)
	}
	start := count()
	var descend func(int) error
	descend = func(depth int) error {
		if depth == 0 {
			if extra := count() - start; extra > MaxRuns {
				t.Fatalf("nested merges retained %d descriptors", extra)
			}
			return nil
		}
		n := 0
		err := s.Drain(func(b []byte) error {
			n++
			if !bytes.Equal(b, bytes.Repeat([]byte{byte(n - 1)}, 33<<10)) {
				t.Fatalf("damaged record %d", n)
			}
			if n == 1 {
				return descend(depth - 1)
			}
			return nil
		})
		if err == nil && n != 24 {
			t.Fatalf("got %d records", n)
		}
		return err
	}
	if err := descend(4); err != nil {
		t.Fatal(err)
	}
}

func TestMergeRetainsInput(t *testing.T) {
	d, err := Open(privateDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	}()
	s := d.New(1<<20, bytesLess)
	for i := range 4 {
		if err := s.Add(bytes.Repeat([]byte{byte(i)}, 64<<10)); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Flush(); err != nil {
		t.Fatal(err)
	}
	// A three-way join nests drains while all three inputs still fit the
	// descriptor budget.
	outer := d.New(1, bytesLess)
	if err := outer.Add([]byte("outer")); err != nil {
		t.Fatal(err)
	}
	name := s.runs[0].name
	moved := name + ".moved"
	n := 0
	err = outer.Drain(func([]byte) error {
		return outer.Drain(func([]byte) error {
			return s.Drain(func(b []byte) error {
				if n == 0 {
					if err := os.Rename(name, moved); err != nil {
						t.Skipf("cannot rename open input: %v", err)
					}
				}
				if b[0] != byte(n) {
					t.Fatal("out of order")
				}
				n++
				return nil
			})
		})
	})
	if e := os.Rename(moved, name); e != nil {
		t.Fatal(e)
	}
	if err != nil || n != 4 {
		t.Fatal("merge reopened input", n, err)
	}
}

func TestMergePreservesStop(t *testing.T) {
	d, err := Open(privateDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	}()
	s := d.New(1, bytesLess)
	if err := s.Add([]byte("stop")); err != nil {
		t.Fatal(err)
	}
	stop := errors.New("stop")
	if err := s.Drain(func([]byte) error { return stop }); err != stop {
		t.Fatalf("changed stop error: %T", err)
	}
	if n := d.readers.Load(); n != 0 {
		t.Fatalf("retained %d descriptor reservations", n)
	}
}
