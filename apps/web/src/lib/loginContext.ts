import type { LoginContext, LoginContextBranding, LoginContextPartnerSso } from '@breeze/shared';

export type { LoginContext, LoginContextBranding, LoginContextPartnerSso };

const EMPTY: LoginContext = { branding: null, partnerSso: null };

// Keyed by partner slug ('' = the singleton /login page) so the branded panel
// island and LoginPage share one request per page load. Holds an in-flight or
// SUCCESSFUL lookup only: a failed one is evicted when it settles (#13209), or
// a same-document sign-out back to /login would keep the stock panel until a
// hard reload.
const cache = new Map<string, Promise<LoginContext>>();

/**
 * Memoized: the branded panel island and LoginPage share one request.
 * `partnerSlug` selects the slug-scoped context behind /login/<partner-slug>
 * (#4017); omitted, it is the singleton context of the stock /login page.
 * A failed lookup resolves to the empty context (stock page) and is not
 * cached, so the next call asks again.
 */
export function getLoginContext(partnerSlug?: string): Promise<LoginContext> {
  const key = partnerSlug ?? '';
  const cached = cache.get(key);
  if (cached) return cached;

  const pending: Promise<LoginContext> = fetchLoginContext(partnerSlug).then(({ context, ok }) => {
    if (!ok && cache.get(key) === pending) cache.delete(key);
    return context;
  });
  cache.set(key, pending);
  return pending;
}

async function fetchLoginContext(partnerSlug?: string): Promise<{ context: LoginContext; ok: boolean }> {
  try {
    const apiHost = import.meta.env.PUBLIC_API_URL || '';
    const path = partnerSlug
      ? `/api/v1/auth/login-context/partner/${encodeURIComponent(partnerSlug)}`
      : '/api/v1/auth/login-context';
    // Same timeout rationale as checkCfAccessLoginEnabled (LoginPage.tsx):
    // a hung request must not stall the login page.
    const res = await fetch(`${apiHost}${path}`, {
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) {
      console.warn(`[login] login-context answered ${res.status}; falling back to stock branding`);
      return { context: EMPTY, ok: false };
    }
    const body = (await res.json()) as Partial<LoginContext>;
    return { context: { branding: body.branding ?? null, partnerSso: body.partnerSso ?? null }, ok: true };
  } catch (err) {
    // Fail open to stock Breeze branding — but leave a trace, or a
    // deployment-wide config/CORS regression silently disables the feature
    // fleet-wide with no signal.
    console.warn('[login] login-context fetch failed; falling back to stock branding', err);
    return { context: EMPTY, ok: false };
  }
}
