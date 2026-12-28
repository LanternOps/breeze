package discovery

import (
	"bufio"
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
	// webScanLimit is when both must have ended, counted from the start of the scan. The
	// server drops a scan that takes 15 minutes, with all its results.
	webScanLimit = 12 * time.Minute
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
	Server  *WebServer // nil: what answered or hung up is no web server; null in the JSON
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
					if !candidate {
						continue
					}
					runProbe("discovery.webWorker", b != nil, func() {
						ports[i].Web = checkWebPort(ctx, b, ip, ports[i].Port, httpsFirst)
					})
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
	silent   bool // nothing within the limit, over TLS once that is up: it may only be slow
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
	weakHint         // a redirect to HTTPS elsewhere, which many plain servers send
	portHint         // 400, or a redirect to HTTPS on this very port
)

func checkWebPort(ctx context.Context, b *netguard.Binding, ip string, port int, httpsFirst bool) WebCheck {
	p := webProbe{b: b, ip: ip, port: port, httpsFirst: httpsFirst, left: webCheckLimit}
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
	case plain.status == 0 && (plain.silent || secure.silent):
		return WebCheck{} // silence is no answer: it may be busy, or wake from sleep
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
	b          *netguard.Binding
	ip         string
	port       int
	httpsFirst bool
	left       time.Duration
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
		reply.silent = line == "" && isTimeout(err)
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

// redirectHint reads where a redirect leads; nobody follows it. A name in it is not
// looked up, so it may be this host or another one. That says something only on a port
// where HTTPS is usual.
func (p *webProbe) redirectHint(location string) tlsHint {
	to, err := url.Parse(location)
	if err != nil || to.Scheme != "https" || to.Hostname() == "" {
		return noHint
	}
	if to.Hostname() != p.ip {
		if port := to.Port(); p.httpsFirst && (port == "" || port == "443" || port == strconv.Itoa(p.port)) {
			return weakHint
		}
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
	if chain[0].VerifyHostname(ip) != nil { // the usual case, and Go tells it alone
		return "untrusted"
	}
	if guarded && systemMayFetch {
		return ""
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
// ports, and asks the web ports. found is the result of the port scan of targets; its
// hosts are in hosts. missed are the hosts on which that scan could not try a port.
//
// It ends webScanLimit after the start of the scan, and does nothing when that is over.
func (s *Scanner) checkWeb(scan context.Context, hosts map[string]*DiscoveredHost, targets []net.IP, found map[string][]OpenPort, missed map[string]bool) {
	b := s.config.Bind
	s.fillMACs(scan, hosts) // the system may forget a neighbour while this runs
	ctx, cancel := context.WithDeadline(scan, s.began.Add(webScanLimit))
	defer cancel()
	s.scanned = scannedAddresses(targets, missed)
	for ip, ports := range found { // the profile's ranges or subnets may overlap
		found[ip] = slices.CompactFunc(ports, func(a, b OpenPort) bool { return a.Port == b.Port })
	}
	if s.config.webExtras {
		complete := scanAddedPorts(ctx, b, slices.Collect(maps.Keys(hosts)), found, s.config.Timeout, s.config.Concurrency)
		for addr := range s.scanned {
			if !complete[addr.String()] { // an empty list would call the added ports closed
				delete(s.scanned, addr)
			}
		}
	}
	checkWebPorts(ctx, b, found, s.config.Concurrency)
	if ctx.Err() != nil && scan.Err() == nil {
		slog.Warn("the scan takes long, what is left of the web check is left out", "limit", webScanLimit)
	}
	for ip, ports := range found {
		hosts[ip].OpenPorts = ports
		hosts[ip].OpenPortsPartial = !s.triedAll(ip)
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
					open, known := tryPort(ctx, b, j.ip, j.port, timeout)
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

// scannedAddresses are the targets without those that missed a port.
func scannedAddresses(targets []net.IP, missed map[string]bool) map[netip.Addr]struct{} {
	out := make(map[netip.Addr]struct{}, len(targets))
	for _, ip := range targets {
		if addr, ok := netip.AddrFromSlice(ip); ok && !missed[ip.String()] {
			out[addr.Unmap()] = struct{}{}
		}
	}
	return out
}

// triedAll tells whether every port of the scan's list was tried on this host.
func (s *Scanner) triedAll(ip string) bool {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return false
	}
	_, ok := s.scanned[addr.Unmap()]
	return ok
}

// markScanned gives a host whose ports are all closed an empty list. No list means
// that none was found open, but not every port was tried.
func (s *Scanner) markScanned(host *DiscoveredHost) {
	host.webChecked = s.config.WebCheck
	if host.OpenPorts == nil && s.triedAll(host.IP) {
		host.OpenPorts = []OpenPort{}
	}
}

// withoutWebExtras is the host as the old default port list shows it. The ports that
// only the web check adds must not change what it is taken for.
func withoutWebExtras(host DiscoveredHost) DiscoveredHost {
	host.OpenPorts = slices.DeleteFunc(slices.Clone(host.OpenPorts), func(p OpenPort) bool { return slices.Contains(webExtraPorts, p.Port) })
	return host
}
