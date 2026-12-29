// Headers the customer portal adds to the API calls it makes while rendering a
// page on its server, so the API can charge the call to the end client's
// address rather than to the portal container. Leaf module, no imports.
//
// The portal relays what it received: the address of the peer that connected
// to it, and that request's client-address headers renamed under a prefix.
// The API honours them only from the portal itself (socket peer named or
// resolved from PORTAL_SSR_RELAY_HOSTS, not a trusted proxy, no standard
// client-address header) and applies its own trusted-proxy list to the relayed
// peer, so the relayed client-address headers count only when the portal was
// reached through a proxy the API already trusts.

/** The address of the peer that connected to the portal. */
export const SSR_CLIENT_PEER_HEADER = 'x-breeze-ssr-peer';

/** Prefix for a relayed client-address header, e.g. `x-breeze-ssr-x-forwarded-for`. */
export const SSR_CLIENT_RELAYED_HEADER_PREFIX = 'x-breeze-ssr-';

/** The client-address headers the portal relays, in their original names. */
export const SSR_CLIENT_RELAYED_IP_HEADERS = ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip'] as const;

export function ssrClientRelayedHeaderName(name: (typeof SSR_CLIENT_RELAYED_IP_HEADERS)[number]): string {
  return `${SSR_CLIENT_RELAYED_HEADER_PREFIX}${name}`;
}
