package netguard

import (
	"bytes"
	"context"
	"net"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/observability"
)

// Short probes, such as a check that runs every minute, share a session. Each
// proof makes traffic, and on Windows it deletes the gateway's neighbour entry for a
// moment, so many checks at once must not cost one proof each. The age of the
// proof is the same as for a scan.

const (
	// startLimit is how long a shared session may take to begin.
	startLimit = 20 * time.Second
	// shareLimit is how long a session takes new leases. What it read when it began
	// and nothing watches, the name servers, would otherwise stay for as long as
	// checks follow one another.
	shareLimit = 5 * time.Minute
	// joinLimit is how long Acquire waits for the proof of sessions that exist.
	joinLimit = 20 * time.Second
	// confirmLimit is how long Confirm waits for the gateway.
	confirmLimit = 20 * time.Second
)

var (
	errStartTooLong   = &blindError{text: "the gateway could not be proven in time"}
	errConfirmTooLong = &blindError{text: "the gateway could not be proven again in time"}
)

// pool holds the shared sessions. sharedPool is replaced only by tests.
type pool struct {
	mu     sync.Mutex
	shares []*share
	starts map[string]*start
}

var sharedPool = newPool()

func newPool() *pool { return &pool{starts: map[string]*start{}} }

// share is one session and the leases on it. The pool's mu guards it.
type share struct {
	session *Session
	began   time.Time
	cancel  context.CancelCauseFunc // of the context the session began with
	leases  int
	idle    *time.Timer // closes it; nil while it is leased
	forget  func() bool // the pool's watch on the end of the session
	closed  bool
}

// start is a session that is being started.
type start struct {
	done  chan struct{}
	share *share
	err   error
}

// Lease is one probe's share of a session. It must be released.
type Lease struct {
	pool    *pool
	share   *share
	ctx     context.Context
	cancel  context.CancelCauseFunc
	forget  func() bool
	binding Binding
	once    sync.Once
}

// Acquire is Begin for a short probe: it shares a session that has proven one of
// these gateways, and begins one if there is none. Callers that expect the same
// gateways while one begins share that beginning and its outcome. The errors are
// those of Begin.
//
// ctx ends this caller's wait and lease only.
func Acquire(ctx context.Context, expected []ExpectedGateway) (*Lease, error) {
	p := sharedPool
	join, cancel := context.WithTimeoutCause(ctx, joinLimit, errStartTooLong)
	defer cancel()
	for {
		if ctx.Err() != nil {
			return nil, context.Cause(ctx)
		}
		l, st := p.join(ctx, expected)
		if l == nil {
			select {
			case <-st.done:
			case <-ctx.Done():
				return nil, context.Cause(ctx)
			}
			if st.err != nil {
				return nil, st.err
			}
			if l = p.lease(ctx, st.share, expected); l == nil {
				return nil, st.share.session.lost()
			}
			return l, nil
		}
		err := l.binding.AwaitProof(join, ProbeProofAge)
		if err == nil {
			return l, nil
		}
		l.Release()
		if ctx.Err() == nil && l.share.session.ctx.Err() == nil {
			return nil, err
		}
		// The session is over. A new one tells which gateways are here now.
	}
}

// expects is the caller's entry for a gateway, or -1.
func expects(expected []ExpectedGateway, b Binding) int {
	return slices.IndexFunc(expected, func(e ExpectedGateway) bool {
		return e.Address == b.GatewayAddress && len(b.GatewayMAC) > 0 && bytes.Equal(e.MAC, b.GatewayMAC)
	})
}

// startKey is the same for the same set of gateways. The names the callers give them
// do not matter.
func startKey(expected []ExpectedGateway) string {
	keys := make([]string, 0, len(expected))
	for _, e := range expected {
		keys = append(keys, e.Address.String()+" "+net.HardwareAddr(e.MAC).String())
	}
	slices.Sort(keys)
	return strings.Join(slices.Compact(keys), ",")
}

// join leases a session that lives, or else returns the start to wait for.
func (p *pool) join(ctx context.Context, expected []ExpectedGateway) (*Lease, *start) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, sh := range p.shares {
		if l := p.leaseLocked(ctx, sh, expected); l != nil {
			return l, nil
		}
	}
	key := startKey(expected)
	st := p.starts[key]
	if st == nil {
		st = &start{done: make(chan struct{})}
		p.starts[key] = st
		// Not with the caller's context: another caller may wait for the same.
		go p.begin(context.WithoutCancel(ctx), key, slices.Clone(expected), st)
	}
	return nil, st
}

func (p *pool) lease(ctx context.Context, sh *share, expected []ExpectedGateway) *Lease {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.leaseLocked(ctx, sh, expected)
}

// leaseLocked is nil when the session is over or has proven none of these.
func (p *pool) leaseLocked(ctx context.Context, sh *share, expected []ExpectedGateway) *Lease {
	if sh.closed || sh.session.ctx.Err() != nil || time.Since(sh.began) >= shareLimit {
		return nil
	}
	b := sh.session.binding
	match := expects(expected, b)
	if match < 0 {
		return nil
	}
	sh.leases++
	if sh.idle != nil {
		sh.idle.Stop()
		sh.idle = nil
	}
	l := &Lease{pool: p, share: sh}
	// From the session's context, so that its end is this one's end at once.
	l.ctx, l.cancel = context.WithCancelCause(sh.session.ctx)
	l.forget = context.AfterFunc(ctx, func() { l.cancel(context.Cause(ctx)) })
	b.NetworkID, b.GatewayID = expected[match].NetworkID, expected[match].GatewayID
	b.GatewayMAC = bytes.Clone(b.GatewayMAC)
	proven, reported := sh.session.awaitProof, b.Reported // too slow for one check is not too slow for all
	b.Proven = func(ctx context.Context, maxAge time.Duration) error {
		if l.ctx.Err() != nil {
			return context.Cause(l.ctx)
		}
		return proven(ctx, maxAge)
	}
	b.Reported = func() (bool, context.Context) {
		held, next := reported()
		return held || l.ctx.Err() != nil, next
	}
	l.binding = b
	return l
}

func (p *pool) begin(ctx context.Context, key string, expected []ExpectedGateway, st *start) {
	ctx, cancel := context.WithCancelCause(ctx)
	var err error = &blindError{text: "the start of the session stopped unexpectedly"} // stays if it panics
	var s *Session
	defer func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		delete(p.starts, key)
		if s == nil {
			cancel(err)
			st.err = err
		} else {
			st.share = p.addLocked(s, cancel)
		}
		close(st.done)
	}()
	defer observability.Recoverer("netguard.Acquire")
	limit := time.AfterFunc(startLimit, func() { cancel(errStartTooLong) })
	defer limit.Stop()
	begun, beginErr := Begin(ctx, expected)
	if beginErr != nil {
		err = beginErr
		return
	}
	s = begun
}

func (p *pool) addLocked(s *Session, cancel context.CancelCauseFunc) *share {
	sh := &share{session: s, began: time.Now(), cancel: cancel}
	p.shares = append(p.shares, sh)
	sh.forget = context.AfterFunc(s.ctx, func() { // with it, nothing waits for the idle time
		p.mu.Lock()
		defer p.mu.Unlock()
		p.closeIfIdleLocked(sh)
	})
	p.idleLocked(sh)
	return sh
}

// idleLocked: nobody has a lease. The session stays while its proof is young enough
// to be of use to the next caller, so for ProbeProofAge at most.
func (p *pool) idleLocked(sh *share) {
	var left time.Duration
	if last := sh.session.proof.last.Load(); last != nil {
		left = ProbeProofAge - proofAge(last.at)
	}
	if left <= 0 || sh.session.ctx.Err() != nil {
		p.closeIfIdleLocked(sh)
		return
	}
	sh.idle = time.AfterFunc(left, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.closeIfIdleLocked(sh)
	})
}

func (p *pool) closeIfIdleLocked(sh *share) {
	if sh.closed || sh.leases > 0 {
		return
	}
	sh.closed = true
	if sh.idle != nil {
		sh.idle.Stop()
	}
	sh.forget()
	p.shares = slices.DeleteFunc(p.shares, func(other *share) bool { return other == sh })
	sh.session.Close()
	sh.cancel(context.Canceled)
}

// Context ends with the lease: with the session, whose cause it has, with the
// caller's context, and with Release.
func (l *Lease) Context() context.Context { return l.ctx }

// Binding is what the session proved, under the caller's names for the network and
// the gateway. After Release nothing can be sent through it.
func (l *Lease) Binding() Binding { return l.binding }

// Confirm tells after a probe whether its result counts; an error means that it does
// not. answered: the target answered as it should, and it is enough that the
// session lives and that a proof no older than ProbeProofAge stands, without a report
// since. For any other result the gateway must answer once more, in a proof that
// begins after this call: a device that was moved without a link event would
// otherwise report every target as offline.
func (l *Lease) Confirm(ctx context.Context, answered bool) error {
	if l.ctx.Err() != nil {
		return context.Cause(l.ctx)
	}
	ctx, cancel := context.WithTimeoutCause(ctx, confirmLimit, errConfirmTooLong)
	defer cancel()
	s := l.share.session
	if answered {
		return s.awaitProof(ctx, ProbeProofAge)
	}
	return s.awaitNewProof(ctx)
}

// Release ends the lease. It may be called more than once.
func (l *Lease) Release() {
	l.once.Do(func() {
		l.forget()
		l.cancel(context.Canceled)
		l.pool.mu.Lock()
		defer l.pool.mu.Unlock()
		if l.share.leases--; l.share.leases == 0 {
			l.pool.idleLocked(l.share)
		}
	})
}
