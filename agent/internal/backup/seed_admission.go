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
	autoSlice               bool
	now                     func() time.Time
	session                 providers.SessionWindow
	budget                  interface{ SeedAdmissionError() error }
	reserve, span, capacity time.Duration
	window, sessionEnd      time.Time

	mu                  sync.Mutex
	started             time.Time
	admitted, dedicated bool
	shared              bool // other files took a part of this session

	priorRate, transferred, largeRate float64
	deferred, skipped, skipReason     string
	dedicatedStart                    time.Time
	dedicatedBudget                   time.Duration
	fullSession                       bool
	elapsed                           time.Duration
	activeSince                       time.Time
	inFlight                          []int64
	files                             int
}

func newSeedAdmission(block *SeedBlock, provider any, now func() time.Time) *seedAdmission {
	a := &seedAdmission{autoSlice: block.AutoSlice, now: now, span: time.Duration(block.SliceMaxSeconds) * time.Second, reserve: time.Duration(block.ReserveSeconds) * time.Second}
	if a.span == 0 {
		a.span = 8 * time.Hour
	}
	if block.WindowClosesAt != nil {
		a.window = block.WindowClosesAt.Round(0)
	}
	a.budget, _ = provider.(interface{ SeedAdmissionError() error })
	// A brokered plan can contain already-paid URLs. Its per-request
	// charge is authoritative for both resume checks and uploads.
	if _, ok := provider.(autoSliceBudget); ok && block.AutoSlice {
		a.budget = nil
	}
	a.session, _ = provider.(providers.SessionWindow)
	a.capacity = 24*time.Hour - a.reserve
	if a.session != nil {
		a.capacity = a.session.TimeUntilDeadline() - a.reserve
	}
	a.sessionEnd = now().Add(a.capacity)
	return a
}

// Relative limits retain monotonic readings. Project the absolute window
// onto today's clock each poll so a wake still consumes the window.
func (a *seedAdmission) limits(now time.Time) (time.Time, time.Time) {
	session := a.sessionEnd
	if a.session != nil {
		if end := now.Add(a.session.TimeUntilDeadline() - a.reserve); end.Before(session) {
			session = end
		}
	}
	stop := a.window
	if !stop.IsZero() {
		stop = now.Add(stop.Sub(now))
	}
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
	stop, session := a.limits(a.now())
	if stop.IsZero() || session.Before(stop) {
		return session
	}
	return stop
}

func (a *seedAdmission) expired() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	stop, session := a.limits(now)
	if !stop.IsZero() && !now.Before(stop) && !session.Before(stop) {
		if !a.dedicatedStart.IsZero() && !a.dedicated && (a.window.IsZero() || now.Before(a.window)) {
			return "slice_time"
		}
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
	if a.autoSlice {
		return a.expired()
	}
	const minimum = 10 * time.Second
	now := a.now()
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
	seconds := a.transfer(size)
	if a.files > 0 {
		seconds = max(seconds, a.elapsed.Seconds()/float64(a.files))
	}
	return seconds
}

// transfer is the time for the bytes alone, 0 before a rate is known.
func (a *seedAdmission) transfer(size int64) float64 {
	rate := a.rate()
	if size > uploadStagedBytesBudget && a.largeRate > 0 {
		rate = a.largeRate
	}
	if rate <= 0 {
		return 0
	}
	return float64(max(size, 0)) / rate
}

// tooShort reports whether the bytes alone, with those in flight, need all the
// time that is left. An average time per file says nothing about a large one.
func (a *seedAdmission) tooShort(size int64) bool {
	need := a.transfer(size)
	for _, n := range a.inFlight {
		need += a.transfer(n)
	}
	return need >= a.deadline().Sub(a.now()).Seconds()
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
	// Transfers above the staging budget run alone, so this interval
	// measures a large upload without small-file latency or sibling bytes.
	if stored > uploadStagedBytesBudget && charge > uploadStagedBytesBudget && now.After(a.activeSince) {
		a.largeRate = max(a.largeRate, float64(stored)/now.Sub(a.activeSince).Seconds())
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

func (a *seedAdmission) check() string           { return a.decide(0, true, false) }
func (a *seedAdmission) admit(size int64) string { return a.decide(size, false, false) }

func (a *seedAdmission) needsDedicated(size int64, now time.Time) bool {
	if a.admitted {
		return false
	}
	rate := a.priorRate
	if size > uploadStagedBytesBudget && a.largeRate > 0 {
		rate = a.largeRate
	}
	if rate <= 0 {
		return false
	}
	_, session := a.limits(now)
	available := min(a.span, session.Sub(now))
	if !a.window.IsZero() {
		available = min(available, a.window.Sub(now))
	}
	return float64(size)/rate >= available.Seconds()
}

// Skip estimates that miss this slice and keep looking while the smallest
// class can fit. Give the first deferred file one isolated attempt next
// slice, then resume ordinary work. Only exhaustion of the full monotonic
// session allowance, repeated shorter allowances, or impossibility at the
// best large-transfer rate retires a file.
func (a *seedAdmission) decide(size int64, check, deferred bool) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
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
	if !a.autoSlice && !check && size > uploadStagedBytesBudget && a.largeRate > 0 && float64(size)/a.largeRate > a.capacity.Seconds() {
		return "too_large_for_session"
	}
	dedicated := !check && !a.admitted && (deferred || a.needsDedicated(size, now))
	if dedicated {
		a.dedicatedStart = now
		a.dedicatedBudget = a.allowance(now, session)
		a.fullSession = !a.shared && (a.window.IsZero() || !a.window.Before(session))
	} else if !a.autoSlice && (a.rate() > 0 || a.files > 0) {
		// Only an open series can skip ahead on an estimate. For an
		// incremental, slow samples and in-flight charges cannot prove
		// the next upload will miss the deadline. Enforce actual limits.
		need := a.cost(size)
		for _, n := range a.inFlight {
			need += a.cost(n)
		}
		if need >= session.Sub(now).Seconds() {
			return "session_time"
		}
		if !stop.IsZero() && need >= stop.Sub(now).Seconds() {
			return "slice_time"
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

// allowance is the time for a file that gets the rest of the session.
func (a *seedAdmission) allowance(now, session time.Time) time.Duration {
	left := session.Sub(now)
	if !a.window.IsZero() {
		left = min(left, a.window.Sub(now))
	}
	return left
}

func (a *seedAdmission) available() time.Duration {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	_, session := a.limits(now)
	return a.allowance(now, session)
}

// beginAlone is for a file at the end of a slice, with nothing else in flight
// and nothing after it. It may take the rest of the session, like the first
// file of a slice. What is left then proves nothing about a full session.
func (a *seedAdmission) beginAlone() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.shared = a.shared || a.admitted
	a.admitted = false
}

func (a *seedAdmission) finishDedicated() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.dedicated = false
}

// Persist a single priority path. Other skips remain in the inventory and
// can take its place on later slices without a growing in-memory queue.
func (c *seedCrashes) saveAdmission(a *seedAdmission) error {
	rate := a.rate()
	if rate == 0 && a.skipped == "" && c.deferred == "" {
		return nil
	}
	if rate == 0 {
		rate = c.rate
	}
	c.largeRate = a.largeRate
	c.deferred = a.skipped
	return c.saveRate(rate)
}
