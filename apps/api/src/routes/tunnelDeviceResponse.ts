/**
 * Rules for a device's HTTP response in the two Network Proxy modes (path
 * mode, `tunnelHttp.ts`; host mode, `tunnelHostHeaders.ts` and `tunnelHost.ts`).
 * Pure leaf module: the device response headers each mode passes on, the
 * statuses both answer with no body, and one parser for a device `Set-Cookie`
 * that both modes share, so they cannot drift apart.
 */

// Path mode serves the device page under the app's own origin, so any header
// a browser keys to the response's origin or site would land on the app. Path
// mode therefore passes only the headers below, which a browser uses for the
// one response they arrive on; every other device header is not passed. Names
// are lowercase. The route reads `content-type` and `content-encoding` to
// decide on (and undo) the body rewrite, rewrites `location` and `set-cookie`,
// and sets its own CSP, Cache-Control, Referrer-Policy, CORS and
// content-length.
export const PATH_MODE_PASSED_DEVICE_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  // How to read the body.
  'content-type',
  'content-encoding',
  'content-language',
  'content-disposition',
  'content-range',
  'accept-ranges',
  // Validators and freshness for this response (`if-none-match` and
  // `if-modified-since` are forwarded to the device).
  'etag',
  'last-modified',
  'expires',
  'date',
  'age',
  'pragma',
  'vary',
  'retry-after',
  // Can only narrow how the browser reads this response.
  'x-content-type-options',
  // Rewritten by the route before they are passed.
  'location',
  'set-cookie',
]);

/** True for a device response header path mode passes to the browser. Any case. */
export function isPassedPathModeDeviceResponseHeader(name: string): boolean {
  return PATH_MODE_PASSED_DEVICE_RESPONSE_HEADERS.has(name.toLowerCase());
}

// Statuses a response may not carry a body with (Fetch "null body status").
// Both modes answer them with no body, whatever bytes the device sent.
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/** True for a device status both modes answer with no body. */
export function isNullBodyStatus(status: number): boolean {
  return NULL_BODY_STATUSES.has(status);
}

// Device response headers host mode does not pass on (hop-by-hop headers are
// dropped separately, `access-control-*` by prefix below). Host mode sets its
// own value for some of them after the copy loop.
//  - Decided by the proxy: `content-length` (recomputed), CSP and
//    `x-frame-options` (the proxy's framing policy), `cache-control`,
//    `referrer-policy`, `x-content-type-options`.
//  - Apply beyond the one response, to the whole origin or site the device
//    page is served from (the tunnel host): `clear-site-data` would wipe that
//    origin's cookies and storage; `report-to` / `reporting-endpoints` /
//    `nel` register reporting that outlives the session; `alt-svc` advertises
//    another endpoint for the origin; `strict-transport-security` sets (or
//    clears) HSTS for the host and its subdomains, which is the edge's call;
//    `service-worker-allowed` widens the scope a service worker may claim.
const DROPPED_DEVICE_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'content-length',
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'cache-control',
  'referrer-policy',
  'x-content-type-options',
  'service-worker-allowed',
  'alt-svc',
  'clear-site-data',
  'report-to',
  'reporting-endpoints',
  'nel',
  'strict-transport-security',
]);

/** True for a device response header host mode does not copy to the browser. Any case. */
export function isDroppedDeviceResponseHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('access-control-') || DROPPED_DEVICE_RESPONSE_HEADERS.has(lower);
}

export interface DeviceCookieAttribute {
  /** Attribute name, trimmed and lowercased (`path`, `domain`, `httponly`, ...). */
  name: string;
  /** The attribute as the device sent it, trimmed. */
  raw: string;
}

export interface DeviceSetCookie {
  name: string;
  value: string;
  attributes: DeviceCookieAttribute[];
}

// A header value may hold tab, visible ASCII and Latin-1 bytes; anything else
// (NUL, CR, LF, other control characters, DEL, characters past U+00FF) makes a
// browser ignore the cookie (RFC 6265bis §5.6) or makes the runtime refuse the
// header outright.
const INVALID_COOKIE_CHARACTER = /[^\t\x20-\x7e\x80-\xff]/;

/**
 * Parse one device `Set-Cookie` value the way a browser does (RFC 6265bis
 * §5.6): the name-value pair runs to the first `;`, the name to its first `=`,
 * and each attribute name is matched case-insensitively with surrounding
 * whitespace ignored — so `Path =/` is a Path attribute.
 *
 * Returns null for a cookie the proxy never passes on: one with no `=` or an
 * empty name (a browser stores `x` and `=x` under the empty name, and sends it
 * back as a bare `x`, which a server reads as any cookie the value spells), or
 * one holding a character outside the allowed set.
 */
export function parseDeviceSetCookie(setCookie: string): DeviceSetCookie | null {
  if (INVALID_COOKIE_CHARACTER.test(setCookie)) return null;
  const [pair = '', ...rest] = setCookie.split(';');
  const eq = pair.indexOf('=');
  if (eq === -1) return null;
  const name = pair.slice(0, eq).trim();
  if (!name) return null;
  const value = pair.slice(eq + 1).trim();
  const attributes = rest
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((raw) => {
      const attrEq = raw.indexOf('=');
      return { name: (attrEq === -1 ? raw : raw.slice(0, attrEq)).trim().toLowerCase(), raw };
    });
  return { name, value, attributes };
}
