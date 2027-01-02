package netguard

import (
	"context"
	"net/netip"
	"slices"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors/networkcontext"
)

// nameserverTimeout is less than recheckTimeout, which would end the session: on
// Linux a system service is asked, and that may hang.
const nameserverTimeout = 2 * time.Second

// nameservers are the DNS servers to ask through one interface.
type nameservers struct {
	servers []netip.AddrPort
	// own: they belong to that interface. Otherwise they belong to none, such as those
	// of a plain resolv.conf, and it may not reach them: they can be a VPN's.
	own bool
}

func (n nameservers) equal(other nameservers) bool {
	sorted := func(servers []netip.AddrPort) []netip.AddrPort {
		return slices.SortedFunc(slices.Values(servers), netip.AddrPort.Compare)
	}
	return n.own == other.own && slices.Equal(sorted(n.servers), sorted(other.servers))
}

// nameState is what a session knows of the DNS servers. Nothing watches them, so they
// are read again before a failed check that asked them counts.
type nameState struct {
	known atomic.Pointer[nameservers] // for the next attempt

	begun atomic.Uint64 // counts the reads
	turn  chan struct{} // full while one reads; guards the rest
	read  uint64        // the last one that is over
	found nameservers   // and what it found
	err   error
}

func (s *Session) readNames(ifaceIndex uint32) (nameservers, error) {
	return guardedRead(s.ctx, s.hub, func(ctx context.Context) nameservers {
		ctx, cancel := context.WithTimeout(ctx, nameserverTimeout)
		defer cancel()
		return readNameservers(ctx, ifaceIndex)
	})
}

// namesNow reads the servers in a read that begins after this call. Checks that fail
// at once share it.
func (s *Session) namesNow() (nameservers, error) {
	n := &s.names
	asked := n.begun.Load()
	select {
	case n.turn <- struct{}{}:
	case <-s.ctx.Done():
		return nameservers{}, s.lost()
	}
	defer func() { <-n.turn }()
	if n.read <= asked {
		number := n.begun.Add(1)
		n.found, n.err = s.readNames(s.binding.InterfaceIndex)
		n.read = number
		if n.err == nil && len(n.found.servers) > 0 { // none can also be a read that failed
			found := n.found
			n.known.Store(&found)
		}
	}
	return n.found, n.err
}

func liveNameservers(ctx context.Context, ifaceIndex uint32) nameservers {
	return nameserversFrom(ctx, networkcontext.NewReader("netguard"), ifaceIndex)
}

// nameserversFrom returns the IPv4 DNS servers of one interface, or without any
// the servers that belong to no interface. None is not an error here: a lookup
// then fails with ErrNoNameserver.
func nameserversFrom(ctx context.Context, reader networkcontext.Reader, ifaceIndex uint32) nameservers {
	manifest, err := reader.Contexts(ctx)
	if err != nil || len(manifest.Contexts) == 0 {
		return nameservers{}
	}
	scope := networkcontext.Context{ContextKey: manifest.Contexts[0].ContextKey, Families: []string{"ipv4"}}
	interfaces, _ := reader.Interfaces(ctx, scope) // rows beside an error count
	at := slices.IndexFunc(interfaces.Rows, func(r networkcontext.InterfaceRow) bool { return r.OSIndex == ifaceIndex })
	if at < 0 {
		return nameservers{}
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
		return nameservers{servers: own, own: true}
	}
	return nameservers{servers: shared}
}
