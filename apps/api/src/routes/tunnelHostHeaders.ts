/**
 * Host-mode request/response header and cookie rules (spec 2026-10-06 §5–§6). Pure.
 *
 * The device owns the whole tunnel origin, so its cookies keep their names;
 * only the proxy's own two cookie names are reserved. Everything the device
 * says about framing, caching, CORS, referrers and service workers is replaced
 * by the proxy's policy.
 */
import type { TunnelCookieContext } from '../config/tunnelOrigin';
import { HOP_BY_HOP, collectForwardableHeaders } from './tunnelHttpCore';
import { rewriteTunnelUrl } from './tunnelHttpRewrite';
import { applyHostModeBaseHeaders, hostModeCsp } from '../services/tunnelHostBaseHeaders';
import { isReservedTunnelPath } from './tunnelHostAdmission';
import { isDroppedDeviceResponseHeader, parseDeviceSetCookie } from './tunnelDeviceResponse';

/** Iframe context: `SameSite=None; Partitioned` (CHIPS, keyed to the app's top-level site). */
export const TUNNEL_FRAME_COOKIE = '__Host-bzt';
/** New-tab context: first-party, unpartitioned `SameSite=Lax`. */
export const TUNNEL_TAB_COOKIE = '__Host-bzt-top';
/** Lowercase. Matched case-insensitively in both directions. */
export const RESERVED_PROXY_COOKIE_NAMES: ReadonlySet<string> = new Set([
  TUNNEL_FRAME_COOKIE.toLowerCase(),
  TUNNEL_TAB_COOKIE.toLowerCase(),
]);

// Attributes the proxy decides for every device cookie. `Domain` is dropped so
// a device cookie stays host-only (it can never reach a sibling tunnel host).
const PROXY_OWNED_COOKIE_ATTRIBUTES: ReadonlySet<string> = new Set(['domain', 'samesite', 'secure', 'partitioned']);

/**
 * Rewrite one device `Set-Cookie` for the tunnel origin, or null to drop it.
 * Dropped: the proxy's reserved names (any case) and every cookie the shared
 * parser refuses — nameless cookies (a browser stores `x` / `=x` with an EMPTY
 * name, which could otherwise shadow a reserved name in the Cookie header:
 * `__Host-bzt` with no `=`) and cookies holding a control character.
 */
export function rewriteHostModeDeviceCookie(setCookie: string, context: TunnelCookieContext): string | null {
  const cookie = parseDeviceSetCookie(setCookie);
  if (!cookie || RESERVED_PROXY_COOKIE_NAMES.has(cookie.name.toLowerCase())) return null;
  const kept = cookie.attributes.filter((a) => !PROXY_OWNED_COOKIE_ATTRIBUTES.has(a.name)).map((a) => a.raw);
  const forced = context === 'tab' ? ['Secure', 'SameSite=Lax'] : ['Secure', 'SameSite=None', 'Partitioned'];
  return [`${cookie.name}=${cookie.value}`, ...kept, ...forced].join('; ');
}

/** Remove the proxy's cookies (any case, with or without `=`) from a request `Cookie` header. */
export function stripProxyCookies(cookieHeader: string): string {
  return cookieHeader
    .split(';')
    .map((s) => s.trim())
    .filter((s) => {
      if (!s) return false;
      const eq = s.indexOf('=');
      const name = (eq === -1 ? s : s.slice(0, eq)).trim().toLowerCase();
      return !RESERVED_PROXY_COOKIE_NAMES.has(name);
    })
    .join('; ');
}

/**
 * A `Referer` naming this tunnel's own origin, re-pointed at the device's
 * origin with its path and query kept; null for anything else. Dropped: other
 * origins (the app, a sibling tunnel), unparsable values, and any proxy-reserved
 * `/__bz` page. The enter page's URL carries the one-time ticket, and the page
 * it navigates to would otherwise name it in its Referer. Userinfo and the
 * fragment never reach the device.
 */
export function rewriteHostModeReferer(referer: string | undefined, opts: { tunnelOrigin: string; targetOrigin: string }): string | null {
  if (!referer) return null;
  let url: URL;
  try {
    url = new URL(referer);
  } catch {
    return null;
  }
  if (url.origin !== opts.tunnelOrigin || isReservedTunnelPath(url.pathname)) return null;
  return `${new URL(opts.targetOrigin).origin}${url.pathname}${url.search}`;
}

/**
 * Headers forwarded to the device. Starts from the shared allowlist (never
 * `cookie`, `authorization`, `referer`, `origin` or any forwarding header),
 * then adds the device's own cookies and, only when the request's `Origin` /
 * `Referer` name this tunnel's own origin, those headers rewritten to the
 * device's origin, so device-side CSRF checks pass. The app origin is never
 * forwarded. The proxy's response policy is `no-referrer`, so a `Referer`
 * normally arrives only when the device page overrides it (a referrer meta
 * tag or element `referrerpolicy`) or an operator relaxes it at the edge
 * (#11458).
 */
export function buildHostModeUpstreamHeaders(
  reqHeaders: Record<string, string>,
  opts: { tunnelOrigin: string; targetOrigin: string },
): Record<string, string[]> {
  const headers = collectForwardableHeaders(reqHeaders);
  const cookies = stripProxyCookies(reqHeaders['cookie'] ?? '');
  if (cookies) headers['cookie'] = [cookies];
  if (reqHeaders['origin'] === opts.tunnelOrigin) headers['origin'] = [new URL(opts.targetOrigin).origin];
  const referer = rewriteHostModeReferer(reqHeaders['referer'], opts);
  if (referer) headers['referer'] = [referer];
  return headers;
}

export { applyHostModeBaseHeaders, hostModeCsp } from '../services/tunnelHostBaseHeaders';

// Device response headers the proxy never passes on: hop-by-hop headers and
// the list shared with path mode (`isDroppedDeviceResponseHeader`). HSTS on
// the tunnel origin is the edge's call (Caddy sets it), not the device's.
export function buildHostModeResponseHeaders(
  upstream: Record<string, string[]>,
  opts: { context: TunnelCookieContext; targetOrigin: string; frameAncestor: string },
): { headers: Headers; contentType: string } {
  const headers = new Headers();
  let contentType = '';
  for (const [k, values] of Object.entries(upstream)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk) || isDroppedDeviceResponseHeader(lk)) continue;
    if (lk === 'content-type') {
      contentType = values[0] ?? '';
      if (contentType) headers.set('content-type', contentType);
      continue;
    }
    if (lk === 'location') {
      // Only an absolute URL naming the device's own origin is mapped; the
      // device owns the tunnel origin, so relative Locations already resolve.
      if (values[0]) headers.set('location', rewriteTunnelUrl(values[0], { basePath: '/', targetOrigin: opts.targetOrigin }));
      continue;
    }
    if (lk === 'set-cookie') {
      for (const v of values) {
        const rewritten = rewriteHostModeDeviceCookie(v, opts.context);
        if (rewritten) headers.append('set-cookie', rewritten);
      }
      continue;
    }
    for (const v of values) headers.append(k, v);
  }
  headers.set('content-security-policy', hostModeCsp(opts.frameAncestor));
  applyHostModeBaseHeaders(headers, opts.frameAncestor);
  return { headers, contentType };
}
