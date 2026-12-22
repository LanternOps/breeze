package cmdstore

import (
	"errors"
	"os"
	"slices"
	"testing"
	"time"
)

func TestAckedLinesExpireAfter24hOr20000(t *testing.T) {
	if l := defaultLimits(); l.ackedAge != 24*time.Hour || l.acked != 20000 {
		t.Fatalf("acked limits = %v, %d", l.ackedAge, l.acked)
	}
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	old := newID()
	accept(t, s, old, "x")
	must(t, s.Acked(old))
	c.pass(2 * time.Hour)
	young := newID()
	accept(t, s, young, "x")
	must(t, s.Acked(young))
	c.pass(23 * time.Hour)
	s, _ = reopen(t, s, root, testAgent, c.options())
	wantAbsent(t, s, old)
	wantState(t, s, young, StateAcked)

	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.acked = 3
	root = t.TempDir()
	s, _ = mustOpen(t, root, testAgent, opts)
	var ids []string
	for range 5 {
		id := newID()
		ids = append(ids, id)
		accept(t, s, id, "x")
		must(t, s.Acked(id))
	}
	s, _ = reopen(t, s, root, testAgent, opts)
	for _, id := range ids[:2] {
		wantAbsent(t, s, id)
	}
	for _, id := range ids[2:] {
		wantState(t, s, id, StateAcked)
	}
}

func TestAcceptedAndFinishedNeverExpireByAge(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	accepted, finished := newID(), newID()
	accept(t, s, accepted, "x")
	accept(t, s, finished, "x")
	finish(t, s, finished)
	c.pass(400 * 24 * time.Hour)
	s, _ = reopen(t, s, root, testAgent, c.options())
	wantState(t, s, accepted, StateAccepted)
	wantState(t, s, finished, StateFinished)
}

func TestDisownedLinesKeptSevenDays(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	id := newID()
	disown(t, s, id, newID())
	c.pass(7*24*time.Hour - time.Minute)
	s, _ = reopen(t, s, root, testAgent, c.options())
	wantState(t, s, id, StateDisowned)
	c.pass(2 * time.Minute)
	s, _ = reopen(t, s, root, testAgent, c.options())
	wantAbsent(t, s, id)
}

func TestCompactionAtStartupAndPast1MiB(t *testing.T) {
	if l := defaultLimits(); l.compactBytes != 1<<20 {
		t.Fatalf("compaction threshold = %d, want 1 MiB", l.compactBytes)
	}
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	id := newID()
	accept(t, s, id, "x")
	finish(t, s, id)
	must(t, s.Acked(id))
	before, err := os.Stat(logPath(t, root))
	must(t, err)
	s, _ = reopen(t, s, root, testAgent, c.options())
	after, err := os.Stat(logPath(t, root))
	must(t, err)
	if after.Size() >= before.Size() {
		t.Fatalf("startup did not compact: %d then %d bytes", before.Size(), after.Size())
	}
	wantState(t, s, id, StateAcked)

	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.compactBytes = 4096
	root = t.TempDir()
	s, _ = mustOpen(t, root, testAgent, opts)
	first := logPath(t, root)
	live := newID()
	accept(t, s, live, "x")
	var largest int64
	for range 60 {
		id := newID()
		accept(t, s, id, "x")
		must(t, s.Acked(id))
		info, err := os.Stat(logPath(t, root)) // exactly one log, always
		must(t, err)
		largest = max(largest, info.Size())
		c.pass(25 * time.Hour) // every acked line is expired at the next compaction
	}
	if logPath(t, root) == first {
		t.Fatal("the log never compacted while running")
	}
	if largest > 2*opts.limits.compactBytes {
		t.Fatalf("log grew to %d bytes with a threshold of %d", largest, opts.limits.compactBytes)
	}
	s, _ = reopen(t, s, root, testAgent, opts)
	wantState(t, s, live, StateAccepted)
}

// When everything in the log is live, compaction must not run on every append.
func TestCompactionBacksOffWhenNothingCanBeDropped(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.compactBytes = 2048
	s, _ := mustOpen(t, root, testAgent, opts)
	logs := map[string]bool{}
	for range 200 {
		accept(t, s, newID(), "x")
		logs[logPath(t, root)] = true
	}
	if len(logs) > 8 {
		t.Fatalf("200 live commands caused %d compactions", len(logs)-1)
	}
}

func TestOverLineCapWithUnackedLinesRotates(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.unacked = 10
	s, _ := mustOpen(t, root, testAgent, opts)
	storeID, session := s.Identity().StoreID, s.Identity().SessionID
	running := newID() // the oldest line, and still running
	accept(t, s, running, "x")
	var finished []string
	for range 9 {
		id := newID()
		finished = append(finished, id)
		accept(t, s, id, "x")
		finish(t, s, id)
	}
	if s.Identity().StoreID != storeID {
		t.Fatal("rotated below the cap")
	}
	trigger := newID()
	accept(t, s, trigger, "x")
	if s.Identity().StoreID == storeID || s.Identity().SessionID == session {
		t.Fatal("lines were dropped, or the cap passed, without a new store id and session")
	}
	if got := s.Identity().Lineage; !slices.Equal(got, []string{s.Identity().SessionID}) {
		t.Fatalf("lineage after rotation = %v, want only the new session", got)
	}
	check := func(s *Store) {
		t.Helper()
		wantState(t, s, trigger, StateAccepted)
		wantState(t, s, running, StateAccepted) // a running command is dropped last
		wantState(t, s, finished[len(finished)-1], StateFinished)
		wantAbsent(t, s, finished[0])
	}
	check(s)
	newStore := s.Identity().StoreID
	s, report := reopen(t, s, root, testAgent, opts)
	if report != (OpenReport{}) || s.Identity().StoreID != newStore {
		t.Fatalf("reopen after rotation: %+v", report)
	}
	check(s)
}

// Acked lines are only a guard, so they never force a rotation; expired
// disowned lines are purged before one is considered.
func TestDroppableLinesDoNotForceRotation(t *testing.T) {
	c := newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.unacked = 10
	s, _ := mustOpen(t, t.TempDir(), testAgent, opts)
	storeID := s.Identity().StoreID
	for range 30 {
		id := newID()
		accept(t, s, id, "x")
		must(t, s.Acked(id))
	}
	for range 10 {
		disown(t, s, newID(), newID())
	}
	c.pass(8 * 24 * time.Hour)
	accept(t, s, newID(), "x")
	if s.Identity().StoreID != storeID {
		t.Fatal("rotated although every line over the cap could be dropped safely")
	}
}

func TestOpenRotatesAStoreOverTheCap(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	s, _ := mustOpen(t, root, testAgent, opts)
	storeID := s.Identity().StoreID
	for range 12 {
		accept(t, s, newID(), "x")
	}
	opts.limits = defaultLimits()
	opts.limits.unacked = 10
	s, report := reopen(t, s, root, testAgent, opts)
	if !report.Rotated || s.Identity().StoreID == storeID {
		t.Fatalf("report = %+v, want Rotated with a new store id", report)
	}
}

// What a rotation gives up is finished commands only: acked lines do not use
// up the room of running and disowned ones, however many there are.
func TestRotationKeepsRunningAndDisownedFirst(t *testing.T) {
	c := newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.unacked = 10
	s, _ := mustOpen(t, t.TempDir(), testAgent, opts)
	storeID := s.Identity().StoreID
	running, disowned := []string{newID(), newID()}, []string{newID(), newID()}
	for _, id := range running {
		accept(t, s, id, "x")
	}
	for _, id := range disowned {
		disown(t, s, id, newID())
	}
	for range 12 {
		id := newID()
		accept(t, s, id, "x")
		must(t, s.Acked(id))
	}
	for range 6 {
		id := newID()
		accept(t, s, id, "x")
		finish(t, s, id)
	}
	accept(t, s, newID(), "x")
	if s.Identity().StoreID == storeID {
		t.Fatal("did not rotate")
	}
	for _, id := range running {
		wantState(t, s, id, StateAccepted)
	}
	for _, id := range disowned {
		wantState(t, s, id, StateDisowned)
	}
}

// Disown keeps to the line cap too. It does not rotate for room: an answer under
// a new identity is worth nothing to the server that asked, so it is refused.
func TestDisownKeepsToTheLineCap(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.unacked = 10
	s, _ := mustOpen(t, root, testAgent, opts)
	storeID := s.Identity().StoreID
	old := newID()
	disown(t, s, old, newID())
	for range 9 {
		accept(t, s, newID(), "x")
	}
	refused := newID()
	path := logPath(t, root)
	if _, err := s.Disown(refused, newID()); !errors.Is(err, ErrNotDurable) {
		t.Errorf("Disown over the line cap = %v, want ErrNotDurable", err)
	}
	wantAbsent(t, s, refused)
	if s.Identity().StoreID != storeID || logPath(t, root) != path || s.Degraded() {
		t.Error("a refused Disown rewrote the store or marked it degraded")
	}
	c.pass(8 * 24 * time.Hour) // the first disowned line expires: there is room
	disown(t, s, refused, newID())
	if s.Identity().StoreID != storeID || s.unacked != 10 {
		t.Errorf("new store = %v, %d lines; want the same store, 10 lines", s.Identity().StoreID != storeID, s.unacked)
	}
	wantAbsent(t, s, old)
}

// Finishing an id the store no longer lists adds a line, so it needs room.
func TestFinishOfUnlistedIDKeepsToTheLineCap(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.unacked = 10
	s, _ := mustOpen(t, root, testAgent, opts)
	storeID := s.Identity().StoreID
	listed := newID()
	accept(t, s, listed, "x")
	for range 9 {
		accept(t, s, newID(), "x")
	}
	finish(t, s, listed) // moves a line it already has
	if s.Identity().StoreID != storeID {
		t.Fatal("finishing a listed command rotated the store")
	}
	unlisted := newID()
	finish(t, s, unlisted)
	if s.unacked > 10 || s.Identity().StoreID == storeID {
		t.Fatalf("%d lines, new store = %v; want room made by a rotation", s.unacked, s.Identity().StoreID != storeID)
	}
	s, _ = reopen(t, s, root, testAgent, opts)
	wantState(t, s, unlisted, StateFinished)
}
