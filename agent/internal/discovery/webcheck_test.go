package discovery

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
)

// fakeLAN is a network of devices behind the dialTCP opener: each has a real local
// listener, and what is sent to it is noted under the address that was dialled.
type fakeLAN struct {
	t       *testing.T
	mu      sync.Mutex
	real    map[string]string
	dials   map[string]int
	sent    map[string]string
	unbound int
	// before runs before a connection to a port is opened; it may refuse it.
	before func(ctx context.Context, address string) error
}

// No test may ask for the roots of the computer it runs on.
func init() { webRoots = x509.NewCertPool() }

func newFakeLAN(t *testing.T) *fakeLAN {
	t.Helper()
	recordOpeners(t) // puts the real ones back after the test
	lan := &fakeLAN{t: t, real: map[string]string{}, dials: map[string]int{}, sent: map[string]string{}}
	openers.dialTCP = lan.dial
	openers.neighbors = func(context.Context, *netguard.Binding) map[string]string { return nil }
	arpCache := readARPCache
	t.Cleanup(func() { readARPCache = arpCache })
	readARPCache = func() map[string]string { return nil }
	return lan
}

func (l *fakeLAN) dial(ctx context.Context, b *netguard.Binding, address string, timeout time.Duration) (net.Conn, error) {
	l.mu.Lock()
	target := l.real[address]
	l.dials[address]++
	if b == nil {
		l.unbound++
	}
	l.mu.Unlock()
	if target == "" {
		return nil, errClosed
	}
	if l.before != nil {
		if err := l.before(ctx, address); err != nil {
			return nil, err
		}
	}
	conn, err := net.DialTimeout("tcp", target, timeout)
	if err != nil {
		return nil, err
	}
	return &notingConn{Conn: conn, lan: l, address: address}, nil
}

// errClosed is what a closed port says.
var errClosed = &net.OpError{Op: "dial", Net: "tcp", Err: syscall.ECONNREFUSED}

type notingConn struct {
	net.Conn
	lan     *fakeLAN
	address string
}

func (c *notingConn) Write(p []byte) (int, error) {
	c.lan.mu.Lock()
	c.lan.sent[c.address] += string(p)
	c.lan.mu.Unlock()
	return c.Conn.Write(p)
}

func (l *fakeLAN) device(address string, serve func(net.Conn)) {
	l.t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		l.t.Fatal(err)
	}
	l.t.Cleanup(func() { _ = ln.Close() })
	l.mu.Lock()
	l.real[address] = ln.Addr().String()
	l.mu.Unlock()
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = conn.Close() }()
				serve(conn)
			}()
		}
	}()
}

func (l *fakeLAN) dialled(address string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.dials[address]
}

func (l *fakeLAN) sentTo(address string) string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.sent[address]
}

func silentDevice(conn net.Conn) { _, _ = io.Copy(io.Discard, conn) }

func answers(text string) func(net.Conn) {
	return func(conn net.Conn) {
		if r, err := http.ReadRequest(bufio.NewReader(conn)); err == nil {
			_, _ = io.WriteString(conn, forHost(text, r))
		}
	}
}

// onlyFor hangs up on a request that begins with this byte, and says nothing to others.
func onlyFor(first byte) func(net.Conn) {
	return func(conn net.Conn) {
		r := bufio.NewReader(conn)
		if got, _ := r.Peek(1); len(got) == 1 && got[0] != first {
			_, _ = io.Copy(io.Discard, r)
		}
		_, _ = r.Discard(r.Buffered())
	}
}

// forHost puts the address that was asked in the place of {ip}.
func forHost(text string, r *http.Request) string {
	host, _, _ := strings.Cut(r.Host, ":")
	return strings.ReplaceAll(text, "{ip}", host)
}

func redirect(location string) string {
	return "HTTP/1.1 301 Moved Permanently\r\nServer: x\r\nlocation:  " + location + "\r\nContent-Length: 0\r\n\r\n"
}

// slowTLS takes its time before it answers a TLS hello.
func slowTLS(wait time.Duration) func(net.Conn) {
	return secureDevice(plainToTLS, func(c *tls.Config) {
		c.GetConfigForClient = func(*tls.ClientHelloInfo) (*tls.Config, error) { time.Sleep(wait); return nil, nil }
	}, answers(httpOK))
}

// bannerDevice speaks first, as SSH and FTP do.
func bannerDevice(conn net.Conn) {
	_, _ = io.WriteString(conn, "SSH-2.0-OpenSSH_9.6\r\n")
	silentDevice(conn)
}

var deviceCertificate = sync.OnceValues(func() (tls.Certificate, *x509.Certificate) {
	srv := httptest.NewTLSServer(nil) // its certificate names 127.0.0.1
	defer srv.Close()
	return srv.TLS.Certificates[0], srv.Certificate()
})

// secureDevice serves TLS, and says plain to a request without it, as nginx, Apache
// and Go do.
func secureDevice(plain string, change func(*tls.Config), serve func(net.Conn)) func(net.Conn) {
	cert, _ := deviceCertificate()
	config := &tls.Config{Certificates: []tls.Certificate{cert}}
	if change != nil {
		change(config)
	}
	return func(conn net.Conn) {
		r := bufio.NewReader(conn)
		first, err := r.Peek(1)
		if err != nil {
			return
		}
		if first[0] != 0x16 {
			if request, err := http.ReadRequest(r); err == nil {
				_, _ = io.WriteString(conn, forHost(plain, request))
			}
			return
		}
		secure := tls.Server(readerConn{conn, r}, config)
		if secure.Handshake() == nil {
			serve(secure)
		}
		_ = secure.Close()
	}
}

type readerConn struct {
	net.Conn
	r io.Reader
}

func (c readerConn) Read(p []byte) (int, error) { return c.r.Read(p) }

const (
	httpOK      = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"
	plainToTLS  = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n"
	oldTLSReply = "" // hangs up on plain HTTP
)

func webScan(t *testing.T, change func(*ScanConfig)) map[string]DiscoveredHost {
	t.Helper()
	config := ScanConfig{Subnets: []string{"192.168.1.20"}, Methods: []string{"port_scan"}, Timeout: time.Second, Concurrency: 32, WebCheck: true}
	change(&config)
	hosts, err := NewScanner(config).Scan()
	if err != nil {
		t.Fatal(err)
	}
	return byIP(hosts)
}

func webLimits(t *testing.T, check, first, total time.Duration) {
	t.Helper()
	a, b, c := webCheckLimit, webFirstLimit, webTotalLimit
	t.Cleanup(func() { webCheckLimit, webFirstLimit, webTotalLimit = a, b, c })
	webCheckLimit, webFirstLimit, webTotalLimit = check, first, total
}

func byIP(hosts []DiscoveredHost) map[string]DiscoveredHost {
	out := map[string]DiscoveredHost{}
	for _, h := range hosts {
		out[h.IP] = h
	}
	return out
}

// webOf is the JSON of web for one port: "absent", "null", or the object without the
// time, which is checked here.
func webOf(t *testing.T, host DiscoveredHost, port int) string {
	t.Helper()
	i := slices.IndexFunc(host.OpenPorts, func(p OpenPort) bool { return p.Port == port })
	if i < 0 {
		t.Fatalf("port %d of %s is not open: %v", port, host.IP, host.OpenPorts)
	}
	raw, err := json.Marshal(host.OpenPorts[i])
	if err != nil {
		t.Fatal(err)
	}
	var entry map[string]json.RawMessage
	if err := json.Unmarshal(raw, &entry); err != nil {
		t.Fatal(err)
	}
	web, ok := entry["web"]
	if !ok {
		return "absent"
	}
	if string(web) == "null" {
		return "null"
	}
	var object map[string]string
	if err := json.Unmarshal(web, &object); err != nil {
		t.Fatal(err)
	}
	at, err := time.Parse(time.RFC3339, object["checkedAt"])
	if err != nil || time.Since(at) > time.Minute || time.Since(at) < -time.Second {
		t.Fatalf("checkedAt %q", object["checkedAt"])
	}
	delete(object, "checkedAt")
	raw, _ = json.Marshal(object)
	return string(raw)
}

func TestWebCheck_JSONHasThreeAnswers(t *testing.T) {
	for _, c := range []struct {
		port OpenPort
		want string
	}{
		{OpenPort{Port: 22, Service: "ssh"}, `{"port":22,"service":"ssh"}`},
		{OpenPort{Port: 80, Service: "http", Web: WebCheck{Checked: true}}, `{"port":80,"service":"http","web":null}`},
		{OpenPort{Port: 80, Web: WebCheck{Checked: true, Server: &WebServer{Scheme: "http", CheckedAt: "2026-01-02T03:04:05Z"}}},
			`{"port":80,"service":"","web":{"scheme":"http","checkedAt":"2026-01-02T03:04:05Z"}}`},
		{OpenPort{Port: 443, Service: "https", Web: WebCheck{Checked: true, Server: &WebServer{Scheme: "https", TLS: "untrusted", CheckedAt: "2026-01-02T03:04:05Z"}}},
			`{"port":443,"service":"https","web":{"scheme":"https","tls":"untrusted","checkedAt":"2026-01-02T03:04:05Z"}}`},
	} {
		if got, err := json.Marshal(c.port); err != nil || string(got) != c.want {
			t.Errorf("%s %v, want %s", got, err, c.want)
		}
	}
	at := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	host := DiscoveredHost{IP: "192.168.1.20", AssetType: "unknown", Methods: []string{"ping"}, FirstSeen: at, LastSeen: at}
	const head, tail = `{"ip":"192.168.1.20","assetType":"unknown",`, `"methods":["ping"],"firstSeen":"2026-01-02T03:04:05Z","lastSeen":"2026-01-02T03:04:05Z"}`
	if got, _ := json.Marshal(host); string(got) != head+tail {
		t.Errorf("not scanned: %s", got)
	}
	host.OpenPorts = []OpenPort{}
	if got, _ := json.Marshal(host); string(got) != head+`"openPorts":[],`+tail {
		t.Errorf("all closed: %s", got)
	}
}

func TestWebCheck_WhatDevicesAnswer(t *testing.T) {
	lan := newFakeLAN(t)
	_, root := deviceCertificate()
	previous := webRoots
	t.Cleanup(func() { webRoots = previous })
	webRoots = x509.NewCertPool()
	webLimits(t, 4*time.Second, time.Second, time.Minute)
	webRoots.AddCert(root)

	page := answers(httpOK)
	oldTLS := func(c *tls.Config) { c.MinVersion, c.MaxVersion = tls.VersionTLS10, tls.VersionTLS10 }
	clientCert := func(c *tls.Config) { c.ClientAuth = tls.RequireAnyClientCert }
	wait := webCheckLimit + 500*time.Millisecond
	verySlow := func(c *tls.Config) {
		c.GetConfigForClient = func(*tls.ClientHelloInfo) (*tls.Config, error) { time.Sleep(wait); return nil, nil }
	}
	slowHello := func(c *tls.Config) {
		c.GetConfigForClient = func(*tls.ClientHelloInfo) (*tls.Config, error) {
			time.Sleep(1200 * time.Millisecond) // webFirstLimit is 1 s here
			return nil, nil
		}
	}
	const http, https, untrusted = `{"scheme":"http"}`, `{"scheme":"https"}`, `{"scheme":"https","tls":"untrusted"}`
	// One host each, so that the silent ones wait side by side.
	cases := []struct {
		name  string
		port  int
		serve func(net.Conn)
		want  string
	}{
		{"plain page", 80, page, http},
		{"401", 80, answers("HTTP/1.1 401 Unauthorized\r\n\r\n"), http},
		{"500 of an HTTP/1.0 server", 8080, answers("HTTP/1.0 500 Oops\r\n\r\n"), http},
		{"status without a reason", 8080, answers("HTTP/1.1 200\r\n\r\n"), http},
		{"redirect", 80, answers("HTTP/1.1 302 Found\r\nLocation: http://192.168.1.99/\r\n\r\n"), http},
		{"huge headers", 80, answers("HTTP/1.1 200 OK\r\nX-Pad: " + strings.Repeat("x", 1<<20) + "\r\n\r\n"), http},
		{"a real 400 over HTTP", 80, answers(plainToTLS), http},
		{"HTTPS", 443, secureDevice(plainToTLS, nil, page), untrusted},
		{"HTTPS where HTTP is usual, 400", 8080, secureDevice(plainToTLS, nil, page), untrusted},
		{"HTTPS where HTTP is usual, no answer", 8888, secureDevice(oldTLSReply, nil, page), untrusted},
		{"HTTP where HTTPS is usual", 8443, page, http},
		{"HTTP that waits on a TLS hello", 10000, func(conn net.Conn) {
			r := bufio.NewReader(conn)
			if first, _ := r.Peek(1); len(first) == 1 && first[0] == 'G' {
				_, _ = io.WriteString(conn, httpOK)
			}
			silentDevice(conn)
		}, http},
		{"HTTPS with a slow answer", 8006, secureDevice(plainToTLS, nil, func(conn net.Conn) { time.Sleep(webFirstLimit + 200*time.Millisecond); page(conn) }), untrusted},
		{"HTTPS only with an old TLS", 443, secureDevice(plainToTLS, oldTLS, page), https},
		{"HTTPS only with an old TLS, HTTP usual", 81, secureDevice(plainToTLS, oldTLS, page), https},
		{"HTTPS with a slow hello", 443, slowTLS(webFirstLimit + 200*time.Millisecond), "absent"},
		{"HTTPS with a very slow hello, HTTP usual", 8080, slowTLS(webCheckLimit + 500*time.Millisecond), "absent"},
		{"silent to TLS, HTTP page", 443, func(conn net.Conn) {
			r := bufio.NewReader(conn)
			if first, _ := r.Peek(1); len(first) == 1 && first[0] == 'G' {
				_, _ = io.WriteString(conn, "HTTP/1.1 404 Not Found\r\n\r\n")
			}
			silentDevice(conn)
		}, http},
		{"old TLS, redirects to itself", 443, secureDevice(redirect("https://{ip}/login"), oldTLS, page), https},
		{"old TLS, redirects to its port", 8443, secureDevice(redirect("https://{ip}:8443/"), oldTLS, page), https},
		{"old TLS, redirects to the default port", 8443, secureDevice(redirect("HTTPS://{ip}"), oldTLS, page), https},
		{"old TLS, HTTP usual, redirects to its port", 8080, secureDevice(redirect("https://{ip}:8080/"), oldTLS, page), https},
		{"wants a client certificate, redirects", 9443, secureDevice(redirect("https://{ip}:9443/"), clientCert, page), https},
		{"HTTPS, HTTP usual, redirects to its port", 8081, secureDevice(redirect("https://{ip}:8081/"), nil, page), untrusted},
		{"very slow hello, redirects to its port", 8080, secureDevice(redirect("https://{ip}:8080/"), verySlow, page), "absent"},
		{"plain redirect to HTTPS", 80, answers(redirect("https://{ip}/")), http},
		{"plain redirect to HTTPS, HTTP usual", 8000, answers(redirect("https://{ip}/")), http},
		{"plain server that redirects to HTTPS on its own port", 8000, answers(redirect("https://{ip}:8000/")), http},
		{"plain redirect where HTTPS is usual", 8443, answers(redirect("https://{ip}/")), http},
		{"slow hello, redirects to a name", 443, secureDevice(redirect("https://printer.example/"), slowHello, page), "absent"},
		{"slow hello, redirects to a name and its port", 8443, secureDevice(redirect("https://printer.example:8443/"), slowHello, page), "absent"},
		{"old TLS, redirects to a name", 443, secureDevice(redirect("https://printer.example/"), oldTLS, page), https},
		{"old TLS, redirects to a name on the default port", 8443, secureDevice(redirect("https://printer.example/"), oldTLS, page), https},
		{"old TLS, redirects to another host", 8443, secureDevice(redirect("https://192.168.1.99:8443/"), oldTLS, page), https},
		{"old TLS, redirects to another port of a name", 8443, secureDevice(redirect("https://printer.example:9999/"), oldTLS, page), http},
		{"old TLS, redirects to nowhere", 8443, secureDevice(redirect("https:///login"), oldTLS, page), http},
		{"plain redirect to a name where HTTPS is usual", 443, answers(redirect("https://printer.example/")), http},
		{"old TLS, HTTP usual, redirects to a name", 8080, secureDevice(redirect("https://printer.example/"), oldTLS, page), http},
		{"old TLS, HTTP usual, redirects to a name and its port", 8081, secureDevice(redirect("https://printer.example:8081/"), oldTLS, page), http},
		{"old TLS, redirects to another port", 8443, secureDevice(redirect("https://{ip}:9999/"), oldTLS, page), http},
		{"old TLS, redirects to HTTP", 8443, secureDevice(redirect("http://{ip}:8443/"), oldTLS, page), http},
		{"redirect without an end", 8080, func(conn net.Conn) {
			_, _ = io.WriteString(conn, "HTTP/1.1 302 Found\r\nX-Pad: "+strings.Repeat("x", 1<<16))
			silentDevice(conn)
		}, http},
		{"old TLS that says nothing over HTTP", 443, secureDevice(oldTLSReply, oldTLS, page), "null"},
		{"silent", 80, silentDevice, "absent"},
		{"silent, HTTPS usual", 443, silentDevice, "absent"},
		{"wakes up after 5 s", 80, func(conn net.Conn) { time.Sleep(5 * time.Second); page(conn) }, "absent"},
		{"wakes up after 5 s, HTTPS usual", 443, func(conn net.Conn) { time.Sleep(5 * time.Second); secureDevice(plainToTLS, nil, page)(conn) }, "absent"},
		{"hangs up on HTTP, slow page over TLS", 8080, secureDevice("", nil, silentDevice), "absent"},
		{"slow hello, hangs up on HTTP", 443, onlyFor('G'), "absent"},
		{"hangs up on TLS, slow over HTTP", 80, onlyFor(0x16), "absent"},
		{"other bytes without a line end", 8000, func(conn net.Conn) { _, _ = io.WriteString(conn, "\xff\xfd\x18"); silentDevice(conn) }, "null"},
		{"SSH", 8080, bannerDevice, "null"},
		{"hangs up", 5000, func(net.Conn) {}, "null"},
		{"hangs up, HTTPS usual", 443, func(net.Conn) {}, "null"},
		{"not a status line", 5001, answers("HTTP/1.1 okay\r\n\r\n"), "null"},
		{"never ends its line", 8000, func(conn net.Conn) {
			_, _ = io.WriteString(conn, strings.Repeat("HTTP/1.1 ", 1<<16))
			silentDevice(conn)
		}, "null"},
		{"TLS without HTTP", 4443, secureDevice(oldTLSReply, nil, bannerDevice), "null"},
	}
	var subnets, ports []string
	address := func(i int) string { return "192.168.1." + strconv.Itoa(i+10) }
	for i, c := range cases {
		subnets = append(subnets, address(i))
		if port := strconv.Itoa(c.port); !slices.Contains(ports, port) {
			ports = append(ports, port)
		}
		lan.device(net.JoinHostPort(address(i), strconv.Itoa(c.port)), c.serve)
	}
	subnets = append(subnets, "127.0.0.1")
	lan.device("127.0.0.1:443", secureDevice(plainToTLS, nil, page))
	began := time.Now()
	hosts := webScan(t, func(c *ScanConfig) { c.Subnets, c.PortRanges = subnets, ports })
	if took := time.Since(began); took > webCheckLimit+10*time.Second {
		t.Errorf("it took %v", took)
	}
	for i, c := range cases {
		if got := webOf(t, hosts[address(i)], c.port); got != c.want {
			t.Errorf("%s: %s, want %s", c.name, got, c.want)
		}
		// Every web server with both schemes says this on port 80: no TLS is tried for it.
		if n := lan.dialled(address(i) + ":80"); c.name == "plain redirect to HTTPS" && n != 2 {
			t.Errorf("%s: %d connections, want the scan and one request", c.name, n)
		}
	}
	if got := webOf(t, hosts["127.0.0.1"], 443); got != `{"scheme":"https","tls":"trusted"}` {
		t.Errorf("trusted certificate: %s", got)
	}
	for address := range lan.dials {
		if strings.HasPrefix(address, "192.168.1.99:") || strings.Contains(address, "example") {
			t.Errorf("a redirect was followed to %s", address)
		}
	}
	// The scan's own connect, and then one request.
	if n, sent := lan.dialled(address(0)+":80"), lan.sentTo(address(0)+":80"); n != 2 ||
		sent != "GET / HTTP/1.1\r\nHost: "+address(0)+"\r\nUser-Agent: BreezeRMM-Discovery/1.0\r\nAccept: */*\r\nConnection: close\r\n\r\n" {
		t.Errorf("%d connections, sent %q", n, sent)
	}
	if sent := lan.sentTo(address(2) + ":8080"); !strings.Contains(sent, "\r\nHost: "+address(2)+":8080\r\n") {
		t.Errorf("sent %q", sent)
	}
}

// A raw print port prints whatever it receives.
func TestWebCheck_SendsNothingToOtherPorts(t *testing.T) {
	if want := []int{80, 81, 443, 4443, 5000, 5001, 7443, 8000, 8006, 8080, 8081, 8443, 8888, 9443, 10000}; !slices.Equal(sortedWebPorts(), want) {
		t.Fatalf("candidates %v", sortedWebPorts())
	}
	lan := newFakeLAN(t)
	others := []string{"22", "515", "631", "3389", "9100", "9101", "9102", "8009", "79", "82", "444"}
	for _, port := range append(slices.Clone(others), "80") {
		lan.device("192.168.1.20:"+port, answers(httpOK))
	}
	host := webScan(t, func(c *ScanConfig) { c.PortRanges = []string{"1-10001"} })["192.168.1.20"]
	for _, port := range others {
		number, _ := strconv.Atoi(port)
		address := "192.168.1.20:" + port
		if lan.sentTo(address) != "" || lan.dialled(address) != 1 || webOf(t, host, number) != "absent" {
			t.Errorf("port %s: %d connections, sent %q, web %s", port, lan.dialled(address), lan.sentTo(address), webOf(t, host, number))
		}
	}
	if got := webOf(t, host, 80); got != `{"scheme":"http"}` {
		t.Errorf("port 80: %s", got)
	}
	// A candidate that is closed is not tried again.
	if n := lan.dialled("192.168.1.20:443"); n != 1 {
		t.Errorf("closed port 443 was tried %d times", n)
	}
}

func sortedWebPorts() []int {
	var out []int
	for port := range webPorts {
		out = append(out, port)
	}
	slices.Sort(out)
	return out
}

// Without webCheck the server gets exactly what it always got.
func TestWithoutWebCheck_TheResultIsTheOldOne(t *testing.T) {
	lan := newFakeLAN(t)
	previous := pingSweep
	t.Cleanup(func() { pingSweep = previous })
	pingSweep = func([]net.IP, time.Duration, int) []PingResult {
		return []PingResult{{IP: net.IPv4(192, 168, 1, 20), RTT: time.Millisecond}, {IP: net.IPv4(192, 168, 1, 21), RTT: time.Millisecond}}
	}
	for _, port := range []string{"22", "80", "443", "8080", "8443", "9100"} {
		lan.device("192.168.1.20:"+port, answers(httpOK))
	}
	lan.device("192.168.1.20:445", answers(httpOK))
	lan.device("192.168.1.21:445", answers(httpOK))
	lan.before = func(_ context.Context, address string) error { // not tried, and nobody is told
		if strings.HasSuffix(address, ":445") {
			return syscall.EMFILE
		}
		return nil
	}
	hosts, err := NewScanner(ScanConfig{Subnets: []string{"192.168.1.20/31"}, Methods: []string{"ping", "port_scan"}, IdentifyOS: true, Timeout: time.Second}).Scan()
	if err != nil {
		t.Fatal(err)
	}
	for i := range hosts {
		hosts[i].FirstSeen, hosts[i].LastSeen = time.Time{}, time.Time{}
	}
	got, _ := json.Marshal(hosts)
	const seen = `"firstSeen":"0001-01-01T00:00:00Z","lastSeen":"0001-01-01T00:00:00Z"}`
	want := `[{"ip":"192.168.1.20","assetType":"printer","openPorts":[{"port":22,"service":"ssh"},{"port":80,"service":"http"},{"port":443,"service":"https"},` +
		`{"port":9100,"service":"printer"}],"osFingerprint":"Unix","responseTimeMs":1,"methods":["ping","port_scan"],` + seen +
		`,{"ip":"192.168.1.21","assetType":"unknown","responseTimeMs":1,"methods":["ping"],` + seen + `]`
	if string(got) != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	if len(lan.sent) != 0 || lan.dialled("192.168.1.20:80") != 1 || lan.dialled("192.168.1.20:8080") != 0 {
		t.Errorf("sent %v, dialled %v", lan.sent, lan.dials)
	}
}

func TestWebCheck_PortList(t *testing.T) {
	const old = "22,80,443,445,3389,161,139,135,5985,5986,9100"
	for _, c := range []struct {
		web   bool
		own   []string
		want  []string
		added bool
	}{
		{false, nil, []string{old}, false},
		{true, nil, []string{old}, true},
		{true, []string{"22"}, []string{"22"}, false},
		{false, []string{"22"}, []string{"22"}, false},
	} {
		if got := NewScanner(ScanConfig{WebCheck: c.web, PortRanges: c.own}).config; !reflect.DeepEqual(got.PortRanges, c.want) || got.webExtras != c.added {
			t.Errorf("webCheck %t, own list %v: %v, added ports %t", c.web, c.own, got.PortRanges, got.webExtras)
		}
	}
}

// An empty list says "scanned, all closed". A host whose ports were not scanned must
// not get it.
func TestWebCheck_EmptyPortsOnlyWhereTheyWereScanned(t *testing.T) {
	newFakeLAN(t)
	ping, arp, snmp := pingSweep, scanARP, discoverSNMP
	t.Cleanup(func() { pingSweep, scanARP, discoverSNMP = ping, arp, snmp })
	pingSweep = func([]net.IP, time.Duration, int) []PingResult { return []PingResult{{IP: net.IPv4(192, 168, 1, 20)}} }
	scanARP = func([]*net.IPNet, map[string]struct{}, time.Duration) (map[string]string, error) {
		return map[string]string{"192.168.1.21": "00:1a:8c:00:00:01"}, nil
	}
	discoverSNMP = func([]net.IP, []SNMPCredential, time.Duration, int) map[string]*SNMPInfo {
		return map[string]*SNMPInfo{"192.168.1.22": {SysName: "SW"}}
	}
	scan := func(methods ...string) map[string]DiscoveredHost {
		return webScan(t, func(c *ScanConfig) { c.Subnets, c.Methods = []string{"192.168.1.20/30"}, methods })
	}
	scanned := func(h DiscoveredHost) bool { return h.OpenPorts != nil && len(h.OpenPorts) == 0 }
	hosts := scan("arp", "ping", "port_scan", "snmp")
	if len(hosts) != 3 || !scanned(hosts["192.168.1.20"]) || hosts["192.168.1.21"].OpenPorts != nil || hosts["192.168.1.22"].OpenPorts != nil {
		t.Errorf("only the host that answered the ping was scanned: %+v", hosts)
	}
	// Only SNMP shows .22, and that comes after the added ports: they were not tried there.
	hosts = scan("arp", "port_scan", "snmp")
	if len(hosts) != 2 || !scanned(hosts["192.168.1.21"]) || hosts["192.168.1.22"].OpenPorts != nil {
		t.Errorf("the added ports of one were not tried: %+v", hosts)
	}
	hosts = webScan(t, func(c *ScanConfig) {
		c.Subnets, c.Methods, c.PortRanges = []string{"192.168.1.20/30"}, []string{"arp", "port_scan", "snmp"}, []string{"80"}
	})
	if len(hosts) != 2 || !scanned(hosts["192.168.1.21"]) || !scanned(hosts["192.168.1.22"]) {
		t.Errorf("own list, all were scanned: %+v", hosts)
	}
	for ip, h := range scan("arp", "ping", "snmp") {
		if h.OpenPorts != nil {
			t.Errorf("%s: no port scan ran: %+v", ip, h)
		}
	}
}

// The ports that only the web check adds do not change what a host is taken for.
func TestWebCheck_AddedPortsDoNotChangeTheType(t *testing.T) {
	added := []string{"8080", "8443", "9443", "8006", "10000"}
	for name, ports := range map[string][]string{"nothing": nil, "SSH": {"22"}, "web": {"80", "443"}, "Windows": {"135", "139", "445"}, "SSH and web": {"22", "443"}, "printer": {"80", "9100"}} {
		for _, ip := range []string{"192.168.1.20", "192.168.1.1"} {
			t.Run(name+" "+ip, func(t *testing.T) {
				lan := newFakeLAN(t)
				previous := pingSweep
				t.Cleanup(func() { pingSweep = previous })
				pingSweep = func(targets []net.IP, _ time.Duration, _ int) []PingResult { return []PingResult{{IP: targets[0]}} }
				for _, port := range append(slices.Clone(added), ports...) {
					lan.device(ip+":"+port, answers(httpOK))
				}
				scan := func(web bool) DiscoveredHost {
					return webScan(t, func(c *ScanConfig) {
						c.Subnets, c.Methods, c.IdentifyOS, c.WebCheck = []string{ip}, []string{"ping", "port_scan"}, true, web
					})[ip]
				}
				before, after := scan(false), scan(true)
				if len(after.OpenPorts) != len(before.OpenPorts)+len(added) {
					t.Fatalf("open ports %v", after.OpenPorts)
				}
				if after.AssetType != before.AssetType || after.OSFingerprint != before.OSFingerprint || after.Manufacturer != before.Manufacturer {
					t.Errorf("%s %q, was %s %q", after.AssetType, after.OSFingerprint, before.AssetType, before.OSFingerprint)
				}
			})
		}
	}
	// A profile that names 8443 itself is classified by it, as before.
	lan := newFakeLAN(t)
	lan.device("192.168.1.20:22", bannerDevice)
	lan.device("192.168.1.20:8443", answers(httpOK))
	if h := webScan(t, func(c *ScanConfig) { c.PortRanges = []string{"22,8443"} })["192.168.1.20"]; h.AssetType != "server" {
		t.Errorf("own list: %s", h.AssetType)
	}
}

// Small devices have few sockets: one host gets one connection at a time, and all
// hosts together no more than the scan's own number.
func TestWebCheck_StaysWithinTheConcurrency(t *testing.T) {
	lan := newFakeLAN(t)
	var mu sync.Mutex
	open, perHost, most, mostPerHost := 0, map[string]int{}, 0, 0
	for i := range 6 {
		ip := "192.168.1." + strconv.Itoa(20+i)
		for _, port := range []string{"80", "81", "8000"} {
			lan.device(ip+":"+port, func(conn net.Conn) {
				if _, err := http.ReadRequest(bufio.NewReader(conn)); err != nil {
					return
				}
				mu.Lock()
				open, perHost[ip] = open+1, perHost[ip]+1
				most, mostPerHost = max(most, open), max(mostPerHost, perHost[ip])
				mu.Unlock()
				time.Sleep(20 * time.Millisecond)
				mu.Lock()
				open, perHost[ip] = open-1, perHost[ip]-1
				mu.Unlock()
				_, _ = io.WriteString(conn, httpOK)
			})
		}
	}
	hosts := webScan(t, func(c *ScanConfig) {
		c.Subnets, c.PortRanges, c.Concurrency = []string{"192.168.1.16/28"}, []string{"80,81,8000"}, 3
	})
	if len(hosts) != 6 || most > 3 || mostPerHost != 1 {
		t.Errorf("%d hosts, %d at once, %d at one host", len(hosts), most, mostPerHost)
	}
}

func boundWebScanner(b *netguard.Binding, subnet string, ports ...string) *Scanner {
	return NewScanner(ScanConfig{Subnets: []string{subnet}, Methods: []string{"port_scan"}, PortRanges: ports, Timeout: time.Second, Concurrency: 8,
		WebCheck: true, Bind: b})
}

func TestBoundWebCheck_AsksBeforeEachConnection(t *testing.T) {
	lan := newFakeLAN(t)
	lan.device("192.168.1.20:8080", secureDevice(plainToTLS, nil, answers(httpOK)))
	b := fixtureBinding
	var proofs atomic.Int32
	b.Proven = func(ctx context.Context, _ time.Duration) error { proofs.Add(1); return ctx.Err() }
	hosts, err := boundWebScanner(&b, "192.168.1.20", "8080").ScanContext(context.Background())
	if err != nil || len(hosts) != 1 {
		t.Fatal(hosts, err)
	}
	if got := webOf(t, hosts[0], 8080); got != `{"scheme":"https","tls":"untrusted"}` {
		t.Error(got)
	}
	// The port scan, the plain request and the one over TLS.
	if n := lan.dialled("192.168.1.20:8080"); n != 3 || lan.unbound != 0 || int(proofs.Load()) != n {
		t.Errorf("%d connections, %d unbound, %d proofs", n, lan.unbound, proofs.Load())
	}
}

// When the guard cuts a connection, the port says nothing: it is asked again after
// the next proof, and stays unchecked if that does not come.
func TestBoundWebCheck_AReportIsNoAnswer(t *testing.T) {
	for name, always := range map[string]bool{"once": false, "every time": true} {
		t.Run(name, func(t *testing.T) {
			lan := newFakeLAN(t)
			lan.device("192.168.1.20:80", answers(httpOK))
			b := fixtureBinding
			var mu sync.Mutex
			next, report := context.WithCancel(context.Background())
			b.Reported = func() (bool, context.Context) {
				mu.Lock()
				defer mu.Unlock()
				if next.Err() != nil {
					next, report = context.WithCancel(context.Background())
				}
				return false, next
			}
			lan.before = func(context.Context, string) error {
				if n := lan.dialled("192.168.1.20:80"); n == 1 || n > 2 && !always {
					return nil // the port scan; or the network is quiet again
				}
				mu.Lock()
				defer mu.Unlock()
				report()
				return errFixture
			}
			hosts, err := boundWebScanner(&b, "192.168.1.20", "80").ScanContext(context.Background())
			if err != nil || len(hosts) != 1 {
				t.Fatal(hosts, err)
			}
			want := `{"scheme":"http"}`
			if always {
				want = "absent"
			}
			if got := webOf(t, hosts[0], 80); got != want {
				t.Errorf("%s, want %s", got, want)
			}
			if n := lan.dialled("192.168.1.20:80"); n > 1+webTries {
				t.Errorf("tried %d times", n)
			}
		})
	}
}

func TestBoundWebCheck_EndsWithItsContext(t *testing.T) {
	lan := newFakeLAN(t)
	entered := make(chan struct{}, 1)
	for i := range 20 {
		lan.device("192.168.1."+strconv.Itoa(16+i)+":80", func(conn net.Conn) {
			if n, _ := conn.Read(make([]byte, 1)); n == 1 { // the request, not the port scan
				select {
				case entered <- struct{}{}:
				default:
				}
			}
			silentDevice(conn)
		})
	}
	b := fixtureBinding
	webLimits(t, time.Hour, time.Hour, time.Hour)
	began := time.Now()
	hosts, err := boundWebScanner(&b, "192.168.1.16/27", "80").ScanContext(cancelOnce(t, entered))
	if hosts != nil || err == nil || time.Since(began) > 30*time.Second {
		t.Fatalf("%v %v after %v", hosts, err, time.Since(began))
	}
	asked := 0
	for i := range 20 {
		if lan.dialled("192.168.1."+strconv.Itoa(16+i)+":80") > 1 {
			asked++
		}
	}
	if asked > 8 {
		t.Errorf("%d hosts were asked after the end", asked)
	}
}

// Through the real binding: its connections hold every write behind the proof.
func TestBoundWebCheck_ThroughTheRealDialer(t *testing.T) {
	b := loopbackBinding(t)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusUnauthorized) }))
	defer srv.Close()
	port := srv.Listener.Addr().(*net.TCPAddr).Port
	var mu sync.Mutex
	var sends []string
	b.Sending = func(kind string) { mu.Lock(); sends = append(sends, kind); mu.Unlock() }
	// The certificate names this address, so only the roots tell: Go looks at them, the
	// system of Windows and macOS is not asked.
	fetches := systemMayFetch
	t.Cleanup(func() { systemMayFetch = fetches })
	for mayFetch, want := range map[bool]string{false: "untrusted", true: ""} {
		systemMayFetch = mayFetch
		got := checkWebPort(t.Context(), &b, "127.0.0.1", port, true)
		if got.Server == nil || got.Server.Scheme != "https" || got.Server.TLS != want {
			t.Fatalf("the system may fetch %t: %+v", mayFetch, got.Server)
		}
	}
	taken := func() []string {
		mu.Lock()
		defer mu.Unlock()
		out := sends
		sends = nil
		return out
	}
	if sends := taken(); len(sends) < 2 || slices.ContainsFunc(sends, func(k string) bool { return k != "tcp" }) {
		t.Fatal(sends)
	}
	b.Proven = func(context.Context, time.Duration) error { return netguard.ErrNetworkChanged }
	if got := checkWebPort(t.Context(), &b, "127.0.0.1", port, true); got.Checked || len(taken()) != 0 {
		t.Fatalf("without a proof: %+v", got)
	}
}

// The credentialed pass may find a host whose ports the first pass scanned.
func TestBoundWebCheck_EmptyPortsOfAHostFoundBySNMP(t *testing.T) {
	newFakeLAN(t)
	b := fixtureBinding
	s := NewScanner(ScanConfig{Subnets: []string{"192.168.1.30"}, Methods: []string{"port_scan", "snmp"}, PortRanges: []string{"80"}, WebCheck: true, Bind: &b,
		SNMPCommunities: []string{"fixture"}, Timeout: 50 * time.Millisecond})
	hosts, err := s.ScanContext(context.Background())
	if err != nil || len(hosts) != 0 {
		t.Fatal(hosts, err)
	}
	for ip, want := range map[string]string{"192.168.1.30": "[]", "192.168.1.31": "null"} {
		hosts, err = s.CredentialedPassContext(context.Background(), []DiscoveredHost{snmpHost(ip)})
		if err != nil || len(hosts) != 1 || portsAndField(t, hosts[0]) != want {
			t.Errorf("%+v %v", hosts, err)
		}
	}
}

// null says that something else than a web server answered. A port that could not be asked
// must not say so.
func TestWebCheck_NotAskedIsNotNull(t *testing.T) {
	t.Run("no connection", func(t *testing.T) {
		lan := newFakeLAN(t)
		lan.device("192.168.1.20:80", silentDevice)
		lan.before = func(context.Context, string) error {
			if lan.dialled("192.168.1.20:80") == 1 {
				return nil // the port scan
			}
			return errFixture
		}
		if got := webOf(t, webScan(t, func(c *ScanConfig) { c.PortRanges = []string{"80"} })["192.168.1.20"], 80); got != "absent" {
			t.Error(got)
		}
	})
	t.Run("no time for the other scheme", func(t *testing.T) {
		lan := newFakeLAN(t)
		webLimits(t, 100*time.Millisecond, 100*time.Millisecond, time.Minute)
		lan.device("192.168.1.20:8443", silentDevice)
		if got := webOf(t, webScan(t, func(c *ScanConfig) { c.PortRanges = []string{"8443"} })["192.168.1.20"], 8443); got != "absent" {
			t.Error(got)
		}
	})
	t.Run("no time for the whole scan", func(t *testing.T) {
		lan := newFakeLAN(t)
		webLimits(t, time.Hour, time.Hour, 200*time.Millisecond)
		for _, port := range []string{"80", "81"} {
			lan.device("192.168.1.20:"+port, silentDevice)
		}
		host := webScan(t, func(c *ScanConfig) { c.PortRanges = []string{"80,81"} })["192.168.1.20"]
		if got, other := webOf(t, host, 80), webOf(t, host, 81); got != "absent" || other != "absent" || lan.dialled("192.168.1.20:81") != 1 {
			t.Error(got, other)
		}
	})
}

// The connect asks for a younger proof than its own time explains. The check has to ask
// for that one before, or the wait is taken from the port's time.
func TestBoundWebCheck_TheConnectNeedsNoOtherProof(t *testing.T) {
	b := loopbackBinding(t)
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	var mu sync.Mutex
	var ages []time.Duration
	b.Proven = func(_ context.Context, age time.Duration) error {
		mu.Lock()
		ages = append(ages, age)
		mu.Unlock()
		return nil
	}
	if got := checkWebPort(t.Context(), &b, "127.0.0.1", srv.Listener.Addr().(*net.TCPAddr).Port, false); got.Server == nil || got.Server.Scheme != "http" {
		t.Fatalf("%+v", got)
	}
	mu.Lock() // the watch over the closed connection may still ask
	defer mu.Unlock()
	if len(ages) < 2 || ages[1] < ages[0] {
		t.Fatalf("the check asked for %v, and then the connect for %v", ages[0], ages[1:])
	}
}

// On Windows and macOS the system judges a certificate, and may use the network for it
// whatever the certificate says.
func TestTrustOf_AGuardedScanLeavesTheSystemOut(t *testing.T) {
	_, root := deviceCertificate()
	roots, fetches := webRoots, systemMayFetch
	t.Cleanup(func() { webRoots, systemMayFetch = roots, fetches })
	webRoots = x509.NewCertPool()
	webRoots.AddCert(root)
	issued := *root
	issued.RawIssuer = []byte("somebody else")
	for _, c := range []struct {
		name             string
		cert             *x509.Certificate
		ip               string
		guarded, fetches bool
		want             string
	}{
		{"unguarded", root, "127.0.0.1", false, true, "trusted"},
		{"Linux", root, "127.0.0.1", true, false, "trusted"},
		{"Linux, another name", &issued, "192.168.1.20", true, false, "untrusted"},
		{"self-signed for this address: it may be installed as trusted", root, "127.0.0.1", true, true, ""},
		{"self-signed for another name: Go tells it alone", root, "192.168.1.20", true, true, "untrusted"},
		{"issued for this address", &issued, "127.0.0.1", true, true, ""},
		{"issued for another name", &issued, "192.168.1.20", true, true, "untrusted"},
	} {
		systemMayFetch = c.fetches
		if got := trustOf([]*x509.Certificate{c.cert}, c.ip, c.guarded); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

func TestTrustOf_BoundsTheVerifications(t *testing.T) {
	_, root := deviceCertificate()
	roots := webRoots
	t.Cleanup(func() { webRoots = roots })
	webRoots = x509.NewCertPool()
	webRoots.AddCert(root)
	trust := func() string { return trustOf([]*x509.Certificate{root}, "127.0.0.1", false) }
	for range 3 * cap(webVerifySlots) { // each gives its slot back
		if got := trust(); got != "trusted" {
			t.Fatal(got)
		}
	}
	for range cap(webVerifySlots) { // as many that the system does not end
		webVerifySlots <- struct{}{}
	}
	if got := trust(); got != "" {
		t.Errorf("%q with no slot free", got)
	}
	for range cap(webVerifySlots) {
		<-webVerifySlots
	}
	if got := trust(); got != "trusted" {
		t.Error(got)
	}
}

// The added ports are only tried where something was already seen.
func TestAddedPorts_OnlyOnHostsThatWereSeen(t *testing.T) {
	for _, guarded := range []bool{false, true} {
		t.Run("guarded "+strconv.FormatBool(guarded), func(t *testing.T) {
			lan := newFakeLAN(t)
			arp := scanARP
			t.Cleanup(func() { scanARP = arp })
			shown := map[string]string{"192.168.1.21": "00:1a:8c:00:00:01"}
			scanARP = func([]*net.IPNet, map[string]struct{}, time.Duration) (map[string]string, error) { return shown, nil }
			openers.arpSweep = func(context.Context, *netguard.Binding, []*net.IPNet, map[string]struct{}, time.Duration) (map[string]string, error) {
				return shown, nil
			}
			lan.device("192.168.1.20:22", bannerDevice)
			lan.device("192.168.1.21:8080", answers(httpOK))
			config := ScanConfig{Subnets: []string{"192.168.1.20/30"}, Methods: []string{"arp", "port_scan"}, Timeout: time.Second, WebCheck: true}
			scan := func(s *Scanner) ([]DiscoveredHost, error) { return s.Scan() }
			if guarded {
				b := fixtureBinding
				config.Bind = &b
				scan = func(s *Scanner) ([]DiscoveredHost, error) { return s.ScanContext(context.Background()) }
			}
			hosts, err := scan(NewScanner(config))
			if err != nil || len(hosts) != 2 {
				t.Fatal(hosts, err)
			}
			for _, port := range webExtraPorts {
				number := strconv.Itoa(port)
				for ip, want := range map[string]int{"192.168.1.20": 1, "192.168.1.21": 1, "192.168.1.22": 0, "192.168.1.23": 0} {
					if ip == "192.168.1.21" && port == 8080 {
						want = 2 // the scan and the request
					}
					if n := lan.dialled(ip + ":" + number); n != want {
						t.Errorf("%s:%s: %d connections, want %d", ip, number, n, want)
					}
				}
			}
			if lan.dialled("192.168.1.22:80") != 1 || guarded && lan.unbound != 0 {
				t.Errorf("the normal list: %d, unbound %d", lan.dialled("192.168.1.22:80"), lan.unbound)
			}
			if got := webOf(t, byIP(hosts)["192.168.1.21"], 8080); got != `{"scheme":"http"}` {
				t.Error(got)
			}
		})
	}
}

// With ping, a host that only ARP shows is not scanned with the normal list. The added
// ports are tried there; that they are closed does not make an empty list.
func TestAddedPorts_OnAHostThatOnlyARPShows(t *testing.T) {
	lan := newFakeLAN(t)
	ping, arp := pingSweep, scanARP
	t.Cleanup(func() { pingSweep, scanARP = ping, arp })
	pingSweep = func([]net.IP, time.Duration, int) []PingResult { return []PingResult{{IP: net.IPv4(192, 168, 1, 20)}} }
	scanARP = func([]*net.IPNet, map[string]struct{}, time.Duration) (map[string]string, error) {
		return map[string]string{"192.168.1.21": "00:1a:8c:00:00:01", "192.168.1.22": "00:1a:8c:00:00:02"}, nil
	}
	lan.device("192.168.1.21:8443", answers(httpOK))
	hosts := webScan(t, func(c *ScanConfig) {
		c.Subnets, c.Methods = []string{"192.168.1.20/30"}, []string{"arp", "ping", "port_scan"}
	})
	if got := webOf(t, hosts["192.168.1.21"], 8443); got != `{"scheme":"http"}` || lan.dialled("192.168.1.21:80") != 0 {
		t.Error(got, lan.dialled("192.168.1.21:80"))
	}
	if h := hosts["192.168.1.22"]; h.OpenPorts != nil || lan.dialled("192.168.1.22:8443") != 1 {
		t.Errorf("%+v", h)
	}
}

func TestAddedPorts_TheLimitKeepsTheOtherResults(t *testing.T) {
	lan := newFakeLAN(t)
	webLimits(t, 3*time.Second, 2*time.Second, time.Minute)
	previous, ping := webAddedLimit, pingSweep
	t.Cleanup(func() { webAddedLimit, pingSweep = previous, ping })
	webAddedLimit = 200 * time.Millisecond
	pingSweep = func(ips []net.IP, _ time.Duration, _ int) []PingResult {
		return []PingResult{{IP: ips[0]}, {IP: ips[1]}}
	}
	lan.device("192.168.1.20:80", answers(httpOK))
	for _, port := range webExtraPorts {
		for _, ip := range []string{"192.168.1.20", "192.168.1.21"} {
			lan.device(ip+":"+strconv.Itoa(port), answers(httpOK))
		}
	}
	lan.before = func(ctx context.Context, address string) error {
		if !strings.HasSuffix(address, ":80") { // drops what it gets
			select {
			case <-ctx.Done():
			case <-time.After(10 * time.Second):
			}
			return errFixture
		}
		return nil
	}
	began := time.Now()
	hosts := webScan(t, func(c *ScanConfig) {
		c.Subnets, c.Methods, c.Timeout = []string{"192.168.1.20/31"}, []string{"ping", "port_scan"}, time.Hour
	})
	if took := time.Since(began); took > 8*time.Second {
		t.Errorf("it took %v", took)
	}
	if h := hosts["192.168.1.20"]; len(h.OpenPorts) != 1 || webOf(t, h, 80) != `{"scheme":"http"}` {
		t.Errorf("the normal list is lost: %+v", h.OpenPorts)
	}
	// All of the normal list is closed, but an empty list would say so of 8080 too.
	if h, ok := hosts["192.168.1.21"]; !ok || h.OpenPorts != nil {
		t.Errorf("not tried, but called closed: %+v", h)
	}
}

// The system may forget a neighbour while the web check runs.
func TestWebCheck_KeepsTheMACAddresses(t *testing.T) {
	const mac = "00:1a:8c:00:00:01"
	for _, guarded := range []bool{false, true} {
		lan := newFakeLAN(t)
		lan.device("192.168.1.20:80", answers(httpOK))
		table := func() map[string]string {
			if lan.sentTo("192.168.1.20:80") != "" {
				return nil
			}
			return map[string]string{"192.168.1.20": mac, "192.168.1.77": mac}
		}
		readARPCache = table
		openers.neighbors = func(context.Context, *netguard.Binding) map[string]string { return table() }
		var hosts []DiscoveredHost
		if guarded {
			b := fixtureBinding
			hosts, _ = boundWebScanner(&b, "192.168.1.20", "80").ScanContext(context.Background())
		} else {
			for _, h := range webScan(t, func(c *ScanConfig) { c.PortRanges = []string{"80"} }) {
				hosts = append(hosts, h)
			}
		}
		if len(hosts) != 1 || hosts[0].MAC != mac {
			t.Errorf("guarded %t: %+v", guarded, hosts)
		}
	}
}

// Only a port that was really tried counts as closed.
func TestTryPort_KnowsWhatItTried(t *testing.T) {
	recordOpeners(t)
	try := func(ctx context.Context, change func(b *netguard.Binding), dial func() error) (bool, bool) {
		b := fixtureBinding
		if change != nil {
			change(&b)
		}
		openers.dialTCP = func(context.Context, *netguard.Binding, string, time.Duration) (net.Conn, error) { return nil, dial() }
		return tryPort(ctx, &b, "192.168.1.20", 8080, time.Second)
	}
	closed := func() error { return errClosed }
	if open, known := try(t.Context(), nil, closed); open || !known {
		t.Error("closed", open, known)
	}
	for _, c := range []struct {
		err   error
		known bool
	}{
		{os.ErrDeadlineExceeded, true},
		{syscall.EHOSTUNREACH, true},
		{syscall.Errno(10061), true}, // Windows: refused
		{syscall.EMFILE, false},      // this computer could not even ask
		{syscall.EADDRNOTAVAIL, false},
		{syscall.ENETUNREACH, false},
		{errFixture, false},
	} {
		if _, known := try(t.Context(), nil, func() error { return &net.OpError{Op: "dial", Err: c.err} }); known != c.known {
			t.Errorf("%v: known %t", c.err, known)
		}
	}
	if _, known := try(t.Context(), func(b *netguard.Binding) {
		b.Proven = func(context.Context, time.Duration) error { return netguard.ErrNetworkChanged }
	}, closed); known {
		t.Error("tried without a proof")
	}
	next, report := context.WithCancel(t.Context())
	if _, known := try(t.Context(), func(b *netguard.Binding) { b.Reported = func() (bool, context.Context) { return false, next } },
		func() error { report(); return errClosed }); known {
		t.Error("a report ended the connect")
	}
	short, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	if _, known := try(short, nil, closed); known {
		t.Error("the end of the pass took time from the connect")
	}
}

// openPortsPartial says that a port that is missing from the list may not have been tried.
func TestOpenPortsPartial(t *testing.T) {
	const ip, arpOnly, next = "192.168.1.20", "192.168.1.21", "192.168.1.22"
	noSocket := &net.OpError{Op: "dial", Net: "tcp", Err: syscall.EMFILE}
	fails := func(address string, err error) func(context.Context, string) error {
		return func(_ context.Context, a string) error {
			if a == address {
				return err
			}
			return nil
		}
	}
	for _, c := range []struct {
		name   string
		ports  []string // the profile's own list
		ping   bool     // only ip answers; without it all are scanned
		limit  time.Duration
		noWeb  bool
		open   []string
		before func(context.Context, string) error
		want   map[string]string // the ports and the field of a host
	}{
		{name: "only ARP shows it, an added port is open", ping: true, open: []string{ip + ":80", arpOnly + ":8443"},
			want: map[string]string{ip: "[80]", arpOnly: "[8443] partial"}},
		{name: "every port was tried", open: []string{ip + ":22", ip + ":8080", arpOnly + ":80"},
			want: map[string]string{ip: "[22 8080]", arpOnly: "[80]"}},
		{name: "all closed", want: map[string]string{arpOnly: "[]"}},
		{name: "the limit of the added pass", ping: true, limit: -1, open: []string{ip + ":80"},
			want: map[string]string{ip: "[80] partial", arpOnly: "null"}},
		{name: "no socket for an added port", open: []string{ip + ":80", ip + ":8443"}, before: fails(ip+":8443", noSocket),
			want: map[string]string{ip: "[80] partial", arpOnly: "[]"}},
		{name: "no socket for a normal port", open: []string{ip + ":80", ip + ":22", arpOnly + ":80"}, before: fails(ip+":22", noSocket),
			want: map[string]string{ip: "[80] partial", arpOnly: "[80]"}},
		{name: "no socket, none open", open: []string{arpOnly + ":22"}, before: fails(arpOnly+":22", noSocket),
			want: map[string]string{arpOnly: "null"}},
		{name: "own list", ports: []string{"22,80", "8000-8001"}, open: []string{ip + ":80", next + ":8001"},
			want: map[string]string{ip: "[80]", arpOnly: "[]", next: "[8001]"}},
		{name: "own list, only ARP shows it", ports: []string{"80"}, ping: true, open: []string{ip + ":80", arpOnly + ":80"},
			want: map[string]string{ip: "[80]", arpOnly: "null"}},
		{name: "own list, no socket", ports: []string{"22,80"}, open: []string{ip + ":80", ip + ":22"}, before: fails(ip+":22", noSocket),
			want: map[string]string{ip: "[80] partial", arpOnly: "[]"}},
		{name: "no web check", noWeb: true, open: []string{ip + ":80", ip + ":22"}, before: fails(ip+":22", noSocket),
			want: map[string]string{ip: "[80]", arpOnly: "absent"}},
	} {
		for _, guarded := range []bool{false, true} {
			if guarded && c.ping { // its ping has no seam for one answer
				continue
			}
			t.Run(c.name+", guarded "+strconv.FormatBool(guarded), func(t *testing.T) {
				lan := newFakeLAN(t)
				for _, address := range c.open {
					lan.device(address, answers(httpOK))
				}
				lan.before = c.before
				ping, arp, limit := pingSweep, scanARP, webAddedLimit
				t.Cleanup(func() { pingSweep, scanARP, webAddedLimit = ping, arp, limit })
				if c.limit != 0 {
					webAddedLimit = c.limit
				}
				shown := map[string]string{arpOnly: "00:1a:8c:00:00:01"}
				scanARP = func([]*net.IPNet, map[string]struct{}, time.Duration) (map[string]string, error) { return shown, nil }
				openers.arpSweep = func(context.Context, *netguard.Binding, []*net.IPNet, map[string]struct{}, time.Duration) (map[string]string, error) {
					return shown, nil
				}
				pingSweep = func([]net.IP, time.Duration, int) []PingResult { return []PingResult{{IP: net.IPv4(192, 168, 1, 20)}} }
				config := ScanConfig{Subnets: []string{"192.168.1.20/30"}, Methods: []string{"arp", "port_scan"}, PortRanges: c.ports, Timeout: time.Second, WebCheck: !c.noWeb}
				var hosts []DiscoveredHost
				var err error
				if guarded {
					b := fixtureBinding
					config.Bind = &b
					hosts, err = NewScanner(config).ScanContext(context.Background())
				} else {
					if c.ping {
						config.Methods = append(config.Methods, "ping")
					}
					hosts, err = NewScanner(config).Scan()
				}
				if err != nil {
					t.Fatal(err)
				}
				got := map[string]string{}
				for _, h := range hosts {
					got[h.IP] = portsAndField(t, h)
				}
				if !reflect.DeepEqual(got, c.want) {
					t.Errorf("%v, want %v", got, c.want)
				}
			})
		}
	}
}

func portsAndField(t *testing.T, h DiscoveredHost) string {
	t.Helper()
	text, err := json.Marshal(h)
	if err != nil {
		t.Fatal(err)
	}
	var sent struct {
		OpenPorts        json.RawMessage
		OpenPortsPartial json.RawMessage
	}
	if err := json.Unmarshal(text, &sent); err != nil {
		t.Fatal(err)
	}
	out := "absent"
	if sent.OpenPorts != nil { // null too
		out = "null"
		var open []struct{ Port int }
		if err := json.Unmarshal(sent.OpenPorts, &open); err != nil {
			t.Fatal(err)
		}
		if open != nil {
			ports := []int{}
			for _, p := range open {
				ports = append(ports, p.Port)
			}
			out = fmt.Sprint(ports)
		}
	}
	switch field := string(sent.OpenPortsPartial); field {
	case "":
	case "true":
		out += " partial"
	default:
		out += " " + field
	}
	return out
}

// Near the end of the pass a connect gets only what is left. A longer one would hold the
// scan beyond its limit.
func TestAddedPorts_TheConnectEndsWithThePass(t *testing.T) {
	newFakeLAN(t)
	limit := webAddedLimit
	t.Cleanup(func() { webAddedLimit = limit })
	for _, c := range []struct{ pass, timeout, most time.Duration }{
		{5 * time.Second, time.Hour, 5 * time.Second},
		{time.Hour, 5 * time.Second, 5 * time.Second},
	} {
		webAddedLimit = c.pass
		var mu sync.Mutex
		var got []time.Duration
		openers.dialTCP = func(_ context.Context, _ *netguard.Binding, _ string, timeout time.Duration) (net.Conn, error) {
			mu.Lock()
			defer mu.Unlock()
			got = append(got, timeout)
			return nil, errClosed
		}
		tried := scanAddedPorts(t.Context(), nil, []string{"192.168.1.20"}, map[string][]OpenPort{}, c.timeout, 2)
		if len(got) != len(webExtraPorts) || slices.Min(got) <= 0 || slices.Max(got) > c.most {
			t.Errorf("pass %v, timeout %v: %v", c.pass, c.timeout, got)
		}
		if cut := c.pass < c.timeout; tried["192.168.1.20"] == cut {
			t.Errorf("pass %v, timeout %v: tried %v", c.pass, c.timeout, tried)
		}
	}
}

// The server drops a scan that takes too long: both steps end in time for it.
func TestWebCheck_EndsInTimeForTheServer(t *testing.T) {
	const ip, closed = "192.168.1.20", "192.168.1.21"
	hang := func(ctx context.Context, address string) error {
		if strings.HasSuffix(address, ":8443") {
			select {
			case <-ctx.Done():
			case <-time.After(10 * time.Second):
			}
			return errFixture
		}
		return nil
	}
	for _, c := range []struct {
		name          string
		limit         time.Duration
		ports         []string
		serve         func(net.Conn)
		before        func(context.Context, string) error
		want, web     string
		wantForClosed string
		asked         bool
	}{
		{"already over", -time.Second, nil, answers(httpOK), nil, "[80] partial", "absent", "null", false},
		{"already over, own list", -time.Second, []string{"22,80"}, answers(httpOK), nil, "[80]", "absent", "[]", false},
		{"during the added ports", 300 * time.Millisecond, nil, answers(httpOK), hang, "[80] partial", "absent", "null", false},
		{"during the web check", time.Second, []string{"22,80"}, silentDevice, nil, "[80]", "absent", "[]", true},
		{"in time", time.Minute, nil, answers(httpOK), nil, "[80]", `{"scheme":"http"}`, "[]", true},
	} {
		for _, guarded := range []bool{false, true} {
			t.Run(c.name+", guarded "+strconv.FormatBool(guarded), func(t *testing.T) {
				lan := newFakeLAN(t)
				webLimits(t, 8*time.Second, 7*time.Second, time.Minute)
				limit, arp := webScanLimit, scanARP
				t.Cleanup(func() { webScanLimit, scanARP = limit, arp })
				webScanLimit = c.limit
				shown := map[string]string{closed: "00:1a:8c:00:00:01"}
				scanARP = func([]*net.IPNet, map[string]struct{}, time.Duration) (map[string]string, error) { return shown, nil }
				openers.arpSweep = func(context.Context, *netguard.Binding, []*net.IPNet, map[string]struct{}, time.Duration) (map[string]string, error) {
					return shown, nil
				}
				lan.device(ip+":80", c.serve)
				for _, host := range []string{ip, closed} { // so that the pass meets hang
					if c.before != nil {
						lan.device(host+":8443", c.serve)
					}
				}
				lan.before = c.before
				config := ScanConfig{Subnets: []string{"192.168.1.20/31"}, Methods: []string{"arp", "port_scan"}, PortRanges: c.ports, Timeout: time.Second, WebCheck: true}
				if c.before != nil {
					config.Timeout = time.Hour
				}
				began := time.Now()
				var hosts []DiscoveredHost
				var err error
				if guarded {
					b := fixtureBinding
					config.Bind = &b
					hosts, err = NewScanner(config).ScanContext(context.Background())
				} else {
					hosts, err = NewScanner(config).Scan()
				}
				if took := time.Since(began); err != nil || took > 5*time.Second {
					t.Fatalf("%v after %v", err, took)
				}
				got := byIP(hosts)
				if ports, web := portsAndField(t, got[ip]), webOf(t, got[ip], 80); ports != c.want || web != c.web {
					t.Errorf("%s with web %s, want %s with %s", ports, web, c.want, c.web)
				}
				if ports := portsAndField(t, got[closed]); ports != c.wantForClosed {
					t.Errorf("the closed host: %s, want %s", ports, c.wantForClosed)
				}
				if asked := lan.sentTo(ip+":80") != ""; asked != c.asked {
					t.Errorf("asked %t", asked)
				}
				if n := lan.dialled(ip + ":8080"); c.limit < 0 && n != 0 {
					t.Errorf("%d connections to an added port after the end", n)
				}
			})
		}
	}
}

// With the web check every host has openPorts, so that the server can tell this agent from
// an older one: entries, [] for all closed, or null for not known. Without it the key is
// absent as before.
func TestOpenPorts_TheKeyIsAlwaysThere(t *testing.T) {
	const ip, arpOnly, snmpOnly = "192.168.1.20", "192.168.1.21", "192.168.1.22"
	const times = `"firstSeen":"0001-01-01T00:00:00Z","lastSeen":"0001-01-01T00:00:00Z"`
	bare := func(ip, field, methods, more string) string {
		known, null := field, ""
		if field == `"openPorts":null,` { // it stands at the end
			known, null = "", `,"openPorts":null`
		}
		return `{"ip":"` + ip + `","assetType":"unknown",` + known + more + `"methods":[` + methods + `],` + times + null + `}`
	}
	snmp := `"snmpData":{"sysDescr":"","sysObjectId":"","sysName":"X"},`
	for _, c := range []struct {
		name    string
		noWeb   bool
		ports   []string
		methods []string
		open    []string
		noDial  bool
		want    map[string]string
	}{
		{name: "complete list without a web port", ports: []string{"135,445"}, methods: []string{"port_scan"}, open: []string{ip + ":135", ip + ":445"}, want: map[string]string{
			ip: `{"ip":"192.168.1.20","assetType":"workstation","openPorts":[{"port":135,"service":"rpc"},{"port":445,"service":"smb"}],"methods":["port_scan"],` + times + `}`}},
		{name: "incomplete list", methods: []string{"arp", "ping", "port_scan"}, open: []string{arpOnly + ":10000"}, want: map[string]string{
			ip: bare(ip, `"openPorts":[],`, `"ping"`, ""),
			arpOnly: `{"ip":"192.168.1.21","mac":"00:1a:8c:00:00:01","assetType":"unknown","openPorts":[{"port":10000,"service":"","web":{"scheme":"http"}}],` +
				`"openPortsPartial":true,"methods":["arp","port_scan"],` + times + `}`}},
		{name: "no host was fully tried", methods: []string{"ping", "port_scan", "snmp"}, noDial: true, want: map[string]string{
			ip: bare(ip, `"openPorts":null,`, `"ping"`, ""), snmpOnly: bare(snmpOnly, `"openPorts":null,`, `"snmp"`, snmp)}},
		{name: "ping only", methods: []string{"ping"}, want: map[string]string{ip: bare(ip, `"openPorts":null,`, `"ping"`, "")}},
		{name: "SNMP only shows it", ports: []string{"80"}, methods: []string{"ping", "port_scan", "snmp"}, want: map[string]string{
			ip: bare(ip, `"openPorts":[],`, `"ping"`, ""), snmpOnly: bare(snmpOnly, `"openPorts":null,`, `"snmp"`, snmp)}},
		{name: "no web check", noWeb: true, methods: []string{"ping", "port_scan", "snmp"}, want: map[string]string{
			ip: bare(ip, "", `"ping"`, ""), snmpOnly: bare(snmpOnly, "", `"snmp"`, snmp)}},
		{name: "no web check, ping only", noWeb: true, methods: []string{"ping"}, want: map[string]string{ip: bare(ip, "", `"ping"`, "")}},
	} {
		t.Run(c.name, func(t *testing.T) {
			lan := newFakeLAN(t)
			ping, arp, discover := pingSweep, scanARP, discoverSNMP
			t.Cleanup(func() { pingSweep, scanARP, discoverSNMP = ping, arp, discover })
			pingSweep = func([]net.IP, time.Duration, int) []PingResult { return []PingResult{{IP: net.IPv4(192, 168, 1, 20)}} }
			scanARP = func([]*net.IPNet, map[string]struct{}, time.Duration) (map[string]string, error) {
				return map[string]string{arpOnly: "00:1a:8c:00:00:01"}, nil
			}
			discoverSNMP = func([]net.IP, []SNMPCredential, time.Duration, int) map[string]*SNMPInfo {
				return map[string]*SNMPInfo{snmpOnly: {SysName: "X"}}
			}
			for _, address := range c.open {
				lan.device(address, answers(httpOK))
			}
			if c.noDial {
				openers.dialTCP = func(context.Context, *netguard.Binding, string, time.Duration) (net.Conn, error) {
					return nil, syscall.EMFILE
				}
			}
			hosts := webScan(t, func(config *ScanConfig) {
				config.Subnets, config.Methods, config.PortRanges, config.WebCheck = []string{"192.168.1.20/30"}, c.methods, c.ports, !c.noWeb
			})
			got := map[string]string{}
			for ip, h := range hosts {
				h.FirstSeen, h.LastSeen = time.Time{}, time.Time{}
				for i := range h.OpenPorts {
					if server := h.OpenPorts[i].Web.Server; server != nil {
						server.CheckedAt = ""
					}
				}
				text, err := json.Marshal([]any{h, &h}) // as a value and behind a pointer
				if err != nil {
					t.Fatal(err)
				}
				one := strings.ReplaceAll(string(text[1:len(text)/2]), `,"checkedAt":""`, "")
				if string(text[1:len(text)/2]) != string(text[len(text)/2+1:len(text)-1]) {
					t.Errorf("differs behind a pointer: %s", text)
				}
				got[ip] = one
			}
			if len(got) != len(c.want) {
				t.Errorf("%v", got)
			}
			for ip, want := range c.want {
				if got[ip] != want {
					t.Errorf("got  %s\nwant %s", got[ip], want)
				}
			}
		})
	}
}

// Ranges and subnets of a profile may overlap. Each port is sent once.
func TestWebCheck_SendsEachPortOnce(t *testing.T) {
	for _, web := range []bool{true, false} {
		for _, guarded := range []bool{false, true} {
			lan := newFakeLAN(t)
			lan.device("192.168.1.20:22", bannerDevice)
			lan.device("192.168.1.20:80", answers(httpOK))
			lan.device("192.168.1.20:81", answers(httpOK))
			config := ScanConfig{Subnets: []string{"192.168.1.20", "192.168.1.20/31"}, Methods: []string{"port_scan"}, PortRanges: []string{"20-80,80-81", "22,79-82"}, Timeout: time.Second, WebCheck: web}
			var hosts []DiscoveredHost
			var err error
			if guarded {
				b := fixtureBinding
				config.Bind = &b
				hosts, err = NewScanner(config).ScanContext(context.Background())
			} else {
				hosts, err = NewScanner(config).Scan()
			}
			if err != nil || len(hosts) != 1 {
				t.Fatal(hosts, err)
			}
			got := portsAndField(t, hosts[0])
			if web && got != "[22 80 81]" || !web && !strings.HasPrefix(got, "[22 22") { // unchanged without it
				t.Errorf("web check %t, guarded %t: %s", web, guarded, got)
			}
			if web && (webOf(t, hosts[0], 80) != `{"scheme":"http"}` || strings.Count(lan.sentTo("192.168.1.20:80"), "GET /") != 1) {
				t.Errorf("guarded %t: %s asked %q", guarded, webOf(t, hosts[0], 80), lan.sentTo("192.168.1.20:80"))
			}
		}
	}
}
