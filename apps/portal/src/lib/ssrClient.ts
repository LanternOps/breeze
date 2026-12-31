/**
 * The end client behind a portal page request, relayed to the API on the
 * server-side calls made while rendering it.
 *
 * Those calls leave the portal container, so the API sees the container as the
 * caller and used to charge every tenant's rendered pages to one shared rate
 * limit. The middleware records the socket peer Astro saw for the request;
 * the config builders in server.ts / api.ts then send it, plus the request's
 * own client-address headers, under `x-breeze-ssr-*` names (`@breeze/shared`).
 * The API believes the relayed headers only when the peer is one of its
 * trusted proxies, and only on calls that come from the portal's own address
 * (PORTAL_SSR_RELAY_HOSTS on the API), so nothing here decides trust.
 *
 * Only what the portal itself observed is relayed under these names: a
 * browser-sent `x-breeze-ssr-*` header is never copied, because the outgoing
 * headers are built from scratch.
 *
 * `context.clientAddress` must stay the socket peer. Astro replaces it with
 * the first X-Forwarded-For entry when `security.allowedDomains` is set, so
 * astro.config.mjs must not set it (guarded by ssrClient.test.ts).
 */
import {
  SSR_CLIENT_PEER_HEADER,
  SSR_CLIENT_RELAYED_IP_HEADERS,
  ssrClientRelayedHeaderName
} from '@breeze/shared';

// Generous for a proxy chain, small enough that a client cannot make every
// API call carry a huge header.
const MAX_RELAYED_VALUE_LENGTH = 512;

const peerByRequest = new WeakMap<Request, string>();

/** Called by the middleware once per request, before any API call. */
export function rememberSsrClientPeer(request: Request, peer: string | undefined): void {
  const trimmed = peer?.trim();
  if (trimmed && trimmed.length <= MAX_RELAYED_VALUE_LENGTH) {
    peerByRequest.set(request, trimmed);
  }
}

/** The relay headers for an API call made while rendering `request`; empty when its peer is unknown. */
export function ssrClientHeaders(request: Request): Record<string, string> {
  const peer = peerByRequest.get(request);
  if (!peer) return {};
  const headers: Record<string, string> = { [SSR_CLIENT_PEER_HEADER]: peer };
  for (const name of SSR_CLIENT_RELAYED_IP_HEADERS) {
    const value = request.headers.get(name);
    if (value && value.length <= MAX_RELAYED_VALUE_LENGTH) {
      headers[ssrClientRelayedHeaderName(name)] = value;
    }
  }
  return headers;
}
