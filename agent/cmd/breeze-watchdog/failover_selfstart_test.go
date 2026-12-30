package main

import (
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/watchdog"
)

func serviceIn(state watchdog.AgentServiceState) func() watchdog.AgentServiceStatus {
	return func() watchdog.AgentServiceStatus { return watchdog.AgentServiceStatus{State: state} }
}

func TestFailoverSelfStart_StartsAServiceThatStaysStopped(t *testing.T) {
	var f failoverSelfStart
	now := time.Date(2026, 12, 29, 20, 31, 0, 0, time.UTC)
	stopped := serviceIn(watchdog.AgentServiceStopped)

	if f.due(now, stopped) {
		t.Fatal("started on the first sighting; an update may be mid-swap")
	}
	if f.due(now.Add(failoverStoppedGrace-time.Second), stopped) {
		t.Fatal("started inside the grace period")
	}
	at := now.Add(failoverStoppedGrace + time.Minute)
	if !f.due(at, stopped) {
		t.Fatal("never started a service that stayed stopped")
	}
	if f.due(at.Add(time.Minute), stopped) {
		t.Fatal("retried before the retry spacing elapsed")
	}
	if !f.due(at.Add(failoverStartRetry+time.Second), stopped) {
		t.Fatal("did not retry after the retry spacing")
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
