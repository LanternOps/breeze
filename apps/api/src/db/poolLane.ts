// apps/api/src/db/poolLane.ts
/**
 * Pool lanes (#8840 PR-A): which lane a DB permit is charged to.
 *
 * The request pool's permit gate (`./poolAdmission.ts`) holds back an
 * INTERACTIVE RESERVE that agent ingest and background work can never take, so
 * the web console keeps working while agents saturate the pool. This module
 * carries the lane of the work that is running, in an AsyncLocalStorage store
 * set by the authenticating middleware (`middleware/poolLane.ts`):
 *
 *   interactive  a user, API key, OAuth bearer, partner API, MCP principal,
 *                Office add-in technician, client AI or portal user — set by
 *                the auth middlewares; `/api/v1/auth/*` (login, refresh, MFA)
 *                is interactive but UNAUTHENTICATED, which the gate sub-caps
 *   agent        `agentAuthMiddleware` and the agent WebSocket handlers
 *   background   everything else: no store at all. Timers, BullMQ workers,
 *                webhooks, helper auth, unauthenticated non-auth routes.
 *
 * FAIL-SAFE DIRECTION. A path nobody marked has no store and is charged as
 * background, so it can never take the reserve.
 *
 * SETTLED. Work that outlives its user request has no claim on the reserve: a
 * store with `lane: 'interactive'` and `settled: true` is charged as
 * background. The middleware settles the store when the RESPONSE finishes
 * (the Node response's `close`), so a streaming handler keeps the interactive
 * lane for the stream's lifetime. Accepted race: fire-and-forget work that
 * ACQUIRES while its request is still in flight (e.g. `void writeAuditEvent()`)
 * is charged interactive. That is bounded by the request's lifetime and by the
 * gate's normal caps. An agent store keeps its lane (and, from PR-B, its tenant)
 * after it settles, so detached agent work still counts as agent.
 *
 * Leaf module: imports only node:async_hooks.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export type PoolLane = 'interactive' | 'agent' | 'background';

export const POOL_LANES: readonly PoolLane[] = ['interactive', 'agent', 'background'];

export interface PoolLaneStore {
  readonly lane: PoolLane;
  /** Agent lane only; set after the token MATCH succeeds (used from #8840 PR-B). */
  tenantKey: string | null;
  /** Set when the response has finished (including streams). */
  settled: boolean;
  /** Interactive but pre-auth (login/refresh/MFA): the gate sub-caps these. */
  unauthenticated: boolean;
}

export interface PoolLaneInit {
  tenantKey?: string | null;
  unauthenticated?: boolean;
}

const poolLaneStorage = new AsyncLocalStorage<PoolLaneStore>();

/** Runs `fn` with a FRESH lane store: nothing is shared with an enclosing store. */
export function runWithPoolLane<T>(lane: PoolLane, fn: () => T, init: PoolLaneInit = {}): T {
  const store: PoolLaneStore = {
    lane,
    tenantKey: init.tenantKey ?? null,
    settled: false,
    unauthenticated: lane === 'interactive' && init.unauthenticated === true,
  };
  return poolLaneStorage.run(store, fn);
}

export function getPoolLaneStore(): PoolLaneStore | undefined {
  return poolLaneStorage.getStore();
}

/**
 * Settles `store` (default: the current one). The middleware passes the store
 * it captured, because the response `close` event fires outside the ALS scope.
 */
export function markPoolLaneSettled(store: PoolLaneStore | undefined = poolLaneStorage.getStore()): void {
  if (store) store.settled = true;
}

/** The lane a new top-level acquisition is charged to. */
export function effectivePoolLane(store: PoolLaneStore | undefined): PoolLane {
  if (!store) return 'background';
  if (store.lane === 'interactive' && store.settled) return 'background';
  return store.lane;
}
