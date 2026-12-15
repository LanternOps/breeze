package patching

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/restartsuspend"
)

// ---- a real restartsuspend guard over a scripted volume ----------------------

type blVolume struct {
	mu        sync.Mutex
	st        restartsuspend.Status
	statusErr error
	suspends  int
	resumes   int
	events    *[]string
}

func (v *blVolume) Status(context.Context) (restartsuspend.Status, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.st, v.statusErr
}

func (v *blVolume) Suspend(_ context.Context, count int) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.suspends++
	if v.events != nil {
		*v.events = append(*v.events, "suspend")
	}
	v.st.Suspended, v.st.Protected, v.st.Remaining = true, false, count
	return nil
}

func (v *blVolume) Resume(context.Context) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.resumes++
	v.st.Suspended, v.st.Protected, v.st.Remaining = false, true, 0
	return nil
}

type blFiles struct {
	mu    sync.Mutex
	files map[string][]byte
}

func (s *blFiles) ReadFile(name string) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, ok := s.files[name]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return b, nil
}
func (s *blFiles) WriteFile(name string, data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.files[name] = append([]byte(nil), data...)
	return nil
}
func (s *blFiles) Remove(name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.files, name)
	return nil
}

func blGuard(v *blVolume) *restartsuspend.Guard {
	n := 0
	return restartsuspend.New(restartsuspend.Deps{
		Volume:        v,
		Store:         &blFiles{files: map[string][]byte{}},
		Now:           time.Now,
		BootSeq:       func() (uint64, bool) { return 3, true },
		RebootPending: func() (bool, error) { return false, nil },
		GuardHeld:     func() (bool, error) { return false, nil },
		InSafeMode:    func() bool { return false },
		NewID:         func() string { n++; return fmt.Sprintf("id-%d", n) },
	})
}

func pinVolumeFake() *blVolume {
	return &blVolume{st: restartsuspend.Status{Installed: true, Protected: true, NeedsPIN: true}}
}

func suspendOpts(owner string) RebootOptions {
	return RebootOptions{SuspendBitLocker: true, SuspendOwner: owner}
}

// fire runs the OS-restart step of the current schedule directly.
func fire(rm *RebootManager) {
	rm.mu.Lock()
	gen := rm.generation
	rm.mu.Unlock()
	rm.runOSReboot(gen, time.Minute)
}

// ---- runOSReboot ---------------------------------------------------------------

func TestScheduledRestartSuspendsJustBeforeOSRestart(t *testing.T) {
	rm, _, _, osCalls := newTestManager(t, 3)
	var order []string
	v := pinVolumeFake()
	v.events = &order
	g := blGuard(v)
	var owners []string
	rm.beforeRestart = func(ctx context.Context, owner, source string, grace time.Duration) (*restartsuspend.Ticket, restartsuspend.Event, error) {
		owners = append(owners, owner+"/"+source)
		return g.BeforeRestart(ctx, owner, source, grace)
	}
	exec := rm.execOSReboot
	rm.execOSReboot = func(grace time.Duration) error { order = append(order, "os"); return exec(grace) }

	if err := rm.ScheduleWithOptions(10*time.Minute, time.Time{}, "Patch", "patch_job", suspendOpts("cmd-7")); err != nil {
		t.Fatal(err)
	}
	if v.suspends != 0 {
		t.Fatal("nothing may be suspended when the restart is only scheduled")
	}
	fire(rm)
	if strings.Join(order, ",") != "suspend,os" || len(*osCalls) != 1 {
		t.Fatalf("order = %v osCalls=%v, want suspend then the OS restart", order, *osCalls)
	}
	if len(owners) != 1 || owners[0] != "cmd-7/schedule_reboot" {
		t.Fatalf("step owners = %v, want cmd-7/schedule_reboot", owners)
	}
}

func TestScheduledRestartWithoutOptionSkipsStep(t *testing.T) {
	rm, _, _, osCalls := newTestManager(t, 3)
	rm.beforeRestart = func(context.Context, string, string, time.Duration) (*restartsuspend.Ticket, restartsuspend.Event, error) {
		t.Fatal("the step must not run for a schedule that did not ask")
		return nil, restartsuspend.Event{}, nil
	}
	if err := rm.Schedule(10*time.Minute, time.Time{}, "Patch", "patch_job"); err != nil {
		t.Fatal(err)
	}
	fire(rm)
	if len(*osCalls) != 1 {
		t.Fatalf("osCalls = %v, want one", *osCalls)
	}
}

func TestRefusedSuspendDoesNotRestart(t *testing.T) {
	rm, _, _, osCalls := newTestManager(t, 3)
	v := pinVolumeFake()
	v.statusErr = errors.New("access denied")
	rm.beforeRestart = blGuard(v).BeforeRestart
	if err := rm.ScheduleWithOptions(10*time.Minute, time.Time{}, "Patch", "patch_job", suspendOpts("cmd-7")); err != nil {
		t.Fatal(err)
	}
	fire(rm)
	st := rm.State()
	if len(*osCalls) != 0 || st.RebootScheduled || !strings.HasPrefix(st.LastError, "restart refused: BitLocker could not be suspended") {
		t.Fatalf("osCalls=%v state=%+v, want a refusal with no OS restart", *osCalls, st)
	}
	if len(rm.rebootHistory) != 0 {
		t.Fatalf("a refusal must not count as a restart attempt: history=%v", rm.rebootHistory)
	}
}

func TestRefusedSuspendsAreNotCircuitBreakerAttempts(t *testing.T) {
	rm, _, _, osCalls := newTestManager(t, 3)
	v := pinVolumeFake()
	v.statusErr = errors.New("access denied")
	rm.beforeRestart = blGuard(v).BeforeRestart
	for range 3 {
		if err := rm.ScheduleWithOptions(10*time.Minute, time.Time{}, "Patch", "patch_job", suspendOpts("cmd-7")); err != nil {
			t.Fatal(err)
		}
		fire(rm)
	}
	if err := rm.Schedule(10*time.Minute, time.Time{}, "Patch", "patch_job"); err != nil {
		t.Fatal(err)
	}
	fire(rm)
	if len(*osCalls) != 1 || strings.Contains(rm.State().LastError, "circuit breaker") {
		t.Fatalf("osCalls=%v lastError=%q, want the ordinary restart to go through", *osCalls, rm.State().LastError)
	}
}

func TestOSRestartFailureAfterSuspendRollsBack(t *testing.T) {
	rm, _, _, _ := newTestManager(t, 3)
	v := pinVolumeFake()
	rm.beforeRestart = blGuard(v).BeforeRestart
	rm.execOSReboot = func(time.Duration) error { return errors.New("shutdown.exe failed") }
	if err := rm.ScheduleWithOptions(10*time.Minute, time.Time{}, "Patch", "patch_job", suspendOpts("cmd-7")); err != nil {
		t.Fatal(err)
	}
	fire(rm)
	if v.suspends != 1 || v.resumes != 1 {
		t.Fatalf("suspends=%d resumes=%d, want the suspension rolled back", v.suspends, v.resumes)
	}
}

func TestCancelDuringStepRollsBack(t *testing.T) {
	rm, _, _, osCalls := newTestManager(t, 3)
	v := pinVolumeFake()
	g := blGuard(v)
	rm.beforeRestart = func(ctx context.Context, owner, source string, grace time.Duration) (*restartsuspend.Ticket, restartsuspend.Event, error) {
		ticket, ev, err := g.BeforeRestart(ctx, owner, source, grace)
		if cerr := rm.Cancel(); cerr != nil {
			t.Errorf("Cancel: %v", cerr)
		}
		return ticket, ev, err
	}
	if err := rm.ScheduleWithOptions(10*time.Minute, time.Time{}, "Patch", "patch_job", suspendOpts("cmd-7")); err != nil {
		t.Fatal(err)
	}
	fire(rm)
	if len(*osCalls) != 0 || v.resumes != 1 {
		t.Fatalf("osCalls=%v resumes=%d, want no restart and a rollback", *osCalls, v.resumes)
	}
}

// Review finding (Strix, PR #13259): a refusal from a step whose schedule was
// replaced while the step ran must not clear the replacement. Otherwise the
// state says nothing is scheduled while the new timer still restarts the PC.
func TestRefusalAfterReplacementKeepsTheNewSchedule(t *testing.T) {
	rm, _, _, osCalls := newTestManager(t, 3)
	rm.beforeRestart = func(context.Context, string, string, time.Duration) (*restartsuspend.Ticket, restartsuspend.Event, error) {
		if err := rm.Cancel(); err != nil {
			t.Errorf("Cancel: %v", err)
		}
		if err := rm.Schedule(30*time.Minute, time.Time{}, "Patch again", "patch_job"); err != nil {
			t.Errorf("Schedule: %v", err)
		}
		return nil, restartsuspend.Event{}, errors.New("BitLocker could not be suspended: access denied")
	}
	if err := rm.ScheduleWithOptions(10*time.Minute, time.Time{}, "Patch", "patch_job", suspendOpts("cmd-7")); err != nil {
		t.Fatal(err)
	}
	fire(rm) // the first schedule's restart step: replaced meanwhile, then refused
	st := rm.State()
	if !st.RebootScheduled || strings.HasPrefix(st.LastError, "restart refused") {
		t.Fatalf("state=%+v: the replacement schedule must survive the old step's refusal", st)
	}
	rm.beforeRestart = nil
	fire(rm) // the replacement's own restart
	if len(*osCalls) != 1 {
		t.Fatalf("osCalls=%v, want the replacement schedule to restart once", *osCalls)
	}
}

func TestMaintenanceDeadlinePassingDuringStepRollsBack(t *testing.T) {
	rm, _, _, osCalls := newTestManager(t, 3)
	clock := &fakeClock{t: time.Now()}
	rm.nowFn = clock.now
	v := pinVolumeFake()
	g := blGuard(v)
	rm.beforeRestart = func(ctx context.Context, owner, source string, grace time.Duration) (*restartsuspend.Ticket, restartsuspend.Event, error) {
		ticket, ev, err := g.BeforeRestart(ctx, owner, source, grace)
		clock.advance(3 * time.Hour) // the PowerShell-free step was slow; the window closed
		return ticket, ev, err
	}
	deadline := clock.now().Add(30 * time.Minute)
	opts := suspendOpts("cmd-7")
	opts.DeadlineAction = DeadlineActionHold
	if err := rm.ScheduleWithOptions(10*time.Minute, deadline, "Vendor", "oem_updates", opts); err != nil {
		t.Fatal(err)
	}
	fire(rm)
	if len(*osCalls) != 0 || v.resumes != 1 {
		t.Fatalf("osCalls=%v resumes=%d, want the hold honoured and the suspension rolled back", *osCalls, v.resumes)
	}
}

// ---- options survive postpone, Restart now and an agent restart ----------------

func TestPostponeKeepsSuspendOption(t *testing.T) {
	g := newRestoreRig(t)
	a := g.manager()
	opts := allowDeferral(3, 25)
	opts.SuspendBitLocker, opts.SuspendOwner = true, "cmd-7"
	if err := a.rm.ScheduleWithOptions(30*time.Minute, g.clock.now().Add(4*time.Hour), "Patch", "patch_job", opts); err != nil {
		t.Fatal(err)
	}
	if _, err := a.rm.Defer(); err != nil {
		t.Fatalf("Defer: %v", err)
	}
	if !a.rm.suspendBitLocker || a.rm.suspendOwner != "cmd-7" {
		t.Fatalf("after a postponement: suspend=%v owner=%q", a.rm.suspendBitLocker, a.rm.suspendOwner)
	}
}

func TestRestartNowKeepsSuspendOption(t *testing.T) {
	g := newRestoreRig(t)
	a := g.manager()
	if err := a.rm.ScheduleWithOptions(time.Hour, g.clock.now().Add(2*time.Hour), "Patch", "patch_job", suspendOpts("cmd-7")); err != nil {
		t.Fatal(err)
	}
	if err := a.rm.UserRestartNow(a.rm.currentCampaign(), "native"); err != nil {
		t.Fatalf("UserRestartNow: %v", err)
	}
	if !a.rm.suspendBitLocker || a.rm.suspendOwner != "cmd-7" {
		t.Fatalf("after Restart now: suspend=%v owner=%q", a.rm.suspendBitLocker, a.rm.suspendOwner)
	}
}

func TestRestoredScheduleKeepsSuspendChoice(t *testing.T) {
	g := newRestoreRig(t)
	a := g.manager()
	opts := allowDeferral(3, 25)
	opts.SuspendBitLocker, opts.SuspendOwner = true, "cmd-7"
	if err := a.rm.ScheduleWithOptions(30*time.Minute, g.clock.now().Add(4*time.Hour), "Patch", "patch_job", opts); err != nil {
		t.Fatal(err)
	}
	if _, err := a.rm.Defer(); err != nil {
		t.Fatalf("Defer: %v", err)
	}
	stopAgent(a)
	b := g.manager()
	if !b.rm.RestorePendingReboot() {
		t.Fatal("not restored")
	}
	if !b.rm.suspendBitLocker || b.rm.suspendOwner != "cmd-7" {
		t.Fatalf("after restore: suspend=%v owner=%q", b.rm.suspendBitLocker, b.rm.suspendOwner)
	}
}

func TestSuspendRecordIsVersion2AndOthersStayVersion1(t *testing.T) {
	read := func(path string) (int, bool) {
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read ledger: %v", err)
		}
		var l struct {
			Pending *struct {
				Version          int  `json:"version"`
				SuspendBitLocker bool `json:"suspendBitLocker"`
			} `json:"pending"`
		}
		if err := json.Unmarshal(b, &l); err != nil || l.Pending == nil {
			t.Fatalf("ledger: %v %s", err, b)
		}
		return l.Pending.Version, l.Pending.SuspendBitLocker
	}

	g := newRestoreRig(t)
	a := g.manager()
	if err := a.rm.ScheduleWithOptions(30*time.Minute, g.clock.now().Add(time.Hour), "Patch", "patch_job", suspendOpts("cmd-7")); err != nil {
		t.Fatal(err)
	}
	if v, s := read(g.ledger); v != 2 || !s {
		t.Fatalf("suspending schedule: version=%d suspend=%v, want 2/true (older agents must reject it)", v, s)
	}
	if err := a.rm.Schedule(30*time.Minute, g.clock.now().Add(time.Hour), "Patch", "patch_job"); err != nil {
		t.Fatal(err)
	}
	if v, s := read(g.ledger); v != 1 || s {
		t.Fatalf("ordinary schedule: version=%d suspend=%v, want 1/false (older agents keep restoring it)", v, s)
	}
}

// #13259 review: only a version-2 record carries the BitLocker request. A
// version-1 record that has the field (hand-edited, or written by some other
// build) restores with suspension off.
func TestVersion1RecordWithTheFieldRestoresWithoutSuspend(t *testing.T) {
	now := time.Now()
	ledger := DeferralLedger{Deadline: now.Add(time.Hour)}
	base := PendingRebootRecord{Campaign: uint64(now.UnixMilli()), ScheduledAt: now.Add(30 * time.Minute),
		FirstDueAt: now.Add(30 * time.Minute), Reason: "Patch", Source: "patch_job",
		Enrollment: "enrollment-digest", WriterVersion: "0.132.0", WriterStart: "start-token",
		SuspendBitLocker: true, SuspendOwner: "cmd-7"}

	v1 := base
	v1.Version = pendingRecordVersion
	opts, err := v1.restoreOptions(ledger, now)
	if err != nil {
		t.Fatalf("restore v1: %v", err)
	}
	if opts.SuspendBitLocker {
		t.Fatal("a version-1 record must restore with the BitLocker request off")
	}

	v2 := base
	v2.Version = pendingRecordVersionSuspend
	opts, err = v2.restoreOptions(ledger, now)
	if err != nil || !opts.SuspendBitLocker || opts.SuspendOwner != "cmd-7" {
		t.Fatalf("restore v2: opts=%+v err=%v, want the request kept", opts, err)
	}
}

func TestRestoreRefusesAnUnknownRecordVersion(t *testing.T) {
	rec := &PendingRebootRecord{Version: 3}
	if _, err := rec.restoreOptions(DeferralLedger{}, time.Now()); err == nil {
		t.Fatal("a record version this agent does not know must not restore")
	}
}
