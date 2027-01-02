package collectors

import (
	"slices"
	"strings"

	psnet "github.com/shirou/gopsutil/v3/net"
)

const (
	// maxHistoryRows is the API's limit: it ignores a longer IP history array.
	maxHistoryRows = 100
	// maxTunnelRows keeps a dial-in server, with one ppp interface for each
	// connected client, from filling the history.
	maxTunnelRows = 20
)

// The names of a VPN interface.
var (
	vpnNamePrefixes = []string{"tun", "tap", "wg", "ppp", "utun"}
	vpnNameParts    = []string{
		"vpn", "tailscale", "zerotier", "wireguard", "openvpn",
		"anyconnect", "globalprotect", "fortinet", "l2tp", "pptp",
		"ipsec", "protonvpn", "nordlynx", "hamachi", "wg",
	}
)

// IsVPNTunnelName reports whether the IP history gives the addresses of this
// interface the type "vpn". classifyVPNInterface is another rule: it names the
// provider for the VPN presence and knows other names.
func IsVPNTunnelName(name string) bool {
	name = strings.ToLower(strings.TrimSpace(name))
	return slices.ContainsFunc(vpnNamePrefixes, func(prefix string) bool { return strings.HasPrefix(name, prefix) }) ||
		slices.ContainsFunc(vpnNameParts, func(part string) bool { return strings.Contains(name, part) })
}

// CollectHistoryAdapters returns the list for the IP history: the adapters of
// CollectNetworkAdapters, and after them the VPN tunnels without a MAC address.
func (c *InventoryCollector) CollectHistoryAdapters() ([]NetworkAdapterInfo, error) {
	interfaces, err := psnet.Interfaces()
	if err != nil {
		return nil, err
	}
	return historyAdaptersFrom(interfaces), nil
}

func historyAdaptersFrom(interfaces []psnet.InterfaceStat) []NetworkAdapterInfo {
	adapters := networkAdaptersFrom(interfaces)
	var tunnels []NetworkAdapterInfo
	for _, iface := range interfaces {
		if iface.HardwareAddr == "" && !isSkippedInterface(iface.Name) {
			tunnels = append(tunnels, tunnelRows(iface)...)
		}
	}
	room := min(maxTunnelRows, max(0, maxHistoryRows-len(adapters)))
	return append(adapters, tunnels[:min(room, len(tunnels))]...)
}

// tunnelRows returns the entries of an interface without a hardware address:
// none unless it is a VPN tunnel that is up. Link-local addresses are passed
// over: tunnels often list the IPv6 one before their own, and one that is not
// connected can hold 169.254.x.x.
func tunnelRows(iface psnet.InterfaceStat) []NetworkAdapterInfo {
	if !IsVPNTunnelName(iface.Name) || !interfaceIsUp(iface.Flags) || slices.Contains(iface.Flags, "loopback") {
		return nil
	}
	var addrs []psnet.InterfaceAddr
	for _, addr := range iface.Addrs {
		if ip := parseAddrIP(addr.Addr); ip != nil && !ip.IsLinkLocalUnicast() {
			addrs = append(addrs, addr)
		}
	}
	var rows []NetworkAdapterInfo
	ipv4, ipv6 := extractVPNIPs(addrs)
	if ipv4 != "" {
		rows = append(rows, NetworkAdapterInfo{InterfaceName: iface.Name, IPAddress: ipv4, IPType: "ipv4"})
	}
	if ipv6 != "" {
		rows = append(rows, NetworkAdapterInfo{InterfaceName: iface.Name, IPAddress: ipv6, IPType: "ipv6"})
	}
	return rows
}
