// apps/api/src/db/poolAdmission.ts
/**
 * Request-pool admission (#8143), running inside #8229's acquire budget.
 *
 * WHY A GATE IN FRONT OF postgres.js. The driver queues a `begin()` that finds
 * no free connection, and nothing reachable through drizzle can take it back
 * out. #8229 refuses a connection handed over after the acquire budget, but the
 * refused request still spent that connection on BEGIN + ROLLBACK, queued ahead
 * of live work. This gate keeps the queue in OUR hands: when the acquire budget
 * expires, `acquisition.signal` aborts and the waiter leaves here, before the
 * driver ever sees it. The gate owns no timer: the single acquire clock (and
 * knob, DB_POOL_ACQUIRE_TIMEOUT_MS) is #8229's.
 *
 * WHAT A PERMIT IS. One per outermost DB context, DB_POOL_MAX of them. NOT a
 * connection count: bare-pool queries are never reserved (the driver pipelines
 * them) and are not gated. Every series derived from this says "permits".
 *
 * WHEN A PERMIT RETURNS. When the underlying transaction promise settles, never
 * when the caller is answered. An abandoned transaction keeps its permit until
 * it rolls back or its connection is closed by the wedged-backend reclaimer, so
 * the gate never admits more transactions than the driver has connections.
 *
 * NESTED RESERVE. A request that holds a permit and opens a second context
 * (`runOutsideDbContext(() => withSystemDbAccessContext(...))`, the #1105
 * escalation) is NESTED. Top-level acquirers are capped at
 * `permits - nestedReserve` and nested waiters are served first (with one
 * exception, the streak limit under "Drain order"), so a depth-1 escalation
 * always finds a permit instead of waiting on its own parent.
 *
 * LANES (#8840 PR-A). Each permit is charged to a lane (`./poolLane.ts`):
 * `interactive` (console, API keys, portal...), `agent` or `background`. With
 * P permits, N nested reserve and R interactive reserve, S = P - N - R is the
 * SHARED capacity that agent and background work divide:
 *
 *   top-level, any lane          inUse < P  and  topInUse < P - N
 *     interactive                  nothing more (work-conserving: it may use
 *                                  idle shared capacity)
 *     agent/background             and  sharedInUse < S
 *   nested, interactive parent   inUse < P            (the W04 rule)
 *   nested, shared parent        inUse < P  and  sharedInUse < S + N
 *
 * `topInUse` counts top-level slots only. Judged on `inUse` instead, one nested
 * agent slot would use up the nested reserve's headroom a second time and block
 * the last reserved permit while it is free (P=6: 4 agents + 1 nested agent,
 * login waits). Shared work uses the same occupancy test, or a nested slot that
 * is always held would let interactive load starve it past the streak limit.
 *
 * No new deadlock: every grant keeps topInUse <= P - N, top-level shared <= S,
 * sharedInUse <= S + N and inUse <= P. Those are the same occupancy states the
 * gate reaches with `inUse < P - N` (top-level grants first, nested ones after).
 * In each of them a depth-1 escalation that has to wait waits for a nested slot
 * that is already running, never for its own parent.
 *
 * `sharedInUse` counts every agent/background slot, nested included, so agent
 * and background together never hold more than S + N = P - R permits: the
 * reserve R is never taken by agent or background work, including their nested
 * escalations. A nested acquisition may always borrow the nested reserve, so a
 * depth-1 escalation still completes. A nested slot is charged to its PARENT's
 * lane (the caller passes it).
 *
 * QUEUED WORK THAT OUTLIVES ITS RESPONSE. A waiter's lane is read when it starts
 * to wait. When the response it was queued under finishes, the caller names that
 * request's lane store (`demoteLaneOwner`) and its top-level interactive waiters
 * still in the queue move to the shared queue as background, at the place their
 * arrival gives them. Permits already held are not touched.
 *
 * A NESTED interactive waiter keeps its parent's lane while any ancestor still
 * holds a permit, because that ancestor may be waiting for it. Once every
 * ancestor has released AND the response has finished, in either order, nobody
 * live needs it (un-awaited audit writes, for example). It is then what a context
 * opened at that moment would be: top-level background work. It joins the shared
 * queue by arrival and, if granted, counts as a top-level slot.
 *
 * Pre-auth interactive slots (`unauthenticated`: login, refresh, MFA) are
 * sub-capped at max(1, floor(R / 2)), so a credential-stuffing flood never takes
 * more than half the reserve, nor idle shared capacity beyond that. The cap
 * counts top-level slots only: a nested child of a capped request (the SSO
 * callback's MFA-policy read) is not counted, because refusing it would leave the
 * parent waiting for a slot it holds itself.
 *
 * Drain order on every release: the first eligible nested waiter, then the
 * oldest eligible interactive waiter, then the shared queue (FIFO). Interactive
 * is strict-priority, so after INTERACTIVE_STREAK_LIMIT consecutive interactive
 * grants while a shared waiter is queued, the next grant goes to the shared head
 * as soon as it is eligible, ahead of nested waiters too. Nested interactive
 * grants count toward the limit: a few held parents that keep renewing their
 * escalations would otherwise starve the shared queue. Nested shared grants
 * neither count nor reset. A depth-1 waiter passed this way still cannot deadlock:
 * the shared head is judged on topInUse < P - N, so if its grant fills the pool,
 * a nested slot is already running and its release serves the waiter.
 * A newcomer is granted at once only when no eligible waiter is served first.
 *
 * R = 0 is the kill switch (DB_POOL_INTERACTIVE_RESERVE=0): every top-level
 * acquirer joins ONE arrival-ordered queue with no sub-cap and is granted while
 * inUse < P - N, which is the exact grant order and capacity of the gate before
 * lanes. A BREEZE_ROLE=worker process always runs
 * with R = 0: it serves no console traffic, so a reserve would only idle permits.
 *
 * Leaf module: imports only prologueDeadline (and a type from poolLane).
 */

import { DbAccessContextPrologueAbortedError } from './prologueDeadline';
import type { PoolLane } from './poolLane';

export type { PoolLane } from './poolLane';

/** One permit is kept for nested escalations once the pool can spare one. */
export function nestedReserveFor(permits: number): number {
  return permits >= 3 ? 1 : 0;
}

/**
 * #8840: permits held back for interactive (console) work. 20 % of the pool, at
 * least 2, from 10 permits; 1 for 5-9; none below 5 (db/index.ts warns).
 */
export function interactiveReserveFor(permits: number): number {
  if (permits >= 10) return Math.max(2, Math.round(0.2 * permits));
  if (permits >= 5) return 1;
  return 0;
}

/** Consecutive interactive grants, with a shared waiter queued, before the shared head is served. */
export const INTERACTIVE_STREAK_LIMIT = 8;

/** Pre-auth interactive slots may hold at most this many permits (no cap when R = 0). */
export function unauthenticatedInteractiveCap(interactiveReserve: number): number {
  return interactiveReserve === 0 ? Number.POSITIVE_INFINITY : Math.max(1, Math.floor(interactiveReserve / 2));
}

export const DB_POOL_INTERACTIVE_RESERVE_ENV = 'DB_POOL_INTERACTIVE_RESERVE';

/**
 * Resolves R from the environment. '' (compose's unset) means the default; any
 * other value outside [0, P - N - 1] falls back to the default with a warning
 * naming the variable. Never throws: a bad value must not refuse boot.
 */
export function resolvePoolLaneConfig(
  env: NodeJS.ProcessEnv,
  permits: number,
  nestedReserve: number,
): { interactiveReserve: number; warnings: string[] } {
  const raw = (env[DB_POOL_INTERACTIVE_RESERVE_ENV] ?? '').trim();
  const role = (env.BREEZE_ROLE ?? '').trim().toLowerCase();
  if (role === 'worker') {
    return {
      interactiveReserve: 0,
      warnings: raw === '' || raw === '0'
        ? []
        : [
          `[database] ${DB_POOL_INTERACTIVE_RESERVE_ENV}=${raw} is ignored in a BREEZE_ROLE=worker process: `
            + 'it serves no console traffic, so its whole pool stays shared (#8840).',
        ],
    };
  }
  const max = Math.max(0, permits - nestedReserve - 1);
  const fallback = Math.min(interactiveReserveFor(permits), max);
  if (raw === '') return { interactiveReserve: fallback, warnings: [] };
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value > max) {
    return {
      interactiveReserve: fallback,
      warnings: [
        `[database] ${DB_POOL_INTERACTIVE_RESERVE_ENV}="${raw}" is not an integer in [0, ${max}] `
          + `(DB_POOL_MAX ${permits} minus the nested reserve ${nestedReserve} minus 1); `
          + `using the default ${fallback} (#8840).`,
      ],
    };
  }
  return { interactiveReserve: value, warnings: [] };
}

/** A console-serving process needs this pool size and reserve (#13656 W5p). */
export const MIN_CONSOLE_POOL_MAX = 10;
export const MIN_CONSOLE_INTERACTIVE_RESERVE = 2;

/**
 * Startup warnings about the request pool's reserves, printed once by
 * `db/index.ts`. Never refuses boot: the budget script
 * (`scripts/check-db-connection-budget.mjs`) is what fails a compose project
 * whose console-serving service is under the minimum.
 *
 * - R = 0 on a non-worker process: the kill switch, or a pool below 5.
 * - #13656 W5p: a non-worker process with DB_POOL_MAX below 10, or a reserve
 *   below 2. Splitting one pool across several API processes shrinks each
 *   reserve (P 30 → 15 cuts the pre-auth cap from 3 to 1), and below 10 a
 *   sign-in and a page load can no longer both be admitted under agent load.
 *   Not said when R = 0, whose own warning applies (and R = 0 has no cap).
 * - N = 0: a pool below 3 has no nested-escalation reserve.
 */
export function requestPoolReserveWarnings({
  env,
  permits,
  nestedReserve,
  interactiveReserve,
}: {
  env: NodeJS.ProcessEnv;
  permits: number;
  nestedReserve: number;
  interactiveReserve: number;
}): string[] {
  const warnings: string[] = [];
  const role = (env.BREEZE_ROLE ?? '').trim().toLowerCase();
  if (role !== 'worker') {
    if (interactiveReserve === 0) {
      warnings.push(
        ((env[DB_POOL_INTERACTIVE_RESERVE_ENV] ?? '').trim() === '0'
          ? `[database] ${DB_POOL_INTERACTIVE_RESERVE_ENV}=0: the interactive reserve is disabled (kill switch). `
          : `[database] DB_POOL_MAX=${permits} leaves no interactive reserve (needs DB_POOL_MAX >= 5). `)
          + 'Console and API requests queue in arrival order behind agent traffic for the same permits, '
          + 'so a saturated agent load can starve the web console (#8840).',
      );
    } else if (permits < MIN_CONSOLE_POOL_MAX || interactiveReserve < MIN_CONSOLE_INTERACTIVE_RESERVE) {
      const reasons: string[] = [];
      if (permits < MIN_CONSOLE_POOL_MAX) reasons.push(`DB_POOL_MAX is below ${MIN_CONSOLE_POOL_MAX}`);
      if (interactiveReserve < MIN_CONSOLE_INTERACTIVE_RESERVE) {
        reasons.push(`the interactive reserve is below ${MIN_CONSOLE_INTERACTIVE_RESERVE}`);
      }
      warnings.push(
        `[database] DB_POOL_MAX=${permits}, interactive reserve ${interactiveReserve}, pre-auth cap `
          + `${unauthenticatedInteractiveCap(interactiveReserve)}: ${reasons.join(' and ')} on a console-serving `
          + `process (BREEZE_ROLE=${role || 'all'}), so a sign-in and a page load cannot both be admitted while `
          + `agent traffic holds the shared permits. Keep DB_POOL_MAX >= ${MIN_CONSOLE_POOL_MAX} and the reserve `
          + `>= ${MIN_CONSOLE_INTERACTIVE_RESERVE} on every console-serving process (#13656).`,
      );
    }
  }
  if (nestedReserve === 0) {
    warnings.push(
      `[database] DB_POOL_MAX=${permits} leaves no nested-escalation reserve (needs >= 3): `
        + 'a nested withResolvedDbAccessContext / runOutsideDbContext transaction competes with '
        + 'top-level requests for the same permits, so it can wait out its acquire budget while its '
        + 'own parent holds the last one (#8143).',
    );
  }
  return warnings;
}

/**
 * A waiter left the queue because its acquire budget expired. Never reaches the
 * caller: #8229's race has already settled with DbPoolAcquireTimeoutError.
 */
export class DbPoolAdmissionCancelledError extends Error {
  constructor(contextLabel: string) {
    super(`${contextLabel} left the pool admission queue: its acquire budget expired (#8143).`);
    this.name = 'DbPoolAdmissionCancelledError';
  }
}

export interface PoolLaneCounts {
  inUse: number;
  waiting: number;
}

export interface PoolAdmissionSnapshot {
  permits: number;
  nestedReserve: number;
  /** #8840: permits agent and background work can never hold. */
  interactiveReserve: number;
  /** #8840: permits - nestedReserve - interactiveReserve, divided by agent and background. */
  sharedCapacity: number;
  lanes: Record<PoolLane, PoolLaneCounts>;
  inUse: number;
  waiting: number;
  /** Permits held by abandoned transactions that have not settled yet. */
  abandoned: number;
  /** permits - abandoned: what the gate can actually hand out. */
  effectivePermits: number;
}

export type AbandonedReturnKind = 'rollback' | 'connection-closed';

export const ABANDONED_RETURN_KINDS: readonly AbandonedReturnKind[] = ['rollback', 'connection-closed'];

export interface PoolAdmissionTotals {
  abandoned: number;
  abandonedReturned: Record<AbandonedReturnKind, number>;
  /** Waiters that left the queue at acquire expiry (requests that never reached the driver). */
  cancelledWaiters: number;
}

export type PoolSlotSettlement = 'resolved' | 'rejected' | 'connection-closed';

/** 57P01 admin_shutdown (pg_terminate_backend), 57P02 crash_shutdown, 57P03 cannot_connect_now. */
const SERVER_TERMINATION_CODES = new Set(['57P01', '57P02', '57P03']);

/**
 * postgres.js connection-loss errors carry `code: 'CONNECTION_*'`
 * (`postgres/src/errors.js` `connection()`); a reclaimed backend may surface the
 * server's FATAL 57P01 first. Anything else is an ordinary rejection after a
 * ROLLBACK.
 */
export function classifyPoolSlotSettlement(err: unknown): PoolSlotSettlement {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  if (typeof code !== 'string') return 'rejected';
  return code.startsWith('CONNECTION_') || SERVER_TERMINATION_CODES.has(code) ? 'connection-closed' : 'rejected';
}

export interface PoolSlot {
  readonly id: number;
  readonly label: string;
  readonly nested: boolean;
  /** #8840: the lane this permit is charged to (a nested slot: its parent's lane). */
  readonly lane: PoolLane;
  readonly abandoned: boolean;
  readonly released: boolean;
  /**
   * Rejects with the abandon reason the moment the slot is abandoned. Openers
   * race it so ANY prologue on this connection releases the CALLER at once,
   * even when the transaction cannot settle yet. Pre-caught.
   */
  readonly abandonment: Promise<never>;
  /** Idempotent; ignored after release. */
  abandon(reason: Error): void;
  /** Throws DbAccessContextPrologueAbortedError once abandoned. Call before COMMIT. */
  throwIfAbandoned(): void;
  /** Idempotent. Call exactly when the underlying transaction promise settles. */
  release(settlement: PoolSlotSettlement): void;
}

export interface AcquireOptions {
  nested?: boolean;
  /** #8840: default 'background' (fail-safe: an unmarked path never takes the reserve). */
  lane?: PoolLane;
  /** #8840: a pre-auth interactive request (sub-capped). Ignored unless lane is 'interactive' and top-level. */
  unauthenticated?: boolean;
  /** #8840: the request's lane store, so `demoteLaneOwner` can find this waiter. Ignored when nested: see `parent`. */
  laneOwner?: object;
  /**
   * #8840: nested only, the permit this acquisition was opened under. The waiter
   * inherits its lane owner, and keeps its lane while it or an ancestor of it is held.
   */
  parent?: PoolSlot;
  /** #8229's `acquisition.signal`: aborting it removes the waiter. */
  signal?: AbortSignal;
}

/**
 * W08: window for the grant-wait p95 that admission control reads. Keep it at
 * 1.5 x the admission tick (ADMISSION_TICK_MS = 1 s; not imported, to keep db/
 * free of services/ imports).
 *
 * The old 3 s window let one slow grant at idle (few grants, so p95 = that
 * grant) be re-read on three consecutive ticks. That alone passed the old
 * 2-tick rise gate, and would pass a 3-tick gate too (#9353). At 1.5 ticks, a
 * grant is read on at most two ticks, fewer than the default
 * BREEZE_ADMISSION_RISE_TICKS (3). The extra half tick covers late ticks:
 * setInterval never fires early, so a window exactly one tick wide would drop
 * grants landing between a late tick and the one before it. Smoothing is now
 * the rise gate's job.
 */
export const POOL_WAIT_STATS_WINDOW_MS = 1_500;

/** W08 admission-control inputs. Separate from snapshot() so W04's snapshot shape is unchanged. */
export interface PoolWaitStats {
  /** Age of the oldest waiter in either queue, ms; 0 when nobody waits. */
  oldestWaitMs: number;
  /** p95 wait of permits granted in the last POOL_WAIT_STATS_WINDOW_MS, ms (fast-path grants count as 0). */
  grantWaitP95Ms: number;
  grantsInWindow: number;
}

/** #8840: per-lane view of waitStats(), same window. */
export interface PoolLaneWaitStats {
  grantWaitP95Ms: number;
  oldestWaitMs: number;
}

export interface PoolAdmission {
  acquire(label: string, options?: AcquireOptions): Promise<PoolSlot>;
  /**
   * #8840: the response behind `owner` has finished. Its interactive waiters
   * still queued become background, in arrival order: top-level ones now, nested
   * ones once no ancestor holds a permit.
   */
  demoteLaneOwner(owner: object): void;
  snapshot(): PoolAdmissionSnapshot;
  totals(): PoolAdmissionTotals;
  /** Whole-gate statistics: W08's input, unchanged by lanes. */
  waitStats(): PoolWaitStats;
  laneWaitStats(): Record<PoolLane, PoolLaneWaitStats>;
}

interface Waiter {
  label: string;
  /** Turns false if the waiter is orphaned and joins the shared queue. */
  nested: boolean;
  lane: PoolLane;
  /** Pre-auth interactive, top-level only. */
  unauthenticated: boolean;
  /** The request's lane store (nested: the parent slot's). */
  laneOwner: object | undefined;
  /** Nested only. */
  parent: PoolSlot | undefined;
  queue: Waiter[];
  resolve: (slot: PoolSlot) => void;
  detach: () => void;
  enqueuedAtMs: number;
  /** Arrival order across queues. */
  seq: number;
}

function p95(waits: number[]): number {
  if (waits.length === 0) return 0;
  waits.sort((a, b) => a - b);
  return waits[Math.max(0, Math.ceil(waits.length * 0.95) - 1)]!;
}

const laneRecord = <T>(make: () => T): Record<PoolLane, T> => ({
  interactive: make(),
  agent: make(),
  background: make(),
});

export function createPoolAdmission(input: {
  permits: number;
  nestedReserve?: number;
  /** #8840. Default: interactiveReserveFor(permits), clamped to leave the shared lanes a permit. */
  interactiveReserve?: number;
  /** Monotonic clock in ms; tests inject one. Used only for wait statistics. */
  now?: () => number;
}): PoolAdmission {
  const now = input.now ?? (() => performance.now());
  const permits = input.permits;
  if (!Number.isInteger(permits) || permits < 1) {
    throw new RangeError(`pool admission permits must be an integer >= 1, got ${permits}`);
  }
  const nestedReserve = input.nestedReserve ?? nestedReserveFor(permits);
  // A reserve equal to the permit count would leave top-level callers nothing.
  if (!Number.isInteger(nestedReserve) || nestedReserve < 0 || nestedReserve >= permits) {
    throw new RangeError(
      `pool admission nestedReserve must be an integer in [0, ${permits - 1}], got ${nestedReserve}`,
    );
  }
  const maxInteractiveReserve = permits - nestedReserve - 1;
  const interactiveReserve = input.interactiveReserve
    ?? Math.min(interactiveReserveFor(permits), maxInteractiveReserve);
  // The shared lanes (agent, background) must keep at least one permit.
  if (!Number.isInteger(interactiveReserve) || interactiveReserve < 0 || interactiveReserve > maxInteractiveReserve) {
    throw new RangeError(
      `pool admission interactiveReserve must be an integer in [0, ${maxInteractiveReserve}], got ${interactiveReserve}`,
    );
  }
  const sharedCapacity = permits - nestedReserve - interactiveReserve;
  const lanesActive = interactiveReserve > 0;
  const unauthenticatedCap = unauthenticatedInteractiveCap(interactiveReserve);

  // With R = 0 every top-level waiter joins sharedWaiters: one arrival-ordered queue.
  const nestedWaiters: Waiter[] = [];
  const interactiveWaiters: Waiter[] = [];
  const unauthenticatedWaiters: Waiter[] = [];
  const sharedWaiters: Waiter[] = [];
  let inUse = 0;
  let topInUse = 0;
  let sharedInUse = 0;
  let unauthenticatedInUse = 0;
  const laneInUse = laneRecord(() => 0);
  const laneWaiting = laneRecord(() => 0);
  let interactiveStreak = 0;
  /** The waiter whose own acquire() is draining: if granted, it never waited. */
  let arriving: Waiter | undefined;
  let abandonedCount = 0;
  let nextId = 1;
  let nextSeq = 1;
  /** Lane owners whose response has finished. */
  const settledOwners = new WeakSet<object>();
  /** Where each slot came from: its lane owner, and its parent while that (or an ancestor) is held. */
  const origins = new WeakMap<PoolSlot, { laneOwner: object | undefined; parent: PoolSlot | undefined }>();
  /** `slot` if it is still held, else its nearest held ancestor. */
  const nearestHeld = (slot: PoolSlot | undefined): PoolSlot | undefined => {
    let current = slot;
    while (current?.released) current = origins.get(current)?.parent;
    return current;
  };
  const totals: PoolAdmissionTotals = {
    abandoned: 0,
    abandonedReturned: { rollback: 0, 'connection-closed': 0 },
    cancelledWaiters: 0,
  };

  let grantWaits: Array<{ atMs: number; waitMs: number; lane: PoolLane }> = [];
  const recordGrant = (lane: PoolLane, waitMs: number): void => {
    grantWaits.push({ atMs: now(), waitMs, lane });
    if (grantWaits.length > 8_192) grantWaits = grantWaits.slice(-4_096);
  };
  const pruneGrantWaits = (nowMs: number): void => {
    const cutoff = nowMs - POOL_WAIT_STATS_WINDOW_MS;
    let first = 0;
    while (first < grantWaits.length && grantWaits[first]!.atMs < cutoff) first += 1;
    if (first > 0) grantWaits = grantWaits.slice(first);
  };
  const allQueues = (): Waiter[][] => [nestedWaiters, interactiveWaiters, unauthenticatedWaiters, sharedWaiters];
  const waitStats = (): PoolWaitStats => {
    const nowMs = now();
    pruneGrantWaits(nowMs);
    // Every queue is FIFO, so each head is that queue's oldest waiter.
    let oldestWaitMs = 0;
    for (const queue of allQueues()) {
      const head = queue[0];
      if (head) oldestWaitMs = Math.max(oldestWaitMs, nowMs - head.enqueuedAtMs);
    }
    return {
      oldestWaitMs,
      grantWaitP95Ms: p95(grantWaits.map((grant) => grant.waitMs)),
      grantsInWindow: grantWaits.length,
    };
  };
  const laneWaitStats = (): Record<PoolLane, PoolLaneWaitStats> => {
    const nowMs = now();
    pruneGrantWaits(nowMs);
    const waits = laneRecord<number[]>(() => []);
    for (const grant of grantWaits) waits[grant.lane].push(grant.waitMs);
    const oldest = laneRecord(() => 0);
    // Read on scrape only; the shared queue mixes lanes, so scan.
    for (const queue of allQueues()) {
      for (const waiter of queue) oldest[waiter.lane] = Math.max(oldest[waiter.lane], nowMs - waiter.enqueuedAtMs);
    }
    return {
      interactive: { grantWaitP95Ms: p95(waits.interactive), oldestWaitMs: oldest.interactive },
      agent: { grantWaitP95Ms: p95(waits.agent), oldestWaitMs: oldest.agent },
      background: { grantWaitP95Ms: p95(waits.background), oldestWaitMs: oldest.background },
    };
  };

  const canGrant = (waiter: Pick<Waiter, 'nested' | 'lane' | 'unauthenticated'>): boolean => {
    if (waiter.nested) {
      if (inUse >= permits) return false;
      // A shared-lane escalation may borrow the nested reserve, never the interactive reserve.
      return waiter.lane === 'interactive' || sharedInUse < sharedCapacity + nestedReserve;
    }
    // R = 0: the gate before lanes, exactly.
    if (!lanesActive) return inUse < permits - nestedReserve;
    if (inUse >= permits || topInUse >= permits - nestedReserve) return false;
    if (waiter.lane === 'interactive') return !waiter.unauthenticated || unauthenticatedInUse < unauthenticatedCap;
    return sharedInUse < sharedCapacity;
  };

  const snapshot = (): PoolAdmissionSnapshot => ({
    permits,
    nestedReserve,
    interactiveReserve,
    sharedCapacity,
    inUse,
    waiting: nestedWaiters.length + interactiveWaiters.length + unauthenticatedWaiters.length + sharedWaiters.length,
    abandoned: abandonedCount,
    effectivePermits: permits - abandonedCount,
    lanes: {
      interactive: { inUse: laneInUse.interactive, waiting: laneWaiting.interactive },
      agent: { inUse: laneInUse.agent, waiting: laneWaiting.agent },
      background: { inUse: laneInUse.background, waiting: laneWaiting.background },
    },
  });

  function makeSlot({ label, nested, lane, unauthenticated, laneOwner, parent }: Waiter): PoolSlot {
    inUse += 1;
    if (!nested) topInUse += 1;
    laneInUse[lane] += 1;
    const shared = lane !== 'interactive';
    if (shared) sharedInUse += 1;
    if (unauthenticated) unauthenticatedInUse += 1;
    let isAbandoned = false;
    let isReleased = false;
    let rejectAbandonment!: (reason: Error) => void;
    const abandonment = new Promise<never>((_resolve, reject) => {
      rejectAbandonment = reject;
    });
    abandonment.catch(() => {});

    const slot: PoolSlot = {
      id: nextId++,
      label,
      nested,
      lane,
      get abandoned() {
        return isAbandoned;
      },
      get released() {
        return isReleased;
      },
      abandonment,
      abandon(reason: Error) {
        if (isAbandoned || isReleased) return;
        isAbandoned = true;
        abandonedCount += 1;
        totals.abandoned += 1;
        rejectAbandonment(reason);
      },
      throwIfAbandoned() {
        if (isAbandoned) throw new DbAccessContextPrologueAbortedError(label);
      },
      release(settlement: PoolSlotSettlement) {
        if (isReleased) return;
        isReleased = true;
        // An abandoned slot keeps its lane counts until here.
        inUse -= 1;
        if (!nested) topInUse -= 1;
        laneInUse[lane] -= 1;
        if (shared) sharedInUse -= 1;
        if (unauthenticated) unauthenticatedInUse -= 1;
        if (isAbandoned) {
          abandonedCount -= 1;
          totals.abandonedReturned[settlement === 'connection-closed' ? 'connection-closed' : 'rollback'] += 1;
        }
        // Drop released ancestors, so a chain of overlapping contexts is not retained.
        origin.parent = nearestHeld(origin.parent);
        // Before drain(): an orphan must not be granted as nested by this release.
        demoteOrphans();
        drain();
      },
    };
    const origin = { laneOwner, parent: nested ? parent : undefined };
    origins.set(slot, origin);
    return slot;
  }

  /** The waiter to serve next, or undefined. Never mutates. */
  function pickNext(): Waiter | undefined {
    const sharedHead = sharedWaiters[0];
    const sharedReady = sharedHead !== undefined && canGrant(sharedHead);
    // Before nested: held parents can renew their escalations without end.
    if (lanesActive && sharedReady && interactiveStreak >= INTERACTIVE_STREAK_LIMIT) return sharedHead;
    // Nested next, scanning: an interactive-parent escalation may go while a
    // shared-parent one waits for the shared lane.
    for (const waiter of nestedWaiters) if (canGrant(waiter)) return waiter;
    if (!lanesActive) return sharedReady ? sharedHead : undefined;
    // The older of the two interactive heads that may go (pre-auth heads may be sub-capped).
    let interactive: Waiter | undefined;
    for (const head of [interactiveWaiters[0], unauthenticatedWaiters[0]]) {
      if (head && canGrant(head) && (!interactive || head.seq < interactive.seq)) interactive = head;
    }
    if (interactive) return interactive;
    return sharedReady ? sharedHead : undefined;
  }

  function grant(waiter: Waiter): void {
    waiter.queue.splice(waiter.queue.indexOf(waiter), 1);
    laneWaiting[waiter.lane] -= 1;
    if (waiter.lane === 'interactive' && lanesActive) {
      // Nested or not: either kind passes the shared waiters.
      interactiveStreak = sharedWaiters.length > 0 ? interactiveStreak + 1 : 0;
    } else if (!waiter.nested) {
      interactiveStreak = 0;
    }
    // Detach BEFORE resolving: a granted waiter can never also be cancelled.
    waiter.detach();
    // Fast-path grants count as 0 (W08's grant-wait p95 has always read them so).
    recordGrant(waiter.lane, waiter === arriving ? 0 : now() - waiter.enqueuedAtMs);
    waiter.resolve(makeSlot(waiter));
  }

  function drain(): void {
    for (;;) {
      const waiter = pickNext();
      if (!waiter) return;
      grant(waiter);
    }
  }

  function queueFor(nested: boolean, lane: PoolLane, unauthenticated: boolean): Waiter[] {
    if (nested) return nestedWaiters;
    if (!lanesActive || lane !== 'interactive') return sharedWaiters;
    return unauthenticated ? unauthenticatedWaiters : interactiveWaiters;
  }

  /** Turns a queued interactive waiter into top-level background work, at the place its arrival gives it. */
  function demote(waiter: Waiter): void {
    laneWaiting[waiter.lane] -= 1;
    waiter.lane = 'background';
    laneWaiting[waiter.lane] += 1;
    waiter.unauthenticated = false;
    // R = 0 is the gate before lanes: relabel only, never move anyone.
    if (!lanesActive) return;
    waiter.queue.splice(waiter.queue.indexOf(waiter), 1);
    waiter.nested = false;
    waiter.parent = undefined;
    const later = sharedWaiters.findIndex((other) => other.seq > waiter.seq);
    sharedWaiters.splice(later === -1 ? sharedWaiters.length : later, 0, waiter);
    waiter.queue = sharedWaiters;
  }

  /** Demotes nested interactive waiters whose response has finished and whose ancestors have all released. */
  function demoteOrphans(): void {
    if (nestedWaiters.length === 0) return;
    const orphans = nestedWaiters.filter((waiter) =>
      waiter.lane === 'interactive'
      && waiter.laneOwner !== undefined
      && settledOwners.has(waiter.laneOwner)
      && nearestHeld(waiter.parent) === undefined);
    for (const waiter of orphans) demote(waiter);
  }

  function demoteLaneOwner(owner: object): void {
    settledOwners.add(owner);
    // With R = 0 interactive waiters are in the shared queue already.
    for (const queue of lanesActive ? [interactiveWaiters, unauthenticatedWaiters] : [sharedWaiters]) {
      for (const waiter of queue.filter((entry) => entry.laneOwner === owner && entry.lane === 'interactive')) {
        demote(waiter);
      }
    }
    demoteOrphans();
    // Only after every move: a pre-auth waiter leaves its sub-cap and may go now,
    // and no waiter of this owner may be granted as interactive any more.
    drain();
  }

  function acquire(label: string, options: AcquireOptions = {}): Promise<PoolSlot> {
    const nested = options.nested === true;
    const lane: PoolLane = options.lane ?? 'background';
    const unauthenticated = !nested && lane === 'interactive' && lanesActive && options.unauthenticated === true;
    const signal = options.signal;
    if (signal?.aborted) {
      totals.cancelledWaiters += 1;
      return Promise.reject(new DbPoolAdmissionCancelledError(label));
    }
    const queue = queueFor(nested, lane, unauthenticated);
    let granted = false;
    let listening = false;
    let onAbort: (() => void) | undefined;
    const promise = new Promise<PoolSlot>((resolve, reject) => {
      const waiter: Waiter = {
        label,
        nested,
        lane,
        unauthenticated,
        laneOwner: nested ? options.parent && origins.get(options.parent)?.laneOwner : options.laneOwner,
        parent: nested ? options.parent : undefined,
        queue,
        resolve: (slot) => {
          granted = true;
          resolve(slot);
        },
        detach: () => {
          if (listening && onAbort) signal?.removeEventListener('abort', onAbort);
        },
        enqueuedAtMs: now(),
        seq: nextSeq++,
      };
      onAbort = (): void => {
        // Read from the waiter: demoteLaneOwner may have moved it.
        const index = waiter.queue.indexOf(waiter);
        if (index === -1) return;
        waiter.queue.splice(index, 1);
        laneWaiting[waiter.lane] -= 1;
        // The streak counts grants made past a queued shared waiter.
        if (sharedWaiters.length === 0) interactiveStreak = 0;
        totals.cancelledWaiters += 1;
        // No drain: eligibility depends only on permits held, never on who is
        // queued, so a leaver can never make another waiter eligible.
        reject(new DbPoolAdmissionCancelledError(label));
      };
      queue.push(waiter);
      laneWaiting[lane] += 1;
      // Fast path: granted now only when no eligible waiter is served first.
      arriving = waiter;
      try {
        drain();
      } finally {
        arriving = undefined;
      }
    });
    // Listen only when actually queued: the immediate grant never touches the signal.
    if (!granted && signal && onAbort) {
      listening = true;
      signal.addEventListener('abort', onAbort, { once: true });
    }
    return promise;
  }

  return {
    acquire,
    demoteLaneOwner,
    snapshot,
    waitStats,
    laneWaitStats,
    totals: () => ({
      abandoned: totals.abandoned,
      abandonedReturned: { ...totals.abandonedReturned },
      cancelledWaiters: totals.cancelledWaiters,
    }),
  };
}

// --- process registry -------------------------------------------------------
// `db/index.ts` registers the request pool's gate at module load. Read it from
// here (not through db/index) so metricsRuntime stays a leaf importer.

let requestPoolAdmission: PoolAdmission | null = null;

export function registerRequestPoolAdmission(admission: PoolAdmission): void {
  requestPoolAdmission = admission;
}

export function getRequestPoolAdmission(): PoolAdmission | null {
  return requestPoolAdmission;
}

export function __resetRequestPoolAdmissionForTests(): void {
  requestPoolAdmission = null;
}
