//go:build linux

package networkcontext

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

// The recorded* answers are the unedited output of
//
//	busctl --system --json=short get-property <service> <path> <interface> <property>
//
// For a property, busctl prints the value itself in "data". There is no list
// around it (that exists only for the arguments of a method call).
//
// "bus" answers come from a small Python service on a private dbus-daemon
// (DBUS_SYSTEM_BUS_ADDRESS) with properties of the types a(iiay), a(isb) and
// aa{sv}. systemd 245 (245.4-4ubuntu3.24), 249 (249.11-0ubuntu3.23) and 255
// (255.4-1ubuntu8.19) printed the same bytes for every one of them, so there is
// one form to read.
//
// "real" answers come from systemd-resolved 255 and NetworkManager 1.46.0
// themselves, run in a container with two veth interfaces.
const (
	recordedBusDNSNone      = `{"type":"a(iiay)","data":[]}` + "\n"
	recordedBusDNSOne       = `{"type":"a(iiay)","data":[[2,2,[10,0,0,1]]]}` + "\n"
	recordedBusDNSThree     = `{"type":"a(iiay)","data":[[0,2,[192,0,2,53]],[2,2,[10,0,0,1]],[2,10,[254,128,0,0,0,0,0,0,0,0,0,0,0,0,0,1]]]}` + "\n"
	recordedBusDomainsNone  = `{"type":"a(isb)","data":[]}` + "\n"
	recordedBusDomainsOne   = `{"type":"a(isb)","data":[[2,"example.test",false]]}` + "\n"
	recordedBusDomainsThree = `{"type":"a(isb)","data":[[0,"global.example.test",false],[2,"example.test",false],[2,".",true]]}` + "\n"
	recordedBusNMNone       = `{"type":"aa{sv}","data":[]}` + "\n"
	recordedBusNMOne        = `{"type":"aa{sv}","data":[{"nameservers":{"type":"as","data":["10.0.0.1","10.0.0.2"]},"domains":{"type":"as","data":["example.test"]},"interface":{"type":"s","data":"eth0"},"priority":{"type":"i","data":100},"vpn":{"type":"b","data":false}}]}` + "\n"
	// A VPN entry, an ordinary one, and one without "nameservers".
	recordedBusNMThree = `{"type":"aa{sv}","data":[{"nameservers":{"type":"as","data":["10.8.0.1"]},"domains":{"type":"as","data":["~corp.example.test"]},"interface":{"type":"s","data":"tun0"},"priority":{"type":"i","data":50},"vpn":{"type":"b","data":true}},{"nameservers":{"type":"as","data":["10.0.0.1","10.0.0.2"]},"domains":{"type":"as","data":["example.test"]},"interface":{"type":"s","data":"eth0"},"priority":{"type":"i","data":100},"vpn":{"type":"b","data":false}},{"domains":{"type":"as","data":["lab.example.test"]},"interface":{"type":"s","data":"eth1"},"priority":{"type":"i","data":100},"vpn":{"type":"b","data":false}}]}` + "\n"

	recordedRealDNS     = `{"type":"a(iiay)","data":[[0,2,[192,0,2,1]],[6,10,[254,128,0,0,0,0,0,0,0,0,0,0,0,0,0,1]],[4,2,[192,0,2,53]],[4,2,[192,0,2,54]]]}` + "\n"
	recordedRealDomains = `{"type":"a(isb)","data":[[6,"my_corp.test",true],[4,"example.test",false],[4,".",true]]}` + "\n"
	recordedRealNM      = `{"type":"aa{sv}","data":[{"nameservers":{"type":"as","data":["198.51.100.53","198.51.100.54"]},"domains":{"type":"as","data":["example.test"]},"interface":{"type":"s","data":"v0"},"priority":{"type":"i","data":100},"vpn":{"type":"b","data":false}},{"nameservers":{"type":"as","data":["fe80::1"]},"interface":{"type":"s","data":"v0"},"priority":{"type":"i","data":100},"vpn":{"type":"b","data":false}},{"nameservers":{"type":"as","data":["203.0.113.53"]},"domains":{"type":"as","data":["~corp.test"]},"interface":{"type":"s","data":"v1"},"priority":{"type":"i","data":100},"vpn":{"type":"b","data":false}}]}` + "\n"
)

// fakeBus answers busctl get-property by property name. A property it does not
// hold fails as busctl does when the service is not on the bus.
type fakeBus map[string]string

var errNoService = errors.New("exit status 1")

func (b fakeBus) Output(ctx context.Context, name string, args ...string) ([]byte, error) {
	if e := ctx.Err(); e != nil {
		return nil, e
	}
	want := map[string][]string{
		"DNS":           {"org.freedesktop.resolve1", "/org/freedesktop/resolve1", "org.freedesktop.resolve1.Manager"},
		"Domains":       {"org.freedesktop.resolve1", "/org/freedesktop/resolve1", "org.freedesktop.resolve1.Manager"},
		"Configuration": {"org.freedesktop.NetworkManager", "/org/freedesktop/NetworkManager/DnsManager", "org.freedesktop.NetworkManager.DnsManager"},
	}
	property := args[len(args)-1]
	call := append(append([]string{"--system", "--json=short", "get-property"}, want[property]...), property)
	if name != "/usr/bin/busctl" || !reflect.DeepEqual(args, call) {
		return nil, errors.New("unexpected command: " + name + " " + strings.Join(args, " "))
	}
	answer, ok := b[property]
	if !ok {
		return nil, errNoService
	}
	return []byte(answer), nil
}

// describe renders rows as "address interface zone [domains] [stub]", "-" for none and
// "~" before a route-only domain.
func describe(rows []ResolverRow) []string {
	text := func(s *string) string {
		if s == nil {
			return "-"
		}
		return *s
	}
	out := []string{}
	for _, r := range rows {
		domains := []string{}
		for _, d := range r.Domains {
			name := d.Name
			if d.RouteOnly {
				name = "~" + name
			}
			domains = append(domains, name)
		}
		line := []string{r.Address, text(r.InterfaceKey), text(r.Zone)}
		if len(domains) > 0 {
			line = append(line, strings.Join(domains, ","))
		}
		if r.IsLocalStub {
			line = append(line, "stub")
		}
		out = append(out, strings.Join(line, " "))
	}
	return out
}

func checkSection(t *testing.T, s ResolverSection, e error, mechanism string, outcome Outcome, reason string, want []string) {
	t.Helper()
	if e != nil {
		t.Fatalf("error %v, rows %v", e, describe(s.Rows))
	}
	if got := describe(s.Rows); !reflect.DeepEqual(got, want) {
		t.Fatalf("rows\n got %q\nwant %q", got, want)
	}
	if s = finishSection(s, "resolvers", "linux:test", 128, nil); s.Outcome != outcome || s.ReasonCode != reason {
		t.Fatalf("outcome %q %q, want %q %q", s.Outcome, s.ReasonCode, outcome, reason)
	}
	keys := map[string]bool{}
	for _, r := range s.Rows {
		if r.Mechanism != mechanism || r.Port != 53 || r.Transport != "udp_tcp" || r.Domains == nil {
			t.Fatalf("row %+v, want mechanism %s", r, mechanism)
		}
		// The API refuses a whole report in which two rows share a key.
		if r.RowKey == "" || keys[r.RowKey] {
			t.Fatalf("row key %q empty or used twice", r.RowKey)
		}
		keys[r.RowKey] = true
	}
}

func TestReadResolved(t *testing.T) {
	const linkLocal = `[254,128,0,0,0,0,0,0,0,0,0,0,0,0,0,1]`
	for _, test := range []struct {
		name, dns, domains string
		outcome            Outcome
		reason             string
		want               []string
	}{
		{"no server", recordedBusDNSNone, recordedBusDomainsNone, Complete, "", []string{}},
		{"one server", recordedBusDNSOne, recordedBusDomainsOne, Complete, "", []string{"10.0.0.1 linux-ifindex:2 - example.test"}},
		{"one server, no domain", recordedBusDNSOne, recordedBusDomainsNone, Complete, "", []string{"10.0.0.1 linux-ifindex:2 -"}},
		{"global, IPv4 and link-local", recordedBusDNSThree, recordedBusDomainsThree, Complete, "", []string{
			"192.0.2.53 - - global.example.test",
			"10.0.0.1 linux-ifindex:2 - example.test,~.",
			"fe80::1 linux-ifindex:2 linux-ifindex:2 example.test,~.",
		}},
		// my_corp.test is a domain the API does not accept. It is left out, and
		// every server stays.
		{"real answer", recordedRealDNS, recordedRealDomains, Partial, "split_dns_unavailable", []string{
			"192.0.2.1 - -",
			"fe80::1 linux-ifindex:6 linux-ifindex:6",
			"192.0.2.53 linux-ifindex:4 - example.test,~.",
			"192.0.2.54 linux-ifindex:4 - example.test,~.",
		}},
		{"server order is not address order", `{"type":"a(iiay)","data":[[2,2,[10,0,0,9]],[2,2,[10,0,0,1]],[2,2,[10,0,0,5]]]}`, recordedBusDomainsNone, Complete, "", []string{
			"10.0.0.9 linux-ifindex:2 -", "10.0.0.1 linux-ifindex:2 -", "10.0.0.5 linux-ifindex:2 -",
		}},
		// resolved lists a server once per port or TLS name; this property shows neither.
		{"repeated server", `{"type":"a(iiay)","data":[[2,2,[10,0,0,1]],[2,2,[10,0,0,1]],[3,2,[10,0,0,1]]]}`, recordedBusDomainsNone, Complete, "", []string{
			"10.0.0.1 linux-ifindex:2 -", "10.0.0.1 linux-ifindex:3 -",
		}},
		{"loopback server", `{"type":"a(iiay)","data":[[0,2,[127,0,0,1]]]}`, recordedBusDomainsNone, Complete, "", []string{"127.0.0.1 - - stub"}},
		// resolved names lo (index 1) for a loopback server of the whole system,
		// as recorded in recordedLoopbackAfterQuery.
		{"loopback server on lo is global", `{"type":"a(iiay)","data":[[1,2,[127,0,0,1]],[4,2,[192,0,2,53]]]}`, `{"type":"a(isb)","data":[[0,"global.example.test",false]]}`, Complete, "", []string{"127.0.0.1 - - global.example.test stub", "192.0.2.53 linux-ifindex:4 -"}},
		{"IPv4-mapped server", `{"type":"a(iiay)","data":[[0,10,[0,0,0,0,0,0,0,0,0,0,255,255,10,0,0,9]],[0,2,[10,0,0,9]],[2,10,[0,0,0,0,0,0,0,0,0,0,255,255,10,0,0,9]]]}`, recordedBusDomainsNone, Complete, "", []string{"10.0.0.9 - -", "10.0.0.9 linux-ifindex:2 -"}},
		{"wrong address length", `{"type":"a(iiay)","data":[[2,2,[10,0,0]],[2,2,[10,0,0,1]]]}`, recordedBusDomainsOne, Partial, "resolver_entry_unreadable", []string{"10.0.0.1 linux-ifindex:2 - example.test"}},
		{"unknown family", `{"type":"a(iiay)","data":[[2,2,[10,0,0,1]],[2,99,[10,0,0,2]]]}`, recordedBusDomainsNone, Partial, "resolver_entry_unreadable", []string{"10.0.0.1 linux-ifindex:2 -"}},
		{"octet out of range", `{"type":"a(iiay)","data":[[2,2,[10,0,0,256]],[2,2,[10,0,0,1]]]}`, recordedBusDomainsNone, Partial, "resolver_entry_unreadable", []string{"10.0.0.1 linux-ifindex:2 -"}},
		{"entry of another shape", `{"type":"a(iiay)","data":["x",[2,2],[2,2,[10,0,0,1]]]}`, recordedBusDomainsNone, Partial, "resolver_entry_unreadable", []string{"10.0.0.1 linux-ifindex:2 -"}},
		{"link-local without an interface", `{"type":"a(iiay)","data":[[0,10,` + linkLocal + `],[2,2,[10,0,0,1]]]}`, recordedBusDomainsNone, Partial, "resolver_entry_unreadable", []string{"10.0.0.1 linux-ifindex:2 -"}},
		{"IPv6 server that is not link-local", `{"type":"a(iiay)","data":[[2,10,[32,1,13,184,0,0,0,0,0,0,0,0,0,0,0,83]]]}`, recordedBusDomainsNone, Complete, "", []string{"2001:db8::53 linux-ifindex:2 -"}},
		{"domains without data", recordedBusDNSOne, `{"type":"a(isb)"}`, Partial, "split_dns_unavailable", []string{"10.0.0.1 linux-ifindex:2 -"}},
		{"domains are not a list", recordedBusDNSOne, `{"type":"s","data":"x"}`, Partial, "split_dns_unavailable", []string{"10.0.0.1 linux-ifindex:2 -"}},
		{"domain entry of another shape", recordedBusDNSOne, `{"type":"a(isb)","data":[[2,"example.test"],[2,"lab.example.test",false]]}`, Partial, "split_dns_unavailable", []string{"10.0.0.1 linux-ifindex:2 - lab.example.test"}},
		{"unreadable server and domain", `{"type":"a(iiay)","data":[[2,2,[10]],[2,2,[10,0,0,1]]]}`, `{"type":"a(isb)","data":[[2]]}`, Partial, "resolver_entry_unreadable", []string{"10.0.0.1 linux-ifindex:2 -"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, e := readResolved(context.Background(), fakeBus{"DNS": test.dns, "Domains": test.domains})
			checkSection(t, s, e, "systemd_resolved", test.outcome, test.reason, test.want)
		})
	}
}

func TestReadResolvedRefusesAnUnusableAnswer(t *testing.T) {
	for name, bus := range map[string]fakeBus{
		"no data":            {"DNS": `{"type":"a(iiay)"}`, "Domains": recordedBusDomainsNone},
		"null data":          {"DNS": `{"type":"a(iiay)","data":null}`, "Domains": recordedBusDomainsNone},
		"data is not a list": {"DNS": `{"type":"s","data":"x"}`, "Domains": recordedBusDomainsNone},
		"not JSON":           {"DNS": `a(iiay) 0`, "Domains": recordedBusDomainsNone},
		"no server readable": {"DNS": `{"type":"a(iiay)","data":[[2,2,[10]]]}`, "Domains": recordedBusDomainsNone},
	} {
		t.Run(name, func(t *testing.T) {
			if s, e := readResolved(context.Background(), bus); !errors.Is(e, ErrMalformed) {
				t.Fatal(describe(s.Rows), e)
			}
		})
	}
	if _, e := readResolved(context.Background(), fakeBus{}); !errors.Is(e, errNoService) {
		t.Fatal(e)
	}
}

func TestReadResolvedKeepsServersWhenDomainsCannotBeRead(t *testing.T) {
	s, e := readResolved(context.Background(), fakeBus{"DNS": recordedBusDNSOne})
	checkSection(t, s, e, "systemd_resolved", Partial, "split_dns_unavailable", []string{"10.0.0.1 linux-ifindex:2 -"})

	// A cancelled read is not a list without domains.
	ctx, cancel := context.WithCancel(context.Background())
	s, e = readResolved(ctx, cancelAfterDNS{fakeBus{"DNS": recordedBusDNSOne}, cancel})
	if !errors.Is(e, context.Canceled) {
		t.Fatal(describe(s.Rows), e)
	}
}

type cancelAfterDNS struct {
	fakeBus
	cancel context.CancelFunc
}

func (b cancelAfterDNS) Output(ctx context.Context, name string, args ...string) ([]byte, error) {
	out, e := b.fakeBus.Output(ctx, name, args...)
	b.cancel()
	return out, e
}

func TestBusPropertyReturnsTheValueAsItIs(t *testing.T) {
	read := func(answer string) (any, error) {
		return busProperty(context.Background(), fakeBus{"DNS": answer}, "org.freedesktop.resolve1", "/org/freedesktop/resolve1", "org.freedesktop.resolve1.Manager", "DNS")
	}
	for answer, want := range map[string]int{recordedBusDNSNone: 0, recordedBusDNSOne: 1, recordedBusDNSThree: 3} {
		v, e := read(answer)
		if list, ok := v.([]any); e != nil || !ok || len(list) != want {
			t.Fatalf("%s: got %v, %v", answer, v, e)
		}
	}
	for _, answer := range []string{`{"type":"a(iiay)"}`, `{"type":"a(iiay)","data":null}`, ``} {
		if v, e := read(answer); !errors.Is(e, ErrMalformed) {
			t.Fatalf("%q: got %v, %v", answer, v, e)
		}
	}
}

// The API refuses a whole report for a domain that is not a host name, or for
// more than 64 domains in one row.
func TestReadResolvedKeepsDomainsWithinTheReportFormat(t *testing.T) {
	entries := []string{`[2,"UPPER.Example.Test.",false]`, `[2,"",false]`, `[2,"-a.test",false]`, `[2,"a..test",false]`, `[2,"` + strings.Repeat("a", 64) + `.test",false]`, `[2,"` + strings.Repeat("a.", 126) + `aa",false]`}
	s, e := readResolved(context.Background(), fakeBus{"DNS": recordedBusDNSOne, "Domains": `{"type":"a(isb)","data":[` + strings.Join(entries, ",") + `]}`})
	checkSection(t, s, e, "systemd_resolved", Partial, "split_dns_unavailable", []string{"10.0.0.1 linux-ifindex:2 - upper.example.test"})

	// 253 characters are the longest name, with or without the final dot.
	longest := strings.Repeat("a.", 126) + "a"
	if len(longest) != 253 {
		t.Fatal(len(longest))
	}
	s, e = readResolved(context.Background(), fakeBus{"DNS": recordedBusDNSOne, "Domains": `{"type":"a(isb)","data":[[2,"` + longest + `.",false]]}`})
	checkSection(t, s, e, "systemd_resolved", Complete, "", []string{"10.0.0.1 linux-ifindex:2 - " + longest})

	many := []string{}
	for i := range 65 {
		many = append(many, `[2,"d`+strconv.Itoa(i)+`.test",false]`)
	}
	s, e = readResolved(context.Background(), fakeBus{"DNS": recordedBusDNSOne, "Domains": `{"type":"a(isb)","data":[` + strings.Join(many, ",") + `]}`})
	if e != nil || len(s.Rows) != 1 || len(s.Rows[0].Domains) != 64 || s.Outcome != Partial || s.ReasonCode != "split_dns_unavailable" {
		t.Fatal(s, e)
	}
	s, e = readResolved(context.Background(), fakeBus{"DNS": recordedBusDNSOne, "Domains": `{"type":"a(isb)","data":[` + strings.Join(many[:64], ",") + `]}`})
	if e != nil || len(s.Rows) != 1 || len(s.Rows[0].Domains) != 64 || s.Outcome == Partial {
		t.Fatal(s, e)
	}
}

func TestReadNetworkManagerDNS(t *testing.T) {
	for _, test := range []struct {
		name, configuration string
		outcome             Outcome
		reason              string
		want                []string
	}{
		{"no entry", recordedBusNMNone, Complete, "", []string{}},
		{"one entry", recordedBusNMOne, Complete, "", []string{"10.0.0.1 linux-ifname:eth0 - example.test", "10.0.0.2 linux-ifname:eth0 - example.test"}},
		{"vpn entry, and one without nameservers", recordedBusNMThree, Complete, "", []string{
			"10.8.0.1 linux-ifname:tun0 - ~corp.example.test",
			"10.0.0.1 linux-ifname:eth0 - example.test",
			"10.0.0.2 linux-ifname:eth0 - example.test",
		}},
		{"real answer", recordedRealNM, Complete, "", []string{
			"198.51.100.53 linux-ifname:v0 - example.test",
			"198.51.100.54 linux-ifname:v0 - example.test",
			"fe80::1 linux-ifname:v0 linux-ifname:v0",
			"203.0.113.53 linux-ifname:v1 - ~corp.test",
		}},
		{"unreadable server", `{"type":"aa{sv}","data":[{"nameservers":{"type":"as","data":["dns+tls://192.0.2.9","10.0.0.1"]},"interface":{"type":"s","data":"eth0"}}]}`, Partial, "resolver_entry_unreadable", []string{"10.0.0.1 linux-ifname:eth0 -"}},
		{"link-local without an interface", `{"type":"aa{sv}","data":[{"nameservers":{"type":"as","data":["fe80::1","10.0.0.1"]}}]}`, Partial, "resolver_entry_unreadable", []string{"10.0.0.1 - -"}},
		{"zones and IPv4-mapped addresses", `{"type":"aa{sv}","data":[{"nameservers":{"type":"as","data":["fe80::1%eth0","2001:db8::53%eth0","::ffff:10.0.0.9","10.0.0.9"]},"interface":{"type":"s","data":"eth0"}},{"nameservers":{"type":"as","data":["fe80::2%eth1"]}}]}`, Complete, "", []string{
			"fe80::1 linux-ifname:eth0 linux-ifname:eth0", "2001:db8::53 linux-ifname:eth0 -", "10.0.0.9 linux-ifname:eth0 -", "fe80::2 - eth1",
		}},
		{"entry of another shape", `{"type":"aa{sv}","data":["x",{"nameservers":{"type":"s","data":"x"}},{"nameservers":{"type":"as","data":["10.0.0.1"]}}]}`, Partial, "resolver_entry_unreadable", []string{"10.0.0.1 - -"}},
		{"unreadable domain", `{"type":"aa{sv}","data":[{"nameservers":{"type":"as","data":["10.0.0.1"]},"domains":{"type":"as","data":[7,"my_corp.test","~.","example.test"]},"interface":{"type":"s","data":"eth0"}}]}`, Partial, "split_dns_unavailable", []string{"10.0.0.1 linux-ifname:eth0 - ~.,example.test"}},
		{"domains of another shape", `{"type":"aa{sv}","data":[{"nameservers":{"type":"as","data":["10.0.0.1"]},"domains":{"type":"s","data":"example.test"}}]}`, Partial, "split_dns_unavailable", []string{"10.0.0.1 - -"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, e := readNetworkManagerDNS(context.Background(), fakeBus{"Configuration": test.configuration})
			checkSection(t, s, e, "network_manager", test.outcome, test.reason, test.want)
		})
	}
	for name, answer := range map[string]string{"no data": `{"type":"aa{sv}"}`, "no server readable": `{"type":"aa{sv}","data":[{"nameservers":{"type":"as","data":["x"]}}]}`} {
		if s, e := readNetworkManagerDNS(context.Background(), fakeBus{"Configuration": answer}); !errors.Is(e, ErrMalformed) {
			t.Fatal(name, describe(s.Rows), e)
		}
	}
}

func TestReadLinuxDNSOrderOfSources(t *testing.T) {
	resolvConf := filepath.Join(t.TempDir(), "resolv.conf")
	if e := os.WriteFile(resolvConf, []byte("nameserver 127.0.0.53\nsearch example.test\n"), 0o600); e != nil {
		t.Fatal(e)
	}
	resolved := []string{"10.0.0.1 linux-ifindex:2 - example.test"}
	manager := []string{"10.0.0.1 linux-ifname:eth0 - example.test", "10.0.0.2 linux-ifname:eth0 - example.test"}
	file := []string{"127.0.0.53 - - example.test stub"}
	for _, test := range []struct {
		name, mechanism string
		bus             fakeBus
		outcome         Outcome
		reason          string
		want            []string
	}{
		{"resolved has servers", "systemd_resolved", fakeBus{"DNS": recordedBusDNSOne, "Domains": recordedBusDomainsOne, "Configuration": recordedBusNMOne}, Complete, "", resolved},
		{"resolved has none, NetworkManager has", "network_manager", fakeBus{"DNS": recordedBusDNSNone, "Domains": recordedBusDomainsNone, "Configuration": recordedBusNMOne}, Complete, "", manager},
		{"resolved is absent, NetworkManager has", "network_manager", fakeBus{"Configuration": recordedBusNMOne}, Complete, "", manager},
		{"no resolved server is readable", "network_manager", fakeBus{"DNS": `{"type":"a(iiay)","data":[[2,2,[10]]]}`, "Domains": recordedBusDomainsNone, "Configuration": recordedBusNMOne}, Complete, "", manager},
		{"neither has any", "resolv_conf", fakeBus{"DNS": recordedBusDNSNone, "Domains": recordedBusDomainsNone, "Configuration": recordedBusNMNone}, Partial, "split_dns_unavailable", file},
		{"resolved has none, NetworkManager is absent", "resolv_conf", fakeBus{"DNS": recordedBusDNSNone, "Domains": recordedBusDomainsNone}, Partial, "split_dns_unavailable", file},
		{"neither is on the bus", "resolv_conf", fakeBus{}, Partial, "split_dns_unavailable", file},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, e := readLinuxDNSFrom(context.Background(), test.bus, resolvConf, nil)
			checkSection(t, s, e, test.mechanism, test.outcome, test.reason, test.want)
		})
	}
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if s, e := readLinuxDNSFrom(cancelled, fakeBus{}, resolvConf, nil); !errors.Is(e, context.Canceled) {
		t.Fatal(describe(s.Rows), e)
	}
}

// The rows leave the reader with the interface key of the inventory, for both
// ways the sources name an interface (index and name).
func TestLinuxResolversCarryTheInventoryInterfaceKey(t *testing.T) {
	for name, bus := range map[string]fakeBus{
		"systemd-resolved": {"DNS": recordedRealDNS, "Domains": recordedRealDomains},
		"NetworkManager":   {"Configuration": recordedRealNM},
	} {
		t.Run(name, func(t *testing.T) {
			r := &LinuxReader{Identities: NewInterfaceIdentities(func(evidence string) (string, error) { return StableEvidenceKey("epoch", evidence), nil }),
				InterfacesOS: func() ([]net.Interface, error) {
					return []net.Interface{{Index: 4, Name: "v0"}, {Index: 6, Name: "v1"}}, nil
				},
				InterfaceAddrs: func(net.Interface) ([]net.Addr, error) { return nil, nil },
				DNS: func(ctx context.Context) (ResolverSection, error) {
					return readLinuxDNSFrom(ctx, bus, "/nonexistent", nil)
				}}
			interfaces, e := r.Interfaces(context.Background(), Context{})
			if e != nil || len(interfaces.Rows) != 2 {
				t.Fatal(interfaces, e)
			}
			known := map[string]bool{}
			for _, i := range interfaces.Rows {
				known[i.InterfaceKey] = true
			}
			s, e := r.Resolvers(context.Background(), Context{})
			if e != nil || len(s.Rows) != 4 {
				t.Fatal(describe(s.Rows), e)
			}
			if wantPartial := name == "systemd-resolved"; wantPartial != (s.Outcome == Partial && s.ReasonCode == "split_dns_unavailable") {
				t.Fatalf("outcome %q %q", s.Outcome, s.ReasonCode)
			}
			keys := map[string]bool{}
			for _, row := range s.Rows {
				if keys[row.RowKey] {
					t.Fatalf("%s: row key used twice", row.Address)
				}
				keys[row.RowKey] = true
				if row.Address == "192.0.2.1" {
					if row.InterfaceKey != nil {
						t.Fatalf("a global server has interface %q", *row.InterfaceKey)
					}
					continue
				}
				if row.InterfaceKey == nil || !known[*row.InterfaceKey] {
					t.Fatalf("%s: interface key is not one of the inventory", row.Address)
				}
				if linkLocal := row.Address == "fe80::1"; linkLocal != (row.Zone != nil) || (linkLocal && *row.Zone != *row.InterfaceKey) {
					t.Fatalf("%s: wrong zone", row.Address)
				}
			}
		})
	}
}

// With no server there is nothing the domains could belong to. The call would
// cost its own time limit on a slow bus.
func TestReadResolvedAsksForNoDomainsWithoutAServer(t *testing.T) {
	calls := []string{}
	s, e := readResolved(context.Background(), recordingBus{fakeBus{"DNS": recordedBusDNSNone, "Domains": recordedBusDomainsOne}, &calls})
	checkSection(t, s, e, "systemd_resolved", Complete, "", []string{})
	if !reflect.DeepEqual(calls, []string{"DNS"}) {
		t.Fatalf("asked for %q", calls)
	}
}

type recordingBus struct {
	fakeBus
	calls *[]string
}

func (b recordingBus) Output(ctx context.Context, name string, args ...string) ([]byte, error) {
	*b.calls = append(*b.calls, args[len(args)-1])
	return b.fakeBus.Output(ctx, name, args...)
}

// The API refuses a whole report for any of these in one row or section.
func TestResolvConfStaysWithinTheReportFormat(t *testing.T) {
	many := []string{}
	for i := range 65 {
		many = append(many, "d"+strconv.Itoa(i)+".test")
	}
	for _, test := range []struct {
		name, file, reason string
		want               []string
	}{
		{"domains", "nameserver 10.0.0.1\nsearch my_corp.test Corp.test. .\n", "split_dns_unavailable", []string{"10.0.0.1 - - corp.test,."}},
		{"same server twice", "nameserver 10.0.0.1\nnameserver 10.0.0.2\nnameserver 10.0.0.1\n", "split_dns_unavailable", []string{"10.0.0.1 - -", "10.0.0.2 - -"}},
		{"same server as an IPv4-mapped address", "nameserver ::ffff:10.0.0.9\nnameserver 10.0.0.9\nnameserver ::ffff:127.0.0.1\n", "split_dns_unavailable", []string{"10.0.0.9 - -", "127.0.0.1 - - stub"}},
		{"65 domains", "nameserver 10.0.0.1\nsearch " + strings.Join(many, " ") + "\n", "split_dns_unavailable", []string{"10.0.0.1 - - " + strings.Join(many[:64], ",")}},
		{"zones", "nameserver fe80::1%eth0\nnameserver 2001:db8::53%eth0\n", "split_dns_unavailable", []string{"fe80::1 - eth0", "2001:db8::53 - -"}},
		{"zone longer than a key", "nameserver 10.0.0.1\nnameserver fe80::1%" + strings.Repeat("z", 256) + "\n", "resolver_entry_unreadable", []string{"10.0.0.1 - -"}},
		{"link-local without a zone", "nameserver fe80::1\nnameserver 10.0.0.1\n", "resolver_entry_unreadable", []string{"10.0.0.1 - -"}},
		// The C library passes over a line that is not an address.
		{"no address", "nameserver router\nnameserver 10.0.0.1\n", "split_dns_unavailable", []string{"10.0.0.1 - -"}},
		{"no server", "search example.test\n", "split_dns_unavailable", []string{}},
	} {
		t.Run(test.name, func(t *testing.T) {
			checkSection(t, parseResolvConf([]byte(test.file)), nil, "resolv_conf", Partial, test.reason, test.want)
		})
	}
}

// Recorded from systemd-resolved 255 while /etc/resolv.conf was replaced; the
// link server 192.0.2.53 stayed the same. resolved reads a file that is not its
// own only at its next query, so its list changes some time after the file. It
// keeps the servers of a file that was then removed, and goes on asking them.
const (
	recordedLinkOnly           = `{"type":"a(iiay)","data":[[4,2,[192,0,2,53]]]}` + "\n"
	recordedFileSeven          = `{"type":"a(iiay)","data":[[0,2,[198,51,100,7]],[4,2,[192,0,2,53]]]}` + "\n"
	recordedFileEight          = `{"type":"a(iiay)","data":[[0,2,[198,51,100,8]],[4,2,[192,0,2,53]]]}` + "\n"
	recordedLoopbackAfterQuery = `{"type":"a(iiay)","data":[[1,2,[127,0,0,1]],[4,2,[192,0,2,53]]]}` + "\n"
)

func TestReadLinuxDNSReportsTheServersInUse(t *testing.T) {
	link := []string{"192.0.2.53 linux-ifindex:4 -"}
	seven := []string{"198.51.100.7 - - vpn.test"}
	manager := []string{"198.51.100.53 linux-ifname:v0 - example.test", "198.51.100.54 linux-ifname:v0 - example.test", "fe80::1 linux-ifname:v0 linux-ifname:v0", "203.0.113.53 linux-ifname:v1 - ~corp.test"}
	const stub, uplink, sevenFile = "nameserver 127.0.0.53\n", "nameserver 192.0.2.53\n", "nameserver 198.51.100.7\nsearch vpn.test\n"
	const own, foreign, missing = "own", "foreign", "missing"
	resolved := func(dns string) fakeBus {
		return fakeBus{"DNS": dns, "Domains": recordedBusDomainsNone}
	}
	onlyNM := fakeBus{"Configuration": recordedRealNM}
	for _, test := range []struct {
		name, kind, file string
		// The answers of the bus that were seen while the file stayed the same.
		// All of them must give one list.
		buses     []fakeBus
		mechanism string
		outcome   Outcome
		reason    string
		want      []string
	}{
		{"resolved: stub file", own, stub, []fakeBus{resolved(recordedLinkOnly)}, "systemd_resolved", Complete, "", link},
		{"resolved: uplink file", own, uplink, []fakeBus{resolved(recordedLinkOnly)}, "systemd_resolved", Complete, "", link},
		{"resolved: uplink file with a server resolved does not list", own, sevenFile, []fakeBus{resolved(recordedLinkOnly)}, "systemd_resolved", Complete, "", link},
		{"resolved: copy of the uplink file", foreign, uplink, []fakeBus{resolved(recordedLinkOnly)}, "resolv_conf", Partial, "split_dns_unavailable", []string{"192.0.2.53 - -"}},
		{"resolved: copy of the stub file", foreign, stub, []fakeBus{resolved(recordedLinkOnly)}, "systemd_resolved", Complete, "", link},
		{"resolved: replaced file", foreign, sevenFile, []fakeBus{resolved(recordedLinkOnly), resolved(recordedFileSeven)}, "resolv_conf", Partial, "split_dns_unavailable", seven},
		{"resolved: file replaced twice", foreign, "nameserver 198.51.100.8\n", []fakeBus{resolved(recordedFileSeven), resolved(recordedFileEight)}, "resolv_conf", Partial, "split_dns_unavailable", []string{"198.51.100.8 - -"}},
		{"resolved: loopback server and another", foreign, "nameserver 127.0.0.1\nnameserver 198.51.100.8\n", []fakeBus{resolved(recordedFileEight)}, "resolv_conf", Partial, "split_dns_unavailable", []string{"127.0.0.1 - - stub", "198.51.100.8 - -"}},
		{"resolved: file with a loopback server", foreign, "nameserver 127.0.0.1\n", []fakeBus{resolved(recordedLinkOnly), resolved(recordedLoopbackAfterQuery)}, "systemd_resolved", Complete, "", link},
		{"resolved: file with a loopback server, nothing else known", foreign, "nameserver 127.0.0.1\n", []fakeBus{resolved(recordedBusDNSNone), resolved(`{"type":"a(iiay)","data":[[1,2,[127,0,0,1]]]}`)}, "resolv_conf", Partial, "split_dns_unavailable", []string{"127.0.0.1 - - stub"}},
		{"resolved: file with a loopback server, others that the file does not name", foreign, "nameserver 127.0.0.1\n", []fakeBus{resolved(`{"type":"a(iiay)","data":[[1,2,[127,0,0,2]],[4,2,[127,0,0,1]]]}`)}, "systemd_resolved", Complete, "", []string{"127.0.0.2 - - stub", "127.0.0.1 linux-ifindex:4 - stub"}},
		{"resolved: loopback server of its own settings", own, stub, []fakeBus{resolved(recordedLoopbackAfterQuery)}, "systemd_resolved", Complete, "", append([]string{"127.0.0.1 - - stub"}, link...)},
		{"resolved: own file that names the loopback server too", own, "nameserver 127.0.0.1\n", []fakeBus{resolved(recordedLoopbackAfterQuery)}, "systemd_resolved", Complete, "", append([]string{"127.0.0.1 - - stub"}, link...)},
		{"resolved: no file", missing, "", []fakeBus{resolved(recordedLinkOnly)}, "systemd_resolved", Complete, "", link},
		{"resolved: no file, server of the removed file still in use", missing, "", []fakeBus{resolved(recordedFileSeven)}, "systemd_resolved", Complete, "", append([]string{"198.51.100.7 - -"}, link...)},
		{"resolved: file without a server", foreign, "search example.test\n", []fakeBus{resolved(recordedLinkOnly)}, "systemd_resolved", Complete, "", link},
		{"resolved: file with a server that cannot be read", foreign, "nameserver fe80::1\n", []fakeBus{resolved(recordedLinkOnly)}, "resolv_conf", Partial, "resolver_entry_unreadable", []string{}},

		{"NetworkManager: file it wrote", foreign, "search example.test corp.test\nnameserver 198.51.100.53\nnameserver 198.51.100.54\nnameserver 203.0.113.53\nnameserver fe80::1%v0\n", []fakeBus{onlyNM}, "network_manager", Complete, "", manager},
		{"NetworkManager: file with one of its servers", foreign, "nameserver 198.51.100.54\n", []fakeBus{onlyNM}, "network_manager", Complete, "", manager},
		{"NetworkManager: file with a loopback server and one of its own", foreign, "nameserver 127.0.0.1\nnameserver 198.51.100.54\n", []fakeBus{onlyNM}, "network_manager", Complete, "", manager},
		{"NetworkManager: replaced file", foreign, sevenFile, []fakeBus{onlyNM}, "resolv_conf", Partial, "split_dns_unavailable", seven},
		{"NetworkManager: one server is not in its list", foreign, "nameserver 198.51.100.54\nnameserver 198.51.100.7\n", []fakeBus{onlyNM}, "resolv_conf", Partial, "split_dns_unavailable", []string{"198.51.100.54 - -", "198.51.100.7 - -"}},
		{"NetworkManager: link-local server on another interface", foreign, "nameserver fe80::1%v1\n", []fakeBus{onlyNM}, "resolv_conf", Partial, "split_dns_unavailable", []string{"fe80::1 - v1"}},
		{"NetworkManager: no file", missing, "", []fakeBus{onlyNM}, "network_manager", Complete, "", manager},
		{"NetworkManager: its own file while resolved runs", foreign, "nameserver 198.51.100.53\nnameserver 198.51.100.54\n", []fakeBus{{"DNS": recordedLinkOnly, "Domains": recordedBusDomainsNone, "Configuration": recordedRealNM}}, "network_manager", Complete, "", manager},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			ownFile, resolvConf := filepath.Join(dir, "own.conf"), filepath.Join(dir, "resolv.conf")
			var e error
			switch test.kind {
			case own:
				if e = os.WriteFile(ownFile, []byte(test.file), 0o600); e == nil {
					e = os.Symlink(ownFile, resolvConf)
				}
			case foreign:
				if e = os.WriteFile(ownFile, []byte(test.file), 0o600); e == nil {
					e = os.WriteFile(resolvConf, []byte(test.file), 0o600)
				}
			}
			if e != nil {
				t.Fatal(e)
			}
			for _, bus := range test.buses {
				s, e := readLinuxDNSFrom(context.Background(), bus, resolvConf, []string{filepath.Join(dir, "absent.conf"), ownFile})
				checkSection(t, s, e, test.mechanism, test.outcome, test.reason, test.want)
			}
		})
	}
}

// Without the file nobody can tell whose servers are in use.
func TestReadLinuxDNSDoesNotGuessWhenTheFileCannotBeRead(t *testing.T) {
	calls := []string{}
	s, e := readLinuxDNSFrom(context.Background(), recordingBus{fakeBus{"DNS": recordedBusDNSOne, "Domains": recordedBusDomainsNone, "Configuration": recordedBusNMOne}, &calls}, t.TempDir(), nil)
	if e == nil || len(s.Rows) != 0 || len(calls) != 0 {
		t.Fatal(describe(s.Rows), e, calls)
	}
	// No file and no source: the DNS servers are unknown.
	if s, e = readLinuxDNSFrom(context.Background(), fakeBus{}, filepath.Join(t.TempDir(), "absent"), nil); !errors.Is(e, os.ErrNotExist) {
		t.Fatal(describe(s.Rows), e)
	}
}
