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

// The seams of this file; only tests set them.
var (
	proveGateway    = gatewayproof.Prove
	readNameservers = liveNameservers
)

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
}

// snapshot is the state of the bound interface that must stay.
type snapshot struct {
	index      uint32
	source     netip.Addr
	prefix     uint8
	gateway    netip.Addr
	gatewayMAC net.HardwareAddr
}

// holds reports whether the interface is still as it was proven. A gateway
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
	attachments, _, err := currentAttachments(s.ctx)
	if len(attachments) == 0 && err != nil {
		return fmt.Errorf("netguard: read network attachments: %w", err)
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
			return s.bind(expected[match], c, mac)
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

func (s *Session) bind(e ExpectedGateway, a netattach.Attachment, mac net.HardwareAddr) error {
	s.binding = Binding{NetworkID: e.NetworkID, GatewayID: e.GatewayID, GatewayAddress: a.GatewayAddress, GatewayMAC: mac,
		InterfaceName: a.InterfaceName, InterfaceIndex: a.InterfaceIndex, SourceAddress: a.LocalAddress,
		Nameservers: readNameservers(s.ctx, a.InterfaceIndex)}
	snap := &snapshot{index: a.InterfaceIndex, source: a.LocalAddress, prefix: a.PrefixLength, gateway: a.GatewayAddress, gatewayMAC: mac}
	s.hub.mu.Lock()
	s.snapshot = snap
	s.hub.mu.Unlock()
	// Reports from here on are measured against the snapshot. One read covers
	// the time before, in which the watcher may not have listened yet.
	if !snap.holds(readAttachments()) {
		s.cancel(ErrNetworkChanged)
	}
	if s.ctx.Err() != nil {
		return context.Cause(s.ctx)
	}
	return nil
}

func (s *Session) prove(ctx context.Context, name string, index uint32, source, gateway netip.Addr) (net.HardwareAddr, error) {
	ctx, cancel := context.WithTimeout(ctx, ProveTimeout)
	defer cancel()
	return proveGateway(ctx, gatewayproof.Interface{Name: name, Index: index, Source: source}, gateway)
}

// Context ends with the session. Its cause is ErrNetworkChanged after a watched
// change and wraps it after a failed Reprove.
func (s *Session) Context() context.Context { return s.ctx }

// Binding is what Begin proved.
func (s *Session) Binding() Binding { return s.binding }

// Reprove has the gateway answer again. Any failure ends the session, and the
// error wraps ErrNetworkChanged.
func (s *Session) Reprove(ctx context.Context) error {
	if s.ctx.Err() != nil {
		return s.lost()
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(s.ctx, cancel)() // a change ends the wait for the answer
	b := s.binding
	mac, err := s.prove(ctx, b.InterfaceName, b.InterfaceIndex, b.SourceAddress, b.GatewayAddress)
	switch {
	case s.ctx.Err() != nil:
	case err != nil:
		s.cancel(fmt.Errorf("%w: %w", ErrNetworkChanged, err))
	case ctx.Err() != nil:
		s.cancel(fmt.Errorf("%w: %w", ErrNetworkChanged, ctx.Err()))
	case len(mac) == 0 || !bytes.Equal(mac, b.GatewayMAC):
		s.cancel(fmt.Errorf("%w: another gateway answers", ErrNetworkChanged))
	}
	if s.ctx.Err() != nil {
		return s.lost()
	}
	return nil
}

// lost is why the session is over, always as ErrNetworkChanged.
func (s *Session) lost() error {
	cause := context.Cause(s.ctx)
	if errors.Is(cause, ErrNetworkChanged) {
		return cause
	}
	return fmt.Errorf("%w: %w", ErrNetworkChanged, cause)
}

// Close ends the session and stops watching for it.
func (s *Session) Close() {
	s.hub.unsubscribe(s)
	s.cancel(context.Canceled)
}
