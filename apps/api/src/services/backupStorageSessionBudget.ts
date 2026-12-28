/**
 * Per-session resolution budget for brokered storage sessions
 * (services/backupStorageSessions.ts). Kept free of imports so the session
 * service and its Drizzle store can both use it without an import cycle.
 */

/** Largest resolve batch a helper may send (wire contract, version 1). */
export const STORAGE_SESSION_MAX_BATCH = 100;

/**
 * Resolution budget. Two independent limits, both per session:
 *
 * 1. Rate (token buckets, one for calls and one for resolved objects). Each
 *    bucket holds up to its burst and refills continuously at its rate; a call
 *    that would overdraw either bucket is answered 429 with a Retry-After of
 *    exactly the time until both buckets hold enough again, and consumes
 *    nothing. Sizing:
 *      objects: at least STORAGE_SESSION_MAX_BATCH per second sustained (6,000/min),
 *               burst of 10 full batches. A sequential restore of small
 *               objects rarely sustains that, and a throttled one only waits
 *               (at most maxBatch / rate = 1 s per full batch) — it never fails.
 *               The helper's look-ahead re-resolution (a full batch of expired
 *               URLs at most once per ~270 s usable URL lifetime) and its stall
 *               restarts (<= 3 per object, each after 2 min without bytes) are
 *               two orders of magnitude below it.
 *      calls:   600/min, burst 600. One call per multipart part (or per
 *               unbatched small file): 10 parts/s is ~50 MiB/s at the 5 MiB
 *               minimum part size and ~640 MiB/s at the 64 MiB part size the
 *               server issues. Storage-session calls are metered apart from the
 *               agent's general request buckets, by a per-session sliding
 *               window sized from these constants (burst + one window of
 *               refill, 1,200 per 60 s) plus a per-device ceiling
 *               (services/agentStorageSessionRateLimit.ts), so that gate admits
 *               every call this bucket grants, including those of a helper
 *               pacing to the advertised controlRate (#13060). The gate also
 *               counts calls this bucket refuses; see the scope of the
 *               guarantee there.
 *
 * 2. Absolute ceiling for the session's lifetime, sized so that a helper
 *    following the protocol cannot reach it before the deadline ends the
 *    session anyway:
 *      maxResolvedObjects = authorizedKeys * RESOLVES_PER_KEY
 *                         + maxBatch * ceil(lifetimeSeconds / REFRESH_INTERVAL)
 *    - RESOLVES_PER_KEY (8): the first resolution, up to 3 stall restarts and
 *      2 re-resolutions after a storage 403 per download, plus slack.
 *    - the lifetime term: a full batch of look-ahead URLs re-resolved on
 *      expiry at most once per usable URL lifetime (300 s TTL - 30 s margin);
 *      REFRESH_INTERVAL (120 s) allows more than twice that.
 *      maxCalls = maxResolvedObjects + EXTRA_CALLS (calls that resolve nothing).
 *    Spending the ceiling ends the session: the call is answered 410 and the
 *    session is revoked, because waiting can never make it usable again.
 */
export const STORAGE_SESSION_OBJECTS_PER_MINUTE = STORAGE_SESSION_MAX_BATCH * 60;
export const STORAGE_SESSION_OBJECT_FLOOR = STORAGE_SESSION_OBJECTS_PER_MINUTE / 60;
/** Objects per second that no session gets more than (backupStorageSessionBoost.ts). */
export const STORAGE_SESSION_OBJECT_MAX_RATE = 1000;
export const STORAGE_SESSION_OBJECT_BURST = STORAGE_SESSION_MAX_BATCH * 10;
export const STORAGE_SESSION_CALLS_PER_MINUTE = 600;
export const STORAGE_SESSION_CALL_BURST = STORAGE_SESSION_CALLS_PER_MINUTE;
export const STORAGE_SESSION_RESOLVES_PER_KEY = 8;
export const STORAGE_SESSION_REFRESH_INTERVAL_SECONDS = 120;
export const STORAGE_SESSION_EXTRA_CALLS = 200;
/**
 * The session's control-plane call budget as advertised to the helper in the
 * `storageSession` envelope (read and write), so it can pace its calls instead
 * of discovering the limit through 429s. The same constants drive the
 * session's token bucket and the per-session request gate
 * (services/agentStorageSessionRateLimit.ts).
 */
export function storageSessionControlRate(): { perMinute: number; burst: number } {
  return { perMinute: STORAGE_SESSION_CALLS_PER_MINUTE, burst: STORAGE_SESSION_CALL_BURST };
}
/** Absorbs floating-point error in the bucket arithmetic. */
const BUDGET_EPSILON = 1e-6;

export function storageSessionBudgets(
  authorizedKeyCount: number,
  lifetimeSeconds: number,
  maxBatch = STORAGE_SESSION_MAX_BATCH,
): { maxResolvedObjects: number; maxCalls: number } {
  const keys = Math.max(0, Math.floor(authorizedKeyCount));
  const refreshRounds = Math.max(1, Math.ceil(Math.max(0, lifetimeSeconds) / STORAGE_SESSION_REFRESH_INTERVAL_SECONDS));
  const maxResolvedObjects = keys * STORAGE_SESSION_RESOLVES_PER_KEY + maxBatch * refreshRounds;
  return { maxResolvedObjects, maxCalls: maxResolvedObjects + STORAGE_SESSION_EXTRA_CALLS };
}

/** The budget columns of one session, as stored. */
export type StorageSessionBudgetState = {
  callCount: number;
  resolvedObjectCount: number;
  maxCalls: number;
  maxResolvedObjects: number;
  rateCallsAvailable: number;
  rateObjectsAvailable: number;
  rateRefilledAt: Date;
};

export type StorageSessionBudgetDecision =
  | {
    kind: 'granted';
    next: Pick<StorageSessionBudgetState, 'callCount' | 'resolvedObjectCount' | 'rateCallsAvailable' | 'rateObjectsAvailable' | 'rateRefilledAt'>;
  }
  | { kind: 'throttled'; retryAfterSeconds: number }
  | { kind: 'exhausted' };

/** The furthest apart two calls on one session can reasonably reach the row lock out of order. */
const REORDER_WINDOW_MS = 5_000;

/**
 * Calls can reach the row lock out of timestamp order; keeping the later time
 * never credits the same interval twice. A larger step back is a corrected
 * clock (or a server whose clock is behind): start again from `now`, or the
 * session would earn nothing until the clock caught up.
 */
function refilledAt(previous: Date, now: Date): Date {
  const back = previous.getTime() - now.getTime();
  return back > 0 && back <= REORDER_WINDOW_MS ? previous : now;
}

/**
 * Decide one call against a session's budget (see the sizing notes above).
 * Pure: the store applies `next` atomically with the read it was computed from.
 */
export function evaluateStorageSessionBudget(
  state: StorageSessionBudgetState,
  request: { calls: number; objects: number },
  now: Date,
  objectsPerSecond = STORAGE_SESSION_OBJECT_FLOOR,
): StorageSessionBudgetDecision {
  if (
    state.callCount + request.calls > state.maxCalls
    || state.resolvedObjectCount + request.objects > state.maxResolvedObjects
  ) {
    return { kind: 'exhausted' };
  }
  const callRate = STORAGE_SESSION_CALLS_PER_MINUTE / 60;
  const objectRate = Math.max(STORAGE_SESSION_OBJECT_FLOOR, objectsPerSecond);
  const elapsed = Math.max(0, (now.getTime() - state.rateRefilledAt.getTime()) / 1000);
  const calls = Math.min(STORAGE_SESSION_CALL_BURST, state.rateCallsAvailable + elapsed * callRate);
  const objects = Math.min(STORAGE_SESSION_OBJECT_BURST, state.rateObjectsAvailable + elapsed * objectRate);
  if (calls + BUDGET_EPSILON >= request.calls && objects + BUDGET_EPSILON >= request.objects) {
    return {
      kind: 'granted',
      next: {
        callCount: state.callCount + request.calls,
        resolvedObjectCount: state.resolvedObjectCount + request.objects,
        rateCallsAvailable: Math.max(0, calls - request.calls),
        rateObjectsAvailable: Math.max(0, objects - request.objects),
        rateRefilledAt: refilledAt(state.rateRefilledAt, now),
      },
    };
  }
  // A request never exceeds a bucket's burst (at most maxBatch objects and one
  // call), so waiting always suffices.
  const wait = Math.max((request.calls - calls) / callRate, (request.objects - objects) / objectRate, 0);
  return { kind: 'throttled', retryAfterSeconds: Math.max(1, Math.ceil(wait)) };
}

// The shared 600 calls/minute budget permits ten full HEAD batches per second.
// One four-batch burst accommodates existing helpers. At 20 ms per read,
// 25 slots sustain 1,250/s, leaving headroom without tying up the process.
export const STORAGE_HEAD_CONCURRENCY = 25;
export const STORAGE_HEAD_OBJECTS_PER_SECOND = STORAGE_SESSION_CALLS_PER_MINUTE / 60 * STORAGE_SESSION_MAX_BATCH;
const HEAD_BURST = 4 * STORAGE_SESSION_MAX_BATCH;
export const HEAD_REFILL_MS = HEAD_BURST * 1000 / STORAGE_HEAD_OBJECTS_PER_SECOND;

export class HeadBucket {
  private available = HEAD_BURST;

  constructor(private refilledAt: number) {}

  take(count: number, now: number): boolean {
    const elapsed = Math.max(0, now - this.refilledAt);
    this.refilledAt += elapsed;
    this.refund(elapsed * STORAGE_HEAD_OBJECTS_PER_SECOND / 1000);
    if (count > this.available) return false;
    this.available -= count;
    return true;
  }

  retryAfterMs(count: number): number {
    return Math.max(1, Math.ceil((count - this.available) * 1000 / STORAGE_HEAD_OBJECTS_PER_SECOND));
  }

  refund(count: number): void {
    this.available = Math.min(HEAD_BURST, this.available + count);
  }
}
