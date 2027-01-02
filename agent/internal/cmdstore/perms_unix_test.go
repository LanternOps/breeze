//go:build !windows

package cmdstore

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestDirIs0700Files0600OwnedByProcessUser(t *testing.T) {
	old := syscall.Umask(0)
	defer syscall.Umask(old)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	accept(t, s, newID(), "x")
	check := func() {
		t.Helper()
		dir := filepath.Join(root, dirName)
		entries, err := os.ReadDir(dir)
		must(t, err)
		if len(entries) != 3 {
			t.Fatalf("store holds %v, want header, log and reserve", entries)
		}
		paths := map[string]os.FileMode{dir: 0o700, filepath.Join(root, lockName): 0o600}
		for _, e := range entries {
			paths[filepath.Join(dir, e.Name())] = 0o600
		}
		for path, want := range paths {
			info, err := os.Lstat(path)
			must(t, err)
			if info.Mode().Perm() != want {
				t.Fatalf("%s has mode %o, want %o", path, info.Mode().Perm(), want)
			}
			if uid := info.Sys().(*syscall.Stat_t).Uid; uid != uint32(os.Geteuid()) {
				t.Fatalf("%s is owned by %d", path, uid)
			}
		}
	}
	check()
	must(t, s.Close())
	// Loosened from outside between two starts: tightened again at the next.
	dir := filepath.Join(root, dirName)
	must(t, os.Chmod(dir, 0o755))
	for _, path := range []string{filepath.Join(dir, headerName), filepath.Join(dir, reserveName), logPath(t, root), filepath.Join(root, lockName)} {
		must(t, os.Chmod(path, 0o644))
	}
	mustOpen(t, root, testAgent, c.options())
	check()
}

func TestPermissionCheckFailureMeansNoStore(t *testing.T) {
	c := newClocks()
	t.Run("store path is a file", func(t *testing.T) {
		root := t.TempDir()
		must(t, os.WriteFile(filepath.Join(root, dirName), []byte("x"), 0o600))
		if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) {
			t.Fatalf("Open = %v, want ErrNoDurableStore", err)
		}
	})
	t.Run("store path is a link", func(t *testing.T) {
		root, elsewhere := t.TempDir(), t.TempDir()
		must(t, os.Symlink(elsewhere, filepath.Join(root, dirName)))
		if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) {
			t.Fatalf("Open = %v, want ErrNoDurableStore", err)
		}
		entries, err := os.ReadDir(elsewhere)
		must(t, err)
		if len(entries) != 0 {
			t.Fatalf("Open wrote through the link: %v", entries)
		}
	})
	t.Run("a store file is a link", func(t *testing.T) {
		root := t.TempDir()
		s, _ := mustOpen(t, root, testAgent, c.options())
		must(t, s.Close())
		path := logPath(t, root)
		target := filepath.Join(t.TempDir(), "log")
		must(t, os.Rename(path, target))
		must(t, os.Symlink(target, path))
		if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) {
			t.Fatalf("Open = %v, want ErrNoDurableStore", err)
		}
	})
	t.Run("the lock file is a link", func(t *testing.T) {
		root, target := t.TempDir(), filepath.Join(t.TempDir(), "elsewhere")
		must(t, os.Symlink(target, filepath.Join(root, lockName)))
		if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) {
			t.Fatalf("Open = %v, want ErrNoDurableStore", err)
		}
		if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("Open wrote through the link: %v", err)
		}
	})
	t.Run("a store file belongs to another account", func(t *testing.T) {
		if os.Geteuid() != 0 {
			t.Skip("only root can give a file away")
		}
		root := t.TempDir()
		s, _ := mustOpen(t, root, testAgent, c.options())
		must(t, s.Close())
		must(t, os.Chown(logPath(t, root), 12345, -1))
		if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) {
			t.Fatalf("Open = %v, want ErrNoDurableStore", err)
		}
	})
	t.Run("root cannot be written", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root ignores directory modes; covered by the fault-point tests")
		}
		root := t.TempDir()
		must(t, os.Chmod(root, 0o500))
		t.Cleanup(func() { _ = os.Chmod(root, 0o700) })
		if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) {
			t.Fatalf("Open = %v, want ErrNoDurableStore", err)
		}
	})
}
