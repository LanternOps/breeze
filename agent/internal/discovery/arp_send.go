package discovery

import (
	"context"
	"log/slog"
	"net"

	"github.com/gopacket/gopacket"
	"github.com/gopacket/gopacket/layers"

	"github.com/breeze-rmm/agent/internal/netguard"
)

// This part of the ARP sweep has no build tag, so that it is tested where
// arp.go is not built.

// sendARPRequests asks for every address of the subnet, until ctx is done or,
// in a guarded scan, the gateway is not proven any more.
func sendARPRequests(ctx context.Context, b *netguard.Binding, write func(frame []byte) error, sourceMAC net.HardwareAddr, sourceIP net.IP, subnet *net.IPNet, exclude map[string]struct{}) {
	if sourceIP == nil || subnet == nil {
		return
	}

	for ip := subnet.IP.Mask(subnet.Mask); subnet.Contains(ip); incIP(ip) {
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

		frame, err := arpRequestFrame(sourceMAC, sourceIP, ipCopy)
		if err != nil {
			continue
		}
		if !awaitSend(ctx, b, "arp") {
			return
		}
		if err := write(frame); err != nil {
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
