import { describe, it, expect, vi } from 'vitest';
import {
  createReadinessEvaluator,
  type ReadinessEvaluatorOptions
} from './readiness';
import type {
  ConsumerLifecycleState,
  ConsumerReadinessState,
} from './workerReadinessRegistry';

/**
 * Harness with a controllable clock and mutable dependency state, so a single
 * evaluator instance (one "process lifetime") can be walked through
 * healthy → unhealthy → healthy transitions.
 *
 * The registry state is deliberately mutable so lifecycle transitions can be
 * exercised against one evaluator instance.
 */
function harness(overrides: Partial<ReadinessEvaluatorOptions> = {}) {
  const state = {
    db: true,
    dbReadOnly: false,
    redis: true,
    workers: true,
    consumerState: 'running' as ConsumerLifecycleState,
    shuttingDown: false,
    clock: 1_000_000
  };

  const checkDb = vi.fn(async () => state.db);
  const checkDbReadOnly = vi.fn(async () => state.dbReadOnly);
  const checkRedis = vi.fn(async () => state.redis);
  const consumer = (): ConsumerReadinessState => ({
    name: 'required-consumer-internal-name',
    required: true,
    state: state.workers ? state.consumerState : 'expected',
    running: state.workers && state.consumerState === 'running',
    redisConnected: state.workers && state.consumerState === 'running',
    transitionedAt: new Date(state.clock).toISOString(),
    lastSuccessfulJobAt: null,
    lastErrorAt: state.consumerState === 'failed' ? new Date(state.clock).toISOString() : null,
    lastErrorCode: state.consumerState === 'failed' ? 'InternalFailure' : null,
  });
  const workerRegistry = {
    snapshot: vi.fn(() => ({ requiredConsumer: consumer() })),
    requiredConsumersRunnable: vi.fn(
      () => state.workers && state.consumerState === 'running',
    ),
  };
  const onProbeFailure = vi.fn();

  const evaluator = createReadinessEvaluator({
    checkDb,
    checkDbReadOnly,
    checkRedis,
    workerRegistry,
    workersInitialized: () => true,
    onProbeFailure,
    isShuttingDown: () => state.shuttingDown,
    requireRedis: true,
    ttlMs: 5_000,
    probeTimeoutMs: 1_000,
    now: () => state.clock,
    ...overrides
  });

  return {
    state,
    evaluator,
    checkDb,
    checkDbReadOnly,
    checkRedis,
    workerRegistry,
    onProbeFailure,
  };
}

describe('createReadinessEvaluator', () => {
  it('does not latch a boot-time workers:false — a late-registering worker flips /ready true', async () => {
    // This is the #2974 regression. The old implementation snapshotted
    // readiness once at boot; whichever way the race landed was permanent.
    const { state, evaluator } = harness();
    state.workers = false;

    const first = await evaluator.get();
    expect(first.ready).toBe(false);
    expect(first.workers).toBe(false);

    // Workers finish registering shortly after the first probe.
    state.workers = true;
    state.clock += 6_000; // past the TTL

    const second = await evaluator.get();
    expect(second.workers).toBe(true);
    expect(second.ready).toBe(true);
    // Same evaluator instance: no restart involved.
    expect(second.checkedAt).not.toBe(first.checkedAt);
  });

  it('reports a dependency that dies after boot (workers cannot go stale-true)', async () => {
    const { state, evaluator } = harness();

    expect((await evaluator.get()).ready).toBe(true);

    state.workers = false;
    state.clock += 6_000;

    const after = await evaluator.get();
    expect(after.ready).toBe(false);
    expect(after.workers).toBe(false);
  });

  it('advances checkedAt on every fresh evaluation', async () => {
    const { state, evaluator } = harness();

    const first = await evaluator.get();
    state.clock += 6_000;
    const second = await evaluator.get();

    expect(first.checkedAt).toBe(new Date(1_000_000).toISOString());
    expect(second.checkedAt).toBe(new Date(1_006_000).toISOString());
  });

  it('recovers from a database outage within one process lifetime', async () => {
    const { state, evaluator } = harness();

    state.db = false;
    expect(await evaluator.get()).toMatchObject({ ready: false, db: false });

    state.db = true;
    state.clock += 6_000;
    expect(await evaluator.get()).toMatchObject({ ready: true, db: true });
  });

  describe('verdict composition', () => {
    it.each(['expected', 'stopped', 'redis_disconnected', 'failed'] as const)(
      'fails admission when a required consumer is %s',
      async (consumerState) => {
        const { state, evaluator } = harness();
        state.consumerState = consumerState;

        expect(await evaluator.get()).toMatchObject({
          ready: false,
          workers: false,
          consumers: {
            requiredConsumer: { state: consumerState },
          },
        });
      },
    );

    it('allows an optional disabled consumer when every required consumer is runnable', async () => {
      const optionalDisabled: ConsumerReadinessState = {
        name: 'optional-internal-name',
        required: false,
        state: 'disabled',
        running: false,
        redisConnected: false,
        transitionedAt: '2026-08-24T00:00:00.000Z',
        lastSuccessfulJobAt: null,
        lastErrorAt: null,
        lastErrorCode: 'feature_disabled',
      };
      const { evaluator } = harness({
        workerRegistry: {
          snapshot: () => ({ optionalDisabled }),
          requiredConsumersRunnable: () => true,
        },
      } as Partial<ReadinessEvaluatorOptions>);

      expect(await evaluator.get()).toMatchObject({ ready: true, workers: true });
    });

    it('reflects a recovered consumer on the next invalidated evaluation', async () => {
      const { state, evaluator, checkDb } = harness();
      state.consumerState = 'stopped';
      expect(await evaluator.get()).toMatchObject({ ready: false, workers: false });

      state.consumerState = 'running';
      evaluator.invalidate();

      expect(await evaluator.get()).toMatchObject({ ready: true, workers: true });
      expect(checkDb).toHaveBeenCalledTimes(2);
    });

    it('fails readiness on unreachable Redis when Redis is required', async () => {
      // Isolates the requireRedis term: workers report healthy, db is fine, so
      // Redis is the only thing that can decide the verdict.
      const { state, evaluator } = harness({
        requireRedis: true,
      });

      state.redis = false;
      expect(await evaluator.get()).toMatchObject({
        ready: false,
        db: true,
        redis: false,
        workers: false
      });
    });

    it('keeps admission closed without Redis even when direct Redis use is optional', async () => {
      const { state, evaluator } = harness({ requireRedis: false });

      state.redis = false;
      expect(await evaluator.get()).toMatchObject({
        ready: false,
        redis: false,
        workers: false,
      });
    });

    it('still fails readiness when workers are down for a reason other than Redis', async () => {
      const { state, evaluator } = harness({ requireRedis: false });
      state.workers = false;

      expect(await evaluator.get()).toMatchObject({ ready: false, redis: true, workers: false });
    });

    it('fails readiness on a database outage regardless of Redis being optional', async () => {
      const { state, evaluator } = harness({ requireRedis: false });

      state.db = false;
      expect(await evaluator.get()).toMatchObject({ ready: false, db: false });
    });

    it('stays closed before consumer declarations complete', async () => {
      const { evaluator } = harness({ workersInitialized: () => false });
      expect(await evaluator.get()).toMatchObject({ ready: false, workers: false });
    });
  });

  describe('read-only database (#11731)', () => {
    // A provider can flip Postgres to `default_transaction_read_only = on`
    // (storage exhaustion) while it keeps answering reads. `select 1` still
    // succeeds, so without a separate probe readiness reported ready while
    // every write failed with SQLSTATE 25006.
    it('reports a reachable but read-only database as not ready, with its own reason', async () => {
      const { state, evaluator } = harness();
      state.dbReadOnly = true;

      expect(await evaluator.get()).toMatchObject({
        ready: false,
        db: true,
        dbReadOnly: true,
        reason: 'db-read-only',
      });
    });

    it('recovers once the database accepts writes again', async () => {
      const { state, evaluator } = harness();
      state.dbReadOnly = true;
      expect(await evaluator.get()).toMatchObject({ ready: false, reason: 'db-read-only' });

      state.dbReadOnly = false;
      state.clock += 6_000;
      expect(await evaluator.get()).toMatchObject({ ready: true, dbReadOnly: false, reason: null });
    });

    it('does not run the read-only probe when the database is unreachable', async () => {
      const { state, evaluator, checkDbReadOnly } = harness();
      state.db = false;

      expect(await evaluator.get()).toMatchObject({ ready: false, db: false, dbReadOnly: false, reason: 'db' });
      expect(checkDbReadOnly).not.toHaveBeenCalled();
    });

    it('treats a failed read-only probe as unknown (not read-only) and reports the failure', async () => {
      const { evaluator, onProbeFailure, checkDbReadOnly } = harness();
      const failure = new Error('probe exploded');
      checkDbReadOnly.mockRejectedValueOnce(failure);

      expect(await evaluator.get()).toMatchObject({ ready: true, dbReadOnly: false });
      expect(onProbeFailure).toHaveBeenCalledWith('db-read-only', failure);
    });

    it('works without a read-only probe (worker role before wiring, older callers)', async () => {
      const { evaluator } = harness({ checkDbReadOnly: undefined });
      expect(await evaluator.get()).toMatchObject({ ready: true, dbReadOnly: false, reason: null });
    });
  });

  describe('deferred binary registration (#11731)', () => {
    it('reports a deferred binary registration without closing admission', async () => {
      const { evaluator } = harness({ binarySyncPending: () => true });
      expect(await evaluator.get()).toMatchObject({ ready: true, binarySyncPending: true, reason: null });
    });

    it('defaults to false when the process does not sync binaries', async () => {
      const { evaluator } = harness();
      expect(await evaluator.get()).toMatchObject({ binarySyncPending: false });
    });

    it('is false while draining', async () => {
      const { state, evaluator } = harness({ binarySyncPending: () => true });
      state.shuttingDown = true;
      expect(await evaluator.get()).toMatchObject({ binarySyncPending: false });
    });
  });

  describe('failure reason', () => {
    it('names the database first when it is unreachable', async () => {
      const { state, evaluator } = harness();
      state.db = false;
      state.redis = false;
      expect((await evaluator.get()).reason).toBe('db');
    });

    it('names Redis when the database is fine and Redis is down', async () => {
      const { state, evaluator } = harness();
      state.redis = false;
      expect((await evaluator.get()).reason).toBe('redis');
    });

    it('names pending workers when only the consumers are not runnable', async () => {
      const { state, evaluator } = harness();
      state.workers = false;
      expect((await evaluator.get()).reason).toBe('workers-pending');
    });

    it('is null when ready', async () => {
      const { evaluator } = harness();
      expect((await evaluator.get()).reason).toBeNull();
    });

    it('names the drain while shutting down', async () => {
      const { state, evaluator } = harness();
      state.shuttingDown = true;
      expect(await evaluator.get()).toMatchObject({ ready: false, reason: 'shutting-down', dbReadOnly: false });
    });
  });

  describe('caching', () => {
    it('serves the cached snapshot within the TTL without re-probing', async () => {
      const { state, evaluator, checkDb, checkRedis } = harness();

      await evaluator.get();
      state.clock += 4_999;
      await evaluator.get();
      await evaluator.get();

      expect(checkDb).toHaveBeenCalledTimes(1);
      expect(checkRedis).toHaveBeenCalledTimes(1);
    });

    it('re-probes once the TTL expires', async () => {
      const { state, evaluator, checkDb } = harness();

      await evaluator.get();
      state.clock += 5_001;
      await evaluator.get();

      expect(checkDb).toHaveBeenCalledTimes(2);
    });

    it('re-probes on every call when the TTL is zero', async () => {
      const { evaluator, checkDb } = harness({ ttlMs: 0 });

      await evaluator.get();
      await evaluator.get();

      expect(checkDb).toHaveBeenCalledTimes(2);
    });

    it('invalidate() forces the next call to re-probe', async () => {
      const { evaluator, checkDb } = harness();

      await evaluator.get();
      evaluator.invalidate();
      await evaluator.get();

      expect(checkDb).toHaveBeenCalledTimes(2);
    });

    it('does not let an evaluation invalidated mid-flight write its stale result back', async () => {
      // Boot ordering: a probe starts while workers are still registering,
      // initializeWorkers() finishes and invalidates, then the older
      // evaluation resolves. It must not re-cache the pre-invalidate answer.
      let release: (value: boolean) => void = () => {};
      const gate = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const checkDb = vi.fn(() => gate);
      const { state, evaluator } = harness({ checkDb });

      const stale = evaluator.get();
      state.workers = false; // the in-flight snapshot will carry workers:false
      evaluator.invalidate();
      release(true);
      await stale;

      // Workers came good; the next probe must re-evaluate rather than serve
      // the invalidated snapshot from cache.
      state.workers = true;
      const fresh = await evaluator.get();

      expect(fresh.workers).toBe(true);
      expect(checkDb).toHaveBeenCalledTimes(2);
    });
  });

  describe('single-flight', () => {
    it('collapses concurrent cache misses into a single probe pair', async () => {
      let releaseDb: (value: boolean) => void = () => {};
      const gate = new Promise<boolean>((resolve) => {
        releaseDb = resolve;
      });
      const checkDb = vi.fn(() => gate);

      const { evaluator, checkRedis } = harness({ checkDb });

      const inFlight = [evaluator.get(), evaluator.get(), evaluator.get()];
      releaseDb(true);
      const results = await Promise.all(inFlight);

      expect(checkDb).toHaveBeenCalledTimes(1);
      expect(checkRedis).toHaveBeenCalledTimes(1);
      expect(results.every((r) => r.ready)).toBe(true);
    });

    it('releases the slot after an evaluation settles', async () => {
      const { state, evaluator, checkDb } = harness();

      await Promise.all([evaluator.get(), evaluator.get()]);
      state.clock += 6_000;
      await evaluator.get();

      expect(checkDb).toHaveBeenCalledTimes(2);
    });

    it('is not wedged by a probe that throws — the next call still answers', async () => {
      // A wedged single-flight slot would silence /ready for the rest of the
      // process, which is a worse latch than the one this module removes.
      let shouldThrow = true;
      const checkDb = vi.fn(async () => {
        if (shouldThrow) throw new Error('pool exhausted');
        return true;
      });
      const { state, evaluator, onProbeFailure } = harness({ checkDb });

      expect(await evaluator.get()).toMatchObject({ ready: false, db: false });
      expect(onProbeFailure).toHaveBeenCalledWith('db', expect.any(Error));

      shouldThrow = false;
      state.clock += 6_000;
      expect(await evaluator.get()).toMatchObject({ ready: true, db: true });
    });
  });

  describe('probe deadlines', () => {
    it('counts a probe that never settles as unhealthy instead of hanging forever', async () => {
      // postgres.js has no pool-acquire timeout, so a saturated pool leaves the
      // query queued indefinitely. Without the deadline this call never
      // resolves and every later probe awaits the same dead promise.
      const { evaluator, onProbeFailure } = harness({
        checkDb: vi.fn(() => new Promise<boolean>(() => {})),
        probeTimeoutMs: 20
      });

      expect(await evaluator.get()).toMatchObject({ ready: false, db: false, redis: true });
      expect(onProbeFailure).toHaveBeenCalledWith('db', expect.any(Error));
    });

    it('keeps answering after a timed-out probe, and recovers when the probe does', async () => {
      let hang = true;
      const checkDb = vi.fn(() => (hang ? new Promise<boolean>(() => {}) : Promise.resolve(true)));
      const { state, evaluator } = harness({ checkDb, probeTimeoutMs: 20 });

      expect(await evaluator.get()).toMatchObject({ ready: false, db: false });

      hang = false;
      state.clock += 6_000;
      expect(await evaluator.get()).toMatchObject({ ready: true, db: true });
    });

    it('does not report a failure for a probe that finishes inside its deadline', async () => {
      const { evaluator, onProbeFailure } = harness({ probeTimeoutMs: 1_000 });

      await evaluator.get();

      expect(onProbeFailure).not.toHaveBeenCalled();
    });
  });

  // #14533 (the decision on #14260): /ready's database probes take ONE
  // permit, through a context that refuses a second probe while one still
  // holds its permit (db/index.ts withReadinessProbeDbContext).
  describe('one database permit (#14533)', () => {
    class Busy extends Error {}
    /** The contract of withReadinessProbeDbContext: one holder; a second call is refused at once. */
    type DbProbeContext = NonNullable<ReadinessEvaluatorOptions['dbProbeContext']>;
    function oneHolderContext() {
      let held = false;
      const dbProbeContext: DbProbeContext = async <T,>(work: () => Promise<T>): Promise<T> => {
        if (held) throw new Busy('a readiness probe still holds its permit');
        held = true;
        try {
          return await work();
        } finally {
          held = false;
        }
      };
      return { dbProbeContext, isHeld: () => held };
    }

    it('runs both database probes inside one context per evaluation', async () => {
      let inside = false;
      const seenInside: string[] = [];
      let contextCalls = 0;
      const dbProbeContext: DbProbeContext = async <T,>(work: () => Promise<T>): Promise<T> => {
        contextCalls += 1;
        inside = true;
        try { return await work(); } finally { inside = false; }
      };
      const { evaluator } = harness({
        dbProbeContext,
        checkDb: vi.fn(async () => { seenInside.push(`db:${inside}`); return true; }),
        checkDbReadOnly: vi.fn(async () => { seenInside.push(`ro:${inside}`); return false; }),
      });

      expect(await evaluator.get()).toMatchObject({ ready: true, db: true, dbReadOnly: false });
      expect(contextCalls).toBe(1);
      expect(seenInside).toEqual(['db:true', 'ro:true']);
    });

    it('a refused context is a not-ready database, reported, and the read-only probe does not run', async () => {
      const { evaluator, checkDb, checkDbReadOnly, onProbeFailure } = harness({
        dbProbeContext: async () => { throw new Busy('busy'); },
      });

      expect(await evaluator.get()).toMatchObject({ ready: false, db: false, dbReadOnly: false, reason: 'db' });
      expect(onProbeFailure).toHaveBeenCalledWith('db', expect.any(Busy));
      expect(checkDb).not.toHaveBeenCalled();
      expect(checkDbReadOnly).not.toHaveBeenCalled();
    });

    it('a context that never settles fails at the sum of the two deadlines it replaced', async () => {
      const { evaluator, onProbeFailure } = harness({
        dbProbeContext: () => new Promise<never>(() => {}),
        probeTimeoutMs: 20,
      });

      expect(await evaluator.get()).toMatchObject({ ready: false, db: false, reason: 'db' });
      expect(onProbeFailure).toHaveBeenCalledWith('db', expect.objectContaining({ message: expect.stringContaining('40ms') }));
    });

    // Round 3: an answered `select 1` is not a database that works. Ready only
    // once the context's COMMIT succeeded.
    it('is not ready when the work answered but the transaction never commits', async () => {
      const { evaluator, onProbeFailure } = harness({
        dbProbeContext: async <T,>(work: () => Promise<T>): Promise<T> => {
          await work();
          return new Promise<never>(() => {});
        },
        probeTimeoutMs: 20,
      });

      expect(await evaluator.get()).toMatchObject({ ready: false, db: false, dbReadOnly: false, reason: 'db' });
      expect(onProbeFailure).toHaveBeenCalledWith('db', expect.any(Error));
    });

    it('is not ready when the COMMIT fails after both probes answered', async () => {
      const commitFailed = new Error('commit failed');
      const { evaluator, onProbeFailure } = harness({
        dbProbeContext: async <T,>(work: () => Promise<T>): Promise<T> => {
          await work();
          throw commitFailed;
        },
      });

      expect(await evaluator.get()).toMatchObject({ ready: false, db: false, dbReadOnly: false, reason: 'db' });
      expect(onProbeFailure).toHaveBeenCalledWith('db', commitFailed);
    });

    it('reports read-only only from a committed probe', async () => {
      let commit!: () => void;
      const { state, evaluator } = harness({
        dbProbeContext: async <T,>(work: () => Promise<T>): Promise<T> => {
          const value = await work();
          await new Promise<void>((resolve) => { commit = resolve; });
          return value;
        },
        probeTimeoutMs: 1_000,
      });
      state.dbReadOnly = true;

      let settled = false;
      const answer = evaluator.get().then((snapshot) => { settled = true; return snapshot; });
      await vi.waitFor(() => expect(commit).toBeTypeOf('function'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled, 'answered before COMMIT').toBe(false);
      commit();
      expect(await answer).toMatchObject({ ready: false, db: true, dbReadOnly: true, reason: 'db-read-only' });
    });

    it('answers as before when the database is down, read-only, or its read-only probe fails', async () => {
      const down = harness({ dbProbeContext: oneHolderContext().dbProbeContext });
      down.state.db = false;
      expect(await down.evaluator.get()).toMatchObject({ ready: false, db: false, reason: 'db' });
      expect(down.checkDbReadOnly).not.toHaveBeenCalled();

      const readOnly = harness({ dbProbeContext: oneHolderContext().dbProbeContext });
      readOnly.state.dbReadOnly = true;
      expect(await readOnly.evaluator.get()).toMatchObject({ ready: false, db: true, dbReadOnly: true, reason: 'db-read-only' });

      const failing = harness({
        dbProbeContext: oneHolderContext().dbProbeContext,
        checkDbReadOnly: vi.fn(async () => { throw new Error('boom'); }),
      });
      expect(await failing.evaluator.get()).toMatchObject({ ready: true, db: true, dbReadOnly: false });
      expect(failing.onProbeFailure).toHaveBeenCalledWith('db-read-only', expect.any(Error));
    });

    it('a read-only probe that hangs keeps the transaction from committing: not ready', async () => {
      // On a live server statement_timeout ends that query first, and it then
      // counts as failed (not read-only, ready) as in the case above.
      const { evaluator, onProbeFailure } = harness({
        dbProbeContext: oneHolderContext().dbProbeContext,
        checkDbReadOnly: vi.fn(() => new Promise<boolean>(() => {})),
        probeTimeoutMs: 20,
      });

      expect(await evaluator.get()).toMatchObject({ ready: false, db: false, dbReadOnly: false, reason: 'db' });
      expect(onProbeFailure).toHaveBeenCalledWith('db', expect.any(Error));
    });

    it('a timed-out evaluation does not overlap the next: no second query while the first still runs', async () => {
      let finishHang!: (ok: boolean) => void;
      let hang = true;
      const checkDb = vi.fn(() => (hang
        ? new Promise<boolean>((resolve) => { finishHang = resolve; })
        : Promise.resolve(true)));
      const context = oneHolderContext();
      const { state, evaluator, onProbeFailure } = harness({ dbProbeContext: context.dbProbeContext, checkDb, probeTimeoutMs: 20 });

      expect(await evaluator.get()).toMatchObject({ ready: false, db: false, reason: 'db' });
      expect(context.isHeld(), 'the timed-out query still holds its permit').toBe(true);

      // The next evaluation, as today, answers not-ready on time; it runs no query of its own.
      hang = false;
      state.clock += 6_000;
      expect(await evaluator.get()).toMatchObject({ ready: false, db: false, reason: 'db' });
      expect(checkDb).toHaveBeenCalledTimes(1);
      expect(onProbeFailure).toHaveBeenLastCalledWith('db', expect.any(Busy));

      // Once the first query ends, the permit is free and the next evaluation probes again.
      finishHang(true);
      await vi.waitFor(() => expect(context.isHeld()).toBe(false));
      state.clock += 6_000;
      expect(await evaluator.get()).toMatchObject({ ready: true, db: true });
      expect(checkDb).toHaveBeenCalledTimes(2);
    });

    it('without a context the probes run as before, each opening its own', async () => {
      const { evaluator, checkDb, checkDbReadOnly } = harness();
      expect(await evaluator.get()).toMatchObject({ ready: true });
      expect(checkDb).toHaveBeenCalledTimes(1);
      expect(checkDbReadOnly).toHaveBeenCalledTimes(1);
    });
  });

  describe('shutdown', () => {
    it('reports not-ready without probing, even with a warm ready cache', async () => {
      const { state, evaluator, checkDb, checkRedis } = harness();

      expect((await evaluator.get()).ready).toBe(true);
      checkDb.mockClear();
      checkRedis.mockClear();

      state.shuttingDown = true;

      const draining = await evaluator.get();
      expect(draining).toMatchObject({ ready: false, db: false, redis: false, workers: false });
      expect(checkDb).not.toHaveBeenCalled();
      expect(checkRedis).not.toHaveBeenCalled();
    });

    it('still advances checkedAt while draining', async () => {
      // A frozen checkedAt is the exact symptom operators used to diagnose
      // #2974, so the drain response must not reintroduce one.
      const { state, evaluator } = harness();
      state.shuttingDown = true;

      const first = await evaluator.get();
      state.clock += 1_000;
      const second = await evaluator.get();

      expect(second.checkedAt).not.toBe(first.checkedAt);
    });

    it('does not resurrect a pre-shutdown cached snapshot after the drain begins', async () => {
      const { state, evaluator } = harness();

      await evaluator.get();
      state.shuttingDown = true;
      await evaluator.get();
      // Even if the flag were somehow cleared, the stale cache must be gone.
      state.shuttingDown = false;
      state.db = false;

      expect((await evaluator.get()).ready).toBe(false);
    });
  });
});
