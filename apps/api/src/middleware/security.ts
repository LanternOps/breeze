import type { Context, MiddlewareHandler, Next } from 'hono';
import {
  canonicalHttpsRedirect,
  effectiveRequestScheme,
  isCanonicalRequestHost,
  isInternalServiceRequest,
  parseInternalServiceConfig,
} from '../services/requestTransport';
import { getApiProcessDrain } from '../services/apiProcessDrain';
import { isLoopbackOperatorRequest, OPERATOR_PATH_PREFIX } from '../services/loopbackOperator';
import {
  getImmediatePeerIpOrUndefined,
  hasTrustGatedForwardedHeaders,
  trustsForwardedHeadersFrom,
} from '../services/clientIp';

/**
 * TRANSPORT-001 (#3047): warn at the 308 itself, not only at the trust gate.
 *
 * `clientIp.ts` warns when a peer is NOT trusted. That misses the variant where
 * a *trusted* proxy simply never sends `X-Forwarded-Proto`: the trust gate
 * passes, `effectiveRequestScheme` falls back to the internal plain-HTTP
 * proxy->API hop and reports `http`, and under FORCE_HTTPS every non-health
 * route 308s while `/health` (exempt) keeps returning 200. No warning branch in
 * the trust gate is reachable, because from its point of view nothing is wrong.
 *
 * Logging here covers that case and both cases clientIp.ts already handles —
 * one line at the point of user-visible impact rather than three warnings that
 * each have to anticipate a different cause.
 *
 * Suppressed per peer so a redirect storm (every request from the proxy) cannot
 * flood the log, matching the discipline in `clientIp.ts`.
 *
 * GATED ON PROXY EVIDENCE. A plain HTTP client with no forwarding headers — a
 * port-80 scanner, an uptime probe, any deploy that intentionally runs without a
 * reverse proxy — is the redirect working as designed, not a misconfiguration,
 * and must stay silent. Per-peer suppression is no defence there: distinct
 * source IPs each get their own first warn (see the bounding note below, which
 * only stops the MAP growing, not the warns). `clientIp.ts` gates its own warns
 * on the same evidence for the same reason.
 */
const REDIRECT_WARN_INTERVAL_MS = 15 * 60 * 1000;
const REDIRECT_WARN_MAX_TRACKED = 32;
const redirectLastWarnAt = new Map<string, number>();

/** Test seam: reset the per-peer suppression state. */
export function _resetForceHttpsRedirectWarnStateForTests(): void {
  redirectLastWarnAt.clear();
}

function warnForceHttpsRedirect(c: Context, canonicalHost: boolean, trusted: boolean): void {
  // No proxy in the picture at all: a direct plain-HTTP client being redirected
  // is the feature, not a fault. Bail before touching the suppression map so a
  // scanner sweep cannot evict real proxy peers from it either.
  if (!trusted && !hasTrustGatedForwardedHeaders(c)) {
    return;
  }

  const peerIp = getImmediatePeerIpOrUndefined(c) ?? 'unknown';
  const now = Date.now();

  const lastWarnAt = redirectLastWarnAt.get(peerIp);
  if (lastWarnAt !== undefined && now - lastWarnAt < REDIRECT_WARN_INTERVAL_MS) {
    return;
  }
  // Bound the map: evict entries whose window has already elapsed before
  // admitting a new peer, so a spray of distinct source IPs cannot grow it
  // without limit. An unbounded burst still warns — it just isn't tracked.
  if (!redirectLastWarnAt.has(peerIp) && redirectLastWarnAt.size >= REDIRECT_WARN_MAX_TRACKED) {
    for (const [trackedPeer, at] of redirectLastWarnAt) {
      if (now - at >= REDIRECT_WARN_INTERVAL_MS) redirectLastWarnAt.delete(trackedPeer);
    }
  }
  if (redirectLastWarnAt.has(peerIp) || redirectLastWarnAt.size < REDIRECT_WARN_MAX_TRACKED) {
    redirectLastWarnAt.set(peerIp, now);
  }

  const forwardedProto = c.req.header('x-forwarded-proto') ?? c.req.header('X-Forwarded-Proto');

  console.warn(
    `[force-https] FORCE_HTTPS is redirecting (or rejecting) traffic because the request scheme resolved to http. `
    + `peer=${peerIp} trustedProxy=${trusted} xForwardedProto=${forwardedProto ?? '(absent)'} canonicalHost=${canonicalHost}. `
    + `If this peer is your reverse proxy, agents and the web UI are being 308'd fleet-wide while /health (exempt) still returns 200. `
    + `trustedProxy=false means TRUSTED_PROXY_CIDRS does not list this peer, or TRUST_PROXY_HEADERS is off; `
    + `trustedProxy=true with xForwardedProto=(absent) means the proxy is not sending the header at all. `
    + `Suppressed for this peer for ${REDIRECT_WARN_INTERVAL_MS / 60000} minutes.`,
  );
}

/**
 * Security middleware for Breeze API.
 *
 * Provides:
 *  - HTTP -> HTTPS redirect (when FORCE_HTTPS=true)
 *  - Content Security Policy header
 *  - Permissions-Policy header
 *
 * Designed to complement hono/secure-headers (which already sets
 * X-Content-Type-Options, X-Frame-Options, Referrer-Policy,
 * Cross-Origin isolation headers, and HSTS).
 * This middleware adds headers that secureHeaders does NOT set by default.
 *
 * Security remediation Wave 5, Task 8 (TRANSPORT-001): the HTTP->HTTPS
 * redirect used to trust the raw `X-Forwarded-Proto` header unconditionally
 * (any client reaching the API directly could claim `https` and defeat the
 * redirect) and built the redirect `Location` from the request URL, which
 * reflects the inbound `Host` header verbatim (attacker-controlled when the
 * client bypasses the reverse proxy). Both are now delegated to
 * `services/requestTransport.ts`: the effective scheme is only trusted from
 * `X-Forwarded-Proto` when the immediate TCP peer is a configured trusted
 * proxy, and the redirect `Location` is built ONLY from `PUBLIC_API_URL`
 * (never from inbound `Host`) — an unrecognized `Host` gets a 400 instead of
 * a redirect to whatever the client claimed.
 */

// Liveness/readiness probes are hit by orchestrators and load balancers with a
// raw IP/localhost Host over plain HTTP — they must never be redirected to HTTPS
// or 400'd for a non-canonical Host. This set must cover EVERY health route
// registered below (/health, /health/live, /health/ready, /health/serving) plus the legacy /ready
// alias. Wave 5 Task 8 (TRANSPORT-001) note: effectiveRequestScheme() reports
// `http` for a direct request even with no X-Forwarded-Proto, so a probe path
// omitted here is actively rejected under FORCE_HTTPS — not merely un-redirected
// as under the prior raw-header check.
const HEALTH_CHECK_PATHS = new Set(['/health', '/health/live', '/health/ready', '/health/serving', '/ready']);

/**
 * #14262: deploy tooling calls the operator drain routes over plain HTTP on
 * this container's loopback (routes/apiProcessDrain.ts). Exempt only while
 * those routes exist (API slots configured, so a drain runtime is installed),
 * only from a loopback peer with no forwarding header, and only on their path.
 */
function isOperatorDrainCall(c: Context, path: string): boolean {
  return path.startsWith(OPERATOR_PATH_PREFIX) && getApiProcessDrain() !== null && isLoopbackOperatorRequest(c);
}

interface SecurityMiddlewareOptions {
  /** Override NODE_ENV for testing. Defaults to process.env.NODE_ENV */
  nodeEnv?: string;
  /** Override FORCE_HTTPS for testing. Defaults to process.env.FORCE_HTTPS */
  forceHttps?: string;
  /** Override CSP_REPORT_URI for testing. Defaults to process.env.CSP_REPORT_URI */
  cspReportUri?: string;
  /** Override CSP_ALLOW_UNSAFE_INLINE for testing. Defaults to process.env.CSP_ALLOW_UNSAFE_INLINE */
  allowUnsafeInline?: string;
  /** Override CSP_CONNECT_HOSTS (comma-separated) for testing. */
  cspConnectHosts?: string;
  /** Override PUBLIC_API_URL for testing. Defaults to process.env.PUBLIC_API_URL */
  publicApiUrl?: string;
  /** Override INTERNAL_SERVICE_CIDRS (#9700) for testing. Defaults to process.env.INTERNAL_SERVICE_CIDRS */
  internalServiceCidrs?: string;
  /** Override INTERNAL_API_HOSTS (#9700) for testing. Defaults to process.env.INTERNAL_API_HOSTS, then `api:3001` */
  internalApiHosts?: string;
  /**
   * Path prefix for which this middleware's own response headers
   * (Content-Security-Policy, Report-To, Permissions-Policy) are skipped —
   * used by the tunnel-http reverse-proxy route, which sets its own
   * conflicting CSP on every response it returns and must not have this
   * middleware's `frame-ancestors 'none'` CSP win on top of it.
   *
   * HTTP->HTTPS redirect and canonical-Host enforcement below are NOT part
   * of this skip: they're a different concern (transport/Host validation,
   * not response headers) and stay active for every path, including this
   * prefix.
   */
  skipHeadersPathPrefix?: string;
  /** Predicate form of skipHeadersPathPrefix (tunnel-host requests, spec 2026-10-06 §3). Headers only. */
  skipHeadersWhen?: (c: Context) => boolean;
  /**
   * Paths whose CSP says `frame-ancestors 'self'` instead of `'none'`; every other directive is unchanged. index.ts
   * passes `isSameOriginFramePath` (middleware/sameOriginFrame.ts): the inline PDF routes the portal embeds in an
   * iframe (#10192, #10290).
   */
  sameOriginFrameWhen?: (path: string) => boolean;
}

/**
 * Builds the `connect-src` directive value.
 *
 * In production: tightens to same-origin plus an explicit allowlist of WSS
 * hosts. An XSS in the dashboard cannot exfiltrate to `ws://attacker.com/`.
 * Hosts come from `CSP_CONNECT_HOSTS` (comma-separated, e.g.
 * `wss://*.2breeze.app,wss://us.2breeze.app`). If not configured, falls back
 * to `wss://*.2breeze.app` — known production wildcard for Breeze regions.
 *
 * In non-production: keeps `ws: wss:` open so localhost / docker dev origins
 * keep working.
 */
function buildConnectSrc(
  nodeEnv: string | undefined,
  cspConnectHosts: string | undefined,
): string {
  const isProd = nodeEnv === 'production';
  if (!isProd) {
    return "connect-src 'self' ws: wss:";
  }
  const configured = (cspConnectHosts ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  const hosts = configured.length > 0 ? configured : ['wss://*.2breeze.app'];
  return `connect-src 'self' ${hosts.join(' ')}`;
}

export function securityMiddleware(options?: SecurityMiddlewareOptions): MiddlewareHandler {
  const nodeEnv = options?.nodeEnv ?? process.env.NODE_ENV;
  const forceHttps = options?.forceHttps ?? process.env.FORCE_HTTPS;
  const cspReportUri = options?.cspReportUri ?? process.env.CSP_REPORT_URI;
  const allowUnsafeInlineRaw = options?.allowUnsafeInline ?? process.env.CSP_ALLOW_UNSAFE_INLINE;
  const cspConnectHosts = options?.cspConnectHosts ?? process.env.CSP_CONNECT_HOSTS;
  const normalized = forceHttps?.trim().toLowerCase();
  const isForceHttps = normalized === 'true' || normalized === '1';
  const publicApiUrlRaw = options?.publicApiUrl ?? process.env.PUBLIC_API_URL;
  const skipHeadersPathPrefix = options?.skipHeadersPathPrefix;
  // #9700: the plain-HTTP in-cluster hop (portal/web SSR -> http://api:3001).
  // Socket-peer gated; see isInternalServiceRequest for the trust argument.
  const internalService = parseInternalServiceConfig(
    options?.internalServiceCidrs ?? process.env.INTERNAL_SERVICE_CIDRS,
    options?.internalApiHosts ?? process.env.INTERNAL_API_HOSTS,
  );
  // Parsed once at middleware setup, not per-request. When FORCE_HTTPS is true
  // but PUBLIC_API_URL is missing/unparsable, the redirect/reject logic below
  // is skipped entirely (config/validate.ts refuses production boot in that
  // combination — see the PUBLIC_API_URL superRefine block — so this is only
  // reachable in dev/test with an intentionally incomplete override).
  let publicApiUrl: URL | null = null;
  if (isForceHttps && publicApiUrlRaw) {
    try {
      publicApiUrl = new URL(publicApiUrlRaw);
    } catch {
      publicApiUrl = null;
    }
  }
  // Strict by default; only allow inline script/style when explicitly enabled.
  // CSP_ALLOW_UNSAFE_INLINE has NO effect in production — refusing to
  // weaken CSP in prod even if the env var is mis-set.
  const unsafeInlineNormalized = allowUnsafeInlineRaw?.trim().toLowerCase();
  const isUnsafeInlineRequested = unsafeInlineNormalized === 'true' || unsafeInlineNormalized === '1';
  const isUnsafeInlineAllowed = nodeEnv !== 'production' && isUnsafeInlineRequested;

  // Pre-build the CSP header values (they don't change per-request)
  const FRAME_ANCESTORS_NONE = "frame-ancestors 'none'";
  const cspDirectives = [
    "default-src 'self'",
    isUnsafeInlineAllowed ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
    isUnsafeInlineAllowed ? "style-src 'self' 'unsafe-inline'" : "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    buildConnectSrc(nodeEnv, cspConnectHosts),
    FRAME_ANCESTORS_NONE,
    "base-uri 'self'",
    "form-action 'self'",
  ];

  if (cspReportUri) {
    cspDirectives.push(`report-uri ${cspReportUri}`);
    cspDirectives.push(`report-to csp-endpoint`);
  }

  const cspValue = cspDirectives.join('; ');
  const sameOriginFrameCspValue = cspDirectives
    .map((d) => (d === FRAME_ANCESTORS_NONE ? "frame-ancestors 'self'" : d))
    .join('; ');

  // Build Report-To header if CSP_REPORT_URI is set
  const reportToValue = cspReportUri
    ? JSON.stringify({
        group: 'csp-endpoint',
        max_age: 86400,
        endpoints: [{ url: cspReportUri }],
      })
    : null;

  // Permissions-Policy header value
  const permissionsPolicyValue = 'camera=(), microphone=(), geolocation=()';

  return async (c: Context, next: Next) => {
    const path = c.req.path;

    // --- HTTP -> HTTPS redirect ---
    if (isForceHttps && publicApiUrl && !HEALTH_CHECK_PATHS.has(path) && !isOperatorDrainCall(c, path)) {
      if (effectiveRequestScheme(c) === 'http' && !isInternalServiceRequest(c, internalService)) {
        const canonicalHost = isCanonicalRequestHost(c, publicApiUrl);
        // Warn before returning either way: the 400 branch is the same
        // misconfiguration seen through a non-canonical Host, and it is just as
        // silent (#3047). `effectiveRequestScheme` has already resolved trust to
        // get here, so pass the answer down rather than recomputing it.
        warnForceHttpsRedirect(c, canonicalHost, trustsForwardedHeadersFrom(c));
        if (!canonicalHost) {
          // Never reflect an unrecognized Host into a redirect — reject
          // instead of redirecting to a domain the client didn't ask for.
          // A stable machine code makes the 400 diagnosable (#7875) without
          // echoing the received or configured Host back to the caller.
          c.set('rejectReason', 'force_https_non_canonical_host');
          return c.json(
            {
              error: 'FORCE_HTTPS_NON_CANONICAL_HOST',
              docs: 'https://docs.breezermm.com/deploy/tls/',
            },
            400,
          );
        }
        const location = canonicalHttpsRedirect(c, publicApiUrl);
        if (location) {
          return c.redirect(location.toString(), 308);
        }
      }
    }

    // Truthiness guard: an empty prefix means "skip nothing" (every path
    // startsWith ''), matching the pre-predicate behaviour of this option.
    const skipHeaders = (!!skipHeadersPathPrefix && path.startsWith(skipHeadersPathPrefix))
      || options?.skipHeadersWhen?.(c) === true;
    if (!skipHeaders) {
      // --- Content Security Policy ---
      c.header('Content-Security-Policy', options?.sameOriginFrameWhen?.(path) === true ? sameOriginFrameCspValue : cspValue);

      // --- Report-To (for CSP reporting) ---
      if (reportToValue) {
        c.header('Report-To', reportToValue);
      }

      // --- Permissions-Policy ---
      c.header('Permissions-Policy', permissionsPolicyValue);
    }

    await next();
  };
}
