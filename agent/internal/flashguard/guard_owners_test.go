package flashguard

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/procident"
)

// fakeProcs answers liveness for made-up process refs.
type fakeProcs struct {
	mu    sync.Mutex
	self  procident.Ref
	alive map[int32]bool
	err   map[int32]error
}

func newFakeProcs(selfPID int32) *fakeProcs {
	return &fakeProcs{self: procident.Ref{PID: selfPID, CreatedMs: 1}, alive: map[int32]bool{selfPID: true}, err: map[int32]error{}}
}

func (p *fakeProcs) Self() (procident.Ref, error) { return p.self, nil }

func (p *fakeProcs) Alive(r procident.Ref) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.err[r.PID]; err != nil {
		return true, err
	}
	return p.alive[r.PID], nil
}

func (p *fakeProcs) set(pid int32, alive bool) {
	p.mu.Lock()
	p.alive[pid] = alive
	p.mu.Unlock()
}

// fakeUptime is a boot counter: a restart sets it back. bootID is "" (unknown)
// unless a test sets it.
type fakeUptime struct {
	mu     sync.Mutex
	d      time.Duration
	bootID string
}

func (u *fakeUptime) get() (time.Duration, error) { u.mu.Lock(); defer u.mu.Unlock(); return u.d, nil }
func (u *fakeUptime) set(d time.Duration)         { u.mu.Lock(); u.d = d; u.mu.Unlock() }
func (u *fakeUptime) boot() string                { u.mu.Lock(); defer u.mu.Unlock(); return u.bootID }
func (u *fakeUptime) setBoot(id string)           { u.mu.Lock(); u.bootID = id; u.mu.Unlock() }

func ownedGuard(t *testing.T, dir string, clock *fakeClock, procs *fakeProcs, up *fakeUptime) *Guard {
	t.Helper()
	return New(dir, WithClock(clock.now), WithLockWait(50*time.Millisecond),
		WithProcessChecks(procs.Self, procs.Alive), WithUptime(up.get), WithBootID(up.boot))
}

// #14541 item 3. The lab stopped the agent during a Dell run; the vendor tool
// finished and exited, but the section stayed for its 3-hour TTL, refusing
// runs (flash_in_progress) and holding restarts and agent upgrades. A section
// now ends when every process that owns it has exited: checked, not assumed.
func TestASectionEndsWhenItsOwnersHaveExited(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	dir := t.TempDir()
	agent := newFakeProcs(100)
	g := ownedGuard(t, dir, clock, agent, up)
	if _, err := g.Enter("oem_update", "cmd-1", MaxTTL); err != nil {
		t.Fatal(err)
	}
	if err := g.BeginSpawn("cmd-1"); err != nil {
		t.Fatal(err)
	}
	tool := procident.Ref{PID: 200, CreatedMs: 7}
	agent.set(200, true)
	if err := g.AddOwner("cmd-1", tool); err != nil {
		t.Fatal(err)
	}

	// The agent stops; the tool runs on. Still held.
	agent.set(100, false)
	restarted := ownedGuard(t, dir, clock, agent, up)
	if _, active := restarted.Active(); !active {
		t.Fatal("a section whose vendor tool still runs must hold")
	}
	if _, err := restarted.AdmitPowerAction("agent_upgrade"); !errors.Is(err, ErrFlashInProgress) {
		t.Fatalf("admission while the tool runs = %v", err)
	}

	// The tool exits: released at once, not after the TTL.
	agent.set(200, false)
	done, err := restarted.AdmitPowerAction("agent_upgrade")
	if err != nil {
		t.Fatalf("admission after every owner exited = %v", err)
	}
	done()
	if s, active := restarted.Active(); active {
		t.Fatalf("Active = %+v after every owner exited", s)
	}
	if _, err := os.Stat(filepath.Join(dir, sectionFile)); !os.IsNotExist(err) {
		t.Fatalf("section file still there: %v", err)
	}
	if _, err := restarted.Enter("oem_update", "cmd-2", MaxTTL); err != nil {
		t.Fatalf("Enter after the owners exited = %v", err)
	}
}

func TestAnOwnerThatCannotBeCheckedHolds(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	procs := newFakeProcs(100)
	g := ownedGuard(t, t.TempDir(), clock, procs, up)
	mustEnterAs(t, g, "cmd-1")
	procs.set(100, false)
	procs.err[100] = errors.New("access denied")
	if _, active := g.Active(); !active {
		t.Fatal("a liveness check that failed must read as alive")
	}
}

// A process is being started and its id is not recorded yet: an exited agent
// does not prove nothing else runs.
func TestASpawnInProgressHoldsWithoutItsOwner(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	procs := newFakeProcs(100)
	g := ownedGuard(t, t.TempDir(), clock, procs, up)
	mustEnterAs(t, g, "cmd-1")
	if err := g.BeginSpawn("cmd-1"); err != nil {
		t.Fatal(err)
	}
	procs.set(100, false)
	if _, active := g.Active(); !active {
		t.Fatal("a section mid-spawn must hold until its TTL")
	}
	clock.advance(MaxTTL)
	if _, active := g.Active(); active {
		t.Fatal("the TTL is still the backstop")
	}
}

func TestEndSpawnWithoutAProcessKeepsTheOwnerCheck(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	procs := newFakeProcs(100)
	g := ownedGuard(t, t.TempDir(), clock, procs, up)
	mustEnterAs(t, g, "cmd-1")
	if err := g.BeginSpawn("cmd-1"); err != nil {
		t.Fatal(err)
	}
	if err := g.EndSpawn("cmd-1"); err != nil {
		t.Fatal(err)
	}
	procs.set(100, false)
	if _, active := g.Active(); active {
		t.Fatal("no process started, the agent exited: the section has no owner left")
	}
}

// A section written before owners were recorded (this one is the lab's stale
// section, scrubbed) keeps the old rule: it holds until its TTL.
func TestASectionWithNoOwnersKeepsTheTTL(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "stale-section-no-owners.json"))
	if err != nil {
		t.Fatal(err)
	}
	clock := &fakeClock{t: time.Date(2026, 12, 19, 9, 3, 0, 0, time.UTC)}
	up := &fakeUptime{d: time.Hour}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, sectionFile), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	g := ownedGuard(t, dir, clock, newFakeProcs(100), up)
	if _, active := g.Active(); !active {
		t.Fatal("an ownerless section must still hold")
	}
	clock.t = time.Date(2026, 12, 19, 11, 46, 28, 0, time.UTC)
	if _, active := g.Active(); active {
		t.Fatal("and still expire at its TTL")
	}
}

func TestOwnerWritesNeedTheSameCommand(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	g := ownedGuard(t, t.TempDir(), clock, newFakeProcs(100), up)
	if err := g.BeginSpawn("cmd-1"); err == nil {
		t.Fatal("BeginSpawn with no section must fail, so the tool is not started unrecorded")
	}
	mustEnterAs(t, g, "cmd-1")
	if err := g.BeginSpawn("cmd-2"); err == nil {
		t.Fatal("BeginSpawn for another command must fail")
	}
	if err := g.AddOwner("cmd-2", procident.Ref{PID: 5}); err == nil {
		t.Fatal("AddOwner for another command must fail")
	}
}

// #14541 item 4. The lab section ended when DCU returned, 2.3 minutes before
// the restart a staged BIOS needs. It now holds until that restart: restarts
// are admitted (they apply the update), nothing else is, and no new flash
// starts.
func TestARestartHoldAdmitsOnlyRestarts(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	procs := newFakeProcs(100)
	g := ownedGuard(t, t.TempDir(), clock, procs, up)
	mustEnterAs(t, g, "cmd-1")
	clock.advance(2 * time.Hour)
	if err := g.HoldForRestart("cmd-1"); err != nil {
		t.Fatal(err)
	}
	procs.set(100, false) // owners no longer matter
	s, active := g.Active()
	if !active || !s.AwaitingRestart {
		t.Fatalf("Active = %+v, %v; want a restart hold", s, active)
	}
	if !s.ExpiresAt.Equal(clock.now().Add(MaxTTL)) {
		t.Fatalf("hold expires %v, want a full TTL from the hold", s.ExpiresAt)
	}
	for _, name := range RestartActions {
		done, err := g.AdmitPowerAction(name)
		if err != nil {
			t.Fatalf("restart %q refused during a restart hold: %v", name, err)
		}
		done()
	}
	for _, name := range []string{"shutdown", "agent_upgrade", "reboot_safe_mode", "self_uninstall"} {
		if _, err := g.AdmitPowerAction(name); !errors.Is(err, ErrFlashInProgress) {
			t.Fatalf("%q admitted during a restart hold: %v", name, err)
		}
	}
	if _, err := g.Enter("oem_update", "cmd-2", MaxTTL); !errors.Is(err, ErrSectionActive) {
		t.Fatalf("Enter during a restart hold = %v", err)
	}
}

func TestARestartHoldEndsAtTheRestart(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: 10 * time.Hour}
	dir := t.TempDir()
	g := ownedGuard(t, dir, clock, newFakeProcs(100), up)
	mustEnterAs(t, g, "cmd-1")
	if err := g.HoldForRestart("cmd-1"); err != nil {
		t.Fatal(err)
	}
	up.set(10*time.Hour + time.Minute)
	if _, active := g.Active(); !active {
		t.Fatal("no restart yet")
	}
	up.set(90 * time.Second) // the machine restarted
	if _, active := ownedGuard(t, dir, clock, newFakeProcs(300), up).Active(); active {
		t.Fatal("the restart the update waited for has happened; the hold must end")
	}
}

func TestARestartHoldEndsWhenThePlanIsCancelled(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	g := ownedGuard(t, t.TempDir(), clock, newFakeProcs(100), up)
	if ended, err := g.CancelRestartHold(); err != nil || ended {
		t.Fatalf("cancel with no hold = %v, %v", ended, err)
	}
	mustEnterAs(t, g, "cmd-1")
	if ended, err := g.CancelRestartHold(); err != nil || ended {
		t.Fatalf("a running flash is not a restart hold: cancel = %v, %v", ended, err)
	}
	if _, active := g.Active(); !active {
		t.Fatal("cancel removed a running flash's section")
	}
	if err := g.HoldForRestart("cmd-1"); err != nil {
		t.Fatal(err)
	}
	if ended, err := g.CancelRestartHold(); err != nil || !ended {
		t.Fatalf("cancel = %v, %v", ended, err)
	}
	if _, active := g.Active(); active {
		t.Fatal("hold survived its plan being cancelled")
	}
}

func TestARestartHoldStillHasTheTTL(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	g := ownedGuard(t, t.TempDir(), clock, newFakeProcs(100), up)
	mustEnterAs(t, g, "cmd-1")
	if err := g.HoldForRestart("cmd-1"); err != nil {
		t.Fatal(err)
	}
	clock.advance(MaxTTL)
	if _, active := g.Active(); active {
		t.Fatal("a restart hold must end at its TTL")
	}
}

func TestHoldForRestartNeedsTheSameCommand(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	g := ownedGuard(t, t.TempDir(), clock, newFakeProcs(100), up)
	if err := g.HoldForRestart("cmd-1"); err == nil {
		t.Fatal("hold with no section must fail")
	}
	mustEnterAs(t, g, "cmd-1")
	if err := g.HoldForRestart("cmd-2"); err == nil {
		t.Fatal("hold for another command must fail")
	}
}

// #14541 item 6. After a force reboot the lab's countdown record refused
// vendor runs (blocked_reboot_pending) for about 5 minutes after the machine
// was already back. A record from before the current boot is cleared.
func TestACountdownFromBeforeTheBootIsCleared(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: 5 * time.Hour}
	dir := t.TempDir()
	g := ownedGuard(t, dir, clock, newFakeProcs(100), up)
	g.NoteCountdown(0)
	if _, err := g.Enter("oem_update", "cmd-1", MaxTTL); !errors.Is(err, ErrPowerActionPending) {
		t.Fatalf("Enter during the countdown = %v", err)
	}
	clock.advance(time.Minute)
	up.set(40 * time.Second) // rebooted
	after := ownedGuard(t, dir, clock, newFakeProcs(300), up)
	if _, err := after.Enter("oem_update", "cmd-1", MaxTTL); err != nil {
		t.Fatalf("Enter after the restart = %v; the countdown already fired", err)
	}
	if _, err := os.Stat(filepath.Join(dir, countdownFile)); !os.IsNotExist(err) {
		t.Fatalf("countdown record still there: %v", err)
	}
}

func TestClearAfterRestartRemovesStaleState(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: 5 * time.Hour}
	dir := t.TempDir()
	g := ownedGuard(t, dir, clock, newFakeProcs(100), up)
	mustEnterAs(t, g, "cmd-1")
	if err := g.HoldForRestart("cmd-1"); err != nil {
		t.Fatal(err)
	}
	g.NoteCountdown(time.Minute)
	g.ClearAfterRestart()
	for _, f := range []string{countdownFile, sectionFile} {
		if _, err := os.Stat(filepath.Join(dir, f)); err != nil {
			t.Fatalf("%s removed with no restart: %v", f, err)
		}
	}
	up.set(time.Minute)
	g.ClearAfterRestart()
	for _, f := range []string{countdownFile, sectionFile} {
		if _, err := os.Stat(filepath.Join(dir, f)); !os.IsNotExist(err) {
			t.Fatalf("%s kept after the restart: %v", f, err)
		}
	}
}

func mustEnterAs(t *testing.T, g *Guard, commandID string) {
	t.Helper()
	if _, err := g.Enter("oem_update", commandID, MaxTTL); err != nil {
		t.Fatalf("Enter: %v", err)
	}
}

// The install's own release, which runs after it set the hold, must not end it.
func TestTheInstallsReleaseLeavesItsRestartHold(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	g := ownedGuard(t, t.TempDir(), clock, newFakeProcs(100), up)
	release, err := g.Enter("oem_update", "cmd-1", MaxTTL)
	if err != nil {
		t.Fatal(err)
	}
	if err := g.HoldForRestart("cmd-1"); err != nil {
		t.Fatal(err)
	}
	if err := release(); err != nil {
		t.Fatal(err)
	}
	if _, active := g.Active(); !active {
		t.Fatal("the install's release ended its restart hold")
	}
}

// Dell's packages run under Dell's own service, not under dcu-cli. A detached
// section therefore does not end just because dcu-cli and the agent are gone:
// dcu-cli may have been killed while the service still writes. It ends when
// the agent reads the finished run, at a restart, or at its TTL (#14541 review).
func TestADetachedSectionOutlivesItsTool(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	procs := newFakeProcs(100)
	dir := t.TempDir()
	g := ownedGuard(t, dir, clock, procs, up)
	mustEnterAs(t, g, "cmd-1")
	if err := g.SetDetached("cmd-1"); err != nil {
		t.Fatal(err)
	}
	if err := g.BeginSpawn("cmd-1"); err != nil {
		t.Fatal(err)
	}
	procs.set(200, true)
	if err := g.AddOwner("cmd-1", procident.Ref{PID: 200, CreatedMs: 3}); err != nil {
		t.Fatal(err)
	}
	procs.set(100, false)
	procs.set(200, false)
	if _, active := g.Active(); !active {
		t.Fatal("a detached section ended when its tool exited; the vendor service may still be writing")
	}
	if ended, err := g.ReleaseFinished("cmd-2"); err != nil || ended {
		t.Fatalf("release for another command = %v, %v", ended, err)
	}
	if ended, err := g.ReleaseFinished("cmd-1"); err != nil || !ended {
		t.Fatalf("release of the finished run = %v, %v", ended, err)
	}
	if _, active := g.Active(); active {
		t.Fatal("the finished run's section survived its release")
	}
}

func TestADetachedSectionWithNoToolStartedEndsWithTheAgent(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	procs := newFakeProcs(100)
	g := ownedGuard(t, t.TempDir(), clock, procs, up)
	mustEnterAs(t, g, "cmd-1")
	if err := g.SetDetached("cmd-1"); err != nil {
		t.Fatal(err)
	}
	procs.set(100, false)
	if _, active := g.Active(); active {
		t.Fatal("nothing was started and the agent is gone: nothing can be writing")
	}
}

// A recovered run holds its detached section for the restart.
func TestADetachedSectionCanBecomeARestartHold(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour}
	procs := newFakeProcs(100)
	g := ownedGuard(t, t.TempDir(), clock, procs, up)
	mustEnterAs(t, g, "cmd-1")
	if err := g.SetDetached("cmd-1"); err != nil {
		t.Fatal(err)
	}
	if err := g.BeginSpawn("cmd-1"); err != nil {
		t.Fatal(err)
	}
	if err := g.AddOwner("cmd-1", procident.Ref{PID: 200, CreatedMs: 3}); err != nil {
		t.Fatal(err)
	}
	procs.set(100, false)
	if err := ownedGuard(t, g.dir, clock, newFakeProcs(300), up).HoldForRestart("cmd-1"); err != nil {
		t.Fatalf("hold after recovery: %v", err)
	}
	if s, active := g.Active(); !active || !s.AwaitingRestart {
		t.Fatalf("section = %+v, %v", s, active)
	}
}

// The boot id catches a restart the uptime cannot: the new boot has run longer
// than the old one had when the record was made.
func TestTheBootIDCatchesALongRunningNewBoot(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: 2 * time.Minute, bootID: "windows:41"}
	dir := t.TempDir()
	g := ownedGuard(t, dir, clock, newFakeProcs(100), up)
	mustEnterAs(t, g, "cmd-1")
	if err := g.HoldForRestart("cmd-1"); err != nil {
		t.Fatal(err)
	}
	g.NoteCountdown(time.Minute)
	up.set(3 * time.Hour) // still the same boot
	if _, active := g.Active(); !active {
		t.Fatal("no restart yet")
	}
	up.setBoot("windows:42")
	if _, active := g.Active(); active {
		t.Fatal("the boot id changed: the restart has happened")
	}
	g.ClearAfterRestart()
	if _, err := os.Stat(filepath.Join(dir, countdownFile)); !os.IsNotExist(err) {
		t.Fatalf("countdown from the old boot kept: %v", err)
	}
}

// A lower uptime is a restart even when the boot id read the same.
func TestALowerUptimeIsARestartWhateverTheBootID(t *testing.T) {
	clock, up := newFakeClock(), &fakeUptime{d: time.Hour, bootID: "windows:7"}
	g := ownedGuard(t, t.TempDir(), clock, newFakeProcs(100), up)
	mustEnterAs(t, g, "cmd-1")
	if err := g.HoldForRestart("cmd-1"); err != nil {
		t.Fatal(err)
	}
	up.set(time.Minute)
	if _, active := g.Active(); active {
		t.Fatal("uptime went down: the machine restarted")
	}
}

// #14541 follow-up 2: on a machine that never ran a vendor update, the agent's
// start and a cancelled restart touch nothing on disk.
func TestNoStateMeansNothingIsCreated(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "flashguard")
	g := New(dir, WithLockWait(time.Hour))
	g.ClearAfterRestart()
	start := time.Now()
	if ended, err := g.CancelRestartHold(); err != nil || ended {
		t.Fatalf("cancel with nothing on disk = %v, %v", ended, err)
	}
	if time.Since(start) > time.Second {
		t.Fatal("a cancel with no hold waited for the lock")
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("guard directory created: %v", err)
	}
}
