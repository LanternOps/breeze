//go:build linux

package networkcontext

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
)

const (
	// maxResolverDomains is a limit of the report format, like the names that
	// wireDomain accepts: the API refuses a whole report that breaks either.
	maxResolverDomains = 64
	// loopbackIndex is the interface index of lo in every network namespace.
	loopbackIndex = 1
	// Some servers could not be read: the list is not complete.
	reasonResolverEntryUnreadable = "resolver_entry_unreadable"
	// Every server is there, but not every domain that routes to it.
	reasonSplitDNSUnavailable = "split_dns_unavailable"
)

// busProperty returns the value of one property. For a property, busctl prints
// the value itself in "data": a list property is the list, and an empty list is
// a valid answer. The extra list around it exists only for method calls.
func busProperty(ctx context.Context, runner CommandRunner, service, path, iface, property string) (any, error) {
	b, e := runner.Output(ctx, "/usr/bin/busctl", "--system", "--json=short", "get-property", service, path, iface, property)
	if e != nil {
		return nil, e
	}
	var reply struct {
		Data any `json:"data"`
	}
	if e = json.Unmarshal(b, &reply); e != nil || reply.Data == nil {
		return nil, ErrMalformed
	}
	return reply.Data, nil
}

// wireDomain returns name as the report carries it. It reports false for a name
// the report cannot carry, such as one with an underscore.
func wireDomain(name string, routeOnly bool) (Domain, bool) {
	if name == "." {
		return Domain{Name: name, RouteOnly: routeOnly}, true
	}
	name = strings.TrimSuffix(name, ".")
	if len(name) > 253 {
		return Domain{}, false
	}
	for label := range strings.SplitSeq(name, ".") {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return Domain{}, false
		}
		for _, c := range []byte(label) {
			if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') && (c < '0' || c > '9') && c != '-' {
				return Domain{}, false
			}
		}
	}
	return Domain{Name: strings.ToLower(name), RouteOnly: routeOnly}, true
}

// resolverRows collects the servers of one source in their order. An entry that
// cannot be read is left out and remembered; it never costs the others.
type resolverRows struct {
	mechanism  string
	rows       []ResolverRow
	seen       map[string]bool
	lostServer bool
	lostDomain bool
}

func (c *resolverRows) addDomain(domains []Domain, name string, routeOnly bool) []Domain {
	domain, ok := wireDomain(name, routeOnly)
	if !ok || len(domains) == maxResolverDomains {
		c.lostDomain = true
		return domains
	}
	return append(domains, domain)
}
func (c *resolverRows) addServer(ip netip.Addr, iface *string, domains []Domain) {
	named := ip.Zone()
	// The API writes an IPv4-mapped address as IPv6 text of its own before it
	// checks the digest, so the report has to carry the IPv4 address.
	ip = ip.Unmap().WithZone("")
	var zone *string
	if ip.Is6() && ip.IsLinkLocalUnicast() {
		switch {
		case iface != nil:
			zone = iface
		case validKey(named):
			zone = &named
		default:
			c.lostServer = true
			return
		}
	}
	r := ResolverRow{Address: ip.String(), Zone: zone, InterfaceKey: iface, IsLocalStub: ip.IsLoopback(), Port: 53, Transport: "udp_tcp", Domains: append([]Domain{}, domains...), Mechanism: c.mechanism}
	r.RowKey = rowIdentity(r)
	// A source may list one server twice, for example with two ports that the
	// property does not show. Two rows with one key would void the report.
	if c.seen[r.RowKey] {
		return
	}
	if c.seen == nil {
		c.seen = map[string]bool{}
	}
	c.seen[r.RowKey] = true
	c.rows = append(c.rows, r)
}

// section is empty without an error only when the source named no server.
func (c *resolverRows) section() (ResolverSection, error) {
	s := ResolverSection{Rows: c.rows}
	switch {
	case c.lostServer && len(c.rows) == 0:
		return ResolverSection{}, ErrMalformed
	case c.lostServer:
		s.Outcome, s.ReasonCode = Partial, reasonResolverEntryUnreadable
	case c.lostDomain && len(c.rows) > 0:
		s.Outcome, s.ReasonCode = Partial, reasonSplitDNSUnavailable
	}
	return s, nil
}

// resolvedServer reads one (iiay) entry: interface index, family, address.
func resolvedServer(v any) (int, netip.Addr, bool) {
	entry, ok := v.([]any)
	if !ok || len(entry) != 3 {
		return 0, netip.Addr{}, false
	}
	index, ok := entry[0].(float64)
	family, ok2 := entry[1].(float64)
	octets, ok3 := entry[2].([]any)
	if !ok || !ok2 || !ok3 || index < 0 || family != float64(byte(family)) {
		return 0, netip.Addr{}, false
	}
	raw := make([]byte, len(octets))
	for i, value := range octets {
		n, ok := value.(float64)
		if !ok || n < 0 || n > 255 || n != float64(byte(n)) {
			return 0, netip.Addr{}, false
		}
		raw[i] = byte(n)
	}
	ip, e := linuxIP(raw, byte(family))
	return int(index), ip, e == nil
}
func parseResolvedDNS(value, domains any) (ResolverSection, error) {
	entries, ok := value.([]any)
	if !ok {
		return ResolverSection{}, ErrMalformed
	}
	domainRows, ok := domains.([]any)
	c := resolverRows{mechanism: "systemd_resolved", lostDomain: !ok}
	byLink := map[int][]Domain{}
	for _, v := range domainRows {
		row, ok := v.([]any)
		if !ok || len(row) != 3 {
			c.lostDomain = true
			continue
		}
		index, ok := row[0].(float64)
		name, ok2 := row[1].(string)
		routeOnly, ok3 := row[2].(bool)
		if !ok || !ok2 || !ok3 {
			c.lostDomain = true
			continue
		}
		byLink[int(index)] = c.addDomain(byLink[int(index)], name, routeOnly)
	}
	for _, v := range entries {
		index, ip, ok := resolvedServer(v)
		if !ok {
			c.lostServer = true
			continue
		}
		// Index 0 is a server of the whole system, not of an interface. For a
		// loopback server of the whole system resolved names lo instead.
		if index == loopbackIndex {
			index = 0
		}
		var iface *string
		if index > 0 {
			iface = new("linux-ifindex:" + strconv.Itoa(index))
		}
		c.addServer(ip, iface, byLink[index])
	}
	return c.section()
}
func readResolved(ctx context.Context, runner CommandRunner) (ResolverSection, error) {
	dns, e := busProperty(ctx, runner, "org.freedesktop.resolve1", "/org/freedesktop/resolve1", "org.freedesktop.resolve1.Manager", "DNS")
	if e != nil {
		return ResolverSection{}, e
	}
	if list, ok := dns.([]any); ok && len(list) == 0 {
		return ResolverSection{}, nil // The domains would belong to no server.
	}
	domains, e := busProperty(ctx, runner, "org.freedesktop.resolve1", "/org/freedesktop/resolve1", "org.freedesktop.resolve1.Manager", "Domains")
	if ctx.Err() != nil {
		return ResolverSection{}, ctx.Err()
	}
	if e != nil {
		domains = nil // The servers still count; parseResolvedDNS marks the loss.
	}
	return parseResolvedDNS(dns, domains)
}
func variantData(v any) any {
	if m, ok := v.(map[string]any); ok {
		if d, ok := m["data"]; ok {
			return d
		}
	}
	return v
}
func readNetworkManagerDNS(ctx context.Context, runner CommandRunner) (ResolverSection, error) {
	value, e := busProperty(ctx, runner, "org.freedesktop.NetworkManager", "/org/freedesktop/NetworkManager/DnsManager", "org.freedesktop.NetworkManager.DnsManager", "Configuration")
	if e != nil {
		return ResolverSection{}, e
	}
	entries, ok := value.([]any)
	if !ok {
		return ResolverSection{}, ErrMalformed
	}
	c := resolverRows{mechanism: "network_manager"}
	for _, entry := range entries {
		dict, ok := entry.(map[string]any)
		if !ok {
			c.lostServer = true
			continue
		}
		listed, ok := dict["nameservers"]
		if !ok {
			continue // An entry may hold only domains.
		}
		servers, ok := variantData(listed).([]any)
		if !ok {
			c.lostServer = true
			continue
		}
		var iface *string
		if name, ok := variantData(dict["interface"]).(string); ok && name != "" {
			iface = new("linux-ifname:" + name)
		}
		domains := []Domain{}
		if listed, ok := dict["domains"]; ok {
			values, ok := variantData(listed).([]any)
			if !ok {
				c.lostDomain = true
			}
			for _, value := range values {
				name, ok := value.(string)
				if !ok {
					c.lostDomain = true
					continue
				}
				domains = c.addDomain(domains, strings.TrimPrefix(name, "~"), strings.HasPrefix(name, "~"))
			}
		}
		for _, server := range servers {
			address, ok := server.(string)
			if !ok {
				c.lostServer = true
				continue
			}
			ip, e := netip.ParseAddr(address)
			if e != nil {
				c.lostServer = true
				continue
			}
			c.addServer(ip, iface, domains)
		}
	}
	return c.section()
}

// parseResolvConf reads the servers that the C library uses. The file does not
// say which server is for which interface or domain, so it is always partial.
func parseResolvConf(raw []byte) ResolverSection {
	c := resolverRows{mechanism: "resolv_conf"}
	domains := []Domain{}
	addresses := []netip.Addr{}
	scan := bufio.NewScanner(bytes.NewReader(raw))
	scan.Buffer(make([]byte, 4096), 64*1024)
	for scan.Scan() {
		line := strings.SplitN(scan.Text(), "#", 2)[0]
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		switch fields[0] {
		case "nameserver":
			// Like the C library, pass over what is not an address.
			if ip, e := netip.ParseAddr(fields[1]); e == nil {
				addresses = append(addresses, ip)
			}
		case "search", "domain":
			for _, name := range fields[1:] {
				domains = c.addDomain(domains, name, false)
			}
		}
	}
	for _, ip := range addresses {
		c.addServer(ip, nil, domains)
	}
	s := ResolverSection{Outcome: Partial, ReasonCode: reasonSplitDNSUnavailable, Rows: c.rows}
	if c.lostServer {
		s.ReasonCode = reasonResolverEntryUnreadable
	}
	return s
}

// resolvedOwnFiles are the files that systemd-resolved writes or ships for
// /etc/resolv.conf to lead to, as in its resolved-resolv-conf.c.
var resolvedOwnFiles = []string{"/run/systemd/resolve/stub-resolv.conf", "/run/systemd/resolve/resolv.conf", "/usr/lib/systemd/resolv.conf"}

func readLinuxDNS(ctx context.Context) (ResolverSection, error) {
	return readLinuxDNSFrom(ctx, boundedRunner{}, "/etc/resolv.conf", resolvedOwnFiles)
}

// readResolvConf returns what the file says and whether it is one of ownFiles.
// Like resolved itself, it compares the files and not their names or text.
func readResolvConf(path string, ownFiles []string) (ResolverSection, bool, error) {
	f, e := os.Open(path)
	if e != nil {
		return ResolverSection{}, false, e
	}
	defer func() { _ = f.Close() }()
	info, e := f.Stat()
	if e != nil {
		return ResolverSection{}, false, e
	}
	b, e := io.ReadAll(io.LimitReader(f, 1024*1024+1))
	if e != nil {
		return ResolverSection{}, false, e
	}
	if len(b) > 1024*1024 {
		return ResolverSection{}, false, ErrLimit
	}
	own := slices.ContainsFunc(ownFiles, func(name string) bool {
		other, e := os.Stat(name)
		return e == nil && os.SameFile(info, other)
	})
	return parseResolvConf(b), own, nil
}

// sameServer compares a server of resolv.conf with one of the bus, which names
// the zone by its interface.
func sameServer(file, bus ResolverRow) bool {
	zone := func(s *string) string {
		if s == nil {
			return ""
		}
		return strings.TrimPrefix(*s, "linux-ifname:")
	}
	return file.Address == bus.Address && zone(file.Zone) == zone(bus.Zone)
}

// namesOnly reports whether every server of resolv.conf is a loopback server or
// one of rows. A loopback server passes the questions on to servers that the
// file does not show.
func namesOnly(file ResolverSection, rows []ResolverRow) bool {
	if file.ReasonCode == reasonResolverEntryUnreadable {
		return false
	}
	for _, named := range file.Rows {
		if !named.IsLocalStub && !slices.ContainsFunc(rows, func(r ResolverRow) bool { return sameServer(named, r) }) {
			return false
		}
	}
	return true
}

// readLinuxDNSFrom reports the servers that programs on the device use.
// Programs read resolv.conf, so systemd-resolved, and after it NetworkManager,
// is believed only as far as the file leads to it. Otherwise, or when neither
// names a server, the file is the answer.
func readLinuxDNSFrom(ctx context.Context, runner CommandRunner, resolvConf string, ownFiles []string) (ResolverSection, error) {
	file, own, fileErr := readResolvConf(resolvConf, ownFiles)
	if fileErr != nil && !errors.Is(fileErr, os.ErrNotExist) {
		return ResolverSection{}, fileErr
	}
	if own || namesOnly(file, nil) {
		if s, e := readResolved(ctx, runner); e == nil {
			if !own {
				// resolved takes over the loopback server of a file that is not
				// its own, but only at its next query. Without it the list is
				// the same before and after.
				s.Rows = slices.DeleteFunc(s.Rows, func(r ResolverRow) bool {
					return r.IsLocalStub && r.InterfaceKey == nil && slices.ContainsFunc(file.Rows, func(named ResolverRow) bool { return sameServer(named, r) })
				})
			}
			if len(s.Rows) > 0 {
				return s, nil
			}
		}
		if ctx.Err() != nil {
			return ResolverSection{}, ctx.Err()
		}
	}
	if s, e := readNetworkManagerDNS(ctx, runner); e == nil && len(s.Rows) > 0 && namesOnly(file, s.Rows) {
		return s, nil
	}
	if ctx.Err() != nil {
		return ResolverSection{}, ctx.Err()
	}
	return file, fileErr
}
