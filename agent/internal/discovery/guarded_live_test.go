package discovery

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
)

// TestLive_GuardedScan runs a guarded scan on a real network. It sends ARP, ICMP,
// TCP and DNS packets, so it skips unless BREEZE_GUARD_LIVE=1, and is started by
// hand, as root or Administrator, on a lab machine.
//
// Inputs: BREEZE_GUARD_GATEWAY, BREEZE_GUARD_GATEWAY_MAC, BREEZE_GUARD_SUBNET, and
// optionally BREEZE_GUARD_EXPECT: "mismatch" (give a MAC that is not the
// gateway's) or "change" (take the bound link down when told to).
//
// It logs counts, interface names and the outcome, never an address, a MAC or a
// host name.
func TestLive_GuardedScan(t *testing.T) {
	if os.Getenv("BREEZE_GUARD_LIVE") != "1" {
		t.Skip("live only: set BREEZE_GUARD_LIVE=1 on a lab machine (scans the network it is on)")
	}
	expect := os.Getenv("BREEZE_GUARD_EXPECT")
	if expect != "" && expect != "mismatch" && expect != "change" {
		t.Fatal("BREEZE_GUARD_EXPECT must be empty, mismatch or change")
	}
	gateway, err := netip.ParseAddr(os.Getenv("BREEZE_GUARD_GATEWAY"))
	if err != nil {
		t.Fatal("BREEZE_GUARD_GATEWAY must be an IPv4 address")
	}
	mac, err := net.ParseMAC(os.Getenv("BREEZE_GUARD_GATEWAY_MAC"))
	if err != nil {
		t.Fatal("BREEZE_GUARD_GATEWAY_MAC must be a MAC address")
	}
	subnet := os.Getenv("BREEZE_GUARD_SUBNET")
	if _, _, err := net.ParseCIDR(subnet); err != nil {
		t.Fatal("BREEZE_GUARD_SUBNET must be a subnet such as 192.168.1.0/24")
	}

	sess, err := netguard.Begin(context.Background(), []netguard.ExpectedGateway{{NetworkID: "live", GatewayID: "live", Address: gateway, MAC: mac}})
	if expect == "mismatch" {
		var mismatch *netguard.MismatchError
		if err == nil {
			sess.Close()
		}
		if !errors.As(err, &mismatch) {
			t.Fatalf("outcome: want a mismatch, got %T", err)
		}
		for _, o := range mismatch.Observed {
			t.Logf("observed a gateway on %q, MAC known: %t", o.InterfaceName, len(o.MAC) > 0)
		}
		t.Logf("outcome: mismatch, %d gateways observed, nothing scanned", len(mismatch.Observed))
		return
	}
	if err != nil {
		t.Fatalf("outcome: the gateway was not proven: %T", err)
	}
	defer sess.Close()
	b := sess.Binding()
	t.Logf("proven on interface %q", b.InterfaceName)
	config := ScanConfig{Subnets: []string{subnet}, Methods: []string{"arp", "ping", "port_scan"}, PortRanges: []string{"22", "80", "443"},
		Timeout: time.Second, Concurrency: 64, ResolveHostnames: true, Bind: &b}

	if expect == "change" {
		config.PortRanges = []string{"1-1024"}
		scanner := NewScanner(config)
		t.Log("toggle the bound link now")
		start := time.Now()
		for time.Since(start) < 120*time.Second {
			hosts, err := scanner.ScanContext(sess.Context())
			if err == nil {
				continue // it was through before the link went: again
			}
			if !errors.Is(err, netguard.ErrNetworkChanged) || hosts != nil {
				t.Fatalf("outcome: want ErrNetworkChanged and no hosts, got %T and %d hosts", err, len(hosts))
			}
			t.Logf("outcome: network changed after %s, no hosts returned", time.Since(start).Round(time.Second))
			return
		}
		t.Fatal("outcome: no change seen within 120 s")
	}

	hosts, err := NewScanner(config).ScanContext(sess.Context())
	if err != nil {
		t.Fatalf("outcome: the scan failed: %T", err)
	}
	if err := sess.Reprove(context.Background()); err != nil {
		t.Fatalf("outcome: the gateway was not proven again: %T", err)
	}
	count := func(match func(DiscoveredHost) bool) (n int) {
		for _, h := range hosts {
			if match(h) {
				n++
			}
		}
		return n
	}
	by := func(method string) int {
		return count(func(h DiscoveredHost) bool { return slices.Contains(h.Methods, method) })
	}
	replies := by("ping")
	t.Logf("outcome: completed on %q: %d hosts, %d ARP answers, %d ping replies, %d with an open port, %d names",
		b.InterfaceName, len(hosts), by("arp"), replies, by("port_scan"), count(func(h DiscoveredHost) bool { return h.Hostname != "" }))
	if replies == 0 {
		t.Error("no ping reply: the run does not show that the bound interface carried it")
	}
}
