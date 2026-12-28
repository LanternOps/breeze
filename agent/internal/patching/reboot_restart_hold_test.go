package patching

import (
	"testing"
	"time"
)

// #14541 item 4. After a staged BIOS update the flash guard holds power
// actions until the restart Breeze planned. That restart must still run: it is
// what applies the update.
func TestAPlannedRestartRunsThroughARestartHold(t *testing.T) {
	g := useTestGuard(t)
	if _, err := g.Enter("oem_update", "cmd-1", time.Hour); err != nil {
		t.Fatal(err)
	}
	if err := g.HoldForRestart("cmd-1"); err != nil {
		t.Fatal(err)
	}
	rm, timers, _, osCalls, clock, _ := newDeferralTestManager(t, 3)
	const delay = 15 * time.Minute
	if err := rm.ScheduleWithOptions(delay, clock.now().Add(30*time.Minute), "Vendor updates", "oem_updates", holdOptions(0, 0)); err != nil {
		t.Fatalf("ScheduleWithOptions: %v", err)
	}
	plan := PlanReboot(delay)
	clock.advance(plan.OSInvokeAt)
	runLadder(timers, plan)
	if len(*osCalls) != 1 {
		t.Fatalf("OS restarts = %d; the planned restart must not be held by the hold it ends", len(*osCalls))
	}
}

// Cancelling the planned restart ends the hold, so it does not keep agent
// upgrades and shutdowns waiting for a restart that will not come.
func TestCancellingThePlannedRestartEndsTheHold(t *testing.T) {
	g := useTestGuard(t)
	if _, err := g.Enter("oem_update", "cmd-1", time.Hour); err != nil {
		t.Fatal(err)
	}
	if err := g.HoldForRestart("cmd-1"); err != nil {
		t.Fatal(err)
	}
	rm, _, _, _, clock, _ := newDeferralTestManager(t, 3)
	if err := rm.ScheduleWithOptions(15*time.Minute, clock.now().Add(30*time.Minute), "Vendor updates", "oem_updates", holdOptions(0, 0)); err != nil {
		t.Fatalf("ScheduleWithOptions: %v", err)
	}
	if err := rm.Cancel(); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if s, active := g.Active(); active {
		t.Fatalf("restart hold %+v survived its restart being cancelled", s)
	}
}

// A cancel never ends a flash that is still writing.
func TestCancellingARestartLeavesARunningFlashHeld(t *testing.T) {
	g := useTestGuard(t)
	release, err := g.Enter("oem_update", "cmd-1", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = release() }()
	rm, _, _, _, clock, _ := newDeferralTestManager(t, 3)
	if err := rm.ScheduleWithOptions(15*time.Minute, clock.now().Add(30*time.Minute), "Vendor updates", "oem_updates", holdOptions(0, 0)); err != nil {
		t.Fatalf("ScheduleWithOptions: %v", err)
	}
	if err := rm.Cancel(); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if _, active := g.Active(); !active {
		t.Fatal("a cancel removed a running flash's section")
	}
}
