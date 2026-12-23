package netguard

import (
	"context"
	"errors"
	"sync"
	"time"
)

// Attempt is one run of a probe through a lease. It tells the time in which the
// guard held the probe back from the probe's own time, and whether the guard
// disturbed it, in which case the outcome says nothing about the target. It must be
// ended.
type Attempt struct {
	lease   *Lease
	ctx     context.Context
	cancel  context.CancelCauseFunc
	binding Binding
	reports uint64 // how many reports there were when its first proof began
	began   time.Time

	mu       sync.Mutex
	waiting  int // senders that wait for a proof
	waitFrom time.Time
	held     time.Duration
	failure  error
}

// holdAllowance is how long the guard may hold one attempt back, beside a quarter of
// the time the attempt itself has run. So a check has an end also on a network that
// keeps reporting changes. A proof is due every 5 seconds at most, and takes half
// a second on Windows.
const holdAllowance = 15 * time.Second

var errHeldTooLong = &blindError{text: "the network did not settle while a check ran"}

// Attempt begins a run once a proof stands. Everything it opens ends with it.
func (l *Lease) Attempt() (*Attempt, error) {
	if err := l.Confirm(l.ctx, true); err != nil {
		return nil, err
	}
	last := l.share.session.proof.last.Load()
	if last == nil { // it failed since: the session is over
		return nil, l.share.session.lost()
	}
	a := &Attempt{lease: l, reports: last.reports, began: time.Now()}
	a.ctx, a.cancel = context.WithCancelCause(l.ctx)
	a.binding = l.binding
	a.binding.failed = a.Fail
	a.binding.Proven = a.awaitProof
	a.binding.renew = l.binding.AwaitProof // it does not stop the clock
	reported := l.binding.Reported
	a.binding.Reported = func() (bool, context.Context) {
		held, next := reported()
		return held || a.ctx.Err() != nil, next
	}
	return a, nil
}

// Context ends with the attempt, and with the lease.
func (a *Attempt) Context() context.Context { return a.ctx }

// Binding is the lease's, for this attempt.
func (a *Attempt) Binding() Binding { return a.binding }

// End closes everything the attempt opened.
func (a *Attempt) End() { a.cancel(context.Canceled) }

// Fail notes that the probe could not be run through the binding, and ends the
// attempt. The first reason stays.
func (a *Attempt) Fail(err error) {
	a.mu.Lock()
	if a.failure == nil {
		a.failure = err
	}
	a.mu.Unlock()
	a.cancel(err)
}

// Failure is why the probe could not be run through the binding, or nil.
func (a *Attempt) Failure() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.failure
}

// Disturbed tells whether a change was reported since the attempt began.
func (a *Attempt) Disturbed() bool {
	return a.lease.share.session.reported(&goodProof{reports: a.reports})
}

func (a *Attempt) awaitProof(ctx context.Context, maxAge time.Duration) error {
	if a.ctx.Err() != nil {
		return context.Cause(a.ctx)
	}
	if ctx.Err() == nil && a.lease.share.session.stands(maxAge) {
		return nil
	}
	left := a.hold()
	defer a.goOn()
	ctx, cancel := context.WithTimeoutCause(ctx, left, errHeldTooLong)
	defer cancel()
	err := a.lease.binding.AwaitProof(ctx, maxAge)
	if errors.Is(err, error(errHeldTooLong)) {
		a.Fail(err)
	}
	return err
}

// hold stops the attempt's clock, and returns how long it may stand still.
func (a *Attempt) hold() time.Duration {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	if a.waiting++; a.waiting == 1 {
		a.waitFrom = now
	}
	held := a.heldAt(now)
	return max(holdAllowance+(now.Sub(a.began)-held)/4-held, 0)
}

func (a *Attempt) goOn() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.waiting--; a.waiting == 0 {
		a.held += time.Since(a.waitFrom)
	}
}

// heldAt: the caller holds mu.
func (a *Attempt) heldAt(now time.Time) time.Duration {
	if a.waiting > 0 {
		return a.held + now.Sub(a.waitFrom)
	}
	return a.held
}

// Now is a clock that stands still while the guard holds the attempt back.
func (a *Attempt) Now() time.Time {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	return now.Add(-a.heldAt(now))
}

// timeLimit is a context that ended because its time by the attempt's clock is up. The
// causes of the contexts below it say so as well.
type timeLimit struct{ context.Context }

func (c timeLimit) Err() error {
	err := c.Context.Err()
	if err != nil && errors.Is(context.Cause(c.Context), context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	return err
}

// WithTimeout is the attempt's context with a limit by the attempt's clock.
func (a *Attempt) WithTimeout(d time.Duration) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancelCause(a.ctx)
	end := a.Now().Add(d)
	var mu sync.Mutex
	var timer *time.Timer
	var look func()
	look = func() {
		left := end.Sub(a.Now())
		if left <= 0 {
			cancel(context.DeadlineExceeded)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		if ctx.Err() == nil { // while the clock stands still, left does as well
			timer = time.AfterFunc(max(left, 10*time.Millisecond), look)
		}
	}
	look()
	stop := func() {
		mu.Lock()
		defer mu.Unlock()
		if timer != nil {
			timer.Stop()
		}
	}
	forget := context.AfterFunc(ctx, stop)
	return timeLimit{ctx}, func() {
		cancel(context.Canceled)
		forget()
		stop()
	}
}
