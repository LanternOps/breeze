import type { LoginContext } from '@breeze/shared';

/**
 * Server-side login-context lookup for the auth shell (#13209).
 *
 * The branded left panel used to render the stock Breeze panel and swap in the
 * partner's branding only after a client-side fetch, so every load flashed the
 * stock panel. AuthShellBranded.astro now resolves the context here, before the
 * page is sent, and hands the branding to the island as a prop.
 *
 * This must never block or break the login page:
 *  - a short timeout, and `null` ("not resolved") on any failure, which makes
 *    the island fall back to the existing client-side lookup;
 *  - after an outage-shaped failure (timeout, network error, 5xx, 429, a body
 *    that is not a login context) the lookup is skipped for
 *    SSR_FAILURE_BACKOFF_MS, so a down or slow API does not cost every page
 *    load the full timeout. Any other 4xx (e.g. a slug the API's validator
 *    rejects) is about that one request: it neither backs off nor logs, so a
 *    visitor cannot switch SSR branding off for every partner with a bad URL.
 *
 * Transport: the internal compose hop (INTERNAL_API_URL, the same variable the
 * portal SSR uses; API_URL, the dev proxy target, as a fallback). It never
 * falls back to PUBLIC_API_URL: that would hairpin through the public edge.
 *
 * Rate limit: both API routes limit per client IP, and an SSR call arrives
 * from the web container's address. The visitor's address is deliberately NOT
 * forwarded: the web container is not a trusted proxy, so the API would ignore
 * the header, and the API's FORCE_HTTPS internal-hop exemption (#9700)
 * requires the request to carry no X-Forwarded-For / X-Real-IP at all.
 * Instead, the singleton answer (one per instance, `public, max-age=60`) is
 * cached here for the max-age the API sent, so /login costs the API about one
 * call a minute per web process. The slug answer is `no-store` by design and
 * is not cached, only coalesced while in flight; when the shared bucket is
 * spent the API answers 429 and the page falls back to the client lookup,
 * which uses the visitor's own bucket.
 */

// The slug route holds every answer to a 350 ms response floor in production,
// so this leaves room for the floor plus a loaded API.
export const SSR_LOGIN_CONTEXT_TIMEOUT_MS = 1500;
export const SSR_FAILURE_BACKOFF_MS = 30_000;
// Upper bound on how long a cached singleton answer is reused, whatever
// max-age the API sends.
export const MAX_CACHE_TTL_MS = 5 * 60_000;
const DEV_API_DEFAULT = 'http://localhost:3001';

type RouteKind = 'singleton' | 'slug';
type FetchOutcome = { context: LoginContext; ttlMs: number } | null;

let singletonCache: { context: LoginContext; expiresAt: number } | null = null;
let singletonInFlight: Promise<LoginContext | null> | null = null;
const slugInFlight = new Map<string, Promise<LoginContext | null>>();
const backoffUntil: Record<RouteKind, number> = { singleton: 0, slug: 0 };
let warnedNoBase = false;

/** The API base reachable from the web server, or null when none is configured. */
export function resolveServerApiBase(
  env: Record<string, string | undefined>,
  isDev: boolean
): string | null {
  const raw = env.INTERNAL_API_URL?.trim() || env.API_URL?.trim() || (isDev ? DEV_API_DEFAULT : '');
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return raw.replace(/\/+$/, '');
}

function cacheTtlMs(cacheControl: string | null): number {
  if (!cacheControl || /no-store|no-cache|private/i.test(cacheControl)) return 0;
  const match = /(?:^|[,\s])max-age=(\d+)/i.exec(cacheControl);
  if (!match?.[1]) return 0;
  return Math.min(Number(match[1]) * 1000, MAX_CACHE_TTL_MS);
}

function isLoginContextBody(body: unknown): body is Partial<LoginContext> {
  return typeof body === 'object' && body !== null && !Array.isArray(body) && 'branding' in body;
}

function failOutage(kind: RouteKind, path: string, reason: string, err?: unknown): null {
  backoffUntil[kind] = Date.now() + SSR_FAILURE_BACKOFF_MS;
  const message = `[login] SSR ${kind} login-context lookup (${path}) ${reason}; using the client lookup for ${SSR_FAILURE_BACKOFF_MS / 1000}s`;
  if (err === undefined) console.warn(message);
  else console.warn(message, err);
  return null;
}

async function fetchFromApi(kind: RouteKind, partnerSlug: string | undefined): Promise<FetchOutcome> {
  const base = resolveServerApiBase(process.env, Boolean(import.meta.env.DEV));
  if (!base) {
    if (!warnedNoBase) {
      warnedNoBase = true;
      console.warn('[login] INTERNAL_API_URL (or API_URL) is unset or not an http(s) URL; login branding is resolved in the browser only');
    }
    return null;
  }
  if (Date.now() < backoffUntil[kind]) return null;

  let path = kind === 'slug' ? '/api/v1/auth/login-context/partner/:slug' : '/api/v1/auth/login-context';
  try {
    path = partnerSlug
      ? `/api/v1/auth/login-context/partner/${encodeURIComponent(partnerSlug)}`
      : '/api/v1/auth/login-context';
    const res = await fetch(`${base}${path}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(SSR_LOGIN_CONTEXT_TIMEOUT_MS)
    });
    if (!res.ok) {
      if (res.status === 429 || res.status >= 500) return failOutage(kind, path, `answered ${res.status}`);
      return null;
    }
    const body: unknown = await res.json();
    if (!isLoginContextBody(body)) return failOutage(kind, path, 'answered 200 without a login context (wrong INTERNAL_API_URL?)');
    return {
      context: { branding: body.branding ?? null, partnerSso: body.partnerSso ?? null },
      ttlMs: cacheTtlMs(res.headers.get('cache-control'))
    };
  } catch (err) {
    return failOutage(kind, path, 'failed', err);
  }
}

/**
 * The login context for the auth shell, resolved on the server. `null` means
 * "not resolved": render without it and let the island look it up in the
 * browser. Never throws.
 */
export function loadLoginContextForSsr(partnerSlug?: string): Promise<LoginContext | null> {
  if (partnerSlug) {
    const existing = slugInFlight.get(partnerSlug);
    if (existing) return existing;
    const pending = fetchFromApi('slug', partnerSlug)
      .then((result) => result?.context ?? null)
      .finally(() => {
        slugInFlight.delete(partnerSlug);
      });
    slugInFlight.set(partnerSlug, pending);
    return pending;
  }

  if (singletonCache && Date.now() < singletonCache.expiresAt) return Promise.resolve(singletonCache.context);
  if (singletonInFlight) return singletonInFlight;

  singletonInFlight = fetchFromApi('singleton', undefined)
    .then((result) => {
      if (!result) return null;
      singletonCache = result.ttlMs > 0
        ? { context: result.context, expiresAt: Date.now() + result.ttlMs }
        : null;
      return result.context;
    })
    .finally(() => {
      singletonInFlight = null;
    });
  return singletonInFlight;
}
