package cmdstore

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// #15086: after a failed write nothing but another write shows that the disk is
// back. An agent that gets no command has to try one.
func TestRecoverWritesWhatAFailedWriteLeftBehind(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	identity := s.Identity()
	id := newID()
	accept(t, s, id, "x")

	var full bool
	watchSyncs(t, func(f *os.File) error {
		if full {
			return syscall.ENOSPC
		}
		return nil
	})
	full = true
	if err := failure(s.Finish(id)); !errors.Is(err, ErrNotDurable) || !s.Degraded() {
		t.Fatalf("setup: %v, degraded %v", err, s.Degraded())
	}
	path := logPath(t, root)
	if err := s.Recover(); err == nil || !s.Degraded() {
		t.Fatalf("on a full disk: %v, degraded %v", err, s.Degraded())
	}
	if logPath(t, root) != path || s.usable() != nil {
		t.Fatal("a failed try changed the store")
	}

	full = false
	must(t, s.Recover())
	if s.Degraded() {
		t.Fatal("still degraded")
	}
	if got := s.Identity(); got.StoreID != identity.StoreID || got.SessionID != identity.SessionID {
		t.Fatalf("identity %+v, then %+v", identity, got)
	}
	abandon(s) // as a crash does: only what is on disk counts
	s, _ = mustOpen(t, root, testAgent, c.options())
	wantState(t, s, id, StateFinished)
}

func TestRecoverLeavesAHealthyOrClosedStoreAlone(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	before, err := os.Stat(filepath.Join(root, dirName, headerName))
	must(t, err)
	path := logPath(t, root)
	must(t, s.Recover())
	after, err := os.Stat(filepath.Join(root, dirName, headerName))
	must(t, err)
	if logPath(t, root) != path || !os.SameFile(before, after) {
		t.Fatal("a healthy store was written")
	}
	must(t, s.Close())
	if err := s.Recover(); !errors.Is(err, errClosed) || !s.Degraded() {
		t.Fatalf("a closed store: %v, degraded %v", err, s.Degraded())
	}
}

// The header alone does not show that the store can record commands.
func TestRecoverStaysDegradedIfTheLogCannotBeWritten(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	id := newID()
	var full bool
	watchSyncs(t, func(f *os.File) error {
		if full && strings.Contains(filepath.Base(f.Name()), "accept-") {
			return syscall.ENOSPC
		}
		return nil
	})
	full = true
	if _, err := s.Accept(id, "x"); !errors.Is(err, ErrNotDurable) || !s.Degraded() {
		t.Fatalf("setup: %v, degraded %v", err, s.Degraded())
	}
	if err := s.Recover(); err == nil || !s.Degraded() {
		t.Fatalf("Recover = %v, degraded %v", err, s.Degraded())
	}
	full = false
	must(t, s.Recover())
	accept(t, s, id, "x")
}

// A store that is not degraded may stand on a disk that has stopped working since.
// The caller of Renew takes its nil for proof of the opposite, and an error must
// not have left the store worse than it was.
func TestRenewAlwaysWrites(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	id := newID()
	accept(t, s, id, "x")
	old := s.Identity()
	full := true
	watchSyncs(t, func(*os.File) error {
		if full {
			return syscall.ENOSPC
		}
		return nil
	})
	if err := s.Renew(); err == nil || !s.Degraded() || !sameIdentity(s.Identity(), old) || s.usable() != nil {
		t.Fatalf("on a full disk: %v, degraded %v, identity %+v, usable %v", err, s.Degraded(), s.Identity(), s.usable())
	}
	full = false
	must(t, s.Renew())
	if s.Degraded() {
		t.Fatal("renewed, and degraded")
	}
	wantUnrelated(t, s.Identity(), old)
	wantState(t, s, id, StateAccepted)
}
