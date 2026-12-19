/**
 * Readiness evaluation for the legacy `/ready` endpoint.
 *
 * Historically `/ready` served a module-level `readinessState` object that was
 * written exactly twice during boot (once by the startup DB/Redis checks, once
 * when worker initialisation finished) and never again. Because the HTTP server
 * starts listening *before* `initializeWorkers()` resolves, the value a probe
 * observed depended purely on boot timing — and whatever it observed was
 * latched for the lifetime of the process. In production EU that latched
 * `workers:false` on a perfectly healthy API, with a `checkedAt` timestamp that
 * never moved; US latched the opposite result from the same code (#2974).
 *
 * This module makes readiness a *live* evaluation, with three properties that
 * matter for an endpoint in this position:
 *
 * 1. **TTL cache.** `/ready` is unauthenticated *and* exempt from the global
 *    rate limiter (`SKIP_PATHS` in `middleware/globalRateLimit.ts`, so probes
 *    from load balancers aren't throttled). A naive per-request implementation
 *    would turn every unauthenticated GET into a Postgres round-trip plus a
 *    Redis `PING` — an amplification surface anyone can drive. Results are
 *    cached for `ttlMs`, which bounds the backend cost to one probe pair per
 *    window no matter the request rate, while still being far shorter than any
 *    realistic uptime-check interval.
 * 2. **Single-flight.** Concurrent probes that miss the cache share one
 *    in-flight evaluation instead of stampeding the backends when the cache
 *    expires.
 * 3. **Bounded probes.** Every probe is raced against `probeTimeoutMs`. This is
 *    load-bearing, not defensive garnish: postgres.js has a connect timeout but
 *    no pool-acquire timeout, so a saturated pool leaves a query queued
 *    indefinitely. Without the race, one such evaluation would never settle,
 *    the single-flight slot would never clear, and *every* subsequent probe
 *    would await the same dead promise — `/ready` would go permanently silent,
 *    which is a worse latch than the one this module exists to remove.
 *
 * Everything is injected so the behaviour — specifically "an unhealthy
 * dependency recovers and readiness flips back to true within one process
 * lifetime" — is testable without booting the API.
 */

import type {
  ConsumerReadinessState,
  WorkerReadinessRegistry,
} from './workerReadinessRegistry';
import { READINESS_DB_PROBE_TIMEOUT_MULTIPLIER } from '../config/readinessConfig';

/**
 * Why a snapshot is not ready, most fundamental cause first. `null` when ready.
 * `db-read-only` (#11731): the database answers reads but rejects every write
 * (SQLSTATE 25006), e.g. a provider set `default_transaction_read_only = on`
 * on a full disk, or DATABASE_URL points at a standby.
 */
export type ReadinessFailureReason =
  | 'shutting-down'
  | 'db'
  | 'db-read-only'
  | 'redis'
  | 'workers-pending';

export interface ReadinessSnapshot {
  ready: boolean;
  db: boolean;
  /** Reachable but read-only. Always false when `db` is false (not probed). */
  dbReadOnly: boolean;
  redis: boolean;
  workers: boolean;
  /**
   * Agent binary registration is waiting for the database to accept writes
   * (#11731). Informational: it does not close admission, because agents are
   * still offered the versions already registered.
   */
  binarySyncPending: boolean;
  reason: ReadinessFailureReason | null;
  checkedAt: string;
  consumers: Readonly<Record<string, ConsumerReadinessState>>;
}

export type ReadinessProbeName = 'db' | 'db-read-only' | 'redis';

/**
 * How far boot-time worker initialisation got. Distinguishing "hasn't run yet"
 * from "ran but deliberately started nothing" matters: the first is a transient
 * not-ready, the second is permanent until the process restarts.
 */
export type WorkerInitPhase = 'pending' | 'started' | 'skipped-no-redis';

export interface ReadinessEvaluatorOptions {
  /** Live database probe. */
  checkDb: () => Promise<boolean>;
  /**
   * Resolves true when the database is reachable but read-only. Runs only
   * after `checkDb` succeeded. Optional: without it, `dbReadOnly` is false.
   *
   * Policy for a failed or timed-out probe: reported through `onProbeFailure`
   * (log + Sentry) and treated as not read-only, so admission stays as it was
   * before this probe existed. A second query hiccup must not drop a database
   * that just answered `checkDb` out of admission; a database that really is
   * read-only answers this probe as reliably as `select 1`.
   */
  checkDbReadOnly?: () => Promise<boolean>;
  /**
   * #14533 (the decision on #14260): runs both database probes inside ONE
   * context, so they share one pool permit (index.ts passes
   * db/index.ts withReadinessProbeDbContext: one interactive permit per
   * process, refused at once while a probe still holds it). `checkDb` and
   * `checkDbReadOnly` then join that context. A rejection is a failed `db`
   * probe, and the probes' answers count only once it resolved, after its
   * COMMIT (round 3). Optional: without it each probe opens its own context,
   * as before.
   */
  dbProbeContext?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Whether binary registration is deferred (api role only). Default false. */
  binarySyncPending?: () => boolean;
  /** Live Redis probe. */
  checkRedis: () => Promise<boolean>;
  /** Process-local view of every declared queue consumer. */
  workerRegistry: Pick<WorkerReadinessRegistry, 'snapshot' | 'requiredConsumersRunnable'>;
  /** Prevents the pre-declaration startup window from becoming admissible. */
  workersInitialized: () => boolean;
  /** True once the process has begun draining. */
  isShuttingDown: () => boolean;
  /** Whether Redis is a hard readiness dependency for this deployment. */
  requireRedis: boolean;
  /** Cache lifetime in ms. `0` disables caching (each call re-probes). */
  ttlMs: number;
  /** Per-probe deadline in ms. A probe that exceeds it counts as unhealthy. */
  probeTimeoutMs: number;
  /**
   * Called when a probe throws or times out. A probe failing is *expected*
   * (that's what readiness reports), but it must never be invisible — the
   * caller wires this to logging plus Sentry.
   */
  onProbeFailure?: (probe: ReadinessProbeName, error: unknown) => void;
  /** Injectable clock, for tests. */
  now?: () => number;
}

export interface ReadinessEvaluator {
  get(): Promise<ReadinessSnapshot>;
  /** Drop any cached snapshot so the next `get()` re-probes. */
  invalidate(): void;
}

export function createReadinessEvaluator(
  options: ReadinessEvaluatorOptions
): ReadinessEvaluator {
  const now = options.now ?? Date.now;

  let cached: { snapshot: ReadinessSnapshot; expiresAt: number } | null = null;
  let inFlight: Promise<ReadinessSnapshot> | null = null;
  /**
   * Bumped by `invalidate()`. An evaluation that was already running when the
   * cache was invalidated must not write its now-stale result back, or a probe
   * taken during the boot race could re-cache `workers:false` for a full TTL
   * immediately after worker initialisation completed.
   */
  let generation = 0;

  /** Runs a probe under a deadline; any failure resolves false, never rejects. */
  const probe = async (
    name: ReadinessProbeName,
    run: () => Promise<boolean>,
    timeoutMs: number = options.probeTimeoutMs,
  ): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`readiness ${name} probe exceeded ${timeoutMs}ms`)),
            timeoutMs
          );
          // Never hold the event loop open just for a readiness deadline.
          timer.unref?.();
        })
      ]);
    } catch (error) {
      options.onProbeFailure?.(name, error);
      // An unknown dependency is a not-ready dependency.
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const checkDbReadOnly = options.checkDbReadOnly;
  const dbProbeContext = options.dbProbeContext;
  const probeDbSeparately = async (): Promise<{ db: boolean; dbReadOnly: boolean }> => {
    const db = await probe('db', options.checkDb);
    if (!db || !checkDbReadOnly) return { db, dbReadOnly: false };
    return { db, dbReadOnly: await probe('db-read-only', checkDbReadOnly) };
  };

  /**
   * Both probes in one context. Its answers count only once the context
   * settled, which is after its COMMIT succeeded (#14533 round 3): `select 1`
   * answering on a connection whose transaction then hangs or fails is not a
   * working database. One deadline covers the whole context, the sum of the two
   * the probes had apart (the permit and `select 1`, then the read-only probe).
   * A failed read-only query is reported and counts as not read-only, as
   * before; a read-only query that never answers keeps the COMMIT from
   * happening, so it fails `db` at that deadline (on a live server the probe's
   * `statement_timeout` ends it first).
   */
  const probeDbInOneContext = async (
    run: <T>(work: () => Promise<T>) => Promise<T>,
  ): Promise<{ db: boolean; dbReadOnly: boolean }> => {
    type ReadOnlyAnswer = { ok: true; readOnly: boolean } | { ok: false; error: unknown };
    let readOnlyAnswer: ReadOnlyAnswer | null = null;
    const db = await probe('db', async () => {
      readOnlyAnswer = null;
      const committed = await run(async () => {
        const ok = await options.checkDb();
        if (!ok || !checkDbReadOnly) return { ok, readOnly: null };
        const readOnly: ReadOnlyAnswer = await checkDbReadOnly().then(
          (value): ReadOnlyAnswer => ({ ok: true, readOnly: value }),
          (error: unknown): ReadOnlyAnswer => ({ ok: false, error }),
        );
        return { ok, readOnly };
      });
      // Read only here, after the context (and so its COMMIT) succeeded.
      readOnlyAnswer = committed.readOnly;
      return committed.ok;
    }, READINESS_DB_PROBE_TIMEOUT_MULTIPLIER * options.probeTimeoutMs);
    const answer = readOnlyAnswer as ReadOnlyAnswer | null;
    if (!db || answer === null) return { db, dbReadOnly: false };
    if (!answer.ok) {
      options.onProbeFailure?.('db-read-only', answer.error);
      return { db, dbReadOnly: false };
    }
    return { db, dbReadOnly: answer.readOnly };
  };

  const probeDb = (): Promise<{ db: boolean; dbReadOnly: boolean }> =>
    (dbProbeContext ? probeDbInOneContext(dbProbeContext) : probeDbSeparately());

  const evaluate = async (): Promise<ReadinessSnapshot> => {
    const [{ db, dbReadOnly }, redis] = await Promise.all([
      probeDb(),
      probe('redis', options.checkRedis)
    ]);

    const consumers = options.workerRegistry.snapshot();
    const workers = redis
      && options.workersInitialized()
      && options.workerRegistry.requiredConsumersRunnable();
    const redisReady = options.requireRedis ? redis : true;
    // Belt-and-braces for a drain that begins mid-evaluation: `get()` already
    // short-circuits, but this response is still in flight.
    const shuttingDown = options.isShuttingDown();
    const ready = !shuttingDown && db && !dbReadOnly && redisReady && workers;

    let reason: ReadinessFailureReason | null = null;
    if (!ready) {
      if (shuttingDown) reason = 'shutting-down';
      else if (!db) reason = 'db';
      else if (dbReadOnly) reason = 'db-read-only';
      // `redis`, not `redisReady`: with Redis optional, a Redis outage still
      // stops every consumer, so it is the root cause of `workers: false`.
      else if (!redis) reason = 'redis';
      else reason = 'workers-pending';
    }

    return {
      ready,
      db,
      dbReadOnly,
      redis,
      workers,
      binarySyncPending: options.binarySyncPending?.() ?? false,
      reason,
      checkedAt: new Date(now()).toISOString(),
      consumers,
    };
  };

  return {
    async get(): Promise<ReadinessSnapshot> {
      // Shutdown short-circuits *before* the cache. A snapshot captured
      // moments earlier would still say ready, and serving it during a drain
      // is the one case where a stale answer actively causes harm.
      if (options.isShuttingDown()) {
        cached = null;
        return {
          ready: false,
          db: false,
          dbReadOnly: false,
          redis: false,
          workers: false,
          binarySyncPending: false,
          reason: 'shutting-down',
          checkedAt: new Date(now()).toISOString(),
          consumers: options.workerRegistry.snapshot(),
        };
      }

      const current = now();
      if (cached && cached.expiresAt > current) {
        return cached.snapshot;
      }

      if (inFlight) return inFlight;

      const startedGeneration = generation;
      const pending = evaluate()
        .then((snapshot) => {
          if (generation === startedGeneration) {
            cached = { snapshot, expiresAt: now() + options.ttlMs };
          }
          return snapshot;
        })
        .finally(() => {
          inFlight = null;
        });

      inFlight = pending;
      return pending;
    },

    invalidate(): void {
      cached = null;
      generation += 1;
    }
  };
}
