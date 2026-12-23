package netguard

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/gatewayproof"
	"github.com/breeze-rmm/agent/internal/observability"
)

// A change without any link event, such as another VLAN on the switch port, is
// seen only by the next proof. So a proof has an age, and nothing is sent on one
// that is too old: the sender waits for a new one.
const (
	// CredentialProofAge is for requests that carry credentials.
	CredentialProofAge = 5 * time.Second
	// ProbeProofAge is for every other probe.
	ProbeProofAge = 15 * time.Second
)

// proofTries: one failed proof may be a lost frame. Nothing is sent between it
// and the next.
const proofTries = 2

// proveGateway is a seam; only tests set it.
var proveGateway = gatewayproof.Prove

var errNoProof = errors.New("netguard: the binding belongs to no session, so nothing proves its gateway")

// AwaitProof returns once the last proof of the gateway is no older than
// maxAge, and has a new one made when it is. An error means: do not send.
func (b Binding) AwaitProof(ctx context.Context, maxAge time.Duration) error {
	if b.Proven == nil {
		return errNoProof
	}
	return b.Proven(ctx, maxAge)
}

// proofState is the last proof of a session, and the one that is under way. All
// senders of the session share them.
type proofState struct {
	mu sync.Mutex
	// at is when the last good proof began; zero after one that failed.
	at      time.Time
	running chan struct{} // closed when the proof under way is over; nil without one
	// begun counts the renewals, and good is the number of the last one that
	// succeeded: a clock may not move between two of them.
	begun, good uint64
}

func (p *proofState) set(at time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.at = at
}

func (s *Session) awaitProof(ctx context.Context, maxAge time.Duration) error {
	return s.awaitProofThat(ctx, func(p *proofState) bool { return proofAge(p.at) <= maxAge })
}

// Reprove has the gateway answer again. A failure ends the session, and the
// error wraps ErrNetworkChanged.
func (s *Session) Reprove(ctx context.Context) error {
	s.proof.mu.Lock()
	asked := s.proof.begun
	s.proof.mu.Unlock()
	err := s.awaitProofThat(ctx, func(p *proofState) bool { return p.good > asked })
	if err != nil && s.ctx.Err() == nil {
		s.cancel(fmt.Errorf("%w: %w", ErrNetworkChanged, err))
	}
	if s.ctx.Err() != nil {
		return s.lost()
	}
	return nil
}

func (s *Session) awaitProofThat(ctx context.Context, counts func(*proofState) bool) error {
	for {
		if s.ctx.Err() != nil {
			return s.lost()
		}
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		s.proof.mu.Lock()
		if counts(&s.proof) {
			s.proof.mu.Unlock()
			return nil
		}
		if s.proof.running == nil {
			s.proof.running = make(chan struct{})
			s.proof.begun++
			go s.renewProof(s.proof.running)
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

// renewProof has the gateway answer again, or ends the session. It ends with
// the session.
func (s *Session) renewProof(over chan struct{}) {
	var failure error = &blindError{text: "the proof of the gateway stopped unexpectedly"} // stays if it panics
	defer func() {
		if failure != nil {
			s.cancel(failure)
		}
		s.proof.mu.Lock()
		defer s.proof.mu.Unlock()
		if failure == nil {
			s.proof.good = s.proof.begun // one at a time: it is this one
		}
		s.proof.running = nil
		close(over)
	}()
	defer observability.Recoverer("netguard.renewProof")
	failure = s.proveAgain()
}

func (s *Session) proveAgain() error {
	b := s.binding
	for try := 1; ; try++ {
		began := time.Now()
		mac, err := s.prove(s.ctx, b.InterfaceName, b.InterfaceIndex, b.SourceAddress, b.GatewayAddress)
		if err == nil && (len(mac) == 0 || !bytes.Equal(mac, b.GatewayMAC)) {
			return fmt.Errorf("%w: another gateway answers", ErrNetworkChanged)
		}
		if err == nil {
			s.proof.set(began)
			return nil
		}
		s.proof.set(time.Time{}) // nothing is sent before one succeeds
		if try == proofTries || s.ctx.Err() != nil {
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
