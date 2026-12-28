package discovery

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/snmppoll"
)

// proofs stands in for the session: it notes the age each probe accepts.
type proofs struct {
	mu   sync.Mutex
	ages []time.Duration
	err  error
}

func (p *proofs) await(ctx context.Context, maxAge time.Duration) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.ages = append(p.ages, maxAge)
	return errors.Join(p.err, ctx.Err())
}

func (p *proofs) asked() []time.Duration {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.ages)
}

// countingConn is an ICMP socket on a network where nothing answers.
type countingConn struct {
	net.PacketConn
	mu       sync.Mutex
	sent     *int
	deadline time.Time
}

func (c *countingConn) SetDeadline(t time.Time) error { c.deadline = t; return nil }
func (c *countingConn) WriteTo(p []byte, _ net.Addr) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	*c.sent++
	return len(p), nil
}
func (c *countingConn) ReadFrom([]byte) (int, net.Addr, error) {
	time.Sleep(time.Until(c.deadline))
	return 0, nil, os.ErrDeadlineExceeded
}
func (c *countingConn) Close() error { return nil }

// Every kind of probe asks for a proof before it sends, and sends nothing when
// there is none.
func TestBoundProbes_NothingIsSentWithoutAProof(t *testing.T) {
	target := []net.IP{net.IPv4(192, 168, 1, 20)}
	_, subnet, _ := net.ParseCIDR("192.168.1.0/29")
	sink, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sink.Close() }()
	received := func() int {
		n := 0
		_ = sink.SetReadDeadline(time.Now().Add(20 * time.Millisecond))
		for {
			if _, _, err := sink.ReadFromUDP(make([]byte, 2048)); err != nil {
				return n
			}
			n++
		}
	}
	for name, c := range map[string]struct {
		age   time.Duration
		probe func(b *netguard.Binding, sent *int)
	}{
		"ping": {netguard.ProbeProofAge, func(b *netguard.Binding, sent *int) {
			openers.listenICMP = func(context.Context, *netguard.Binding) (net.PacketConn, error) {
				return &countingConn{sent: sent}, nil
			}
			pingSweepWith(context.Background(), b, target, time.Millisecond, 1)
		}},
		// The system repeats an unanswered SYN until the timeout.
		"port": {netguard.ProbeProofAge - 2*time.Second, func(b *netguard.Binding, sent *int) {
			openers.dialTCP = func(context.Context, *netguard.Binding, string, time.Duration) (net.Conn, error) {
				*sent++
				return nil, errFixture
			}
			scanPortsWith(context.Background(), b, target, []PortRange{{22, 22}}, 2*time.Second, 1)
		}},
		"name": {netguard.ProbeProofAge, func(b *netguard.Binding, sent *int) {
			openers.lookupAddr = func(context.Context, *netguard.Binding, string) ([]string, error) { *sent++; return nil, errFixture }
			NewScanner(ScanConfig{ResolveHostnames: true, Bind: b}).hostNamer(time.Second)(context.Background(), &DiscoveredHost{IP: "192.168.1.20"})
		}},
		"arp": {netguard.ProbeProofAge, func(b *netguard.Binding, sent *int) {
			sendARPRequests(context.Background(), b, func([]byte) error { *sent++; return nil }, net.HardwareAddr{0, 0x1a, 0x8c, 0, 0, 1}, net.IPv4(192, 168, 1, 57).To4(), subnet, nil)
		}},
		"snmp": {netguard.CredentialDatagramAge, func(b *netguard.Binding, sent *int) {
			loop := loopbackBinding(t)
			loop.Proven = b.Proven
			openers.newSNMPClient = systemNewSNMPClient
			cred := SNMPCredential{Version: "v2c", Community: "fixture", Port: sink.LocalAddr().(*net.UDPAddr).Port, Timeout: 20 * time.Millisecond, Retries: 1}
			discoverSNMPWith(context.Background(), &loop, []net.IP{net.IPv4(127, 0, 0, 1)}, []SNMPCredential{cred}, time.Second, 1)
			*sent += received()
		}},
	} {
		t.Run(name, func(t *testing.T) {
			recordOpeners(t)
			b := fixtureBinding
			p := &proofs{}
			b.Proven = p.await
			sent := 0
			c.probe(&b, &sent)
			ages := p.asked()
			if sent == 0 || len(ages) < sent || slices.Max(ages) != c.age || slices.Min(ages) != c.age {
				t.Fatalf("%d sent, accepted ages %v, want %v", sent, ages, c.age)
			}
			p.err = netguard.ErrNetworkChanged
			sent = 0
			if c.probe(&b, &sent); sent != 0 {
				t.Fatalf("%d sent without a proof", sent)
			}
		})
	}
}

// gate is a session in which a report comes in directly after every proof that was
// accepted, a few times: that is, in the time between the check and the write.
type gate struct {
	mu      sync.Mutex
	reports int
	held    bool
	proofs  int
}

func (g *gate) await(ctx context.Context, _ time.Duration) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.held = false
	g.proofs++
	return ctx.Err()
}

func (g *gate) reported() (bool, context.Context) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.held && g.reports > 0 {
		g.reports--
		g.held = true
	}
	return g.held, context.Background()
}

// Every kind of packet has a last look at the reports directly before its write,
// after the socket is open and the packet is built.
func TestBoundProbes_ReportBetweenTheProofAndTheWriteHoldsIt(t *testing.T) {
	target := []net.IP{net.IPv4(127, 0, 0, 1)}
	_, subnet, _ := net.ParseCIDR("192.168.1.8/32")
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()
	port := listener.Addr().(*net.TCPAddr).Port
	for name, probe := range map[string]func(t *testing.T, b *netguard.Binding) bool{
		"ping": func(_ *testing.T, b *netguard.Binding) bool {
			sent := 0
			openers.listenICMP = func(context.Context, *netguard.Binding) (net.PacketConn, error) {
				return &countingConn{sent: &sent}, nil
			}
			pingSweepWith(context.Background(), b, target, time.Millisecond, 1)
			return sent == 1
		},
		"tcp": func(_ *testing.T, b *netguard.Binding) bool {
			openers.dialTCP = systemDialTCP
			open, missed := scanPortsWith(context.Background(), b, target, []PortRange{{port, port}}, 5*time.Second, 1)
			return len(open) == 1 && len(missed) == 0
		},
		"arp": func(_ *testing.T, b *netguard.Binding) bool {
			sent := 0
			sendARPRequests(context.Background(), b, func([]byte) error { sent++; return nil }, net.HardwareAddr{0, 0x1a, 0x8c, 0, 0, 1}, net.IPv4(192, 168, 1, 57).To4(), subnet, nil)
			return sent == 1
		},
		"snmp": func(t *testing.T, b *netguard.Binding) bool {
			openers.newSNMPClient = systemNewSNMPClient
			cred := SNMPCredential{Version: "v2c", Community: "fixture", Port: int(snmpDevice(t, "SW")), Timeout: time.Second}
			return len(discoverSNMPWith(context.Background(), b, target, []SNMPCredential{cred}, time.Second, 1)) == 1
		},
	} {
		t.Run(name, func(t *testing.T) {
			recordOpeners(t)
			b := loopbackBinding(t)
			g := &gate{reports: 3}
			b.Proven, b.Reported = g.await, g.reported
			b.Sending = func(kind string) {
				g.mu.Lock()
				defer g.mu.Unlock()
				if g.held || kind != name {
					t.Errorf("%s written, held: %v", kind, g.held)
				}
			}
			sent := probe(t, &b)
			g.mu.Lock() // a connection that is being closed may still ask
			defer g.mu.Unlock()
			if !sent || g.reports != 0 || g.proofs < 4 {
				t.Fatalf("not sent after the reports, or not held: %d reports left, %d proofs", g.reports, g.proofs)
			}
		})
	}
}

// The physical walks page on one session, and every page carries the community.
func TestBoundWalk_AsksBeforeEveryRequest(t *testing.T) {
	b := loopbackBinding(t)
	p := &proofs{}
	b.Proven = p.await
	cred := SNMPCredential{Version: "v2c", Community: "fixture", Port: int(snmpDevice(t, "SW")), Timeout: time.Second}
	sess, err := openBoundPhysicalSession(context.Background(), "127.0.0.1", cred, time.Second, &b)
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Close()
	opened := len(p.asked())
	p.mu.Lock()
	p.err = netguard.ErrNetworkChanged
	p.mu.Unlock()
	if _, err := sess.Walk(context.Background(), "1.3.6.1.2.1.2.2.1"); err == nil || opened != 1 || len(p.asked()) < 2 {
		t.Fatal(err, opened, len(p.asked()))
	}
	for _, age := range p.asked() {
		if age != netguard.CredentialDatagramAge {
			t.Fatal(p.asked())
		}
	}
}

func TestSendARPRequests_StopsOnCancel(t *testing.T) {
	_, subnet, _ := net.ParseCIDR("10.1.0.0/16")
	for name, b := range map[string]*netguard.Binding{"bound": &fixtureBinding, "unbound": nil} {
		ctx, cancel := context.WithCancel(context.Background())
		sent := 0
		sendARPRequests(ctx, b, func([]byte) error {
			if sent++; sent == 3 {
				cancel()
			}
			return nil
		}, net.HardwareAddr{0, 0x1a, 0x8c, 0, 0, 1}, net.IPv4(192, 168, 1, 57).To4(), subnet, nil)
		cancel()
		if sent != 3 {
			t.Errorf("%s: %d frames, cancelled after 3", name, sent)
		}
	}
}

// The lookup itself runs in the session's context, not only the loop around it.
func TestBoundOpeners_CancelEndsALookup(t *testing.T) {
	silent, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = silent.Close() }()
	b := loopbackBinding(t)
	b.Nameservers = []netip.AddrPort{silent.LocalAddr().(*net.UDPAddr).AddrPort()}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		_, _, _ = silent.ReadFromUDP(make([]byte, 512))
		cancel()
	}()
	began := time.Now()
	if _, err := systemLookupAddr(ctx, &b, "192.168.1.20"); err == nil || time.Since(began) > 3*time.Second {
		t.Fatal(err, time.Since(began))
	}
}

func TestHostNamer_CountsTimeoutsInARow(t *testing.T) {
	recordOpeners(t)
	lookups := 0
	openers.lookupAddr = func(ctx context.Context, _ *netguard.Binding, _ string) ([]string, error) {
		if lookups++; lookups%boundLookupMaxTimeouts != 0 { // every fifth is answered
			<-ctx.Done()
		}
		return nil, errFixture
	}
	name := boundScanner().hostNamer(time.Millisecond)
	for range 4 * boundLookupMaxTimeouts {
		name(context.Background(), &DiscoveredHost{IP: "192.168.1.20"})
	}
	if lookups != 4*boundLookupMaxTimeouts {
		t.Fatalf("gave up after %d lookups", lookups)
	}
}

func TestGuardedPhysical_LogsNoTargetAndNoCredential(t *testing.T) {
	recordOpeners(t)
	openers.newSNMPClient = systemNewSNMPClient
	var log strings.Builder
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&log, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	b := loopbackBinding(t)
	silent := SNMPCredential{Version: "v2c", Community: "fixture-community", Port: 9, Timeout: 10 * time.Millisecond}
	user := SNMPCredential{Version: "v3", Username: "fixture-user", AuthProtocol: "sha", AuthPassphrase: "fixture-auth-pass", Port: 9, Timeout: 10 * time.Millisecond}
	answers := SNMPCredential{Version: "v2c", Community: "fixture", Port: int(snmpDevice(t, "fixture-name")), Timeout: 50 * time.Millisecond}
	for _, creds := range [][]SNMPCredential{{silent, user}, {answers}} {
		s := NewScanner(ScanConfig{Subnets: []string{"127.0.0.1/32"}, SNMPCredentials: creds, Timeout: 50 * time.Millisecond, Bind: &b})
		if got := s.CollectPhysicalFor(context.Background(), []DiscoveredHost{snmpHost("127.0.0.1")}, []string{SectionLLDP, SectionFDB}, "default"); len(got) != 1 {
			t.Fatal(got)
		}
	}
	if got := log.String(); strings.Contains(got, "127.0.0.1") || strings.Contains(got, "fixture") {
		t.Fatal(got)
	}
}

func TestGuardedTargets(t *testing.T) {
	for name, c := range map[string]struct {
		subnets []string
		want    int
		ok      bool
	}{
		"/24":                {[]string{"192.168.1.0/24"}, 256, true},
		"exactly the limit":  {[]string{"10.1.0.0/16"}, 65536, true},
		"one more":           {[]string{"10.1.0.0/16", "192.168.1.20"}, 0, false},
		"/15":                {[]string{"10.0.0.0/15"}, 0, false},
		"everything":         {[]string{"0.0.0.0/0"}, 0, false},
		"mapped, everything": {[]string{"::ffff:0.0.0.0/64"}, 0, false},
		"many small":         {slices.Repeat([]string{"192.168.1.0/24"}, 257), 0, false},
		"no address of ours": {[]string{"fe80::/64"}, 0, false},
	} {
		for _, deep := range []bool{false, true} {
			s := NewScanner(ScanConfig{Subnets: c.subnets, DeepScan: deep, Bind: &fixtureBinding})
			if n, err := s.GuardedTargetCount(); n != c.want || (err == nil) != c.ok {
				t.Errorf("%s, deep %v: %d, %v", name, deep, n, err)
			}
			if c.ok {
				continue
			}
			rec := recordOpeners(t)
			if _, err := s.ScanContext(context.Background()); err == nil || len(rec.all()) != 0 {
				t.Errorf("%s, deep %v: scanned, %v", name, deep, err)
			}
		}
	}
}

func TestGuardedTargets_AreResolvedOnce(t *testing.T) {
	recordOpeners(t)
	s := boundScanner("port_scan", "snmp")
	if _, err := s.GuardedTargetCount(); err != nil {
		t.Fatal(err)
	}
	first := &s.guarded.ips[0]
	if _, err := s.ScanContext(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CredentialedPassContext(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if &s.guarded.ips[0] != first {
		t.Fatal("the list was built again")
	}
}

// The cost of the rule for a /24 where nothing answers, which takes longest:
// every timeout runs out. The clock is not real, and the stand-in renews a proof
// as the session does: one for all workers, when the last one is too old.
func TestBoundScan_ProofsOfASlash24(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		recordOpeners(t)
		var mu sync.Mutex
		last, renewed, asked := time.Now(), 0, 0
		b := fixtureBinding
		b.Proven = func(ctx context.Context, maxAge time.Duration) error {
			mu.Lock()
			defer mu.Unlock()
			if asked++; time.Since(last) > maxAge {
				last = time.Now()
				renewed++
			}
			return ctx.Err()
		}
		openers.listenICMP = func(context.Context, *netguard.Binding) (net.PacketConn, error) {
			return &countingConn{sent: new(int)}, nil
		}
		openers.dialTCP = func(_ context.Context, _ *netguard.Binding, _ string, timeout time.Duration) (net.Conn, error) {
			time.Sleep(timeout)
			return nil, errFixture
		}
		openers.arpSweep = func(ctx context.Context, b *netguard.Binding, subnets []*net.IPNet, _ map[string]struct{}, timeout time.Duration) (map[string]string, error) {
			sendARPRequests(ctx, b, func([]byte) error { return nil }, net.HardwareAddr{0, 0x1a, 0x8c, 0, 0, 1}, net.IPv4(192, 168, 1, 57).To4(), subnets[0], nil)
			time.Sleep(timeout)
			return nil, nil
		}
		openers.newSNMPClient = func(ctx context.Context, b *netguard.Binding, cfg snmppoll.SNMPClientConfig) (*snmppoll.SNMPClient, error) {
			for range cfg.Retries + 1 {
				if err := boundSNMPConfig(ctx, b, cfg).BeforeSend(); err != nil {
					return nil, err
				}
				time.Sleep(cfg.Timeout)
			}
			return nil, errFixture
		}
		s := NewScanner(ScanConfig{Subnets: []string{"192.168.1.0/24"}, Methods: []string{"arp", "ping", "port_scan", "snmp"}, PortRanges: []string{"22,80,135,139,443,445,3389,8080"},
			SNMPCredentials: []SNMPCredential{{Version: "v2c", Community: "fixture"}, {Version: "v3", Username: "fixture"}}, Bind: &b})
		began := time.Now()
		if _, err := s.ScanContext(context.Background()); err != nil {
			t.Fatal(err)
		}
		inScan, scanTook := renewed, time.Since(began)
		last = time.Now() // the handler proves again between the two
		began = time.Now()
		if _, err := s.CredentialedPassContext(context.Background(), nil); err != nil {
			t.Fatal(err)
		}
		inPass, passTook := renewed-inScan, time.Since(began)
		t.Logf("host scan %s: %d proofs; SNMP with two credentials %s: %d proofs; besides the 3 fixed ones; %d probes asked", scanTook, inScan, passTook, inPass, asked)
		if inScan == 0 || inPass == 0 || inScan > int(scanTook/(10*time.Second))+1 || inPass > int(passTook/netguard.CredentialDatagramAge) {
			t.Fatal("more than one proof for each period, or none")
		}
	})
}
