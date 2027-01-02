// apps/api/src/middleware/poolLane.ts
/**
 * #8840 PR-A: the auth middlewares put each request on a pool lane, so the
 * permit gate (db/poolAdmission.ts) can keep an interactive reserve that agent
 * ingest never takes. See db/poolLane.ts for the lanes and the settled rule.
 */
import type { Context, MiddlewareHandler } from 'hono';
import {
  getPoolLaneStore,
  markPoolLaneSettled,
  runWithPoolLane,
  type PoolLane,
  type PoolLaneInit,
  type PoolLaneStore,
} from '../db/poolLane';

/** The Node response under @hono/node-server (`c.env.outgoing`); absent under app.request(). */
interface NodeOutgoing {
  once(event: 'close', listener: () => void): unknown;
  readonly closed?: boolean;
}

function nodeOutgoing(c: Context): NodeOutgoing | undefined {
  const outgoing = (c.env as { outgoing?: unknown } | undefined)?.outgoing as NodeOutgoing | undefined;
  return outgoing && typeof outgoing.once === 'function' ? outgoing : undefined;
}

/** The response each store settles with (undefined: no Node response). */
const storeResponse = new WeakMap<PoolLaneStore, NodeOutgoing | undefined>();

/** The active store, if `lane` and `init` would only create an equal one for the same response. */
function reusableStore(
  outgoing: NodeOutgoing | undefined,
  lane: PoolLane,
  init: PoolLaneInit | undefined,
): PoolLaneStore | undefined {
  const store = getPoolLaneStore();
  if (!store || store.settled || store.lane !== lane) return undefined;
  if (store.unauthenticated !== (lane === 'interactive' && init?.unauthenticated === true)) return undefined;
  if (store.tenantKey !== (init?.tenantKey ?? null)) return undefined;
  return storeResponse.has(store) && storeResponse.get(store) === outgoing ? store : undefined;
}

/**
 * Runs `run` (the rest of the middleware chain) on `lane`, in a fresh store, or
 * in the active one when it already is this request's store for the same lane:
 * some routers mount their auth middleware many times over, and each fresh store
 * would add another `close` listener to the response.
 *
 * The store is settled when the RESPONSE finishes: on the Node response's
 * `close` (after the last byte of a stream, or when the client disconnects),
 * so `streamSSE`/`stream` handlers keep the interactive lane for the stream's
 * lifetime. On a response that is already closed it is settled before `run`
 * starts. Without a Node response (tests, app.request) it settles right
 * after `run` resolves. A settled interactive store is charged as background.
 */
export function withPoolLane<T>(
  c: Context,
  lane: PoolLane,
  run: () => Promise<T>,
  init?: PoolLaneInit,
): Promise<T> {
  const outgoing = nodeOutgoing(c);
  if (reusableStore(outgoing, lane, init)) return run();
  return runWithPoolLane(lane, async () => {
    const store = getPoolLaneStore()!;
    storeResponse.set(store, outgoing);
    if (outgoing) {
      // Already closed (the client went away during earlier middleware): `close`
      // will not fire again, and what starts now has no claim on the reserve.
      if (outgoing.closed === true) markPoolLaneSettled(store);
      else outgoing.once('close', () => markPoolLaneSettled(store));
      return run();
    }
    try {
      return await run();
    } finally {
      markPoolLaneSettled(store);
    }
  }, init);
}

export const PUBLIC_AUTH_PATH_PREFIX = '/api/v1/auth/';

/**
 * Sign-in routes outside that prefix, as `METHOD` + full Hono path. Exact on
 * purpose: their routers also serve authenticated routes (which get the full
 * lane from their auth middleware) and public ones nobody signs in through.
 * `/sso/exchange` is the last step of the callback: without it the browser holds
 * a code and no session. Never add an agent or webhook route here: anyone can
 * reach this lane. `poolLaneCoverage.test.ts` checks each entry against its router.
 */
export const PUBLIC_SIGN_IN_ROUTES: ReadonlyArray<{ method: 'GET' | 'POST'; path: string }> = [
  { method: 'GET', path: '/api/v1/sso/login/partner/:partnerId' },
  { method: 'GET', path: '/api/v1/sso/login/:orgId' },
  { method: 'GET', path: '/api/v1/sso/callback' },
  { method: 'GET', path: '/api/v1/sso/callback/:providerId' },
  { method: 'POST', path: '/api/v1/sso/exchange' },
  { method: 'POST', path: '/api/v1/portal/auth/login' },
];

const SIGN_IN_MATCHERS = PUBLIC_SIGN_IN_ROUTES.map(({ method, path }) => ({
  method,
  pattern: new RegExp(`^${path.replace(/:\w+/g, '[^/]+')}$`),
}));

function isPublicSignInRequest(method: string, path: string): boolean {
  return path.startsWith(PUBLIC_AUTH_PATH_PREFIX)
    || SIGN_IN_MATCHERS.some((route) => route.method === method && route.pattern.test(path));
}

/**
 * Pre-auth sign-in routes (`/api/v1/auth/*`: login, refresh, MFA; and
 * PUBLIC_SIGN_IN_ROUTES: public SSO, portal login) are
 * interactive but UNAUTHENTICATED, which the gate sub-caps at half the
 * reserve, so sign-in still works while agents saturate the shared
 * lane and a credential-stuffing flood cannot take the whole reserve. An
 * auth middleware on an authenticated route under this prefix replaces the
 * store with a full interactive one.
 */
export function publicAuthPoolLane(): MiddlewareHandler {
  return async (c, next) => {
    if (!isPublicSignInRequest(c.req.method, c.req.path)) return next();
    return withPoolLane(c, 'interactive', () => next(), { unauthenticated: true });
  };
}

/**
 * Every exported auth middleware and its lane. `poolLaneCoverage.test.ts`
 * fails when an exported `*Auth*` middleware in `middleware/` or
 * `routes/portal/auth.ts` is missing here, or when a mapped interactive/agent
 * middleware does not call `withPoolLane(c, '<lane>', ...)` in its body.
 */
export const POOL_LANE_BY_AUTH_MIDDLEWARE: Readonly<Record<string, PoolLane>> = Object.freeze({
  authMiddleware: 'interactive',
  apiKeyAuthMiddleware: 'interactive',
  partnerApiAuthMiddleware: 'interactive',
  bearerTokenAuthMiddleware: 'interactive',
  partnerServicePrincipalMcpAuthMiddleware: 'interactive',
  officeAddinTechAuthMiddleware: 'interactive',
  clientAiAuthMiddleware: 'interactive',
  portalAuthMiddleware: 'interactive',
  agentAuthMiddleware: 'agent',
  // Device-originated like agents, but not an agent credential and outside the
  // (PR-B) tenant ceiling: no store, so the shared lane as background.
  helperAuth: 'background',
});
