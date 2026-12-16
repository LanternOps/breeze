package patching

import (
	"testing"
	"time"
)

type seedTestGate struct {
	*fakeBackupGate
	until time.Time
	asked bool
}

func (g *seedTestGate) StopSeedRuns(now time.Time) (time.Time, bool) {
	if !g.asked {
		g.until = now.Add(15 * time.Minute)
		g.asked = true
	}
	return g.until, false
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
		if len(*osCalls) != 1 {
			t.Fatal("restart held too long")
		}
	}
}
