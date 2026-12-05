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
 * consecutively. A registration groups them back together.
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

/** Group consecutive entries of one `.method(path, ...)` call; `include` filters by method. */
export function groupRegistrations(
  routes: RouterRoute[],
  include: (method: string) => boolean = (method) => method !== 'ALL',
): Registration[] {
  const out: Registration[] = [];
  routes.forEach((route, i) => {
    if (!include(route.method)) return;
    const previous = routes[i - 1];
    const current = out.at(-1);
    if (current && previous === current.last && previous.method === route.method && previous.path === route.path) {
      current.entries.add(route);
      current.last = route;
    } else {
      out.push({
        key: `${route.method} ${route.path}`,
        method: route.method,
        path: route.path,
        entries: new Set([route]),
        last: route,
        firstIndex: i,
      });
    }
  });
  return out;
}

/**
 * Handlers that run before the endpoint responds: middleware (`.use()`, i.e.
 * ALL entries) matching the path, plus the registration's own handlers —
 * never another endpoint's handlers, so a handler on a different route that
 * happens to match the sample path is not credited. Null if no sample path
 * reaches the endpoint.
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
      .filter(([[, route]]) => route.method === 'ALL' || registration.entries.has(route))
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
