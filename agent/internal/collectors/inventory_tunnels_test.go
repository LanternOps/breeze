package collectors

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"slices"
	"strconv"
	"testing"

	psnet "github.com/shirou/gopsutil/v3/net"
)

func testIface(name, mac string, flags []string, addrs ...string) psnet.InterfaceStat {
	iface := psnet.InterfaceStat{Name: name, HardwareAddr: mac, Flags: flags}
	for _, addr := range addrs {
		iface.Addrs = append(iface.Addrs, psnet.InterfaceAddr{Addr: addr})
	}
	return iface
}

func adapterRows(adapters []NetworkAdapterInfo) []string {
	rows := make([]string, 0, len(adapters))
	for _, a := range adapters {
		rows = append(rows, a.InterfaceName+" "+a.IPAddress)
	}
	return rows
}

var (
	upFlags     = []string{"up", "broadcast", "multicast"}
	tunnelFlags = []string{"up", "pointtopoint", "multicast"}
	loopFlags   = []string{"up", "loopback"}
	downFlags   = []string{"broadcast", "multicast"}
)

// Whole interface lists of machines with Docker, WSL, Hyper-V, Tailscale and
// WireGuard. before is what the agent reported while it left out every
// interface without a hardware address; added is what the tunnels bring.
func TestNetworkAdaptersOfMachinesWithVirtualInterfaces(t *testing.T) {
	tests := []struct {
		name       string
		interfaces []psnet.InterfaceStat
		before     []string
		added      []string
	}{
		{
			name: "Windows with Docker Desktop, WSL, Hyper-V, Tailscale, WireGuard",
			interfaces: []psnet.InterfaceStat{
				testIface("Tailscale", "", tunnelFlags, "fe80::1/64", "fd7a:115c:a1e0::5/128", "100.64.0.5/32"),
				testIface("Ethernet", "00:00:5e:00:53:01", upFlags, "fe80::2/64", "192.0.2.10/24"),
				testIface("Wi-Fi", "00:00:5e:00:53:02", downFlags),
				testIface("wg-office", "", tunnelFlags, "10.8.0.2/32"),
				// WireGuard for Windows names the adapter after the tunnel, so
				// nothing tells that this one is a VPN.
				testIface("office", "", tunnelFlags, "10.9.0.2/32"),
				testIface("vEthernet (Default Switch)", "00:15:5d:00:00:01", upFlags, "172.20.0.1/20"),
				testIface("vEthernet (WSL (Hyper-V firewall))", "00:15:5d:00:00:02", upFlags, "172.28.0.1/20"),
				testIface("Loopback Pseudo-Interface 1", "", loopFlags, "::1/128", "127.0.0.1/8"),
			},
			before: []string{
				"Ethernet 192.0.2.10",
				"vEthernet (Default Switch) 172.20.0.1",
				"vEthernet (WSL (Hyper-V firewall)) 172.28.0.1",
			},
			added: []string{"Tailscale 100.64.0.5", "Tailscale fd7a:115c:a1e0::5", "wg-office 10.8.0.2"},
		},
		{
			name: "Linux with Docker, Tailscale, WireGuard",
			interfaces: []psnet.InterfaceStat{
				testIface("lo", "", loopFlags, "127.0.0.1/8", "::1/128"),
				testIface("enp3s0", "00:00:5e:00:53:03", upFlags, "192.0.2.20/24", "2001:db8::20/64"),
				testIface("docker0", "02:42:00:00:00:01", upFlags, "172.17.0.1/16"),
				testIface("br-0a1b2c3d4e5f", "02:42:00:00:00:02", upFlags, "172.18.0.1/16"),
				testIface("veth1a2b3c4", "02:42:00:00:00:03", upFlags, "fe80::3/64"),
				testIface("tailscale0", "", tunnelFlags, "100.64.0.6/32", "fd7a:115c:a1e0::6/128", "fe80::4/64"),
				testIface("wg0", "", tunnelFlags, "10.8.0.3/24"),
				testIface("sit0", "", tunnelFlags, "192.0.2.99/32"), // a tunnel, but no VPN by the rule
			},
			before: []string{"enp3s0 192.0.2.20", "enp3s0 2001:db8::20"},
			added:  []string{"tailscale0 100.64.0.6", "tailscale0 fd7a:115c:a1e0::6", "wg0 10.8.0.3"},
		},
		{
			name: "WSL distribution with Docker",
			interfaces: []psnet.InterfaceStat{
				testIface("lo", "", loopFlags, "127.0.0.1/8"),
				testIface("eth0", "00:15:5d:00:00:03", upFlags, "172.28.0.2/20"),
				testIface("docker0", "02:42:00:00:00:04", upFlags, "172.17.0.1/16"),
			},
			before: []string{"eth0 172.28.0.2"},
		},
		{
			name: "macOS with Docker Desktop, Tailscale, WireGuard",
			interfaces: []psnet.InterfaceStat{
				testIface("lo0", "", loopFlags, "127.0.0.1/8", "::1/128", "fe80::1/64"),
				testIface("gif0", "", []string{"pointtopoint"}),
				testIface("en0", "00:00:5e:00:53:04", upFlags, "fe80::5/64", "192.0.2.30/24"),
				testIface("bridge100", "00:00:5e:00:53:05", upFlags, "192.168.64.1/24"),
				// The system's own tunnels have a link-local address only.
				testIface("utun0", "", tunnelFlags, "fe80::6/64"),
				testIface("utun1", "", tunnelFlags, "fe80::7/64"),
				testIface("utun4", "", tunnelFlags, "fe80::8/64", "100.64.0.7/32", "fd7a:115c:a1e0::7/48"),
				testIface("utun5", "", tunnelFlags, "10.8.0.4/32"),
			},
			before: []string{"en0 192.0.2.30", "bridge100 192.168.64.1"},
			added:  []string{"utun4 100.64.0.7", "utun4 fd7a:115c:a1e0::7", "utun5 10.8.0.4"},
		},
		{
			name: "tunnels that do not count",
			interfaces: []psnet.InterfaceStat{
				testIface("tun0", "", []string{"pointtopoint"}, "10.8.0.5/24"), // down
				testIface("tun1", "", []string{"up", "loopback"}, "10.8.0.6/24"),
				testIface("tun2", "", tunnelFlags),
				testIface("docker-vpn", "", tunnelFlags, "10.8.0.7/24"),
			},
		},
		{
			name: "a tunnel with a hardware address is reported once, as before",
			interfaces: []psnet.InterfaceStat{
				testIface("tap0", "00:00:5e:00:53:06", upFlags, "10.8.0.8/24"),
			},
			before: []string{"tap0 10.8.0.8"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			adapters := networkAdaptersFrom(tt.interfaces)
			got := adapterRows(adapters)
			want := append(slices.Clone(tt.before), tt.added...)
			if !slices.Equal(got, want) {
				t.Fatalf("rows = %q\nwant  %q", got, want)
			}
			t.Logf("%d rows before, %d after", len(tt.before), len(got))
			for _, a := range adapters[len(tt.before):] {
				if a.IsPrimary || a.MACAddress != "" {
					t.Errorf("tunnel row = %+v", a)
				}
			}
		})
	}
}

// The API ignores an IP history array, and refuses a network inventory, with
// more than 100 entries. A dial-in server has one ppp interface per client.
func TestTunnelRowsStayWithinTheLimits(t *testing.T) {
	var dialIn []psnet.InterfaceStat
	for i := range 150 {
		dialIn = append(dialIn, testIface(fmt.Sprintf("ppp%d", i), "", tunnelFlags, fmt.Sprintf("10.8.1.%d/32", i)))
	}
	if got := len(networkAdaptersFrom(dialIn)); got != maxTunnelRows {
		t.Errorf("dial-in server: %d rows, want %d", got, maxTunnelRows)
	}

	var many []psnet.InterfaceStat
	for i := range 95 {
		many = append(many, testIface(fmt.Sprintf("vlan%d", i), "00:00:5e:00:53:07", upFlags, fmt.Sprintf("10.1.%d.1/24", i)))
	}
	if got := len(networkAdaptersFrom(append(dialIn, many...))); got != maxReportedAdapterRows {
		t.Errorf("95 adapters and 150 tunnels: %d rows, want %d", got, maxReportedAdapterRows)
	}
}

// The address counts as a VPN address in the history by isVPNInterface in
// internal/heartbeat/ip_tracking.go, which this package cannot import. Both
// lists must stay the same, or a tunnel is recorded as "static".
func TestTunnelNamesMatchTheHistoryRule(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "../heartbeat/ip_tracking.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	lists := map[string][]string{}
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "isVPNInterface" {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			assign, ok := n.(*ast.AssignStmt)
			if !ok {
				return true
			}
			list, ok := assign.Rhs[0].(*ast.CompositeLit)
			if !ok {
				return true
			}
			name := assign.Lhs[0].(*ast.Ident).Name
			for _, element := range list.Elts {
				word, err := strconv.Unquote(element.(*ast.BasicLit).Value)
				if err != nil {
					t.Fatal(err)
				}
				lists[name] = append(lists[name], word)
			}
			return true
		})
	}
	if !slices.Equal(lists["prefixes"], vpnNamePrefixes) || !slices.Equal(lists["contains"], vpnNameParts) {
		t.Fatalf("isVPNInterface has %q, this package has %q and %q", lists, vpnNamePrefixes, vpnNameParts)
	}
}
