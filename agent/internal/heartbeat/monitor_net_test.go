package heartbeat

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/discovery"
	"github.com/breeze-rmm/agent/internal/snmppoll"
)

var errNoRoute = errors.New("no route")

// recordingNet reaches nothing and notes what a check asks for.
type recordingNet struct{ calls []string }

func (n *recordingNet) note(format string, args ...any) {
	n.calls = append(n.calls, fmt.Sprintf(format, args...))
}

func (n *recordingNet) lookupIP(host string, timeout time.Duration) ([]net.IP, error) {
	n.note("lookup %s %s", host, timeout)
	return []net.IP{net.IPv4(192, 168, 1, 20)}, nil
}

func (n *recordingNet) ping(ip net.IP, count int, timeout time.Duration) []discovery.PingResult {
	n.note("ping %s %d %s", ip, count, timeout)
	return nil
}

func (n *recordingNet) dialTCP(host, port string, timeout time.Duration) (net.Conn, error) {
	n.note("tcp %s %s %s", host, port, timeout)
	return nil, errNoRoute
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func (n *recordingNet) httpClient(tlsConfig *tls.Config, timeout time.Duration) (*http.Client, context.Context, func()) {
	n.note("http client verify=%t %s", !tlsConfig.InsecureSkipVerify, timeout)
	return &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		n.note("http %s %s", r.Method, r.URL)
		return nil, errNoRoute
	})}, context.Background(), func() { n.note("http done") }
}

func (n *recordingNet) resolver(nameserver string, timeout time.Duration) (*net.Resolver, context.Context, context.CancelFunc, error) {
	n.note("resolver %q %s", nameserver, timeout)
	r := &net.Resolver{PreferGo: true, Dial: func(context.Context, string, string) (net.Conn, error) { return nil, errNoRoute }}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	return r, ctx, cancel, nil
}

func (n *recordingNet) collectSNMP(device snmppoll.SNMPDevice) ([]snmppoll.SNMPMetric, error) {
	n.note("snmp %s:%d", device.IP, device.Port)
	return nil, errNoRoute
}

func (n *recordingNet) now() time.Time { return time.Now() }

func TestUnguardedChecksAskOnlyMonitorNet(t *testing.T) {
	previous := unguardedNet
	t.Cleanup(func() { unguardedNet = previous })
	for _, c := range []struct {
		name    string
		handler CommandHandler
		payload map[string]any
		want    []string
	}{
		{"ping", handleNetworkPing, map[string]any{"target": "nas.example", "timeout": float64(2), "count": float64(3)},
			[]string{"lookup nas.example 2s", "ping 192.168.1.20 3 2s", "tcp nas.example 443 2s", "tcp nas.example 80 2s"}},
		{"tcp", handleNetworkTcpCheck, map[string]any{"target": "nas.example", "port": float64(22), "timeout": float64(3)},
			[]string{"tcp nas.example 22 3s"}},
		{"http", handleNetworkHttpCheck, map[string]any{"url": "https://nas.example/x", "method": "HEAD", "verifySsl": false, "timeout": float64(4)},
			[]string{"http client verify=false 4s", "http HEAD https://nas.example/x", "http done"}},
		{"dns", handleNetworkDnsCheck, map[string]any{"hostname": "nas.example", "nameserver": "192.168.1.53", "timeout": float64(1)},
			[]string{`resolver "192.168.1.53" 1s`}},
		{"snmp", handleSnmpPoll, map[string]any{"target": "nas.example", "deviceId": "d", "oids": []any{"1.3.6.1.2.1.1.5.0"}},
			[]string{"snmp nas.example:161"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			n := &recordingNet{}
			unguardedNet = n
			c.handler(nil, Command{ID: "c-1", Payload: c.payload})
			if !slices.Equal(n.calls, c.want) {
				t.Fatalf("calls %q\nwant  %q", n.calls, c.want)
			}
		})
	}
}

// What the unguarded checks open is part of what customers see: a monitor that works
// through a proxyless client, a system resolver or UDP alone must go on doing so.
func TestSystemNetOpensWhatTheChecksAlwaysOpened(t *testing.T) {
	if unguardedNet != (systemNet{}) {
		t.Fatalf("the unguarded checks use %T", unguardedNet)
	}
	config := &tls.Config{InsecureSkipVerify: true} //nolint:gosec // compared, not used
	client, ctx, done := systemNet{}.httpClient(config, 7*time.Second)
	defer done()
	if want := (&http.Client{Timeout: 7 * time.Second, Transport: &http.Transport{TLSClientConfig: config}}); !reflect.DeepEqual(client, want) || ctx != context.Background() {
		t.Fatalf("client %+v", client)
	}

	// Without a name server: the servers of the system, over what the resolver chose.
	system, ctx, cancel, err := systemNet{}.resolver("", time.Second)
	defer cancel()
	if err != nil || !system.PreferGo {
		t.Fatalf("%+v %v", system, err)
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	for _, network := range []string{"udp", "tcp"} {
		conn, err := system.Dial(ctx, network, ln.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		if got := conn.RemoteAddr(); got.Network() != network || got.String() != ln.Addr().String() {
			t.Fatalf("%s %s", got.Network(), got)
		}
		_ = conn.Close()
	}
	for given, want := range map[string]string{"127.0.0.1": "127.0.0.1:53", "127.0.0.1:5353": "127.0.0.1:5353"} {
		named, ctx, cancel, err := systemNet{}.resolver(given, time.Second)
		defer cancel()
		if _, limited := ctx.Deadline(); err != nil || !limited || !named.PreferGo {
			t.Fatalf("%+v %v", named, err)
		}
		conn, err := named.Dial(ctx, "tcp", "192.0.2.1:53")
		if err != nil {
			t.Fatal(err)
		}
		if got := conn.RemoteAddr(); got.Network() != "udp" || got.String() != want {
			t.Fatalf("%s %s", got.Network(), got)
		}
		_ = conn.Close()
	}
}
