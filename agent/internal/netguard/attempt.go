package netguard

import (
	"context"
	"errors"
	"net/netip"
	"sync"
	"sync/atomic"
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
	names   *nameservers
	asked   atomic.Bool // names were asked for

	mu       sync.Mutex
	waiting  int // senders that wait for a proof
	waitFrom time.Time
	held     time.Duration
	failure  error
}

// holdAllowance is how long the guard may hold one attempt back, beside a quarter of
// the time the attempt itself has run. So a check has an end also on a network that
// keeps reporting changes. A proof is due every 2 seconds at most (SNMP), and takes
// half a second on Windows. When the gateway takes a second or more for each, a long
// SNMP poll can use the allowance up, and is a refusal.
const holdAllowance = 15 * time.Second

var errHeldTooLong = &blindError{text: "the network did not settle while a check ran"}

// Attempt begins a run once a proof stands. Everything it opens ends with it.
func (l *Lease) Attempt() (*Attempt, error) {
	if l.ctx.Err() != nil {
		return nil, context.Cause(l.ctx)
	}
	limit, cancel := context.WithTimeoutCause(l.ctx, confirmLimit, errConfirmTooLong)
	defer cancel()
	s := l.share.session
	proof, err := s.awaitProofOf(limit, ProbeProofAge)
	if err != nil {
		return nil, err
	}
	a := &Attempt{lease: l, reports: proof.reports, began: time.Now(), names: s.names.known.Load()}
	a.ctx, a.cancel = context.WithCancelCause(l.ctx)
	a.binding = l.binding
	a.binding.Nameservers = a.names.servers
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

// Nameservers are the DNS servers for this attempt. own: they belong to the bound
// interface; otherwise to none, and that nobody answers says nothing.
func (a *Attempt) Nameservers() (servers []netip.AddrPort, own bool) {
	a.asked.Store(true)
	return a.names.servers, a.names.own
}

// NameserversMoved reads the DNS servers once more, for an attempt that asked them and
// did not end well. True: they are others now, so its outcome says nothing about the
// target. The next attempt asks those.
func (a *Attempt) NameserversMoved() (bool, error) {
	if !a.asked.Load() {
		return false, nil
	}
	now, err := a.lease.share.session.namesNow()
	return err == nil && !now.equal(*a.names), err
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
	if errors.Is(err, error(errHeldTooLong)) || errors.Is(err, error(errGatewaySlow)) {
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
