// Package netguard proves that this device is behind an expected gateway, and
// holds what is sent afterwards to the interface the proof was taken on
// (learned networks, #12369).
//
// A Session is one guarded run: Begin selects an attachment, has its gateway
// answer afresh and returns a Binding; any change to that interface cancels the
// session, and Reprove repeats the proof. Whatever cannot be told is a failure:
// no guarded run goes on in doubt.
package netguard

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/breeze-rmm/agent/internal/netbind"
)

// ExpectedGateway is one gateway a guarded command accepts.
type ExpectedGateway struct {
	NetworkID, GatewayID string
	Address              netip.Addr
	MAC                  net.HardwareAddr
}

// Binding is a proven gateway and the interface it was proven on. Every socket
// of a guarded run is opened through one of its dialers.
type Binding struct {
	NetworkID, GatewayID string
	GatewayAddress       netip.Addr
	GatewayMAC           net.HardwareAddr
	InterfaceName        string
	InterfaceIndex       uint32
	SourceAddress        netip.Addr
	// Nameservers are this interface's DNS servers, never a loopback stub: a
	// socket bound to the interface cannot reach one.
	Nameservers []netip.AddrPort
	// Proven waits until the gateway's last proof is no older than maxAge. The
	// session sets it; see AwaitProof.
	Proven func(ctx context.Context, maxAge time.Duration) error
}

// ErrNoNameserver: the bound interface has no DNS server, so a name cannot be
// looked up through it.
var ErrNoNameserver = errors.New("netguard: no DNS server on the bound interface")

var errIncomplete = errors.New("netguard: the binding names no interface or no source address")

// Control binds a socket to the interface; an incomplete binding fails the open.
func (b Binding) Control() func(network, address string, c syscall.RawConn) error {
	if b.InterfaceIndex == 0 || !b.SourceAddress.Is4() || b.SourceAddress.IsUnspecified() {
		return func(string, string, syscall.RawConn) error { return errIncomplete }
	}
	return netbind.Control(b.InterfaceIndex, false)
}

// Dialer dials TCP from the bound interface and source address.
func (b Binding) Dialer(timeout time.Duration) *net.Dialer {
	d := b.plainDialer("tcp", timeout)
	d.Resolver = b.Resolver()
	return d
}

// UDPDialer dials UDP. Go refuses a TCP local address on a UDP dial, so it is
// not the same dialer.
func (b Binding) UDPDialer(timeout time.Duration) *net.Dialer {
	d := b.plainDialer("udp", timeout)
	d.Resolver = b.Resolver()
	return d
}

func (b Binding) plainDialer(protocol string, timeout time.Duration) *net.Dialer {
	d := &net.Dialer{Timeout: timeout, Control: b.Control()}
	// A multipath connection may open more paths, which nothing binds.
	d.SetMultipathTCP(false)
	source := net.IP(b.SourceAddress.AsSlice())
	if protocol == "udp" {
		d.LocalAddr = &net.UDPAddr{IP: source}
	} else {
		d.LocalAddr = &net.TCPAddr{IP: source}
	}
	return d
}

// ListenConfig listens on the bound interface. The caller names
// SourceAddress as the address to listen on.
func (b Binding) ListenConfig() net.ListenConfig {
	return net.ListenConfig{Control: b.Control()}
}

// Resolver looks names up at Nameservers only, through the bound interface.
func (b Binding) Resolver() *net.Resolver {
	var turn atomic.Uint32
	return &net.Resolver{
		PreferGo: true,
		// The address Go chose is one of the system's servers.
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			if len(b.Nameservers) == 0 {
				return nil, ErrNoNameserver
			}
			server := b.Nameservers[int((turn.Add(1)-1)%uint32(len(b.Nameservers)))]
			if err := b.AwaitProof(ctx, ProbeProofAge); err != nil {
				return nil, err
			}
			// Without a resolver of its own: the server is an address.
			protocol := "udp"
			if len(network) >= 3 && network[:3] == "tcp" {
				protocol = "tcp"
			}
			conn, err := b.plainDialer(protocol, 0).DialContext(ctx, network, server.String())
			if err != nil {
				return nil, err
			}
			// The resolver does not look at ctx while it waits for the answer. It
			// ends ctx itself after each exchange.
			context.AfterFunc(ctx, func() { _ = conn.Close() })
			return conn, nil
		},
	}
}

// Verified is the wire form of the proof (index C3, verifiedNetwork).
func (b Binding) Verified() map[string]any {
	return map[string]any{
		"networkId":      b.NetworkID,
		"gatewayId":      b.GatewayID,
		"gatewayAddress": b.GatewayAddress.String(),
		"gatewayMac":     b.GatewayMAC.String(),
		"interfaceName":  b.InterfaceName,
	}
}
