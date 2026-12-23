//go:build linux

package netattach

import (
	"context"
	"net"
	"sync"

	"github.com/breeze-rmm/agent/internal/collectors/networkcontext"
)

var osDeps = sync.OnceValue(func() deps {
	// The reader is built once per process: its argument only scopes the
	// interface keys it hands out, and keys must stay stable between reads.
	reader := networkcontext.NewReader("netattach")
	return deps{reader: reader, lookup: readerLookup(reader), resolve: systemResolve, bridged: linuxBridged, linkDown: linuxLinkDown}
})

// linuxLinkDown: a pulled cable leaves the interface up, with its address and
// its default route, and only takes away the running flag. An interface that
// cannot be read is not called down here.
func linuxLinkDown(index uint32) bool {
	iface, err := net.InterfaceByIndex(int(index))
	return err == nil && iface.Flags&net.FlagRunning == 0
}

// linuxBridged is K2 on Linux: a bridge or virtual row has a physical uplink
// when one of its sysfs members is an ethernet or wifi link.
func linuxBridged(_ context.Context, rows []networkcontext.InterfaceRow) (map[string]bool, error) {
	out := make(map[string]bool, len(rows))
	for _, row := range rows {
		out[row.InterfaceKey] = networkcontext.LinuxBridgedUplink("/sys/class/net", row.Name)
	}
	return out, nil
}
