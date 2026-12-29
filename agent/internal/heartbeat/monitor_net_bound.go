package heartbeat

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/discovery"
	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/snmppoll"
)

// Replaced only by tests (TestGuardedSeamsAreSetOnlyByTests).
var (
	pingBound        = discovery.PingBound
	collectSNMPBound = discovery.CollectSNMPBound
)

// Why a check cannot be run through a binding. None of them says anything about the
// target, so none may end as "offline".
var (
	errTargetIPv6     = errors.New("a guarded check reaches IPv4 addresses only")
	errTargetLoopback = errors.New("a guarded check cannot reach a loopback address")
	errNoAddress      = errors.New("no IPv4 address")
	errNoServer       = errors.New("no DNS server gave a usable answer, and the system names none for the bound interface, which may not reach the others")
	errSystemName     = errors.New("the DNS servers of the bound interface do not know this name, which only the system may be able to resolve")
)

// boundNet runs one attempt of a guarded check: everything it opens is held to the
// proven interface, and ends with the attempt.
type boundNet struct {
	attempt guardAttempt
	b       netguard.Binding

	mu    sync.Mutex
	names map[string][]netip.Addr // looked up in this attempt
}

func newBoundMonitorNet(attempt guardAttempt) monitorNet {
	return &boundNet{attempt: attempt, b: attempt.Binding(), names: map[string][]netip.Addr{}}
}

// orDefault: a probe without a limit would never end.
func orDefault(timeout, otherwise time.Duration) time.Duration {
	if timeout <= 0 {
		return otherwise
	}
	return timeout
}

const boundTimeout = 5 * time.Second

func (n *boundNet) now() time.Time { return n.attempt.Now() }

// cannot notes that the check cannot be run through the binding.
func (n *boundNet) cannot(err error) error {
	n.attempt.Fail(err)
	return err
}

// addresses are the IPv4 addresses of a host. A name is looked up at the servers of
// the bound interface.
func (n *boundNet) addresses(ctx context.Context, host string) ([]netip.Addr, error) {
	if ip, err := netip.ParseAddr(host); err == nil {
		return n.reachable([]netip.Addr{ip})
	}
	n.mu.Lock()
	known := n.names[host]
	n.mu.Unlock()
	if known != nil {
		return known, nil
	}
	servers, own := n.attempt.Nameservers()
	if len(servers) == 0 {
		return nil, n.cannot(netguard.ErrNoNameserver)
	}
	var seen netguard.Answers
	all, err := n.b.LookupResolver(ctx, servers, &seen).LookupNetIP(ctx, "ip", host)
	if err != nil {
		n.lookedUp(own, &seen)
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) && dnsErr.IsNotFound && systemName(host) {
		return nil, n.cannot(errSystemName)
	}
	if err != nil {
		return nil, err
	}
	found, err := n.reachable(all)
	if err != nil {
		return nil, err
	}
	n.mu.Lock()
	n.names[host] = found
	n.mu.Unlock()
	return found, nil
}

// lookedUp follows a lookup that ended: that nobody answered is the target's fault only
// when the servers are those of the interface. A run that a report disturbed is
// repeated instead.
func (n *boundNet) lookedUp(own bool, seen *netguard.Answers) {
	if !own && seen.None() && !n.attempt.Disturbed() {
		_ = n.cannot(errNoServer)
	}
}

// systemName: a name without a domain, or in .local. The system finds one with its
// search list, multicast DNS or NetBIOS, none of which goes through the binding.
func systemName(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	return !strings.Contains(host, ".") || strings.HasSuffix(host, ".local")
}

func (n *boundNet) reachable(all []netip.Addr) ([]netip.Addr, error) {
	var found []netip.Addr
	why := errNoAddress
	for _, ip := range all {
		switch ip = ip.Unmap(); {
		case !ip.Is4():
			why = errTargetIPv6
		case (ip.IsLoopback() || ip.IsUnspecified()) && !n.b.SourceAddress.IsLoopback(): // both mean this device
			why = errTargetLoopback
		default:
			found = append(found, ip)
		}
	}
	if len(found) == 0 {
		return nil, n.cannot(why)
	}
	return found, nil
}

func (n *boundNet) lookupIP(host string, timeout time.Duration) ([]net.IP, error) {
	ctx, cancel := n.attempt.WithTimeout(orDefault(timeout, boundTimeout))
	defer cancel()
	found, err := n.addresses(ctx, host)
	if err != nil {
		return nil, err
	}
	out := make([]net.IP, 0, len(found))
	for _, ip := range found {
		out = append(out, ip.AsSlice())
	}
	return out, nil
}

func (n *boundNet) ping(ip net.IP, count int, timeout time.Duration) []discovery.PingResult {
	target, ok := netip.AddrFromSlice(ip)
	if !ok {
		_ = n.cannot(errNoAddress)
		return nil
	}
	if _, err := n.reachable([]netip.Addr{target}); err != nil {
		return nil
	}
	return pingBound(n.attempt.Context(), &n.b, ip, count, timeout)
}

func (n *boundNet) dialTCP(host, port string, timeout time.Duration) (net.Conn, error) {
	timeout = orDefault(timeout, boundTimeout)
	return n.dialHost(n.attempt.Context(), host, port, n.now().Add(timeout), n.b.DialTCP)
}

// dialHost connects to the first address of host that answers before end, by the
// attempt's clock. The connection ends with ctx.
func (n *boundNet) dialHost(ctx context.Context, host, port string, end time.Time,
	dial func(ctx context.Context, address string, timeout time.Duration) (net.Conn, error)) (net.Conn, error) {
	lookup, cancel := n.attempt.WithTimeout(max(end.Sub(n.now()), 0))
	defer cancel()
	found, err := n.addresses(lookup, host)
	if err != nil {
		return nil, err
	}
	var firstErr error
	for i, ip := range found {
		left := end.Sub(n.now()) / time.Duration(len(found)-i)
		if left <= 0 {
			break
		}
		conn, err := dial(ctx, net.JoinHostPort(ip.String(), port), left)
		if err == nil {
			return conn, nil
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	if firstErr == nil {
		firstErr = os.ErrDeadlineExceeded
	}
	return nil, firstErr
}

// httpClient leaves no connection open: each ends with the returned context, also one
// that net/http still dials when the request is over. The returned function waits for
// that one: it may find that the guard cannot tell.
func (n *boundNet) httpClient(tlsConfig *tls.Config, timeout time.Duration) (*http.Client, context.Context, func()) {
	timeout = orDefault(timeout, 2*boundTimeout)
	end := n.now().Add(timeout)
	ctx, cancel := n.attempt.WithTimeout(timeout)
	var mu sync.Mutex // so that no dial begins once the wait has
	var dials sync.WaitGroup
	closed := false
	transport := &http.Transport{
		TLSClientConfig: tlsConfig,
		// Not the context that net/http gives: it does not end with the request.
		DialContext: func(_ context.Context, _, address string) (conn net.Conn, err error) {
			mu.Lock()
			if closed {
				mu.Unlock()
				return nil, net.ErrClosed
			}
			dials.Add(1)
			mu.Unlock()
			defer dials.Done()
			defer n.recovered(&err)
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			return n.dialHost(ctx, host, port, end, n.b.DialRequest)
		},
	}
	return &http.Client{Transport: transport}, ctx, func() {
		cancel()
		mu.Lock()
		closed = true
		mu.Unlock()
		dials.Wait()
		transport.CloseIdleConnections()
	}
}

// recovered is for code that net/http runs in a goroutine of its own, where a panic
// would end the agent.
func (n *boundNet) recovered(err *error) {
	if p := recover(); p != nil {
		*err = n.cannot(fmt.Errorf("the check stopped on an internal error (%T)", p))
	}
}

func (n *boundNet) resolver(nameserver string, timeout time.Duration) (*net.Resolver, context.Context, context.CancelFunc, error) {
	ctx, cancel := n.attempt.WithTimeout(orDefault(timeout, boundTimeout))
	if nameserver == "" {
		servers, own := n.attempt.Nameservers()
		if len(servers) == 0 {
			return nil, ctx, cancel, n.cannot(netguard.ErrNoNameserver)
		}
		seen := &netguard.Answers{}
		done := func() {
			n.lookedUp(own, seen)
			cancel()
		}
		return n.b.LookupResolver(ctx, servers, seen), ctx, done, nil
	}
	host, port, err := splitNameserver(nameserver)
	if err != nil {
		return nil, ctx, cancel, n.cannot(err)
	}
	found, err := n.addresses(ctx, host)
	if err != nil {
		return nil, ctx, cancel, err
	}
	servers := make([]netip.AddrPort, 0, len(found))
	for _, ip := range found {
		servers = append(servers, netip.AddrPortFrom(ip, port))
	}
	return n.b.LookupResolver(ctx, servers, nil), ctx, cancel, nil
}

// splitNameserver: "host", "host:port".
func splitNameserver(s string) (string, uint16, error) {
	if isIPv6(s) {
		return "", 0, errTargetIPv6
	}
	if !strings.Contains(s, ":") {
		return s, 53, nil
	}
	host, port, err := net.SplitHostPort(s)
	number, portErr := strconv.ParseUint(port, 10, 16)
	switch {
	case err != nil || portErr != nil || number == 0 || host == "":
		return "", 0, errors.New("nameserver must be a host, or a host and a port")
	case isIPv6(host):
		return "", 0, errTargetIPv6
	}
	return host, uint16(number), nil
}

func isIPv6(host string) bool {
	ip, err := netip.ParseAddr(strings.Trim(host, "[]"))
	return err == nil && !ip.Is4()
}

func (n *boundNet) collectSNMP(device snmppoll.SNMPDevice) ([]snmppoll.SNMPMetric, error) {
	device.Timeout = max(device.Timeout, 0) // 0 is the client's default
	lookup, cancel := n.attempt.WithTimeout(orDefault(device.Timeout, 2*time.Second))
	defer cancel()
	found, err := n.addresses(lookup, device.IP)
	if err != nil {
		return nil, fmt.Errorf("the SNMP target could not be resolved: %w", err)
	}
	device.IP, device.Clock = found[0].String(), n.now
	return collectSNMPBound(n.attempt.Context(), &n.b, device)
}
