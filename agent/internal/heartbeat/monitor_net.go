package heartbeat

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/discovery"
	"github.com/breeze-rmm/agent/internal/snmppoll"
)

// monitorNet is every way in which the SNMP poll and the network checks reach the
// network. The unguarded commands use systemNet, the guarded ones a boundNet.
type monitorNet interface {
	lookupIP(host string, timeout time.Duration) ([]net.IP, error)
	ping(ip net.IP, count int, timeout time.Duration) []discovery.PingResult
	dialTCP(host, port string, timeout time.Duration) (net.Conn, error)
	// httpClient is for one request in the returned context, redirects included. done
	// is called when its body is closed.
	httpClient(tlsConfig *tls.Config, timeout time.Duration) (client *http.Client, ctx context.Context, done func())
	// resolver is for one lookup in the returned context. Without a nameserver it asks
	// the servers of the system, or those of the bound interface.
	resolver(nameserver string, timeout time.Duration) (*net.Resolver, context.Context, context.CancelFunc, error)
	collectSNMP(device snmppoll.SNMPDevice) ([]snmppoll.SNMPMetric, error)
	// now is the clock for response times.
	now() time.Time
}

// unguardedNet is replaced only by tests.
var unguardedNet monitorNet = systemNet{}

// systemNet leaves the interface and the source address to the system.
type systemNet struct{}

func (systemNet) lookupIP(host string, _ time.Duration) ([]net.IP, error) { return net.LookupIP(host) }

func (systemNet) ping(ip net.IP, count int, timeout time.Duration) []discovery.PingResult {
	targets := make([]net.IP, count)
	for i := range targets {
		targets[i] = ip
	}
	return discovery.PingSweep(targets, timeout, 1)
}

func (systemNet) dialTCP(host, port string, timeout time.Duration) (net.Conn, error) {
	return net.DialTimeout("tcp", net.JoinHostPort(host, port), timeout)
}

func (systemNet) httpClient(tlsConfig *tls.Config, timeout time.Duration) (*http.Client, context.Context, func()) {
	return &http.Client{Timeout: timeout, Transport: &http.Transport{TLSClientConfig: tlsConfig}}, context.Background(), func() {}
}

func (systemNet) resolver(nameserver string, timeout time.Duration) (*net.Resolver, context.Context, context.CancelFunc, error) {
	resolver := &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			return dialDNS(ctx, &net.Dialer{}, network, address, timeout)
		},
	}
	if nameserver != "" {
		if !strings.Contains(nameserver, ":") {
			nameserver = nameserver + ":53"
		}
		resolver.Dial = func(ctx context.Context, network, address string) (net.Conn, error) {
			return dialDNS(ctx, &net.Dialer{Timeout: timeout}, "udp", nameserver, timeout)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	return resolver, ctx, cancel, nil
}

func (systemNet) collectSNMP(device snmppoll.SNMPDevice) ([]snmppoll.SNMPMetric, error) {
	return snmppoll.CollectMetrics(device)
}

func (systemNet) now() time.Time { return time.Now() }
