import { Hono } from 'hono';
import type { Context } from 'hono';
import { getCookie, setCookie, generateCookie } from 'hono/cookie';
import { createHmac, timingSafeEqual } from 'crypto';
import { requestSlotPrefix } from '../middleware/apiSlotRouting';
import { consumeWsTicket } from '../services/remoteSessionAuth';
import { getTrustedClientIp } from '../services/clientIp';
import { getSignKey } from '../services/jwt';
import {
  TUNNEL_REWRITE_STATUS_HEADER,
  noteTunnelRewriteOversize,
  rewriteTunnelBody,
  tunnelRewriteRefusalMessage,
} from './tunnelHttpRewriteBody';
import { createCorsOriginResolver } from '../services/corsOrigins';
import { isSameOriginRequest } from '../services/requestTransport';
import { UUID_REGEX } from '../utils/uuid';
import { getRedis } from '../services/redis';
import { recordTunnelHttpOutcome } from '../services/tunnelHttpMetrics';
import {
  CONNECTABLE_TUNNEL_STATUSES, activateTunnelSessionOnExchange, HTTP_TUNNEL_COOKIE_TTL_SECONDS,
  authorizeTunnelContinuation, bumpTunnelActivity, collectForwardableHeaders, decodeUpstreamBody,
  deviceTargetOrigin, dispatchTunnelHttpRequest, loadOwnedTunnelSession, loadTunnelRow,
  runTunnelRequestGates, signTunnelCookie, upstreamHeaderValue, nextTunnelCookie, readTunnelCookie,
} from './tunnelHttpCore';
import { isNullBodyStatus, isPassedPathModeDeviceResponseHeader, parseDeviceSetCookie } from './tunnelDeviceResponse';
import { isEmbeddedFrameRequest, isMainPageRequest, tunnelFailureCsp, tunnelFailureResponse, tunnelRefusalResponse } from './tunnelTargetFailure';

// Re-exported: tunnels.ts and tunnelHttp.test.ts import these from here.
export {
  HTTP_TUNNEL_COOKIE_TTL_SECONDS, HTTP_TUNNEL_COOKIE_CLOCK_TOLERANCE_SECONDS, HTTP_TUNNEL_MAX_SESSION_HOURS,
} from './tunnelHttpCore';

/**
 * HTTP reverse-proxy route for the Network Proxy feature.
 *
 * Proxies a discovered LAN device's web UI (e.g. a printer/switch admin page)
 * to the browser by issuing `http_request` commands to the bridging agent.
 * The proxy target is ALWAYS taken from the owning `tunnel_sessions` row —
 * NEVER from the request — so the browser can only control method/path/headers/
 * body, never which internal host is reached (SSRF guard, defense-in-depth with
 * the agent's own blocked-CIDR + allowlist re-validation).
 *
 * Auth model (mirrors tunnel-ws — NOT behind the global Bearer authMiddleware):
 *   1. First navigation carries `?__bzt=<ticket>` (minted by POST
 *      /tunnels/:id/http-ticket). We consume the one-time ticket, own-check the
 *      session, set a short-lived signed HttpOnly cookie scoped to this
 *      tunnel's proxy base, and 302-redirect to the same URL without `__bzt`
 *      (so the ticket isn't re-used or leaked via Referer).
 *   2. Sub-resource requests authenticate via that cookie.
 *   EVERY request re-checks the active user and organization, current tenant
 *   membership, site scope, role grants, session ownership, device state,
 *   agent connectivity, and policy.
 *
 * HTML/CSS URLs and common browser request APIs are rewritten to the tunnel.
 * Direct JavaScript location assignments and WebSocket upgrades remain unsupported.
 * Per-user rate limiting is intentionally deferred to the Task 8 security pass.
 */
export const tunnelHttpRoutes = new Hono();

// Cookie-less path-token auth is only honoured while the owner's own Breeze
// proxy page is open: its authenticated 5s poll of GET /tunnels/:id refreshes
// this marker (see markTunnelViewerPresent). Generous enough to survive
// background-tab timer throttling (Chrome clamps hidden tabs to ~1/min).
export const TUNNEL_VIEWER_PRESENCE_TTL_SECONDS = 90;

// GET/HEAD are the only methods a cross-site page can send without the
// browser signaling it in a way this check relies on (a state-changing
// method sent from another site is never legitimate traffic here).
const CROSS_SITE_SAFE_METHODS = new Set(['GET', 'HEAD']);

/**
 * Refuse a cross-site state-changing request the way `validateCookieCsrfRequest`
 * (`routes/auth/helpers.ts`) refuses one for the main app — but this route
 * cannot use that helper's double-submit cookie: the auth cookie here proves
 * ownership of the tunnel, not of a CSRF token pair, and the thing rendered
 * through the proxy is an arbitrary device web UI that cannot be made to echo
 * one back.
 *
 * Every proxied response carries a CSP `sandbox` directive (`PROXY_RESPONSE_CSP`
 * below), so the browsing context that renders it — and every follow-up
 * request that context issues — has an OPAQUE origin: `Origin` arrives as the
 * literal string `"null"`, or is omitted, on legitimate traffic. That is let
 * through unchanged here; the per-request path token below (not this check)
 * is what closes the opaque-origin gap. A state-changing request carrying a
 * REAL foreign `Origin` — an ordinary cross-site fetch/form POST from another
 * page — is never legitimate on this route and is refused outright.
 */
function tunnelHttpCrossSiteDenialReason(c: Context): string | null {
  if (CROSS_SITE_SAFE_METHODS.has(c.req.method.toUpperCase())) return null;

  const origin = c.req.header('origin');
  if (!origin || origin === 'null') return null;

  const resolveOrigin = createCorsOriginResolver({
    configuredOriginsRaw: process.env.CORS_ALLOWED_ORIGINS,
    nodeEnv: process.env.NODE_ENV,
  });
  if (resolveOrigin(origin) !== null) return null;
  if (isSameOriginRequest(c, origin)) return null;

  return 'Cross-site request blocked';
}

// ---------------------------------------------------------------------------
// Per-request path credential (covers the Origin:null traffic the check
// above has to accept).
//
// A cookie alone cannot fully gate this route: subresource/fetch/XHR/form
// traffic issued by the sandboxed document this route serves originates from
// an OPAQUE origin (no `allow-same-origin` in `PROXY_RESPONSE_CSP`), which the
// Fetch/cookie "same-site" algorithm always treats as cross-site — so the
// cookie has to be `SameSite=None` for that legitimate traffic to work at
// all, and `Origin: null` has to be accepted for the same reason. Origin
// alone therefore cannot tell this route's own sandboxed traffic from a
// request made by another page's sandboxed iframe/`srcdoc` (also
// opaque-origin, also `Origin: null`).
//
// So the route also requires a second, non-cookie secret that only the browser which actually
// completed this tunnel's ticket exchange ever learns: a per-(tunnel,user)
// token folded into `basePath`, so `tunnelHttpRewrite.ts` embeds it in every
// rewritten `src`/`href`/`action`/`formaction`/fetch/XHR URL automatically —
// including form actions, which covers the sandboxed-form-POST case a
// pure Origin check cannot. It is delivered to the browser only via the
// redirect `Location` after ticket consumption and via those rewritten
// in-document URLs; it is never sent to, or derivable by, a page that has not
// already completed that exchange. Derived (HMAC over the JWT signing key),
// not stored, so no schema/persistence change and no separate revocation
// path is needed — it's invalidated the instant `readTunnelCookie` would
// also start failing (userId no longer resolvable), and rotates whenever the
// JWT signing key rotates.
//
// This is the smallest of three options:
//   - a fully separate isolated origin for tunnel content is the strongest
//     answer but needs a new domain/deployment change (recorded as a design
//     follow-up, not implemented here);
//   - this is exactly the third option ("cookie scoped to the per-session
//     path together with a non-cookie per-request credential in the path"),
//     reusing the existing per-tunnel path structure and the rewriter's
//     existing `basePath` prefixing with no new moving parts.
const TUNNEL_PATH_TOKEN_HEX_LENGTH = 32; // 128 bits — HMAC truncation, not brute-forceable

// Exported for tests only (to precompute the expected path token given a
// known tunnelId/userId) — not used by any other route or service.
export function computeTunnelPathToken(tunnelId: string, userId: string): string {
  const { key } = getSignKey();
  return createHmac('sha256', Buffer.from(key))
    .update(`tunnel-http-path-token:${tunnelId}:${userId}`)
    .digest('hex')
    .slice(0, TUNNEL_PATH_TOKEN_HEX_LENGTH);
}

function tunnelPathTokenMatches(candidate: string, tunnelId: string, userId: string): boolean {
  const expected = computeTunnelPathToken(tunnelId, userId);
  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(candidate), Buffer.from(expected));
}

// The device's own cookies are stored in the browser under this prefix so they
// are namespaced away from (and never confused with) Breeze app cookies. We
// de-prefix on the way to the device and re-prefix on the way back.
const DEVICE_COOKIE_PREFIX = 'bzdev_';

// Restrictive CSP applied to every proxied response: sandbox the device content
// (null origin — can't read app cookies/storage or reach the parent) while still
// letting the device's own scripts/forms run, and forbid third-party framing.
const PROXY_RESPONSE_CSP = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'";
/** Our own failure page: the same rules, and it may load and run nothing. */
const FAILURE_PAGE_CSP = tunnelFailureCsp(PROXY_RESPONSE_CSP);

/**
 * Rebuild a Cookie header containing only the device's own (prefixed) cookies,
 * de-prefixed. An entry left without a name once the prefix is removed is not
 * forwarded.
 */
function extractDeviceCookies(cookieHeader: string): string {
  return cookieHeader
    .split(';')
    .map((s) => s.trim())
    .filter((c) => c.startsWith(DEVICE_COOKIE_PREFIX))
    .map((c) => c.slice(DEVICE_COOKIE_PREFIX.length))
    .filter((c) => c.indexOf('=') > 0)
    .join('; ');
}

/**
 * Cookie-less authentication by path token alone. Subresource requests from
 * the sandboxed (opaque-origin) proxied document do not reliably carry the
 * SameSite=None tunnel cookie — Firefox's Total Cookie Protection (its
 * default) puts the sandbox in a separate cookie partition, and every browser
 * omits it on `crossorigin` loads — so the device page's own CSS/JS would 401. The token is a 128-bit HMAC delivered only to the browser
 * that completed the ticket exchange (redirect Location + rewritten URLs);
 * it never leaves via Referer (`Referrer-Policy: no-referrer` on every
 * response). The sliding cookie's idle expiry is reproduced from the row's
 * activity timestamp, so a token stops working after the same idle window a
 * cookie would — and it stops within TUNNEL_VIEWER_PRESENCE_TTL_SECONDS of the
 * owner closing their Breeze proxy page, whatever traffic the token carries.
 * It is never exchanged for a cookie (no sliding refresh on these responses).
 * Every later gate (live authority, ownership, 12h cap, device
 * online, policy) still runs for the returned user.
 */
function tunnelViewerPresenceKey(tunnelId: string): string {
  return `tunnel-http:viewer:${tunnelId}`;
}

/**
 * Called ONLY from the owner's JWT-authenticated poll of GET /tunnels/:id —
 * never from proxied traffic, so a leaked path token cannot keep itself alive.
 */
export async function markTunnelViewerPresent(tunnelId: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(tunnelViewerPresenceKey(tunnelId), '1', 'EX', TUNNEL_VIEWER_PRESENCE_TTL_SECONDS);
  } catch (err) {
    console.warn('[tunnel-http] failed to mark viewer presence:', err);
  }
}

// Fails closed: without Redis, cookie-less requests are refused exactly as
// they were before path-token auth existed.
async function isTunnelViewerPresent(tunnelId: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  try {
    return (await redis.exists(tunnelViewerPresenceKey(tunnelId))) > 0;
  } catch {
    return false;
  }
}

async function authenticateByPathToken(
  candidateToken: string,
  tunnelId: string,
): Promise<string | null> {
  if (!UUID_REGEX.test(tunnelId) || !/^[0-9a-f]+$/.test(candidateToken)) return null;
  if (candidateToken.length !== TUNNEL_PATH_TOKEN_HEX_LENGTH) return null;
  // Cheap Redis check first, so unauthenticated floods never reach the DB.
  if (!(await isTunnelViewerPresent(tunnelId))) return null;
  const row = await loadTunnelRow(tunnelId);
  if (!row) return null;
  const { session } = row;
  if (!(CONNECTABLE_TUNNEL_STATUSES as readonly string[]).includes(session.status)) return null;
  const lastSeen = session.lastActivityAt ?? session.startedAt;
  if (!lastSeen || Date.now() - lastSeen.getTime() > HTTP_TUNNEL_COOKIE_TTL_SECONDS * 1000) return null;
  return tunnelPathTokenMatches(candidateToken, tunnelId, session.userId) ? session.userId : null;
}

// ---------------------------------------------------------------------------
// Response-rewriting helpers.
// ---------------------------------------------------------------------------


// Stand-in origin a device Location is read against. Only the path, query
// and fragment of the result are used.
const DEVICE_LOCATION_BASE = 'http://device.invalid/';
const DEVICE_LOCATION_ORIGIN = new URL(DEVICE_LOCATION_BASE).origin;

/**
 * Rewrite an upstream Location (3xx) so the browser stays inside the proxy:
 * the result is a path under this tunnel's base path, or the base path itself.
 *
 * The value is read the way a browser reads it (leading spaces and control
 * characters and every tab and line break removed, the scheme matched in any
 * case), relative to the device's root. An http or https result keeps only
 * its path, query and fragment; for those two schemes the parser removes
 * every `.` and `..` segment (including `%2e` forms and `\` separators) and
 * the path starts at `/`. Any other scheme (`javascript:`, `data:`, `foo:`,
 * ...) can keep `..` in its path, so it sends the browser to the base path,
 * as does a value the parser refuses. Last, the result is resolved the way
 * the browser will resolve it and must land on the same origin under the
 * base path; otherwise the base path is sent.
 */
function rewriteLocation(loc: string, basePath: string): string {
  let u: URL;
  try {
    u = new URL(loc, DEVICE_LOCATION_BASE);
  } catch {
    return basePath;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return basePath;
  const rewritten = basePath + u.pathname.replace(/^\//, '') + u.search + u.hash;
  const followed = new URL(rewritten, DEVICE_LOCATION_BASE);
  if (followed.origin !== DEVICE_LOCATION_ORIGIN || !followed.pathname.startsWith(basePath)) {
    return basePath;
  }
  return rewritten;
}

// Attributes path mode decides for every device cookie: one Path (the proxy
// base), no Domain (host-only), and SameSite=None; Secure.
const PATH_MODE_OWNED_COOKIE_ATTRIBUTES: ReadonlySet<string> = new Set(['path', 'domain', 'samesite', 'secure']);

/**
 * Rewrite an upstream Set-Cookie so it (a) is namespaced under the device-cookie
 * prefix and (b) scopes to the proxy base path, or null to drop it. Namespacing
 * keeps device cookies from colliding with — or being mistaken for — Breeze app
 * cookies, and lets the forward path send ONLY device cookies to the device.
 *
 * Read with the parser host mode uses, so a cookie a browser would store under
 * an empty name, or one with a control character, is dropped; every Path and
 * Domain the device sent (any case or spacing) is removed before the proxy's
 * own single Path is added. A device `__Host-` / `__Secure-` name becomes an
 * ordinary prefixed name (`bzdev___Host-sid`) and goes back to the device
 * under its own name.
 */
function prefixAndScopeDeviceCookie(setCookie: string, basePath: string): string | null {
  const cookie = parseDeviceSetCookie(setCookie);
  if (!cookie) return null;
  const kept = cookie.attributes.filter((a) => !PATH_MODE_OWNED_COOKIE_ATTRIBUTES.has(a.name)).map((a) => a.raw);
  // The device page runs in an opaque origin, so every request it makes is
  // cross-site: a Lax/Strict (or browser-default Lax) device session cookie
  // would never be sent back. The path scope keeps it to this tunnel.
  return [`${DEVICE_COOKIE_PREFIX}${cookie.name}=${cookie.value}`, ...kept, `Path=${basePath}`, 'SameSite=None', 'Secure'].join('; ');
}

/**
 * The sandboxed device document has an opaque origin, so its CORS-mode loads
 * (`crossorigin` tags, fetch, XHR) arrive with `Origin: null` and are only
 * readable if the response admits that origin. Admitting it is safe here only
 * because every request already had to present this tunnel's path token — a
 * foreign sandboxed page cannot name a URL this route will serve.
 */
function isSandboxOrigin(c: Context): boolean {
  return c.req.header('origin') === 'null';
}

function sandboxCorsHeaders(): Record<string, string> {
  return {
    'access-control-allow-origin': 'null',
    'access-control-allow-credentials': 'true',
  };
}

/** Never let a device response be stored by a shared cache (CDN): its URL carries the path token. */
function privateCacheControl(value: string | null): string {
  const kept = (value ?? '')
    .split(',')
    .map((directive) => directive.trim())
    .filter((directive) => directive && !/^(public|private|s-maxage\s*=.*)$/i.test(directive));
  return ['private', ...kept].join(', ');
}

// ---------------------------------------------------------------------------
// Response headers, applied to EVERY response this router returns.
//
// The app-wide security-header middleware (index.ts) exempts this whole path
// prefix because the 200 proxied-content response needs its own sandboxed CSP
// to win instead of the app-wide `frame-ancestors 'none'`. That exemption
// must not leave the route's own early-return error responses (401/403/404/
// 410/502/504, ...) with no framing protection at all — a request that never
// reaches the proxied-content branch still deserves a restrictive CSP. Set it
// here, once, after the handler runs, so every branch below is covered
// without threading it through each individual `c.text(...)` call. The 200
// success path already sets the same value explicitly (it needs to construct
// its own `Response` object to attach the rewritten body) — `next()` runs
// first there too, so this is a harmless no-op overwrite with the same value,
// not a conflict. The one other policy that stays is that of our own failure
// page, which is this one made stricter; a device's CSP is never passed on.
tunnelHttpRoutes.use('*', async (c, next) => {
  await next();
  if (c.res.headers.get('content-security-policy') !== FAILURE_PAGE_CSP) {
    c.res.headers.set('content-security-policy', PROXY_RESPONSE_CSP);
  }
  // The path token is a credential (see authenticateByPathToken) and every
  // proxied URL carries it — never let it ride out in a Referer header.
  c.res.headers.set('referrer-policy', 'no-referrer');
});

// ---------------------------------------------------------------------------
// The proxy route.
// ---------------------------------------------------------------------------

tunnelHttpRoutes.all('/:tunnelId/*', async (c) => {
  const tunnelId = c.req.param('tunnelId');
  // Root, pre-path-token — used to recognize this tunnel's requests before we
  // know which (or whether a) path token is present. The token-bearing
  // `basePath` used for the rest of the request is derived below, once we
  // know which user the cookie (or ticket) resolves to.
  //
  // Derived from the actual request path (via the matched `:tunnelId`
  // segment) rather than hardcoded to the production mount
  // (`/api/v1/tunnel-http/`) — this route is also exercised mounted at a
  // bare `/tunnel-http` prefix (router-auth-gate contract test), and a
  // hardcoded prefix would wrongly 404 every request there before the
  // ticket/cookie check ever runs.
  const tunnelIdSegment = `/${tunnelId}/`;
  const tunnelIdSegmentIndex = c.req.path.indexOf(tunnelIdSegment);
  const tunnelRootPath = tunnelIdSegmentIndex === -1
    // Unreachable in practice — Hono already matched `:tunnelId` as a path
    // segment to get here — but fail toward "no requests match" rather than
    // throw if the assumption ever breaks.
    ? tunnelIdSegment
    : c.req.path.slice(0, tunnelIdSegmentIndex + tunnelIdSegment.length);
  // What a browser must ask for to reach `tunnelRootPath` on this process: the
  // proxy removed the slot prefix, so cookies, redirects and rewritten links
  // need it back (#13656 W3a2). The same path with no slots configured.
  const publicRootPath = `${requestSlotPrefix(c)}${tunnelRootPath}`;
  const authCookieName = `bz_tunnel_${tunnelId}`;

  // Refused before touching the ticket/cookie or the device at all: the auth
  // cookie is `sameSite:'None'` (subresources load from the sandbox's opaque
  // origin) so the browser sends it on a cross-site request too — Origin is
  // one of the two signals left standing (the path token, checked below, is
  // the other).
  const crossSiteDenial = tunnelHttpCrossSiteDenialReason(c);
  if (crossSiteDenial) {
    recordTunnelHttpOutcome('path', 'admission_refused');
    return c.text(crossSiteDenial, 403);
  }

  if (!c.req.path.startsWith(tunnelRootPath)) {
    return c.text('Not found', 404);
  }

  // The first path segment after the tunnel id is the per-(tunnel,user) path
  // token (see the path-token block above the route).
  const afterRoot = c.req.path.slice(tunnelRootPath.length);
  const tokenBoundary = afterRoot.indexOf('/');
  const candidateToken = tokenBoundary === -1 ? afterRoot : afterRoot.slice(0, tokenBoundary);

  // 1. Authn: cookie first; else path token alone (cookie-less opaque-origin
  // subresources); else one-time ticket → set cookie → redirect.
  const ticket = c.req.query('__bzt');
  const authCookie = await readTunnelCookie(getCookie(c, authCookieName), tunnelId);
  let userId = authCookie?.userId ?? null;
  if (!userId && !ticket) {
    userId = await authenticateByPathToken(candidateToken, tunnelId);
  }
  if (!userId) {
    if (!ticket) {
      recordTunnelHttpOutcome('path', 'auth_failed');
      return c.text('Unauthorized', 401);
    }
    const consumed = await consumeWsTicket(ticket, {
      ip: getTrustedClientIp(c),
      userAgent: c.req.header('user-agent') ?? '',
    });
    if (!consumed.ok && consumed.reason === 'owner_unavailable') {
      recordTunnelHttpOutcome('path', 'owner_unavailable');
      return c.text('Service unavailable', 503);
    }
    if (
      !consumed.ok ||
      consumed.sessionId !== tunnelId ||
      consumed.sessionType !== 'tunnel-http'
    ) {
      recordTunnelHttpOutcome('path', 'auth_failed');
      return c.text('Unauthorized', 401);
    }

    const liveAuthority = await authorizeTunnelContinuation(tunnelId, consumed.userId);
    if (!liveAuthority.ok) {
      recordTunnelHttpOutcome('path', 'gate_denied');
      return c.text('Access denied', liveAuthority.status);
    }

    // Confirm the ticket-bearer actually owns a usable session before minting
    // the cookie (fail-closed — don't hand out a 5-min cookie for a dead/
    // foreign session).
    const ownedAtMint = await loadOwnedTunnelSession(tunnelId, consumed.userId);
    if (!ownedAtMint) {
      return c.text('Not found', 404);
    }

    // `active` = "a client established a session"; startedAt only when still
    // null. Conditional on the row still being connectable (spec §4): a ticket
    // racing Close must not reopen the session.
    // Frame and tab share this mode's cookie, so a tab's ticket ends the claim.
    // Browsers that say nothing about the destination count as the frame.
    const framed = (c.req.header('sec-fetch-dest')?.trim().toLowerCase() || 'iframe') === 'iframe';
    if (!(await activateTunnelSessionOnExchange(tunnelId, !ownedAtMint.startedAt, { retry: framed }))) {
      return c.text('Not found', 404);
    }

    // Mint the per-request path token now — it's the first point we have an
    // authenticated userId — and fold it into both the cookie's scoping path
    // and the redirect target the browser follows next. Every subsequent
    // request (cookie-authenticated, below) must present the same token as
    // the first path segment after the tunnel id.
    const pathToken = computeTunnelPathToken(tunnelId, consumed.userId);
    const basePath = `${publicRootPath}${pathToken}/`;

    // Subresources originate in the sandbox's opaque origin: Lax is insufficient.
    setCookie(c, authCookieName, await signTunnelCookie(consumed.userId, tunnelId, { first: framed }), {
      httpOnly: true,
      secure: true,
      sameSite: 'None',
      path: basePath,
      maxAge: HTTP_TUNNEL_COOKIE_TTL_SECONDS,
    });

    const url = new URL(c.req.url);
    url.searchParams.delete('__bzt');
    const devicePathAndQuery = url.pathname.slice(tunnelRootPath.length) + url.search;
    return c.redirect(basePath + devicePathAndQuery, 302);
  }

  // Cookie-authenticated: the request MUST also carry this (tunnelId, userId)
  // pair's path token as the first segment after the tunnel id, or it is
  // treated as unauthenticated — see the path-token block above the route for
  // why the cookie alone (Origin:null accepted, SameSite:None required) isn't
  // sufficient on its own for a state-changing request.
  if (!tunnelPathTokenMatches(candidateToken, tunnelId, userId)) {
    return c.text('Not found', 404);
  }
  const basePath = `${publicRootPath}${candidateToken}/`;
  const requestBasePath = `${tunnelRootPath}${candidateToken}/`;

  // 2. Authz — shared core (identical gates/order/responses in both modes).
  const mainPage = isMainPageRequest(c.req.method, (name) => c.req.header(name));
  const page = { mainPage, frameRules: PROXY_RESPONSE_CSP };
  const gate = await runTunnelRequestGates(tunnelId, userId);
  if (!gate.ok) {
    recordTunnelHttpOutcome('path', 'gate_denied');
    return tunnelRefusalResponse(gate, page);
  }
  const { session } = gate;

  // CORS preflight from the sandboxed document: answered here, never sent to
  // the device (it has no idea about our origin). Preflights carry no
  // cookies, so this is reached via path-token auth.
  if (c.req.method === 'OPTIONS' && isSandboxOrigin(c) && c.req.header('access-control-request-method')) {
    return new Response(null, {
      status: 204,
      headers: {
        ...sandboxCorsHeaders(),
        'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE',
        'access-control-allow-headers': c.req.header('access-control-request-headers') ?? '',
        'access-control-max-age': '600',
        vary: 'Origin',
      },
    });
  }

  // All gates passed — the one code point for the throttled lastActivityAt
  // bump; the sliding cookie refresh is further down still. A request rejected by any gate above must
  // NOT reach here: bumping activity (or refreshing the cookie) over a
  // rejected request could paper over a policy-denied/offline stretch with a
  // stale-green session over a dead cookie.
  await bumpTunnelActivity(tunnelId, session.lastActivityAt);

  // 3. Build + dispatch the http_request command.
  const wildcard = c.req.path.startsWith(requestBasePath) ? c.req.path.slice(requestBasePath.length) : '';
  const qs = new URL(c.req.url).search;
  const path = '/' + wildcard + qs;

  // Forward ONLY allowlisted content-negotiation headers — never the user's
  // `cookie`/`authorization` (which would leak Breeze session credentials to the
  // untrusted device). The device's own cookies are reconstructed from the
  // prefixed jar so its session round-trips without exposing app cookies.
  const headers = collectForwardableHeaders(c.req.header());
  const deviceCookies = extractDeviceCookies(c.req.header('cookie') ?? '');
  if (deviceCookies) {
    headers['cookie'] = [deviceCookies];
  }

  const method = c.req.method.toUpperCase();
  let bodyB64 = '';
  if (method !== 'GET' && method !== 'HEAD') {
    const buf = Buffer.from(await c.req.arrayBuffer());
    bodyB64 = buf.toString('base64');
  }

  const firstPage = (authCookie?.first ?? false) && isEmbeddedFrameRequest(method, (name) => c.req.header(name));
  const outcome = await dispatchTunnelHttpRequest(tunnelId, session, {
    method, path, headers, bodyB64, firstPage, signal: c.req.raw.signal,
  });
  if (!outcome.ok) {
    recordTunnelHttpOutcome('path', 'dispatch_failed');
    console.warn(`[tunnel-http] dispatch failed tunnel=${tunnelId} reason=${outcome.reason}`);
    return tunnelFailureResponse(outcome, page);
  }

  const upstream = outcome.upstream;

  // 5. Rewrite headers + body, then return.
  let body: Buffer | string = Buffer.from(upstream.bodyB64 ?? '', 'base64');
  const respHeaders = new Headers();
  let contentType = '';

  for (const [k, values] of Object.entries(upstream.headers ?? {})) {
    const lk = k.toLowerCase();
    // Only the headers a browser uses for this one response pass: the device
    // page is served under the app's origin, where a header keyed to the
    // origin or site would apply to the app. Content-length is recomputed by
    // the runtime; CSP, caching, referrer and CORS headers are this route's
    // own (set below and in the middleware above).
    if (!isPassedPathModeDeviceResponseHeader(lk)) continue;
    if (lk === 'content-type') {
      contentType = values[0] ?? '';
      respHeaders.set('content-type', contentType);
      continue;
    }
    if (lk === 'location') {
      if (values[0]) respHeaders.set('location', rewriteLocation(values[0], basePath));
      continue;
    }
    if (lk === 'set-cookie') {
      for (const v of values) {
        const scoped = prefixAndScopeDeviceCookie(v, basePath);
        if (scoped) respHeaders.append('set-cookie', scoped);
      }
      continue;
    }
    for (const v of values) respHeaders.append(k, v);
  }

  // Sandbox the proxied (untrusted) device content so its scripts run in a null
  // origin and cannot read app cookies/storage or reach the parent frame.
  respHeaders.set('content-security-policy', PROXY_RESPONSE_CSP);
  respHeaders.set('cache-control', privateCacheControl(upstreamHeaderValue(upstream.headers, 'cache-control')));
  if (isSandboxOrigin(c)) {
    for (const [name, value] of Object.entries(sandboxCorsHeaders())) respHeaders.set(name, value);
  }
  respHeaders.append('vary', 'Origin');

  // Sliding refresh, not via setCookie(c, …), which no-ops against the
  // hand-built Response: append (not set) so this doesn't clobber any device
  // Set-Cookie headers already appended above. Never on a path-token-only
  // request — that would convert a URL token into a cookie that outlives the
  // owner's viewer presence.
  const refreshed = authCookie && nextTunnelCookie(authCookie, { firstPage, status: upstream.status });
  if (refreshed) {
    respHeaders.append('set-cookie', generateCookie(authCookieName, await signTunnelCookie(userId, tunnelId, refreshed), {
      httpOnly: true,
      secure: true,
      sameSite: 'None',
      path: basePath,
      maxAge: HTTP_TUNNEL_COOKIE_TTL_SECONDS,
    }));
  }

  // 204, 205 and 304 go out with no body (a Response refuses one), and so
  // with no content-encoding; the validators and freshness headers stay.
  if (isNullBodyStatus(upstream.status)) {
    respHeaders.delete('content-encoding');
    recordTunnelHttpOutcome('path', 'proxied');
    return new Response(null, { status: upstream.status, headers: respHeaders });
  }

  // Only this route says whether the body was rewritten.
  respHeaders.delete(TUNNEL_REWRITE_STATUS_HEADER);
  const rewriteOptions = { basePath, targetOrigin: deviceTargetOrigin(session) };
  const isHtml = contentType.toLowerCase().includes('text/html');
  if (isHtml || contentType.toLowerCase().includes('text/css')) {
    const decoded = await decodeUpstreamBody(body as Buffer, respHeaders.get('content-encoding'));
    if (!decoded.ok) {
      return tunnelRefusalResponse({ status: 502, message: 'Malformed upstream content encoding' }, page);
    }
    if (decoded.decoded) {
      const rewrite = rewriteTunnelBody(decoded.body, isHtml ? 'html' : 'css', rewriteOptions);
      if (rewrite.action === 'rewritten') {
        body = rewrite.body;
        respHeaders.delete('content-encoding');
        respHeaders.set('content-length', String(Buffer.byteLength(body)));
      } else {
        // Above the rewrite size bound: the original bytes and encoding go out
        // unchanged (passthrough), or the request is refused.
        const status = noteTunnelRewriteOversize('path', tunnelId, rewrite);
        if (rewrite.action === 'refuse') {
          recordTunnelHttpOutcome('path', 'dispatch_failed');
          return tunnelRefusalResponse(
            { status: 502, message: tunnelRewriteRefusalMessage(rewrite), headers: { [TUNNEL_REWRITE_STATUS_HEADER]: status } }, page,
          );
        }
        respHeaders.set(TUNNEL_REWRITE_STATUS_HEADER, status);
      }
    }
  }

  // Buffer isn't a DOM `BodyInit`; hand the runtime a Uint8Array for binary
  // responses and the string as-is for rewritten HTML.
  const responseBody: BodyInit = typeof body === 'string' ? body : new Uint8Array(body);
  recordTunnelHttpOutcome('path', 'proxied');
  return new Response(responseBody, { status: upstream.status, headers: respHeaders });
});
