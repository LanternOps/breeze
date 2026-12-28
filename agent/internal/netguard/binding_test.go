package netguard

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

func mustMAC(s string) net.HardwareAddr {
	mac, err := net.ParseMAC(s)
	if err != nil {
		panic(err)
	}
	return mac
}

var fixture = Binding{NetworkID: "n-1", GatewayID: "g-1", GatewayAddress: netip.MustParseAddr("192.168.1.1"),
	GatewayMAC: mustMAC("a4:2b:b0:11:22:9c"), InterfaceName: "Ethernet", InterfaceIndex: 4, SourceAddress: netip.MustParseAddr("192.168.1.57")}

func nothingReported() (bool, context.Context) { return false, context.Background() }

// loopbackBinding binds to the loopback interface; it skips where that needs
// a privilege the test does not have.
func loopbackBinding(t *testing.T) Binding {
	t.Helper()
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback == 0 || iface.Flags&net.FlagUp == 0 {
			continue
		}
		b := Binding{InterfaceName: iface.Name, InterfaceIndex: uint32(iface.Index), SourceAddress: netip.MustParseAddr("127.0.0.1"),
			Proven: func(ctx context.Context, _ time.Duration) error { return ctx.Err() }, Reported: nothingReported, ProofAge: func() time.Duration { return 0 }}
		lc := b.ListenConfig()
		pc, err := lc.ListenPacket(context.Background(), "udp4", "127.0.0.1:0")
		if errors.Is(err, syscall.EPERM) {
			t.Skip("SO_BINDTODEVICE needs CAP_NET_RAW here")
		}
		if err != nil {
			t.Fatal(err)
		}
		_ = pc.Close()
		return b
	}
	t.Skip("no loopback interface that is up")
	return Binding{}
}

// dnsStub answers every PTR question with one name and counts the questions.
type dnsStub struct {
	conn    *net.UDPConn
	queries atomic.Int32
}

func (s *dnsStub) AddrPort() netip.AddrPort { return s.conn.LocalAddr().(*net.UDPAddr).AddrPort() }

func startDNSStub(t *testing.T, name string) *dnsStub {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	s := &dnsStub{conn: conn}
	t.Cleanup(func() { _ = conn.Close() })
	go func() {
		buf := make([]byte, 2048)
		for {
			n, peer, err := conn.ReadFromUDPAddrPort(buf)
			if err != nil {
				return
			}
			var m dnsmessage.Message
			if m.Unpack(buf[:n]) != nil || len(m.Questions) != 1 {
				continue
			}
			s.queries.Add(1)
			reply := dnsmessage.Message{Header: dnsmessage.Header{ID: m.ID, Response: true, RecursionAvailable: true}, Questions: m.Questions,
				Answers: []dnsmessage.Resource{{Header: dnsmessage.ResourceHeader{Name: m.Questions[0].Name, Type: dnsmessage.TypePTR, Class: dnsmessage.ClassINET, TTL: 1},
					Body: &dnsmessage.PTRResource{PTR: dnsmessage.MustNewName(name)}}}}
			if raw, err := reply.Pack(); err == nil {
				_, _ = conn.WriteToUDPAddrPort(raw, peer)
			}
		}
	}()
	return s
}

func TestBinding_Verified(t *testing.T) {
	want := map[string]any{"networkId": "n-1", "gatewayId": "g-1", "gatewayAddress": "192.168.1.1", "gatewayMac": "a4:2b:b0:11:22:9c", "interfaceName": "Ethernet"}
	if got := fixture.Verified(); !reflect.DeepEqual(got, want) {
		t.Fatal(got)
	}
}

func TestBinding_DialersCarrySourceAndControl(t *testing.T) {
	d, u := fixture.Dialer(time.Second), fixture.UDPDialer(time.Second)
	if a, ok := d.LocalAddr.(*net.TCPAddr); !ok || a.IP.String() != "192.168.1.57" || a.Port != 0 || d.Control == nil || d.Resolver == nil || d.Timeout != time.Second {
		t.Fatal(d)
	}
	if a, ok := u.LocalAddr.(*net.UDPAddr); !ok || a.IP.String() != "192.168.1.57" || a.Port != 0 || u.Control == nil || u.Resolver == nil || u.Timeout != time.Second {
		t.Fatal(u)
	}
	// A multipath connection could open a second path on another interface.
	t.Setenv("GODEBUG", "multipathtcp=1")
	if fixture.Dialer(time.Second).MultipathTCP() {
		t.Fatal("the TCP dialer may use a second path")
	}
	lc := fixture.ListenConfig()
	if lc.Control == nil {
		t.Fatal("listen config unbound")
	}
}

// The hook is the one for this interface: an index that does not exist fails.
func TestBinding_ControlUsesTheInterfaceIndex(t *testing.T) {
	b := loopbackBinding(t)
	if index, err := net.InterfaceByIndex(0x7fffff); err == nil {
		t.Skipf("interface %v exists", index)
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	conn, err := b.Dialer(2*time.Second).Dial("tcp4", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
	if runtime.GOOS != "windows" {
		b.InterfaceIndex = 0x7fffff
		for name, d := range map[string]*net.Dialer{"tcp4": b.Dialer(time.Second), "udp4": b.UDPDialer(time.Second)} {
			if conn, err := d.Dial(name, ln.Addr().String()); err == nil {
				_ = conn.Close()
				t.Errorf("%s dialed through a missing interface", name)
			}
		}
		lc := b.ListenConfig()
		if pc, err := lc.ListenPacket(context.Background(), "udp4", "127.0.0.1:0"); err == nil {
			_ = pc.Close()
			t.Error("listened on a missing interface")
		}
	}
}

func TestBinding_ResolverUsesOnlyBoundNameservers(t *testing.T) {
	srv := startDNSStub(t, "DESKTOP-01.")
	b := loopbackBinding(t)
	b.Nameservers = []netip.AddrPort{srv.AddrPort()}
	names, err := b.Resolver().LookupAddr(context.Background(), "192.168.1.20")
	if err != nil || !reflect.DeepEqual(names, []string{"DESKTOP-01."}) || srv.queries.Load() != 1 {
		t.Fatal(names, err, srv.queries.Load())
	}
	b.Nameservers = nil // net.DNSError keeps only the text of a Dial error
	if _, err := b.Resolver().LookupAddr(context.Background(), "192.168.1.20"); err == nil || !strings.Contains(err.Error(), ErrNoNameserver.Error()) {
		t.Fatal(err)
	}
}

// Dial takes the servers in turn and never the address Go chose.
func TestBinding_ResolverDialIgnoresTheChosenAddress(t *testing.T) {
	first, second := startDNSStub(t, "a."), startDNSStub(t, "b.")
	b := loopbackBinding(t)
	b.Nameservers = []netip.AddrPort{first.AddrPort(), second.AddrPort()}
	r := b.Resolver()
	if !r.PreferGo {
		t.Fatal("the system resolver would be used")
	}
	var got []string
	for range 4 {
		conn, err := r.Dial(context.Background(), "udp", "203.0.113.20:53")
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, conn.RemoteAddr().String())
		if !strings.HasPrefix(conn.LocalAddr().String(), "127.0.0.1:") {
			t.Fatalf("source = %s", conn.LocalAddr())
		}
		_ = conn.Close()
	}
	want := []string{first.AddrPort().String(), second.AddrPort().String(), first.AddrPort().String(), second.AddrPort().String()}
	if !slices.Equal(got, want) {
		t.Fatalf("dialed %v, want %v", got, want)
	}
}

func TestBinding_VerifiedDoesNotShareTheMAC(t *testing.T) {
	b := fixture
	b.GatewayMAC = bytes.Clone(fixture.GatewayMAC)
	v := b.Verified()
	b.GatewayMAC[0] = 0
	if v["gatewayMac"] != "a4:2b:b0:11:22:9c" {
		t.Fatal(v)
	}
}

// Index 0 means "any interface" to the socket options of two systems, and no
// source address means "any address": neither may pass for a binding.
func TestBinding_IncompleteBindingOpensNothing(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	noIndex, noSource := loopbackBinding(t), loopbackBinding(t)
	noIndex.InterfaceIndex = 0
	noSource.SourceAddress = netip.Addr{}
	for name, b := range map[string]Binding{"zero": {}, "no index": noIndex, "no source": noSource} {
		if conn, err := b.Dialer(time.Second).Dial("tcp4", ln.Addr().String()); !errors.Is(err, errIncomplete) {
			t.Errorf("%s: tcp err = %v (%v)", name, err, conn)
		}
		if conn, err := b.UDPDialer(time.Second).Dial("udp4", ln.Addr().String()); !errors.Is(err, errIncomplete) {
			t.Errorf("%s: udp err = %v (%v)", name, err, conn)
		}
		lc := b.ListenConfig()
		if pc, err := lc.ListenPacket(context.Background(), "udp4", "127.0.0.1:0"); !errors.Is(err, errIncomplete) {
			t.Errorf("%s: listen err = %v (%v)", name, err, pc)
		}
	}
}

// A name server is a host on the network: the lookup waits for a proof.
func TestBinding_ResolverSendsNothingWithoutAProof(t *testing.T) {
	srv := startDNSStub(t, "DESKTOP-01.")
	b := loopbackBinding(t)
	b.Nameservers = []netip.AddrPort{srv.AddrPort()}
	var asked time.Duration
	b.Proven = func(_ context.Context, maxAge time.Duration) error { asked = maxAge; return ErrNetworkChanged }
	if _, err := b.Resolver().LookupAddr(context.Background(), "192.168.1.20"); err == nil || srv.queries.Load() != 0 || asked != ProbeProofAge {
		t.Fatal(err, srv.queries.Load(), asked)
	}
}

// Go's resolver does not look at its context while it waits for an answer.
func TestBinding_CancelEndsAWaitingLookup(t *testing.T) {
	silent, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = silent.Close() }()
	b := loopbackBinding(t)
	b.Nameservers = []netip.AddrPort{silent.LocalAddr().(*net.UDPAddr).AddrPort()}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	conn, err := b.Resolver().Dial(ctx, "udp", "203.0.113.20:53")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	began := time.Now()
	cancel()
	if _, err := conn.Read(make([]byte, 512)); err == nil || time.Since(began) > 2*time.Second {
		t.Fatal(err, time.Since(began))
	}
}

// Every question waits for a proof directly before it is written, on a socket that
// is already open.
func TestBinding_ReportBeforeAQuestionHoldsIt(t *testing.T) {
	for _, network := range []string{"udp", "tcp"} {
		t.Run(network, func(t *testing.T) {
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = ln.Close() }()
			b := loopbackBinding(t)
			b.renew = func(context.Context, time.Duration) error { return nil }
			b.Nameservers = []netip.AddrPort{ln.Addr().(*net.TCPAddr).AddrPort()}
			held, awaited := false, 0
			b.Reported = func() (bool, context.Context) { return held, context.Background() }
			b.Proven = func(context.Context, time.Duration) error { awaited++; held = false; return nil }
			conn, err := b.Resolver().Dial(t.Context(), network, "203.0.113.20:53")
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conn.Close() }()
			if _, datagrams := conn.(net.PacketConn); datagrams != (network == "udp") {
				t.Fatal("the resolver would frame the question wrongly")
			}
			before := awaited
			held = true
			b.Sending = nil
			if _, err := conn.Write([]byte("question")); err != nil || awaited != before+1 {
				t.Fatal(err, awaited-before)
			}
			if network == "tcp" { // closing it leaves nothing at the hub
				if _ = conn.Close(); conn.(*gatedTCP).stop() {
					t.Fatal("the hub still knew the connection")
				}
			}
		})
	}
}

func TestBinding_DialWithoutTheReportsFails(t *testing.T) {
	b := loopbackBinding(t)
	b.Reported = nil
	if err := b.AwaitProof(context.Background(), time.Hour); !errors.Is(err, errNoProof) {
		t.Fatal(err)
	}
	if b.MaySend("probe") {
		t.Fatal("may send")
	}
	if _, err := b.DialTCP(context.Background(), "127.0.0.1:9", time.Second); !errors.Is(err, errNoProof) {
		t.Fatal(err)
	}
	if _, err := b.Dialer(time.Second).Dial("tcp4", "127.0.0.1:9"); !errors.Is(err, errReported) {
		t.Fatal(err)
	}
}

// Closing a connection of a scan sends one reset, which nothing repeats.
func TestDialTCP_CloseResets(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	conn, err := loopbackBinding(t).DialTCP(t.Context(), ln.Addr().String(), 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	peer, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = peer.Close() }()
	_ = conn.Close()
	_ = peer.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := peer.Read(make([]byte, 1)); err == nil || errors.Is(err, io.EOF) {
		t.Fatal(err)
	}
}

// A keep-alive would leave on a proof of any age.
func TestDialers_SendNoKeepAlives(t *testing.T) {
	b := loopbackBinding(t)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	address := ln.Addr().String()
	for name, dial := range map[string]func() (net.Conn, error){
		"check":   func() (net.Conn, error) { return b.DialTCP(t.Context(), address, 5*time.Second) },
		"request": func() (net.Conn, error) { return b.DialRequest(t.Context(), address, 5*time.Second) },
		"dialer":  func() (net.Conn, error) { return b.Dialer(5*time.Second).Dial("tcp4", address) },
		"dns": func() (net.Conn, error) {
			return b.LookupResolver(t.Context(), []netip.AddrPort{netip.MustParseAddrPort(address)}, nil).Dial(t.Context(), "tcp", "203.0.113.20:53")
		},
	} {
		conn, err := dial()
		if err != nil {
			t.Fatal(name, err)
		}
		defer func() { _ = conn.Close() }()
		if gated, ok := conn.(*gatedTCP); ok {
			conn = gated.Conn
		}
		raw, err := conn.(*net.TCPConn).SyscallConn()
		if err != nil {
			t.Fatal(name, err)
		}
		on, optErr := -1, error(nil)
		if err := raw.Control(func(fd uintptr) { on, optErr = keepAlive(fd) }); err != nil || optErr != nil || on != 0 {
			t.Errorf("%s: SO_KEEPALIVE = %d (%v, %v)", name, on, err, optErr)
		}
	}
}
