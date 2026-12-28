package patching

import (
	"strings"
	"sync"
	"testing"
	"time"
)

// #13812: a patch reboot restarted the machine in the middle of a file backup.
// These pin the backup gate in front of the OS invocation: wait for a running
// backup inside the schedule's deadline, then stop it (bounded), then reboot.

// fakeBackupGate is the backup helper as the reboot manager sees it.
type fakeBackupGate struct {
	mu        sync.Mutex
	busy      bool
	idleCalls int
	stops     int
}

func (g *fakeBackupGate) BackupIdle() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.idleCalls++
	return !g.busy
}

func (g *fakeBackupGate) StopBackupsForRestart() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.stops++
}

func (g *fakeBackupGate) setBusy(b bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.busy = b
}

func (g *fakeBackupGate) stopCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.stops
}

// set moves the shared fakeClock (reboot_manager_deferral_test.go) to t.
func (c *fakeClock) set(t time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = t
}

// fireLatest runs the most recently armed timer callback: the backup gate's
// next check. A real timer fires once; the fake keeps every callback.
func fireLatest(t *testing.T, timers *fakeTimers) {
	t.Helper()
	timers.mu.Lock()
	if len(timers.order) == 0 {
		timers.mu.Unlock()
		t.Fatal("no timer was armed")
	}
	d := timers.order[len(timers.order)-1]
	fns := timers.fns[d]
	timers.mu.Unlock()
	fns[len(fns)-1]()
}

func armedCount(timers *fakeTimers) int {
	timers.mu.Lock()
	defer timers.mu.Unlock()
	return len(timers.order)
}

const gateTestDelay = 15 * time.Minute

// newGateTestManager is newTestManager with a fake clock and a fake backup
// gate wired in.
func newGateTestManager(t *testing.T, busy bool) (*RebootManager, *fakeTimers, *[]notifyCall, *[]time.Duration, *fakeBackupGate, *fakeClock) {
	t.Helper()
	useTestGuard(t)
	rm, timers, notifications, osCalls := newTestManager(t, 3)
	clock := &fakeClock{t: time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)}
	rm.nowFn = clock.now
	gate := &fakeBackupGate{busy: busy}
	rm.SetBackupGate(gate)
	return rm, timers, notifications, osCalls, gate, clock
}

func scheduleDeferrable(t *testing.T, rm *RebootManager, clock *fakeClock, deadline time.Time) {
	t.Helper()
	opts := RebootOptions{Deferral: DeferralPolicy{Allowed: true, MaxDeferrals: 3, DeferralMinutes: 60}}
	if err := rm.ScheduleWithOptions(gateTestDelay, deadline, "Patch install", "patch_job", opts); err != nil {
		t.Fatalf("ScheduleWithOptions: %v", err)
	}
}

// reachOSInvoke walks the ladder to the OS invocation with the clock at that
// moment.
func reachOSInvoke(rm *RebootManager, timers *fakeTimers, clock *fakeClock, start time.Time) RebootPlan {
	plan := PlanReboot(gateTestDelay)
	clock.set(start.Add(plan.OSInvokeAt))
	runLadder(timers, plan)
	return plan
}

func TestBackupBusyDefersRebootAndReportsWaiting(t *testing.T) {
	rm, timers, notifications, osCalls, gate, clock := newGateTestManager(t, true)
	start := clock.now()
	deadline := start.Add(gateTestDelay + 3*time.Hour)
	scheduleDeferrable(t, rm, clock, deadline)
	plan := reachOSInvoke(rm, timers, clock, start)

	if len(*osCalls) != 0 {
		t.Fatal("the OS was told to reboot while a backup was running")
	}
	if gate.stopCount() != 0 {
		t.Fatal("the backup was stopped although the deadline leaves room to wait")
	}
	state := rm.State()
	if !state.RebootScheduled {
		t.Fatal("a reboot waiting for a backup must stay scheduled")
	}
	if !state.WaitingForBackup {
		t.Fatal("state does not say the reboot is waiting for a backup")
	}
	wantUntil := deadline.Add(-backupStopDrainWait - plan.OSGrace)
	if !state.BackupWaitUntil.Equal(wantUntil) {
		t.Fatalf("BackupWaitUntil = %v, want %v (deadline minus the stop budget and the OS grace)", state.BackupWaitUntil, wantUntil)
	}
	if !strings.HasPrefix(state.LastError, RebootWaitingForBackupReason) ||
		!strings.Contains(state.LastError, wantUntil.UTC().Format(time.RFC3339)) {
		t.Fatalf("LastError = %q, want the waiting-for-backup status with the time it stops waiting", state.LastError)
	}
	if !hasNotification(*notifications, backupWaitTitle) {
		t.Fatalf("the user was not told the restart waits for a backup: %+v", *notifications)
	}
	if len(rm.rebootHistory) != 0 {
		t.Fatal("a reboot waiting for a backup must not count against the circuit breaker")
	}

	// Still running a minute later: keep waiting, no second "delayed" notice.
	before := len(*notifications)
	clock.set(clock.now().Add(backupWaitRetryInterval))
	fireLatest(t, timers)
	if len(*osCalls) != 0 || gate.stopCount() != 0 {
		t.Fatalf("osCalls=%v stops=%d while still inside the wait", *osCalls, gate.stopCount())
	}
	if len(*notifications) != before {
		t.Fatal("the delayed notice repeated on every check")
	}

	// The backup finishes: the reboot goes ahead with no stop.
	gate.setBusy(false)
	clock.set(clock.now().Add(backupWaitRetryInterval))
	fireLatest(t, timers)
	if len(*osCalls) != 1 || (*osCalls)[0] != plan.OSGrace {
		t.Fatalf("osCalls = %v, want one call with grace %v", *osCalls, plan.OSGrace)
	}
	if gate.stopCount() != 0 {
		t.Fatal("a backup that finished by itself was stopped")
	}
	state = rm.State()
	if state.WaitingForBackup || state.LastError != "" {
		t.Fatalf("state after the reboot went ahead: waiting=%v lastError=%q", state.WaitingForBackup, state.LastError)
	}
	if last := (*notifications)[len(*notifications)-1]; last.title != backupResumeTitle {
		t.Fatalf("last notification = %+v, want the resume notice", last)
	}
}

func TestBackupBusyAtLimitStopsThenReboots(t *testing.T) {
	rm, timers, _, osCalls, gate, clock := newGateTestManager(t, true)
	start := clock.now()
	deadline := start.Add(gateTestDelay + time.Hour)
	scheduleDeferrable(t, rm, clock, deadline)
	plan := reachOSInvoke(rm, timers, clock, start)
	until := rm.State().BackupWaitUntil

	// The wait runs out.
	clock.set(until)
	fireLatest(t, timers)
	if gate.stopCount() != 1 {
		t.Fatalf("stops = %d, want one backup_stop at the limit", gate.stopCount())
	}
	if len(*osCalls) != 0 {
		t.Fatal("rebooted before the backup had a chance to stop")
	}
	if got := rm.State().LastError; !strings.HasPrefix(got, RebootStoppingBackupReason) {
		t.Fatalf("LastError = %q, want the stopping-backup status", got)
	}

	// The helper drains.
	gate.setBusy(false)
	clock.set(clock.now().Add(backupStopPollInterval))
	fireLatest(t, timers)
	if len(*osCalls) != 1 || (*osCalls)[0] != plan.OSGrace {
		t.Fatalf("osCalls = %v, want one call after the backup stopped", *osCalls)
	}
	if gate.stopCount() != 1 {
		t.Fatalf("stops = %d, want exactly one", gate.stopCount())
	}
	if !rm.State().Deadline.Equal(deadline) {
		t.Fatal("the deadline moved")
	}
}

func TestBackupThatNeverDrainsRebootsAfterTheBoundedWait(t *testing.T) {
	rm, timers, _, osCalls, gate, clock := newGateTestManager(t, true)
	start := clock.now()
	scheduleDeferrable(t, rm, clock, start.Add(gateTestDelay+time.Hour))
	reachOSInvoke(rm, timers, clock, start)
	stopAt := rm.State().BackupWaitUntil
	clock.set(stopAt)
	fireLatest(t, timers)
	if gate.stopCount() != 1 {
		t.Fatalf("stops = %d, want 1", gate.stopCount())
	}

	// Poll until just short of the bound: no reboot, no second stop.
	for clock.now().Add(backupStopPollInterval).Before(stopAt.Add(backupStopDrainWait)) {
		clock.set(clock.now().Add(backupStopPollInterval))
		fireLatest(t, timers)
		if len(*osCalls) != 0 {
			t.Fatalf("rebooted at %v, before the drain bound", clock.now().Sub(stopAt))
		}
	}
	if gate.stopCount() != 1 {
		t.Fatalf("stops = %d, the stop must be sent once, not on every poll", gate.stopCount())
	}

	clock.set(stopAt.Add(backupStopDrainWait))
	armed := armedCount(timers)
	fireLatest(t, timers)
	if len(*osCalls) != 1 {
		t.Fatalf("osCalls = %v, want the reboot once the bounded wait ran out", *osCalls)
	}
	if armedCount(timers) != armed {
		t.Fatal("another check was armed after the bound: the wait is not bounded")
	}
	if backupStopDrainWait > 20*time.Second {
		t.Fatalf("backupStopDrainWait = %v, must stay within the helper's backupStopDrainTimeout", backupStopDrainWait)
	}
}

func TestBackupIdleRebootsAtOnce(t *testing.T) {
	rm, timers, notifications, osCalls, gate, clock := newGateTestManager(t, false)
	start := clock.now()
	scheduleDeferrable(t, rm, clock, start.Add(gateTestDelay+3*time.Hour))
	armedBefore := armedCount(timers)
	plan := reachOSInvoke(rm, timers, clock, start)

	if len(*osCalls) != 1 || (*osCalls)[0] != plan.OSGrace {
		t.Fatalf("osCalls = %v, want one call with grace %v", *osCalls, plan.OSGrace)
	}
	if gate.idleCalls == 0 {
		t.Fatal("the backup helper was never asked whether it is busy")
	}
	if gate.stopCount() != 0 {
		t.Fatal("an idle backup helper was sent a stop")
	}
	if armedCount(timers) != armedBefore {
		t.Fatal("an idle helper armed a backup wait")
	}
	if got := len(*notifications); got != len(plan.Notifications) {
		t.Fatalf("notifications = %d, want exactly the plan's %d", got, len(plan.Notifications))
	}
	if st := rm.State(); st.WaitingForBackup || st.LastError != "" {
		t.Fatalf("state: waiting=%v lastError=%q", st.WaitingForBackup, st.LastError)
	}
}

// A schedule with no deferral keeps its meaning: no wait, even with a deadline
// far off. Only the bounded stop stands between it and the reboot.
func TestNoDeferralPolicyStopsTheBackupThenReboots(t *testing.T) {
	rm, timers, notifications, osCalls, gate, clock := newGateTestManager(t, true)
	start := clock.now()
	if err := rm.Schedule(gateTestDelay, start.Add(gateTestDelay+3*time.Hour), "Patch install", "patch_job"); err != nil {
		t.Fatalf("Schedule: %v", err)
	}
	reachOSInvoke(rm, timers, clock, start)

	if gate.stopCount() != 1 {
		t.Fatalf("stops = %d, want the backup stopped at once", gate.stopCount())
	}
	if rm.State().WaitingForBackup {
		t.Fatal("a schedule with no deferral waited for the backup")
	}
	if hasNotification(*notifications, backupWaitTitle) {
		t.Fatal("a schedule with no deferral told the user it waits")
	}
	if len(*osCalls) != 0 {
		t.Fatal("rebooted before the stop had a chance to drain")
	}

	gate.setBusy(false)
	clock.set(clock.now().Add(backupStopPollInterval))
	fireLatest(t, timers)
	if len(*osCalls) != 1 {
		t.Fatalf("osCalls = %v, want the reboot once the backup stopped", *osCalls)
	}
}

// A deadline already too close for any wait (the default, when the API sends
// none) stops the backup at once too.
func TestDeadlineTooCloseStopsTheBackupAtOnce(t *testing.T) {
	rm, timers, _, _, gate, clock := newGateTestManager(t, true)
	start := clock.now()
	scheduleDeferrable(t, rm, clock, start.Add(gateTestDelay))
	reachOSInvoke(rm, timers, clock, start)
	if gate.stopCount() != 1 {
		t.Fatalf("stops = %d, want 1", gate.stopCount())
	}
	if rm.State().WaitingForBackup {
		t.Fatal("waited past the deadline")
	}
}

func TestCancelWhileWaitingForBackupCallsTheRebootOff(t *testing.T) {
	rm, timers, _, osCalls, gate, clock := newGateTestManager(t, true)
	start := clock.now()
	scheduleDeferrable(t, rm, clock, start.Add(gateTestDelay+3*time.Hour))
	reachOSInvoke(rm, timers, clock, start)

	if err := rm.Cancel(); err != nil {
		t.Fatalf("Cancel while waiting for a backup: %v", err)
	}
	if st := rm.State(); st.WaitingForBackup || st.LastError != "" {
		t.Fatalf("a cancelled reboot still reports waiting: %+v", st)
	}
	gate.setBusy(false)
	clock.set(clock.now().Add(backupWaitRetryInterval))
	fireLatest(t, timers)
	if len(*osCalls) != 0 {
		t.Fatal("a cancelled reboot fired from its backup wait")
	}
}

// A hold schedule must still begin inside its window: the wait ends early
// enough for the stop and the OS grace, so the reboot is not dropped as held
// after the backup was already stopped for it.
func TestHoldScheduleStopsTheBackupInsideTheWindow(t *testing.T) {
	rm, timers, _, osCalls, gate, clock := newGateTestManager(t, true)
	start := clock.now()
	opts := RebootOptions{
		Deferral:       DeferralPolicy{Allowed: true, MaxDeferrals: 3, DeferralMinutes: 60},
		DeadlineAction: DeadlineActionHold,
	}
	if err := rm.ScheduleWithOptions(gateTestDelay, start.Add(gateTestDelay+time.Hour), "Vendor update", "maintenance_window", opts); err != nil {
		t.Fatalf("ScheduleWithOptions: %v", err)
	}
	reachOSInvoke(rm, timers, clock, start)
	clock.set(rm.State().BackupWaitUntil)
	fireLatest(t, timers)
	clock.set(clock.now().Add(backupStopDrainWait))
	fireLatest(t, timers)
	if gate.stopCount() != 1 || len(*osCalls) != 1 {
		t.Fatalf("stops=%d osCalls=%v, want the backup stopped and the reboot inside the window", gate.stopCount(), *osCalls)
	}
	if rm.State().Held {
		t.Fatal("the reboot was dropped as held after its backup was stopped")
	}
}

// A restart the circuit breaker is about to block must not stop a backup for
// nothing.
func TestCircuitBreakerBlockedRestartLeavesTheBackupAlone(t *testing.T) {
	rm, timers, _, osCalls, gate, clock := newGateTestManager(t, true)
	start := clock.now()
	rm.rebootHistory = []time.Time{start.Add(-3 * time.Hour), start.Add(-2 * time.Hour), start.Add(-time.Hour)}
	if err := rm.Schedule(gateTestDelay, start.Add(gateTestDelay), "Patch install", "patch_job"); err != nil {
		t.Fatalf("Schedule: %v", err)
	}
	reachOSInvoke(rm, timers, clock, start)
	if gate.stopCount() != 0 {
		t.Fatal("a backup was stopped for a restart the circuit breaker blocks")
	}
	if len(*osCalls) != 0 {
		t.Fatal("the circuit breaker did not block the restart")
	}
	if got := rm.State().LastError; !strings.Contains(got, "circuit breaker") {
		t.Fatalf("LastError = %q, want the circuit-breaker block", got)
	}
}

// reachBackupStop walks a deferrable schedule to the moment its backup wait
// runs out and the stop is sent.
func reachBackupStop(t *testing.T, rm *RebootManager, timers *fakeTimers, clock *fakeClock, gate *fakeBackupGate) {
	t.Helper()
	start := clock.now()
	scheduleDeferrable(t, rm, clock, start.Add(gateTestDelay+time.Hour))
	reachOSInvoke(rm, timers, clock, start)
	clock.set(rm.State().BackupWaitUntil)
	fireLatest(t, timers)
	if gate.stopCount() != 1 {
		t.Fatalf("stops = %d, want 1", gate.stopCount())
	}
}

// A cancel after the backup was stopped calls the restart off: the drain
// poll it orphaned must not reboot or stop again.
func TestCancelDuringTheDrainCallsTheRebootOff(t *testing.T) {
	rm, timers, _, osCalls, gate, clock := newGateTestManager(t, true)
	reachBackupStop(t, rm, timers, clock, gate)
	if err := rm.Cancel(); err != nil {
		t.Fatalf("Cancel during the drain: %v", err)
	}
	gate.setBusy(false)
	clock.set(clock.now().Add(backupStopDrainWait))
	fireLatest(t, timers)
	if len(*osCalls) != 0 || gate.stopCount() != 1 {
		t.Fatalf("osCalls=%v stops=%d after a cancel during the drain", *osCalls, gate.stopCount())
	}
	if st := rm.State(); st.LastError != "" || st.WaitingForBackup {
		t.Fatalf("a cancelled restart still reports the backup stop: %+v", st)
	}
}

// Agent shutdown during the drain: the orphaned poll does nothing.
func TestStopDuringTheDrainDoesNotReboot(t *testing.T) {
	rm, timers, _, osCalls, gate, clock := newGateTestManager(t, true)
	reachBackupStop(t, rm, timers, clock, gate)
	rm.Stop()
	clock.set(clock.now().Add(backupStopDrainWait))
	armed := armedCount(timers)
	fireLatest(t, timers)
	if len(*osCalls) != 0 || gate.stopCount() != 1 || armedCount(timers) != armed {
		t.Fatalf("osCalls=%v stops=%d armed=%d->%d after Stop", *osCalls, gate.stopCount(), armed, armedCount(timers))
	}
}

// A postponement during the wait is a fresh schedule: its own ladder, and the
// backup asked again when it is due, with no state left from the first.
func TestPostponeDuringTheWaitStartsFresh(t *testing.T) {
	rm, timers, notifications, osCalls, gate, clock := newGateTestManager(t, true)
	rm.deferralLedger = func() string { return t.TempDir() + "/ledger.json" }
	start := clock.now()
	scheduleDeferrable(t, rm, clock, start.Add(gateTestDelay+3*time.Hour))
	reachOSInvoke(rm, timers, clock, start)
	if !rm.State().WaitingForBackup {
		t.Fatal("precondition: not waiting for the backup")
	}

	delay, err := rm.Defer()
	if err != nil {
		t.Fatalf("Defer during the wait: %v", err)
	}
	st := rm.State()
	if st.WaitingForBackup || st.LastError != "" || !st.BackupWaitUntil.IsZero() {
		t.Fatalf("the postponed schedule kept the old wait: %+v", st)
	}

	// The backup has ended by the new time: the restart goes ahead with no
	// stop and no resume notice from the old wait.
	gate.setBusy(false)
	before := len(*notifications)
	plan := PlanReboot(delay)
	clock.set(clock.now().Add(plan.OSInvokeAt))
	timers.mu.Lock()
	fns := timers.fns[plan.OSInvokeAt]
	timers.mu.Unlock()
	fns[len(fns)-1]()
	if len(*osCalls) != 1 || gate.stopCount() != 0 {
		t.Fatalf("osCalls=%v stops=%d after the postponed restart came due", *osCalls, gate.stopCount())
	}
	for _, n := range (*notifications)[before:] {
		if n.title == backupResumeTitle {
			t.Fatal("the postponed schedule sent the old wait's resume notice")
		}
	}
}

// The maximum deferral bounds the wait when it is tighter than the deadline.
func TestBackupWaitIsCappedByTheMaximumDeferral(t *testing.T) {
	rm, timers, _, _, _, clock := newGateTestManager(t, true)
	start := clock.now()
	opts := RebootOptions{Deferral: DeferralPolicy{Allowed: true, MaxDeferrals: 1, DeferralMinutes: 10}}
	if err := rm.ScheduleWithOptions(gateTestDelay, start.Add(gateTestDelay+2*time.Hour), "Patch install", "patch_job", opts); err != nil {
		t.Fatalf("ScheduleWithOptions: %v", err)
	}
	plan := reachOSInvoke(rm, timers, clock, start)
	want := start.Add(gateTestDelay + 10*time.Minute - backupStopDrainWait - plan.OSGrace)
	if got := rm.State().BackupWaitUntil; !got.Equal(want) {
		t.Fatalf("BackupWaitUntil = %v, want %v (scheduled time + 1 x 10m, less the stop budget and grace)", got, want)
	}
}
