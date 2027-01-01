package collectors

import (
	"slices"
	"strings"

	psnet "github.com/shirou/gopsutil/v3/net"
)

const (
	// maxReportedAdapterRows is the API's limit: it refuses a network
	// inventory with more adapters, and ignores a longer IP history array.
	maxReportedAdapterRows = 100
	// maxTunnelRows keeps a dial-in server, with one ppp interface for each
	// connected client, from filling the history.
	maxTunnelRows = 20
)

// The names of a VPN tunnel, as isVPNInterface in
// internal/heartbeat/ip_tracking.go has them for the assignment type "vpn".
// TestTunnelNamesMatchTheHistoryRule compares the two.
var (
	vpnNamePrefixes = []string{"tun", "tap", "wg", "ppp", "utun"}
	vpnNameParts    = []string{
		"vpn", "tailscale", "zerotier", "wireguard", "openvpn",
		"anyconnect", "globalprotect", "fortinet", "l2tp", "pptp",
		"ipsec", "protonvpn", "nordlynx", "hamachi", "wg",
	}
)

// isVPNTunnelName reports whether the IP history gives the addresses of this
// interface the type "vpn". classifyVPNInterface is another rule: it names the
// provider for the VPN presence and knows other names.
func isVPNTunnelName(name string) bool {
	name = strings.ToLower(strings.TrimSpace(name))
	return slices.ContainsFunc(vpnNamePrefixes, func(prefix string) bool { return strings.HasPrefix(name, prefix) }) ||
		slices.ContainsFunc(vpnNameParts, func(part string) bool { return strings.Contains(name, part) })
}

// tunnelRows returns the entries of an interface without a hardware address:
// none unless it is a VPN tunnel that is up. Unlike an adapter's first IPv6
// address, a link-local one is passed over, because tunnels often list it
// before their own.
func tunnelRows(iface psnet.InterfaceStat) []NetworkAdapterInfo {
	if !isVPNTunnelName(iface.Name) || !interfaceIsUp(iface.Flags) || slices.Contains(iface.Flags, "loopback") {
		return nil
	}
	var rows []NetworkAdapterInfo
	ipv4, ipv6 := extractVPNIPs(iface.Addrs)
	if ipv4 != "" {
		rows = append(rows, NetworkAdapterInfo{InterfaceName: iface.Name, IPAddress: ipv4, IPType: "ipv4"})
	}
	if ipv6 != "" {
		rows = append(rows, NetworkAdapterInfo{InterfaceName: iface.Name, IPAddress: ipv6, IPType: "ipv6"})
	}
	return rows
}

// appendTunnelRows adds the tunnels after the adapters, within both limits.
func appendTunnelRows(adapters, tunnels []NetworkAdapterInfo) []NetworkAdapterInfo {
	room := min(maxTunnelRows, max(0, maxReportedAdapterRows-len(adapters)))
	return append(adapters, tunnels[:min(room, len(tunnels))]...)
}
