package heartbeat

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/breeze-rmm/agent/internal/discovery"
	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/snmppoll"
	"github.com/breeze-rmm/agent/internal/wire"
)

// boundRun runs the real boundNet through a binding to the loopback interface. The
// proof, the reports and the attempt are the test's.
type boundRun struct {
	mu       sync.Mutex
	binding  netguard.Binding
	sent     []string
	ages     []time.Duration
	report   context.CancelFunc // a change is reported
	shared   bool               // the DNS servers belong to no interface
	moved    []netip.AddrPort   // the DNS servers there are when they are read again
	asked    bool
	failure  error
	attempts int
	releases int
}

func newBoundRun(t *testing.T) *boundRun {
	t.Helper()
	r := &boundRun{}
	r.binding = netguard.Binding{NetworkID: "net-1", GatewayID: "gw-1", SourceAddress: netip.MustParseAddr("127.0.0.1")}
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 && iface.Flags&net.FlagUp != 0 {
			r.binding.InterfaceName, r.binding.InterfaceIndex = iface.Name, uint32(iface.Index)
			break
		}
	}
	next, report := context.WithCancel(context.Background())
	r.report = report
	r.binding.Reported = func() (bool, context.Context) { return next.Err() != nil, next }
	r.binding.Proven = func(_ context.Context, age time.Duration) error {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.ages = append(r.ages, age)
		return nil
	}
	r.binding.ProofAge = func() time.Duration { return 0 }
	r.binding.Sending = func(kind string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.sent = append(r.sent, kind)
	}
	lc := r.binding.ListenConfig()
	pc, err := lc.ListenPacket(t.Context(), "udp4", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) {
		t.Skip("binding to an interface needs a privilege here")
	}
	if err != nil {
		t.Fatal(err)
	}
	_ = pc.Close()
	acquire := acquireGuard
	t.Cleanup(func() { acquireGuard = acquire; report() })
	acquireGuard = func(context.Context, []netguard.ExpectedGateway) (guardLease, error) { return boundLease{r}, nil }
	return r
}

type boundLease struct{ r *boundRun }

func (l boundLease) Binding() netguard.Binding           { return l.r.binding }
func (l boundLease) Release()                            { l.r.releases++ }
func (l boundLease) Confirm(context.Context, bool) error { return nil }
func (l boundLease) Attempt() (guardAttempt, error) {
	l.r.attempts++
	l.r.failure = nil // each attempt has its own
	a := &boundAttempt{r: l.r}
	a.ctx, a.cancel = context.WithCancel(context.Background())
	return a, nil
}

type boundAttempt struct {
	r      *boundRun
	ctx    context.Context
	cancel context.CancelFunc
	clock  func() time.Time
}

func (a *boundAttempt) Context() context.Context  { return a.ctx }
func (a *boundAttempt) Binding() netguard.Binding { return a.r.binding }
func (a *boundAttempt) Nameservers() ([]netip.AddrPort, bool) {
	a.r.asked = true
	return a.r.binding.Nameservers, !a.r.shared
}
func (a *boundAttempt) NameserversMoved() (bool, error) {
	if !a.r.asked || a.r.moved == nil || slices.Equal(a.r.moved, a.r.binding.Nameservers) {
		return false, nil
	}
	a.r.binding.Nameservers = a.r.moved
	return true, nil
}
func (a *boundAttempt) End()            { a.cancel() }
func (a *boundAttempt) Disturbed() bool { held, _ := a.r.binding.Reported(); return held }
func (a *boundAttempt) Now() time.Time {
	if a.clock != nil {
		return a.clock()
	}
	return time.Now()
}
func (a *boundAttempt) WithTimeout(d time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(a.ctx, d)
}
func (a *boundAttempt) Fail(err error) {
	a.r.mu.Lock()
	defer a.r.mu.Unlock()
	if a.r.failure == nil {
		a.r.failure = err
	}
	a.cancel()
}
func (a *boundAttempt) Failure() error {
	a.r.mu.Lock()
	defer a.r.mu.Unlock()
	return a.r.failure
}

func (r *boundRun) run(name string, changes ...any) tools.CommandResult {
	cmd := guardedCommand(name, changes...)
	return handlerRegistry[cmd.Type](nil, cmd)
}

// kinds: only these were sent, and at least one of each.
func (r *boundRun) wantKinds(t *testing.T, want ...string) {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	got := slices.Compact(slices.Sorted(slices.Values(r.sent)))
	if !slices.Equal(got, want) {
		t.Fatalf("sent %v, want %v", got, want)
	}
}

func (r *boundRun) wantCannot(t *testing.T, res tools.CommandResult, why error) {
	t.Helper()
	if res.ErrorCode != wire.ErrCodeNetworkChanged || res.Error != why.Error() || res.Stdout != "" || res.Result != nil || r.attempts != 1 {
		t.Fatalf("%d attempts, %+v", r.attempts, res)
	}
}

func hostPort(t *testing.T, address string) (string, float64) {
	t.Helper()
	ap := netip.MustParseAddrPort(address)
	return ap.Addr().String(), float64(ap.Port())
}

func TestBoundTCP_ReadsTheBannerThroughTheBinding(t *testing.T) {
	r := newBoundRun(t)
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Close() }()
	closed := make(chan struct{})
	go func() {
		c, err := l.Accept()
		if err != nil {
			return
		}
		_, _ = c.Write([]byte("SSH-2.0-x"))
		_, _ = io.Copy(io.Discard, c)
		close(closed)
	}()
	host, port := hostPort(t, l.Addr().String())
	body := stdoutMap(t, r.run("tcp", "target", host, "port", port, "expectBanner", "SSH").Stdout)
	if body["status"] != "online" || body["banner"] != "SSH-2.0-x" || body["verifiedNetwork"] == nil {
		t.Fatal(body)
	}
	r.wantKinds(t, "tcp")
	select {
	case <-closed:
	case <-time.After(time.Minute):
		t.Fatal("the connection stays open")
	}
}

func TestBoundPing_GoesThroughTheBoundPath(t *testing.T) {
	r := newBoundRun(t)
	previous := pingBound
	t.Cleanup(func() { pingBound = previous })
	pingBound = func(_ context.Context, b *netguard.Binding, target net.IP, count int, timeout time.Duration) []discovery.PingResult {
		if b.InterfaceIndex != r.binding.InterfaceIndex || !target.Equal(net.IPv4(127, 0, 0, 1)) || count != 3 || timeout != 2*time.Second {
			t.Errorf("ping %+v %s %d %s", b, target, count, timeout)
		}
		return []discovery.PingResult{{IP: target, RTT: time.Millisecond}}
	}
	if body := stdoutMap(t, r.run("ping", "target", "127.0.0.1", "count", float64(3), "timeout", float64(2)).Stdout); body["status"] != "online" {
		t.Fatal(body)
	}
}

func TestBoundHTTP_EveryHopIsHeldAndNothingStaysOpen(t *testing.T) {
	r := newBoundRun(t)
	t.Setenv("HTTP_PROXY", "http://192.0.2.1:3128")
	var open atomic.Int32
	count := func(_ net.Conn, s http.ConnState) {
		switch s {
		case http.StateNew:
			open.Add(1)
		case http.StateClosed:
			open.Add(-1)
		}
	}
	target := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "hello") }))
	target.Config.ConnState = count
	target.StartTLS()
	defer target.Close()
	first := httptest.NewUnstartedServer(http.RedirectHandler(target.URL, http.StatusFound))
	first.Config.ConnState = count
	first.Start()
	defer first.Close()

	body := stdoutMap(t, r.run("http", "url", first.URL, "verifySsl", false, "expectedBody", "hello").Stdout)
	if body["status"] != "online" || body["bodyMatch"] != true || body["sslState"] != "observed" {
		t.Fatal(body)
	}
	r.wantKinds(t, "http", "tcp") // the writes, and the connects
	for _, age := range r.ages {
		if age > netguard.CredentialProofAge {
			t.Fatalf("a proof of %s was enough", age)
		}
	}
	for end := time.Now().Add(time.Minute); open.Load() != 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("%d connections stay open", open.Load())
		}
	}
}

// The end of the request closes them, before the end of the attempt does.
func TestBoundHTTP_TheClientClosesItsConnections(t *testing.T) {
	var open atomic.Int32
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "hello") }))
	srv.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		switch s {
		case http.StateNew:
			open.Add(1)
		case http.StateClosed:
			open.Add(-1)
		}
	}
	srv.Start()
	defer srv.Close()
	attempt, err := boundLease{newBoundRun(t)}.Attempt()
	if err != nil {
		t.Fatal(err)
	}
	defer attempt.End()
	client, _, done := newBoundNet(attempt).httpClient(nil, time.Minute)
	resp, err := client.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if open.Load() != 1 {
		t.Fatal("the connection was not kept for a next hop", open.Load())
	}
	done()
	for end := time.Now().Add(time.Minute); open.Load() != 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) || attempt.Context().Err() != nil {
			t.Fatal(open.Load(), attempt.Context().Err())
		}
	}
}

func TestBoundHTTP_AReportCutsTheRequest(t *testing.T) {
	for method, attempts := range map[string]int{"GET": 2, "POST": 1} {
		t.Run(method, func(t *testing.T) {
			r := newBoundRun(t)
			release := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { r.report(); <-release }))
			defer srv.Close()
			defer close(release)
			res := r.run("http", "url", srv.URL+"/s3cret", "method", method, "timeout", float64(3))
			if res.ErrorCode != wire.ErrCodeNetworkChanged || res.Stdout != "" || strings.Contains(res.Error, "s3cret") || r.attempts != attempts || r.releases != 1 {
				t.Fatalf("%d attempts, %+v", r.attempts, res)
			}
		})
	}
}

// reportingNet reports a change once the response to the first hop is here.
type reportingNet struct {
	monitorNet
	r    *boundRun
	hops *int
}

func (n reportingNet) httpClient(config *tls.Config, timeout time.Duration) (*http.Client, context.Context, func()) {
	client, ctx, done := n.monitorNet.httpClient(config, timeout)
	bound := client.Transport
	client.Transport = roundTripFunc(func(q *http.Request) (*http.Response, error) {
		*n.hops++
		resp, err := bound.RoundTrip(q)
		n.r.report()
		return resp, err
	})
	return client, ctx, done
}

// The second hop is held like the first.
func TestBoundHTTP_AReportBetweenTheHopsHoldsTheSecond(t *testing.T) {
	r := newBoundRun(t)
	hops := 0
	previous := newBoundNet
	t.Cleanup(func() { newBoundNet = previous })
	newBoundNet = func(a guardAttempt) monitorNet { return reportingNet{newBoundMonitorNet(a), r, &hops} }
	var arrived atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, q *http.Request) {
		// Other programs on the machine may look at any port that opens.
		if q.UserAgent() == "BreezeRMM-Monitor/1.0" {
			arrived.Add(1)
		}
	}))
	defer target.Close()
	first := httptest.NewServer(http.RedirectHandler(target.URL, http.StatusFound))
	defer first.Close()
	res := r.run("http", "url", first.URL, "method", "POST", "timeout", float64(3)) // a POST runs once
	if res.ErrorCode != wire.ErrCodeNetworkChanged || hops != 2 || arrived.Load() != 0 {
		t.Fatalf("%d hops, %d requests arrived, %+v", hops, arrived.Load(), res)
	}
}

func TestBoundHTTP_ARedirectToWhatItCannotReachIsNoAnswer(t *testing.T) {
	for _, target := range []string{"http://[fe80::1]/s3cret", "http://[::ffff:0]:80/"} {
		r := newBoundRun(t)
		srv := httptest.NewServer(http.RedirectHandler(target, http.StatusFound))
		r.wantCannot(t, r.run("http", "url", srv.URL), errTargetIPv6)
		srv.Close()
	}
}

func TestBoundHTTP_APanicWhileDialingIsARefusal(t *testing.T) {
	r := newBoundRun(t)
	r.binding.SourceAddress = netip.MustParseAddr("127.0.0.1")
	previous := newBoundNet
	t.Cleanup(func() { newBoundNet = previous })
	newBoundNet = func(a guardAttempt) monitorNet {
		calls := 0
		bound := a.(*boundAttempt)
		bound.clock = func() time.Time { // the third look is in the transport's goroutine
			if calls++; calls == 3 {
				panic("s3cret")
			}
			return time.Now()
		}
		return newBoundMonitorNet(a)
	}
	res := r.run("http", "url", "http://127.0.0.1:9/")
	if res.ErrorCode != wire.ErrCodeNetworkChanged || res.Stdout != "" || strings.Contains(res.Error, "s3cret") || !strings.Contains(res.Error, "internal error") {
		t.Fatalf("%+v", res)
	}
}

// dnsServer answers on UDP and TCP at one port of 127.0.0.1.
type dnsServer struct {
	address   netip.AddrPort
	truncated atomic.Bool // over UDP
	udp, tcp  atomic.Int32
	records   map[string][]dnsmessage.ResourceBody // by "name type"
}

func (s *dnsServer) reply(q []byte, truncated bool) []byte {
	var m dnsmessage.Message
	if m.Unpack(q) != nil || len(m.Questions) != 1 {
		return nil
	}
	question := m.Questions[0]
	out := dnsmessage.Message{Header: dnsmessage.Header{ID: m.ID, Response: true, RecursionAvailable: true, Truncated: truncated}, Questions: m.Questions}
	known := false
	for key, bodies := range s.records {
		name, typ, _ := strings.Cut(key, " ")
		if name+"." != question.Name.String() {
			continue
		}
		known = true
		for _, body := range bodies {
			if !truncated && typ == strings.TrimPrefix(question.Type.String(), "Type") {
				out.Answers = append(out.Answers, dnsmessage.Resource{Header: dnsmessage.ResourceHeader{Name: question.Name, Type: question.Type, Class: dnsmessage.ClassINET, TTL: 1}, Body: body})
			}
		}
	}
	if !known {
		out.RCode = dnsmessage.RCodeNameError
	}
	p, _ := out.Pack()
	return p
}

func newDNSServer(t *testing.T, records map[string][]dnsmessage.ResourceBody) *dnsServer {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	pc, err := net.ListenPacket("udp4", l.Addr().String())
	if errors.Is(err, syscall.EADDRINUSE) { // the port was free for TCP only
		defer func() { _ = l.Close() }() // after the next one is chosen
		return newDNSServer(t, records)
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close(); _ = pc.Close() })
	s := &dnsServer{address: netip.MustParseAddrPort(l.Addr().String()), records: records}
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			s.udp.Add(1)
			_, _ = pc.WriteTo(s.reply(buf[:n], s.truncated.Load()), from)
		}
	}()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = c.Close() }()
				head := make([]byte, 2)
				if _, err := io.ReadFull(c, head); err != nil {
					return
				}
				q := make([]byte, int(head[0])<<8|int(head[1]))
				if _, err := io.ReadFull(c, q); err != nil {
					return
				}
				s.tcp.Add(1)
				p := s.reply(q, false)
				_, _ = c.Write(append([]byte{byte(len(p) >> 8), byte(len(p))}, p...))
			}()
		}
	}()
	return s
}

func a4(s string) dnsmessage.ResourceBody {
	return &dnsmessage.AResource{A: netip.MustParseAddr(s).As4()}
}

func a6(s string) dnsmessage.ResourceBody {
	return &dnsmessage.AAAAResource{AAAA: netip.MustParseAddr(s).As16()}
}

func TestBoundDNS_AsksTheNamedServerOverUDPAndTCP(t *testing.T) {
	server := newDNSServer(t, map[string][]dnsmessage.ResourceBody{"nas.example A": {a4("192.168.1.20")}})
	for _, truncated := range []bool{false, true} {
		r := newBoundRun(t)
		server.truncated.Store(truncated)
		res := r.run("dns", "nameserver", server.address.String())
		body := stdoutMap(t, res.Stdout)
		if body["status"] != "online" || body["verifiedNetwork"] == nil || (server.tcp.Load() > 0) != truncated {
			t.Fatalf("truncated %t: %v, %d over TCP", truncated, body, server.tcp.Load())
		}
		r.wantKinds(t, map[bool][]string{false: {"dns"}, true: {"dns", "tcp"}}[truncated]...)
	}
}

func TestBoundDNS_WithoutANameServerItAsksThoseOfTheInterface(t *testing.T) {
	server := newDNSServer(t, map[string][]dnsmessage.ResourceBody{"nas.example A": {a4("192.168.1.20")}})
	r := newBoundRun(t)
	r.binding.Nameservers = []netip.AddrPort{server.address}
	if body := stdoutMap(t, r.run("dns").Stdout); body["status"] != "online" {
		t.Fatal(body)
	}
	r = newBoundRun(t)
	r.wantCannot(t, r.run("dns"), netguard.ErrNoNameserver)
	r.wantKinds(t)
}

func TestBoundDNS_ANamedServerIsLookedUpThroughTheBinding(t *testing.T) {
	asked := newDNSServer(t, map[string][]dnsmessage.ResourceBody{"nas.example A": {a4("192.168.1.20")}})
	system := newDNSServer(t, map[string][]dnsmessage.ResourceBody{"ns.example A": {a4("127.0.0.1")}})
	r := newBoundRun(t)
	r.binding.Nameservers = []netip.AddrPort{system.address}
	name := "ns.example:" + strconv.Itoa(int(asked.address.Port()))
	if body := stdoutMap(t, r.run("dns", "nameserver", name).Stdout); body["status"] != "online" || system.udp.Load() == 0 || asked.udp.Load() == 0 {
		t.Fatal(body)
	}
	// A server that has no address is the target's own fault.
	r = newBoundRun(t)
	r.binding.Nameservers = []netip.AddrPort{system.address}
	if body := stdoutMap(t, r.run("dns", "nameserver", "gone.example").Stdout); body["status"] != "offline" || body["verifiedNetwork"] == nil {
		t.Fatal(body)
	}
}

func TestBoundNames_ReachIPv4Only(t *testing.T) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Close() }()
	_, port := hostPort(t, l.Addr().String())
	server := newDNSServer(t, map[string][]dnsmessage.ResourceBody{
		"both.example A": {a4("127.0.0.1")}, "both.example AAAA": {a6("fe80::1")}, "six.example AAAA": {a6("fe80::1")}})
	with := func() *boundRun {
		r := newBoundRun(t)
		r.binding.Nameservers = []netip.AddrPort{server.address}
		return r
	}
	if body := stdoutMap(t, with().run("tcp", "target", "both.example", "port", port).Stdout); body["status"] != "online" {
		t.Fatal(body)
	}
	for name, field := range map[string]string{"tcp": "target", "ping": "target", "snmp": "target", "http": "url", "dns": "nameserver"} {
		value := "six.example"
		if name == "http" {
			value = "http://six.example/"
		}
		r := with()
		r.wantCannot(t, r.run(name, field, value), errTargetIPv6)
		// No name server on the interface: that is not the target's silence either.
		r = newBoundRun(t)
		r.wantCannot(t, r.run(name, field, value), netguard.ErrNoNameserver)
		r.wantKinds(t)
	}
}

// Other means than DNS find these for the system, so an unknown one is not offline.
func TestBoundNames_OnlyTheSystemKnowsSome(t *testing.T) {
	server := newDNSServer(t, map[string][]dnsmessage.ResourceBody{"known.local A": {a4("127.0.0.1")}})
	for name, unknown := range map[string]bool{"printer": true, "Printer.local.": true, "known.local": false, "gone.example": false} {
		r := newBoundRun(t)
		r.binding.Nameservers = []netip.AddrPort{server.address}
		res := r.run("tcp", "target", name, "port", float64(9), "timeout", float64(10))
		if unknown {
			r.wantCannot(t, res, errSystemName)
		} else if body := stdoutMap(t, res.Stdout); body["status"] != "offline" || body["verifiedNetwork"] == nil {
			t.Fatal(name, body)
		}
	}
}

// A socket on a real interface does not reach this device's loopback addresses, so a
// check of one would call it offline.
func TestBoundNames_ALoopbackTargetIsRefused(t *testing.T) {
	for name, field := range map[string]string{"tcp": "target", "ping": "target", "snmp": "target", "http": "url", "dns": "nameserver"} {
		for _, address := range []string{"127.0.0.1", "0.0.0.0"} {
			value := address
			if name == "http" {
				value = "http://" + address + "/"
			}
			r := newBoundRun(t)
			r.binding.SourceAddress = netip.MustParseAddr("192.168.1.10")
			r.wantCannot(t, r.run(name, field, value), errTargetLoopback)
			r.wantKinds(t)
		}
	}
}

func TestBoundTCP_TriesEachAddressOfAName(t *testing.T) {
	r := newBoundRun(t)
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Close() }()
	_, port := hostPort(t, l.Addr().String())
	server := newDNSServer(t, map[string][]dnsmessage.ResourceBody{"nas.example A": {a4("127.0.0.9"), a4("127.0.0.1")}})
	r.binding.Nameservers = []netip.AddrPort{server.address}
	if body := stdoutMap(t, r.run("tcp", "target", "nas.example", "port", port).Stdout); body["status"] != "online" {
		t.Fatal(body)
	}
}

func TestBoundSNMP_PollsTheAddressWithTheAttemptsClock(t *testing.T) {
	r := newBoundRun(t)
	server := newDNSServer(t, map[string][]dnsmessage.ResourceBody{"nas.example A": {a4("192.168.1.20")}})
	r.binding.Nameservers = []netip.AddrPort{server.address}
	previous := collectSNMPBound
	t.Cleanup(func() { collectSNMPBound = previous })
	collectSNMPBound = func(_ context.Context, b *netguard.Binding, d snmppoll.SNMPDevice) ([]snmppoll.SNMPMetric, error) {
		if b.InterfaceIndex != r.binding.InterfaceIndex || d.IP != "192.168.1.20" || d.Clock == nil || d.Auth.Community != "s3cret" {
			t.Errorf("polled %s, clock %t", d.IP, d.Clock != nil)
		}
		return []snmppoll.SNMPMetric{{OID: "1.3.6.1.2.1.1.5.0"}}, nil
	}
	if body := stdoutMap(t, r.run("snmp", "target", "nas.example").Stdout); body["verifiedNetwork"] == nil || body["protocol"] == nil {
		t.Fatal(body)
	}
}

// byName are the checks that ask the DNS servers of the interface.
var byName = map[string][]any{
	"ping":                  {"ping", "target", "nas.example"},
	"tcp":                   {"tcp", "target", "nas.example", "port", float64(9)},
	"http":                  {"http", "url", "http://nas.example:9/"},
	"snmp":                  {"snmp", "target", "nas.example"},
	"dns":                   {"dns"},
	"dns at a named server": {"dns", "nameserver", "nas.example"},
}

func (r *boundRun) runByName(name string, timeout int) tools.CommandResult {
	args := append(slices.Clone(byName[name]), "timeout", float64(timeout))
	return r.run(args[0].(string), args[1:]...)
}

// wantDown: the target is said to be down, with the proof.
func wantDown(t *testing.T, res tools.CommandResult) {
	t.Helper()
	if res.Error != "" { // an SNMP poll fails as a whole
		if body, _ := res.Result.(map[string]any); res.ErrorCode != "" || body["verifiedNetwork"] == nil {
			t.Fatalf("%+v", res)
		}
		return
	}
	if body := stdoutMap(t, res.Stdout); body["status"] != "offline" || body["verifiedNetwork"] == nil {
		t.Fatal(body)
	}
}

// silentServer is a name server that never answers. asked, if not nil, is told of each
// question.
func silentServer(t *testing.T, asked func()) netip.AddrPort {
	t.Helper()
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	go func() {
		for asked != nil {
			if _, _, err := pc.ReadFrom(make([]byte, 512)); err != nil {
				return
			}
			asked()
		}
	}()
	return netip.MustParseAddrPort(pc.LocalAddr().String())
}

// The bound interface may not reach servers that belong to no interface, such as a
// VPN's. Their silence says nothing about the target; that of its own servers does.
func TestBoundNames_ServersOfNoInterfaceThatDoNotAnswer(t *testing.T) {
	silent := silentServer(t, nil)
	for name := range byName {
		t.Run(name, func(t *testing.T) {
			r := newBoundRun(t)
			r.binding.Nameservers, r.shared = []netip.AddrPort{silent}, true
			r.wantCannot(t, r.runByName(name, 2), errNoServer)
			r = newBoundRun(t)
			r.binding.Nameservers = []netip.AddrPort{silent}
			wantDown(t, r.runByName(name, 2))
		})
	}
	// One that answers is reached.
	answers := newDNSServer(t, nil)
	r := newBoundRun(t)
	r.binding.Nameservers, r.shared = []netip.AddrPort{answers.address}, true
	wantDown(t, r.runByName("tcp", 10))
	// A report explains the silence as well, and then the check is repeated.
	r = newBoundRun(t)
	r.binding.Nameservers, r.shared = []netip.AddrPort{silentServer(t, r.report)}, true
	if res := r.runByName("dns", 2); res.Error != errDisturbed.Error() || r.attempts != 2 {
		t.Fatalf("%d attempts, %+v", r.attempts, res)
	}
}

// When the interface has other DNS servers by the time a check fails, the check says
// nothing. It is repeated with those.
func TestBoundNames_TheServersMovedMeanwhile(t *testing.T) {
	gone := newDNSServer(t, nil)
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Close() }()
	_, port := hostPort(t, l.Addr().String())
	now := newDNSServer(t, map[string][]dnsmessage.ResourceBody{"nas.example A": {a4("127.0.0.1")}})
	r := newBoundRun(t)
	r.binding.Nameservers, r.moved = []netip.AddrPort{gone.address}, []netip.AddrPort{now.address}
	if body := stdoutMap(t, r.run("tcp", "target", "nas.example", "port", port).Stdout); body["status"] != "online" || r.attempts != 2 {
		t.Fatal(body, r.attempts)
	}
	// Also when there was none before, or none that belongs to the interface.
	for _, before := range [][]netip.AddrPort{nil, {silentServer(t, nil)}} {
		r := newBoundRun(t)
		r.binding.Nameservers, r.shared, r.moved = before, true, []netip.AddrPort{now.address}
		if res := r.run("tcp", "target", "nas.example", "port", port, "timeout", float64(2)); !strings.Contains(res.Stdout, `"online"`) || r.attempts != 2 {
			t.Fatal(res, r.attempts)
		}
	}
}

// A dial that is under way when the request is over may still find that the guard
// cannot tell.
func TestBoundHTTP_TheCloseWaitsForADial(t *testing.T) {
	r := newBoundRun(t)
	var over atomic.Bool
	dialing, release := make(chan struct{}), make(chan struct{})
	r.binding.Proven = func(context.Context, time.Duration) error {
		close(dialing)
		<-release
		time.Sleep(50 * time.Millisecond)
		over.Store(true)
		return netguard.ErrNetworkChanged
	}
	attempt, err := boundLease{r}.Attempt()
	if err != nil {
		t.Fatal(err)
	}
	client, _, stop := newBoundMonitorNet(attempt).httpClient(nil, time.Minute)
	ctx, cancel := context.WithCancel(t.Context())
	go func() { <-dialing; cancel() }()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:9/", nil)
	if err != nil {
		t.Fatal(err)
	}
	if res, err := client.Do(req); err == nil {
		_ = res.Body.Close()
		t.Fatal("answered")
	}
	close(release)
	if stop(); !over.Load() {
		t.Fatal("the dial goes on after the close")
	}
}
