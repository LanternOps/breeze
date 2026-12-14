// Untagged on purpose — see reboot_plan.go.
package patching

import (
	"errors"
	"testing"
	"time"
)

// #12796 item 2: Restart now plans the shortest restart, whose OS countdown
// starts at offset zero. Once the OS holds the countdown RebootScheduled is
// false, and the heartbeat used to report "nothing scheduled" (null) from
// then on, so the decision never reached the server and no
// device.reboot.user_restart_now row was written. State reports the countdown
// the OS is running (OSCountdownArmed) so the heartbeat keeps reporting the
// restart, and the decision with it, until the machine goes down.

func assertRestartNowReportable(t *testing.T, st RebootState, renderer string) {
	t.Helper()
	if !st.OSCountdownArmed {
		t.Fatalf("OSCountdownArmed = false after Restart now handed the OS its countdown: %+v", st)
	}
	if st.ScheduledAt.IsZero() {
		t.Fatal("ScheduledAt was cleared; the report needs it as its anchor")
	}
	if st.LastUserAction == nil || st.LastUserAction.Action != UserActionRestartNow || st.LastUserAction.Renderer != renderer {
		t.Fatalf("LastUserAction = %+v, want restart_now by %s", st.LastUserAction, renderer)
	}
}

func TestRestartNowOnTheCardStaysReportableWhileTheOSCountsDown(t *testing.T) {
	rm, timers, _, osCalls, clock, _, s := newSurfaceTestManager(t, true)
	if err := rm.ScheduleWithOptions(2*time.Hour, clock.now().Add(10*time.Hour), "Patch", "patch_job", allowDeferral(3, 60)); err != nil {
		t.Fatal(err)
	}
	timers.runAt(0)
	if err := rm.UserRestartNow(s.last(t).Campaign, "assist"); err != nil {
		t.Fatal(err)
	}
	timers.runAt(0)
	if len(*osCalls) != 1 {
		t.Fatalf("osCalls = %v, want the OS countdown handed over at offset zero", *osCalls)
	}
	st := rm.State()
	if st.RebootScheduled {
		t.Fatal("precondition: the manager no longer holds the schedule once the OS does")
	}
	assertRestartNowReportable(t, st, "assist")

	// A countdown that ran out without the machine going down (aborted
	// outside Breeze) is not reported for ever.
	clock.advance((*osCalls)[0] + 10*time.Minute) // past the grace and flashguard.CountdownSlack
	if rm.State().OSCountdownArmed {
		t.Fatal("OSCountdownArmed outlived the OS countdown")
	}
}

func TestRestartNowOnTheDialogStaysReportableWhileTheOSCountsDown(t *testing.T) {
	rm, timers, _, osCalls, clock, prompts := newPromptTestManager(t, 3, RebootActionRestartNow)
	if err := rm.ScheduleWithOptions(15*time.Minute, clock.now().Add(5*time.Hour), "Patch", "patch_job", allowDeferral(3, 60)); err != nil {
		t.Fatal(err)
	}
	timers.runAt(0) // the lead rung's dialog answers Restart now
	if len(*prompts) != 1 {
		t.Fatalf("prompts = %d, want the lead dialog", len(*prompts))
	}
	timers.runAt(0) // the shortest plan: closing rung and OS hand-off
	if len(*osCalls) != 1 {
		t.Fatalf("osCalls = %v", *osCalls)
	}
	assertRestartNowReportable(t, rm.State(), legacyPromptRenderer())
}

func TestFailedOSHandOffIsNotReportedAsACountdown(t *testing.T) {
	rm, timers, _, _, clock, _, s := newSurfaceTestManager(t, true)
	rm.execOSReboot = func(time.Duration) error { return errors.New("shutdown refused") }
	if err := rm.ScheduleWithOptions(2*time.Hour, clock.now().Add(10*time.Hour), "Patch", "patch_job", allowDeferral(3, 60)); err != nil {
		t.Fatal(err)
	}
	timers.runAt(0)
	if err := rm.UserRestartNow(s.last(t).Campaign, "native"); err != nil {
		t.Fatal(err)
	}
	timers.runAt(0)
	if rm.State().OSCountdownArmed {
		t.Fatal("a shutdown the OS refused is not a countdown")
	}
}

func TestCancelledOSCountdownIsNotReported(t *testing.T) {
	rm, timers, _, _, clock, _, s := newSurfaceTestManager(t, true)
	if err := rm.ScheduleWithOptions(2*time.Hour, clock.now().Add(10*time.Hour), "Patch", "patch_job", allowDeferral(3, 60)); err != nil {
		t.Fatal(err)
	}
	timers.runAt(0)
	if err := rm.UserRestartNow(s.last(t).Campaign, "native"); err != nil {
		t.Fatal(err)
	}
	timers.runAt(0)
	if err := rm.Cancel(); err != nil {
		t.Fatal(err)
	}
	if st := rm.State(); st.OSCountdownArmed || !st.ScheduledAt.IsZero() {
		t.Fatalf("a cancelled countdown is still reported: %+v", st)
	}
}
