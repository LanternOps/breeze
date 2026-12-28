//go:build !windows

package heartbeat

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestOutboxDirIs0700Files0600(t *testing.T) {
	old := syscall.Umask(0) // the mode must not depend on the service's umask
	defer syscall.Umask(old)
	o := newResultOutbox(filepath.Join(t.TempDir(), "outbox"))
	mustPut(t, o, testResult(testUUID(1)))
	for path, want := range map[string]os.FileMode{o.dir: 0700, o.entryPath(testUUID(1)): 0600} {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if got := info.Mode().Perm(); got != want {
			t.Errorf("%s has mode %o, want %o", path, got, want)
		}
		if uid := info.Sys().(*syscall.Stat_t).Uid; int(uid) != os.Geteuid() {
			t.Errorf("%s is owned by uid %d, want the process user %d", path, uid, os.Geteuid())
		}
	}
}

func openOutboxUnderTestHome(t *testing.T, prepare func(dir string)) *resultOutbox {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	dir, durable := resultOutboxDir()
	if !durable {
		t.Fatalf("%q is not durable although HOME is set", dir)
	}
	prepare(dir)
	return openResultOutbox("agent-1")
}

func TestExistingOutboxDirPermissionsTightenedOnStart(t *testing.T) {
	o := openOutboxUnderTestHome(t, func(dir string) {
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, 0755); err != nil {
			t.Fatal(err)
		}
	})
	info, err := os.Stat(o.dir)
	if err != nil || info.Mode().Perm() != 0700 {
		t.Fatalf("mode = %v (%v), want 0700", info.Mode().Perm(), err)
	}
	if !o.durable {
		t.Fatal("a directory that could be made private is not used as durable")
	}
}

// A directory that cannot be made private (here: a planted symlink) is not
// used to keep results; the agent falls back to what it did before.
func TestOutboxDirThatCannotBePrivateIsNotDurable(t *testing.T) {
	o := openOutboxUnderTestHome(t, func(dir string) {
		if err := os.MkdirAll(filepath.Dir(dir), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(t.TempDir(), dir); err != nil {
			t.Fatal(err)
		}
	})
	if o.durable {
		t.Fatal("results would be kept in a directory another account can choose")
	}
}
