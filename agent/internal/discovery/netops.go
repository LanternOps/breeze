package discovery

import (
	"bufio"
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"golang.org/x/net/icmp"

	"github.com/breeze-rmm/agent/internal/collectors/networkcontext"
	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/observability"
	"github.com/breeze-rmm/agent/internal/procspawn"
	"github.com/breeze-rmm/agent/internal/snmppoll"
)

// probeOpeners is every way a scan reaches the network (#12374). b is the
// interface a guarded scan is bound to: with it, nothing is opened on another
// one. A nil b is an unbound scan, for which the system chooses.
//
// TestNoSocketOpensOutsideTheSeam fails on an open anywhere else in the scan.
type probeOpeners struct {
	// checkBinding opens a bound socket and closes it: an error means that no
	// probe of a guarded scan could be sent. It sends nothing itself.
	checkBinding  func(ctx context.Context, b *netguard.Binding) error
	dialTCP       func(ctx context.Context, b *netguard.Binding, address string, timeout time.Duration) (net.Conn, error)
	listenICMP    func(ctx context.Context, b *netguard.Binding) (net.PacketConn, error)
	newSNMPClient func(ctx context.Context, b *netguard.Binding, cfg snmppoll.SNMPClientConfig) (*snmppoll.SNMPClient, error)
	collectSNMP   func(ctx context.Context, b *netguard.Binding, device snmppoll.SNMPDevice) ([]snmppoll.SNMPMetric, error)
	lookupAddr    func(ctx context.Context, b *netguard.Binding, ip string) ([]string, error)
	// neighbors is IPv4 address to MAC, from what the system already knows.
	neighbors func(ctx context.Context, b *netguard.Binding) map[string]string
	arpSweep  func(ctx context.Context, b *netguard.Binding, subnets []*net.IPNet, exclude map[string]struct{}, timeout time.Duration) (map[string]string, error)
}

// openers is replaced only by tests.
var openers = systemOpeners()

func systemOpeners() probeOpeners {
	return probeOpeners{
		checkBinding:  systemCheckBinding,
		dialTCP:       systemDialTCP,
		listenICMP:    systemListenICMP,
		newSNMPClient: systemNewSNMPClient,
		collectSNMP:   systemCollectSNMP,
		lookupAddr:    systemLookupAddr,
		neighbors:     systemNeighbors,
		arpSweep:      scanARPWith,
	}
}

// mayProbe tells whether a probe without credentials may be sent now. In a
// guarded scan it waits for a new proof of the gateway when the last one is too
// old. repeats is how long the system may repeat the probe by itself.
func mayProbe(ctx context.Context, b *netguard.Binding, repeats time.Duration) bool {
	if b == nil {
		return ctx.Err() == nil
	}
	return b.AwaitProof(ctx, netguard.RepeatedProbeAge(repeats)) == nil && ctx.Err() == nil
}

// awaitSend is mayProbe for a packet that the caller writes directly after it. All
// other work, such as building the packet, comes before.
func awaitSend(ctx context.Context, b *netguard.Binding, kind string) bool {
	for {
		if !mayProbe(ctx, b, 0) {
			return false
		}
		if b == nil || b.MaySend(kind) {
			return true
		}
	}
}

func systemCheckBinding(ctx context.Context, b *netguard.Binding) error {
	lc := b.ListenConfig()
	conn, err := lc.ListenPacket(ctx, "udp4", netip.AddrPortFrom(b.SourceAddress, 0).String())
	if err != nil {
		return err
	}
	return conn.Close()
}

func systemDialTCP(ctx context.Context, b *netguard.Binding, address string, timeout time.Duration) (net.Conn, error) {
	if b == nil {
		return net.DialTimeout("tcp", address, timeout)
	}
	return b.DialTCP(ctx, address, timeout)
}

func systemListenICMP(ctx context.Context, b *netguard.Binding) (net.PacketConn, error) {
	if b == nil {
		return icmp.ListenPacket("ip4:icmp", "0.0.0.0")
	}
	lc := b.ListenConfig()
	return lc.ListenPacket(ctx, "ip4:icmp", b.SourceAddress.String())
}

func systemNewSNMPClient(ctx context.Context, b *netguard.Binding, cfg snmppoll.SNMPClientConfig) (*snmppoll.SNMPClient, error) {
	return snmppoll.NewClient(boundSNMPConfig(ctx, b, cfg))
}

func systemCollectSNMP(ctx context.Context, b *netguard.Binding, device snmppoll.SNMPDevice) ([]snmppoll.SNMPMetric, error) {
	device.Bind = func(cfg snmppoll.SNMPClientConfig) snmppoll.SNMPClientConfig { return boundSNMPConfig(ctx, b, cfg) }
	return snmppoll.CollectMetrics(device)
}

// boundSNMPConfig is the one place that binds an SNMP client.
func boundSNMPConfig(ctx context.Context, b *netguard.Binding, cfg snmppoll.SNMPClientConfig) snmppoll.SNMPClientConfig {
	if b != nil {
		cfg.LocalAddr = netip.AddrPortFrom(b.SourceAddress, 0).String()
		cfg.Control = b.Control()
		cfg.Context = ctx
		cfg.NoPacketLog = true
		cfg.BeforeSend = func() error { return b.AwaitProof(ctx, netguard.CredentialDatagramAge) }
		cfg.MaySend = func() bool { return b.MaySend("snmp") }
	}
	return cfg
}

func systemLookupAddr(ctx context.Context, b *netguard.Binding, ip string) ([]string, error) {
	if b == nil {
		return net.LookupAddr(ip)
	}
	return b.Resolver().LookupAddr(ctx, ip)
}

func systemNeighbors(ctx context.Context, b *netguard.Binding) map[string]string {
	if b == nil {
		return readARPTable()
	}
	return boundNeighborsFrom(ctx, networkcontext.NewReader("netguard"), b)
}

// boundNeighborsFrom returns the neighbours on the bound interface, and the
// source address itself: a device has no neighbour entry for its own address.
func boundNeighborsFrom(ctx context.Context, r networkcontext.Reader, b *netguard.Binding) map[string]string {
	results := make(map[string]string)
	manifest, err := r.Contexts(ctx)
	if err != nil || len(manifest.Contexts) == 0 {
		slog.Debug("neighbours of the bound interface are not available", "error", err)
		return results
	}
	scope := networkcontext.Context{ContextKey: manifest.Contexts[0].ContextKey, Families: []string{"ipv4"}}
	interfaces, _ := r.Interfaces(ctx, scope) // rows beside an error count
	key := ""
	for _, row := range interfaces.Rows {
		if row.OSIndex == b.InterfaceIndex {
			key = row.InterfaceKey
			if mac := normalizeMAC(row.CurrentMAC); mac != "" {
				results[b.SourceAddress.String()] = mac
			}
			break
		}
	}
	if key == "" {
		return results
	}
	neighbors, _ := r.Neighbors(ctx, scope)
	for _, n := range neighbors.Rows {
		if n.InterfaceKey != key || n.MAC == nil || n.State == "incomplete" || n.State == "failed" {
			continue
		}
		ip, err := netip.ParseAddr(n.Address)
		if err != nil || !ip.Unmap().Is4() {
			continue
		}
		if mac := normalizeMAC(*n.MAC); mac != "" {
			results[ip.Unmap().String()] = mac
		}
	}
	return results
}

// ScanARP attempts to resolve MAC addresses for targets in the local subnet.
func ScanARP(subnets []*net.IPNet, exclude map[string]struct{}, timeout time.Duration) (map[string]string, error) {
	return openers.arpSweep(context.Background(), nil, subnets, exclude, timeout)
}

// readARPTable is the whole table of the system, from its arp command.
func readARPTable() map[string]string {
	results := make(map[string]string)

	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = procspawn.Command("arp", "-a")
	case "linux":
		cmd = procspawn.Command("arp", "-an")
	case "windows":
		cmd = procspawn.Command("arp", "-a")
	default:
		slog.Debug("ARP cache reading not supported on this OS", "os", runtime.GOOS)
		return results
	}

	out, err := cmd.Output()
	if err != nil {
		slog.Debug("Failed to read ARP cache", "error", err)
		return results
	}

	scanner := bufio.NewScanner(strings.NewReader(string(out)))
	for scanner.Scan() {
		line := scanner.Text()
		ip, mac := parseARPLine(line)
		if ip != "" && mac != "" {
			results[ip] = mac
		}
	}

	// Also add the local machine's own IPs — these won't be in the ARP cache
	// because you don't ARP yourself.
	addLocalInterfaces(results)

	slog.Debug("Read ARP cache", "entries", len(results))
	return results
}

// addLocalInterfaces adds the machine's own IP→MAC mappings from its network interfaces.
func addLocalInterfaces(results map[string]string) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return
	}
	for _, iface := range ifaces {
		if !arpInterfaceAllowed(iface, nil) {
			continue
		}
		mac := iface.HardwareAddr.String()
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipNet, ok := addr.(*net.IPNet)
			if !ok || ipNet.IP.To4() == nil {
				continue
			}
			ip := ipNet.IP.String()
			if _, exists := results[ip]; !exists {
				results[ip] = mac
			}
		}
	}
}

// arpInterfaceAllowed: an ARP sweep uses every Ethernet interface that is up,
// and a bound one only its own. It has no build tag, so that it is tested where
// arp.go is not built.
func arpInterfaceAllowed(iface net.Interface, b *netguard.Binding) bool {
	if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 || len(iface.HardwareAddr) == 0 {
		return false
	}
	return b == nil || iface.Index > 0 && uint32(iface.Index) == b.InterfaceIndex
}

// arpSourceAllowed: a bound sweep asks from the proven source address only.
func arpSourceAllowed(source net.IP, b *netguard.Binding) bool {
	if b == nil {
		return true
	}
	ip, ok := netip.AddrFromSlice(source.To4())
	return ok && ip == b.SourceAddress
}

// runProbe runs the probe of one target. A panic in it is reported and costs
// that target's answer; the worker goes on, so that nothing waits for it. Of a
// guarded run only the panic's type is reported: its value may hold what the
// probe had in hand.
func runProbe(where string, guarded bool, probe func()) {
	defer observability.Recoverer(where)
	if guarded {
		defer func() {
			if p := recover(); p != nil {
				panic(fmt.Sprintf("guarded probe: %T", p))
			}
		}()
	}
	probe()
}
