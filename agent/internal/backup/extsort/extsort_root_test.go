package extsort

import (
	"bytes"
	"cmp"
	"errors"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/securefs"
)

func openTestRoot(t *testing.T, dir string) *os.Root {
	t.Helper()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = root.Close() })
	return root
}

// moveAway renames dir and leaves a private decoy at its old name. A rooted
// Dir must keep working in the moved directory and never touch the decoy.
func moveAway(t *testing.T, dir string) (moved string) {
	t.Helper()
	moved = dir + ".moved"
	if err := os.Rename(dir, moved); err != nil {
		// Windows refuses to rename a directory that is open: the swap this
		// helper stages cannot happen there. The rest of the test then runs
		// against the directory where it is (moved == dir, no decoy).
		if runtime.GOOS == "windows" {
			t.Logf("directory not movable while open: %v", err)
			return dir
		}
		t.Fatal(err)
	}
	if err := securefs.EnsurePrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	return moved
}

// assertDecoyEmpty checks that the sort never touched the decoy. Where the
// directory could not be moved (moved == dir) there is no decoy to check.
func assertDecoyEmpty(t *testing.T, dir, moved string) {
	t.Helper()
	if moved == dir {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("%s: %v %v", dir, entries, err)
	}
}

func runFiles(t *testing.T, dir string) []string {
	t.Helper()
	names, err := filepath.Glob(filepath.Join(dir, runPrefix+"*"))
	if err != nil {
		t.Fatal(err)
	}
	return names
}

func TestRootSortCompactionAndCleanup(t *testing.T) {
	const fanIn, perRun, runs = 4, 5, 64
	dir := privateDir(t)
	d, err := OpenInRoot(openTestRoot(t, dir), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	s := d.New(3*perRun, func(a, b []byte) bool { return a[0] < b[0] })
	s.maxRuns = 2 * fanIn
	rng := rand.New(rand.NewSource(14091))
	var want [][]byte
	moved := ""
	for i := range runs * perRun {
		if i == runs*perRun/2 {
			moved = moveAway(t, dir)
		}
		b := []byte{byte(rng.Intn(4)), byte(i), byte(i >> 8)}
		want = append(want, b)
		if err := s.Add(b); err != nil {
			t.Fatal(err)
		}
	}
	if !slices.ContainsFunc(s.runs, func(r run) bool { return r.count > fanIn*perRun }) {
		t.Fatal("expected nested compaction")
	}
	assertDecoyEmpty(t, dir, moved)
	if got := runFiles(t, moved); len(got) != len(s.runs) {
		t.Fatalf("%d run files for %d runs", len(got), len(s.runs))
	}
	slices.SortStableFunc(want, func(a, b []byte) int { return cmp.Compare(a[0], b[0]) })
	i := 0
	if err := s.Drain(func(b []byte) error {
		if i >= len(want) || !bytes.Equal(b, want[i]) {
			t.Fatalf("record %d: %v", i, b)
		}
		i++
		return nil
	}); err != nil || i != len(want) {
		t.Fatal(i, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	if got := runFiles(t, moved); len(got) != 0 {
		t.Fatalf("runs left after close: %v", got)
	}
	assertDecoyEmpty(t, dir, moved)
}

// Records larger than the merge buffer force a reopen on every refill.
func TestRootMergeReopensThroughHandle(t *testing.T) {
	dir := privateDir(t)
	d, err := OpenInRoot(openTestRoot(t, dir), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	}()
	s := d.New(1, bytesLess)
	for i := range 8 {
		if err := s.Add(bytes.Repeat([]byte{byte(i)}, 33<<10)); err != nil {
			t.Fatal(err)
		}
	}
	moved := moveAway(t, dir)
	n := 0
	if err := s.Drain(func(b []byte) error {
		if !bytes.Equal(b, bytes.Repeat([]byte{byte(n)}, 33<<10)) {
			t.Fatalf("damaged record %d", n)
		}
		n++
		return nil
	}); err != nil || n != 8 {
		t.Fatal(n, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if got := runFiles(t, moved); len(got) != 0 {
		t.Fatalf("runs left after close: %v", got)
	}
	assertDecoyEmpty(t, dir, moved)
}

func TestRootRecovery(t *testing.T) {
	dir := privateDir(t)
	stale := filepath.Join(dir, runPrefix+"123")
	if err := os.WriteFile(stale, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	d, err := OpenInRoot(openTestRoot(t, dir), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if other, err := OpenInRoot(openTestRoot(t, dir), dir, nil); err == nil {
		// A clean workspace takes no lock until it spills.
		s := other.New(1, bytesLess)
		if err := s.Add([]byte("x")); !errors.Is(err, ErrLockBusy) {
			t.Fatalf("second rooted dir spilled beside a live one: %v", err)
		}
		if err := other.Close(); err != nil {
			t.Fatal(err)
		}
	} else if !errors.Is(err, ErrLockBusy) {
		t.Fatal(err)
	}
	d.free = func(string) (uint64, uint64, error) { return 1, 2, nil }
	s := d.New(1, bytesLess)
	if err := s.Add([]byte("abc")); !errors.Is(err, ErrDiskFull) || !strings.Contains(err.Error(), dir) {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestRootRefusesUnsafeEntries(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlinks need privileges on Windows")
	}
	t.Run("run", func(t *testing.T) {
		dir := privateDir(t)
		target := filepath.Join(t.TempDir(), "target")
		if err := os.WriteFile(target, []byte("victim"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(dir, runPrefix+"link")); err != nil {
			t.Fatal(err)
		}
		if d, err := OpenInRoot(openTestRoot(t, dir), dir, nil); err == nil {
			_ = d.Close()
			t.Fatal("accepted a linked run")
		}
		if b, err := os.ReadFile(target); err != nil || string(b) != "victim" {
			t.Fatal(b, err)
		}
	})
	t.Run("lock", func(t *testing.T) {
		dir := privateDir(t)
		target := filepath.Join(t.TempDir(), "target")
		if err := os.Symlink(target, filepath.Join(dir, ".breeze-sort.lock")); err != nil {
			t.Fatal(err)
		}
		d, err := OpenInRoot(openTestRoot(t, dir), dir, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = d.Close() }()
		if err := d.New(1, bytesLess).Add([]byte("x")); err == nil {
			t.Fatal("locked through a link")
		}
		if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("lock link was followed: %v", err)
		}
	})
	t.Run("shared directory", func(t *testing.T) {
		dir := privateDir(t)
		if err := os.Chmod(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if d, err := OpenInRoot(openTestRoot(t, dir), dir, nil); err == nil {
			_ = d.Close()
			t.Fatal("accepted a shared directory")
		}
	})
}
