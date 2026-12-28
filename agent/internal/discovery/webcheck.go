package discovery

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"maps"
	"math/rand/v2"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
)

// The web check asks the open ports where a web server is usual for one page, so that
// the technician is offered a page that opens (#15481).

// webPorts are the only ports that are ever asked, and whether HTTPS is tried first.
// Nothing is sent to any other port: a raw print port, such as 9100, prints what it
// receives.
var webPorts = map[int]bool{
	80: false, 81: false, 5000: false, 8000: false, 8080: false, 8081: false, 8888: false,
	443: true, 4443: true, 5001: true, 7443: true, 8006: true, 8443: true, 9443: true, 10000: true,
}

// webExtraPorts are what the web check adds to the default port list. They are tried
// after it, and only on hosts that were seen before: on a large network most addresses
// are empty, and each port costs a full timeout there.
var webExtraPorts = []int{8080, 8443, 9443, 8006, 10000}

// Changed only by tests.
var (
	// webCheckLimit is for one port, both schemes together. What a guarded scan waits
	// for a proof does not count.
	webCheckLimit = 3 * time.Second
	// webFirstLimit is how long the first scheme may stay without any answer. It leaves
	// time for the other one.
	webFirstLimit = 2 * time.Second
	// webTotalLimit is for all ports of a scan. Something that takes every connection
	// and never answers, such as a firewall in front of a large range, must not hold the
	// scan's other results back. The ports it leaves over stay unchecked.
	webTotalLimit = 2 * time.Minute
	// webAddedLimit is for the look at webExtraPorts on all hosts.
	webAddedLimit = time.Minute
	// webVerifySlots bounds the certificate verifications that run at once: one that the
	// system does not end goes on after webVerifyLimit.
	webVerifySlots = make(chan struct{}, 16)
)

const (
	// webProofLead is what the binding adds to the time of a connect when it asks for a
	// proof (proofLead of netguard). Asking for it before means that the connect does not
	// wait for a proof on the port's time.
	webProofLead = 2 * time.Second
	// webVerifyLimit is for the system's look at a certificate.
	webVerifyLimit = time.Second
	// webTries is how often one request is begun when the guard ends the connection.
	webTries = 3
	// webLineLimit is the most that is read of an answer.
	webLineLimit = 4 << 10
)

// webRoots is nil for the roots of the system; only tests set it.
var webRoots *x509.CertPool

// WebCheck is what the web check says about one open port. The zero value is a port
// that was not checked, and is left out of the JSON.
type WebCheck struct {
	Checked bool
	Server  *WebServer // nil: no web server answered; null in the JSON
}

func (w WebCheck) MarshalJSON() ([]byte, error) { return json.Marshal(w.Server) }

// WebServer is a web server that answered.
type WebServer struct {
	Scheme string `json:"scheme"` // http or https
	// TLS is trusted or untrusted. It is missing with http, and where the device
	// speaks TLS but no connection to it could be made.
	TLS       string `json:"tls,omitempty"`
	CheckedAt string `json:"checkedAt"` // RFC 3339
}

// checkWebPorts fills in OpenPort.Web. It asks up to workers hosts at a time, and each
// host for one port after the other: small devices have few sockets. It stops when ctx
// is done or webTotalLimit is over; ports it did not come to stay unchecked.
func checkWebPorts(ctx context.Context, b *netguard.Binding, found map[string][]OpenPort, workers int) {
	scan := ctx
	ctx, cancel := context.WithTimeout(scan, webTotalLimit)
	defer cancel()
	jobs := make(chan string)
	var wg sync.WaitGroup
	for range min(workers, len(found)) {
		wg.Go(func() {
			for ip := range jobs {
				ports := found[ip] // sorted by port
				for i := range ports {
					httpsFirst, candidate := webPorts[ports[i].Port]
					switch {
					case !candidate:
					case i > 0 && ports[i-1].Port == ports[i].Port: // overlapping ranges
						ports[i].Web = ports[i-1].Web
					default:
						runProbe("discovery.webWorker", b != nil, func() {
							ports[i].Web = checkWebPort(ctx, b, ip, ports[i].Port, httpsFirst)
						})
					}
				}
			}
		})
	}
produce:
	for ip := range found {
		select {
		case jobs <- ip:
		case <-ctx.Done():
			break produce
		}
	}
	close(jobs)
	wg.Wait()
	if ctx.Err() != nil && scan.Err() == nil {
		slog.Warn("the web check took too long, the other ports stay unchecked", "limit", webTotalLimit)
	}
}

// webReply is what came back for one scheme.
type webReply struct {
	status   int  // 0: no HTTP answer
	spokeTLS bool // something that begins as TLS does, whatever became of it
	silent   bool // no byte within the limit: it may only be slow
	hint     tlsHint
	chain    []*x509.Certificate
	// unknown: the port was not asked, because of the guard, the time or a connection
	// that could not be made. That is no answer, and not the lack of one.
	unknown bool
}

// tlsHint is how much a plain answer says that the port wants HTTPS.
type tlsHint int

const (
	noHint   tlsHint = iota
	weakHint         // a redirect to the default HTTPS port of the same host, which many plain servers send
	portHint         // 400, or a redirect to HTTPS on this very port
)

func checkWebPort(ctx context.Context, b *netguard.Binding, ip string, port int, httpsFirst bool) WebCheck {
	p := webProbe{b: b, ip: ip, port: port, left: webCheckLimit}
	var plain, secure webReply
	if httpsFirst {
		if secure = p.ask(ctx, true, webFirstLimit); secure.status == 0 && !secure.unknown {
			plain = p.ask(ctx, false, webCheckLimit)
		}
	} else {
		plain = p.ask(ctx, false, webFirstLimit)
		if (plain.status == 0 || plain.hint != noHint) && !plain.unknown {
			secure = p.ask(ctx, true, webCheckLimit)
		}
	}
	server := &WebServer{CheckedAt: time.Now().UTC().Format(time.RFC3339)}
	switch {
	case secure.status != 0:
		server.Scheme, server.TLS = "https", trustOf(secure.chain, ip, b != nil)
	case plain.unknown, plain.status == 0 && secure.unknown:
		return WebCheck{}
	case plain.status == 0 && plain.silent != secure.silent:
		return WebCheck{} // it reacts to one, and may be slow with the other
	case plain.status == 0:
		server = nil
	case plain.hint != noHint && secure.spokeTLS:
		// Its TLS is too old for this agent, or it wants a client certificate.
		server.Scheme = "https"
	case (secure.unknown || secure.silent) && (plain.hint == portHint || plain.hint == weakHint && httpsFirst):
		return WebCheck{} // it may be a slow HTTPS server
	default:
		server.Scheme = "http"
	}
	return WebCheck{Checked: true, Server: server}
}

type webProbe struct {
	b    *netguard.Binding
	ip   string
	port int
	left time.Duration
}

// ask sends one request and waits up to limit for the first byte, and up to what is
// left of the port's time for the rest.
func (p *webProbe) ask(ctx context.Context, secure bool, limit time.Duration) webReply {
	for range webTries {
		if p.left <= 0 {
			return webReply{unknown: true}
		}
		if !mayProbe(ctx, p.b, p.left+webProofLead) {
			return webReply{unknown: true}
		}
		var report context.Context
		if p.b != nil {
			_, report = p.b.Reported()
		}
		began := time.Now()
		reply := p.askOnce(ctx, secure, began.Add(min(limit, p.left)), began.Add(p.left))
		p.left -= time.Since(began)
		if reply.status != 0 {
			return reply
		}
		if ctx.Err() != nil {
			return webReply{unknown: true}
		}
		if report == nil || report.Err() == nil {
			return reply
		}
		// A report closed the connection: ask again after the next proof.
	}
	return webReply{unknown: true}
}

func (p *webProbe) askOnce(ctx context.Context, secure bool, first, end time.Time) (reply webReply) {
	address := net.JoinHostPort(p.ip, strconv.Itoa(p.port))
	raw, err := openers.dialTCP(ctx, p.b, address, time.Until(first))
	if err != nil {
		return webReply{unknown: true} // the scan found the port open
	}
	defer func() { _ = raw.Close() }()
	defer context.AfterFunc(ctx, func() { _ = raw.Close() })()
	if raw.SetDeadline(first) != nil {
		return reply
	}
	seen := &firstBytesConn{Conn: raw}
	seen.onFirst = func() {
		if seen.isTLS() || !secure && string(seen.first) == "HT" { // it is slow, but it is what was asked for
			_ = raw.SetDeadline(end)
		}
	}
	defer func() { reply.spokeTLS = seen.isTLS() }()

	conn, host, usual := net.Conn(seen), address, 80
	if secure {
		usual = 443
		// Nothing secret is sent, and any answer counts, so the handshake accepts every
		// certificate. trustOf verifies it afterwards; a second connection for that
		// would be one more for a small device.
		client := tls.Client(seen, &tls.Config{ServerName: p.ip, InsecureSkipVerify: true}) //nolint:gosec
		if err := client.Handshake(); err != nil {
			reply.silent = len(seen.first) == 0 && isTimeout(err)
			return reply
		}
		reply.chain = client.ConnectionState().PeerCertificates
		conn = client
	}
	if p.port == usual {
		host = p.ip
	}
	request := "GET / HTTP/1.1\r\nHost: " + host + "\r\nUser-Agent: BreezeRMM-Discovery/1.0\r\nAccept: */*\r\nConnection: close\r\n\r\n"
	if _, err := io.WriteString(conn, request); err != nil {
		return reply
	}
	answer := bufio.NewReader(io.LimitReader(conn, webLineLimit))
	line, err := answer.ReadString('\n')
	if err != nil {
		reply.silent = len(seen.first) == 0 && isTimeout(err)
		return reply
	}
	if match := statusLine.FindStringSubmatch(line); match != nil {
		reply.status, _ = strconv.Atoi(match[1])
	}
	switch {
	case secure:
	case reply.status == 400: // what a server says to HTTP on its HTTPS port
		reply.hint = portHint
	case reply.status >= 300 && reply.status < 400:
		reply.hint = p.redirectHint(locationIn(answer))
	}
	return reply
}

func isTimeout(err error) bool {
	netErr, ok := errors.AsType[net.Error](err)
	return ok && netErr.Timeout()
}

// locationIn reads the headers up to the Location. It is empty when there is none
// within webLineLimit.
func locationIn(headers *bufio.Reader) string {
	for {
		line, err := headers.ReadString('\n')
		if line = strings.TrimRight(line, "\r\n"); err != nil || line == "" {
			return ""
		}
		if name, value, _ := strings.Cut(line, ":"); strings.EqualFold(name, "Location") {
			return strings.TrimSpace(value)
		}
	}
}

// redirectHint reads where a redirect leads; nobody follows it. A host name is not
// looked up, so it says nothing.
func (p *webProbe) redirectHint(location string) tlsHint {
	to, err := url.Parse(location)
	if err != nil || to.Scheme != "https" || to.Hostname() != p.ip {
		return noHint
	}
	switch to.Port() {
	case strconv.Itoa(p.port):
		return portHint
	case "", "443":
		if p.port == 443 {
			return portHint
		}
		if p.port != 80 { // there it is what every web server says that has both
			return weakHint
		}
	}
	return noHint
}

// statusLine is all that is read of most answers: some devices send more headers than
// a check should read.
var statusLine = regexp.MustCompile(`^HTTP/\d\.\d ([1-9]\d\d)(?: [^\r\n]*)?\r?\n$`)

// firstBytesConn keeps the first two bytes that arrive.
type firstBytesConn struct {
	net.Conn
	onFirst func()
	first   []byte
}

func (c *firstBytesConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if missing := 2 - len(c.first); missing > 0 && n > 0 {
		if c.first = append(c.first, b[:min(n, missing)]...); len(c.first) == 2 {
			c.onFirst()
		}
	}
	return n, err
}

// isTLS: an alert or a handshake record, of any version since SSL 3.
func (c *firstBytesConn) isTLS() bool {
	return len(c.first) == 2 && (c.first[0] == 0x15 || c.first[0] == 0x16) && c.first[1] == 3
}

// trustOf verifies the certificates as a normal connection to ip would. It is empty
// when that cannot be told: the system takes too long, or it would have to judge for a
// guarded scan, which must send nothing beside its binding.
func trustOf(chain []*x509.Certificate, ip string, guarded bool) string {
	if len(chain) == 0 {
		return ""
	}
	otherName := chain[0].VerifyHostname(ip) != nil // the usual case, and Go tells it alone
	if guarded && systemMayFetch {
		// A self-signed certificate for this address may be installed as trusted, which
		// only the system knows.
		if otherName && bytes.Equal(chain[0].RawIssuer, chain[0].RawSubject) {
			return "untrusted"
		}
		return ""
	}
	if otherName {
		return "untrusted"
	}
	options := x509.VerifyOptions{Roots: webRoots, DNSName: ip, Intermediates: x509.NewCertPool()}
	for _, cert := range chain[1:] {
		options.Intermediates.AddCert(cert)
	}
	timer := time.NewTimer(webVerifyLimit)
	defer timer.Stop()
	select {
	case webVerifySlots <- struct{}{}:
	case <-timer.C:
		return ""
	}
	verdict := make(chan string, 1)
	go runProbe("discovery.webVerify", true, func() {
		defer func() { <-webVerifySlots }()
		if _, err := chain[0].Verify(options); err != nil {
			verdict <- "untrusted"
			return
		}
		verdict <- "trusted"
	})
	select {
	case v := <-verdict:
		return v
	case <-timer.C:
		return ""
	}
}

// systemMayFetch: Windows and macOS verify certificates themselves, and may use the
// network for it, such as for a missing issuer or a list of roots. On Linux Go does it
// all.
var systemMayFetch = runtime.GOOS != "linux"

// checkWeb is what a scan with WebCheck does after its port scan: it tries the added
// ports, and asks the web ports. found is the result of the port scan; its hosts are in
// hosts.
func (s *Scanner) checkWeb(ctx context.Context, hosts map[string]*DiscoveredHost, scanned []net.IP, found map[string][]OpenPort) {
	b := s.config.Bind
	s.fillMACs(ctx, hosts) // the system may forget a neighbour while this runs
	s.scanned = scannedAddresses(scanned)
	if s.config.webExtras {
		complete := scanAddedPorts(ctx, b, slices.Collect(maps.Keys(hosts)), found, s.config.Timeout, s.config.Concurrency)
		for addr := range s.scanned {
			if !complete[addr.String()] { // an empty list would call the added ports closed
				delete(s.scanned, addr)
			}
		}
	}
	checkWebPorts(ctx, b, found, s.config.Concurrency)
	for ip, ports := range found {
		hosts[ip].OpenPorts = ports
		hosts[ip].Methods = addMethod(hosts[ip].Methods, "port_scan")
	}
}

// scanAddedPorts tries webExtraPorts on ips, and adds the open ones to found. It ends
// after webAddedLimit. The hosts it returns are those for which every port was tried.
func scanAddedPorts(scan context.Context, b *netguard.Binding, ips []string, found map[string][]OpenPort, timeout time.Duration, workers int) map[string]bool {
	ctx, cancel := context.WithTimeout(scan, webAddedLimit)
	defer cancel()
	type job struct {
		ip   string
		port int
	}
	// Another order each time, so that a limit does not always leave out the same hosts.
	rand.Shuffle(len(ips), func(i, j int) { ips[i], ips[j] = ips[j], ips[i] })
	jobs := make(chan job)
	tried := make(map[string]int, len(ips))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for range min(workers, len(ips)*len(webExtraPorts)) {
		wg.Go(func() {
			for j := range jobs {
				runProbe("discovery.addedPortWorker", b != nil, func() {
					open, known := tryAddedPort(ctx, b, j.ip, j.port, timeout)
					mu.Lock()
					defer mu.Unlock()
					if known {
						tried[j.ip]++
					}
					if open {
						found[j.ip] = append(found[j.ip], OpenPort{Port: j.port, Service: identifyService(j.port)})
					}
				})
			}
		})
	}
produce:
	for _, ip := range ips {
		for _, port := range webExtraPorts {
			select {
			case jobs <- job{ip, port}:
			case <-ctx.Done():
				break produce
			}
		}
	}
	close(jobs)
	wg.Wait()
	complete := make(map[string]bool, len(ips))
	for _, ip := range ips {
		complete[ip] = tried[ip] == len(webExtraPorts)
		slices.SortFunc(found[ip], func(a, b OpenPort) int { return cmp.Compare(a.Port, b.Port) })
	}
	if ctx.Err() != nil && scan.Err() == nil {
		slog.Warn("the scan of the added web ports took too long, the other hosts are left out", "limit", webAddedLimit)
	}
	return complete
}

// saysClosed tells what a closed port or an absent host gives from a failure of this
// computer, such as no free socket or no network.
func saysClosed(err error) bool {
	if isTimeout(err) || errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.EHOSTUNREACH) || errors.Is(err, syscall.EHOSTDOWN) {
		return true
	}
	number, _ := errors.AsType[syscall.Errno](err)
	switch number { // Windows: timed out, refused, host down, host unreachable
	case 10060, 10061, 10064, 10065:
		return true
	}
	return false
}

// tryAddedPort is scanPort that also tells whether it could try: known is false when the
// end of the pass or the guard is why there was no connection.
func tryAddedPort(ctx context.Context, b *netguard.Binding, ip string, port int, timeout time.Duration) (open, known bool) {
	if !mayProbe(ctx, b, timeout) {
		return false, false
	}
	var report context.Context
	if b != nil {
		_, report = b.Reported()
	}
	cut := false
	if end, ok := ctx.Deadline(); ok && time.Until(end) < timeout {
		timeout, cut = time.Until(end), true
		if timeout <= 0 { // no timeout would be no limit
			return false, false
		}
	}
	conn, err := openers.dialTCP(ctx, b, net.JoinHostPort(ip, strconv.Itoa(port)), timeout)
	if err != nil {
		return false, !cut && ctx.Err() == nil && (report == nil || report.Err() == nil) && saysClosed(err)
	}
	_ = conn.Close()
	return true, true
}

// scannedAddresses are the hosts whose ports a web-checked scan looked at.
func scannedAddresses(targets []net.IP) map[netip.Addr]struct{} {
	out := make(map[netip.Addr]struct{}, len(targets))
	for _, ip := range targets {
		if addr, ok := netip.AddrFromSlice(ip); ok {
			out[addr.Unmap()] = struct{}{}
		}
	}
	return out
}

// markScanned gives a host whose ports are all closed an empty list. No list means
// that its ports were not scanned.
func (s *Scanner) markScanned(host *DiscoveredHost) {
	if host.OpenPorts != nil {
		return
	}
	if addr, err := netip.ParseAddr(host.IP); err == nil {
		if _, ok := s.scanned[addr.Unmap()]; ok {
			host.OpenPorts = []OpenPort{}
		}
	}
}

// withoutWebExtras is the host as the old default port list shows it. The ports that
// only the web check adds must not change what it is taken for.
func withoutWebExtras(host DiscoveredHost) DiscoveredHost {
	host.OpenPorts = slices.DeleteFunc(slices.Clone(host.OpenPorts), func(p OpenPort) bool { return slices.Contains(webExtraPorts, p.Port) })
	return host
}
