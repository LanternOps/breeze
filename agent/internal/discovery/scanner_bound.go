package discovery

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"slices"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
)

// ErrScanNotBound: a guarded scan without the interface it must stay on.
var ErrScanNotBound = errors.New("discovery: ScanContext requires ScanConfig.Bind")

var errBoundScan = errors.New("discovery: a bound scan runs through ScanContext")

// scanTargets is what the configuration resolves to.
type scanTargets struct {
	subnets []*net.IPNet
	exclude map[string]struct{}
	ips     []net.IP
	methods map[string]bool
}

// maxGuardedTargets caps the addresses of one guarded scan, DeepScan included.
const maxGuardedTargets = 65536

// SetBind gives the scanner the binding its guarded scan must use.
func (s *Scanner) SetBind(b *netguard.Binding) { s.config.Bind = b }

// GuardedTargetCount resolves the targets of a guarded scan, and refuses one
// that is too large. It needs no binding yet, so that the refusal comes before
// anything is sent. The scan that follows uses the same list.
func (s *Scanner) GuardedTargetCount() (int, error) {
	t, err := s.guardedTargets()
	return len(t.ips), err
}

func (s *Scanner) boundTargets() (scanTargets, error) {
	if s.config.Bind == nil {
		return scanTargets{}, ErrScanNotBound
	}
	return s.guardedTargets()
}

func (s *Scanner) guardedTargets() (scanTargets, error) {
	if s.guarded == nil {
		t, err := s.resolveGuardedTargets()
		if err != nil {
			return t, err
		}
		s.guarded = &t
	}
	return *s.guarded, nil
}

func (s *Scanner) resolveGuardedTargets() (scanTargets, error) {
	t := scanTargets{exclude: make(map[string]struct{}, len(s.config.ExcludeIPs)), methods: normalizeMethods(s.config.Methods)}
	var err error
	if t.subnets, err = parseSubnets(s.config.Subnets); err != nil {
		return t, err
	}
	if len(t.subnets) == 0 {
		return t, fmt.Errorf("no valid subnets provided")
	}
	total := uint64(0)
	for _, subnet := range t.subnets {
		if subnet.IP.To4() == nil {
			continue // expandTargets skips it as well
		}
		ones, bits := subnet.Mask.Size()
		total += uint64(1) << min(bits-ones, 32) // one of these is too many already
		if total > maxGuardedTargets {
			return t, fmt.Errorf("a guarded scan takes %d addresses at most", maxGuardedTargets)
		}
	}
	for _, ip := range s.config.ExcludeIPs {
		t.exclude[ip] = struct{}{}
	}
	if t.ips = expandTargets(t.subnets, t.exclude, s.config.DeepScan); len(t.ips) == 0 {
		return t, fmt.Errorf("no target IPs to scan")
	}
	return t, nil
}

// Names are optional, and the DNS servers known for the bound interface may not
// answer through it: they must not hold up a scan for long.
const (
	boundLookupTimeout     = 2 * time.Second
	boundLookupMaxTimeouts = 5 // in a row
)

// ready tells whether the probes can be sent at all. A probe that cannot be sent
// looks like a host that does not answer, and a network must not look empty
// because of that.
func (s *Scanner) ready(ctx context.Context) error {
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	if err := openers.checkBinding(ctx, s.config.Bind); err != nil {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		return fmt.Errorf("discovery: no socket opens on the bound interface: %w", err)
	}
	return nil
}

// ScanContext is the part of a guarded scan that needs no credentials: ARP,
// ping, ports, neighbours, host names, fingerprint and classification. All of
// it goes through ScanConfig.Bind, routed ranges included. SNMP waits for
// CredentialedPassContext, before which the caller proves the gateway again.
//
// Once ctx is done it stops and returns no hosts, only the cause.
func (s *Scanner) ScanContext(ctx context.Context) ([]DiscoveredHost, error) {
	s.began = time.Now()
	t, err := s.boundTargets()
	if err != nil {
		return nil, err
	}
	b := s.config.Bind
	scanPorts := t.methods["ports"] || t.methods["port_scan"]
	var portRanges []PortRange
	if scanPorts { // before anything is sent
		if portRanges, err = parsePortRanges(s.config.PortRanges); err != nil {
			return nil, err
		}
	}
	if err := s.ready(ctx); err != nil {
		return nil, err
	}
	if t.methods["ping"] && !scanPorts { // with a port scan, that one tries every address
		conn, err := openers.listenICMP(ctx, b)
		if err != nil {
			return nil, fmt.Errorf("discovery: ping is not possible: %w", err)
		}
		_ = conn.Close()
	}
	slog.Info("Starting guarded network discovery scan", "targets", len(t.ips), "interface", b.InterfaceName)
	hosts := make(map[string]*DiscoveredHost)
	now := time.Now()

	if t.methods["arp"] && ctx.Err() == nil {
		found, err := openers.arpSweep(ctx, b, t.subnets, t.exclude, s.config.Timeout)
		if err != nil {
			slog.Warn("ARP scan failed", "error", err)
		}
		for ip, mac := range found {
			host := getOrCreateHost(hosts, ip, now)
			host.MAC = mac
			host.Methods = addMethod(host.Methods, "arp")
		}
	}

	portTargets := t.ips
	if t.methods["ping"] && ctx.Err() == nil {
		var alive []net.IP
		for _, pr := range pingSweepWith(ctx, b, t.ips, s.config.Timeout, s.config.Concurrency) {
			alive = append(alive, pr.IP)
			host := getOrCreateHost(hosts, pr.IP.String(), now)
			host.ResponseTimeMs = float64(pr.RTT.Microseconds()) / 1000.0
			host.Methods = addMethod(host.Methods, "ping")
		}
		if len(alive) > 0 {
			portTargets = alive
		}
	}

	if scanPorts && ctx.Err() == nil {
		found, missed := scanPortsWith(ctx, b, portTargets, portRanges, s.config.Timeout, s.config.Concurrency)
		for ip, openPorts := range found {
			host := getOrCreateHost(hosts, ip, now)
			host.OpenPorts = openPorts
			host.Methods = addMethod(host.Methods, "port_scan")
		}
		if s.config.WebCheck {
			s.checkWeb(ctx, hosts, portTargets, found, missed)
		}
	}

	s.fillMACs(ctx, hosts)
	nameHost := s.hostNamer(boundLookupTimeout)
	for _, host := range hosts {
		nameHost(ctx, host)
		s.classifyHost(host)
	}
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	result := sortedHosts(hosts)
	slog.Info("Guarded scan completed", "hostsDiscovered", len(result))
	return result, nil
}

// CredentialedPassContext asks every target for its SNMP system group with the
// profile's credentials, and merges the answers into hosts as Scan does. It
// does nothing when the configuration has no SNMP. The hosts passed in are not
// changed.
//
// Once ctx is done it stops and returns no hosts, only the cause.
func (s *Scanner) CredentialedPassContext(ctx context.Context, hosts []DiscoveredHost) ([]DiscoveredHost, error) {
	t, err := s.boundTargets()
	if err != nil {
		return nil, err
	}
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	if !t.methods["snmp"] {
		return hosts, nil
	}
	if err := s.ready(ctx); err != nil {
		return nil, err
	}
	merged := make(map[string]*DiscoveredHost, len(hosts))
	for _, host := range hosts {
		host.Methods = slices.Clone(host.Methods)
		merged[host.IP] = &host
	}
	now := time.Now()
	var found []*DiscoveredHost
	for ip, info := range discoverSNMPWith(ctx, s.config.Bind, t.ips, s.config.SNMPCredentials, s.config.Timeout, s.config.Concurrency) {
		if merged[ip] == nil {
			found = append(found, getOrCreateHost(merged, ip, now))
		}
		merged[ip].SNMPData = info
		merged[ip].Methods = addMethod(merged[ip].Methods, "snmp")
	}
	s.fillMACs(ctx, merged)
	nameHost := s.hostNamer(boundLookupTimeout)
	for _, host := range found {
		nameHost(ctx, host)
	}
	for _, host := range merged {
		s.classifyHost(host)
	}
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	return sortedHosts(merged), nil
}

// fillMACs takes missing MACs from what the system knows of its neighbours; a guarded
// scan takes only those of the bound interface.
func (s *Scanner) fillMACs(ctx context.Context, hosts map[string]*DiscoveredHost) {
	if ctx.Err() != nil {
		return
	}
	var table map[string]string
	if s.config.Bind == nil {
		table = readARPCache()
	} else {
		table = openers.neighbors(ctx, s.config.Bind)
	}
	for ip, mac := range table {
		if host, ok := hosts[ip]; ok && host.MAC == "" {
			host.MAC = mac
		}
	}
}

// hostNamer looks up one host after another, and gives up when several lookups
// in a row are not answered.
func (s *Scanner) hostNamer(timeout time.Duration) func(ctx context.Context, host *DiscoveredHost) {
	timeouts := 0
	return func(ctx context.Context, host *DiscoveredHost) {
		// The proof is awaited here, so that it costs the lookup none of its time.
		if !s.config.ResolveHostnames || timeouts >= boundLookupMaxTimeouts || !mayProbe(ctx, s.config.Bind, 0) {
			return
		}
		lookup, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		if hostname := resolveHostname(lookup, s.config.Bind, host.IP); hostname != "" {
			host.Hostname = hostname
		}
		if lookup.Err() == nil {
			timeouts = 0
		} else if timeouts++; timeouts == boundLookupMaxTimeouts && ctx.Err() == nil {
			slog.Warn("no answer to host name lookups on the bound interface, the other hosts stay without names")
		}
	}
}

func (s *Scanner) classifyHost(host *DiscoveredHost) {
	s.markScanned(host)
	seen := *host
	if s.config.webExtras {
		seen = withoutWebExtras(seen)
	}
	if s.config.IdentifyOS {
		host.OSFingerprint = fingerprintOS(seen)
	}
	host.AssetType, host.Manufacturer, host.Model = ClassifyAsset(seen)
	host.LastSeen = time.Now()
}

// PingSweepBound is PingSweep through a binding. What it returns after ctx is
// done is incomplete.
func PingSweepBound(ctx context.Context, b netguard.Binding, targets []net.IP, timeout time.Duration, workers int) []PingResult {
	return pingSweepWith(ctx, &b, targets, timeout, workers)
}
