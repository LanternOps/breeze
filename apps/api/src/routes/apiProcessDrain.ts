/**
 * The operator drain of one API process (#13656 W5c, #14262):
 *
 *   GET  /ops/api-process/drain   this process's drain status
 *   POST /ops/api-process/drain   {windowMs?}  withdraw /health/serving, then
 *                                 close this process's agent sockets, paced
 *   POST /ops/api-process/shed    {count, windowMs?}  close `count` of them,
 *                                 paced, and keep serving (a rebalance)
 *
 * Mounted by index.ts only with API slots configured. Deploy tooling calls it
 * inside the container it drains, on loopback:
 *   docker compose exec -T api-2 node dist/scripts/api-drain.cjs drain --wait
 *
 * Authentication. One credential, for one kind of caller: the deployment
 * secret BREEZE_API_DRAIN_TOKEN (at least 32 characters), as a bearer token,
 * compared in constant time, on a request whose TCP peer is this container's
 * loopback and that carries no forwarding header, so never a request the proxy
 * relayed. No user session, API key or tenant credential is read here, so no
 * tenant-scoped caller can drain. Anything else that is not loopback, and every
 * request while no token is set, gets the 404 of a route that is not there.
 * Every POST that reaches the token check writes an audit row (system actor,
 * org NULL): `api_process.drain` / `api_process.shed`, refused ones included.
 */
import { Hono, type Context, type Next } from 'hono';
import { z } from 'zod';
import { createAuditLogAsync } from '../services/auditService';
import {
  DEFAULT_DRAIN_WINDOW_MS,
  DrainRefusedError,
  getApiProcessDrain,
  installApiProcessDrain,
  MAX_DRAIN_WINDOW_MS,
  type ApiProcessDrain,
  type ApiProcessDrainDeps,
  type DrainableSocket,
  type DrainStatus,
} from '../services/apiProcessDrain';
import { recordDrainSocketClosed, recordDrainState } from '../services/apiProcessDrainMetrics';
import { safeEqual } from '../services/metricsScrapeAuth';
import { isLoopbackOperatorRequest, socketPeer } from '../services/loopbackOperator';

export const MIN_DRAIN_TOKEN_LENGTH = 32;
const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000';

export interface ApiProcessDrainRouteDeps {
  drain(): ApiProcessDrain | null;
  /** BREEZE_API_DRAIN_TOKEN, read per request. */
  token(): string | undefined;
  slot: string;
  instanceId: string;
}

const drainBody = z.object({
  windowMs: z.number().int().min(0).max(MAX_DRAIN_WINDOW_MS).optional(),
}).strict();

const shedBody = z.object({
  count: z.number().int().min(0).max(1_000_000),
  windowMs: z.number().int().min(0).max(MAX_DRAIN_WINDOW_MS).optional(),
}).strict();

function configuredToken(deps: ApiProcessDrainRouteDeps): string | null {
  const token = deps.token()?.trim();
  return token && token.length >= MIN_DRAIN_TOKEN_LENGTH ? token : null;
}

export function createApiProcessDrainRoutes(deps: ApiProcessDrainRouteDeps): Hono {
  const routes = new Hono();

  const audit = (c: Context, action: 'api_process.drain' | 'api_process.shed', result: 'success' | 'failure' | 'denied', details: Record<string, unknown>) => {
    createAuditLogAsync({
      orgId: null,
      actorType: 'system',
      actorId: SYSTEM_ACTOR_ID,
      action,
      resourceType: 'api_process',
      resourceId: deps.instanceId,
      resourceName: deps.slot,
      details: { slot: deps.slot, instanceId: deps.instanceId, credential: 'drain-token', ...details },
      ipAddress: socketPeer(c),
      userAgent: c.req.header('user-agent'),
      result,
    });
  };

  const actionOf = (c: Context) => (c.req.path.endsWith('/shed') ? 'api_process.shed' : 'api_process.drain');

  routes.use('*', async (c: Context, next: Next) => {
    const token = configuredToken(deps);
    if (!token || !isLoopbackOperatorRequest(c) || !deps.drain()) return c.notFound();
    if (!safeEqual(c.req.header('authorization') ?? '', `Bearer ${token}`)) {
      if (c.req.method === 'POST') audit(c, actionOf(c), 'denied', { reason: 'invalid_credential' });
      return c.json({ error: 'unauthorized' }, 401);
    }
    await next();
  });

  const respond = (c: Context, started: boolean, status: DrainStatus) =>
    c.json({ slot: deps.slot, instanceId: deps.instanceId, started, status }, started ? 202 : 200);

  const refused = (c: Context, action: 'api_process.drain' | 'api_process.shed', err: unknown, details: Record<string, unknown>) => {
    if (!(err instanceof DrainRefusedError)) {
      audit(c, action, 'failure', { ...details, reason: 'internal_error' });
      throw err;
    }
    audit(c, action, 'failure', { ...details, reason: err.code });
    return c.json({ error: err.code, message: err.message }, 409);
  };

  const invalid = (c: Context, action: 'api_process.drain' | 'api_process.shed', issues: z.ZodIssue[]) => {
    audit(c, action, 'failure', { reason: 'invalid_body' });
    return c.json({ error: 'invalid_body', issues }, 400);
  };

  routes.get('/drain', (c) => c.json({ slot: deps.slot, instanceId: deps.instanceId, status: deps.drain()!.status() }));

  routes.post('/drain', async (c) => {
    const parsed = drainBody.safeParse(await c.req.json().catch(() => undefined) ?? {});
    if (!parsed.success) return invalid(c, 'api_process.drain', parsed.error.issues);
    const windowMs = parsed.data.windowMs ?? DEFAULT_DRAIN_WINDOW_MS;
    try {
      const { started, status } = deps.drain()!.startDrain({ windowMs });
      audit(c, 'api_process.drain', 'success', { windowMs, started, sockets: status.sockets });
      return respond(c, started, status);
    } catch (err) {
      return refused(c, 'api_process.drain', err, { windowMs });
    }
  });

  routes.post('/shed', async (c) => {
    const parsed = shedBody.safeParse(await c.req.json().catch(() => undefined) ?? {});
    if (!parsed.success) return invalid(c, 'api_process.shed', parsed.error.issues);
    const { count } = parsed.data;
    const windowMs = parsed.data.windowMs ?? DEFAULT_DRAIN_WINDOW_MS;
    try {
      const { started, status } = deps.drain()!.startShed({ count, windowMs });
      audit(c, 'api_process.shed', 'success', { count, windowMs, started, sockets: status.sockets });
      return respond(c, started, status);
    } catch (err) {
      return refused(c, 'api_process.shed', err, { count, windowMs });
    }
  });

  return routes;
}

export interface ApiProcessDrainSetup {
  /** BREEZE_API_SLOTS of this deploy. */
  slots: string[];
  slot: string | null;
  instanceId: string;
  /** This process's agent sockets (routes/agentWs.ts listDrainableAgentSockets). */
  sockets(): Array<Omit<DrainableSocket, 'holdsSessions'>>;
  /** routes/agentMoveTeardown.ts holdsRemoteSessions. */
  holdsRemoteSessions(agentId: string): boolean;
  wsRatePerSec: number;
  pendingTeardown: ApiProcessDrainDeps['pendingTeardown'];
  token(): string | undefined;
}

/**
 * index.ts: the operator drain of this process, only with API slots configured.
 * With one process there is nowhere to send its agents, so this returns null,
 * installs nothing and mounts nothing: `/health/serving`, the routes and
 * shutdown are main's. Inert until asked: no timer, no Redis, no database.
 */
export function mountApiProcessDrain(app: Hono, setup: ApiProcessDrainSetup): ApiProcessDrain | null {
  if (setup.slots.length === 0) return null;
  const drain = installApiProcessDrain({
    sockets: () => setup.sockets().map((socket) => ({ ...socket, holdsSessions: setup.holdsRemoteSessions(socket.agentId) })),
    survivors: setup.slots.length - 1,
    wsRatePerSec: setup.wsRatePerSec,
    pendingTeardown: setup.pendingTeardown,
    onClosed: recordDrainSocketClosed,
    onStateChange: recordDrainState,
  });
  recordDrainState('idle');
  app.route('/ops/api-process', createApiProcessDrainRoutes({
    drain: getApiProcessDrain,
    token: setup.token,
    slot: setup.slot ?? 'unknown',
    instanceId: setup.instanceId,
  }));
  return drain;
}
