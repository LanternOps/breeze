/**
 * The operator drain of one API process (#13656 W5c, #14262):
 *
 *   GET  /ops/api-process/drain   this process's drain status
 *   POST /ops/api-process/drain   {windowMs?, force?, ignoreLoad?, maxHoldMs?}
 *                                 withdraw /health/serving, then close this
 *                                 process's agent sockets, paced, and held
 *                                 while the processes taking them shed load
 *                                 (#14773). 409 `last_serving_process` while
 *                                 no other live process serves,
 *                                 `serving_state_unknown` when Redis cannot
 *                                 say, `survivors_overloaded` /
 *                                 `survivor_load_unknown` while a survivor
 *                                 sheds or publishes no level; `ignoreLoad`
 *                                 overrides only the last two, `force` all
 *                                 of them (a full stop).
 *   POST /ops/api-process/cancel  stop a drain (finished or not) or a shed;
 *                                 the process serves again. Idempotent.
 *   POST /ops/api-process/shed    {count, windowMs?, maxHoldMs?}  close `count` of them,
 *                                 paced, and keep serving (a rebalance)
 *
 * A body that is not a JSON object is a 400, never a default drain. No body
 * at all is `{}`.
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
 * org NULL): `api_process.drain` (with `force`, `ignoreLoad`, `maxHoldMs` and the serving peers),
 * `api_process.drain_cancel` and `api_process.shed`, refused ones included.
 * A drain or shed that stops by itself at its hold bound writes
 * `api_process.drain_stopped` or `api_process.shed_stopped` (#14833).
 * The token is never logged or audited.
 */
import { Hono, type Context, type Next } from 'hono';
import { z } from 'zod';
import { createAuditLogAsync } from '../services/auditService';
import {
  DEFAULT_DRAIN_WINDOW_MS,
  DrainRefusedError,
  clampMaxHoldMs,
  getApiProcessDrain,
  installApiProcessDrain,
  MAX_DRAIN_WINDOW_MS,
  type ApiProcessDrain,
  type ApiProcessDrainDeps,
  type DrainableSocket,
  type DrainStatus,
  type DrainStop,
} from '../services/apiProcessDrain';
import { recordDrainHeld, recordDrainHold, recordDrainHoldLimit, recordDrainSocketClosed, recordDrainState } from '../services/apiProcessDrainMetrics';
import { MAX_MAX_HOLD_MS, MIN_MAX_HOLD_MS } from '../services/apiProcessDrainPacing';
import { setAdmissionLevelListener } from '../services/admission/admissionRuntime';
import { safeEqual } from '../services/metricsScrapeAuth';
import { isLoopbackOperatorRequest, socketPeer } from '../services/loopbackOperator';
import {
  claimDrainWhileOthersServe, publishLoadState, publishServingState, readPeerLoads, setLoadStateSource, setServingStateSource,
} from '../services/instanceRegistry';
import type { ServingStatus } from './servingProbe';

export const MIN_DRAIN_TOKEN_LENGTH = 32;
const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000';

export interface ApiProcessDrainRouteDeps {
  drain(): ApiProcessDrain | null;
  /** BREEZE_API_DRAIN_TOKEN, read per request. */
  token(): string | undefined;
  slot: string;
  instanceId: string;
}

const maxHoldMs = z.number().int().min(MIN_MAX_HOLD_MS).max(MAX_MAX_HOLD_MS).optional();

const drainBody = z.object({
  windowMs: z.number().int().min(0).max(MAX_DRAIN_WINDOW_MS).optional(),
  force: z.boolean().optional(),
  ignoreLoad: z.boolean().optional(),
  maxHoldMs,
}).strict();

const cancelBody = z.object({}).strict();

type OperatorAction = 'api_process.drain' | 'api_process.drain_cancel' | 'api_process.shed';

/** No body is `{}`; anything that does not parse as JSON is `undefined` (a 400). */
async function readJsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const shedBody = z.object({
  count: z.number().int().min(0).max(1_000_000),
  windowMs: z.number().int().min(0).max(MAX_DRAIN_WINDOW_MS).optional(),
  maxHoldMs,
}).strict();

function configuredToken(deps: ApiProcessDrainRouteDeps): string | null {
  const token = deps.token()?.trim();
  return token && token.length >= MIN_DRAIN_TOKEN_LENGTH ? token : null;
}

/**
 * The audit row of a drain or shed that stopped by itself (#14833). No request
 * stopped it, so it has no address. Called inside a drain tick: it must not
 * throw into it, or the drain would not return to serving.
 */
export function auditDrainStop(process: { slot: string; instanceId: string }, stop: DrainStop): void {
  try {
    createAuditLogAsync({
      orgId: null,
      actorType: 'system',
      actorId: SYSTEM_ACTOR_ID,
      action: `api_process.${stop.mode}_stopped`,
      resourceType: 'api_process',
      resourceId: process.instanceId,
      resourceName: process.slot,
      details: { ...process, ...stop },
      result: 'failure',
    });
  } catch (err) {
    console.error('[apiDrain] the stop could not be written to the audit log:', err);
  }
}

export function createApiProcessDrainRoutes(deps: ApiProcessDrainRouteDeps): Hono {
  const routes = new Hono();

  const audit = (c: Context, action: OperatorAction, result: 'success' | 'failure' | 'denied', details: Record<string, unknown>) => {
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

  const actionOf = (c: Context): OperatorAction => {
    if (c.req.path.endsWith('/shed')) return 'api_process.shed';
    if (c.req.path.endsWith('/cancel')) return 'api_process.drain_cancel';
    return 'api_process.drain';
  };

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

  const refused = (c: Context, action: OperatorAction, err: unknown, details: Record<string, unknown>) => {
    if (!(err instanceof DrainRefusedError)) {
      audit(c, action, 'failure', { ...details, reason: 'internal_error' });
      throw err;
    }
    audit(c, action, 'failure', { ...details, reason: err.code });
    return c.json({ error: err.code, message: err.message }, 409);
  };

  const invalid = (c: Context, action: OperatorAction, issues: z.ZodIssue[]) => {
    audit(c, action, 'failure', { reason: 'invalid_body' });
    return c.json({ error: 'invalid_body', issues }, 400);
  };

  routes.get('/drain', (c) => c.json({ slot: deps.slot, instanceId: deps.instanceId, status: deps.drain()!.status() }));

  routes.post('/drain', async (c) => {
    const parsed = drainBody.safeParse(await readJsonBody(c));
    if (!parsed.success) return invalid(c, 'api_process.drain', parsed.error.issues);
    const windowMs = parsed.data.windowMs ?? DEFAULT_DRAIN_WINDOW_MS;
    const force = parsed.data.force === true;
    const ignoreLoad = parsed.data.ignoreLoad === true;
    const holdMs = clampMaxHoldMs(parsed.data.maxHoldMs);
    try {
      const { started, status, servingPeers } = await deps.drain()!.startDrain({ windowMs, force, ignoreLoad, maxHoldMs: holdMs });
      audit(c, 'api_process.drain', 'success', {
        windowMs, force, ignoreLoad, maxHoldMs: holdMs, started, sockets: status.sockets,
        ...(servingPeers === undefined ? {} : { servingPeers }),
      });
      return c.json({
        slot: deps.slot, instanceId: deps.instanceId, started, force, ignoreLoad,
        ...(servingPeers === undefined ? {} : { servingPeers }),
        status,
      }, started ? 202 : 200);
    } catch (err) {
      return refused(c, 'api_process.drain', err, { windowMs, force, ignoreLoad, maxHoldMs: holdMs });
    }
  });

  routes.post('/cancel', async (c) => {
    const parsed = cancelBody.safeParse(await readJsonBody(c));
    if (!parsed.success) return invalid(c, 'api_process.drain_cancel', parsed.error.issues);
    try {
      const { cancelled, from, status } = await deps.drain()!.cancel();
      audit(c, 'api_process.drain_cancel', 'success', { cancelled, from, sockets: status.sockets });
      return c.json({ slot: deps.slot, instanceId: deps.instanceId, cancelled, from, status });
    } catch (err) {
      return refused(c, 'api_process.drain_cancel', err, {});
    }
  });

  routes.post('/shed', async (c) => {
    const parsed = shedBody.safeParse(await readJsonBody(c));
    if (!parsed.success) return invalid(c, 'api_process.shed', parsed.error.issues);
    const { count } = parsed.data;
    const windowMs = parsed.data.windowMs ?? DEFAULT_DRAIN_WINDOW_MS;
    const holdMs = clampMaxHoldMs(parsed.data.maxHoldMs);
    try {
      const { started, status } = deps.drain()!.startShed({ count, windowMs, maxHoldMs: holdMs });
      audit(c, 'api_process.shed', 'success', { count, windowMs, maxHoldMs: holdMs, started, sockets: status.sockets });
      return respond(c, started, status);
    } catch (err) {
      return refused(c, 'api_process.shed', err, { count, windowMs, maxHoldMs: holdMs });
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
  /** What `/health/serving` answers now (routes/servingProbe.ts), published to the live-instance registry. */
  servingStatus(): ServingStatus;
  /**
   * The admission level this process refuses work at now (0 outside `enforce`
   * mode); `null` before admission control starts (services/admission/admissionRuntime.ts currentRefusingLevel).
   */
  admissionLevel(): number | null;
}

/**
 * index.ts: the operator drain of this process, only with API slots configured.
 * With one process there is nowhere to send its agents, so this returns null,
 * installs nothing, mounts nothing and publishes no serving state or level:
 * `/health/serving`, the routes, the registry, admission and shutdown are
 * main's. Inert until asked: no timer and no database; its only Redis use is
 * the serving status the registry refresh already carries and this process's
 * admission level (its own expiring key, on the refresh and on every level
 * change, #14773), which the drains of the other processes pace on.
 */
export function mountApiProcessDrain(app: Hono, setup: ApiProcessDrainSetup): ApiProcessDrain | null {
  if (setup.slots.length === 0) return null;
  const slot = setup.slot ?? 'unknown';
  const drain = installApiProcessDrain({
    sockets: () => setup.sockets().map((socket) => ({ ...socket, holdsSessions: setup.holdsRemoteSessions(socket.agentId) })),
    survivors: setup.slots.length - 1,
    wsRatePerSec: setup.wsRatePerSec,
    pendingTeardown: setup.pendingTeardown,
    servingRegistry: { claimDrain: claimDrainWhileOthersServe, publish: publishServingState },
    takers: { read: readPeerLoads, ownLevel: setup.admissionLevel },
    onClosed: recordDrainSocketClosed,
    onStateChange: recordDrainState,
    onHold: recordDrainHold,
    onHeld: recordDrainHeld,
    onHoldLimit: (stop) => {
      recordDrainHoldLimit(stop.mode);
      auditDrainStop({ slot, instanceId: setup.instanceId }, stop);
    },
  });
  setServingStateSource(() => ({ generation: drain.servingGeneration(), status: setup.servingStatus() }));
  setLoadStateSource(setup.admissionLevel);
  // A level change reaches the other processes' drains now, not at the next refresh.
  setAdmissionLevelListener(() => {
    void publishLoadState().catch((err: unknown) => {
      console.warn('[instanceRegistry] publishing the admission level failed; the previous record stands until the next refresh replaces it or it expires (at most 15 s):', err instanceof Error ? err.message : err);
    });
  });
  recordDrainState('idle');
  app.route('/ops/api-process', createApiProcessDrainRoutes({
    drain: getApiProcessDrain,
    token: setup.token,
    slot,
    instanceId: setup.instanceId,
  }));
  return drain;
}
