package main

import (
	"time"

	"github.com/breeze-rmm/agent/internal/watchdog"
)

// FAILOVER ignores health events, so an agent service that stops after the
// watchdog has given up stays stopped until a person or a server command starts
// it. A Stop sent during Windows Modern Standby can take effect over an hour
// later, long after the ensure-start that precedes FAILOVER saw "running".
const (
	// failoverStoppedGrace is how long the service must stay stopped before we
	// start it, so an update or reinstall that is mid-swap is left alone.
	failoverStoppedGrace = 5 * time.Minute
	// failoverStartRetry spaces further starts if the agent will not stay up.
	failoverStartRetry = 10 * time.Minute
	// failoverQueryInterval bounds how often the service manager is asked.
	failoverQueryInterval = 30 * time.Second
	// failoverMaxQueryGap is the longest pause between two queries that slow
	// server requests in the main loop can explain.
	failoverMaxQueryGap = 3 * time.Minute
)

// failoverSelfStart decides when a watchdog in FAILOVER should start a stopped
// agent service. The zero value is ready to use.
type failoverSelfStart struct {
	lastQuery    time.Time
	stoppedSince time.Time
	lastStart    time.Time
}

// due reports whether the service should be started now. The grace counts only
// time the service was being watched: a gap between queries starts it over, as
// an update may have been halfway through copying files when the machine dozed.
func (f *failoverSelfStart) due(now time.Time, query func() watchdog.AgentServiceStatus) bool {
	if !f.lastQuery.IsZero() && now.Sub(f.lastQuery) < failoverQueryInterval {
		return false
	}
	// Stalls seen while the loop waits are reported through reset. This catches
	// one that struck while the loop was busy.
	if !f.lastQuery.IsZero() && now.Round(0).Sub(f.lastQuery.Round(0)) > failoverMaxQueryGap {
		f.stoppedSince = time.Time{}
	}
	f.lastQuery = now
	if query().State != watchdog.AgentServiceStopped {
		f.stoppedSince = time.Time{}
		return false
	}
	if f.stoppedSince.IsZero() {
		f.stoppedSince = now
	}
	if now.Sub(f.stoppedSince) < failoverStoppedGrace {
		return false
	}
	if !f.lastStart.IsZero() && now.Sub(f.lastStart) < failoverStartRetry {
		return false
	}
	f.lastStart = now
	return true
}

// reset forgets the current stopped episode. lastStart is kept so that leaving
// and re-entering FAILOVER cannot shorten the retry spacing.
func (f *failoverSelfStart) reset() {
	f.stoppedSince = time.Time{}
	f.lastQuery = time.Time{}
}

// loopStalled reports whether far longer passed than the main loop's
// few-second tickers allow, meaning this process was not being scheduled.
// Modern Standby does this without delivering suspend or resume events.
//
// It compares wall-clock time (Round(0) drops the monotonic reading): on Linux
// and macOS the monotonic clock stops while the machine sleeps.
func loopStalled(since, now time.Time) bool {
	return now.Round(0).Sub(since.Round(0)) > time.Minute
}
