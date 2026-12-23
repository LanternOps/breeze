package discovery

import (
	"context"
	"log/slog"
	"net"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/snmppoll"
)

// The probes of a scan, for one target each: the guarded network checks use them
// (#12380). They need a binding.

// PingBound pings one address count times, one after the other, through b. It ends
// with ctx. It runs in the caller's goroutine, so the caller sees a panic.
func PingBound(ctx context.Context, b *netguard.Binding, target net.IP, count int, timeout time.Duration) []PingResult {
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	conn, err := openers.listenICMP(ctx, b)
	if err != nil {
		slog.Warn("ICMP ping unavailable (requires root/elevated privileges)", "error", err)
		return nil
	}
	defer func() { _ = conn.Close() }()
	defer context.AfterFunc(ctx, func() { _ = conn.Close() })() // a cancel ends the wait for an answer
	var alive []PingResult
	for range count {
		if ctx.Err() != nil {
			break
		}
		if rtt, ok := pingWithConn(ctx, b, conn, target, timeout); ok {
			alive = append(alive, PingResult{IP: target, RTT: rtt})
		}
	}
	return alive
}

// CollectSNMPBound is snmppoll.CollectMetrics through b, with the same client as the
// SNMP pass of a scan. device.IP must be an address. It ends with ctx.
func CollectSNMPBound(ctx context.Context, b *netguard.Binding, device snmppoll.SNMPDevice) ([]snmppoll.SNMPMetric, error) {
	return openers.collectSNMP(ctx, b, device)
}
