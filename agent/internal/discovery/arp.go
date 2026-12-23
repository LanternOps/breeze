//go:build cgo

package discovery

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"time"

	"github.com/gopacket/gopacket"
	"github.com/gopacket/gopacket/layers"
	"github.com/gopacket/gopacket/pcap"

	"github.com/breeze-rmm/agent/internal/netguard"
)

// boundARPReadTimeout is how long a bound sweep may take to see that it was
// cancelled while it waits for replies.
const boundARPReadTimeout = 200 * time.Millisecond

// scanARPWith attempts to resolve MAC addresses for targets in the local
// subnet: on every interface, or on the bound one only.
func scanARPWith(ctx context.Context, b *netguard.Binding, subnets []*net.IPNet, exclude map[string]struct{}, timeout time.Duration) (map[string]string, error) {
	results := make(map[string]string)
	if len(subnets) == 0 {
		return results, nil
	}

	if timeout <= 0 {
		timeout = 2 * time.Second
	}

	ifaces, err := net.Interfaces()
	if err != nil {
		return results, err
	}

	var scanErr error
	for _, iface := range ifaces {
		if !arpInterfaceAllowed(iface, b) {
			continue
		}

		ifaceSubnets, err := interfaceSubnets(iface)
		if err != nil {
			slog.Warn("Failed to read interface addresses", "interface", iface.Name, "error", err)
			continue
		}

		for _, ifaceSubnet := range ifaceSubnets {
			if !arpSourceAllowed(ifaceSubnet.IP, b) {
				continue
			}
			matchingSubnets := filterMatchingSubnets(ifaceSubnet, subnets)
			if len(matchingSubnets) == 0 {
				continue
			}

			if err := scanARPOnInterface(ctx, b, iface, ifaceSubnet, matchingSubnets, exclude, timeout, results); err != nil {
				scanErr = err
			}
		}
	}

	return results, scanErr
}

func scanARPOnInterface(ctx context.Context, b *netguard.Binding, iface net.Interface, ifaceSubnet *net.IPNet, matchingSubnets []*net.IPNet, exclude map[string]struct{}, timeout time.Duration, results map[string]string) error {
	readTimeout := timeout
	if b != nil {
		readTimeout = min(timeout, boundARPReadTimeout)
	}
	handle, err := pcap.OpenLive(iface.Name, 65536, true, readTimeout)
	if err != nil {
		slog.Warn("Failed to open interface for ARP scan", "interface", iface.Name, "error", err)
		return err
	}
	defer handle.Close()

	if err := handle.SetBPFFilter("arp"); err != nil {
		slog.Warn("Failed to set ARP filter, skipping interface", "interface", iface.Name, "error", err)
		return fmt.Errorf("BPF filter failed on %s: %w", iface.Name, err)
	}

	for _, subnet := range matchingSubnets {
		sendARPRequests(ctx, handle, iface, ifaceSubnet.IP, subnet, exclude)
	}

	deadline := time.Now().Add(timeout)
	for ctx.Err() == nil && time.Now().Before(deadline) {
		data, _, err := handle.ReadPacketData()
		if err != nil {
			if err == pcap.NextErrorTimeoutExpired {
				continue
			}
			break
		}
		ip, mac, ok := parseARPReply(data)
		if !ok {
			continue
		}
		if _, excluded := exclude[ip]; excluded {
			continue
		}
		results[ip] = mac
	}
	return nil
}

// parseARPReply returns the sender of an Ethernet ARP reply frame.
func parseARPReply(data []byte) (ip, mac string, ok bool) {
	packet := gopacket.NewPacket(data, layers.LayerTypeEthernet, gopacket.NoCopy)
	arp, _ := packet.Layer(layers.LayerTypeARP).(*layers.ARP)
	if arp == nil || arp.Operation != layers.ARPReply || len(arp.SourceProtAddress) == 0 || len(arp.SourceHwAddress) == 0 {
		return "", "", false
	}
	return net.IP(arp.SourceProtAddress).String(), net.HardwareAddr(arp.SourceHwAddress).String(), true
}

func interfaceSubnets(iface net.Interface) ([]*net.IPNet, error) {
	var subnets []*net.IPNet
	addrs, err := iface.Addrs()
	if err != nil {
		return nil, err
	}
	for _, addr := range addrs {
		ipNet, ok := addr.(*net.IPNet)
		if !ok || ipNet.IP.To4() == nil {
			continue
		}
		subnets = append(subnets, ipNet)
	}
	return subnets, nil
}

func filterMatchingSubnets(ifaceSubnet *net.IPNet, subnets []*net.IPNet) []*net.IPNet {
	var matches []*net.IPNet
	for _, subnet := range subnets {
		if subnet == nil || subnet.IP.To4() == nil {
			continue
		}
		if subnet.Contains(ifaceSubnet.IP) || ifaceSubnet.Contains(subnet.IP) {
			matches = append(matches, subnet)
		}
	}
	return matches
}

func sendARPRequests(ctx context.Context, handle *pcap.Handle, iface net.Interface, sourceIP net.IP, subnet *net.IPNet, exclude map[string]struct{}) {
	if sourceIP == nil || subnet == nil {
		return
	}

	for ip := subnet.IP.Mask(subnet.Mask); subnet.Contains(ip) && ctx.Err() == nil; incIP(ip) {
		ipCopy := make(net.IP, len(ip))
		copy(ipCopy, ip)
		if ipCopy.To4() == nil {
			continue
		}
		if ipCopy.Equal(sourceIP) {
			continue
		}
		if _, excluded := exclude[ipCopy.String()]; excluded {
			continue
		}

		frame, err := arpRequestFrame(iface.HardwareAddr, sourceIP, ipCopy)
		if err != nil {
			continue
		}

		if err := handle.WritePacketData(frame); err != nil {
			slog.Debug("Failed to send ARP request", "error", err)
		}
	}
}

// arpRequestFrame builds a broadcast Ethernet ARP request asking who has dstIP.
func arpRequestFrame(srcMAC net.HardwareAddr, srcIP, dstIP net.IP) ([]byte, error) {
	ethernet := layers.Ethernet{
		SrcMAC:       srcMAC,
		DstMAC:       net.HardwareAddr{0xff, 0xff, 0xff, 0xff, 0xff, 0xff},
		EthernetType: layers.EthernetTypeARP,
	}
	arp := layers.ARP{
		AddrType:          layers.LinkTypeEthernet,
		Protocol:          layers.EthernetTypeIPv4,
		HwAddressSize:     6,
		ProtAddressSize:   4,
		Operation:         layers.ARPRequest,
		SourceHwAddress:   []byte(srcMAC),
		SourceProtAddress: []byte(srcIP.To4()),
		DstHwAddress:      []byte{0, 0, 0, 0, 0, 0},
		DstProtAddress:    []byte(dstIP.To4()),
	}
	buffer := gopacket.NewSerializeBuffer()
	opts := gopacket.SerializeOptions{FixLengths: true, ComputeChecksums: true}
	if err := gopacket.SerializeLayers(buffer, opts, &ethernet, &arp); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}
