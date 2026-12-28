package discovery

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"regexp"
	"runtime"
	"slices"
	"strconv"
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

// webExtraPorts are what the web check adds to the default port list.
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
	webLineLimit = 2 << 10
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
	chain    []*x509.Certificate
	// unknown: the port was not asked, because of the guard, the time or a connection
	// that could not be made. That is no answer, and not the lack of one.
	unknown bool
}

func checkWebPort(ctx context.Context, b *netguard.Binding, ip string, port int, httpsFirst bool) WebCheck {
	p := webProbe{b: b, ip: ip, port: port, left: webCheckLimit}
	var plain, secure webReply
	if httpsFirst {
		if secure = p.ask(ctx, true, webFirstLimit); secure.status == 0 && !secure.unknown {
			plain = p.ask(ctx, false, webCheckLimit)
		}
	} else {
		plain = p.ask(ctx, false, webFirstLimit)
		// 400 is also what a server says to HTTP on its HTTPS port.
		if (plain.status == 0 || plain.status == 400) && !plain.unknown {
			secure = p.ask(ctx, true, webCheckLimit)
		}
	}
	server := &WebServer{CheckedAt: time.Now().UTC().Format(time.RFC3339)}
	switch {
	case secure.status != 0:
		server.Scheme, server.TLS = "https", trustOf(secure.chain, ip, b != nil)
	case plain.unknown || secure.unknown:
		return WebCheck{}
	case plain.status == 400 && secure.spokeTLS: // a TLS that is too old for this agent
		server.Scheme = "https"
	case plain.status != 0:
		server.Scheme = "http"
	default:
		server = nil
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
		if client.Handshake() != nil {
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
	line, err := bufio.NewReader(io.LimitReader(conn, webLineLimit)).ReadString('\n')
	if err != nil {
		return reply
	}
	if match := statusLine.FindStringSubmatch(line); match != nil {
		reply.status, _ = strconv.Atoi(match[1])
	}
	return reply
}

// statusLine is all that is read of an answer: some devices send more headers than a
// check should read.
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
// when that cannot be told: the system takes too long, or it might fetch something for
// a guarded scan, which must send nothing beside its binding.
func trustOf(chain []*x509.Certificate, ip string, guarded bool) string {
	if len(chain) == 0 {
		return ""
	}
	if chain[0].VerifyHostname(ip) != nil { // the usual case, and it needs no system
		return "untrusted"
	}
	if guarded && systemMayFetch && slices.ContainsFunc(chain, namesURL) {
		return ""
	}
	options := x509.VerifyOptions{Roots: webRoots, DNSName: ip, Intermediates: x509.NewCertPool()}
	for _, cert := range chain[1:] {
		options.Intermediates.AddCert(cert)
	}
	verdict := make(chan string, 1)
	go runProbe("discovery.webVerify", true, func() {
		if _, err := chain[0].Verify(options); err != nil {
			verdict <- "untrusted"
			return
		}
		verdict <- "trusted"
	})
	timer := time.NewTimer(webVerifyLimit)
	defer timer.Stop()
	select {
	case v := <-verdict:
		return v
	case <-timer.C:
		return ""
	}
}

// systemMayFetch: Windows and macOS verify certificates themselves, and may ask a URL
// in a certificate for a missing issuer or a revocation list. On Linux Go does it all.
var systemMayFetch = runtime.GOOS != "linux"

func namesURL(cert *x509.Certificate) bool {
	return len(cert.IssuingCertificateURL)+len(cert.OCSPServer)+len(cert.CRLDistributionPoints) > 0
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
