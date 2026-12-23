package netguard

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/gatewayproof"
	"github.com/breeze-rmm/agent/internal/observability"
)

// A change without any link event, such as another VLAN on the switch port, is
// seen only by the next proof. So a proof has an age, and nothing is sent on one
// that is too old: the sender waits for a new one.
//
// A change that the system reports is quicker: the report stops the sending until
// the gateway has answered again.
const (
	// CredentialProofAge is for requests that carry credentials.
	CredentialProofAge = 5 * time.Second
	// CredentialDatagramAge is for a datagram that carries credentials. The system may
	// send it later than it was written: while the hardware address of the next hop is
	// not known, Linux asks for it 3 times, 1 second apart (mcast_solicit,
	// retrans_time_ms), keeps the datagram meanwhile, and sends it to whoever answers.
	// Nothing calls it back. macOS and Windows keep at least one datagram as well; for
	// how long was not measured.
	CredentialDatagramAge = CredentialProofAge - neighbourWait
	neighbourWait         = 3 * time.Second
	// ProbeProofAge is for every other probe.
	ProbeProofAge = 15 * time.Second
)

// proofTries: one failed proof may be a lost frame. Nothing is sent between it
// and the next.
const proofTries = 2

// proveGateway is a seam; only tests set it.
var proveGateway = gatewayproof.Prove

var errNoProof = errors.New("netguard: the binding belongs to no session, so nothing proves its gateway")

// settleTimeout ends a session whose network keeps reporting changes: for so long
// there was no moment in which something could be sent.
const settleTimeout = 15 * time.Second

var errUnsettled = &blindError{text: "the network does not settle"}

// AwaitProof returns once the last proof of the gateway is no older than maxAge
// and began after the system's last report of a change; it has a new one made when
// needed. An error means: do not send. The look at the reports is the last thing
// it does, so the write belongs directly behind it. Where work lies between, ask
// MaySend directly before the write.
func (b Binding) AwaitProof(ctx context.Context, maxAge time.Duration) error {
	if b.Proven == nil || b.Reported == nil {
		return errNoProof
	}
	return b.Proven(ctx, maxAge)
}

// MaySend is the last look before a write: false once a report has come in since
// the proof, and then AwaitProof has to be asked again. It does not wait and takes
// no lock. kind names the write for an observer.
func (b Binding) MaySend(kind string) bool {
	if b.Reported == nil {
		return false
	}
	if held, _ := b.Reported(); held {
		return false
	}
	if b.Sending != nil {
		b.Sending(kind)
	}
	return true
}

// RepeatedProbeAge is the age for a probe that the system repeats by itself for
// that long.
func RepeatedProbeAge(repeats time.Duration) time.Duration {
	return max(ProbeProofAge-repeats, CredentialProofAge)
}

// errGatewaySlow: the answer came, but took so long that its proof is too old for what
// waits for it. The next one would be as well.
var errGatewaySlow = &blindError{text: "the gateway answers too slowly"}

// proofSlack is what goes by between the answer and the send.
const proofSlack = 100 * time.Millisecond

// goodProof is a proof that succeeded. It is never changed.
type goodProof struct {
	at      time.Time // when it began
	took    time.Duration
	reports uint64 // how many reports there were then
	renewal uint64 // the renewal that made it; 0 is Begin
}

// proofState is the last proof of a session, and the one that is under way. All
// senders of the session share them.
type proofState struct {
	last atomic.Pointer[goodProof] // nil after one that failed
	good atomic.Pointer[goodProof] // the last one that succeeded, whatever came after it

	mu      sync.Mutex
	running chan struct{} // closed when the renewal under way is over; nil without one
	begun   uint64        // counts the renewals: a clock may not move between two
}

// reported tells whether a change was reported since p began. It is one atomic
// comparison, and on Linux also a read of the link's own count, because the kernel
// may hold a report of a lost link back.
func (s *Session) reported(p *goodProof) bool {
	if p.reports != s.hub.reports.Count() {
		return true
	}
	if s.linkMoved != nil && s.linkMoved() {
		s.hub.reports.Mark()
		s.hub.ring()
		return true
	}
	return false
}

// held is Binding.Reported.
func (s *Session) held() (bool, context.Context) {
	next := s.hub.alarm.Load() // before the look: a report after it ends this one
	p := s.proof.last.Load()
	return s.ctx.Err() != nil || p == nil || s.reported(p), next.ctx
}

func (s *Session) awaitProof(ctx context.Context, maxAge time.Duration) error {
	_, err := s.awaitProofOf(ctx, maxAge)
	return err
}

func (s *Session) awaitProofOf(ctx context.Context, maxAge time.Duration) (*goodProof, error) {
	return s.awaitProofThat(ctx, maxAge, func(p *goodProof) bool { return proofAge(p.at) <= maxAge })
}

// awaitOwnProof is awaitProof for a session of one run. Nothing can be sent there any
// more once the gateway is too slow, so the run must not go on without it.
func (s *Session) awaitOwnProof(ctx context.Context, maxAge time.Duration) error {
	err := s.awaitProof(ctx, maxAge)
	if errors.Is(err, error(errGatewaySlow)) {
		s.cancel(err)
	}
	return err
}

// proven notes a proof that succeeded.
func (s *Session) proven(p *goodProof) {
	s.proof.good.Store(p)
	s.proof.last.Store(p)
}

// provenAge is Binding.ProofAge.
func (s *Session) provenAge() time.Duration {
	if p := s.proof.good.Load(); p != nil {
		return proofAge(p.at)
	}
	return math.MaxInt64
}

// Reprove has the gateway answer again. A failure ends the session, and the
// error wraps ErrNetworkChanged.
func (s *Session) Reprove(ctx context.Context) error {
	err := s.awaitNewProof(ctx)
	if err != nil && s.ctx.Err() == nil {
		s.cancel(fmt.Errorf("%w: %w", ErrNetworkChanged, err))
	}
	if s.ctx.Err() != nil {
		return s.lost()
	}
	return nil
}

// awaitNewProof returns once the gateway has answered a proof that began after this
// call.
func (s *Session) awaitNewProof(ctx context.Context) error {
	s.proof.mu.Lock()
	asked := s.proof.begun
	s.proof.mu.Unlock()
	_, err := s.awaitProofThat(ctx, math.MaxInt64, func(p *goodProof) bool { return p.renewal > asked })
	return err
}

// stands tells whether the last proof is that young and nothing was reported since.
func (s *Session) stands(maxAge time.Duration) bool {
	p := s.proof.last.Load()
	return s.ctx.Err() == nil && p != nil && proofAge(p.at) <= maxAge && !s.reported(p)
}

// awaitProofThat waits for a proof that counts and returns it. It gives up when the
// gateway takes as long as maxAge to answer.
func (s *Session) awaitProofThat(ctx context.Context, maxAge time.Duration, counts func(*goodProof) bool) (*goodProof, error) {
	before := s.proof.last.Load()
	good := func() *goodProof {
		if p := s.proof.last.Load(); p != nil && counts(p) && !s.reported(p) {
			return p
		}
		return nil
	}
	for {
		if s.ctx.Err() != nil {
			return nil, s.lost()
		}
		if ctx.Err() != nil {
			return nil, context.Cause(ctx)
		}
		if p := good(); p != nil {
			return p, nil
		}
		if p := s.proof.last.Load(); p != nil && p != before && p.took > maxAge-proofSlack && !s.reported(p) {
			return nil, errGatewaySlow
		}
		s.proof.mu.Lock()
		if s.proof.running == nil {
			if good() != nil { // renewed since the look above
				s.proof.mu.Unlock()
				continue
			}
			s.proof.running = make(chan struct{})
			s.proof.begun++
			go s.renewProof(s.proof.running, s.proof.begun)
		}
		running := s.proof.running
		s.proof.mu.Unlock()
		select {
		case <-running:
		case <-ctx.Done():
		case <-s.ctx.Done():
		}
	}
}

// renewProof has the gateway answer again after everything reported so far was
// checked, or ends the session. It ends with the session.
func (s *Session) renewProof(over chan struct{}, renewal uint64) {
	var failure error = &blindError{text: "the proof of the gateway stopped unexpectedly"} // stays if it panics
	from := time.Now()
	last := s.proof.last.Load()
	reported := last != nil && last.reports != s.hub.reports.Count()
	defer func() {
		if s.observer != nil { // before the cancel, after which nobody waits for it
			s.observer.Hold(from, time.Now(), reported, failure == nil)
		}
		if failure != nil {
			s.cancel(failure)
		}
		s.proof.mu.Lock()
		defer s.proof.mu.Unlock()
		s.proof.running = nil
		close(over)
	}()
	defer observability.Recoverer("netguard.renewProof")
	ctx, cancel := context.WithTimeoutCause(s.ctx, settleTimeout, errUnsettled)
	defer cancel()
	for {
		reports, err := s.hub.awaitChecked(ctx, s)
		if err == nil {
			err = s.proveAgain(ctx, reports, renewal)
		}
		if err != nil {
			failure = err
			return
		}
		if s.hub.reports.Count() == reports {
			failure = nil
			return
		}
		reported = true // while the gateway answered: that proof does not count
	}
}

func (s *Session) proveAgain(ctx context.Context, reports, renewal uint64) error {
	b := s.binding
	for try := 1; ; try++ {
		began := time.Now()
		mac, err := s.prove(ctx, b.InterfaceName, b.InterfaceIndex, b.SourceAddress, b.GatewayAddress)
		if err == nil && (len(mac) == 0 || !bytes.Equal(mac, b.GatewayMAC)) {
			return fmt.Errorf("%w: another gateway answers", ErrNetworkChanged)
		}
		if err == nil {
			s.proven(&goodProof{at: began, took: time.Since(began), reports: reports, renewal: renewal})
			return nil
		}
		s.proof.last.Store(nil) // nothing is sent before one succeeds
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		if try == proofTries {
			return fmt.Errorf("%w: %w", ErrNetworkChanged, err)
		}
	}
}

func proofAge(at time.Time) time.Duration {
	now := time.Now()
	return olderOf(now.Sub(at), now.Round(0).Sub(at.Round(0)))
}

// olderOf is the age by the clock that saw more time pass: the monotonic one may
// stand still while the device sleeps, and the wall clock can be set. One that
// was set back tells nothing.
func olderOf(monotonic, wall time.Duration) time.Duration {
	if wall < 0 {
		return math.MaxInt64
	}
	return max(monotonic, wall)
}
