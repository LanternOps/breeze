package netguard

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors/networkcontext"
	"github.com/breeze-rmm/agent/internal/gatewayproof"
	"github.com/breeze-rmm/agent/internal/netattach"
)

// ProveTimeout bounds one proof. The gateway answers in milliseconds, or in
// about half a second on Windows.
const ProveTimeout = 3 * time.Second

// MaxObserved bounds the gateways a mismatch reports.
const MaxObserved = 8

// ErrNetworkChanged: the interface of a session is not as it was proven, or
// that could not be confirmed.
var ErrNetworkChanged = errors.New("netguard: network changed")

// readNameservers is a seam; only tests set it.
var readNameservers = liveNameservers

// blindError ends a session because the guard cannot see any more whether the
// network changed. To a caller that is ErrNetworkChanged; the text says what it
// is instead.
type blindError struct {
	text  string
	cause error
}

func (e *blindError) Error() string {
	if e.cause == nil {
		return "netguard: " + e.text
	}
	return "netguard: " + e.text + ": " + e.cause.Error()
}

func (e *blindError) Unwrap() []error {
	if e.cause == nil {
		return []error{ErrNetworkChanged}
	}
	return []error{ErrNetworkChanged, e.cause}
}

// readFailure says why the network's state could not be read.
func readFailure(err error) error {
	if errors.Is(err, networkcontext.ErrLimit) {
		return &blindError{text: "the system's network tables are too large to read", cause: err}
	}
	return &blindError{text: "the state of the network could not be read", cause: err}
}

// ObservedGateway is a gateway this device has now. MAC is nil when unknown.
type ObservedGateway struct {
	InterfaceName string
	Address       netip.Addr
	MAC           net.HardwareAddr
}

// MismatchError: no expected gateway answered on this device.
type MismatchError struct {
	Observed []ObservedGateway // at most MaxObserved
}

func (e *MismatchError) Error() string {
	return fmt.Sprintf("netguard: none of the expected gateways answered (%d gateways observed)", len(e.Observed))
}

// Session is one guarded run. It must be closed.
type Session struct {
	hub     *hub
	ctx     context.Context
	cancel  context.CancelCauseFunc
	binding Binding
	// snapshot is what a change is measured against; nil until Begin has proven
	// it. Guarded by hub.mu.
	snapshot *snapshot
	// checked is how many reports the last look at the network knew of that found
	// the session unchanged. Guarded by hub.mu.
	checked uint64
	proof   proofState
	names   nameState
	// linkMoved tells whether the link went up or down since the proof of Begin,
	// where the system counts that; nil elsewhere.
	linkMoved func() bool
	closeLink func()
	observer  *Observer // nil outside the live test
}

// snapshot is the state of the bound interface that must stay.
type snapshot struct {
	index      uint32
	source     netip.Addr
	prefix     uint8
	gateway    netip.Addr
	gatewayMAC net.HardwareAddr
	link       linkState
}

// changed is why the interface is no longer as it was proven, or nil.
func (p *snapshot) changed(now observation) error {
	link, ok := now.links[p.index]
	switch {
	case !ok || !p.link.holds(link):
		return fmt.Errorf("%w: the link of the interface went down", ErrNetworkChanged)
	case p.holds(now.attachments):
		return nil
	case now.err != nil && (len(now.attachments) == 0 || errors.Is(now.err, networkcontext.ErrLimit)):
		return readFailure(now.err)
	}
	return ErrNetworkChanged
}

// holds reports whether the addressing is still as it was proven. A gateway
// without a neighbour entry is no change: entries expire, and the proof on
// Windows deletes the gateway's for a moment.
func (p *snapshot) holds(attachments []netattach.Attachment) bool {
	return slices.ContainsFunc(attachments, func(a netattach.Attachment) bool {
		return a.InterfaceIndex == p.index && a.LocalAddress == p.source && a.PrefixLength == p.prefix && a.GatewayAddress == p.gateway &&
			(a.GatewayMAC == nil || bytes.Equal(a.GatewayMAC, p.gatewayMAC))
	})
}

// Begin selects an attachment whose gateway is expected, has that gateway
// answer now, and watches the interface from then on. A *MismatchError means
// that none of the expected gateways is here; any other error, that this could
// not be told. Nothing but the proof is sent.
//
// The session also ends with ctx.
func Begin(ctx context.Context, expected []ExpectedGateway) (*Session, error) {
	s, err := sharedHub.subscribe(ctx)
	if err != nil {
		return nil, err
	}
	established := false
	defer func() {
		if !established {
			s.Close()
		}
	}()
	if err := s.establish(expected); err != nil {
		return nil, err
	}
	established = true
	return s, nil
}

func (s *Session) establish(expected []ExpectedGateway) error {
	now, err := s.hub.read(s.ctx, nil)
	if err != nil {
		return err
	}
	attachments := now.attachments
	if len(attachments) == 0 && now.err != nil {
		return readFailure(now.err)
	}
	candidates := slices.DeleteFunc(slices.Clone(attachments), func(a netattach.Attachment) bool {
		return !slices.ContainsFunc(expected, func(e ExpectedGateway) bool { return e.Address == a.GatewayAddress })
	})
	slices.SortStableFunc(candidates, func(a, b netattach.Attachment) int {
		if a.Primary != b.Primary {
			if a.Primary {
				return -1
			}
			return 1
		}
		return strings.Compare(a.InterfaceName, b.InterfaceName)
	})

	type place struct {
		index   uint32
		gateway netip.Addr
	}
	proven := map[place]net.HardwareAddr{}
	var failures []error
	for _, c := range candidates {
		// Before the proof: a link that is lost during it must count.
		before, err := s.hub.read(s.ctx, []uint32{c.InterfaceIndex})
		if err != nil {
			return err
		}
		link, ok := before.links[c.InterfaceIndex]
		if !ok {
			failures = append(failures, fmt.Errorf("netguard: the link state of an interface could not be read"))
			continue
		}
		reports := s.hub.reports.Count()
		began := time.Now()
		mac, err := s.prove(s.ctx, c.InterfaceName, c.InterfaceIndex, c.LocalAddress, c.GatewayAddress)
		if s.ctx.Err() != nil {
			return context.Cause(s.ctx)
		}
		if err != nil {
			if !errors.Is(err, gatewayproof.ErrNoAnswer) {
				failures = append(failures, err)
			}
			continue
		}
		proven[place{c.InterfaceIndex, c.GatewayAddress}] = mac
		match := slices.IndexFunc(expected, func(e ExpectedGateway) bool {
			return e.Address == c.GatewayAddress && len(mac) > 0 && bytes.Equal(e.MAC, mac)
		})
		if match >= 0 {
			return s.bind(expected[match], c, mac, link, &goodProof{at: began, took: time.Since(began), reports: reports})
		}
	}
	if len(candidates) > 0 && len(failures) == len(candidates) {
		return errors.Join(failures...)
	}
	mismatch := &MismatchError{Observed: []ObservedGateway{}}
	for _, a := range attachments[:min(len(attachments), MaxObserved)] {
		mac, ok := proven[place{a.InterfaceIndex, a.GatewayAddress}]
		if !ok {
			mac = a.GatewayMAC
		}
		mismatch.Observed = append(mismatch.Observed, ObservedGateway{InterfaceName: a.InterfaceName, Address: a.GatewayAddress, MAC: mac})
	}
	return mismatch
}

func (s *Session) bind(e ExpectedGateway, a netattach.Attachment, mac net.HardwareAddr, link linkState, proof *goodProof) error {
	names, err := s.readNames(a.InterfaceIndex)
	if err != nil {
		return err
	}
	s.names.turn = make(chan struct{}, 1)
	s.names.known.Store(&names)
	s.binding = Binding{NetworkID: e.NetworkID, GatewayID: e.GatewayID, GatewayAddress: a.GatewayAddress, GatewayMAC: mac,
		InterfaceName: a.InterfaceName, InterfaceIndex: a.InterfaceIndex, SourceAddress: a.LocalAddress,
		Nameservers: names.servers, Proven: s.awaitOwnProof, Reported: s.held, ProofAge: s.provenAge}
	if s.observer != nil {
		s.binding.Sending = s.sending
	}
	if link.counted {
		if s.linkMoved, s.closeLink, err = watchCarrier(a.InterfaceName, link.changes); err != nil {
			return readFailure(err)
		}
	}
	s.proven(proof)
	snap := &snapshot{index: a.InterfaceIndex, source: a.LocalAddress, prefix: a.PrefixLength, gateway: a.GatewayAddress, gatewayMAC: mac, link: link}
	s.hub.mu.Lock()
	s.snapshot = snap
	s.hub.mu.Unlock()
	// Reports from here on are measured against the snapshot. One read covers
	// the time before, in which the watcher may not have listened yet.
	reports := s.hub.reports.Count()
	now, err := s.hub.read(s.ctx, []uint32{snap.index})
	if err != nil {
		return err
	}
	if cause := snap.changed(now); cause != nil {
		s.cancel(cause)
	}
	if s.ctx.Err() != nil {
		return context.Cause(s.ctx)
	}
	s.hub.mu.Lock()
	s.checked = max(s.checked, reports)
	s.hub.mu.Unlock()
	return nil
}

func (s *Session) prove(ctx context.Context, name string, index uint32, source, gateway netip.Addr) (_ net.HardwareAddr, err error) {
	ctx, cancel := context.WithTimeout(ctx, ProveTimeout)
	defer cancel()
	if s.observer != nil && s.observer.Proof != nil {
		defer func(at time.Time) { s.observer.Proof(at, err == nil) }(time.Now())
	}
	return proveGateway(ctx, gatewayproof.Interface{Name: name, Index: index, Source: source}, gateway)
}

// Context ends with the session. Its cause is ErrNetworkChanged after a watched
// change and wraps it after a failed Reprove.
func (s *Session) Context() context.Context { return s.ctx }

// Binding is what Begin proved.
func (s *Session) Binding() Binding { return s.binding }

// lost is why the session is over, always as ErrNetworkChanged.
func (s *Session) lost() error {
	cause := context.Cause(s.ctx)
	switch {
	case cause == nil: // it is not over
		return ErrNetworkChanged
	case errors.Is(cause, ErrNetworkChanged):
		return cause
	}
	return fmt.Errorf("%w: %w", ErrNetworkChanged, cause)
}

// Close ends the session and stops watching for it.
func (s *Session) Close() {
	s.hub.unsubscribe(s)
	s.cancel(context.Canceled)
	if s.closeLink != nil {
		s.closeLink()
	}
}
