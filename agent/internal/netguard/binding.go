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
	"fmt"
	"net"
	"net/netip"
	"os"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/breeze-rmm/agent/internal/netbind"
	"github.com/breeze-rmm/agent/internal/observability"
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
	// ProofAge is how long ago the last proof that succeeded began, also while a new
	// one is under way. The session sets it.
	ProofAge func() time.Duration
	// Sending is told of each write; nil unless the session has an observer.
	Sending func(kind string)
	// renew is Proven for a connection that is open: it holds nobody back. An Attempt
	// sets it; nil is Proven.
	renew func(ctx context.Context, maxAge time.Duration) error
	// failed is told when the binding itself, and not the target, is why a probe
	// did not run. An Attempt sets it.
	failed func(error)
}

func (b Binding) fail(err error) {
	if b.failed != nil {
		b.failed(err)
	}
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
		return func(string, string, syscall.RawConn) error {
			b.fail(errIncomplete)
			return errIncomplete
		}
	}
	bind := netbind.Control(b.InterfaceIndex, false)
	return func(network, address string, c syscall.RawConn) error {
		err := bind(network, address, c)
		if err != nil {
			b.fail(fmt.Errorf("netguard: a socket could not be bound to the interface: %w", err))
		}
		return err
	}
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
	// Go would send a keep-alive after 15 seconds without traffic, on any proof.
	d := &net.Dialer{Timeout: timeout, Control: b.Control(), KeepAlive: -1}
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
//
// The connection stays behind the guard: it is closed when a report comes in, when ctx
// ends and before its proof is too old, and each write waits for a proof.
func (b Binding) DialTCP(ctx context.Context, address string, timeout time.Duration) (net.Conn, error) {
	return b.dialStream(ctx, "tcp", address, timeout, stream{kind: "tcp", age: ProbeProofAge, connectAge: RepeatedProbeAge(timeout + proofLead)})
}

// DialRequest is DialTCP for a connection whose writes may carry credentials.
func (b Binding) DialRequest(ctx context.Context, address string, timeout time.Duration) (net.Conn, error) {
	return b.dialStream(ctx, "tcp", address, timeout, stream{kind: "http", age: CredentialProofAge, connectAge: CredentialProofAge - proofLead})
}

// stream is what a connection is for: the name of its writes, how old the proof may be
// at most while it is open, and how old when the connect begins.
type stream struct {
	kind            string
	age, connectAge time.Duration
	read            func() // told of each read that brought something; may be nil
}

func (b Binding) dialStream(ctx context.Context, network, address string, timeout time.Duration, use stream) (conn net.Conn, err error) {
	defer b.recovered(&err)
	var held time.Duration
	for left := timeout; ; {
		asked := time.Now()
		if err := b.AwaitProof(ctx, use.connectAge); err != nil {
			return nil, err
		}
		began := time.Now()
		held += began.Sub(asked)
		conn, err := b.dialUntilReport(ctx, network, address, left, use)
		if err == nil {
			return b.gateTCP(ctx, conn, use, held), nil
		}
		if !errors.Is(err, errReported) || ctx.Err() != nil {
			return nil, err
		}
		if left -= time.Since(began); left <= 0 {
			return nil, err
		}
	}
}

func (b Binding) dialUntilReport(ctx context.Context, network, address string, timeout time.Duration, use stream) (net.Conn, error) {
	if b.Reported == nil {
		return nil, errNoProof
	}
	_, next := b.Reported()
	dial, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	defer context.AfterFunc(next, func() { cancel(errReported) })()
	// The system may repeat the SYN for longer. Without a watch, enough of the time is
	// left at the end for the one over the open connection. No timeout is no limit.
	if timeout <= 0 || use.connectAge+timeout > use.age-proofLead {
		defer b.keepProven(dial, use.age, cancel)()
	}
	conn, err := b.plainDialer("tcp", timeout).DialContext(dial, network, address)
	if err != nil {
		if errors.Is(context.Cause(dial), errReported) {
			err = errReported
		}
		if errors.Is(err, syscall.EADDRNOTAVAIL) {
			b.fail(fmt.Errorf("netguard: the proven source address cannot be used: %w", err))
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
	var none context.Context
	return b.resolver(none, b.Nameservers, nil)
}

// LookupResolver asks these servers only, through the bound interface, for a lookup
// that ends with ctx. The resolver's own limits do not run while the guard holds a
// question back. seen, if not nil, notes whether a server answered.
func (b Binding) LookupResolver(ctx context.Context, servers []netip.AddrPort, seen *Answers) *net.Resolver {
	return b.resolver(ctx, servers, seen)
}

// Answers tells what came back from the servers of one resolver.
type Answers struct{ asked, answered atomic.Bool }

// None: servers were asked, and none said that it has the name or that there is no
// such name.
func (a *Answers) None() bool { return a.asked.Load() && !a.answered.Load() }

// resolver takes the servers in turn. Without lookup, each exchange ends with the
// context the resolver gives it, held or not.
func (b Binding) resolver(lookup context.Context, servers []netip.AddrPort, seen *Answers) *net.Resolver {
	if seen == nil {
		seen = &Answers{}
	}
	var turn atomic.Uint32 // moves on when a server fails
	return &net.Resolver{
		PreferGo: true,
		// A server is asked until it fails. Two questions of one lookup run side by side,
		// so a server for each question in turn could give one of them the same dead
		// server again.
		//
		// The address Go chose is one of the system's servers. The dialers here have no
		// resolver of their own: the server is an address.
		Dial: func(exchange context.Context, network, _ string) (_ net.Conn, err error) {
			defer b.recovered(&err)
			if len(servers) == 0 {
				return nil, ErrNoNameserver
			}
			seen.asked.Store(true)
			asking := turn.Load()
			failed := func() { turn.CompareAndSwap(asking, asking+1) }
			server := servers[int(asking%uint32(len(servers)))].String()
			ctx, limit := exchange, time.Duration(0)
			if lookup != nil {
				ctx = lookup
				if end, ok := exchange.Deadline(); ok {
					limit = max(time.Until(end), time.Millisecond)
				}
			}
			if strings.HasPrefix(network, "tcp") {
				conn, err := b.dialStream(ctx, network, server, limit, stream{kind: "dns", age: ProbeProofAge, connectAge: RepeatedProbeAge(limit + proofLead), read: func() { seen.answered.Store(true) }})
				if err != nil {
					failed()
				}
				return conn, err
			}
			asked := time.Now()
			if err := b.AwaitProof(ctx, ProbeProofAge); err != nil {
				return nil, err
			}
			held := time.Since(asked)
			conn, err := b.plainDialer("udp", limit).DialContext(ctx, network, server)
			if err != nil {
				return nil, err
			}
			udp, ok := conn.(*net.UDPConn)
			if !ok {
				_ = conn.Close()
				return nil, errIncomplete
			}
			c := &gatedUDP{UDPConn: udp, gate: gate{b: b, kind: "dns", age: ProbeProofAge, ctx: ctx, held: held}, failed: failed, seen: seen}
			if lookup != nil {
				c.every = repeatAfter
				if end, ok := lookup.Deadline(); ok {
					c.every = min(c.every, max(time.Until(end)/2, 100*time.Millisecond))
				}
				if len(servers) > 1 {
					c.most = serverTime
				}
			}
			// The resolver does not look at ctx while it waits for the answer.
			c.forget = context.AfterFunc(ctx, func() { _ = udp.Close() })
			return c, nil
		},
	}
}

// gate holds each write of an open connection until the gateway is proven. The time
// a write is held is added to the deadline of the connection.
type gate struct {
	b    Binding
	kind string
	age  time.Duration
	ctx  context.Context

	most time.Duration // if not 0, how long an answer may take

	mu       sync.Mutex
	held     time.Duration
	deadline time.Time
}

// serverTime is how long a name server may take when there is another one to ask. Go
// would give the first one 5 seconds, which is all that most checks have.
const serverTime = 2 * time.Second

func (g *gate) setDeadline(t time.Time, set func(time.Time) error) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if most := time.Now().Add(g.most); g.most > 0 && t.After(most) {
		t = most.Add(-g.held) // what was held before is over
	}
	if g.deadline = t; !t.IsZero() {
		t = t.Add(g.held)
	}
	return set(t)
}

// write asks for the proof, takes the last look and writes.
func (g *gate) write(p []byte, set func(time.Time) error, write func([]byte) (int, error)) (n int, err error) {
	defer g.b.recovered(&err)
	for {
		asked := time.Now()
		if err := g.b.AwaitProof(g.ctx, g.age); err != nil {
			return 0, err
		}
		g.mu.Lock()
		g.held += time.Since(asked)
		deadline := g.deadline
		g.mu.Unlock()
		if !deadline.IsZero() {
			if err := g.setDeadline(deadline, set); err != nil {
				return 0, err
			}
		}
		if g.b.MaySend(g.kind) {
			return write(p)
		}
	}
}

// gatedUDP and gatedTCP are not one type: the resolver tells the two apart by
// net.PacketConn.
type gatedUDP struct {
	*net.UDPConn
	gate
	// every is how long an answer may take before the question is sent again; 0 is
	// never. Windows keeps only one datagram for a server whose hardware address it does
	// not know yet, and Go asks two questions at once.
	every    time.Duration
	question []byte // used by the one goroutine of the exchange
	forget   func() bool
	// failed is told at the close unless the server gave an answer that counts.
	failed   func()
	answered atomic.Bool
	seen     *Answers
}

// repeatAfter is how long an answer may take before the question is sent again, or half
// of the time the lookup has left, if that is less.
const repeatAfter = time.Second

func (c *gatedUDP) read(p []byte) (int, error) {
	for c.every > 0 && len(c.question) > 0 {
		c.mu.Lock()
		end := c.deadline
		if !end.IsZero() {
			end = end.Add(c.held)
		}
		c.mu.Unlock()
		wait := time.Now().Add(c.every)
		if !end.IsZero() && !wait.Before(end) {
			if err := c.SetReadDeadline(end); err != nil {
				return 0, err
			}
			break
		}
		if err := c.SetReadDeadline(wait); err != nil {
			return 0, err
		}
		n, err := c.UDPConn.Read(p)
		if !errors.Is(err, os.ErrDeadlineExceeded) {
			return n, err
		}
		// What the guard says ends the exchange. An error of the socket does not: the
		// answer to the first question may still come.
		if _, err := c.write(c.question, c.UDPConn.SetDeadline, func(p []byte) (int, error) {
			_, _ = c.UDPConn.Write(p)
			return len(p), nil
		}); err != nil {
			return 0, err
		}
	}
	return c.UDPConn.Read(p)
}

func (c *gatedUDP) Read(p []byte) (int, error) {
	n, err := c.read(p)
	// The answer code of a DNS header: no error, or no such name.
	if err == nil && n > 3 && (p[3]&0xf == 0 || p[3]&0xf == 3) {
		c.answered.Store(true)
		c.seen.answered.Store(true)
	}
	return n, err
}

func (c *gatedUDP) SetDeadline(t time.Time) error { return c.setDeadline(t, c.UDPConn.SetDeadline) }
func (c *gatedUDP) Write(p []byte) (int, error) {
	c.question = append(c.question[:0], p...)
	return c.write(p, c.UDPConn.SetDeadline, c.UDPConn.Write)
}
func (c *gatedUDP) Close() error {
	c.forget()
	if !c.answered.Load() {
		c.failed()
	}
	return c.UDPConn.Close()
}

// gatedTCP is every open connection of a guarded run. A report closes it, and it is
// never open on a proof older than its limit, because the system sends by itself: it
// repeats what is not acknowledged, and it answers each segment of the other side, also
// on a connection that only reads. The close sends one reset. There are no keep-alives.
type gatedTCP struct {
	net.Conn
	gate
	stop   func() bool // forgets the connection at the hub's alarm
	forget func() bool // and at its context

	read    func()
	overNow func() // ends the watch over the age of the proof
}

func (b Binding) gateTCP(ctx context.Context, conn net.Conn, use stream, held time.Duration) *gatedTCP {
	reported, next := b.Reported()
	c := &gatedTCP{Conn: conn, read: use.read,
		// Below the limit, so that the watch has the time to renew the proof.
		gate: gate{b: b, kind: use.kind, age: use.age - proofLead, ctx: ctx, held: held}}
	c.overNow = b.keepProven(ctx, use.age, func(error) { _ = conn.Close() })
	c.stop = context.AfterFunc(next, func() {
		c.overNow() // first: a proof that is late now is late because of the report
		_ = conn.Close()
	})
	c.forget = context.AfterFunc(ctx, func() { _ = conn.Close() })
	if reported {
		c.overNow()
		_ = conn.Close()
	}
	return c
}

func (c *gatedTCP) SetDeadline(t time.Time) error { return c.setDeadline(t, c.Conn.SetDeadline) }
func (c *gatedTCP) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if n > 0 && c.read != nil {
		c.read()
	}
	return n, err
}
func (c *gatedTCP) Write(p []byte) (int, error) {
	return c.write(p, c.Conn.SetDeadline, c.Conn.Write)
}
func (c *gatedTCP) Close() error {
	c.overNow()
	c.stop()
	c.forget()
	return c.Conn.Close()
}

const (
	// proofLead is how long before the limit an open connection has the gateway
	// answer again, and proofLook how often it looks at the age.
	proofLead = 2 * time.Second
	proofLook = 250 * time.Millisecond
	// proofCut is how long before the limit a connection is cut: a timer can be late.
	proofCut = 100 * time.Millisecond
)

var errNotRenewed = &blindError{text: "the gateway did not answer in time while a connection was open"}

// keepProven keeps what the system sends by itself on an open or opening connection
// within the limit. The proof is renewed from proofLead before its age reaches limit.
// When that does not succeed, cut is called before the last good proof is that old. The
// time counts from that proof, however old it was when the watch began, so whoever
// starts one asks for a proof of at most limit-proofLead first.
//
// The watch ends with ctx, with stop, and with cut.
func (b Binding) keepProven(ctx context.Context, limit time.Duration, cut func(error)) (stop func()) {
	ctx, cancel := context.WithCancel(ctx)
	renew := b.renew
	if renew == nil {
		renew = b.AwaitProof
	}
	pause := func(d time.Duration) error {
		timer := time.NewTimer(d)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			return nil
		}
	}
	watch := func(look func() error) {
		err := func() (err error) {
			defer b.recovered(&err)
			for err == nil {
				err = look()
			}
			return err
		}()
		if ctx.Err() == nil { // else somebody else ended it
			b.fail(err)
			cut(err)
		}
		cancel()
	}
	go watch(func() error {
		if b.ProofAge == nil {
			return errNoProof
		}
		left := limit - proofCut - b.ProofAge()
		if left <= 0 {
			return errNotRenewed
		}
		return pause(min(left, proofLook)) // the age jumps when the device slept
	})
	go watch(func() error {
		if err := renew(ctx, limit-proofLead); err != nil {
			return err
		}
		return pause(proofLook)
	})
	return cancel
}

var errPanicked = errors.New("netguard: the guard stopped on an internal error")

// recovered turns a panic into an error: net and net/http dial and write in
// goroutines of their own, where one would end the process. Only its type is
// reported, because its value may hold what the probe had in hand.
func (b Binding) recovered(err *error) {
	if p := recover(); p != nil {
		observability.ReportPanic("netguard.connection", fmt.Sprintf("guarded connection: %T", p), string(debug.Stack()))
		b.fail(errPanicked)
		*err = errPanicked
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
