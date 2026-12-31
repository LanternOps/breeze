//go:build !cgo

package discovery

import (
	"context"
	"log/slog"
	"net"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
)

// scanARPWith is a no-op when built without CGO since gopacket/pcap requires CGO.
// The scanner will fall back to reading the OS ARP cache instead.
func scanARPWith(context.Context, *netguard.Binding, []*net.IPNet, map[string]struct{}, time.Duration) (map[string]string, error) {
	slog.Info("ARP scan unavailable (built without CGO/pcap), falling back to ARP cache")
	return make(map[string]string), nil
}
