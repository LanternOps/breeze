package restartsuspend

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---- fakes -------------------------------------------------------------------

type memStore struct {
	mu       sync.Mutex
	files    map[string][]byte
	readErr  map[string]error // a read error to return for a name
	writeErr map[string]error // a write error to return for a name
}

func (s *memStore) failWrites(name string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.writeErr == nil {
		s.writeErr = map[string]error{}
	}
	s.writeErr[name] = err
}

func newMemStore() *memStore { return &memStore{files: map[string][]byte{}} }

func (s *memStore) ReadFile(name string) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.readErr[name]; err != nil {
		return nil, err
	}
	b, ok := s.files[name]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return append([]byte(nil), b...), nil
}

func (s *memStore) failReads(name string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.readErr == nil {
		s.readErr = map[string]error{}
	}
	if err == nil {
		delete(s.readErr, name)
		return
	}
	s.readErr[name] = err
}

func (s *memStore) WriteFile(name string, data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.writeErr[name]; err != nil {
		return err
	}
	s.files[name] = append([]byte(nil), data...)
	return nil
}

func (s *memStore) Remove(name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.files, name)
	return nil
}

func (s *memStore) has(name string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.files[name]
	return ok
}

// volume is a scripted BitLocker volume. Suspend and Resume change its state
// the way Windows does, unless a test overrides them.
type volume struct {
	mu        sync.Mutex
	st        Status
	statusErr error
	suspends  []int
	resumes   int
	onSuspend func(ctx context.Context, count int) error
	onResume  func(ctx context.Context) error
	// seenRecord records the record state at the moment Suspend was called.
	seenRecord func()
}

func pinVolume() *volume {
	return &volume{st: Status{Installed: true, Protected: true, NeedsPIN: true}}
}

func (v *volume) Status(context.Context) (Status, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.statusErr != nil {
		return Status{}, v.statusErr
	}
	return v.st, nil
}

func (v *volume) Suspend(ctx context.Context, count int) error {
	if v.seenRecord != nil {
		v.seenRecord()
	}
	v.mu.Lock()
	v.suspends = append(v.suspends, count)
	hook := v.onSuspend
	v.mu.Unlock()
	if hook != nil {
		return hook(ctx, count)
	}
	v.mu.Lock()
	v.st.Suspended, v.st.Protected, v.st.Remaining = true, false, count
	v.mu.Unlock()
	return nil
}

func (v *volume) Resume(ctx context.Context) error {
	v.mu.Lock()
	v.resumes++
	hook := v.onResume
	v.mu.Unlock()
	if hook != nil {
		return hook(ctx)
	}
	v.mu.Lock()
	v.st.Suspended, v.st.Protected, v.st.Remaining = false, true, 0
	v.mu.Unlock()
	return nil
}

// boot simulates a restart: the boot number rises and Windows uses one count.
func (v *volume) boot(h *harness) {
	h.bootSeq++
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.st.Suspended {
		v.st.Remaining--
		if v.st.Remaining <= 0 {
			v.st.Suspended, v.st.Protected, v.st.Remaining = false, true, 0
		}
	}
}

type harness struct {
	t         *testing.T
	vol       *volume
	store     *memStore
	now       time.Time
	bootSeq   uint64
	bootOK    bool
	pending   bool
	held      bool
	heldErr   error
	safeMode  bool
	uninstall bool
	idCounter int
	g         *Guard
}

func newHarness(t *testing.T, v *volume) *harness {
	t.Helper()
	h := &harness{t: t, vol: v, store: newMemStore(), now: time.Date(2026, 12, 4, 2, 0, 0, 0, time.UTC), bootSeq: 40, bootOK: true}
	h.g = h.newGuard()
	return h
}

func (h *harness) newGuard() *Guard {
	g := New(Deps{
		Volume:        h.vol,
		Store:         h.store,
		Now:           func() time.Time { return h.now },
		BootSeq:       func() (uint64, bool) { return h.bootSeq, h.bootOK },
		RebootPending: func() (bool, error) { return h.pending, nil },
		GuardHeld:     func() (bool, error) { return h.held, h.heldErr },
		InSafeMode:    func() bool { return h.safeMode },
		Uninstalling:  func() bool { return h.uninstall },
		NewID: func() string {
			h.idCounter++
			return fmt.Sprintf("id-%02d", h.idCounter)
		},
	})
	g.stepTimeout = 200 * time.Millisecond
	return g
}

func (h *harness) advance(d time.Duration) { h.now = h.now.Add(d) }

func (h *harness) outcomes() []string {
	var out []string
	for _, e := range h.g.PendingEvents(1000) {
		out = append(out, e.Outcome)
	}
	return out
}

func (h *harness) lastOutcome() string {
	o := h.outcomes()
	if len(o) == 0 {
		return ""
	}
	return o[len(o)-1]
}

// suspendAndIssue runs a successful restart step and issues the restart.
func (h *harness) suspendAndIssue(owner string) {
	h.t.Helper()
	ticket, ev, err := h.g.BeforeRestart(context.Background(), owner, "reboot", time.Minute)
	if err != nil {
		h.t.Fatalf("BeforeRestart: %v", err)
	}
	if ev.Outcome != OutcomeSuspended {
		h.t.Fatalf("outcome = %q, want suspended", ev.Outcome)
	}
	ticket.Issued()
}

// ---- restart step: section B -------------------------------------------------

func TestNotInstalledGoesAhead(t *testing.T) {
	h := newHarness(t, &volume{st: Status{Installed: false}})
	ticket, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err != nil || ev.Outcome != OutcomeUnavailable {
		t.Fatalf("got (%v, %q), want go-ahead with unavailable", err, ev.Outcome)
	}
	ticket.Issued()
	if len(h.vol.suspends) != 0 || h.store.has(recordFile) {
		t.Fatal("a host without BitLocker must not be touched or recorded")
	}
}

func TestOffGoesAhead(t *testing.T) {
	h := newHarness(t, &volume{st: Status{Installed: true}})
	ticket, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err != nil || ev.Outcome != OutcomeNotProtected {
		t.Fatalf("got (%v, %q), want not_protected", err, ev.Outcome)
	}
	ticket.Issued()
	if len(h.vol.suspends) != 0 {
		t.Fatal("protection off must not be suspended")
	}
}

func TestNoPINProtectorGoesAhead(t *testing.T) {
	v := pinVolume()
	v.st.NeedsPIN = false
	h := newHarness(t, v)
	ticket, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err != nil || ev.Outcome != OutcomeNotNeeded {
		t.Fatalf("got (%v, %q), want not_needed", err, ev.Outcome)
	}
	ticket.Issued()
	if len(v.suspends) != 0 {
		t.Fatal("a TPM-only volume must not be suspended")
	}
}

func TestAlreadySuspendedByAnyoneGoesAhead(t *testing.T) {
	v := pinVolume()
	v.st.Suspended, v.st.Protected, v.st.Remaining = true, false, 1
	h := newHarness(t, v)
	ticket, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err != nil || ev.Outcome != OutcomeAlreadySuspended {
		t.Fatalf("got (%v, %q), want already_suspended", err, ev.Outcome)
	}
	ticket.Failed(context.Background())
	if len(v.suspends) != 0 || v.resumes != 0 {
		t.Fatalf("someone else's suspension must be left alone: suspends=%v resumes=%d", v.suspends, v.resumes)
	}
}

func TestGuardHeldGoesAhead(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.held = true
	ticket, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err != nil || ev.Outcome != OutcomeAlreadySuspended || !strings.Contains(ev.Error, "firmware") {
		t.Fatalf("got (%v, %+v), want go-ahead with a firmware note", err, ev)
	}
	ticket.Issued()
	if len(h.vol.suspends) != 0 {
		t.Fatal("the firmware guard's restart must not be suspended by us")
	}
}

func TestGuardUnreadableRefuses(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.heldErr = errors.New("bitlocker guard record is corrupt")
	_, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err == nil || ev.Outcome != OutcomeFailed {
		t.Fatalf("got (%v, %q), want a refusal", err, ev.Outcome)
	}
}

func TestSuspendWritesRecordBeforeCallAndConfirmsAfter(t *testing.T) {
	h := newHarness(t, pinVolume())
	var stateAtCall string
	h.vol.seenRecord = func() {
		rec, ok, err := h.g.loadRecord()
		if err != nil || !ok {
			t.Fatalf("record missing when Suspend ran: ok=%v err=%v", ok, err)
		}
		stateAtCall = rec.State
		if rec.Operation == "" {
			t.Fatal("the record must carry an operation id before the call")
		}
	}
	ticket, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", time.Minute)
	if err != nil {
		t.Fatalf("BeforeRestart: %v", err)
	}
	ticket.Issued()
	if stateAtCall != statePending {
		t.Fatalf("record state at call = %q, want pending", stateAtCall)
	}
	rec, _, _ := h.g.loadRecord()
	if rec.State != stateSuspended || rec.Owner != "cmd-1" {
		t.Fatalf("record after = %+v, want suspended owned by cmd-1", rec)
	}
	if len(h.vol.suspends) != 1 || h.vol.suspends[0] != RebootCount {
		t.Fatalf("suspends = %v, want one call with %d", h.vol.suspends, RebootCount)
	}
	if ev.Outcome != OutcomeSuspended || ev.Operation != rec.Operation || ev.Owner != "cmd-1" {
		t.Fatalf("event = %+v, want suspended with the record's operation id", ev)
	}
}

// #13259 review: without the record the agent could not prove the suspension
// is its own, so it must never call Suspend when the record cannot be saved.
func TestRecordSaveFailureRefusesWithoutSuspending(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.store.failWrites(recordFile, errors.New("disk full"))
	ticket, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", time.Minute)
	if err == nil || ticket != nil {
		t.Fatalf("err=%v ticket=%v: a record that cannot be saved must refuse the restart", err, ticket)
	}
	if len(h.vol.suspends) != 0 {
		t.Fatalf("suspends = %v, want no Suspend call", h.vol.suspends)
	}
	if ev.Outcome != OutcomeFailed || !strings.Contains(ev.Error, "record the suspension") {
		t.Fatalf("event = %+v, want failed naming the record", ev)
	}
}

// #13259 review: a panic inside a BitLocker call (go-ole) must become a
// refusal, not take the agent down.
func TestPanicInBitLockerCallRefuses(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.vol.onSuspend = func(context.Context, int) error { panic("VARIANT conversion") }
	ticket, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", time.Minute)
	if err == nil || ticket != nil || ev.Outcome != OutcomeFailed {
		t.Fatalf("err=%v ticket=%v ev=%+v: a panicking call must refuse the restart", err, ticket, ev)
	}
}

func TestSuspendErrorStatusOnRemovesRecordAndRefuses(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.vol.onSuspend = func(context.Context, int) error { return errors.New("DisableKeyProtectors returned 0x80310000") }
	_, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err == nil || ev.Outcome != OutcomeFailed {
		t.Fatalf("got (%v, %q), want refusal", err, ev.Outcome)
	}
	if h.store.has(recordFile) {
		t.Fatal("a suspend that did nothing must leave no record")
	}
}

func TestSuspendErrorButSuspendedIsRolledBack(t *testing.T) {
	v := pinVolume()
	v.onSuspend = func(context.Context, int) error {
		v.mu.Lock()
		v.st.Suspended, v.st.Protected, v.st.Remaining = true, false, 2
		v.mu.Unlock()
		return errors.New("late error after the change")
	}
	h := newHarness(t, v)
	_, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err == nil || ev.Outcome != OutcomeFailed {
		t.Fatalf("got (%v, %q), want refusal", err, ev.Outcome)
	}
	if v.resumes != 1 || v.st.Suspended {
		t.Fatalf("our own suspension must be rolled back: resumes=%d suspended=%v", v.resumes, v.st.Suspended)
	}
}

func TestVerifyReadFailedKeepsUnknownAndRefuses(t *testing.T) {
	v := pinVolume()
	v.onSuspend = func(context.Context, int) error {
		v.mu.Lock()
		v.st.Suspended, v.st.Protected, v.st.Remaining = true, false, 2
		v.statusErr = errors.New("WMI read failed")
		v.mu.Unlock()
		return nil
	}
	h := newHarness(t, v)
	_, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err == nil || ev.Outcome != OutcomeFailed {
		t.Fatalf("got (%v, %q), want refusal", err, ev.Outcome)
	}
	rec, ok, _ := h.g.loadRecord()
	if !ok || rec.State != stateUnknown {
		t.Fatalf("record = %+v ok=%v, want unknown", rec, ok)
	}
}

func TestSuspendTimeoutKeepsUnknownAndRefuses(t *testing.T) {
	v := pinVolume()
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	v.onSuspend = func(ctx context.Context, _ int) error {
		<-release // a WMI call that does not return within the step limit
		return nil
	}
	h := newHarness(t, v)
	h.g.stepTimeout = 20 * time.Millisecond
	_, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err == nil || ev.Outcome != OutcomeFailed {
		t.Fatalf("got (%v, %q), want refusal on timeout", err, ev.Outcome)
	}
	rec, ok, _ := h.g.loadRecord()
	if !ok || rec.State != stateUnknown {
		t.Fatalf("record = %+v ok=%v, want unknown (the call may still land)", rec, ok)
	}
}

func TestReadFailedOnProtectedVolumeRefuses(t *testing.T) {
	v := pinVolume()
	v.statusErr = errors.New("access denied")
	h := newHarness(t, v)
	_, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err == nil || ev.Outcome != OutcomeFailed {
		t.Fatalf("got (%v, %q), want refusal: an encrypted PC must not restart unsuspended on a failed read", err, ev.Outcome)
	}
	if len(v.suspends) != 0 {
		t.Fatal("nothing may be suspended on a failed read")
	}
}

func TestTicketFailedResumesOnlyOwnSuspension(t *testing.T) {
	h := newHarness(t, pinVolume())
	ticket, _, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err != nil {
		t.Fatal(err)
	}
	ticket.Failed(context.Background())
	if h.vol.resumes != 1 || h.vol.st.Suspended {
		t.Fatalf("a failed OS restart must roll back our suspension: resumes=%d", h.vol.resumes)
	}
	if h.store.has(recordFile) {
		t.Fatal("record must be closed after a verified rollback")
	}
}

func TestTicketIssuedThenSecondRestartSeesSuspendedAndGoesAhead(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	ticket, ev, err := h.g.BeforeRestart(context.Background(), "cmd-2", "schedule_reboot", 0)
	if err != nil || ev.Outcome != OutcomeAlreadySuspended {
		t.Fatalf("got (%v, %q), want already_suspended (no join)", err, ev.Outcome)
	}
	ticket.Failed(context.Background())
	if h.vol.resumes != 0 {
		t.Fatal("the second restart's failure must not roll back the first one's suspension")
	}
	rec, _, _ := h.g.loadRecord()
	if rec.Owner != "cmd-1" {
		t.Fatalf("owner = %q, want cmd-1 unchanged", rec.Owner)
	}
	if len(h.vol.suspends) != 1 {
		t.Fatalf("suspends = %v, want exactly one", h.vol.suspends)
	}
}

func TestSecondRestartWaitsForLock(t *testing.T) {
	h := newHarness(t, pinVolume())
	first, _, err := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan string, 1)
	go func() {
		ticket, ev, err := h.g.BeforeRestart(context.Background(), "cmd-2", "reboot", 0)
		if err == nil {
			ticket.Issued()
		}
		done <- ev.Outcome
	}()
	select {
	case o := <-done:
		t.Fatalf("second restart ran (%q) while the first held the lock", o)
	case <-time.After(30 * time.Millisecond):
	}
	first.Failed(context.Background()) // rolls back, releases the lock
	select {
	case o := <-done:
		if o != OutcomeSuspended {
			t.Fatalf("second restart outcome = %q, want a fresh suspension after the rollback", o)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("second restart never got the lock")
	}
}

func TestUnwiredDefaultRefuses(t *testing.T) {
	g := Default()
	_, ev, err := g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if err == nil || ev.Outcome != OutcomeFailed {
		t.Fatalf("got (%v, %q), want refusal from an unwired guard", err, ev.Outcome)
	}
}

// ---- unknown records, ownership and switch-back: section C --------------------

func TestUnknownWaitsGraceThenResumesOwnCount2(t *testing.T) {
	v := pinVolume()
	v.onSuspend = func(context.Context, int) error {
		v.mu.Lock()
		v.st.Suspended, v.st.Protected, v.st.Remaining = true, false, 2
		v.statusErr = errors.New("read failed")
		v.mu.Unlock()
		return nil
	}
	h := newHarness(t, v)
	_, _, _ = h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	v.mu.Lock()
	v.statusErr = nil
	v.mu.Unlock()

	h.advance(9 * time.Minute)
	h.g.Check(context.Background())
	if v.resumes != 0 {
		t.Fatal("an unknown record must wait the grace before acting")
	}
	h.advance(2 * time.Minute)
	h.g.Check(context.Background())
	if v.resumes != 1 || h.store.has(recordFile) {
		t.Fatalf("own count-2 suspension after a refused restart must be resumed: resumes=%d", v.resumes)
	}
	if h.lastOutcome() != OutcomeResumedNoRestart {
		t.Fatalf("last outcome = %q, want resumed_no_restart", h.lastOutcome())
	}
}

func TestUnknownReconcilesOnToClosed(t *testing.T) {
	v := pinVolume()
	release := make(chan struct{})
	v.onSuspend = func(context.Context, int) error { <-release; return nil }
	h := newHarness(t, v)
	h.g.stepTimeout = 10 * time.Millisecond
	_, _, _ = h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	close(release) // the call returns but the volume never changed
	h.advance(11 * time.Minute)
	h.g.Check(context.Background())
	if h.store.has(recordFile) || v.resumes != 0 {
		t.Fatalf("protection on: close without touching (resumes=%d)", v.resumes)
	}
}

func TestUnknownOtherwiseReleases(t *testing.T) {
	v := pinVolume()
	v.onSuspend = func(context.Context, int) error {
		v.mu.Lock()
		v.st.Suspended, v.st.Protected, v.st.Remaining = true, false, 1 // not our count
		v.statusErr = errors.New("read failed")
		v.mu.Unlock()
		return nil
	}
	h := newHarness(t, v)
	_, _, _ = h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	v.mu.Lock()
	v.statusErr = nil
	v.mu.Unlock()
	h.advance(11 * time.Minute)
	h.g.Check(context.Background())
	if v.resumes != 0 || h.store.has(recordFile) || h.lastOutcome() != OutcomeReleased {
		t.Fatalf("an unprovable suspension must be released untouched: resumes=%d last=%q", v.resumes, h.lastOutcome())
	}
}

func TestReadFailureKeepsRecord(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.statusErr = errors.New("read failed")
	h.advance(25 * time.Hour)
	h.g.Check(context.Background())
	if !h.store.has(recordFile) || h.vol.resumes != 0 {
		t.Fatal("a failed read must keep the record and retry, never release")
	}
	h.vol.statusErr = nil
	h.g.Check(context.Background())
	if h.vol.resumes != 1 {
		t.Fatal("once the read works again the deadline resume must happen")
	}
}

func TestBootSeqUnavailableDoesNotRelease(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.boot(h)
	h.bootOK = false
	h.advance(30 * time.Minute)
	h.g.Check(context.Background())
	if !h.store.has(recordFile) || h.lastOutcome() == OutcomeReleased {
		t.Fatalf("an unavailable boot number must not release (last=%q)", h.lastOutcome())
	}
	h.advance(24 * time.Hour)
	h.g.Check(context.Background())
	if h.vol.resumes != 1 || h.lastOutcome() != OutcomeResumedDeadline {
		t.Fatalf("the 24 h limit still applies: resumes=%d last=%q", h.vol.resumes, h.lastOutcome())
	}
}

func TestAfterRestartWaitsSettleAndPending(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.boot(h)
	h.g.Check(context.Background()) // first sight of the new boot
	h.advance(9 * time.Minute)
	h.g.Check(context.Background())
	if h.vol.resumes != 0 {
		t.Fatal("must wait for the PC to settle")
	}
	h.advance(2 * time.Minute)
	h.pending = true
	h.g.Check(context.Background())
	if h.vol.resumes != 0 {
		t.Fatal("must wait while a restart is pending")
	}
	h.pending = false
	h.g.Check(context.Background())
	if h.vol.resumes != 1 || h.lastOutcome() != OutcomeResumedAfterRestart {
		t.Fatalf("resumes=%d last=%q, want resumed_after_restart", h.vol.resumes, h.lastOutcome())
	}
}

func TestSecondBootIsWindowsResume(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.boot(h)
	h.vol.boot(h)
	h.g.Check(context.Background())
	if h.vol.resumes != 0 || h.store.has(recordFile) || h.lastOutcome() != OutcomeResumedByWindows {
		t.Fatalf("resumes=%d last=%q, want resumed_by_windows without a call", h.vol.resumes, h.lastOutcome())
	}
}

func TestAbortedCountdownResumes(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1") // grace 1 minute
	h.advance(15 * time.Minute)
	h.g.Check(context.Background())
	if h.vol.resumes != 0 {
		t.Fatal("not overdue yet (countdown + 15 minutes)")
	}
	h.advance(2 * time.Minute)
	h.g.Check(context.Background())
	if h.vol.resumes != 1 || h.lastOutcome() != OutcomeResumedNoRestart {
		t.Fatalf("resumes=%d last=%q, want resumed_no_restart", h.vol.resumes, h.lastOutcome())
	}
}

func TestDeadlineResumes(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.boot(h)
	h.pending = true // would otherwise wait forever
	h.advance(24*time.Hour + time.Minute)
	h.g.Check(context.Background())
	if h.vol.resumes != 1 || h.lastOutcome() != OutcomeResumedDeadline {
		t.Fatalf("resumes=%d last=%q, want resumed_deadline", h.vol.resumes, h.lastOutcome())
	}
}

func TestClockBackResumes(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.advance(5 * time.Minute)
	h.g.Check(context.Background())
	h.advance(-time.Hour)
	h.g.Check(context.Background())
	evs := h.g.PendingEvents(1000)
	last := evs[len(evs)-1]
	if h.vol.resumes != 1 || last.Outcome != OutcomeResumedDeadline || !strings.Contains(last.Error, "clock") {
		t.Fatalf("resumes=%d last=%+v, want an immediate resume on a clock set back", h.vol.resumes, last)
	}
}

func TestNoResumeInSafeMode(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.boot(h)
	h.safeMode = true
	h.g.Check(context.Background())
	h.advance(time.Hour)
	h.g.Check(context.Background())
	if h.vol.resumes != 0 {
		t.Fatal("no switch-back while in Safe Mode: the way back needs the remaining count")
	}
	h.advance(24 * time.Hour)
	h.g.Check(context.Background())
	if h.vol.resumes != 1 {
		t.Fatal("the 24 h limit still applies in Safe Mode")
	}
}

func TestCountMismatchReleasesWithoutTouching(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.mu.Lock()
	h.vol.st.Remaining = 1 // changed on the same boot: not ours any more
	h.vol.mu.Unlock()
	h.g.Check(context.Background())
	if h.vol.resumes != 0 || h.store.has(recordFile) || h.lastOutcome() != OutcomeReleased {
		t.Fatalf("resumes=%d last=%q, want released untouched", h.vol.resumes, h.lastOutcome())
	}
}

func TestGuardHeldLaterReleasesOwnRecord(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.held = true
	h.g.Check(context.Background())
	if h.vol.resumes != 0 || h.store.has(recordFile) || h.lastOutcome() != OutcomeReleased {
		t.Fatalf("resumes=%d last=%q, want released when the firmware guard holds a record", h.vol.resumes, h.lastOutcome())
	}
}

func TestResumeNotVerifiedKeepsRecord(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.onResume = func(context.Context) error { return nil } // reports success, changes nothing
	h.advance(25 * time.Hour)
	h.g.Check(context.Background())
	if !h.store.has(recordFile) || h.lastOutcome() != OutcomeResumeFailed {
		t.Fatalf("last=%q, want resume_failed with the record kept", h.lastOutcome())
	}
	n := len(h.outcomes())
	h.g.Check(context.Background())
	if len(h.outcomes()) != n {
		t.Fatal("the same resume failure must be reported once")
	}
}

// ---- persistence, events, uninstall -------------------------------------------

func TestRecordAndOutboxSurviveNewGuard(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.g = h.newGuard() // agent restarted
	if got := h.outcomes(); len(got) != 1 || got[0] != OutcomeSuspended {
		t.Fatalf("outbox after restart = %v, want [suspended]", got)
	}
	h.advance(17 * time.Minute)
	h.g.Check(context.Background())
	if h.vol.resumes != 1 {
		t.Fatal("the new guard must continue from the record on disk")
	}
}

func TestOutboxAcknowledgeOldestFirstNeverEvicts(t *testing.T) {
	h := newHarness(t, &volume{st: Status{Installed: true}})
	for i := range 250 {
		ticket, _, _ := h.g.BeforeRestart(context.Background(), fmt.Sprintf("cmd-%d", i), "reboot", 0)
		ticket.Issued()
	}
	all := h.g.PendingEvents(1000)
	if len(all) != 250 {
		t.Fatalf("pending = %d, want all 250 kept (never evicted)", len(all))
	}
	first := h.g.PendingEvents(20)
	if len(first) != 20 || first[0].Owner != "cmd-0" {
		t.Fatalf("batch = %d starting %q, want 20 oldest first", len(first), first[0].Owner)
	}
	ids := []string{first[0].ID, first[1].ID, "unknown-id"}
	h.g.Acknowledge(ids)
	next := h.g.PendingEvents(1)
	if next[0].Owner != "cmd-2" || len(h.g.PendingEvents(1000)) != 248 {
		t.Fatalf("after acknowledging two: next=%q left=%d", next[0].Owner, len(h.g.PendingEvents(1000)))
	}
}

func TestEventErrorIsTruncated(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.vol.statusErr = errors.New(strings.Repeat("x", 2000))
	_, ev, _ := h.g.BeforeRestart(context.Background(), "cmd-1", "reboot", 0)
	if len(ev.Error) > maxEventError {
		t.Fatalf("event error length %d, want <= %d", len(ev.Error), maxEventError)
	}
}

// bootBeforeCountDrops simulates the first minute after a restart as seen on
// a real Windows 11 VM (#12321 lab, 2026-12-04): the boot number has risen but
// Windows has not yet used one count. It lowers the count about a minute later.
func (v *volume) bootBeforeCountDrops(h *harness) { h.bootSeq++ }

// countDrops is Windows using the count for the boot that already happened.
func (v *volume) countDrops() {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.st.Suspended {
		v.st.Remaining--
		if v.st.Remaining <= 0 {
			v.st.Suspended, v.st.Protected, v.st.Remaining = false, true, 0
		}
	}
}

// Lab finding: the agent service checks seconds after boot, before Windows
// lowers the count. That must not read as someone else's suspension.
func TestCountNotYetLoweredAfterBootStaysOwned(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.bootBeforeCountDrops(h)
	h.g.Check(context.Background()) // agent start, count still 2
	if !h.store.has(recordFile) || h.lastOutcome() == OutcomeReleased {
		t.Fatalf("last=%q: a count Windows has not lowered yet must not release the suspension", h.lastOutcome())
	}
	h.advance(time.Minute)
	h.vol.countDrops()
	h.g.Check(context.Background())
	h.advance(10 * time.Minute)
	h.g.Check(context.Background())
	if h.vol.resumes != 1 || h.lastOutcome() != OutcomeResumedAfterRestart {
		t.Fatalf("resumes=%d last=%q, want resumed_after_restart", h.vol.resumes, h.lastOutcome())
	}
}

func TestSecondBootBeforeCountDropsWaitsForWindows(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.boot(h)
	h.g.Check(context.Background())
	h.vol.bootBeforeCountDrops(h) // second restart, count still 1
	h.g.Check(context.Background())
	if h.vol.resumes != 0 || !h.store.has(recordFile) {
		t.Fatalf("resumes=%d last=%q: wait for Windows to use the last count", h.vol.resumes, h.lastOutcome())
	}
	h.vol.countDrops() // Windows switches protection back on itself
	h.g.Check(context.Background())
	if h.vol.resumes != 0 || h.lastOutcome() != OutcomeResumedByWindows {
		t.Fatalf("resumes=%d last=%q, want resumed_by_windows", h.vol.resumes, h.lastOutcome())
	}
}

func TestThirdBootStillSuspendedReleases(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.bootBeforeCountDrops(h)
	h.vol.bootBeforeCountDrops(h)
	h.vol.bootBeforeCountDrops(h) // three boots and still suspended: not ours
	h.g.Check(context.Background())
	if h.vol.resumes != 0 || h.store.has(recordFile) || h.lastOutcome() != OutcomeReleased {
		t.Fatalf("resumes=%d last=%q, want released untouched", h.vol.resumes, h.lastOutcome())
	}
}

func TestBeforeUninstallRightAfterBootResumesOwn(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	h.vol.bootBeforeCountDrops(h)
	if err := h.g.BeforeUninstall(context.Background()); err != nil {
		t.Fatalf("BeforeUninstall: %v", err)
	}
	if h.vol.resumes != 1 || h.lastOutcome() != OutcomeResumedNoRestart {
		t.Fatalf("resumes=%d last=%q: own suspension must be resumed before uninstall", h.vol.resumes, h.lastOutcome())
	}
}

// #13259 review: once an uninstall has switched protection back on, an armed
// restart must not suspend again with no agent left to resume it.
func TestNoNewSuspensionOnceUninstallStarts(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.uninstall = true
	ticket, ev, err := h.g.BeforeRestart(context.Background(), "cmd-1", "schedule_reboot", time.Minute)
	if err == nil || ticket != nil || len(h.vol.suspends) != 0 {
		t.Fatalf("err=%v suspends=%v: no suspension may start during an uninstall", err, h.vol.suspends)
	}
	if ev.Outcome != OutcomeFailed || !strings.Contains(ev.Error, "uninstalled") {
		t.Fatalf("event = %+v, want failed naming the uninstall", ev)
	}
	h.uninstall = false // a failed hand-off clears the flag: suspensions work again
	h.suspendAndIssue("cmd-2")
}

func TestBeforeUninstallResumesOwn(t *testing.T) {
	h := newHarness(t, pinVolume())
	h.suspendAndIssue("cmd-1")
	if err := h.g.BeforeUninstall(context.Background()); err != nil {
		t.Fatalf("BeforeUninstall: %v", err)
	}
	if h.vol.resumes != 1 || h.store.has(recordFile) {
		t.Fatalf("own suspension must be resumed before uninstall: resumes=%d", h.vol.resumes)
	}

	other := pinVolume()
	other.st.Suspended, other.st.Protected, other.st.Remaining = true, false, 1
	h2 := newHarness(t, other)
	if err := h2.g.BeforeUninstall(context.Background()); err != nil {
		t.Fatalf("BeforeUninstall without a record: %v", err)
	}
	if other.resumes != 0 {
		t.Fatal("a suspension that is not ours must not be resumed on uninstall")
	}
}
