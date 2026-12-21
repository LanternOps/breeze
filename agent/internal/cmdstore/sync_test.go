package cmdstore

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
)

// watchSyncs calls see before every sync of a file or directory. The sync is
// made only if see returns nil.
func watchSyncs(t *testing.T, see func(f *os.File) error) {
	t.Helper()
	real := fsync
	fsync = func(f *os.File) error {
		if err := see(f); err != nil {
			return err
		}
		return real(f)
	}
	t.Cleanup(func() { fsync = real })
}

// syncTrace records every sync: a file by its name, a directory by its name
// and what it lists at that moment. Windows has no directory syncs.
type syncTrace []string

func (trace *syncTrace) take() []string {
	got := *trace
	*trace = nil
	return got
}

func traceSyncs(t *testing.T, root string) *syncTrace {
	t.Helper()
	trace := new(syncTrace)
	watchSyncs(t, func(f *os.File) error {
		name, err := filepath.Rel(root, f.Name())
		must(t, err)
		entry := filepath.ToSlash(name)
		if info, err := f.Stat(); err == nil && info.IsDir() {
			entries, err := os.ReadDir(f.Name())
			must(t, err)
			var names []string
			for _, e := range entries {
				names = append(names, e.Name())
			}
			entry += " with " + strings.Join(names, " ")
		}
		*trace = append(*trace, entry)
		return nil
	})
	return trace
}

func wantSyncs(t *testing.T, got []string, want ...string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		want = slices.DeleteFunc(want, func(entry string) bool { return strings.Contains(entry, " with ") })
	}
	if !slices.Equal(got, want) {
		t.Fatalf("syncs:\n  %s\nwant:\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
}

// Everything Open relies on is synced in the order it is relied on: the store
// directory's own entry, then the log and its entry, then the header that makes
// the store exist, and its entry.
func TestOpenSyncsEveryFileAndDirectoryInOrder(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	trace := traceSyncs(t, root)
	s, _ := mustOpen(t, root, testAgent, c.options())
	wantSyncs(t, trace.take(),
		". with commands commands.lock",
		"commands/accept-1.log.tmp", "commands with accept-1.log",
		"commands/store.json.tmp", "commands with accept-1.log store.json",
		"commands/reserve.tmp", "commands with accept-1.log reserve store.json")

	accept(t, s, newID(), "x")
	must(t, s.Close())
	trace.take()
	mustOpen(t, root, testAgent, c.options())
	wantSyncs(t, trace.take(),
		". with commands commands.lock",
		"commands/store.json.tmp", "commands with accept-1.log reserve store.json",
		// The old log goes only once the new one is there for certain.
		"commands/accept-2.log.tmp", "commands with accept-1.log accept-2.log reserve store.json")
}

func TestEveryStateChangeIsSyncedBeforeReturn(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	path := logPath(t, root)
	var synced []string // the log's content at each sync of it
	watchSyncs(t, func(f *os.File) error {
		if f.Name() != path {
			t.Errorf("unexpected sync of %s", f.Name())
		}
		raw, err := os.ReadFile(path)
		must(t, err)
		synced = append(synced, string(raw))
		return nil
	})
	id, disowned := newID(), newID()
	for _, step := range []struct {
		id    string
		state State
		call  func() error
	}{
		{id, StateAccepted, func() error { return failure(s.Accept(id, "x")) }},
		{id, StateFinished, func() error { return failure(s.Finish(id)) }},
		{id, StateAcked, func() error { return s.Acked(id) }},
		{disowned, StateDisowned, func() error { return failure(s.Disown(disowned, newID())) }},
	} {
		synced = nil
		must(t, step.call())
		raw, err := os.ReadFile(path)
		must(t, err)
		if len(synced) != 1 || synced[0] != string(raw) {
			t.Fatalf("%s: %d syncs of the log, want one, made after its last write", step.state, len(synced))
		}
		last := synced[0][lineStart(raw, 1):]
		if !strings.Contains(last, step.id) || !strings.Contains(last, string(step.state)) {
			t.Fatalf("synced line %q, want %s %s", last, step.id, step.state)
		}
	}
}

// A new identity is announced only after the log it covers, and the header that
// names it, are on disk; a rotation and a torn log both go this way.
func TestNewIdentityIsSyncedBeforeItIsUsed(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.unacked = 4
	s, _ := mustOpen(t, root, testAgent, opts)
	for range 4 {
		accept(t, s, newID(), "x")
	}
	trace := traceSyncs(t, root)
	accept(t, s, newID(), "x")
	wantSyncs(t, trace.take(),
		"commands/accept-2.log.tmp", "commands with accept-1.log accept-2.log reserve store.json",
		"commands/store.json.tmp", "commands with accept-1.log accept-2.log reserve store.json",
		"commands/accept-2.log")

	must(t, s.Close())
	damageLog(t, root, tailDamage["bit flipped in the last line"].do)
	trace.take()
	mustOpen(t, root, testAgent, c.options())
	wantSyncs(t, trace.take(),
		". with commands commands.lock",
		"commands/accept-3.log.tmp", "commands with accept-2.log accept-3.log reserve store.json",
		"commands/store.json.tmp", "commands with accept-2.log accept-3.log reserve store.json")
}

func TestFailedSyncIsNeverDurable(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	broken := false
	watchSyncs(t, func(f *os.File) error {
		if info, err := f.Stat(); broken && err == nil && (info.IsDir() || runtime.GOOS == "windows" || f == s.log.f) {
			return syscall.EIO
		}
		return nil
	})
	broken = true
	if _, err := s.Accept(newID(), "x"); !errors.Is(err, ErrNotDurable) || !errors.Is(err, syscall.EIO) {
		t.Fatalf("Accept = %v, want ErrNotDurable naming the cause", err)
	}
	must(t, s.Close())
	if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) || !errors.Is(err, syscall.EIO) {
		t.Fatalf("Open = %v, want ErrNoDurableStore naming the cause", err)
	}
}

// A new log whose directory entry could not be synced is taken back, and that
// must be on disk before the old log is written again: after a crash, the new
// one would be read instead and lack those lines.
func TestTakenBackLogIsGoneBeforeTheOldOneGoesOn(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no directory syncs")
	}
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.compactBytes = 1
	s, _ := mustOpen(t, root, testAgent, opts)
	failed := false
	watchSyncs(t, func(f *os.File) error {
		if info, err := f.Stat(); err == nil && info.IsDir() && !failed {
			failed = true
			return syscall.EIO
		}
		return nil
	})
	trace := traceSyncs(t, root)
	for !failed {
		trace.take()
		accept(t, s, newID(), "x")
	}
	accept(t, s, newID(), "x")
	wantSyncs(t, trace.take(),
		"commands/accept-1.log",
		"commands/accept-2.log.tmp", "commands with accept-1.log accept-2.log reserve store.json",
		"commands with accept-1.log reserve store.json",
		"commands/accept-1.log")
}
