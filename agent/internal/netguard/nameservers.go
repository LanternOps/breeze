package netguard

import (
	"context"
	"net/netip"
	"slices"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors/networkcontext"
)

// nameserverTimeout is less than recheckTimeout, which would end the session: on
// Linux a system service is asked, and that may hang.
const nameserverTimeout = 2 * time.Second

func liveNameservers(ctx context.Context, ifaceIndex uint32) []netip.AddrPort {
	return nameserversFrom(ctx, networkcontext.NewReader("netguard"), ifaceIndex)
}

// nameserversFrom returns the IPv4 DNS servers of one interface, or without any
// the servers that belong to no interface. None is not an error here: a lookup
// then fails with ErrNoNameserver.
func nameserversFrom(ctx context.Context, reader networkcontext.Reader, ifaceIndex uint32) []netip.AddrPort {
	manifest, err := reader.Contexts(ctx)
	if err != nil || len(manifest.Contexts) == 0 {
		return nil
	}
	scope := networkcontext.Context{ContextKey: manifest.Contexts[0].ContextKey, Families: []string{"ipv4"}}
	interfaces, _ := reader.Interfaces(ctx, scope) // rows beside an error count
	at := slices.IndexFunc(interfaces.Rows, func(r networkcontext.InterfaceRow) bool { return r.OSIndex == ifaceIndex })
	if at < 0 {
		return nil
	}
	key := interfaces.Rows[at].InterfaceKey
	resolvers, _ := reader.Resolvers(ctx, scope)
	var own, shared []netip.AddrPort
	for _, r := range resolvers.Rows {
		ip, err := netip.ParseAddr(r.Address)
		if err != nil || r.IsLocalStub {
			continue
		}
		ip = ip.Unmap()
		if !ip.Is4() || ip.IsLoopback() || ip.IsUnspecified() {
			continue
		}
		port := r.Port
		if port == 0 {
			port = 53
		}
		server := netip.AddrPortFrom(ip, port)
		switch {
		case r.InterfaceKey == nil:
			if !slices.Contains(shared, server) {
				shared = append(shared, server)
			}
		case *r.InterfaceKey == key:
			if !slices.Contains(own, server) {
				own = append(own, server)
			}
		}
	}
	if len(own) > 0 {
		return own
	}
	return shared
}
