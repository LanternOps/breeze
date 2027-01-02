//go:build darwin

package networkcontext

import (
	"context"
	"errors"
	"golang.org/x/net/route"
	"net"
	"syscall"
	"testing"
)

func TestDarwinScopedRoutes(t *testing.T) {
	messages := []route.Message{}
	for _, index := range []int{2, 3} {
		messages = append(messages, &route.RouteMessage{Index: index, Flags: syscall.RTF_UP | syscall.RTF_GATEWAY | syscall.RTF_IFSCOPE, Addrs: []route.Addr{syscall.RTAX_DST: &route.Inet6Addr{}, syscall.RTAX_GATEWAY: &route.Inet6Addr{IP: [16]byte{0xfe, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1}, ZoneID: index}, syscall.RTAX_NETMASK: &route.Inet6Addr{}}})
	}
	rows, e := parseDarwinRoutes(messages, map[int]string{2: "if2", 3: "if3"})
	if e != nil || len(rows) != 2 {
		t.Fatal(rows, e)
	}
	if *rows[0].NextHops[0].Zone == *rows[1].NextHops[0].Zone {
		t.Fatal("collapsed zones")
	}
}

// macOS keeps a route of its own for each remote host that it talks to (cloned
// from the route that covers it, or learned from a redirect). Only configured
// routes belong in the report.
func TestDarwinRoutesLeaveOutPerHostRoutes(t *testing.T) {
	gateway := &route.Inet4Addr{IP: [4]byte{192, 0, 2, 1}}
	host := func(last byte, flags int) route.Message {
		return &route.RouteMessage{Index: 2, Flags: syscall.RTF_UP | syscall.RTF_GATEWAY | syscall.RTF_HOST | flags,
			Addrs: []route.Addr{syscall.RTAX_DST: &route.Inet4Addr{IP: [4]byte{198, 51, 100, last}}, syscall.RTAX_GATEWAY: gateway}}
	}
	defaultRoute := &route.RouteMessage{Index: 2, Flags: syscall.RTF_UP | syscall.RTF_GATEWAY | syscall.RTF_STATIC | syscall.RTF_PRCLONING,
		Addrs: []route.Addr{syscall.RTAX_DST: &route.Inet4Addr{}, syscall.RTAX_GATEWAY: gateway, syscall.RTAX_NETMASK: &route.Inet4Addr{}}}
	rows, e := parseDarwinRoutes([]route.Message{
		defaultRoute,
		host(10, syscall.RTF_WASCLONED),
		host(11, syscall.RTF_DYNAMIC),
		host(12, syscall.RTF_STATIC),
	}, map[int]string{2: "if2"})
	if e != nil {
		t.Fatal(e)
	}
	got := map[string]bool{}
	for _, row := range rows {
		got[row.DestinationPrefix] = true
	}
	if len(rows) != 2 || !got["0.0.0.0/0"] || !got["198.51.100.12/32"] {
		t.Fatalf("got %v, want the default route and the configured host route", got)
	}
}
func TestDarwinDumpFailureIsNotEmptySuccess(t *testing.T) {
	reader := &DarwinReader{Identities: NewInterfaceIdentities(func(s string) (string, error) { return s, nil }), InterfacesOS: func() ([]net.Interface, error) { return nil, nil }, InterfaceAddrs: func(net.Interface) ([]net.Addr, error) { t.Fatal("unexpected address call"); return nil, nil }, FetchRIB: func(int, route.RIBType, int) ([]byte, error) { return nil, syscall.EACCES }}
	s, e := reader.Routes(context.Background(), Context{})
	s = finishSection(s, "routes", "darwin:default", 2048, e)
	if !errors.Is(e, syscall.EACCES) || s.Outcome != Failed {
		t.Fatal(s, e)
	}
}
func TestScopedDNSIncompleteNeverEmptyComplete(t *testing.T) {
	got := ParseScopedDNS([]byte("resolver #1\n  nameserver[0] : 127.0.0.1\n  if_index :"))
	if got.Outcome != Partial || len(got.Rows) != 1 || !got.Rows[0].IsLocalStub {
		t.Fatal(got)
	}
}
func TestScopedDNSSplitDomainsAndZones(t *testing.T) {
	got := ParseScopedDNS([]byte("resolver #1\n nameserver[0] : fe80::1\n if_index : 7 (utun0)\n domain : vpn.example.test\nresolver #2\n nameserver[0] : 192.0.2.53\n search domain[0] : example.test\n"))
	if got.Outcome != Complete || len(got.Rows) != 2 || got.Rows[0].Zone == nil || !got.Rows[0].Domains[0].RouteOnly || got.Rows[1].Domains[0].RouteOnly {
		t.Fatal(got)
	}
}

// #7819: the production reader wires the name-family probe, and Interfaces passes it through.
func TestDarwinReaderReportsInterfaceKind(t *testing.T) {
	r, ok := NewReader("epoch").(*DarwinReader)
	if !ok || r.InterfaceKind == nil {
		t.Fatal("NewReader did not wire an interface-kind probe")
	}
	if got := r.InterfaceKind(net.Interface{Name: "utun3"}); got != "tunnel" {
		t.Fatalf("utun3: kind %q, want tunnel", got)
	}
	reader := &DarwinReader{Identities: NewInterfaceIdentities(func(string) (string, error) { return "key-1", nil }),
		InterfacesOS: func() ([]net.Interface, error) {
			return []net.Interface{{Index: 9, Name: "utun3", Flags: net.FlagUp}}, nil
		},
		InterfaceAddrs: func(net.Interface) ([]net.Addr, error) { return nil, nil },
		InterfaceKind:  r.InterfaceKind}
	s, e := reader.Interfaces(context.Background(), Context{})
	if e != nil || len(s.Rows) != 1 || s.Rows[0].Kind != "tunnel" {
		t.Fatal(s.Rows, e)
	}
}
