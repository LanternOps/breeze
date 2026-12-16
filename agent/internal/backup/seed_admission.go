package backup

import (
	"errors"
	"math"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Only the file pass makes decisions and updates the transfer sample.
// The deadline watcher can read deadline and expired concurrently.
type seedAdmission struct {
	now                     func() time.Time
	session                 providers.SessionWindow
	budget                  interface{ SeedAdmissionError() error }
	reserve, span, capacity time.Duration
	window, sessionEnd      time.Time

	mu                  sync.Mutex
	started             time.Time
	admitted, dedicated bool

	priorRate, transferred float64
	elapsed                time.Duration
	activeSince            time.Time
	inFlight               []int64
	files                  int
}

func newSeedAdmission(block *SeedBlock, provider any, now func() time.Time) *seedAdmission {
	a := &seedAdmission{now: now, span: time.Duration(block.SliceMaxSeconds) * time.Second, reserve: time.Duration(block.ReserveSeconds) * time.Second}
	if a.span == 0 {
		a.span = 8 * time.Hour
	}
	if block.WindowClosesAt != nil {
		a.window = block.WindowClosesAt.Round(0)
	}
	a.budget, _ = provider.(interface{ SeedAdmissionError() error })
	a.session, _ = provider.(providers.SessionWindow)
	a.capacity = 24*time.Hour - a.reserve
	if a.session != nil {
		a.capacity = a.session.TimeUntilDeadline() - a.reserve
	}
	a.sessionEnd = now().Round(0).Add(a.capacity)
	return a
}

// Use wall times even for the relative slice limit. On platforms whose
// monotonic clock pauses during sleep, a wake still consumes the window.
func (a *seedAdmission) limits(now time.Time) (time.Time, time.Time) {
	session := a.sessionEnd
	if a.session != nil {
		if end := now.Add(a.session.TimeUntilDeadline() - a.reserve); end.Before(session) {
			session = end
		}
	}
	stop := a.window
	if !a.started.IsZero() && !a.dedicated {
		if end := a.started.Add(a.span); stop.IsZero() || end.Before(stop) {
			stop = end
		}
	}
	return stop, session
}

func (a *seedAdmission) deadline() time.Time {
	a.mu.Lock()
	defer a.mu.Unlock()
	stop, session := a.limits(a.now().Round(0))
	if stop.IsZero() || session.Before(stop) {
		return session
	}
	return stop
}

func (a *seedAdmission) expired() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now().Round(0)
	stop, session := a.limits(now)
	if !stop.IsZero() && !now.Before(stop) && !session.Before(stop) {
		return "hard_stop"
	}
	if !now.Before(session) {
		return "session_time"
	}
	return ""
}

// Avoid starting a checkpoint for the tail of a closing window. This
// floor only applies before work begins, never to an active file pass.
func (a *seedAdmission) minimum() string {
	const minimum = 10 * time.Second
	now := a.now().Round(0)
	stop, session := a.limits(now)
	if a.span < minimum || !stop.IsZero() && stop.Sub(now) < minimum {
		return "slice_time"
	}
	if session.Sub(now) < minimum {
		return "session_time"
	}
	return ""
}

func (a *seedAdmission) observe(size int64, elapsed time.Duration) {
	if size > 0 && elapsed > 0 {
		a.transferred += float64(size)
		a.elapsed += elapsed
	}
}

// Count the union of active intervals, never the sum of worker times.
// Aggregate byteRate = committed bytes / active wall seconds. Estimate
// each file as max(size / byteRate, per-file worker cost / concurrency).
// Active seconds / committed files already includes that division.
func (a *seedAdmission) cost(size int64) float64 {
	var seconds float64
	if rate := a.rate(); rate > 0 {
		seconds = float64(max(size, 0)) / rate
	}
	if a.files > 0 {
		seconds = max(seconds, a.elapsed.Seconds()/float64(a.files))
	}
	return seconds
}

func (a *seedAdmission) launch(size int64) {
	if len(a.inFlight) == 0 {
		a.activeSince = a.now()
	}
	a.inFlight = append(a.inFlight, size)
}

// Release the walk-time charge, but count the bytes actually stored.
// A negative stored size denotes an unsuccessful upload.
func (a *seedAdmission) complete(charge, stored int64, now time.Time) {
	for i, n := range a.inFlight {
		if n == charge {
			a.inFlight = append(a.inFlight[:i], a.inFlight[i+1:]...)
			break
		}
	}
	a.elapsed += now.Sub(a.activeSince)
	a.activeSince = now
	if stored >= 0 {
		a.files++
		a.transferred += float64(stored)
	}
}

func (a *seedAdmission) rate() float64 {
	if a.elapsed == 0 {
		return 0
	}
	return a.transferred / a.elapsed.Seconds()
}

// An interrupted bootstrap transfer provides only an upper bound on
// throughput. Let the next slice try it alone, without declaring it
// permanently too large based on a guess.
func (a *seedAdmission) retryRate(size int64) float64 {
	return math.Nextafter(float64(size)/a.span.Seconds(), 0)
}

func (a *seedAdmission) check() string           { return a.decide(0, true) }
func (a *seedAdmission) admit(size int64) string { return a.decide(size, false) }

func (a *seedAdmission) decide(size int64, check bool) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now().Round(0)
	stop, session := a.limits(now)
	if !stop.IsZero() && !now.Before(stop) {
		return "hard_stop"
	}
	if !now.Before(session) {
		return "session_time"
	}
	if a.dedicated {
		return "slice_time"
	}
	if a.budget != nil {
		err := a.budget.SeedAdmissionError()
		if errors.Is(err, providers.ErrSeedCallsLimit) {
			return "calls"
		}
		if errors.Is(err, providers.ErrSeedObjectsLimit) {
			return "objects"
		}
	}
	// Compare seconds without converting an unbounded estimate to Duration.
	// Before the first sample allow a probe under the ordinary hard stop.
	// A previous slice's rate only selects a dedicated first transfer.
	rate := a.rate()
	dedicated := false
	if rate > 0 || a.files > 0 {
		need := a.cost(size)
		if need >= a.capacity.Seconds() {
			return "too_large_for_session"
		}
		for _, n := range a.inFlight {
			need += a.cost(n)
		}
		if need >= session.Sub(now).Seconds() {
			return "session_time"
		}
		if need >= a.span.Seconds() {
			if a.admitted {
				return "slice_time"
			}
			dedicated = true
		} else if !stop.IsZero() && need >= stop.Sub(now).Seconds() {
			return "slice_time"
		}
		if !a.window.IsZero() && need >= a.window.Sub(now).Seconds() {
			return "slice_time"
		}
	} else if !a.admitted && a.priorRate > 0 {
		need := float64(size) / a.priorRate
		if need >= a.span.Seconds() {
			// A hint can defer an oversize file until a fresh session.
			// If it predicts that even a fresh session could never fit,
			// allow one bounded probe to avoid deferring indefinitely.
			if need < a.capacity.Seconds() && need >= session.Sub(now).Seconds() {
				return "session_time"
			}
			if !a.window.IsZero() && need >= a.window.Sub(now).Seconds() {
				return "slice_time"
			}
			dedicated = true
		}
	}
	if a.started.IsZero() {
		a.started = now
	}
	if !check {
		a.admitted = true
		a.dedicated = dedicated
	}
	return ""
}
