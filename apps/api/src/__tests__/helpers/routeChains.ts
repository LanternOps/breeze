/**
 * Resolves, for a mounted route, the handler chain production runs: compose
 * every router `index.ts` mounts on one app in mount order, then ask Hono's own
 * router which handlers match a request to the route, up to the route itself.
 *
 * Copied from `writeRoutePermissionGate.contract.test.ts` (which keeps its own
 * copy) for `featureMaturityRoutes.contract.test.ts`.
 */
import { Hono } from 'hono';
import { indexMounts, loadMountedRouter, type IndexMount } from './indexMounts';
import { registrationTag } from './routeRegistrationTracking';

// Hono wraps a sub-app's handlers when that sub-app has its own onError and
// keeps the original under this key (hono/utils/constants COMPOSED_HANDLER).
export const COMPOSED_HANDLER = '__COMPOSED_HANDLER';
export const SAMPLE_SEGMENTS = ['11111111-1111-4111-8111-111111111111', '1', 'probe'];

export type RouterRoute = Hono['routes'][number];
export type Handler = RouterRoute['handler'];
type MatchEntry = [[Handler, RouterRoute], unknown];

/** Hono path parameter, including a regex constraint and the optional marker. */
const PARAM_PATTERN = /:[A-Za-z_]\w*(?:\{[^}]*\})?\??/g;

/** The handler a route registered, beneath any wrapper Hono composed around it. */
export function unwrap(handler: Handler): Handler {
  let current = handler as Handler & Record<string, Handler | undefined>;
  while (current[COMPOSED_HANDLER]) current = current[COMPOSED_HANDLER] as typeof current;
  return current;
}

/**
 * One `.get(path, a, b, handler)` call registers one route entry per handler,
 * consecutively. A registration groups them back together: one per call.
 */
export interface Registration {
  key: string;
  method: string;
  path: string;
  entries: Set<RouterRoute>;
  last: RouterRoute;
  /** Index into the composed app's `routes` of the registration's first entry. */
  firstIndex: number;
}

/**
 * Group the entries of each endpoint registration call; `include` filters by method.
 *
 * With registration tracking in effect (`routeRegistrationTracking.ts`) the groups
 * are exact:
 *   - each `.get()`/`.post()`/.../`.all()`/`.on()` call is its own registration, so a
 *     second `.get('/x', h2)` after `.get('/x', gate, h1)` is checked on its own and
 *     is not credited with the first call's gate;
 *   - a terminal `.all(path, ...)` handler is an endpoint (method ALL) and is checked
 *     like any other route;
 *   - `.use()` entries (also method ALL in Hono) are middleware, never registrations.
 * An untracked entry falls back to grouping adjacent entries with the same method and
 * path, and to treating every ALL entry as middleware; the contract test asserts that
 * no entry is untracked.
 */
export function groupRegistrations(
  routes: RouterRoute[],
  include: (method: string) => boolean = () => true,
): Registration[] {
  const out: Registration[] = [];
  let open: Registration | undefined;
  const close = () => {
    if (!open) return;
    const tag = registrationTag(open.last);
    if (tag ? tag.kind === 'route' : open.method !== 'ALL') out.push(open);
    open = undefined;
  };
  routes.forEach((route, i) => {
    if (!include(route.method)) {
      close();
      return;
    }
    const previous = routes[i - 1];
    const tag = registrationTag(route);
    const previousTag = previous ? registrationTag(previous) : undefined;
    const sameCall = tag && previousTag ? tag.call === previousTag.call : !tag && !previousTag;
    if (open && previous === open.last && previous.method === route.method && previous.path === route.path && sameCall) {
      open.entries.add(route);
      open.last = route;
      return;
    }
    close();
    open = {
      key: `${route.method} ${route.path}`,
      method: route.method,
      path: route.path,
      entries: new Set([route]),
      last: route,
      firstIndex: i,
    };
  });
  close();
  return out;
}

/**
 * True for an entry that runs as middleware on every request it matches: a `.use()`
 * entry, or an untracked ALL entry. An entry of an `.all()` call is an endpoint's,
 * not shared middleware.
 */
function isSharedMiddleware(route: RouterRoute): boolean {
  if (route.method !== 'ALL') return false;
  const tag = registrationTag(route);
  return !tag || tag.kind === 'use';
}

/**
 * Handlers that run before the endpoint responds: middleware (`.use()` entries)
 * matching the path, plus the registration's own handlers — never another
 * registration's handlers (another `.get()` or `.all()` call on the same path
 * included), so a handler of a different registration that happens to match the
 * sample path is not credited. Null if no sample path reaches the endpoint.
 */
export function resolveChain(app: Hono, registration: Pick<Registration, 'entries' | 'last'>): Handler[] | null {
  const endpoint = registration.last;
  for (const sample of SAMPLE_SEGMENTS) {
    const path = endpoint.path.replace(PARAM_PATTERN, sample).replace(/\*/g, 'probe') || '/';
    const [matches] = app.router.match(endpoint.method, path) as unknown as [MatchEntry[]];
    const index = matches.findIndex(([[, route]]) => route === endpoint);
    if (index < 0) continue;
    return matches
      .slice(0, index + 1)
      .filter(([[, route]]) => isSharedMiddleware(route) || registration.entries.has(route))
      .map(([[handler]]) => handler);
  }
  return null;
}

/** Every `/:param` segment (any name, regex or optional marker) written as `/:p`. */
export function normaliseRoutePath(path: string): string {
  return path.replace(PARAM_PATTERN, ':p');
}

export interface ComposedIndexApp {
  app: Hono;
  /** The index.ts mount that contributed each entry of `app.routes` (same index). */
  routeMounts: IndexMount[];
}

/**
 * Compose exactly as index.ts does: api routers under /api/v1, the rest at the
 * root, in mount order. Hono copies routes at .route() time, so `api` is fully
 * populated before it is mounted.
 */
export async function composeIndexApp(): Promise<ComposedIndexApp> {
  const api = new Hono();
  const app = new Hono();
  const apiRouteMounts: IndexMount[] = [];
  const routeMounts: IndexMount[] = [];
  for (const mount of indexMounts.filter((m) => m.owner === 'api')) {
    api.route(mount.path, await loadMountedRouter(mount.expression, { allowUpgradeWebSocketFactories: true }));
    while (apiRouteMounts.length < api.routes.length) apiRouteMounts.push(mount);
  }
  for (const mount of indexMounts.filter((m) => m.owner === 'app')) {
    const before = app.routes.length;
    const router = mount.expression === 'api'
      ? api
      : await loadMountedRouter(mount.expression, { allowUpgradeWebSocketFactories: true });
    app.route(mount.path, router);
    for (let i = before; i < app.routes.length; i += 1) {
      routeMounts.push(mount.expression === 'api' ? apiRouteMounts[i - before]! : mount);
    }
  }
  return { app, routeMounts };
}
