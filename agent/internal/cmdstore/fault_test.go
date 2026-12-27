//go:build cmdstore_faults

package cmdstore

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

var errDiskFull = &os.PathError{Op: "write", Path: "disk", Err: syscall.ENOSPC}

// disk is a fault hook that behaves like a disk with problems.
type disk struct {
	// fail decides the error of a step.
	fail func(point, path string) error
	// durable is the size of each file at its last fsync that was really made.
	durable map[string]int64
	points  []string
}

func installDisk(t *testing.T) *disk {
	t.Helper()
	d := &disk{durable: map[string]int64{}}
	SetFault(d.hook)
	t.Cleanup(func() { SetFault(nil) })
	watchSyncs(t, func(f *os.File) error {
		if info, err := f.Stat(); err == nil {
			d.durable[f.Name()] = info.Size()
		}
		return nil
	})
	return d
}

func (d *disk) hook(point, path string) error {
	d.points = append(d.points, point)
	if d.fail != nil {
		return d.fail(point, path)
	}
	return nil
}

func isLog(path string) bool { return strings.Contains(filepath.Base(path), "accept-") }

// losePower drops every byte of the log that no fsync covered.
func (d *disk) losePower(t *testing.T, s *Store) {
	t.Helper()
	path := s.log.path
	abandon(s)
	size, ok := d.durable[path]
	if !ok {
		size = d.durable[path+tmpSuffix] // synced before it was renamed
	}
	must(t, os.Truncate(path, size))
}

func TestAppendIsDurableBeforeReturn(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	accepted, disowned := newID(), newID()
	accept(t, s, accepted, "x")
	disown(t, s, disowned, newID())

	// The process dies after the write and before the fsync of a third line.
	lost := newID()
	d.fail = func(point, path string) error {
		if point == "file.sync" && isLog(path) {
			panic("killed")
		}
		return nil
	}
	func() {
		defer func() {
			if recover() == nil {
				t.Fatal("Accept returned without an fsync of the log")
			}
		}()
		_, _ = s.Accept(lost, "x")
	}()
	info, err := os.Stat(s.log.path)
	must(t, err)
	if info.Size() <= s.log.size {
		t.Fatal("the line was not written before the fsync")
	}
	d.fail = nil
	d.losePower(t, s)
	s, _ = mustOpen(t, root, testAgent, c.options())
	wantState(t, s, accepted, StateAccepted) // returned, so it survives
	wantState(t, s, disowned, StateDisowned)
	wantAbsent(t, s, lost)
}

func TestReserveIs1MiBAndRecreatedWhenSpaceReturns(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	if got := reserveSize(t, root); got != 1<<20 {
		t.Fatalf("reserve = %d bytes, want 1 MiB", got)
	}
	free := false // only the reserve's space is there
	d.fail = func(point, path string) error {
		switch {
		case free:
		case strings.HasPrefix(filepath.Base(path), reserveName) && point == "file.write":
			return errDiskFull
		case point == "append.write" && reserveSize(t, root) >= 0:
			return errDiskFull
		}
		return nil
	}
	accept(t, s, newID(), "x")
	if reserveSize(t, root) != -1 {
		t.Fatal("the reserve was not released")
	}
	c.pass(2 * time.Minute)
	accept(t, s, newID(), "x")
	if reserveSize(t, root) != -1 {
		t.Fatal("the reserve came back on a full disk")
	}
	free = true
	d.points = nil
	accept(t, s, newID(), "x")
	if slices.Contains(d.points, "file.write") {
		t.Fatal("the reserve was tried again within its interval")
	}
	c.pass(2 * time.Minute)
	accept(t, s, newID(), "x")
	if got := reserveSize(t, root); got != 1<<20 {
		t.Fatalf("reserve = %d bytes once space returned, want 1 MiB", got)
	}
}

func TestAcceptOnFullDiskReleasesReserveAndRetriesOnce(t *testing.T) {
	for _, point := range []string{"append.write", "file.sync"} {
		t.Run(point, func(t *testing.T) {
			d := installDisk(t)
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			before := newID()
			accept(t, s, before, "x")
			tries := 0
			d.fail = func(p, path string) error {
				if p != point || !isLog(path) {
					return nil
				}
				tries++
				if reserveSize(t, root) >= 0 {
					return errDiskFull
				}
				return nil
			}
			id := newID()
			accept(t, s, id, "cleanup")
			if tries != 2 || reserveSize(t, root) != -1 {
				t.Fatalf("%d tries, reserve %d bytes; want 2 tries and no reserve", tries, reserveSize(t, root))
			}
			if s.Degraded() {
				t.Fatal("degraded after a write that succeeded")
			}
			d.fail = nil
			s, report := reopen(t, s, root, testAgent, c.options())
			if report != (OpenReport{}) {
				t.Fatalf("report = %+v", report)
			}
			wantState(t, s, before, StateAccepted)
			wantState(t, s, id, StateAccepted)
		})
	}
}

func TestAcceptFailsWithErrNotDurableAfterReserveGone(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	tries := 0
	d.fail = func(p, path string) error {
		if p == "file.sync" && isLog(path) {
			tries++
			return errDiskFull
		}
		return nil
	}
	refused := []string{newID(), newID()}
	for i, id := range refused {
		tries = 0
		_, err := s.Accept(id, "x")
		if !errors.Is(err, ErrNotDurable) || !errors.Is(err, syscall.ENOSPC) {
			t.Fatalf("Accept = %v, want ErrNotDurable naming the cause", err)
		}
		if want := 2 - i; tries != want { // no reserve left the second time
			t.Fatalf("Accept %d tried %d times, want %d", i+1, tries, want)
		}
		wantAbsent(t, s, id)
	}
	if !s.Degraded() {
		t.Fatal("not degraded although nothing can be written")
	}
	d.fail = nil
	after := newID()
	accept(t, s, after, "x")
	if s.Degraded() {
		t.Fatal("still degraded after a successful write")
	}
	s, report := reopen(t, s, root, testAgent, c.options())
	if report != (OpenReport{}) {
		t.Fatalf("failed writes left damage: %+v", report)
	}
	wantState(t, s, after, StateAccepted)
	for _, id := range refused {
		wantAbsent(t, s, id)
	}
}

// A failed line that cannot be cut off must not end up in the middle of the
// log: nothing is appended until it is gone.
func TestIncompleteLineIsRemovedBeforeTheNextOne(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	d.fail = func(p, path string) error {
		if (p == "file.sync" && isLog(path)) || p == "log.truncate" {
			return syscall.EIO
		}
		return nil
	}
	if _, err := s.Accept(newID(), strings.Repeat("long", 40)); !errors.Is(err, ErrNotDurable) {
		t.Fatalf("Accept = %v", err)
	}
	d.fail = func(p, _ string) error {
		if p == "log.truncate" {
			return syscall.EIO
		}
		return nil
	}
	if _, err := s.Accept(newID(), "x"); !errors.Is(err, ErrNotDurable) {
		t.Fatalf("Accept over an incomplete line = %v, want ErrNotDurable", err)
	}
	d.fail = nil
	id := newID()
	accept(t, s, id, "x")
	abandon(s)
	s, report := mustOpen(t, root, testAgent, c.options())
	if report != (OpenReport{}) {
		t.Fatalf("report = %+v, want a clean log", report)
	}
	wantState(t, s, id, StateAccepted)
}

func TestReadOnlyFilesystemIsErrNotDurableAndDegraded(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	known := newID()
	accept(t, s, known, "x")
	readOnly := func(p, _ string) error {
		if p == "file.synced" || p == "dir.synced" {
			return nil
		}
		return syscall.EROFS
	}
	d.fail = readOnly
	if _, err := s.Accept(newID(), "x"); !errors.Is(err, ErrNotDurable) || !errors.Is(err, syscall.EROFS) {
		t.Fatalf("Accept = %v, want ErrNotDurable", err)
	}
	if !s.Degraded() || reserveSize(t, root) != 1<<20 {
		t.Fatalf("degraded = %v, reserve = %d", s.Degraded(), reserveSize(t, root))
	}
	wantState(t, s, known, StateAccepted) // lookups still work
	must(t, s.Close())

	if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) {
		t.Fatalf("Open on a read-only disk = %v, want ErrNoDurableStore", err)
	}
	d.fail = nil
	s, report := mustOpen(t, root, testAgent, c.options())
	if report != (OpenReport{}) {
		t.Fatalf("report = %+v", report)
	}
	wantState(t, s, known, StateAccepted)
}

func TestDisownWriteFailureReturnsError(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	d.fail = func(p, path string) error {
		if p == "file.sync" && isLog(path) {
			return errDiskFull
		}
		return nil
	}
	id := newID()
	if _, err := s.Disown(id, newID()); !errors.Is(err, ErrNotDurable) {
		t.Fatalf("Disown = %v, want ErrNotDurable", err)
	}
	wantAbsent(t, s, id)
	if !s.Degraded() {
		t.Fatal("not degraded")
	}
	if reserveSize(t, root) != 1<<20 {
		t.Fatal("Disown used the space reserved for accepting commands")
	}
}

// A Finish or Acked that did not reach the disk still counts in this process,
// is not reported durable on a retry, and is written by the retry.
func TestFailedProgressIsRememberedAndRetried(t *testing.T) {
	for _, tc := range []struct {
		state State
		call  func(*Store, string) error
	}{
		{StateFinished, func(s *Store, id string) error { return failure(s.Finish(id)) }},
		{StateAcked, (*Store).Acked},
	} {
		t.Run(string(tc.state), func(t *testing.T) {
			d := installDisk(t)
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			id := newID()
			accept(t, s, id, "x")
			d.fail = func(p, _ string) error {
				if p == "append.write" {
					return errDiskFull
				}
				return nil
			}
			for range 2 {
				if err := tc.call(s, id); !errors.Is(err, ErrNotDurable) {
					t.Fatalf("call = %v, want ErrNotDurable", err)
				}
				wantState(t, s, id, tc.state)
			}
			d.fail = nil
			must(t, tc.call(s, id))
			abandon(s)
			s, _ = mustOpen(t, root, testAgent, c.options())
			wantState(t, s, id, tc.state)
		})
	}
}

func TestDirectoryThatCannotBeSecuredMeansNoStore(t *testing.T) {
	d := installDisk(t)
	root := t.TempDir()
	d.fail = func(p, _ string) error {
		if p == "dir.secure" {
			return syscall.EPERM
		}
		return nil
	}
	if _, _, err := Open(root, testAgent, newClocks().options()); !errors.Is(err, ErrNoDurableStore) {
		t.Fatalf("Open = %v, want ErrNoDurableStore", err)
	}
	entries, err := os.ReadDir(root)
	must(t, err)
	if len(entries) != 1 || entries[0].Name() != lockName {
		t.Fatalf("Open left %v, want only the lock file", entries)
	}
}

// A read that fails for a passing reason must not cost the store.
func TestPassingReadErrorKeepsTheStore(t *testing.T) {
	for _, name := range []string{headerName, "accept-1.log"} {
		t.Run(name, func(t *testing.T) {
			d := installDisk(t)
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			id := newID()
			accept(t, s, id, "x")
			must(t, s.Close())
			d.fail = func(p, path string) error {
				if p == "file.read" && filepath.Base(path) == name {
					return syscall.EMFILE
				}
				return nil
			}
			if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) || !errors.Is(err, syscall.EMFILE) {
				t.Fatalf("Open = %v, want ErrNoDurableStore naming the cause", err)
			}
			d.fail = nil
			s, report := mustOpen(t, root, testAgent, c.options())
			if report != (OpenReport{}) {
				t.Fatalf("report = %+v", report)
			}
			wantState(t, s, id, StateAccepted)
		})
	}
}

// If a damaged store cannot be moved away there is no store. It must not be
// reused or overwritten.
func TestDamagedStoreThatCannotMoveMeansNoStore(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	must(t, s.Close())
	path := filepath.Join(root, dirName, headerName)
	must(t, os.WriteFile(path, []byte("x"), 0o600))
	d.fail = func(p, _ string) error {
		if p == "dir.aside" {
			return syscall.EACCES
		}
		return nil
	}
	if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) {
		t.Fatalf("Open = %v, want ErrNoDurableStore", err)
	}
	if raw, err := os.ReadFile(path); err != nil || string(raw) != "x" {
		t.Fatalf("damaged header was changed: %q, %v", raw, err)
	}
}

func TestOpenOnFullDiskUsesTheReserve(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	id := newID()
	accept(t, s, id, "x")
	must(t, s.Close())
	d.fail = func(p, path string) error {
		reserve := strings.HasPrefix(filepath.Base(path), reserveName)
		if p == "file.write" && (reserve || reserveSize(t, root) >= 0) {
			return errDiskFull
		}
		return nil
	}
	s, _ = mustOpen(t, root, testAgent, c.options())
	wantState(t, s, id, StateAccepted)
	if got := s.Identity().Lineage; len(got) != 2 {
		t.Fatalf("lineage = %v, want both sessions", got)
	}
}

// Once a new log may or may not be the one read back, recording into the old
// one could lose lines without a trace. The store stops instead.
func TestUnsettledCompactionStopsTheStore(t *testing.T) {
	for _, point := range []string{"file.renamed", "log.open"} {
		t.Run(point, func(t *testing.T) { testUnsettledCompaction(t, point) })
	}
}

func testUnsettledCompaction(t *testing.T, point string) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.compactBytes = 1024
	s, _ := mustOpen(t, root, testAgent, opts)
	d.fail = func(p, path string) error {
		if (p == point || p == "log.remove") && strings.HasSuffix(path, "accept-2.log") {
			return syscall.EIO
		}
		return nil
	}
	var durable []string
	var refused error
	for range 40 {
		id := newID()
		if _, refused = s.Accept(id, "x"); refused != nil {
			break
		}
		durable = append(durable, id)
	}
	if !errors.Is(refused, ErrNotDurable) || !s.Degraded() {
		t.Fatalf("Accept after an unsettled compaction = %v, degraded %v", refused, s.Degraded())
	}
	d.fail = nil
	if _, err := s.Accept(newID(), "x"); !errors.Is(err, ErrNotDurable) {
		t.Fatalf("the store resumed without being reopened: %v", err)
	}
	if _, err := s.Disown(newID(), newID()); !errors.Is(err, ErrNotDurable) {
		t.Fatalf("Disown in a log that may not be read back = %v, want ErrNotDurable", err)
	}
	s, report := reopen(t, s, root, testAgent, opts)
	if report != (OpenReport{}) {
		t.Fatalf("report = %+v", report)
	}
	for _, id := range durable {
		wantState(t, s, id, StateAccepted)
	}
}

func TestFailedCompactionKeepsTheOldLog(t *testing.T) {
	for _, point := range []string{"file.write", "file.sync", "file.rename", "file.renamed", "log.open"} {
		t.Run(point, func(t *testing.T) {
			d := installDisk(t)
			root, c := t.TempDir(), newClocks()
			opts := c.options()
			opts.limits = defaultLimits()
			opts.limits.compactBytes = 1024
			s, _ := mustOpen(t, root, testAgent, opts)
			first := logPath(t, root)
			failures := 0
			d.fail = func(p, path string) error {
				replacement := isLog(path) && !strings.HasPrefix(path, first)
				if p == point && replacement {
					failures++
					return errDiskFull
				}
				return nil
			}
			var ids []string
			for range 20 {
				id := newID()
				ids = append(ids, id)
				accept(t, s, id, "x")
			}
			if failures == 0 {
				t.Fatal("no compaction was attempted")
			}
			if failures > 5 {
				t.Fatalf("compaction tried %d times in 20 appends", failures)
			}
			if logPath(t, root) != first {
				t.Fatal("a failed compaction left another log")
			}
			d.fail = nil
			abandon(s)
			s, _ = mustOpen(t, root, testAgent, opts)
			for _, id := range ids {
				wantState(t, s, id, StateAccepted)
			}
		})
	}
}

// Rotation changes the header and the log. If the header does not follow, the
// old store stays in use as a whole.
func TestFailedRotationKeepsTheOldStore(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.unacked = 6
	s, _ := mustOpen(t, root, testAgent, opts)
	storeID, session := s.Identity().StoreID, s.Identity().SessionID
	var ids []string
	for range 6 {
		id := newID()
		ids = append(ids, id)
		accept(t, s, id, "x")
	}
	d.fail = func(p, path string) error {
		if p == "file.rename" && filepath.Base(path) == headerName {
			return errDiskFull
		}
		return nil
	}
	over := newID()
	if _, err := s.Accept(over, "x"); !errors.Is(err, ErrNotDurable) {
		t.Fatalf("Accept = %v, want ErrNotDurable: there is no room", err)
	}
	if s.Identity().StoreID != storeID || s.Identity().SessionID != session {
		t.Fatal("ids changed although the rotation failed")
	}
	d.fail = nil
	abandon(s)
	s, _ = mustOpen(t, root, testAgent, c.options()) // with the normal cap
	if s.Identity().StoreID != storeID {
		t.Fatal("the store on disk was replaced")
	}
	for _, id := range ids {
		wantState(t, s, id, StateAccepted)
	}
	wantAbsent(t, s, over)
}

// The header reached its place but not provably the disk. Either store may be
// read back, so the process records nothing more in either.
func TestUnsettledRotationStopsTheStore(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.unacked = 6
	s, _ := mustOpen(t, root, testAgent, opts)
	for range 6 {
		accept(t, s, newID(), "x")
	}
	d.fail = func(p, path string) error {
		if p == "file.renamed" && filepath.Base(path) == headerName {
			return syscall.EIO
		}
		return nil
	}
	for range 2 {
		if _, err := s.Accept(newID(), "x"); !errors.Is(err, ErrNotDurable) {
			t.Fatalf("Accept = %v, want ErrNotDurable", err)
		}
		d.fail = nil
	}
	if !s.Degraded() {
		t.Fatal("not degraded")
	}
	logs, err := filepath.Glob(filepath.Join(root, dirName, "accept-*.log"))
	must(t, err)
	if len(logs) != 2 {
		t.Fatalf("logs = %v, want both candidates kept", logs)
	}
	header := filepath.Join(root, dirName, headerName)
	before, err := os.ReadFile(header)
	must(t, err)
	must(t, s.Close())
	if after, err := os.ReadFile(header); err != nil || !slices.Equal(before, after) {
		t.Fatalf("Close wrote a header although it cannot tell which one is current: %v", err)
	}
	_, report := mustOpen(t, root, testAgent, c.options())
	if report != (OpenReport{}) {
		t.Fatalf("report = %+v", report)
	}
}

// Retrying a Finish that missed the disk adds no line if the command was listed
// before, so a store exactly at its cap must not rotate for it.
func TestRetriedFinishOfListedCommandDoesNotRotate(t *testing.T) {
	d := installDisk(t)
	s, _ := smallStore(t, t.TempDir(), newClocks(), 6)
	old := s.Identity()
	id := newID()
	accept(t, s, id, "x")
	for range 5 {
		accept(t, s, newID(), "x")
	}
	d.fail = func(p, _ string) error {
		if p == "append.write" {
			return errDiskFull
		}
		return nil
	}
	if _, err := s.Finish(id); !errors.Is(err, ErrNotDurable) {
		t.Fatalf("Finish = %v, want ErrNotDurable", err)
	}
	d.fail = nil
	if got, err := s.Finish(id); err != nil || !sameIdentity(got, old) {
		t.Fatalf("Finish = %+v, %v; want the identity %+v", got, err, old)
	}
	wantState(t, s, id, StateFinished)
}

func TestDisownThatCannotMakeRoomIsRefusedAndDegraded(t *testing.T) {
	d := installDisk(t)
	c := newClocks()
	s, _ := smallStore(t, t.TempDir(), c, 6)
	for range 6 {
		disown(t, s, newID(), newID())
	}
	c.pass(8 * 24 * time.Hour) // all expired, so a compaction would make room
	d.fail = func(p, path string) error {
		if p == "file.write" && isLog(path) {
			return errDiskFull
		}
		return nil
	}
	id := newID()
	if _, err := s.Disown(id, newID()); !errors.Is(err, ErrNotDurable) || !s.Degraded() {
		t.Fatalf("Disown = %v, degraded %v; want ErrNotDurable and degraded", err, s.Degraded())
	}
	wantAbsent(t, s, id)
}

// The re-executed half of the crash tests: it runs until the fault point ends
// the process.
func TestCrashHelper(t *testing.T) {
	root := os.Getenv("CMDSTORE_CRASH_ROOT")
	if root == "" {
		t.Skip("runs only as the child of a crash test")
	}
	opts := newClocks().options()
	opts.limits = crashLimits(os.Getenv("CMDSTORE_CRASH_CASE"))
	if os.Getenv("CMDSTORE_CRASH_CASE") == "import" {
		opts.Import = crashImport
	}
	s, _, err := Open(root, testAgent, opts)
	must(t, err)
	if os.Getenv("CMDSTORE_CRASH_CASE") == "renew" {
		last, err := strconv.Atoi(os.Getenv(crashStepEnv))
		must(t, err)
		SetFault(func(string, string) error {
			if last--; last == 0 {
				os.Exit(FaultExitCode)
			}
			return nil
		})
		must(t, s.Renew())
		return
	}
	for id := range strings.SplitSeq(os.Getenv("CMDSTORE_CRASH_IDS"), ",") {
		accept(t, s, id, "x")
	}
}

// crashStepEnv is the step of Renew at which the child of a "renew" case ends.
const crashStepEnv = "CMDSTORE_CRASH_STEP"

func crashLimits(name string) limits {
	l := defaultLimits()
	if name == "rotation" {
		l.unacked = 4
	}
	return l
}

func runCrash(t *testing.T, name, point, root string, ids []string) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestCrashHelper$")
	cmd.Env = append(os.Environ(), FaultEnv+"="+point, "CMDSTORE_CRASH_ROOT="+root,
		"CMDSTORE_CRASH_CASE="+name, "CMDSTORE_CRASH_IDS="+strings.Join(ids, ","))
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != FaultExitCode {
		t.Fatalf("child did not die at %s: %v\n%s", point, err, out)
	}
	waitForRelease(t, root)
}

func TestKillDuringCompactionLeavesOldOrNewLogNeverMixed(t *testing.T) {
	for _, point := range []string{
		"file.write:accept-2", "file.sync:accept-2", "file.synced:accept-2",
		"file.rename:accept-2", "file.renamed:accept-2", "log.open:accept-2",
	} {
		t.Run(point, func(t *testing.T) {
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			storeID := s.Identity().StoreID
			want := map[string]State{}
			for i := range 6 {
				id := newID()
				want[id] = StateAccepted
				accept(t, s, id, "x")
				if i%2 == 0 {
					want[id] = StateFinished
					finish(t, s, id)
				}
			}
			disowned := newID()
			want[disowned] = StateDisowned
			disown(t, s, disowned, newID())
			must(t, s.Close())

			runCrash(t, "compaction", point, root, []string{newID()})
			s, report := mustOpen(t, root, testAgent, c.options())
			if report != (OpenReport{}) || s.Identity().StoreID != storeID {
				t.Fatalf("report = %+v, same store = %v", report, s.Identity().StoreID == storeID)
			}
			if len(s.records) != len(want) {
				t.Fatalf("store lists %d ids, want %d", len(s.records), len(want))
			}
			for id, state := range want {
				wantState(t, s, id, state)
			}
			logPath(t, root) // exactly one log
		})
	}
}

// A crash while the unreadable end is dealt with must leave either that end or
// the new identity: a log cut clean under the old one would look whole.
func TestKillWhileReplacingATornLogNeverKeepsTheIdentity(t *testing.T) {
	for point, replaced := range map[string]bool{
		"file.write:accept-2":        false,
		"file.synced:accept-2":       false,
		"file.renamed:accept-2":      false,
		"log.open:accept-2":          false,
		"file.write:" + headerName:   false,
		"file.rename:" + headerName:  false,
		"file.renamed:" + headerName: true,
	} {
		t.Run(point, func(t *testing.T) {
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			old, kept, lost := s.Identity(), newID(), newID()
			accept(t, s, kept, "x")
			accept(t, s, lost, "x")
			must(t, s.Close())
			damageLog(t, root, tailDamage["bit flipped in the last line"].do)

			runCrash(t, "torn", point, root, []string{newID()})
			s, report := mustOpen(t, root, testAgent, c.options())
			if report != (OpenReport{TornTailTruncated: !replaced}) {
				t.Fatalf("report = %+v", report)
			}
			wantState(t, s, kept, StateAccepted)
			wantAbsent(t, s, lost)
			wantUnrelated(t, s.Identity(), old)
		})
	}
}

// A torn log that cannot be replaced means no store. It stays as it is, so that
// the next start sees the unreadable end again.
func TestTornLogThatCannotBeReplacedMeansNoStore(t *testing.T) {
	for _, target := range []string{"accept-2.log.tmp", headerName + tmpSuffix} {
		t.Run(target, func(t *testing.T) {
			d := installDisk(t)
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			old, kept := s.Identity(), newID()
			accept(t, s, kept, "x")
			accept(t, s, newID(), "x")
			must(t, s.Close())
			path := logPath(t, root)
			damageLog(t, root, tailDamage["bit flipped in the last line"].do)
			before, err := os.ReadFile(path)
			must(t, err)
			d.fail = func(p, path string) error {
				if p == "file.write" && filepath.Base(path) == target {
					return errDiskFull
				}
				return nil
			}
			if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) || !errors.Is(err, syscall.ENOSPC) {
				t.Fatalf("Open = %v, want ErrNoDurableStore naming the cause", err)
			}
			if after, err := os.ReadFile(path); err != nil || !slices.Equal(before, after) {
				t.Fatalf("the torn log was changed: %v", err)
			}
			d.fail = nil
			s, report := mustOpen(t, root, testAgent, c.options())
			if report != (OpenReport{TornTailTruncated: true}) {
				t.Fatalf("report = %+v", report)
			}
			wantState(t, s, kept, StateAccepted)
			wantUnrelated(t, s.Identity(), old)
		})
	}
}

func TestTornLogOnFullDiskIsReplacedWithTheReserve(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	old, kept := s.Identity(), newID()
	accept(t, s, kept, "x")
	accept(t, s, newID(), "x")
	must(t, s.Close())
	damageLog(t, root, tailDamage["bit flipped in the last line"].do)
	d.fail = func(p, path string) error {
		reserve := strings.HasPrefix(filepath.Base(path), reserveName)
		if p == "file.write" && (reserve || reserveSize(t, root) >= 0) {
			return errDiskFull
		}
		return nil
	}
	s, _ = mustOpen(t, root, testAgent, c.options())
	wantState(t, s, kept, StateAccepted)
	wantUnrelated(t, s.Identity(), old)
}

func TestKillDuringRotationLeavesOldOrNewStore(t *testing.T) {
	// The child's Open writes the header once for its session, compacts into
	// log 2, then rotates into log 3.
	for point, rotated := range map[string]bool{
		"file.write:accept-3":               false,
		"file.rename:accept-3":              false,
		"log.open:accept-3":                 false,
		"file.write:" + headerName + "#2":   false,
		"file.rename:" + headerName + "#2":  false,
		"file.renamed:" + headerName + "#2": true,
	} {
		t.Run(point, func(t *testing.T) {
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			storeID, session := s.Identity().StoreID, s.Identity().SessionID
			ids := []string{newID(), newID(), newID(), newID(), newID()}
			for _, id := range ids {
				accept(t, s, id, "x")
			}
			must(t, s.Close())
			runCrash(t, "rotation", point, root, []string{newID()})

			s, report := mustOpen(t, root, testAgent, c.options())
			if report != (OpenReport{}) {
				t.Fatalf("report = %+v", report)
			}
			if got := s.Identity().StoreID != storeID; got != rotated {
				t.Fatalf("new store = %v, want %v", got, rotated)
			}
			if rotated {
				if slices.Contains(s.Identity().Lineage, session) {
					t.Fatal("the rotated store kept an old session")
				}
				return
			}
			for _, id := range ids {
				wantState(t, s, id, StateAccepted)
			}
		})
	}
}

func crashImport() []ImportEntry {
	return []ImportEntry{{ID: "11111111-1111-4111-8111-111111111111", State: StateFinished}}
}

func TestKillDuringCreationStartsOver(t *testing.T) {
	for _, point := range []string{
		"file.renamed:accept-1", "log.open:accept-1",
		"file.write:" + headerName, "file.rename:" + headerName, "file.renamed:" + headerName,
	} {
		t.Run(point, func(t *testing.T) {
			root := t.TempDir()
			runCrash(t, "import", point, root, []string{newID()})
			opts := newClocks().options()
			opts.Import = crashImport
			s, report := mustOpen(t, root, testAgent, opts)
			if report.DamagedMovedAside || report.TornTailTruncated {
				t.Fatalf("an unfinished creation was taken for damage: %+v", report)
			}
			wantState(t, s, crashImport()[0].ID, StateFinished)
			id := newID()
			accept(t, s, id, "x")
			s, _ = reopen(t, s, root, testAgent, newClocks().options())
			wantState(t, s, id, StateAccepted)
		})
	}
}

func TestKillDuringAcceptNeverReportsDamage(t *testing.T) {
	for _, point := range []string{"append.write", "file.sync:accept-1.log#2", "file.synced:accept-1.log#2"} {
		t.Run(point, func(t *testing.T) {
			root := t.TempDir()
			id := newID()
			runCrash(t, "accept", point, root, []string{id})
			s, report := mustOpen(t, root, testAgent, newClocks().options())
			if report != (OpenReport{}) {
				t.Fatalf("report = %+v", report)
			}
			// Written and not yet acknowledged to the caller: present is right,
			// because the only cost is a command reported as interrupted.
			if _, ok := s.Lookup(id); ok != (point != "append.write") {
				t.Fatalf("id present = %v after a kill at %s", ok, point)
			}
		})
	}
}

func TestUnreadableDiskBlockMovesStoreAside(t *testing.T) {
	if !isMediaError(syscall.EIO) {
		t.Skip("this system reports a bad block with other codes")
	}
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	must(t, s.Close())
	d.fail = func(p, path string) error {
		if p == "file.read" && isLog(path) {
			return &os.PathError{Op: "read", Path: path, Err: syscall.EIO}
		}
		return nil
	}
	_, report := mustOpen(t, root, testAgent, c.options())
	if !report.DamagedMovedAside || !report.Created {
		t.Fatalf("report = %+v, want a new store", report)
	}
}

// A renamed file is only current for certain once its directory is on disk, so
// a compaction goes on only after that.
func TestReplacedLogIsDurableBeforeUse(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	must(t, s.Close())
	d.points = nil
	d.fail = func(p, path string) error {
		if !strings.Contains(path, "accept-2.log") && p != "dir.synced" {
			d.points = d.points[:len(d.points)-1]
		}
		return nil
	}
	mustOpen(t, root, testAgent, c.options())
	i := slices.Index(d.points, "file.write")
	want := []string{"file.write", "file.sync", "file.synced", "file.rename", "file.renamed", "dir.synced", "log.open"}
	if i < 0 || len(d.points) < i+len(want) || !slices.Equal(d.points[i:i+len(want)], want) {
		t.Fatalf("steps = %v, want %v", d.points, want)
	}
}

func TestUnsettledCompactionDuringOpenMeansNoStore(t *testing.T) {
	// accept-2 is the compaction at startup, accept-3 the rotation that makes room.
	for _, name := range []string{"accept-2.log", "accept-3.log"} {
		t.Run(name, func(t *testing.T) {
			d := installDisk(t)
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			var ids []string
			for range 4 {
				id := newID()
				ids = append(ids, id)
				accept(t, s, id, "x")
			}
			must(t, s.Close())
			opts := c.options()
			opts.limits = defaultLimits()
			if name == "accept-3.log" {
				opts.limits.unacked = 4
			}
			d.fail = func(p, path string) error {
				if (p == "file.renamed" || p == "log.remove") && filepath.Base(path) == name {
					return syscall.EIO
				}
				return nil
			}
			if _, _, err := Open(root, testAgent, opts); !errors.Is(err, ErrNoDurableStore) {
				t.Fatalf("Open = %v, want ErrNoDurableStore", err)
			}
			d.fail = nil
			s, _ = mustOpen(t, root, testAgent, c.options())
			for _, id := range ids {
				wantState(t, s, id, StateAccepted)
			}
		})
	}
}

// Progress that missed the disk is written by the next compaction.
func TestCompactionSavesProgressThatMissedTheDisk(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.compactBytes = 1024
	s, _ := mustOpen(t, root, testAgent, opts)
	first, id := logPath(t, root), newID()
	accept(t, s, id, "x")
	d.fail = func(p, _ string) error {
		if p == "append.write" {
			return errDiskFull
		}
		return nil
	}
	if _, err := s.Finish(id); !errors.Is(err, ErrNotDurable) {
		t.Fatalf("Finish = %v", err)
	}
	d.fail = nil
	for range 20 {
		accept(t, s, newID(), "x")
	}
	if logPath(t, root) == first {
		t.Fatal("no compaction ran")
	}
	abandon(s)
	s, _ = mustOpen(t, root, testAgent, c.options())
	wantState(t, s, id, StateFinished)
}

// The rotation is what the caller must learn about, even if the command that
// caused it was then not recorded.
func TestAcceptReportsARotationThatPrecededItsFailure(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.unacked = 6
	s, _ := mustOpen(t, root, testAgent, opts)
	old := s.Identity()
	for range 6 {
		accept(t, s, newID(), "x")
	}
	d.fail = func(p, _ string) error {
		if p == "append.write" {
			return errDiskFull
		}
		return nil
	}
	id, err := s.Accept(newID(), "x")
	if !errors.Is(err, ErrNotDurable) {
		t.Fatalf("Accept = %v, want ErrNotDurable", err)
	}
	wantUnrelated(t, id, old)
}

// A finished command that was dropped by a rotation and cannot be recorded
// anew is still remembered, so a second delivery does not run.
func TestFinishWithoutRoomIsRemembered(t *testing.T) {
	d := installDisk(t)
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.unacked = 6
	s, _ := mustOpen(t, root, testAgent, opts)
	for range 6 {
		accept(t, s, newID(), "x")
	}
	d.fail = func(p, path string) error {
		if p == "file.rename" && filepath.Base(path) == headerName {
			return errDiskFull
		}
		return nil
	}
	id := newID()
	if _, err := s.Finish(id); !errors.Is(err, ErrNotDurable) || !s.Degraded() {
		t.Fatalf("Finish = %v, degraded %v; want ErrNotDurable", err, s.Degraded())
	}
	wantState(t, s, id, StateFinished)
	d.fail = nil
	finish(t, s, id)
	s, report := reopen(t, s, root, testAgent, opts)
	if report.DamagedMovedAside || report.TornTailTruncated {
		t.Fatalf("report = %+v", report)
	}
	wantState(t, s, id, StateFinished)
}

// Renew is what makes a store trustworthy that may lack a command it was handed
// under its session (#15086). So whatever step fails or is the last one of the
// process: a store that says it is renewed has no old session, neither now nor
// after a restart; one that does not is the old one as a whole. No line is lost.
func TestRenewThatFailsOrIsCutOffAtAnyStep(t *testing.T) {
	d := installDisk(t)
	root, c := "", newClocks()
	var running, done string
	start := func(t *testing.T) *Store {
		root, running, done = t.TempDir(), newID(), newID()
		s, _ := mustOpen(t, root, testAgent, c.options())
		accept(t, s, running, "x")
		accept(t, s, done, "x")
		must(t, failure(s.Finish(done)))
		return s
	}
	// restarted checks what the next process finds, and reports whether it is a
	// renewed store.
	restarted := func(t *testing.T, old Identity) (renewed bool) {
		t.Helper()
		s, report := mustOpen(t, root, testAgent, c.options())
		if report != (OpenReport{}) {
			t.Errorf("report %+v", report)
		}
		wantState(t, s, running, StateAccepted)
		wantState(t, s, done, StateFinished)
		now := s.Identity()
		must(t, s.Close())
		if now.StoreID != old.StoreID {
			wantUnrelated(t, now, old)
			return true
		}
		if !slices.Contains(now.Lineage, old.SessionID) {
			t.Error("the old store has lost its session")
		}
		return false
	}

	// The steps there are, from one without faults.
	s := start(t)
	old := s.Identity()
	var steps []string
	d.fail = func(point, path string) error {
		steps = append(steps, point+" "+filepath.Base(path))
		return nil
	}
	must(t, s.Renew())
	d.fail = nil
	wantUnrelated(t, s.Identity(), old)
	must(t, s.Close())
	if !restarted(t, old) {
		t.Fatal("renewed, and the next process finds the old store")
	}
	// A rewrite that fails half way can leave the store unusable, so it is not begun
	// on a disk that has not just taken a write.
	if len(steps) < 10 || steps[0] != "file.write "+headerName+tmpSuffix {
		t.Fatalf("steps: %q", steps)
	}

	for i, step := range steps {
		t.Run(fmt.Sprintf("%d %s fails", i+1, step), func(t *testing.T) {
			s := start(t)
			old, n := s.Identity(), 0
			d.fail = func(string, string) error {
				if n++; n == i+1 {
					return errDiskFull
				}
				return nil
			}
			err := s.Renew()
			d.fail = nil
			now := s.Identity()
			switch {
			case err == nil:
				wantUnrelated(t, now, old)
				if s.Degraded() {
					t.Error("renewed, and degraded")
				}
			case !sameIdentity(now, old) || !s.Degraded():
				t.Errorf("%v, degraded %v, identity %+v, was %+v", err, s.Degraded(), now, old)
			}
			wantState(t, s, running, StateAccepted)
			abandon(s)
			if renewed := restarted(t, old); err == nil && !renewed {
				t.Error("renewed, and the next process finds the old store")
			}
		})
	}

	// A process of its own dies here: one that only seems to would leave files open,
	// and Windows lets nobody replace those.
	found := map[bool]int{}
	for i, step := range steps {
		t.Run(fmt.Sprintf("%d %s is the last", i+1, step), func(t *testing.T) {
			s := start(t)
			old := s.Identity()
			must(t, s.Close())
			t.Setenv(crashStepEnv, strconv.Itoa(i+1))
			runCrash(t, "renew", "", root, nil)
			found[restarted(t, old)]++
		})
	}
	if found[true] == 0 || found[false] == 0 {
		t.Errorf("renewed or not after a restart: %v, want some of both", found)
	}
}
