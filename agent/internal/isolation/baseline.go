package isolation

import "net/netip"

// Baseline is a snapshot of the host's configured resolvers. An empty list
// permits no off-host DNS; it never substitutes a public fallback resolver.
type Baseline struct {
	Resolvers       []netip.Addr
	ScopedResolvers []ScopedResolver
}

// ScopedResolver binds a resolver address to its Windows interface LUID. A
// link-local IPv6 address alone could permit a different peer on each link.
type ScopedResolver struct {
	Address   netip.Addr
	Interface uint64
}
