package main

import (
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/watchdog"
)

func serviceIn(state watchdog.AgentServiceState) func() watchdog.AgentServiceStatus {
	return func() watchdog.AgentServiceStatus { return watchdog.AgentServiceStatus{State: state} }
}

// watch polls a stopped service every failoverQueryInterval over (from, to] and
// returns the first time a start was due, or the zero time.
func watch(f *failoverSelfStart, from, to time.Time) time.Time {
	for at := from.Add(failoverQueryInterval); !at.After(to); at = at.Add(failoverQueryInterval) {
		if f.due(at, serviceIn(watchdog.AgentServiceStopped)) {
			return at
		}
	}
	return time.Time{}
}

func TestFailoverSelfStart_StartsAServiceThatStaysStopped(t *testing.T) {
	var f failoverSelfStart
	now := time.Date(2026, 12, 29, 20, 31, 0, 0, time.UTC)
	if f.due(now, serviceIn(watchdog.AgentServiceStopped)) {
		t.Fatal("started on the first sighting; an update may be mid-swap")
	}
	first := watch(&f, now, now.Add(time.Hour))
	if got := first.Sub(now); got != failoverStoppedGrace {
		t.Fatalf("first start after %s, want %s", got, failoverStoppedGrace)
	}
	second := watch(&f, first, first.Add(time.Hour))
	if got := second.Sub(first); got != failoverStartRetry {
		t.Fatalf("retry after %s, want %s", got, failoverStartRetry)
	}
}

func TestFailoverSelfStart_DozeStartsTheGraceOver(t *testing.T) {
	var f failoverSelfStart
	now := time.Date(2026, 12, 29, 19, 5, 0, 0, time.UTC)
	f.due(now, serviceIn(watchdog.AgentServiceStopped))
	woke := now.Add(28 * time.Minute)
	if f.due(woke, serviceIn(watchdog.AgentServiceStopped)) {
		t.Fatal("started straight after a doze; an update may be mid-copy")
	}
	if got := watch(&f, woke, woke.Add(time.Hour)).Sub(woke); got != failoverStoppedGrace {
		t.Fatalf("start %s after waking, want %s", got, failoverStoppedGrace)
	}
}

func TestFailoverSelfStart_IgnoresRunningAndUnknown(t *testing.T) {
	for _, state := range []watchdog.AgentServiceState{
		watchdog.AgentServiceRunning, watchdog.AgentServiceStarting, watchdog.AgentServiceUnknown,
	} {
		var f failoverSelfStart
		now := time.Date(2026, 12, 29, 20, 31, 0, 0, time.UTC)
		for i := 0; i < 20; i++ {
			if f.due(now.Add(time.Duration(i)*time.Minute), serviceIn(state)) {
				t.Fatalf("started a service in state %q", state)
			}
		}
	}
}

func TestLoopStalled(t *testing.T) {
	now := time.Date(2026, 12, 29, 19, 35, 0, 0, time.UTC)
	if loopStalled(now.Add(-5*time.Second), now) {
		t.Fatal("an ordinary tick counted as a stall")
	}
	if !loopStalled(now.Add(-28*time.Minute), now) {
		t.Fatal("a 28 minute doze was not detected")
	}
}

func TestFailoverSelfStart_SlowServerDoesNotPostponeTheStart(t *testing.T) {
	var f failoverSelfStart
	now := time.Date(2026, 12, 29, 20, 31, 0, 0, time.UTC)
	stopped := serviceIn(watchdog.AgentServiceStopped)
	// A heartbeat and a command poll that both wait out their timeouts hold
	// the loop for over a minute between two queries.
	for at := now; !at.After(now.Add(20 * time.Minute)); at = at.Add(90 * time.Second) {
		if f.due(at, stopped) {
			return
		}
	}
	t.Fatal("slow server requests were taken for doze time on every pass")
}
