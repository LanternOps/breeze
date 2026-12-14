import type { Context } from 'hono';
import { lookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';
import { SSR_CLIENT_PEER_HEADER, ssrClientRelayedHeaderName } from '@breeze/shared';
import {
  getImmediatePeerIpOrUndefined,
  getTrustedClientIp,
  isTrustedProxySource,
  resolveRelayedClientIp,
  trustsForwardedHeadersFrom,
} from './clientIp';
import { ipMatchesAny, isValidIpOrCidr } from './ipMatch';

/**
 * Security remediation Wave 5, Task 8 (TRANSPORT-001) — make the effective
 * request scheme and the canonical HTTPS redirect Location authoritative.
 *
 * Two raw-header footguns this replaces:
 *  - Reading `X-Forwarded-Proto` without first checking that the immediate
 *    TCP peer is a trusted proxy (`trustsForwardedHeadersFrom` —
 *    `services/clientIp.ts`, the ONLY proxy-source authority). Without the
 *    gate, any client that can reach the API directly (bypassing the reverse
 *    proxy) can claim `X-Forwarded-Proto: https` and defeat a force-HTTPS
 *    redirect, or claim `http` and strip `Secure` from its own cookies.
 *  - Building a redirect `Location` from the inbound `Host` header. An
 *    attacker who reaches the origin directly (or a shared IP) controls
 *    `Host`; reflecting it back verbatim in a `Location` is a textbook
 *    header-injection / cache-deception primitive. The redirect target must
 *    come ONLY from the operator-configured `PUBLIC_API_URL`.
 *
 * `effectiveRequestScheme` is the single source of truth for "what scheme did
 * this request effectively arrive over" and is safe to call unconditionally
 * (no FORCE_HTTPS gate — that's a caller concern). `canonicalHttpsRedirect`
 * (plus `isCanonicalRequestHost`, which callers use to distinguish "already
 * secure, pass through" from "insecure but unrecognized Host, reject") is
 * intended for FORCE_HTTPS-gated callers only.
 */

/**
 * The scheme this request effectively arrived over.
 *
 * `X-Forwarded-Proto` is honored ONLY when `trustsForwardedHeadersFrom(c)` is
 * true (the immediate TCP peer is a configured trusted proxy — see
 * `services/clientIp.ts`). Only the FIRST comma-separated value is
 * considered (a proxy chain may append hops; the first is client-facing) and
 * it must normalize to exactly `http` or `https` — anything else (empty,
 * garbled, an unrecognized token) is treated as insecure (`http`) rather than
 * falling through to a different signal, so a malformed header from a
 * trusted proxy can never be interpreted as a positive HTTPS signal.
 *
 * When the header isn't trusted (or isn't present), the direct request URL's
 * scheme is used instead. Note this URL reflects whatever hop actually
 * terminated the socket to this process — in the standard Caddy-fronted
 * topology that's the internal plain-HTTP Caddy→API hop, NOT the browser's
 * transport, so it is only ever a same-process signal, never a stand-in for
 * "the browser used HTTPS." Callers that need the browser's real transport
 * (e.g. auth-cookie `Secure` semantics) must combine this with their own
 * ambiguity handling — see `isRequestConnectionSecure` in
 * `routes/auth/helpers.ts`.
 */
export function effectiveRequestScheme(c: Context): 'http' | 'https' {
  if (trustsForwardedHeadersFrom(c)) {
    const forwardedProto = c.req.header('x-forwarded-proto');
    if (forwardedProto) {
      const first = forwardedProto.split(',')[0]?.trim().toLowerCase();
      if (first === 'https') return 'https';
      if (first === 'http') return 'http';
      // Malformed or unrecognized first value (e.g. empty, "quic", garbage) —
      // insecure by default rather than guessing.
      return 'http';
    }
  }

  try {
    return new URL(c.req.url).protocol === 'https:' ? 'https' : 'http';
  } catch {
    return 'http';
  }
}

/**
 * Whether the inbound `Host` header matches the canonical host derived from
 * `publicApiUrl` (case-insensitive, port-aware — default ports are
 * normalized away by the `URL` parser, and IPv6 hosts compare in their
 * bracketed form). A missing or unparsable `Host` header is NOT canonical
 * (fail closed).
 *
 * This is the only Host check the redirect path performs: `Host` is never
 * used to build the redirect `Location` (that always comes from
 * `publicApiUrl`), so this function exists purely to let a FORCE_HTTPS-gated
 * caller distinguish "insecure request for a Host we don't recognize —
 * reject" from "insecure request for our own canonical Host — redirect".
 */
export function isCanonicalRequestHost(c: Context, publicApiUrl: URL): boolean {
  const hostHeader = c.req.header('host');
  if (!hostHeader) return false;
  try {
    // Route the raw Host header through the WHATWG URL parser (via a
    // throwaway https:// base) to get the same host normalization
    // (lowercasing, IPv6 bracketing, default-port stripping) that
    // `publicApiUrl.host` already went through — this keeps the comparison
    // trivial and correct instead of hand-rolling host/port/IPv6 parsing.
    return new URL(`https://${hostHeader}`).host === publicApiUrl.host;
  } catch {
    return false;
  }
}

/**
 * #9700 — the in-cluster service hop.
 *
 * Portal and web SSR reach the API over the private compose network at
 * `INTERNAL_API_URL` (`http://api:3001`). That hop is plain HTTP by design and
 * the caller is not a trusted proxy, so under FORCE_HTTPS it resolved to scheme
 * `http` with a non-canonical Host and was rejected with
 * FORCE_HTTPS_NON_CANONICAL_HOST. Trusting the portal as a proxy is NOT the
 * fix: a trusted peer gains forwarded-IP, proto, host and agent-certificate
 * header authority, which an app server must never have.
 *
 * A request is internal only when ALL of these hold:
 *  1. Its TCP socket peer (never a forwarded header) is inside
 *     `INTERNAL_SERVICE_CIDRS` — compose sets this to the fixed bridge subnet,
 *     which nothing outside the Docker network can source traffic from (the
 *     API publishes no host port).
 *  2. That peer is NOT a trusted proxy. The bundled Caddy sits inside the same
 *     subnet; requests it relays come from the internet, so a client that sends
 *     `Host: api:3001` through Caddy must keep the normal FORCE_HTTPS handling.
 *  3. The request carries no proxy-appended client-IP header
 *     (X-Forwarded-For / X-Real-IP / CF-Connecting-IP). Defence in depth: if
 *     TRUSTED_PROXY_CIDRS goes stale, relayed traffic still never qualifies.
 *  4. The `Host` header names a configured internal API host (`INTERNAL_API_HOSTS`,
 *     default `api:3001`), compared host+port, case-insensitively.
 *
 * Nothing is reflected and nothing is redirected for an internal request — the
 * caller simply passes through — so the Host check here is a scoping filter,
 * not the trust signal; the socket peer is.
 *
 * Empty `INTERNAL_SERVICE_CIDRS` disables the exemption (fail closed), as does
 * a missing socket peer. Entries that are invalid or not wholly inside a
 * private/local block (`isPrivateServiceRange`) are dropped here; config
 * validation refuses them at boot as well.
 */
export interface InternalServiceConfig {
  /** Normalized `host[:port]` values (lowercase, default ports stripped). */
  hosts: ReadonlySet<string>;
  cidrs: readonly string[];
}

export const DEFAULT_INTERNAL_API_HOSTS = 'api:3001';

/** Normalized `host[:port]`, or null when the value is not a bare host[:port]. */
export function normalizeInternalApiHost(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    // A throwaway http:// base so `api:80` and `api` compare equal while
    // `api:3001` keeps its port; mirrors isCanonicalRequestHost's approach.
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    return parsed.host;
  } catch {
    return null;
  }
}

function splitCsv(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** True for a CIDR whose prefix length is 0 (matches every address). */
export function isAllAddressesCidr(entry: string): boolean {
  const slash = entry.indexOf('/');
  return slash !== -1 && /^0+$/.test(entry.slice(slash + 1).trim());
}

// Private / local blocks an internal service range must sit WHOLLY inside.
// Checking only the base address is not enough: 10.0.0.0/1 starts in 10/8 but
// spans public space.
const PRIVATE_SERVICE_BLOCKS: ReadonlyArray<readonly [string, number]> = [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['100.64.0.0', 10],
  ['fc00::', 7],
  ['fe80::', 10],
  ['::1', 128],
];

/**
 * True when `entry` (an IP or CIDR) is valid, is not an all-addresses `/0`, and
 * lies entirely inside one private/local block: its base address is in the
 * block AND its prefix is at least as long as the block's.
 */
export function isPrivateServiceRange(entry: string): boolean {
  const trimmed = entry.trim();
  if (!isValidIpOrCidr(trimmed) || isAllAddressesCidr(trimmed)) return false;
  const slash = trimmed.indexOf('/');
  const network = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const isV6 = network.includes(':');
  const prefix = slash === -1 ? (isV6 ? 128 : 32) : Number(trimmed.slice(slash + 1));
  return PRIVATE_SERVICE_BLOCKS.some(([base, bits]) =>
    base.includes(':') === isV6 && prefix >= bits && ipMatchesAny(network, [`${base}/${bits}`]));
}

export function parseInternalServiceConfig(
  cidrsRaw: string | undefined,
  hostsRaw: string | undefined,
): InternalServiceConfig {
  const cidrs = splitCsv(cidrsRaw).filter(isPrivateServiceRange);
  const hostEntries = splitCsv(hostsRaw && hostsRaw.trim() ? hostsRaw : DEFAULT_INTERNAL_API_HOSTS);
  const hosts = new Set<string>();
  for (const entry of hostEntries) {
    const normalized = normalizeInternalApiHost(entry);
    if (normalized) hosts.add(normalized);
  }
  return { hosts, cidrs };
}

// ::ffff:a.b.c.d -> a.b.c.d so an IPv4 subnet entry matches a dual-stack peer.
function peerCandidates(peer: string): string[] {
  const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(peer);
  return match?.[1] ? [peer, match[1]] : [peer];
}

const CLIENT_IP_HEADERS = ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip'] as const;

export function isInternalServiceRequest(c: Context, config: InternalServiceConfig): boolean {
  if (config.cidrs.length === 0 || config.hosts.size === 0) return false;

  // A proxy appends the client's IP; the SSR callers never send one. Refusing
  // proxy-shaped requests keeps relayed internet traffic out even if
  // TRUSTED_PROXY_CIDRS goes stale and the proxy drops out of check 2.
  if (CLIENT_IP_HEADERS.some((name) => c.req.header(name) !== undefined)) return false;

  const peer = getImmediatePeerIpOrUndefined(c);
  if (!peer) return false;
  if (isTrustedProxySource(peer)) return false;
  if (!peerCandidates(peer).some((ip) => ipMatchesAny(ip, [...config.cidrs]))) return false;

  const hostHeader = c.req.header('host');
  if (!hostHeader) return false;
  const host = normalizeInternalApiHost(hostHeader);
  return host !== null && config.hosts.has(host);
}

// ---------------------------------------------------------------------------
// Who may relay a client address: the customer portal, and nothing else.
//
// PORTAL_SSR_RELAY_HOSTS names the portal: comma-separated exact IP addresses
// and/or host names (the shipped Compose files use the service name `portal`).
// A name is resolved to the portal container's current address, so no static
// address has to be reserved on the network. Ranges are dropped: the setting
// names a container, not a network.
// ---------------------------------------------------------------------------

interface PortalRelaySources {
  addresses: string[];
  hostnames: string[];
}

const HOSTNAME_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export function parsePortalRelaySources(raw: string | undefined): PortalRelaySources {
  const addresses: string[] = [];
  const hostnames: string[] = [];
  for (const entry of splitCsv(raw)) {
    if (entry.includes('/')) continue;
    if (isValidIpOrCidr(entry)) addresses.push(entry);
    else if (HOSTNAME_PATTERN.test(entry)) hostnames.push(entry.toLowerCase());
  }
  return { addresses, hostnames };
}

let cachedPortalRelaySources: { raw: string | undefined; sources: PortalRelaySources } | null = null;

function portalRelaySourcesFromEnv(): PortalRelaySources {
  const raw = process.env.PORTAL_SSR_RELAY_HOSTS;
  if (!cachedPortalRelaySources || cachedPortalRelaySources.raw !== raw) {
    cachedPortalRelaySources = { raw, sources: parsePortalRelaySources(raw) };
  }
  return cachedPortalRelaySources.sources;
}

// Resolved portal addresses.
//
// - A good answer is used for PORTAL_RELAY_RESOLVE_TTL_MS; after that the next
//   relayed call refreshes it in the background and keeps using the old answer
//   meanwhile. A call whose peer is not in the answer (the portal may have been
//   recreated with a new address) refreshes sooner, but never more than once
//   per PORTAL_RELAY_MIN_REFRESH_MS, so a peer that sends relay headers it is
//   not entitled to cannot drive name lookups.
// - A lookup that says the name does not exist (the portal is gone) replaces
//   the answer at once. A lookup that fails for another reason (the resolver
//   is unreachable or slow) keeps the last good answer, for up to
//   PORTAL_RELAY_STALE_MAX_MS after it was obtained.
// - A call waits for a lookup only when it has no usable answer (start-up, or
//   its peer missed the answer), and then for at most PORTAL_RELAY_WAIT_MS.
//   One lookup runs at a time (a hung one is abandoned after
//   PORTAL_RELAY_ABANDON_MS), so slow name resolution cannot pile up.
// - Only resolved addresses inside a subnet of one of the API's own network
//   interfaces are accepted: a name that the container network does not know
//   can be forwarded to outside resolvers, whose answer must not count.
// Requests without relay headers never reach any of this.
const PORTAL_RELAY_RESOLVE_TTL_MS = 60_000;
const PORTAL_RELAY_MIN_REFRESH_MS = 10_000;
const PORTAL_RELAY_STALE_MAX_MS = 5 * 60_000;
const PORTAL_RELAY_WAIT_MS = 1_000;
const PORTAL_RELAY_ABANDON_MS = 30_000;

interface PortalRelayAnswer {
  key: string;
  /** Last good answer, or null before the first successful lookup. */
  addresses: string[] | null;
  goodAt: number;
  attemptAt: number;
}
let portalRelayAnswer: PortalRelayAnswer | null = null;
let portalRelayLookup: { key: string; startedAt: number; promise: Promise<void> } | null = null;

/** Test hook: forget resolved portal addresses. */
export function __resetPortalRelayCacheForTests(): void {
  portalRelayAnswer = null;
  portalRelayLookup = null;
  cachedPortalRelaySources = null;
}

/** Subnets of the API's own network interfaces, as CIDR strings. */
function ownSubnets(): string[] {
  const subnets: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.cidr) subnets.push(entry.cidr);
    }
  }
  return subnets;
}

// Lookup errors that mean "no such name", as opposed to "could not ask".
const NAME_ABSENT_CODES = new Set(['ENOTFOUND', 'ENODATA']);

/**
 * Addresses of every name (an absent name contributes none), or null when a
 * name could not be looked up and none answered.
 */
async function lookupAll(hostnames: string[]): Promise<string[] | null> {
  let conclusive = 0;
  const results = await Promise.all(hostnames.map(async (hostname) => {
    try {
      const answers = await lookup(hostname, { all: true, verbatim: true });
      conclusive += 1;
      return answers.map((answer) => answer.address);
    } catch (err) {
      if (NAME_ABSENT_CODES.has((err as { code?: string }).code ?? '')) conclusive += 1;
      return [];
    }
  }));
  const anyAddress = results.some((addresses) => addresses.length > 0);
  if (!anyAddress && conclusive < hostnames.length) return null;
  const subnets = ownSubnets();
  return results.flat().filter((address) => peerCandidates(address).some((ip) => ipMatchesAny(ip, subnets)));
}

function startPortalLookup(key: string, hostnames: string[], now: number): Promise<void> {
  if (portalRelayLookup && portalRelayLookup.key === key && now - portalRelayLookup.startedAt < PORTAL_RELAY_ABANDON_MS) {
    return portalRelayLookup.promise;
  }
  const previous = portalRelayAnswer && portalRelayAnswer.key === key ? portalRelayAnswer : null;
  portalRelayAnswer = {
    key,
    addresses: previous?.addresses ?? null,
    goodAt: previous?.goodAt ?? 0,
    attemptAt: now,
  };
  const promise = lookupAll(hostnames).then((addresses) => {
    // Only the current lookup publishes: one given up on (and replaced) after
    // PORTAL_RELAY_ABANDON_MS must not overwrite its replacement's answer.
    if (portalRelayLookup?.promise !== promise) return;
    const current = portalRelayAnswer;
    if (addresses === null || !current || current.key !== key) return;
    portalRelayAnswer = { key, addresses, goodAt: Date.now(), attemptAt: current.attemptAt };
  }).finally(() => {
    if (portalRelayLookup?.promise === promise) portalRelayLookup = null;
  });
  portalRelayLookup = { key, startedAt: now, promise };
  return promise;
}

function usablePortalAddresses(key: string, now: number): string[] | null {
  const answer = portalRelayAnswer;
  if (!answer || answer.key !== key || answer.addresses === null) return null;
  return now - answer.goodAt <= PORTAL_RELAY_STALE_MAX_MS ? answer.addresses : null;
}

function waitAtMost(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    promise.then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
  });
}

/** The portal's addresses as far as they are known for a call from `peer`. */
async function resolvePortalAddressesFor(peer: string, hostnames: string[]): Promise<string[]> {
  const key = hostnames.join(',');
  const now = Date.now();
  const answer = portalRelayAnswer && portalRelayAnswer.key === key ? portalRelayAnswer : null;
  const sinceAttempt = answer ? now - answer.attemptAt : Infinity;
  const usable = usablePortalAddresses(key, now);

  if (usable !== null && peerMatches(peer, usable)) {
    if (sinceAttempt >= PORTAL_RELAY_RESOLVE_TTL_MS) void startPortalLookup(key, hostnames, now);
    return usable;
  }

  // No usable answer yet, or this peer is not in it: look up again if the last
  // attempt is old enough, and wait for a running lookup only within its first
  // PORTAL_RELAY_WAIT_MS, so concurrent and later callers share one bound.
  if (sinceAttempt >= PORTAL_RELAY_MIN_REFRESH_MS) void startPortalLookup(key, hostnames, now);
  const running = portalRelayLookup && portalRelayLookup.key === key ? portalRelayLookup : null;
  if (running) {
    const remaining = PORTAL_RELAY_WAIT_MS - (now - running.startedAt);
    if (remaining > 0) await waitAtMost(running.promise, remaining);
  }
  return usablePortalAddresses(key, Date.now()) ?? [];
}

function peerMatches(peer: string, addresses: string[]): boolean {
  if (addresses.length === 0) return false;
  // Plain addresses only (ranges are dropped), so this is an exact match that
  // tolerates IPv6 spelling differences and IPv4-mapped peers.
  return peerCandidates(peer).some((ip) => ipMatchesAny(ip, addresses));
}

/**
 * True when this request comes straight from the customer portal's server:
 * the API's own socket peer is an address named in PORTAL_SSR_RELAY_HOSTS (or
 * the current address of a name there), is not a trusted proxy, and the
 * request carries no standard client-address header (the portal never sends
 * one; a proxy always adds one). With the setting unset or empty nothing
 * qualifies.
 */
export async function isPortalRelayRequest(c: Context): Promise<boolean> {
  const sources = portalRelaySourcesFromEnv();
  if (sources.addresses.length === 0 && sources.hostnames.length === 0) return false;
  if (CLIENT_IP_HEADERS.some((name) => c.req.header(name) !== undefined)) return false;
  const peer = getImmediatePeerIpOrUndefined(c);
  if (!peer) return false;
  if (isTrustedProxySource(peer)) return false;
  if (peerMatches(peer, sources.addresses)) return true;
  if (sources.hostnames.length === 0) return false;
  return peerMatches(peer, await resolvePortalAddressesFor(peer, sources.hostnames));
}

/**
 * The address a per-client RATE LIMIT should charge this request to.
 *
 * Normally `getTrustedClientIp(c, fallback)`. The exception is the portal's
 * server-side rendering: it calls the API from its own container, which is not
 * a trusted proxy, so without this every such call falls back to one shared
 * address for every tenant on the stack. The portal relays the socket peer it
 * saw (SSR_CLIENT_PEER_HEADER) and that request's client-address headers
 * renamed under SSR_CLIENT_RELAYED_HEADER_PREFIX (`@breeze/shared`). They are
 * honoured only from the portal itself (`isPortalRelayRequest`: the socket
 * peer is the portal's address, named or resolved from PORTAL_SSR_RELAY_HOSTS;
 * the shipped Compose files set it to the portal's service name). Any other
 * peer — another container, the
 * network gateway, the proxy — gets today's address for its own request.
 * `resolveRelayedClientIp` then applies the trusted-proxy list to the relayed
 * peer, so the relayed client-address headers count only when the portal
 * itself was reached through a trusted proxy; otherwise the portal's own
 * socket peer is the address.
 *
 * Deliberately NOT the portal-as-trusted-proxy design: a trusted peer gains
 * proto, host and agent-certificate header authority (see the internal
 * service hop notes above), and this needs none of that. The relayed address
 * is used for rate-limit identity only, never for audit attribution,
 * allowlists or ticket binding.
 */
export async function getRateLimitClientIp(c: Context, fallback = 'unknown'): Promise<string> {
  const relayedPeer = c.req.header(SSR_CLIENT_PEER_HEADER);
  if (relayedPeer !== undefined && await isPortalRelayRequest(c)) {
    const relayed = resolveRelayedClientIp(relayedPeer, {
      cfConnectingIp: c.req.header(ssrClientRelayedHeaderName('cf-connecting-ip')),
      forwardedFor: c.req.header(ssrClientRelayedHeaderName('x-forwarded-for')),
      realIp: c.req.header(ssrClientRelayedHeaderName('x-real-ip')),
    });
    if (relayed) return relayed;
  }
  return getTrustedClientIp(c, fallback);
}

/**
 * The canonical HTTPS redirect target for this request, or `null` when there
 * is nothing to redirect.
 *
 * Returns `null` in three distinct situations a caller must not conflate:
 *  1. The request is already effectively HTTPS (`effectiveRequestScheme(c)`)
 *     — pass through, nothing to do.
 *  2. The inbound `Host` is not the canonical host (`isCanonicalRequestHost`
 *     is false) — the caller MUST reject with 400 rather than treating this
 *     as pass-through; call `isCanonicalRequestHost` directly to detect this
 *     case (this function intentionally cannot signal it via its return type
 *     alone, since both "pass" and "reject" collapse to `null` here).
 *  3. The request URL itself is unparsable — pass through (nothing safe to
 *     build).
 *
 * When a redirect IS produced, its origin comes ONLY from `publicApiUrl`
 * (operator-configured, never client-controlled); only the path and query
 * string are carried over from the inbound request.
 */
export function canonicalHttpsRedirect(c: Context, publicApiUrl: URL): URL | null {
  if (effectiveRequestScheme(c) !== 'http') {
    return null;
  }
  if (!isCanonicalRequestHost(c, publicApiUrl)) {
    return null;
  }

  let requestUrl: URL;
  try {
    requestUrl = new URL(c.req.url);
  } catch {
    return null;
  }

  const location = new URL(publicApiUrl.origin);
  location.pathname = requestUrl.pathname;
  location.search = requestUrl.search;
  return location;
}

/**
 * Parse a browser `Origin` header value into its normalized origin
 * (`scheme://host[:port]`, lowercase host, default port dropped). Returns null
 * for anything that is not a plain HTTP(S) origin: the literal `null` origin
 * (sandboxed iframes, redirects across origins), malformed values, other
 * schemes, or a value smuggling a path/query/credentials.
 */
// The ASCII serialization of an HTTP(S) origin, as a browser emits it:
// scheme, host (DNS name in punycode, IPv4, or bracketed IPv6), optional port.
// Checked BEFORE the WHATWG parser so lenient spellings the parser would
// normalise (backslashes, percent-encoding, userinfo, an empty `?`/`#`) are
// rejected rather than canonicalised into a match.
const HTTP_ORIGIN_RE = /^https?:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.?|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?$/;

export function parseHttpOrigin(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;
  if (!HTTP_ORIGIN_RE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return null;
  }
  return parsed.origin;
}

/**
 * The origin this request was addressed to, as the browser saw it: the
 * effective scheme (`effectiveRequestScheme`, i.e. a trusted
 * `X-Forwarded-Proto` or the direct socket scheme) plus the host the browser
 * put in the URL. Behind a trusted proxy that host is `X-Forwarded-Host`; a
 * proxy that passes `Host` through unchanged (Caddy's default) needs no
 * forwarded-host header at all. Untrusted peers cannot influence either
 * component — `trustsForwardedHeadersFrom` gates both.
 *
 * Fails closed (null) on a missing/unparsable host, or on a trusted
 * `X-Forwarded-Host` that is empty or multi-valued (several proxy hops with
 * no way to tell which one the browser addressed).
 */
export function effectiveRequestOrigin(c: Context): string | null {
  const scheme = effectiveRequestScheme(c);

  let host: string | undefined;
  if (trustsForwardedHeadersFrom(c)) {
    const forwardedHost = c.req.header('x-forwarded-host');
    if (forwardedHost !== undefined) {
      const trimmed = forwardedHost.trim();
      if (!trimmed || trimmed.includes(',')) return null;
      host = trimmed;
    }
  }
  if (host === undefined) host = c.req.header('host')?.trim();
  if (!host) return null;

  return parseHttpOrigin(`${scheme}://${host}`);
}

/**
 * Whether a cookie-authenticated request provably comes from the page's OWN
 * origin, independent of the CORS_ALLOWED_ORIGINS allowlist.
 *
 * Why this exists: self-hosters reach the bundled Caddy through an SSH tunnel
 * or a LAN name that differs from the configured public URL (the quickstart's
 * own recipe is `ssh -L 8443:127.0.0.1:443` → https://localhost:8443 while
 * the generated allowlist is https://localhost). Every request in that
 * topology is same-origin — browser and API share one origin behind Caddy —
 * yet the allowlist rejected it on /auth/refresh, cleared the refresh cookie,
 * and produced an endless "session expired" loop that looked like a wrong
 * password. A same-origin request is by definition not cross-site request
 * forgery, so it is safe to admit regardless of the allowlist.
 *
 * Proof is one of:
 *  1. `Sec-Fetch-Site: same-origin` — set by the browser, never by script, and
 *     only when the initiator's origin equals the request URL's origin.
 *  2. The `Origin` header equals `effectiveRequestOrigin(c)`. A cross-site
 *     page's browser sends ITS origin, which can never equal our own host;
 *     DNS rebinding cannot carry our host-only cookies to another host.
 *
 * Always fails closed on a `null`/malformed `Origin`. `same-site` is NOT
 * accepted (sibling subdomains and subdomain takeovers are same-site). Callers
 * must keep their double-submit token check in front of this, and their
 * `Sec-Fetch-Site: cross-site` veto after it.
 */
export function isSameOriginRequest(c: Context, origin: string | undefined): boolean {
  const requestOrigin = parseHttpOrigin(origin);
  if (!requestOrigin) return false;

  if (c.req.header('sec-fetch-site')?.trim().toLowerCase() === 'same-origin') {
    return true;
  }

  const effective = effectiveRequestOrigin(c);
  return effective !== null && effective === requestOrigin;
}
