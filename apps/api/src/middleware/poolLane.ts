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

/**
 * Runs `run` (the rest of the middleware chain) on `lane`, in a fresh store.
 *
 * The store is settled when the RESPONSE finishes: on the Node response's
 * `close` (after the last byte of a stream, or when the client disconnects),
 * so `streamSSE`/`stream` handlers keep the interactive lane for the stream's
 * lifetime. Without a Node response (tests, app.request) it settles right
 * after `run` resolves. A settled interactive store is charged as background.
 */
export function withPoolLane<T>(
  c: Context,
  lane: PoolLane,
  run: () => Promise<T>,
  init?: PoolLaneInit,
): Promise<T> {
  return runWithPoolLane(lane, async () => {
    const store = getPoolLaneStore();
    const outgoing = nodeOutgoing(c);
    if (outgoing && outgoing.closed !== true) {
      outgoing.once('close', () => markPoolLaneSettled(store));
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
 * Pre-auth console routes (`/api/v1/auth/*`: login, refresh, MFA) are
 * interactive but UNAUTHENTICATED, which the gate sub-caps at half the
 * reserve, so console login still works while agents saturate the shared
 * lane and a credential-stuffing flood cannot take the whole reserve. An
 * auth middleware on an authenticated route under this prefix replaces the
 * store with a full interactive one.
 */
export function publicAuthPoolLane(): MiddlewareHandler {
  return async (c, next) => {
    if (!c.req.path.startsWith(PUBLIC_AUTH_PATH_PREFIX)) return next();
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
