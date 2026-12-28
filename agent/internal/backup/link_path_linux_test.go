package backup

import (
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"golang.org/x/sys/unix"
)

// An access list can let others than the owner write to a folder. The mode
// shows it only as the permission of the group.
func TestLinkPathUsers_AccessList(t *testing.T) {
	for _, c := range []struct {
		name  string
		other byte // the permission of one more user
		want  bool
	}{{"another user can write", 7, true}, {"another user can read", 5, false}} {
		t.Run(c.name, func(t *testing.T) {
			folder := filepath.Join(t.TempDir(), "in")
			if err := os.Mkdir(folder, 0o755); err != nil {
				t.Fatal(err)
			}
			none := []byte{255, 255, 255, 255}
			list := []byte{2, 0, 0, 0} // its version
			for _, e := range []struct {
				tag, perm byte
				id        []byte
			}{{1, 7, none}, {2, c.other, []byte{0x92, 0x10, 0, 0}}, {4, 5, none}, {16, c.other, none}, {32, 5, none}} {
				list = append(append(list, e.tag, 0, e.perm, 0), e.id...)
			}
			if err := unix.Setxattr(folder, "system.posix_acl_access", list, 0); err != nil {
				t.Skipf("no access lists here: %v", err)
			}
			name := filepath.Join(folder, "l")
			if got := new(linkPathReader).users(name, linkAt(t, name), "x"); got.Unknown != c.want {
				t.Errorf("%+v", got)
			}
		})
	}
}

// Two folders change places all the time. In one of them the link says "open",
// and everybody can write to a folder above it. That is recorded with such a
// link, whatever else was looked at meanwhile. Two exchanges between two looks
// can hide each other, so a few links in a hundred may be wrong.
func TestLinkPathUsers_FoldersThatChangePlaces(t *testing.T) {
	top := t.TempDir()
	at := func(p string) string { return filepath.Join(top, p) }
	for name, mode := range map[string]os.FileMode{"open": 0o777, "own": 0o755} {
		if err := os.MkdirAll(at(name+"/a/b/c"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(name, at(name+"/a/b/c/l")); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(at(name), mode); err != nil {
			t.Fatal(err)
		}
	}
	exchange := func() error {
		return unix.Renameat2(unix.AT_FDCWD, at("open"), unix.AT_FDCWD, at("own"), unix.RENAME_EXCHANGE)
	}
	if err := exchange(); err != nil {
		t.Skipf("folders cannot change places here: %v", err)
	}
	var stop atomic.Bool
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; !stop.Load(); i++ {
			_ = exchange()
			for range i % 50 * 200 {
				_ = stop.Load()
			}
		}
	}()
	defer func() { stop.Store(true); <-done }()
	seen, wrong := 0, 0
	for range 20000 {
		name := at("open/a/b/c/l")
		link, err := os.Lstat(name)
		if err != nil {
			continue
		}
		target, err := os.Readlink(name)
		if err != nil || target != "open" {
			continue
		}
		seen++
		if got := new(linkPathReader).users(name, link, target); !got.Unknown {
			wrong++
		}
	}
	t.Logf("%d of %d wrong", wrong, seen)
	if seen < 1000 {
		t.Skip("the links did not change places often enough")
	}
	if wrong*20 > seen {
		t.Errorf("%d of %d links have the users of the other folder", wrong, seen)
	}
}
