/**
 * The OAuth provider's endpoint paths, and the one spelling of each that the
 * API serves.
 *
 * The provider's router matches a path without regard to ASCII letter case
 * and, when nothing matches, retries it once without a trailing slash. So
 * `/oauth/Token` and `/oauth/token/` reach the token endpoint just like
 * `/oauth/token`. The route middleware in routes/oauth.ts picks limits, body
 * checks and pre-handlers by exact path, so every request the provider is
 * handed must use the exact path the middleware compares against. Any other
 * spelling of a provider path is answered 404 before the provider sees it
 * (discovery documents and the provider's own redirects only ever name the
 * exact paths).
 */

export const OIDC_PROVIDER_ROUTES = {
  authorization: '/oauth/auth',
  backchannel_authentication: '/oauth/backchannel',
  code_verification: '/oauth/device',
  device_authorization: '/oauth/device/auth',
  end_session: '/oauth/session/end',
  introspection: '/oauth/token/introspection',
  jwks: '/oauth/jwks',
  pushed_authorization_request: '/oauth/par',
  registration: '/oauth/reg',
  revocation: '/oauth/token/revocation',
  token: '/oauth/token',
  userinfo: '/oauth/me',
} as const;

/** One path segment of a route: a fixed lower-case word, or a value (`null`). */
type RouteSegments = ReadonlyArray<string | null>;

function toSegments(path: string): RouteSegments {
  return path.split('/').map((segment) => (segment.startsWith(':') ? null : segment));
}

// Every path the provider registers under these routes (lib/helpers/
// initialize_app.js): the routes themselves plus the sub-paths it derives
// from them. Paths without a value segment are matched first, as the
// provider's router does.
const STATIC_ROUTES: RouteSegments[] = [
  ...Object.values(OIDC_PROVIDER_ROUTES),
  `${OIDC_PROVIDER_ROUTES.end_session}/confirm`,
  `${OIDC_PROVIDER_ROUTES.end_session}/success`,
].map(toSegments);

const VALUE_ROUTES: RouteSegments[] = [
  `${OIDC_PROVIDER_ROUTES.authorization}/:uid`,
  `${OIDC_PROVIDER_ROUTES.registration}/:clientId`,
  `${OIDC_PROVIDER_ROUTES.code_verification}/:uid`,
].map(toSegments);

const asciiLower = (value: string) => value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());

/** `exact` is false when the match relied on letter case. */
function matchRoute(parts: string[], routes: RouteSegments[]): { exact: boolean } | null {
  for (const route of routes) {
    if (route.length !== parts.length) continue;
    let matched = true;
    let exact = true;
    for (let i = 0; i < route.length; i += 1) {
      const fixed = route[i];
      const part = parts[i]!;
      if (fixed === null) {
        if (!part) { matched = false; break; }
      } else if (asciiLower(part) !== fixed) {
        matched = false;
        break;
      } else if (part !== fixed) {
        exact = false;
      }
    }
    if (matched) return { exact };
  }
  return null;
}

function lookup(path: string): { exact: boolean } | null {
  const parts = path.split('/');
  return matchRoute(parts, STATIC_ROUTES) ?? matchRoute(parts, VALUE_ROUTES);
}

/**
 * True when the provider would answer `path` as one of its endpoints although
 * `path` is not that endpoint's exact spelling (other letter case, or a
 * trailing slash).
 */
export function isOtherSpellingOfProviderPath(path: string): boolean {
  const direct = lookup(path);
  if (direct) return !direct.exact;
  if (path.length > 1 && path.endsWith('/')) return lookup(path.slice(0, -1)) !== null;
  return false;
}

// The provider reads the path the way Node's legacy URL parser does whenever
// the request target holds a fragment marker, a backslash, white space or a
// non-ASCII character (backslashes become slashes, surrounding white space is
// trimmed), so such a target may name an endpoint in a form the exact
// comparison cannot see. None of these appear in a real endpoint path.
const PLAIN_PATH = /^\/[\x21-\x7e]*$/;

/**
 * Whether a request may be handed to the provider. `rawTarget` is the request
 * target as received (what the provider parses); `routedPath` is the decoded
 * path the route middleware compares against. Both must be the exact spelling
 * of whatever provider endpoint they name.
 */
export function isServableProviderRequest(rawTarget: string | undefined, routedPath: string): boolean {
  if (rawTarget !== undefined) {
    const queryAt = rawTarget.indexOf('?');
    const rawPath = queryAt === -1 ? rawTarget : rawTarget.slice(0, queryAt);
    if (!PLAIN_PATH.test(rawPath) || rawPath.includes('#') || rawPath.includes('\\')) return false;
    if (isOtherSpellingOfProviderPath(rawPath)) return false;
  }
  return !isOtherSpellingOfProviderPath(routedPath);
}
