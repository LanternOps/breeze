package discovery

import (
	"context"
	"errors"
	"net"
	"reflect"
	"syscall"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/snmppoll"
)

func TestPingBound_AsksOneTargetThroughTheBinding(t *testing.T) {
	b := loopbackBinding(t)
	conn, err := systemListenICMP(t.Context(), &b)
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("raw ICMP needs a privilege here")
	}
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
	var sent []string
	b.Sending = func(kind string) { sent = append(sent, kind) }
	if got := PingBound(t.Context(), &b, net.IPv4(127, 0, 0, 1), 3, 2*time.Second); len(got) != 3 || !reflect.DeepEqual(sent, []string{"ping", "ping", "ping"}) {
		t.Fatal(got, sent)
	}
	// No proof, no packet.
	sent = nil
	b.Proven = func(context.Context, time.Duration) error { return netguard.ErrNetworkChanged }
	if got := PingBound(t.Context(), &b, net.IPv4(127, 0, 0, 1), 3, 2*time.Second); len(got) != 0 || len(sent) != 0 {
		t.Fatal(got, sent)
	}
	b = loopbackBinding(t)
	b.InterfaceIndex = 0
	if got := PingBound(t.Context(), &b, net.IPv4(127, 0, 0, 1), 1, time.Second); len(got) != 0 {
		t.Fatal(got)
	}
}

// silentICMP never answers.
type silentICMP struct {
	net.PacketConn
	closed chan struct{}
}

func (c silentICMP) SetDeadline(time.Time) error               { return nil }
func (c silentICMP) WriteTo(p []byte, _ net.Addr) (int, error) { return len(p), nil }
func (c silentICMP) ReadFrom([]byte) (int, net.Addr, error)    { <-c.closed; return 0, nil, net.ErrClosed }
func (c silentICMP) Close() error {
	select {
	case <-c.closed:
	default:
		close(c.closed)
	}
	return nil
}

func TestPingBound_EndsWithItsContext(t *testing.T) {
	prev := openers
	t.Cleanup(func() { openers = prev })
	openers.listenICMP = func(context.Context, *netguard.Binding) (net.PacketConn, error) {
		return silentICMP{closed: make(chan struct{})}, nil
	}
	b := fixtureBinding
	ctx, cancel := context.WithCancel(t.Context())
	time.AfterFunc(20*time.Millisecond, cancel)
	done := make(chan []PingResult, 1)
	go func() { done <- PingBound(ctx, &b, net.IPv4(192, 168, 1, 20), 60, time.Hour) }()
	select {
	case got := <-done:
		if len(got) != 0 {
			t.Fatal(got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("it goes on")
	}
}

// The poll carries credentials: each packet, the repeats included, asks for a proof
// that is young enough for them.
func TestCollectSNMPBound_IsBoundAsTheSNMPPassOfAScan(t *testing.T) {
	sink, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sink.Close() }()
	b := loopbackBinding(t)
	var ages []time.Duration
	var sent []string
	b.Proven = func(_ context.Context, age time.Duration) error { ages = append(ages, age); return nil }
	b.Sending = func(kind string) { sent = append(sent, kind) }
	device := snmppoll.SNMPDevice{IP: "127.0.0.1", Port: uint16(sink.LocalAddr().(*net.UDPAddr).Port), Auth: snmppoll.SNMPAuth{Community: "fixture"},
		OIDs: []string{"1.3.6.1.2.1.1.5.0"}, Timeout: 20 * time.Millisecond, Retries: 1}
	if _, err := CollectSNMPBound(t.Context(), &b, device); err == nil {
		t.Fatal("no error")
	}
	want := netguard.CredentialDatagramAge
	if !reflect.DeepEqual(ages, []time.Duration{want, want}) || !reflect.DeepEqual(sent, []string{"snmp", "snmp"}) {
		t.Fatal(ages, sent)
	}
	b.InterfaceIndex = 0
	if _, err := CollectSNMPBound(t.Context(), &b, device); err == nil || len(sent) != 2 {
		t.Fatal("polled without an interface", err)
	}
}
