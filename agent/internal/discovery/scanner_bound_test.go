package discovery

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/netip"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gosnmp/gosnmp"

	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/snmppoll"
)

type openRecord struct {
	kind, address string
	b             *netguard.Binding
}

type openRecorder struct {
	mu   sync.Mutex
	list []openRecord
}

func (r *openRecorder) add(kind, address string, b *netguard.Binding) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.list = append(r.list, openRecord{kind, address, b})
}

func (r *openRecorder) all() []openRecord {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.list)
}

func (r *openRecorder) count(kind string) int { return r.countAddr(kind, "") }

func (r *openRecorder) countAddr(kind, address string) int {
	n := 0
	for _, o := range r.all() {
		if o.kind == kind && (address == "" || o.address == address) {
			n++
		}
	}
	return n
}

var errFixture = errors.New("nothing there")

// recordOpeners replaces every opener. 192.168.1.20 has port 22 open, a
// neighbour entry and a name; nothing else answers.
func recordOpeners(t *testing.T) *openRecorder {
	t.Helper()
	rec := &openRecorder{}
	prev := openers
	t.Cleanup(func() { openers = prev })
	openers = probeOpeners{
		checkBinding: func(_ context.Context, b *netguard.Binding) error {
			rec.add("checkBinding", "", b)
			return nil
		},
		dialTCP: func(_ context.Context, b *netguard.Binding, address string, _ time.Duration) (net.Conn, error) {
			rec.add("dialTCP", address, b)
			if address != "192.168.1.20:22" {
				return nil, errFixture
			}
			near, far := net.Pipe()
			_ = far.Close()
			return near, nil
		},
		listenICMP: func(_ context.Context, b *netguard.Binding) (net.PacketConn, error) {
			rec.add("listenICMP", "", b)
			return nil, errFixture
		},
		newSNMPClient: func(_ context.Context, b *netguard.Binding, cfg snmppoll.SNMPClientConfig) (*snmppoll.SNMPClient, error) {
			rec.add("newSNMPClient", cfg.Target, b)
			return nil, errFixture
		},
		lookupAddr: func(_ context.Context, b *netguard.Binding, ip string) ([]string, error) {
			rec.add("lookupAddr", ip, b)
			return []string{"DESKTOP-01."}, nil
		},
		neighbors: func(_ context.Context, b *netguard.Binding) map[string]string {
			rec.add("neighbors", "", b)
			return map[string]string{"192.168.1.20": "00:1a:8c:00:00:01"}
		},
		arpSweep: func(_ context.Context, b *netguard.Binding, _ []*net.IPNet, _ map[string]struct{}, _ time.Duration) (map[string]string, error) {
			rec.add("arpSweep", "", b)
			return map[string]string{}, nil
		},
	}
	return rec
}

func assertBound(t *testing.T, rec *openRecorder) {
	t.Helper()
	for _, r := range rec.all() {
		if r.b == nil || r.b.InterfaceIndex != 4 || r.b.SourceAddress != fixtureBinding.SourceAddress {
			t.Errorf("%s opened without the scan's binding", r.kind)
		}
	}
}

func boundScanner(methods ...string) *Scanner {
	b := fixtureBinding
	return NewScanner(ScanConfig{Subnets: []string{"192.168.1.20/32"}, Methods: methods, PortRanges: []string{"22"}, SNMPCommunities: []string{"fixture"},
		ResolveHostnames: true, IdentifyOS: true, Timeout: time.Second, Bind: &b})
}

func snmpHost(ip string) DiscoveredHost {
	return DiscoveredHost{IP: ip, Methods: []string{"snmp"}, SNMPData: &SNMPInfo{SysName: "SW"}}
}

func TestBoundScan_EveryOpenUsesTheBinding(t *testing.T) {
	rec := recordOpeners(t)
	s := boundScanner("arp", "ping", "port_scan", "snmp")
	hosts, err := s.ScanContext(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	hosts, err = s.CredentialedPassContext(context.Background(), hosts)
	if err != nil {
		t.Fatal(err)
	}
	afterPass := rec.count("newSNMPClient")
	_ = s.CollectPhysicalFor(context.Background(), []DiscoveredHost{snmpHost("192.168.1.20")}, []string{SectionLLDP}, "default")
	for _, k := range []string{"arpSweep", "listenICMP", "dialTCP", "neighbors", "lookupAddr", "newSNMPClient"} {
		if rec.count(k) == 0 {
			t.Errorf("%s never reached the seam", k)
		}
	}
	if afterPass == 0 || rec.count("newSNMPClient") <= afterPass {
		t.Errorf("SNMP sessions: %d in the pass, %d with the physical collection", afterPass, rec.count("newSNMPClient"))
	}
	assertBound(t, rec)
	if len(hosts) != 1 || hosts[0].Hostname != "DESKTOP-01" || hosts[0].MAC != "00:1a:8c:00:00:01" || hosts[0].OSFingerprint != "Unix" ||
		!reflect.DeepEqual(hosts[0].OpenPorts, []OpenPort{{Port: 22, Service: "ssh"}}) || !reflect.DeepEqual(hosts[0].Methods, []string{"port_scan"}) {
		t.Fatal(hosts)
	}
}

func TestScanContext_OpensNoSNMPClient(t *testing.T) {
	rec := recordOpeners(t)
	if _, err := boundScanner("arp", "ping", "port_scan", "snmp").ScanContext(context.Background()); err != nil {
		t.Fatal(err)
	}
	if n := rec.count("newSNMPClient"); n != 0 {
		t.Fatalf("%d SNMP sessions before the second proof", n)
	}
}

func TestCredentialedPass_WithoutSNMPOpensNothing(t *testing.T) {
	rec := recordOpeners(t)
	in := []DiscoveredHost{{IP: "192.168.1.20", Methods: []string{"ping"}}}
	if got, err := boundScanner("ping").CredentialedPassContext(context.Background(), in); err != nil || !reflect.DeepEqual(got, in) || len(rec.all()) != 0 {
		t.Fatal(got, err, rec.all())
	}
}

// blockOn waits for the context, and tells when the first caller waits.
func blockOn(entered chan<- struct{}) func(context.Context) error {
	return func(ctx context.Context) error {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-ctx.Done()
		return ctx.Err()
	}
}

// waitingConn answers nothing; a read ends only when it is closed.
type waitingConn struct {
	net.PacketConn
	closed chan struct{}
	once   sync.Once
	read   func()
}

func (c *waitingConn) SetDeadline(time.Time) error               { return nil }
func (c *waitingConn) WriteTo(p []byte, _ net.Addr) (int, error) { return len(p), nil }
func (c *waitingConn) ReadFrom([]byte) (int, net.Addr, error) {
	c.read()
	<-c.closed
	return 0, nil, net.ErrClosed
}
func (c *waitingConn) Close() error { c.once.Do(func() { close(c.closed) }); return nil }

func cancelOnce(t *testing.T, entered <-chan struct{}) context.Context {
	t.Helper()
	ctx, cancel := context.WithCancelCause(context.Background())
	t.Cleanup(func() { cancel(nil) })
	go func() { <-entered; cancel(netguard.ErrNetworkChanged) }()
	return ctx
}

func noNewGoroutines(t *testing.T, before int) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); runtime.NumGoroutine() > before; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%d goroutines, %d before", runtime.NumGoroutine(), before)
		}
	}
}

// Each stage is cancelled while it waits for the network. 254 targets with 8
// workers: the producer is waiting too.
func TestBoundScan_CancelEndsEveryStage(t *testing.T) {
	scan := func(s *Scanner, ctx context.Context) ([]DiscoveredHost, error) { return s.ScanContext(ctx) }
	pass := func(s *Scanner, ctx context.Context) ([]DiscoveredHost, error) {
		return s.CredentialedPassContext(ctx, []DiscoveredHost{{IP: "192.168.1.20"}})
	}
	for name, c := range map[string]struct {
		method string
		run    func(*Scanner, context.Context) ([]DiscoveredHost, error)
		block  func(wait func(context.Context) error)
	}{
		"arp": {"arp", scan, func(wait func(context.Context) error) {
			openers.arpSweep = func(ctx context.Context, _ *netguard.Binding, _ []*net.IPNet, _ map[string]struct{}, _ time.Duration) (map[string]string, error) {
				return map[string]string{"192.168.1.20": "00:1a:8c:00:00:01"}, wait(ctx)
			}
		}},
		"ping": {"ping", scan, func(wait func(context.Context) error) {
			openers.listenICMP = func(ctx context.Context, _ *netguard.Binding) (net.PacketConn, error) {
				var once sync.Once
				return &waitingConn{closed: make(chan struct{}), read: func() { once.Do(func() { go func() { _ = wait(ctx) }() }) }}, nil
			}
		}},
		"ports": {"port_scan", scan, func(wait func(context.Context) error) {
			openers.dialTCP = func(ctx context.Context, _ *netguard.Binding, _ string, _ time.Duration) (net.Conn, error) {
				return nil, wait(ctx)
			}
		}},
		"hostnames": {"port_scan", scan, func(wait func(context.Context) error) {
			openers.lookupAddr = func(ctx context.Context, _ *netguard.Binding, _ string) ([]string, error) { return nil, wait(ctx) }
		}},
		"snmp": {"snmp", pass, func(wait func(context.Context) error) {
			openers.newSNMPClient = func(ctx context.Context, _ *netguard.Binding, _ snmppoll.SNMPClientConfig) (*snmppoll.SNMPClient, error) {
				return nil, wait(ctx)
			}
		}},
	} {
		t.Run(name, func(t *testing.T) {
			recordOpeners(t)
			before := runtime.NumGoroutine()
			entered := make(chan struct{}, 1)
			c.block(blockOn(entered))
			b := fixtureBinding
			s := NewScanner(ScanConfig{Subnets: []string{"192.168.1.0/24"}, Methods: []string{c.method}, PortRanges: []string{"22"}, SNMPCommunities: []string{"fixture"},
				ResolveHostnames: true, Timeout: time.Hour, Concurrency: 8, Bind: &b})
			hosts, err := c.run(s, cancelOnce(t, entered))
			if hosts != nil || err != netguard.ErrNetworkChanged {
				t.Fatal(hosts, err)
			}
			noNewGoroutines(t, before)
		})
	}
}

// A cancel during the last stage is seen as well.
func TestScanContext_CancelAtTheEndReturnsNoHosts(t *testing.T) {
	recordOpeners(t)
	ctx, cancel := context.WithCancelCause(context.Background())
	openers.lookupAddr = func(context.Context, *netguard.Binding, string) ([]string, error) {
		cancel(netguard.ErrNetworkChanged)
		return []string{"DESKTOP-01."}, nil
	}
	if hosts, err := boundScanner("port_scan").ScanContext(ctx); hosts != nil || err != netguard.ErrNetworkChanged {
		t.Fatal(hosts, err)
	}
	rec := recordOpeners(t)
	if hosts, err := boundScanner("arp", "ping", "port_scan").ScanContext(ctx); hosts != nil || err != netguard.ErrNetworkChanged || len(rec.all()) != 0 {
		t.Fatal("a cancelled scan started", hosts, err, rec.all())
	}
	if hosts, err := boundScanner("snmp").CredentialedPassContext(ctx, []DiscoveredHost{{IP: "192.168.1.20"}}); hosts != nil || err != netguard.ErrNetworkChanged || len(rec.all()) != 0 {
		t.Fatal("a cancelled pass started", hosts, err, rec.all())
	}
	if got := boundScanner("snmp").CollectPhysicalFor(ctx, []DiscoveredHost{snmpHost("192.168.1.20")}, []string{SectionLLDP}, "default"); got != nil || len(rec.all()) != 0 {
		t.Fatal("a cancelled collection started", got, rec.all())
	}
}

// Probes that cannot be sent must not make the network look empty.
func TestBoundScan_FailsWhenNoSocketOpens(t *testing.T) {
	refused := errors.New("refused by the system")
	known := []DiscoveredHost{{IP: "192.168.1.20", Methods: []string{"ping"}}}
	rec := recordOpeners(t)
	openers.checkBinding = func(context.Context, *netguard.Binding) error { return refused }
	if hosts, err := boundScanner("arp", "ping", "port_scan").ScanContext(context.Background()); hosts != nil || !errors.Is(err, refused) || len(rec.all()) != 0 {
		t.Fatal(hosts, err, rec.all())
	}
	if hosts, err := boundScanner("snmp").CredentialedPassContext(context.Background(), known); hosts != nil || !errors.Is(err, refused) || len(rec.all()) != 0 {
		t.Fatal(hosts, err, rec.all())
	}
	// Without a port scan, nothing makes up for a ping that cannot be sent.
	recordOpeners(t)
	if hosts, err := boundScanner("ping").ScanContext(context.Background()); hosts != nil || !errors.Is(err, errFixture) {
		t.Fatal(hosts, err)
	}
}

func TestSystemCheckBinding_FailsOnAMissingInterface(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows may take an index that does not exist")
	}
	b := fixtureBinding
	b.InterfaceIndex, b.SourceAddress = 1<<30, netip.MustParseAddr("127.0.0.1")
	if err := systemCheckBinding(context.Background(), &b); err == nil {
		t.Fatal("a socket opened on an interface that does not exist")
	}
	if err := systemCheckBinding(context.Background(), &netguard.Binding{}); err == nil {
		t.Fatal("a socket opened without an interface")
	}
}

func TestBoundScan_GivesUpOnDNSThatDoesNotAnswer(t *testing.T) {
	recordOpeners(t)
	lookups, wait := 0, false
	openers.lookupAddr = func(ctx context.Context, _ *netguard.Binding, _ string) ([]string, error) {
		lookups++
		if wait {
			<-ctx.Done()
		}
		return nil, errFixture
	}
	name := boundScanner().hostNamer(10 * time.Millisecond)
	ask := func(times int) {
		for range times {
			name(context.Background(), &DiscoveredHost{IP: "192.168.1.20"})
		}
	}
	ask(20) // answered, though without a name
	if lookups != 20 {
		t.Fatalf("%d of 20 lookups", lookups)
	}
	lookups, wait = 0, true
	ask(20)
	if lookups != boundLookupMaxTimeouts {
		t.Fatalf("%d lookups without an answer, want %d", lookups, boundLookupMaxTimeouts)
	}
}

// The value of a panic in a guarded probe reaches no log.
func TestRunProbe_GuardedPanicLogsNoValue(t *testing.T) {
	var log strings.Builder
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&log, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	runProbe("test.worker", true, func() { panic("community s3cret") })
	if got := log.String(); strings.Contains(got, "s3cret") || !strings.Contains(got, "test.worker") {
		t.Fatal(got)
	}
}

func TestScanContext_RequiresBind(t *testing.T) {
	rec := recordOpeners(t)
	s := NewScanner(ScanConfig{Subnets: []string{"192.168.1.20/32"}})
	if hosts, err := s.ScanContext(context.Background()); hosts != nil || !errors.Is(err, ErrScanNotBound) {
		t.Fatal(hosts, err)
	}
	if hosts, err := s.CredentialedPassContext(context.Background(), []DiscoveredHost{{IP: "192.168.1.20"}}); hosts != nil || !errors.Is(err, ErrScanNotBound) {
		t.Fatal(hosts, err)
	}
	if len(rec.all()) != 0 {
		t.Fatal(rec.all())
	}
}

// The unbound scan is not a way around the binding.
func TestScan_RefusesABinding(t *testing.T) {
	rec := recordOpeners(t)
	if hosts, err := boundScanner("ping", "port_scan").Scan(); hosts != nil || err == nil || len(rec.all()) != 0 {
		t.Fatal(hosts, err, rec.all())
	}
}

func TestScanContext_BadPortsSendNothing(t *testing.T) {
	rec, b := recordOpeners(t), fixtureBinding
	s := NewScanner(ScanConfig{Subnets: []string{"192.168.1.20/32"}, Methods: []string{"arp", "ping", "port_scan"}, PortRanges: []string{"x"}, Bind: &b})
	if hosts, err := s.ScanContext(context.Background()); hosts != nil || err == nil || len(rec.all()) != 0 {
		t.Fatal(hosts, err, rec.all())
	}
}

func TestBoundScan_RoutedRangeStillScanned(t *testing.T) { // spec 7.2 step 3
	rec, b := recordOpeners(t), fixtureBinding // bound to 192.168.1.57 on index 4
	s := NewScanner(ScanConfig{Subnets: []string{"10.1.2.20/32"}, Methods: []string{"ping", "port_scan"}, PortRanges: []string{"22"}, Bind: &b})
	if _, err := s.ScanContext(context.Background()); err != nil {
		t.Fatal(err)
	}
	if rec.countAddr("dialTCP", "10.1.2.20:22") != 1 || rec.count("listenICMP") == 0 {
		t.Fatal(rec.all())
	}
	assertBound(t, rec)
}

func TestScan_UnboundOpensWithNilBinding(t *testing.T) {
	rec := recordOpeners(t)
	s := NewScanner(ScanConfig{Subnets: []string{"192.168.1.20/32"}, Methods: []string{"arp", "ping", "port_scan", "snmp"}, PortRanges: []string{"22"},
		SNMPCommunities: []string{"fixture"}, ResolveHostnames: true})
	hosts, err := s.Scan()
	if err != nil || len(hosts) != 1 {
		t.Fatal(hosts, err)
	}
	_ = s.CollectPhysicalFor(context.Background(), []DiscoveredHost{snmpHost("192.168.1.20")}, []string{SectionLLDP}, "default")
	for _, k := range []string{"arpSweep", "listenICMP", "dialTCP", "neighbors", "lookupAddr", "newSNMPClient"} {
		if rec.count(k) == 0 {
			t.Errorf("%s never reached the seam", k)
		}
	}
	for _, r := range rec.all() {
		if r.b != nil {
			t.Errorf("%s got a binding", r.kind)
		}
	}
}

func TestPingSweepBound(t *testing.T) {
	rec := recordOpeners(t)
	if got := PingSweepBound(context.Background(), fixtureBinding, []net.IP{net.IPv4(192, 168, 1, 20)}, time.Second, 2); len(got) != 0 || rec.count("listenICMP") != 1 {
		t.Fatal(got, rec.all())
	}
	assertBound(t, rec)
}

// snmpDevice answers every GET on a loopback port.
func snmpDevice(t *testing.T, sysName string) uint16 {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	go func() {
		buf := make([]byte, 4096)
		decoder := &gosnmp.GoSNMP{Version: gosnmp.Version2c, Community: "fixture"}
		for {
			n, peer, err := conn.ReadFromUDP(buf)
			if err != nil {
				return
			}
			p, err := decoder.SnmpDecodePacket(buf[:n])
			if err != nil {
				continue
			}
			p.PDUType = gosnmp.GetResponse
			for i := range p.Variables {
				p.Variables[i].Type, p.Variables[i].Value = gosnmp.OctetString, []byte(sysName)
			}
			if raw, err := p.MarshalMsg(); err == nil {
				_, _ = conn.WriteToUDP(raw, peer)
			}
		}
	}()
	return uint16(conn.LocalAddr().(*net.UDPAddr).Port)
}

// The credentialed pass merges as Scan does: an SNMP answer completes a host,
// and a host that only SNMP found gets its name and MAC too.
func TestCredentialedPass_MergesLikeScan(t *testing.T) {
	rec, port := recordOpeners(t), snmpDevice(t, "Linux edge")
	openers.newSNMPClient = func(ctx context.Context, b *netguard.Binding, cfg snmppoll.SNMPClientConfig) (*snmppoll.SNMPClient, error) {
		rec.add("newSNMPClient", cfg.Target, b)
		if cfg.Target == "192.168.1.22" {
			return nil, errFixture
		}
		cfg.Target, cfg.Port, cfg.Context = "127.0.0.1", port, ctx
		return snmppoll.NewClient(cfg)
	}
	openers.neighbors = func(_ context.Context, b *netguard.Binding) map[string]string {
		rec.add("neighbors", "", b)
		return map[string]string{"192.168.1.20": "00:1a:8c:00:00:01", "192.168.1.21": "3c:37:86:aa:bb:10", "192.168.1.99": "3c:37:86:aa:bb:10"}
	}
	b := fixtureBinding
	s := NewScanner(ScanConfig{Subnets: []string{"192.168.1.20/30"}, Methods: []string{"snmp"}, SNMPCommunities: []string{"fixture"}, ExcludeIPs: []string{"192.168.1.23"},
		ResolveHostnames: true, IdentifyOS: true, Bind: &b})
	known := []DiscoveredHost{{IP: "192.168.1.20", MAC: "a4:2b:b0:11:22:9c", Hostname: "LAPTOP-JS", Methods: append(make([]string, 0, 4), "ping"), ResponseTimeMs: 2}, {IP: "192.168.1.22", Methods: []string{"ping"}}}
	got, err := s.CredentialedPassContext(context.Background(), known)
	if err != nil || len(got) != 3 {
		t.Fatal(got, err)
	}
	if h := got[0]; h.IP != "192.168.1.20" || h.Hostname != "LAPTOP-JS" || h.MAC != "a4:2b:b0:11:22:9c" || h.SNMPData == nil || h.OSFingerprint != "Linux" ||
		!reflect.DeepEqual(h.Methods, []string{"ping", "snmp"}) || h.ResponseTimeMs != 2 {
		t.Errorf("known host: %+v", h)
	}
	if h := got[1]; h.IP != "192.168.1.21" || h.Hostname != "DESKTOP-01" || h.MAC != "3c:37:86:aa:bb:10" || h.SNMPData == nil || !reflect.DeepEqual(h.Methods, []string{"snmp"}) || h.AssetType == "" {
		t.Errorf("host found by SNMP: %+v", h)
	}
	if h := got[2]; h.IP != "192.168.1.22" || h.SNMPData != nil || !reflect.DeepEqual(h.Methods, []string{"ping"}) {
		t.Errorf("silent host: %+v", h)
	}
	if known[0].SNMPData != nil || len(known[0].Methods) != 1 || rec.count("lookupAddr") != 1 || rec.countAddr("newSNMPClient", "192.168.1.23") != 0 {
		t.Errorf("caller's hosts changed, or a known host was looked up again: %+v %d", known[0], rec.count("lookupAddr"))
	}
	assertBound(t, rec)
}

// A panic in a probe costs that target. It ends neither the agent nor the scan,
// and leaves nothing behind.
func TestBoundScan_PanicInAProbe(t *testing.T) {
	recordOpeners(t)
	before := runtime.NumGoroutine()
	dial := openers.dialTCP
	openers.dialTCP = func(ctx context.Context, b *netguard.Binding, address string, timeout time.Duration) (net.Conn, error) {
		if !strings.HasPrefix(address, "192.168.1.20:") {
			panic("dial")
		}
		return dial(ctx, b, address, timeout)
	}
	var conns sync.Map
	openers.listenICMP = func(context.Context, *netguard.Binding) (net.PacketConn, error) {
		c := &waitingConn{closed: make(chan struct{}), read: func() { panic("read") }}
		conns.Store(c, true)
		return c, nil
	}
	openers.newSNMPClient = func(context.Context, *netguard.Binding, snmppoll.SNMPClientConfig) (*snmppoll.SNMPClient, error) {
		panic("snmp")
	}
	b := fixtureBinding
	s := NewScanner(ScanConfig{Subnets: []string{"192.168.1.0/26"}, Methods: []string{"ping", "port_scan", "snmp"}, PortRanges: []string{"22"}, SNMPCommunities: []string{"fixture"}, Concurrency: 4, Bind: &b})
	hosts, err := s.ScanContext(context.Background())
	if err != nil || len(hosts) != 1 || hosts[0].IP != "192.168.1.20" {
		t.Fatal(hosts, err)
	}
	if hosts, err = s.CredentialedPassContext(context.Background(), hosts); err != nil || len(hosts) != 1 {
		t.Fatal(hosts, err)
	}
	got := s.CollectPhysicalFor(context.Background(), []DiscoveredHost{snmpHost("192.168.1.20")}, []string{SectionLLDP, SectionFDB}, "default")
	if len(got) != 1 || got[0].Target != "192.168.1.20" || got[0].CapturedAt.IsZero() || len(got[0].Sections) != 2 || got[0].Sections[0].Outcome != OutcomeFailed {
		t.Fatalf("%+v", got)
	}
	conns.Range(func(c, _ any) bool {
		select {
		case <-c.(*waitingConn).closed:
		default:
			t.Error("a socket was left open")
		}
		return true
	})
	noNewGoroutines(t, before)
}

type panickingSession struct {
	physicalSession
	closed bool
}

func (*panickingSession) Walk(context.Context, string) ([]gosnmp.SnmpPDU, error) { panic("walk") }
func (*panickingSession) WalkBounded(context.Context, string, int) ([]gosnmp.SnmpPDU, bool, error) {
	panic("walk")
}
func (p *panickingSession) Close() { p.closed = true }

func TestCollectPhysical_PanicClosesTheSession(t *testing.T) {
	prev := openPhysicalSession
	t.Cleanup(func() { openPhysicalSession = prev })
	session := &panickingSession{}
	openPhysicalSession = func(string, SNMPCredential, time.Duration) (physicalSession, error) { return session, nil }
	s := NewScanner(ScanConfig{Subnets: []string{"192.168.1.20/32"}, SNMPCommunities: []string{"fixture"}})
	got := s.CollectPhysicalFor(context.Background(), []DiscoveredHost{snmpHost("192.168.1.20")}, []string{SectionLLDP}, "default")
	if !session.closed || len(got) != 1 || len(got[0].Sections) != 1 || got[0].Sections[0].Outcome != OutcomeFailed {
		t.Fatalf("closed=%v %+v", session.closed, got)
	}
}

// A change while the neighbour tables are read leaves no rows, not failed ones.
func TestCollectPhysicalFor_CancelMidwayReturnsNothing(t *testing.T) {
	recordOpeners(t)
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	openers.newSNMPClient = func(context.Context, *netguard.Binding, snmppoll.SNMPClientConfig) (*snmppoll.SNMPClient, error) {
		cancel(netguard.ErrNetworkChanged)
		return nil, errFixture
	}
	if got := boundScanner("snmp").CollectPhysicalFor(ctx, []DiscoveredHost{snmpHost("192.168.1.20")}, []string{SectionLLDP}, "default"); got != nil {
		t.Fatal(got)
	}
}
