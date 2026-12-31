package patching

import (
	"testing"
	"time"
)

type seedTestGate struct {
	*fakeBackupGate
	until           time.Time
	asked           bool
	checked         time.Time
	ordinaryArrived bool
}

func (g *seedTestGate) StopSeedRuns(now time.Time) (time.Time, bool) {
	if !g.asked {
		g.until = now.Add(15 * time.Minute)
		g.asked = true
	}
	return g.until, false
}

func (g *seedTestGate) StopBackupHelperIfIdleOrExpiredSeeds(now time.Time) bool {
	g.checked = now
	return !g.ordinaryArrived
}

func TestSeedRestartOrdinaryRace(t *testing.T) {
	rm, timers, _, osCalls, gate, clock := newGateTestManager(t, true)
	g := &seedTestGate{fakeBackupGate: gate}
	rm.SetBackupGate(g)
	start := clock.now()
	scheduleDeferrable(t, rm, clock, start.Add(3*time.Hour))
	reachOSInvoke(rm, timers, clock, start)
	clock.set(g.until)
	g.ordinaryArrived = true
	fireLatest(t, timers)
	if len(*osCalls) != 0 || !rm.State().BackupWaitUntil.After(g.until) {
		t.Fatal("restart ignored ordinary run admitted after the seed poll")
	}
}

func TestSeedStopOnScheduleAndBoundRestart(t *testing.T) {
	for _, urgent := range []bool{true, false} {
		rm, timers, _, osCalls, gate, clock := newGateTestManager(t, true)
		g := &seedTestGate{fakeBackupGate: gate}
		rm.SetBackupGate(g)
		start := clock.now()
		if urgent {
			if err := rm.Schedule(gateTestDelay, start.Add(gateTestDelay), "patch", "patch_job"); err != nil {
				t.Fatal(err)
			}
		} else {
			scheduleDeferrable(t, rm, clock, start.Add(3*time.Hour))
		}
		if !g.asked {
			t.Fatal("schedule did not stop seed")
		}
		reachOSInvoke(rm, timers, clock, start)
		if len(*osCalls) != 0 {
			t.Fatal("did not wait for seed")
		}
		limit := g.until
		if urgent {
			limit = clock.now().Add(backupStopDrainWait)
		}
		clock.set(limit)
		fireLatest(t, timers)
		if !g.checked.Equal(g.until) {
			t.Errorf("helper recheck at %v, want %v", g.checked, g.until)
		}
		if len(*osCalls) != 1 {
			t.Fatal("restart held too long")
		}
	}
}

func TestSeedTimeoutClearsGateStatusBeforeOSInvocation(t *testing.T) {
	rm, timers, _, _, gate, clock := newGateTestManager(t, true)
	g := &seedTestGate{fakeBackupGate: gate}
	rm.SetBackupGate(g)
	start := clock.now()
	scheduleDeferrable(t, rm, clock, start.Add(3*time.Hour))
	reachOSInvoke(rm, timers, clock, start)
	if !isBackupGateStatus(rm.State().LastError) {
		t.Fatal("missing seed wait")
	}
	clock.set(g.until)
	if !rm.backupGateAdmits(rm.generation, PlanReboot(gateTestDelay).OSGrace, g) {
		t.Fatal("seed wait did not expire")
	}
	if st := rm.State(); st.LastError != "" || st.WaitingForBackup || !st.BackupWaitUntil.IsZero() {
		t.Errorf("stale seed wait after timeout: %q", st.LastError)
	}
}
