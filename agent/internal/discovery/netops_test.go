package discovery

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net"
	"net/netip"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors/networkcontext"
	"github.com/breeze-rmm/agent/internal/netguard"
)

var fixtureBinding = netguard.Binding{NetworkID: "n-1", GatewayID: "g-1", GatewayAddress: netip.MustParseAddr("192.168.1.1"),
	GatewayMAC: net.HardwareAddr{0xa4, 0x2b, 0xb0, 0x11, 0x22, 0x9c}, InterfaceName: "Ethernet", InterfaceIndex: 4, SourceAddress: netip.MustParseAddr("192.168.1.57"),
	Proven: alwaysProven, Reported: nothingReported}

func nothingReported() (bool, context.Context) { return false, context.Background() }

func alwaysProven(ctx context.Context, _ time.Duration) error { return ctx.Err() }

func loopbackBinding(t *testing.T) netguard.Binding {
	t.Helper()
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback == 0 || iface.Flags&net.FlagUp == 0 {
			continue
		}
		b := netguard.Binding{InterfaceName: iface.Name, InterfaceIndex: uint32(iface.Index), SourceAddress: netip.MustParseAddr("127.0.0.1"), Proven: alwaysProven, Reported: nothingReported, ProofAge: func() time.Duration { return 0 }}
		lc := b.ListenConfig()
		pc, err := lc.ListenPacket(context.Background(), "udp4", "127.0.0.1:0")
		if errors.Is(err, syscall.EPERM) {
			t.Skip("SO_BINDTODEVICE needs CAP_NET_RAW here")
		}
		if err != nil {
			t.Fatal(err)
		}
		_ = pc.Close()
		return b
	}
	t.Skip("no loopback interface that is up")
	return netguard.Binding{}
}

func TestBoundOpeners_DialTCPUsesBinding(t *testing.T) {
	b := loopbackBinding(t)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	conn, err := systemOpeners().dialTCP(context.Background(), &b, ln.Addr().String(), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	seen, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = seen.Close() }()
	if ip := seen.RemoteAddr().(*net.TCPAddr).IP.String(); ip != "127.0.0.1" {
		t.Fatalf("source = %s", ip)
	}
	// The binding decides, not the route: without one nothing is dialed.
	b.InterfaceIndex = 0
	if conn, err := systemOpeners().dialTCP(context.Background(), &b, ln.Addr().String(), 2*time.Second); err == nil {
		_ = conn.Close()
		t.Fatal("dialed without an interface")
	}
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	b = loopbackBinding(t)
	if conn, err := systemOpeners().dialTCP(cancelled, &b, ln.Addr().String(), 2*time.Second); err == nil {
		_ = conn.Close()
		t.Fatal("dialed after the cancel")
	}
}

func TestBoundOpeners_ListenICMPUsesBinding(t *testing.T) {
	b := loopbackBinding(t)
	conn, err := systemOpeners().listenICMP(context.Background(), &b)
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("raw ICMP needs a privilege here")
	}
	if err != nil {
		t.Fatal(err)
	}
	if got := conn.LocalAddr().String(); got != "127.0.0.1" {
		t.Errorf("listens on %s", got)
	}
	_ = conn.Close()
	b.InterfaceIndex = 0
	if conn, err := systemOpeners().listenICMP(context.Background(), &b); err == nil {
		_ = conn.Close()
		t.Fatal("listened without an interface")
	}
	b = loopbackBinding(t)
	if got := pingSweepWith(context.Background(), &b, []net.IP{net.IPv4(127, 0, 0, 1)}, 2*time.Second, 2); len(got) != 1 {
		t.Fatalf("no answer to a bound ping of the loopback address: %v", got)
	}
}

func TestBoundOpeners_SNMPConfigIsBound(t *testing.T) {
	b := loopbackBinding(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	cred := SNMPCredential{Version: "v2c", Community: "fixture"}
	cfg := boundSNMPConfig(ctx, &b, cred.clientConfig("127.0.0.1", time.Second))
	if cfg.LocalAddr != "127.0.0.1:0" || cfg.Control == nil || cfg.Context != ctx || !cfg.NoPacketLog {
		t.Fatalf("%q control=%v context=%v quiet=%v", cfg.LocalAddr, cfg.Control != nil, cfg.Context, cfg.NoPacketLog)
	}
	plain := cred.clientConfig("127.0.0.1", time.Second)
	if got := boundSNMPConfig(ctx, nil, plain); !reflect.DeepEqual(got, plain) {
		t.Fatal("an unbound client is not as before")
	}

	sink, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sink.Close() }()
	cfg.Port, cfg.Timeout = uint16(sink.LocalAddr().(*net.UDPAddr).Port), 50*time.Millisecond
	client, err := systemOpeners().newSNMPClient(ctx, &b, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	_, _ = client.Get("1.3.6.1.2.1.1.5.0")
	_ = sink.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, src, err := sink.ReadFromUDP(make([]byte, 2048)); err != nil || src.IP.String() != "127.0.0.1" {
		t.Fatal(src, err)
	}
	b.InterfaceIndex = 0
	if client, err := systemOpeners().newSNMPClient(ctx, &b, cfg); err == nil {
		client.Close()
		t.Fatal("connected without an interface")
	}
}

// Whatever the log level, a guarded run writes no credential and no host list.
func TestBoundSNMP_LogsNoCredential(t *testing.T) {
	b := loopbackBinding(t)
	var out bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&out, &slog.HandlerOptions{Level: slog.LevelDebug})))
	defer slog.SetDefault(prev)
	creds := []SNMPCredential{
		{Version: "v2c", Community: "fixture-community", Port: 9, Timeout: 20 * time.Millisecond},
		{Version: "v3", Username: "fixture-user", AuthProtocol: "sha", AuthPassphrase: "fixture-auth-pass", PrivProtocol: "aes", PrivPassphrase: "fixture-priv-pass", Port: 9, Timeout: 20 * time.Millisecond},
	}
	discoverSNMPWith(context.Background(), &b, []net.IP{net.IPv4(127, 0, 0, 1)}, creds, 20*time.Millisecond, 1)
	log := out.String()
	if !strings.Contains(log, "SNMP discovery") || strings.Contains(log, "fixture-") || strings.Contains(log, "127.0.0.1") {
		t.Fatal(log)
	}
}

func TestBoundOpeners_LookupUsesOnlyTheBoundServers(t *testing.T) {
	b := loopbackBinding(t)
	if _, err := systemOpeners().lookupAddr(context.Background(), &b, "192.168.1.20"); err == nil || !strings.Contains(err.Error(), netguard.ErrNoNameserver.Error()) {
		t.Fatalf("err = %v, want no server", err)
	}
}

// neighborReader is a reader with only the parts boundNeighborsFrom uses.
type neighborReader struct {
	networkcontext.Reader
	rows []networkcontext.NeighborRow
}

func (neighborReader) Contexts(context.Context) (networkcontext.Manifest, error) {
	return networkcontext.Manifest{Contexts: []networkcontext.Context{{ContextKey: "c"}}}, nil
}
func (neighborReader) Interfaces(context.Context, networkcontext.Context) (networkcontext.Section[networkcontext.InterfaceRow], error) {
	return networkcontext.Section[networkcontext.InterfaceRow]{Rows: []networkcontext.InterfaceRow{
		{InterfaceKey: "wifi", OSIndex: 7, CurrentMAC: "00:1a:8c:00:00:07"}, {InterfaceKey: "eth", OSIndex: 4, CurrentMAC: "00:1a:8c:00:00:04"}}}, nil
}
func (r neighborReader) Neighbors(context.Context, networkcontext.Context) (networkcontext.Section[networkcontext.NeighborRow], error) {
	return networkcontext.Section[networkcontext.NeighborRow]{Rows: r.rows}, errors.New("one row could not be read")
}

func TestBoundOpeners_NeighborsOnlyBoundInterface(t *testing.T) {
	row := func(ip, key, mac, state string) networkcontext.NeighborRow {
		n := networkcontext.NeighborRow{Address: ip, InterfaceKey: key, State: state}
		if mac != "" {
			n.MAC = &mac
		}
		return n
	}
	r := neighborReader{rows: []networkcontext.NeighborRow{
		row("192.168.1.20", "eth", "00:1a:8c:00:00:01", "reachable"),
		row("192.168.1.21", "wifi", "3c:37:86:aa:bb:10", "reachable"),
		row("192.168.1.20", "wifi", "3c:37:86:aa:bb:10", "reachable"),
		row("192.168.1.22", "eth", "3c:37:86:aa:bb:10", "failed"),
		row("192.168.1.23", "eth", "", "incomplete"),
		row("fe80::1", "eth", "3c:37:86:aa:bb:10", "reachable"),
	}}
	want := map[string]string{"192.168.1.20": "00:1a:8c:00:00:01", "192.168.1.57": "00:1a:8c:00:00:04"}
	if got := boundNeighborsFrom(context.Background(), r, &fixtureBinding); !reflect.DeepEqual(got, want) {
		t.Fatal(got)
	}
	gone := fixtureBinding
	gone.InterfaceIndex = 9
	if got := boundNeighborsFrom(context.Background(), r, &gone); len(got) != 0 {
		t.Fatal(got)
	}
}

func TestArpInterfaceAllowed(t *testing.T) {
	mac := net.HardwareAddr{0, 0x1a, 0x8c, 0, 0, 1}
	eth := net.Interface{Index: 4, Flags: net.FlagUp, HardwareAddr: mac}
	wifi := net.Interface{Index: 7, Flags: net.FlagUp, HardwareAddr: mac}
	for name, c := range map[string]struct {
		iface net.Interface
		b     *netguard.Binding
		want  bool
	}{
		"unbound, first":     {eth, nil, true},
		"unbound, second":    {wifi, nil, true},
		"unbound, down":      {net.Interface{Index: 4, HardwareAddr: mac}, nil, false},
		"unbound, loopback":  {net.Interface{Index: 1, Flags: net.FlagUp | net.FlagLoopback, HardwareAddr: mac}, nil, false},
		"unbound, no MAC":    {net.Interface{Index: 4, Flags: net.FlagUp}, nil, false},
		"bound, own":         {eth, &fixtureBinding, true},
		"bound, other":       {wifi, &fixtureBinding, false},
		"bound, own is down": {net.Interface{Index: 4, HardwareAddr: mac}, &fixtureBinding, false},
		"empty binding":      {net.Interface{Flags: net.FlagUp, HardwareAddr: mac}, &netguard.Binding{}, false},
	} {
		if got := arpInterfaceAllowed(c.iface, c.b); got != c.want {
			t.Errorf("%s: %v", name, got)
		}
	}
	if !arpSourceAllowed(net.IPv4(10, 1, 2, 57), nil) || !arpSourceAllowed(net.IPv4(192, 168, 1, 57), &fixtureBinding) ||
		arpSourceAllowed(net.IPv4(192, 168, 1, 58), &fixtureBinding) || arpSourceAllowed(nil, &fixtureBinding) {
		t.Error("a bound sweep asks from the proven source only")
	}
}
