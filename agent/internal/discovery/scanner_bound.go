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

func (s *Scanner) boundTargets() (scanTargets, error) {
	t := scanTargets{exclude: make(map[string]struct{}, len(s.config.ExcludeIPs)), methods: normalizeMethods(s.config.Methods)}
	if s.config.Bind == nil {
		return t, ErrScanNotBound
	}
	var err error
	if t.subnets, err = parseSubnets(s.config.Subnets); err != nil {
		return t, err
	}
	if len(t.subnets) == 0 {
		return t, fmt.Errorf("no valid subnets provided")
	}
	for _, ip := range s.config.ExcludeIPs {
		t.exclude[ip] = struct{}{}
	}
	if t.ips = expandTargets(t.subnets, t.exclude, s.config.DeepScan); len(t.ips) == 0 {
		return t, fmt.Errorf("no target IPs to scan")
	}
	return t, nil
}

// ScanContext is the part of a guarded scan that needs no credentials: ARP,
// ping, ports, neighbours, host names, fingerprint and classification. All of
// it goes through ScanConfig.Bind, routed ranges included. SNMP waits for
// CredentialedPassContext, before which the caller proves the gateway again.
//
// Once ctx is done it stops and returns no hosts, only the cause.
func (s *Scanner) ScanContext(ctx context.Context) ([]DiscoveredHost, error) {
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
		for ip, openPorts := range scanPortsWith(ctx, b, portTargets, portRanges, s.config.Timeout, s.config.Concurrency) {
			host := getOrCreateHost(hosts, ip, now)
			host.OpenPorts = openPorts
			host.Methods = addMethod(host.Methods, "port_scan")
		}
	}

	s.fillMACs(ctx, hosts)
	for _, host := range hosts {
		s.nameHost(ctx, host)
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
	for _, host := range found {
		s.nameHost(ctx, host)
	}
	for _, host := range merged {
		s.classifyHost(host)
	}
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	return sortedHosts(merged), nil
}

// fillMACs takes missing MACs from the neighbours of the bound interface.
func (s *Scanner) fillMACs(ctx context.Context, hosts map[string]*DiscoveredHost) {
	if ctx.Err() != nil {
		return
	}
	for ip, mac := range openers.neighbors(ctx, s.config.Bind) {
		if host, ok := hosts[ip]; ok && host.MAC == "" {
			host.MAC = mac
		}
	}
}

func (s *Scanner) nameHost(ctx context.Context, host *DiscoveredHost) {
	if !s.config.ResolveHostnames || ctx.Err() != nil {
		return
	}
	if hostname := resolveHostname(ctx, s.config.Bind, host.IP); hostname != "" {
		host.Hostname = hostname
	}
}

func (s *Scanner) classifyHost(host *DiscoveredHost) {
	if s.config.IdentifyOS {
		host.OSFingerprint = fingerprintOS(*host)
	}
	host.AssetType, host.Manufacturer, host.Model = ClassifyAsset(*host)
	host.LastSeen = time.Now()
}

// PingSweepBound is PingSweep through a binding. What it returns after ctx is
// done is incomplete.
func PingSweepBound(ctx context.Context, b netguard.Binding, targets []net.IP, timeout time.Duration, workers int) []PingResult {
	return pingSweepWith(ctx, &b, targets, timeout, workers)
}
