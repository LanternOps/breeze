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
