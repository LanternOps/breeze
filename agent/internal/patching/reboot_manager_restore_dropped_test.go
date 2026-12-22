// A pending restart the restore refuses to re-arm is reported to the console
// (#12833), so the technician can tell "not performed" from "completed".
package patching

import (
	"testing"
	"time"
)

func scheduleAndStop(t *testing.T, g *restoreRig) time.Time {
	t.Helper()
	a := g.manager()
	at := g.clock.now().Add(20 * time.Minute)
	if err := a.rm.Schedule(20*time.Minute, at, "Patch", "patch_job"); err != nil {
		t.Fatalf("Schedule: %v", err)
	}
	stopAgent(a)
	return a.rm.State().ScheduledAt
}

func assertDropped(t *testing.T, p restoreProc, reason string, scheduledAt, at time.Time) {
	t.Helper()
	d := p.rm.DroppedRestart()
	if d == nil {
		t.Fatal("the dropped restart was not reported")
	}
	if d.Reason != reason || !d.ScheduledAt.Equal(scheduledAt) || !d.At.Equal(at) {
		t.Fatalf("dropped = %+v, want reason %q scheduledAt %v at %v", *d, reason, scheduledAt, at)
	}
}

func TestRestoreReportsARestartDroppedAtTheDayCutoff(t *testing.T) {
	g := newRestoreRig(t)
	scheduledAt := scheduleAndStop(t, g)
	g.clock.advance(20*time.Minute + maxRestoreOverdue + time.Minute)
	b := g.manager()
	if b.rm.RestorePendingReboot() {
		t.Fatal("a restart more than a day overdue was restored")
	}
	assertNothingArmed(t, b)
	assertDropped(t, b, DroppedRestartExpired, scheduledAt, g.clock.now())
}

func TestRestoreReportsARestartDroppedBecauseTheAuditLogIsDisabled(t *testing.T) {
	for name, writtenWithAudit := range map[string]bool{
		"disabled after the record was written": true,
		"disabled throughout":                   false,
	} {
		t.Run(name, func(t *testing.T) {
			g := newRestoreRig(t)
			g.auditOff = !writtenWithAudit
			scheduledAt := scheduleAndStop(t, g)
			g.auditOff = true
			b := g.manager()
			if b.rm.RestorePendingReboot() {
				t.Fatal("restored without the rollback check")
			}
			assertNothingArmed(t, b)
			assertDropped(t, b, DroppedRestartAuditLogDisabled, scheduledAt, g.clock.now())
		})
	}
}

func TestRestoreReportsNoDropWhenTheRestartIsRestoredOrMoot(t *testing.T) {
	g := newRestoreRig(t)
	scheduleAndStop(t, g)
	b := g.manager()
	if !b.rm.RestorePendingReboot() {
		t.Fatal("not restored")
	}
	if d := b.rm.DroppedRestart(); d != nil {
		t.Fatalf("a restored restart was reported dropped: %+v", *d)
	}
	stopAgent(b)

	// The machine restarted: the restart is moot, not dropped.
	g.boot = "linux:boot-b"
	g.auditOff = true
	c := g.manager()
	if c.rm.RestorePendingReboot() {
		t.Fatal("restored across a reboot")
	}
	if d := c.rm.DroppedRestart(); d != nil {
		t.Fatalf("a restart from an earlier boot was reported dropped: %+v", *d)
	}
}
