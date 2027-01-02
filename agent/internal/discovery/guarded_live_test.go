package discovery

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/gatewayproof"
	"github.com/breeze-rmm/agent/internal/netguard"
)

// TestLive_GuardedScan runs a guarded scan on a real network. It sends ARP, ICMP,
// TCP and DNS packets, so it skips unless BREEZE_GUARD_LIVE=1, and is started by
// hand, as root or Administrator, on a lab machine.
//
// Inputs: BREEZE_GUARD_GATEWAY, BREEZE_GUARD_GATEWAY_MAC, BREEZE_GUARD_SUBNET, and
// optionally BREEZE_GUARD_EXPECT: "mismatch" (give a MAC that is not the
// gateway's), "change" (move the port to another network when told to, during the
// host scan) or "change-snmp" (the same during the SNMP pass).
//
// With BREEZE_GUARD_SNMP_TARGET (an IPv4 address) and BREEZE_GUARD_SNMP_COMMUNITY
// the normal run also asks that one device with SNMP; "change-snmp" needs both.
//
// BREEZE_GUARD_COPIES (1 to 64) runs that many SNMP passes side by side against the
// one device, each with a session of its own; "change" has none, so it takes no
// copies.
//
// At its end every run prints, in UTC, each report of the system, each hold of the
// sending and its end, and the last send of each kind. It fails if a send began
// after a report and before the next good proof.
//
// It logs counts, interface names, times and the outcome, never an address, a MAC,
// a host name or the community.
func TestLive_GuardedScan(t *testing.T) {
	if os.Getenv("BREEZE_GUARD_LIVE") != "1" {
		t.Skip("live only: set BREEZE_GUARD_LIVE=1 on a lab machine (scans the network it is on)")
	}
	expect := os.Getenv("BREEZE_GUARD_EXPECT")
	if !slices.Contains([]string{"", "mismatch", "change", "change-snmp"}, expect) {
		t.Fatal("BREEZE_GUARD_EXPECT must be empty, mismatch, change or change-snmp")
	}
	snmpTarget, community := os.Getenv("BREEZE_GUARD_SNMP_TARGET"), os.Getenv("BREEZE_GUARD_SNMP_COMMUNITY")
	withSNMP := snmpTarget != "" && community != ""
	if ip, err := netip.ParseAddr(snmpTarget); withSNMP && (err != nil || !ip.Is4()) {
		t.Fatal("BREEZE_GUARD_SNMP_TARGET must be an IPv4 address")
	}
	if !withSNMP && (expect == "change-snmp" || snmpTarget != "" || community != "") {
		t.Fatal("give both BREEZE_GUARD_SNMP_TARGET and BREEZE_GUARD_SNMP_COMMUNITY")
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

	copies := 1
	if v := os.Getenv("BREEZE_GUARD_COPIES"); v != "" {
		if copies, err = strconv.Atoi(v); err != nil || copies < 1 || copies > 64 {
			t.Fatal("BREEZE_GUARD_COPIES must be a number from 1 to 64")
		}
		if copies > 1 && (!withSNMP || expect == "change" || expect == "mismatch") {
			t.Fatal("BREEZE_GUARD_COPIES needs the SNMP variables, and a normal run or change-snmp")
		}
	}

	log := newGuardLog()
	begin := func(session int) (*netguard.Session, error) {
		return netguard.Begin(netguard.WithObserver(context.Background(), log.observer(session)),
			[]netguard.ExpectedGateway{{NetworkID: "live", GatewayID: "live", Address: gateway, MAC: mac}})
	}
	sess, err := begin(1)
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
	sessions := []*netguard.Session{sess}
	defer func() {
		for _, s := range sessions {
			s.Close()
		}
		log.print(t)
	}()
	b := sess.Binding()
	t.Logf("proven on interface %q", b.InterfaceName)
	for len(sessions) < copies {
		s, err := begin(len(sessions) + 1)
		if err != nil {
			t.Fatalf("outcome: the gateway was not proven for session %d: %T", len(sessions)+1, err)
		}
		sessions = append(sessions, s)
	}
	config := ScanConfig{Subnets: []string{subnet}, Methods: []string{"arp", "ping", "port_scan"}, PortRanges: []string{"22", "80", "443"},
		Timeout: time.Second, Concurrency: 64, ResolveHostnames: true, Bind: &b}

	// The SNMP pass asks the one device only.
	snmpPass := func(s *netguard.Session) ([]DiscoveredHost, int, error) {
		b := s.Binding()
		scanner := NewScanner(ScanConfig{Subnets: []string{snmpTarget}, Methods: []string{"snmp"}, SNMPCredentials: []SNMPCredential{{Version: "v2c", Community: community}},
			Timeout: time.Second, Concurrency: 1, Bind: &b})
		hosts, err := scanner.CredentialedPassContext(s.Context(), nil)
		if err != nil {
			return hosts, 0, err
		}
		return hosts, len(scanner.CollectPhysicalFor(s.Context(), hosts, []string{SectionLLDP, SectionFDB}, "default")), nil
	}

	if expect == "change" || expect == "change-snmp" {
		config.PortRanges = []string{"1-1024"}
		scanner := NewScanner(config)
		run := func(s *netguard.Session) ([]DiscoveredHost, error) { return scanner.ScanContext(s.Context()) }
		if expect == "change-snmp" {
			run = func(s *netguard.Session) ([]DiscoveredHost, error) {
				time.Sleep(200 * time.Millisecond) // a device that answers is not flooded
				hosts, _, err := snmpPass(s)
				return hosts, err
			}
		}
		t.Logf("move the port to the other network now (%s UTC)", utc(time.Now()))
		outcomes := make([]string, len(sessions))
		var wg sync.WaitGroup
		for i, s := range sessions {
			ended := make(chan time.Time, 1)
			context.AfterFunc(s.Context(), func() {
				at := time.Now()
				log.note(at, "session %d: the end", i+1)
				ended <- at
			})
			wg.Go(func() {
				for start := time.Now(); time.Since(start) < 5*time.Minute; {
					hosts, err := run(s)
					switch {
					case err == nil: // it was through before the network changed: again
						continue
					case !errors.Is(err, netguard.ErrNetworkChanged) || hosts != nil:
						t.Errorf("outcome: session %d: want ErrNetworkChanged and no hosts, got %T and %d hosts", i+1, err, len(hosts))
					default:
						outcomes[i] = fmt.Sprintf("the session ended at %s UTC: %s", utc(<-ended), endedBecause(err))
					}
					return
				}
				t.Errorf("outcome: session %d: no change seen within 5 minutes", i+1)
			})
		}
		wg.Wait()
		for i, o := range outcomes {
			if o != "" {
				t.Logf("outcome: session %d: network changed, no hosts returned; %s", i+1, o)
			}
		}
		return
	}

	hosts, err := NewScanner(config).ScanContext(sess.Context())
	if err != nil {
		t.Fatalf("outcome: the scan failed: %T", err)
	}
	if withSNMP {
		var wg sync.WaitGroup
		for i, s := range sessions {
			wg.Go(func() {
				if err := s.Reprove(context.Background()); err != nil {
					t.Errorf("outcome: session %d: the gateway was not proven again: %T", i+1, err)
					return
				}
				answered, collected, err := snmpPass(s)
				if err != nil {
					t.Errorf("outcome: session %d: the SNMP pass failed: %T", i+1, err)
					return
				}
				t.Logf("SNMP pass of session %d: %d of 1 device answered, %d collected", i+1, len(answered), collected)
				if len(answered) != 1 {
					t.Error("no SNMP answer: the run does not show that the bound interface carried it")
				}
			})
		}
		wg.Wait()
	}
	if err := sess.Reprove(context.Background()); err != nil {
		t.Fatalf("outcome: the gateway was not proven at the end: %T", err)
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

// endedBecause names the reason without the error's own text, which may hold an
// address.
func endedBecause(err error) string {
	for _, known := range []string{"the link of the interface went down", "another gateway answers", "the change watcher ended", "the network does not settle", "too large to read", "could not be read"} {
		if strings.Contains(err.Error(), known) {
			return known
		}
	}
	if errors.Is(err, gatewayproof.ErrNoAnswer) {
		return "the gateway did not answer"
	}
	return "the address, the route or the gateway changed"
}
