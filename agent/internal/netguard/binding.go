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
	"strings"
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
	// Reported tells, without waiting, whether a change was reported since that
	// proof. The context ends with the next report. The session sets it.
	Reported func() (held bool, next context.Context)
	// Sending is told of each write; nil unless the session has an observer.
	Sending func(kind string)
}

// errReported: a change was reported before a probe was through. The probe says
// nothing about its target.
var errReported = errors.New("netguard: a network change was reported")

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

// Dialer dials TCP from the bound interface and source address. A connect fails
// when a change was reported since the last proof; DialTCP waits instead.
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
	if protocol != "udp" {
		// The last look comes after the socket is open and held to the interface. Go
		// binds the source address and connects directly after it.
		bind := d.Control
		d.Control = func(network, address string, c syscall.RawConn) error {
			if err := bind(network, address, c); err != nil {
				return err
			}
			// However it is closed, that then sends at most one reset, which the
			// system does not repeat. Go itself closes a connect that a report ends.
			var lingerErr error
			if err := c.Control(func(fd uintptr) { lingerErr = lingerNone(fd) }); err != nil || lingerErr != nil {
				return errors.Join(err, lingerErr)
			}
			if !b.MaySend("tcp") {
				return errReported
			}
			return nil
		}
	}
	source := net.IP(b.SourceAddress.AsSlice())
	if protocol == "udp" {
		d.LocalAddr = &net.UDPAddr{IP: source}
	} else {
		d.LocalAddr = &net.TCPAddr{IP: source}
	}
	return d
}

// DialTCP connects once the gateway is proven, and waits for an answer for that
// long in all. The system repeats an unanswered SYN by itself, so a report closes
// the socket at once; the connect is tried again after the next proof, for the time
// that is left.
func (b Binding) DialTCP(ctx context.Context, address string, timeout time.Duration) (net.Conn, error) {
	for left := timeout; ; {
		if err := b.AwaitProof(ctx, RepeatedProbeAge(timeout)); err != nil {
			return nil, err
		}
		began := time.Now()
		conn, err := b.dialUntilReport(ctx, "tcp", address, left)
		if !errors.Is(err, errReported) || ctx.Err() != nil {
			return conn, err
		}
		if left -= time.Since(began); left <= 0 {
			return nil, err
		}
	}
}

func (b Binding) dialUntilReport(ctx context.Context, network, address string, timeout time.Duration) (net.Conn, error) {
	if b.Reported == nil {
		return nil, errNoProof
	}
	_, next := b.Reported()
	dial, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	defer context.AfterFunc(next, func() { cancel(errReported) })()
	conn, err := b.plainDialer("tcp", timeout).DialContext(dial, network, address)
	if err != nil {
		if errors.Is(context.Cause(dial), errReported) {
			err = errReported
		}
		return nil, err
	}
	return conn, nil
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
			await := func() error { return b.AwaitProof(ctx, ProbeProofAge) }
			if err := await(); err != nil {
				return nil, err
			}
			// Without a resolver of its own: the server is an address.
			var conn net.Conn
			var err error
			if strings.HasPrefix(network, "tcp") {
				if conn, err = b.dialUntilReport(ctx, network, server.String(), 0); err != nil {
					return nil, err
				}
				// The system repeats what is not acknowledged.
				held, next := b.Reported()
				open := conn
				stop := context.AfterFunc(next, func() { _ = open.Close() })
				if held {
					_ = open.Close()
				}
				conn = &gatedTCP{Conn: open, await: await, b: b, stop: stop}
			} else {
				if conn, err = b.plainDialer("udp", 0).DialContext(ctx, network, server.String()); err != nil {
					return nil, err
				}
				udp, ok := conn.(*net.UDPConn)
				if !ok {
					_ = conn.Close()
					return nil, errIncomplete
				}
				conn = &gatedUDP{UDPConn: udp, await: await, b: b}
			}
			// The resolver does not look at ctx while it waits for the answer. It
			// ends ctx itself after each exchange.
			context.AfterFunc(ctx, func() { _ = conn.Close() })
			return conn, nil
		},
	}
}

// gatedUDP and gatedTCP await a proof directly before each question. The resolver
// tells the two apart by net.PacketConn, so they are not one type.
type gatedUDP struct {
	*net.UDPConn
	await func() error
	b     Binding
}

func (c *gatedUDP) Write(p []byte) (int, error) {
	if err := awaitSend(c.await, c.b, "dns"); err != nil {
		return 0, err
	}
	return c.UDPConn.Write(p)
}

type gatedTCP struct {
	net.Conn
	await func() error
	b     Binding
	stop  func() bool // forgets the connection at the hub's alarm
}

func (c *gatedTCP) Close() error {
	c.stop()
	return c.Conn.Close()
}

func (c *gatedTCP) Write(p []byte) (int, error) {
	if err := awaitSend(c.await, c.b, "dns"); err != nil {
		return 0, err
	}
	return c.Conn.Write(p)
}

func awaitSend(await func() error, b Binding, kind string) error {
	for {
		if err := await(); err != nil || b.MaySend(kind) {
			return err
		}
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
