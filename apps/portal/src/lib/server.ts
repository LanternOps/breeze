import {
  buildServerForwardHeaders,
  portalApi,
  type ApiRequestConfig,
  type BrandingConfig,
  type Profile
} from './api';
import { hasPortalSessionCookie } from './session';
import { isAccountDisabledResponse } from './accountStatus';
import { ssrClientHeaders } from './ssrClient';
export { PORTAL_SESSION_COOKIE_NAME, hasPortalSessionCookie } from './session';

export const defaultBranding: BrandingConfig = {
  name: 'Customer Portal'
  // No placeholder support address: the layouts only render the help block's
  // contact lines when a real one is configured. "support@example.com" used to
  // ship to every customer on a shared-domain portal.
};

export function buildServerApiConfig(request: Request): ApiRequestConfig {
  return {
    headers: buildServerForwardHeaders(request),
    redirectOnUnauthorized: false
  };
}

/**
 * For anonymous public pages: forward only the host headers the API needs to
 * resolve the request, never the visitor's cookie or auth headers.
 */
export function publicServerApiConfig(request: Request): ApiRequestConfig {
  const headers: Record<string, string> = {};
  for (const name of ['host', 'x-forwarded-host', 'x-forwarded-proto']) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }
  // The end client, so the API charges this call to it (lib/ssrClient.ts).
  Object.assign(headers, ssrClientHeaders(request));
  return { headers, redirectOnUnauthorized: false };
}

function brandingDomain(request: Request): string {
  const forwardedHost = request.headers
    .get('x-forwarded-host')
    ?.split(',')[0]
    ?.trim();
  const host = forwardedHost
    || request.headers.get('host')
    || new URL(request.url).host;
  return host.split(':')[0] || '';
}

// The middleware calls loadPortalBranding on every '/' and auth-only-path
// visit for a signed-in customer to pick the flag-aware landing page — a
// hanging (not erroring) branding fetch there would otherwise block every
// such visit indefinitely. Bound only THIS function's own requests; other
// portalApi call sites built from buildServerApiConfig are unaffected.
const BRANDING_FETCH_TIMEOUT_MS = 3000;

// Session-aware branding lookup. A session cookie means we have an authenticated
// portal user, so pull their exact org's branding; otherwise fall back to the
// public-by-domain lookup keyed off the forwarded host (custom domain / shared
// domain). If an authenticated lookup 401s (expired/invalid session), retry via
// the public domain path rather than surfacing a broken page before the
// middleware's own redirect-to-login kicks in.
export async function loadPortalBranding(
  request: Request
): Promise<BrandingConfig> {
  return (await loadPortalBrandingWithStatus(request)).branding;
}

/**
 * Same lookup as `loadPortalBranding`, but also surfaces WHY a failed load
 * failed. The middleware's login-redirect guard needs `accountDisabled` to
 * send a disabled portal user to its own page (sweep 2026-09-08 G5-6)
 * instead of computing a landing path from defaulted branding as though this
 * were a generic outage.
 */
export interface PortalBrandingStatus {
  branding: BrandingConfig;
  accountDisabled: boolean;
  /** The authenticated branding call answered 401: the session cookie is not a live session. */
  sessionRejected: boolean;
}

export function loadPortalBrandingWithStatus(
  request: Request
): Promise<PortalBrandingStatus> {
  const cached = brandingByRequest.get(request);
  if (cached) return cached;
  const pending = fetchPortalBrandingWithStatus(request);
  brandingByRequest.set(request, pending);
  return pending;
}

/**
 * Per-request memo. The middleware now loads the branding/account status on
 * every protected page (#5320) and the layout that page renders loads branding
 * again — one HTTP request to the API per portal page view, not two. Keyed on
 * the Request instance Astro threads from middleware into page rendering and
 * held weakly, so it cannot outlive the request or leak one customer's branding
 * into another's. A key miss is only a missed optimisation, never a wrong
 * answer.
 */
const brandingByRequest = new WeakMap<
  Request,
  Promise<PortalBrandingStatus>
>();

async function fetchPortalBrandingWithStatus(
  request: Request
): Promise<PortalBrandingStatus> {
  const config: ApiRequestConfig = {
    ...buildServerApiConfig(request),
    timeoutMs: BRANDING_FETCH_TIMEOUT_MS
  };
  const domain = brandingDomain(request);
  const hasSessionCookie = hasPortalSessionCookie(request);
  let response = hasSessionCookie
    ? await portalApi.getBranding(config)
    : await portalApi.getBrandingByDomain(domain, config);

  // The API refused the session cookie itself (expired, revoked, or never a
  // session). Kept so the middleware can stop a protected page before it
  // makes its own API calls with the same cookie.
  const sessionRejected = hasSessionCookie && !response.data && response.statusCode === 401;
  if (!response.data && response.statusCode === 401) {
    response = await portalApi.getBrandingByDomain(domain, config);
  }

  // Computed from the FINAL response (after the 401 retry above), not the
  // first one — an expired session 401s, then the retried public-domain
  // lookup can itself come back as the account-disabled 403. Computing this
  // before the retry silently dropped that case (review finding on
  // qa/sweep-post-v0.110.0).
  const accountDisabled = isAccountDisabledResponse(response);

  // 404 is the documented shared-domain case (no custom domain → no row); the
  // account-disabled 403 is a deliberate refusal, not a failure to log; every
  // other outcome is a real failure that should leave a trace.
  if (!response.data && response.statusCode !== 404 && !accountDisabled) {
    console.error('[portal] branding load failed', { statusCode: response.statusCode, error: response.error });
  }
  return { branding: { ...defaultBranding, ...(response.data ?? {}) }, accountDisabled, sessionRejected };
}

/**
 * The signed-in customer, for the shell header's account line ("Acme Co ·
 * Signed in as Jane"). Per-request memo like branding; null without a session
 * cookie (no request made) and null on any failure — the header simply has
 * no left side then, it never breaks the page.
 */
const profileByRequest = new WeakMap<Request, Promise<Profile | null>>();

export function loadPortalProfile(request: Request): Promise<Profile | null> {
  const cached = profileByRequest.get(request);
  if (cached) return cached;
  const pending = fetchPortalProfile(request);
  profileByRequest.set(request, pending);
  return pending;
}

async function fetchPortalProfile(request: Request): Promise<Profile | null> {
  if (!hasPortalSessionCookie(request)) return null;
  try {
    const response = await portalApi.getProfile({
      ...buildServerApiConfig(request),
      timeoutMs: BRANDING_FETCH_TIMEOUT_MS
    });
    return response.data ?? null;
  } catch {
    return null;
  }
}
