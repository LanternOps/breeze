// apps/api/src/db/poolAdmissionWiring.test.ts
/**
 * #8143 — the admission gate at the REAL context openers, on top of #8229's
 * acquire/prologue budgets. drizzle is faked (as in prologueDeadlineWiring.test.ts)
 * so a transaction can be made to hang, or to settle late, on demand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { drizzleFactory, transactionImpl } = vi.hoisted(() => {
  const transactionImpl = vi.fn();
  const drizzleFactory = vi.fn(() => ({
    transaction: (fn: (tx: unknown) => Promise<unknown>) => transactionImpl(fn),
  }));
  return { drizzleFactory, transactionImpl };
});

vi.mock('drizzle-orm/postgres-js', () => ({ drizzle: drizzleFactory }));
vi.mock('postgres', () => ({
  default: vi.fn(() => Object.assign(vi.fn(), {
    options: { parsers: {}, serializers: {} },
    end: vi.fn(() => Promise.resolve()),
  })),
}));
vi.mock('./wedgedBackends', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./wedgedBackends')>()),
  requestWedgedBackendReclaim: vi.fn(() => null),
}));

const originalEnv = { ...process.env };

/** Emulates postgres.js: the callback's rejection is the transaction's rejection. */
function runCallback(tx: unknown) {
  return (fn: (t: unknown) => Promise<unknown>) => fn(tx);
}

const okTx = () => ({ execute: vi.fn(() => Promise.resolve([])) });

describe('#8143 pool admission wiring', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
    process.env.DATABASE_URL_APP = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
    process.env.DB_ACCESS_CONTEXT_PROLOGUE_TIMEOUT_MS = '15000';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('a request that times out waiting for a permit never reaches the driver', async () => {
    process.env.DB_POOL_MAX = '1';
    process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '1000';
    let finishHolder!: () => void;
    const holderCommit = new Promise<void>((resolve) => { finishHolder = resolve; });
    transactionImpl.mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => {
      const value = await fn(okTx());
      await holderCommit; // COMMIT in flight: the holder keeps its permit
      return value;
    });
    const db = await import('./index');

    const holder = db.withSystemDbAccessContext(async () => 'held');
    const waiter = db.withSystemDbAccessContext(async () => 'never');
    const assertion = expect(waiter).rejects.toBeInstanceOf(db.DbPoolAcquireTimeoutError);
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    expect(transactionImpl).toHaveBeenCalledTimes(1);
    expect(db.getRequestPoolAdmission()!.totals().cancelledWaiters).toBe(1);
    finishHolder();
    await expect(holder).resolves.toBe('held');
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
  });

  it('holds an abandoned permit until the late prologue settles, then hands it on', async () => {
    process.env.DB_POOL_MAX = '1';
    process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '10000';
    const lateTx = { execute: vi.fn(() => new Promise((resolve) => setTimeout(() => resolve([]), 20_000))) };
    transactionImpl.mockImplementationOnce(runCallback(lateTx));
    transactionImpl.mockImplementationOnce(runCallback(okTx()));
    const db = await import('./index');
    const fn = vi.fn(async () => 'rows');

    const first = db.withSystemDbAccessContext(fn);
    const firstAssertion = expect(first).rejects.toBeInstanceOf(db.DbAccessContextPrologueTimeoutError);
    await vi.advanceTimersByTimeAsync(15_000);
    await firstAssertion;
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 1, abandoned: 1, effectivePermits: 0 });

    const second = db.withSystemDbAccessContext(async () => 'second');
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(second).resolves.toBe('second');
    expect(fn).not.toHaveBeenCalled();
    expect(db.getRequestPoolAdmission()!.totals().abandonedReturned.rollback).toBe(1);
  });

  it('never commits an abandoned transaction, even when caller code swallows the inner timeout', async () => {
    process.env.DB_POOL_MAX = '4';
    let statements = 0;
    const tx = {
      // Statement 1: outer system prologue. Statement 2: the narrowing prologue, which wedges.
      execute: vi.fn(() => (++statements === 2 ? new Promise(() => {}) : Promise.resolve([]))),
    };
    let transactionOutcome: 'committed' | 'rolled-back' | null = null;
    transactionImpl.mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => {
      try {
        const value = await fn(tx);
        transactionOutcome = 'committed';
        return value;
      } catch (err) {
        transactionOutcome = 'rolled-back';
        throw err;
      }
    });
    const db = await import('./index');

    const caller = db.withSystemDbAccessContext(async () => {
      try {
        await db.withResolvedDbAccessContext(
          async () => ({ context: { ...db.SYSTEM_DB_ACCESS_CONTEXT, scope: 'organization', orgId: null, accessibleOrgIds: [] }, value: 1 }),
          async () => 'inner',
        );
      } catch {
        // swallowed on purpose: the hazard under test
      }
      return 'swallowed';
    });
    const assertion = expect(caller).rejects.toBeInstanceOf(db.DbAccessContextPrologueTimeoutError);
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    await vi.advanceTimersByTimeAsync(1);
    expect(transactionOutcome).toBe('rolled-back');
  });

  it('starts deferred after-exit work only after an abandoned transaction has actually settled', async () => {
    process.env.DB_POOL_MAX = '4';
    let finishRollback!: () => void;
    const rollbackDone = new Promise<void>((resolve) => { finishRollback = resolve; });
    let statements = 0;
    const tx = {
      execute: vi.fn(() => (++statements === 2 ? new Promise(() => {}) : Promise.resolve([]))),
    };
    transactionImpl.mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => {
      try {
        return await fn(tx);
      } catch (err) {
        await rollbackDone; // ROLLBACK still in flight after the caller was released
        throw err;
      }
    });
    const db = await import('./index');
    const task = vi.fn();
    const caller = db.withSystemDbAccessContext(async () => {
      db.runAfterDbContextExit('wiring.after', task);
      await db.withResolvedDbAccessContext(
        async () => ({ context: { ...db.SYSTEM_DB_ACCESS_CONTEXT, scope: 'organization', orgId: null, accessibleOrgIds: [] }, value: 1 }),
        async () => 'inner',
      );
      return 'unreachable';
    });
    const assertion = expect(caller).rejects.toBeInstanceOf(db.DbAccessContextPrologueTimeoutError);
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    // The caller is released, but the transaction has not settled: not yet.
    expect(task).not.toHaveBeenCalled();
    finishRollback();
    await vi.advanceTimersByTimeAsync(1);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('names the number of audit entries an abandoned transaction still holds (#14783)', async () => {
    process.env.DB_POOL_MAX = '4';
    let statements = 0;
    transactionImpl.mockImplementationOnce(runCallback({
      execute: vi.fn(() => (++statements === 2 ? new Promise(() => {}) : Promise.resolve([]))),
    }));
    const db = await import('./index');
    const { currentFrame } = await import('./transactionScope');
    const caller = db.withSystemDbAccessContext(async () => {
      currentFrame()!.scope.remembered = 3;
      await db.withResolvedDbAccessContext(
        async () => ({ context: { ...db.SYSTEM_DB_ACCESS_CONTEXT, scope: 'organization', orgId: null, accessibleOrgIds: [] }, value: 1 }),
        async () => 'inner',
      );
    });
    const assertion = expect(caller).rejects.toBeInstanceOf(db.DbAccessContextPrologueTimeoutError);
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    expect(vi.mocked(console.warn).mock.calls.flat().join(' ')).toContain('was abandoned with 3 audit entr(ies)');
  });

  it('releases the permit of a transaction whose error cannot be read, and reports its end as unknown (#14783)', async () => {
    process.env.DB_POOL_MAX = '1';
    const db = await import('./index');
    const { currentFrame } = await import('./transactionScope');
    // Read by the classification only, so the permit must already be back by then.
    const permitsInUse: number[] = [];
    const unreadable = Object.defineProperty(new Error('x'), 'name', {
      get() {
        permitsInUse.push(db.getRequestPoolAdmission()!.snapshot().inUse);
        throw new Error('no name');
      },
    });
    transactionImpl.mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => {
      await fn(okTx());
      throw unreadable;
    });
    const onEnd = vi.fn(() => undefined);
    const outcome = await db.withSystemDbAccessContext(async () => { currentFrame()!.scope.onEnd = onEnd; })
      .then(() => 'resolved', (err: unknown) => (err === unreadable ? 'the original error' : 'another error'));
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe('the original error');
    expect(permitsInUse).toEqual([0]);
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
    expect(onEnd.mock.calls).toEqual([['unknown']]);
  });

  it('a nested escalation is admitted from the reserve while two parents hold the top-level permits', async () => {
    process.env.DB_POOL_MAX = '3';
    process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '1000';
    transactionImpl.mockImplementation(runCallback(okTx()));
    const db = await import('./index');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const parentA = db.withSystemDbAccessContext(async () => {
      await gate;
      return 'a';
    });
    const parentB = db.withSystemDbAccessContext(() =>
      db.runOutsideDbContext(() => db.withSystemDbAccessContext(async () => 'nested')),
    );
    // Treated as top-level, the nested open would sit behind the cap
    // (permits - reserve = 2) and fail with DbPoolAcquireTimeoutError.
    const outcome = parentB.then((value) => value, (err: unknown) => (err as Error).name);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcome).toBe('nested');
    release();
    await expect(parentA).resolves.toBe('a');
  });
  it('releases a permit whose connection arrives after the acquire budget expired', async () => {
    // The gate granted the permit inside the budget, but the driver handed the
    // connection over late: acquisition.acquired() refuses it with
    // DbPoolAcquireAbortedError. The permit must come back, or it leaks forever.
    process.env.DB_POOL_MAX = '1';
    process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '15000';
    let callbackRejection: unknown;
    transactionImpl.mockImplementationOnce(
      (fn: (t: unknown) => Promise<unknown>) =>
        new Promise((resolve, reject) => {
          setTimeout(() => {
            Promise.resolve()
              .then(() => fn(okTx()))
              .then(resolve, (err: unknown) => {
                callbackRejection = err;
                reject(err);
              });
          }, 20_000);
        }),
    );
    transactionImpl.mockImplementationOnce(runCallback(okTx()));
    const db = await import('./index');

    const late = db.withSystemDbAccessContext(async () => 'never');
    const assertion = expect(late).rejects.toBeInstanceOf(db.DbPoolAcquireTimeoutError);
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    // Still held: the driver has not handed the connection over yet.
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 1 });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(callbackRejection).toBeInstanceOf(db.DbPoolAcquireAbortedError);
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0, abandoned: 0 });
    await expect(db.withSystemDbAccessContext(async () => 'next')).resolves.toBe('next');
  });

  it('acquire expiry with a GRANTED permit marks it abandoned (not reclaim-tracked) until the late connection is refused', async () => {
    // The gate granted the permit, but BEGIN is still queued in the driver when
    // the acquire budget expires. The permit is genuinely held: it must show as
    // abandoned (effective_permits, the alert) until the transaction settles.
    process.env.DB_POOL_MAX = '1';
    process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '10000';
    let callbackRejection: unknown;
    transactionImpl.mockImplementationOnce(
      (fn: (t: unknown) => Promise<unknown>) =>
        new Promise((resolve, reject) => {
          setTimeout(() => {
            Promise.resolve()
              .then(() => fn(okTx()))
              .then(resolve, (err: unknown) => {
                callbackRejection = err;
                reject(err);
              });
          }, 20_000);
        }),
    );
    transactionImpl.mockImplementationOnce(runCallback(okTx()));
    const db = await import('./index');
    const { requestWedgedBackendReclaim } = await import('./wedgedBackends');

    const late = db.withSystemDbAccessContext(async () => 'never');
    const assertion = expect(late).rejects.toBeInstanceOf(db.DbPoolAcquireTimeoutError);
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    const admission = db.getRequestPoolAdmission()!;
    expect(admission.snapshot()).toMatchObject({ inUse: 1, abandoned: 1, effectivePermits: 0 });
    expect(admission.totals().abandoned).toBe(1);
    const lines = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    const acquireLine = lines.find((l) => l.includes('[db-pool-acquire]'));
    expect(acquireLine).toContain('abandoned');
    expect(acquireLine).not.toContain('nothing is wedged');

    // The late connection arrives: refused, rolled back, permit returned once.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(callbackRejection).toBeInstanceOf(db.DbPoolAcquireAbortedError);
    expect(admission.snapshot()).toMatchObject({ inUse: 0, waiting: 0, abandoned: 0, effectivePermits: 1 });
    expect(admission.totals()).toMatchObject({ abandoned: 1, abandonedReturned: { rollback: 1, 'connection-closed': 0 } });
    // Never tracked for wedged-backend reclaim: its predicate cannot match a hung BEGIN.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(requestWedgedBackendReclaim).not.toHaveBeenCalled();
    await expect(db.withSystemDbAccessContext(async () => 'next')).resolves.toBe('next');
  });

  it('logs the after-exit tasks an abandoned transaction is still holding', async () => {
    process.env.DB_POOL_MAX = '4';
    let statements = 0;
    const tx = {
      execute: vi.fn(() => (++statements === 2 ? new Promise(() => {}) : Promise.resolve([]))),
    };
    transactionImpl.mockImplementationOnce(runCallback(tx));
    const db = await import('./index');
    const caller = db.withSystemDbAccessContext(async () => {
      db.runAfterDbContextExit('wiring.held-a', vi.fn());
      db.runAfterDbContextExit('wiring.held-b', vi.fn());
      await db.withResolvedDbAccessContext(
        async () => ({ context: { ...db.SYSTEM_DB_ACCESS_CONTEXT, scope: 'organization', orgId: null, accessibleOrgIds: [] }, value: 1 }),
        async () => 'inner',
      );
      return 'unreachable';
    });
    const assertion = expect(caller).rejects.toBeInstanceOf(db.DbAccessContextPrologueTimeoutError);
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    const lines = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    const held = lines.filter((l) => l.includes('wiring.held-a'));
    expect(held).toHaveLength(1);
    expect(held[0]).toContain('wiring.held-b');
  });

  it('a throwing release on the settle path is logged, never an unhandled rejection', async () => {
    process.env.DB_POOL_MAX = '3';
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.doMock('./poolAdmission', async (importOriginal) => {
      const actual = await importOriginal<typeof import('./poolAdmission')>();
      return {
        ...actual,
        createPoolAdmission: (input: Parameters<typeof actual.createPoolAdmission>[0]) => {
          const real = actual.createPoolAdmission(input);
          return {
            ...real,
            acquire: async (...args: Parameters<typeof real.acquire>) => {
              const slot = await real.acquire(...args);
              return Object.create(slot, {
                release: {
                  value: (settlement: Parameters<typeof slot.release>[0]) => {
                    slot.release(settlement);
                    throw new Error('release blew up');
                  },
                },
              });
            },
          };
        },
      };
    });
    try {
      transactionImpl.mockImplementation(runCallback(okTx()));
      const db = await import('./index');
      await expect(db.withSystemDbAccessContext(async () => 'ok')).resolves.toBe('ok');
      await new Promise((resolve) => process.nextTick(resolve));
      await vi.advanceTimersByTimeAsync(10);
      expect(unhandled).toEqual([]);
      expect(errorSpy.mock.calls.map((c) => String(c[0])).some((l) => l.includes('[db-pool-admission]'))).toBe(true);
    } finally {
      vi.doUnmock('./poolAdmission');
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('never commits an abandoned withArchivedOrgReadContext transaction, even when caller code swallows the inner timeout', async () => {
    process.env.DB_POOL_MAX = '4';
    let statements = 0;
    const tx = {
      // 1: SET TRANSACTION READ ONLY. 2: archived prologue. 3: narrowing prologue, which wedges.
      execute: vi.fn(() => (++statements === 3 ? new Promise(() => {}) : Promise.resolve([]))),
    };
    let transactionOutcome: 'committed' | 'rolled-back' | null = null;
    transactionImpl.mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => {
      try {
        const value = await fn(tx);
        transactionOutcome = 'committed';
        return value;
      } catch (err) {
        transactionOutcome = 'rolled-back';
        throw err;
      }
    });
    const db = await import('./index');

    const caller = db.withArchivedOrgReadContext(['00000000-0000-4000-8000-000000000001'], async () => {
      try {
        await db.withResolvedDbAccessContext(
          async () => ({ context: { ...db.SYSTEM_DB_ACCESS_CONTEXT, scope: 'organization', orgId: null, accessibleOrgIds: [] }, value: 1 }),
          async () => 'inner',
        );
      } catch {
        // swallowed on purpose: the hazard under test
      }
      return 'swallowed';
    });
    const assertion = expect(caller).rejects.toBeInstanceOf(db.DbAccessContextPrologueTimeoutError);
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    await vi.advanceTimersByTimeAsync(1);
    expect(transactionOutcome).toBe('rolled-back');
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, abandoned: 0 });
  });

  it('inner contexts join the held one: no second permit, no self-deadlock at DB_POOL_MAX=1', async () => {
    process.env.DB_POOL_MAX = '1';
    process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '1000';
    transactionImpl.mockImplementation(runCallback(okTx()));
    const db = await import('./index');
    const outcome = db
      .withSystemDbAccessContext(() =>
        db.withDbAccessContext({ ...db.SYSTEM_DB_ACCESS_CONTEXT, scope: 'organization', orgId: null, accessibleOrgIds: [] }, () =>
          db.withSystemDbAccessContext(async () => 'inner'),
        ),
      )
      .then((value) => value, (err: unknown) => (err as Error).name);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcome).toBe('inner');
    expect(transactionImpl).toHaveBeenCalledTimes(1);
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
  });

  it('a synchronous throw from the opener releases the permit', async () => {
    process.env.DB_POOL_MAX = '1';
    process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '1000';
    const boom = new Error('driver threw synchronously');
    transactionImpl.mockImplementationOnce(() => { throw boom; });
    transactionImpl.mockImplementationOnce(runCallback(okTx()));
    const db = await import('./index');
    await expect(db.withSystemDbAccessContext(async () => 'never')).rejects.toBe(boom);
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
    const next = db.withSystemDbAccessContext(async () => 'next').then((v) => v, (err: unknown) => (err as Error).name);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await next).toBe('next');
  });

  it('a transaction rejection reaches the caller only: no derived promise rejects unhandled', async () => {
    process.env.DB_POOL_MAX = '3';
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      transactionImpl.mockImplementation(runCallback(okTx()));
      const db = await import('./index');
      const boom = new Error('device organization mismatch');
      // Top-level, and a nested escalation from inside a held context (the
      // runOutsideDbContext(() => withSystemDbAccessContext(...)) shape).
      await expect(db.withSystemDbAccessContext(async () => { throw boom; })).rejects.toBe(boom);
      await expect(db.withSystemDbAccessContext(async () =>
        db.runOutsideDbContext(() => db.withSystemDbAccessContext(async () => { throw boom; })),
      )).rejects.toBe(boom);
      // Let Node's unhandled-rejection pass run (it follows the microtask drain).
      await new Promise((resolve) => process.nextTick(resolve));
      await vi.advanceTimersByTimeAsync(10);
      expect(unhandled).toEqual([]);
      expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, abandoned: 0 });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('warns once at startup when the request pool is too small for a nested reserve', async () => {
    process.env.DB_POOL_MAX = '2';
    await import('./index');
    const lines = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes('no nested-escalation reserve'))).toHaveLength(1);
  });

  it('warns once at startup when a console-serving pool is below 10 (#13656 W5p)', async () => {
    process.env.DB_POOL_MAX = '9';
    await import('./index');
    const lines = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes('console-serving process') && l.includes('pre-auth cap 1'))).toHaveLength(1);
  });

  it('does not warn about the nested reserve at the default pool size', async () => {
    delete process.env.DB_POOL_MAX;
    await import('./index');
    const lines = vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes('no nested-escalation reserve'))).toHaveLength(0);
  });

  it('closeDb stops the abandoned-slot reclaim scheduler, and is idempotent', async () => {
    process.env.DB_POOL_MAX = '1';
    process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '10000';
    // A prologue that never settles: the permit stays abandoned and tracked.
    const wedgedTx = { execute: vi.fn(() => new Promise(() => {})) };
    transactionImpl.mockImplementationOnce(runCallback(wedgedTx));
    const db = await import('./index');
    const { requestWedgedBackendReclaim } = await import('./wedgedBackends');

    const first = db.withSystemDbAccessContext(async () => 'never');
    const assertion = expect(first).rejects.toBeInstanceOf(db.DbAccessContextPrologueTimeoutError);
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ abandoned: 1 });

    await db.closeDb();
    await db.closeDb();
    // Well past eligibility (prologue budget + margin): nothing may fire.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(requestWedgedBackendReclaim).not.toHaveBeenCalled();
  });
  describe('#8840 pool lanes', () => {
    it('charges a top-level context to the lane store, a nested one to its parent, and no store to background', async () => {
      process.env.DB_POOL_MAX = '10';
      transactionImpl.mockImplementation(runCallback(okTx()));
      const db = await import('./index');
      const { runWithPoolLane, markPoolLaneSettled, getPoolLaneStore } = await import('./poolLane');
      const lanes: Array<[string, string | undefined, boolean | undefined]> = [];
      const acquire = vi.spyOn(db.getRequestPoolAdmission()!, 'acquire');
      const record = () => {
        const call = acquire.mock.calls.at(-1)!;
        lanes.push([call[0], call[1]?.lane, call[1]?.nested]);
      };

      await db.withSystemDbAccessContext(async () => 'bg');
      record();
      await runWithPoolLane('interactive', () => db.withSystemDbAccessContext(async () => {
        record();
        // A nested escalation from an interactive parent, opened from an agent store:
        // the PARENT's lane wins.
        await runWithPoolLane('agent', () => db.runOutsideDbContext(() => db.withSystemDbAccessContext(async () => 'n')));
        record();
      }));
      await runWithPoolLane('agent', () => db.withSystemDbAccessContext(async () => 'a'));
      record();
      await runWithPoolLane('interactive', async () => {
        markPoolLaneSettled(getPoolLaneStore());
        await db.withSystemDbAccessContext(async () => 'detached');
      });
      record();
      await runWithPoolLane('interactive', () => db.withSystemDbAccessContext(async () => 'login'), { unauthenticated: true });
      const login = acquire.mock.calls.at(-1)![1];

      expect(lanes.map(([, lane, nested]) => [lane, nested])).toEqual([
        ['background', false],
        ['interactive', false],
        ['interactive', true],
        ['agent', false],
        ['background', false],
      ]);
      expect(login).toMatchObject({ lane: 'interactive', unauthenticated: true, nested: false });
    });

    it('a context still queued when its response closes loses the interactive lane; live and nested work keep theirs', async () => {
      process.env.DB_POOL_MAX = '10';
      transactionImpl.mockImplementation(runCallback(okTx()));
      const db = await import('./index');
      const { runWithPoolLane, markPoolLaneSettled, getPoolLaneStore } = await import('./poolLane');
      const gate = db.getRequestPoolAdmission()!;
      const order: string[] = [];
      const run = (label: string) => db.withSystemDbAccessContext(async () => { order.push(label); });

      // A live interactive request holds one permit; its nested escalation queues below.
      let openNested!: () => void;
      const nestedGo = new Promise<void>((resolve) => { openNested = resolve; });
      let closingStore: ReturnType<typeof getPoolLaneStore>;
      const parent = runWithPoolLane('interactive', () => {
        closingStore = getPoolLaneStore();
        return db.withSystemDbAccessContext(async () => {
          await nestedGo;
          await db.runOutsideDbContext(() => run('nested'));
        });
      });
      await vi.advanceTimersByTimeAsync(0);
      const held = [];
      for (let i = 0; i < 8; i += 1) held.push(await gate.acquire(`ui-${i}`, { lane: 'interactive' }));
      held.push(await gate.acquire('nested-held', { lane: 'interactive', nested: true }));
      expect(gate.snapshot()).toMatchObject({ inUse: 10, waiting: 0 });
      openNested();

      const agent = runWithPoolLane('agent', () => run('agent'));
      // Fire-and-forget work (an audit write) whose response is about to close.
      let detachedStore: ReturnType<typeof getPoolLaneStore>;
      const detached = runWithPoolLane('interactive', () => {
        detachedStore = getPoolLaneStore();
        return run('detached');
      });
      const live = runWithPoolLane('interactive', () => run('live'));
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.snapshot().lanes).toMatchObject({ interactive: { waiting: 3 }, agent: { waiting: 1 } });

      markPoolLaneSettled(detachedStore);
      markPoolLaneSettled(closingStore);
      expect(gate.snapshot().lanes).toMatchObject({
        interactive: { waiting: 2 }, // the nested escalation and the live request
        agent: { waiting: 1 },
        background: { waiting: 1 },
      });

      for (const slot of held) slot.release('resolved');
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all([parent, agent, detached, live]);
      expect(order).toEqual(['nested', 'live', 'agent', 'detached']);
    });

    it.each(['parent commits first', 'response closes first'])('un-awaited nested work left queued by a finished request goes behind the live console (%s)', async (first) => {
      process.env.DB_POOL_MAX = '5';
      transactionImpl.mockImplementation(runCallback(okTx()));
      const db = await import('./index');
      const { runWithPoolLane, markPoolLaneSettled, getPoolLaneStore } = await import('./poolLane');
      const gate = db.getRequestPoolAdmission()!;
      const order: string[] = [];
      let finishAudit!: () => void;
      const auditGo = new Promise<void>((resolve) => { finishAudit = resolve; });

      const agents = [];
      for (let i = 0; i < 3; i += 1) agents.push(await gate.acquire(`agent-${i}`, { lane: 'agent' }));
      agents.push(await gate.acquire('agent-nested', { lane: 'agent', nested: true }));
      // A bulk route: one audit write per device, none awaited, each opening its own nested context.
      let store: ReturnType<typeof getPoolLaneStore>;
      let commit!: () => void;
      const commitGo = new Promise<void>((resolve) => { commit = resolve; });
      const audits: Promise<void>[] = [];
      const bulk = runWithPoolLane('interactive', () => {
        store = getPoolLaneStore();
        return db.withSystemDbAccessContext(async () => {
          for (const label of ['audit-1', 'audit-2']) {
            audits.push(db.runOutsideDbContext(() => db.withSystemDbAccessContext(async () => {
              order.push(label);
              await auditGo;
            })));
          }
          await commitGo;
        });
      });
      await vi.advanceTimersByTimeAsync(0);
      const live = runWithPoolLane('interactive', () => db.withSystemDbAccessContext(async () => { order.push('console'); }));
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.snapshot()).toMatchObject({ inUse: 5, lanes: { interactive: { waiting: 3 } } });

      if (first === 'response closes first') markPoolLaneSettled(store);
      commit();
      await bulk;
      await vi.advanceTimersByTimeAsync(0);
      if (first === 'parent commits first') markPoolLaneSettled(store);
      finishAudit();
      await vi.advanceTimersByTimeAsync(0);
      await live;
      expect(order).toEqual(first === 'parent commits first' ? ['audit-1', 'console'] : ['console']);

      for (const slot of agents) slot.release('resolved');
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all(audits);
      expect(order).toHaveLength(3);
      expect(gate.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
    });

    it('sizes the interactive reserve from DB_POOL_INTERACTIVE_RESERVE, warning on a bad value', async () => {
      process.env.DB_POOL_MAX = '35';
      process.env.DB_POOL_INTERACTIVE_RESERVE = 'lots';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const db = await import('./index');
      expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ interactiveReserve: 7, sharedCapacity: 27 });
      expect(warn.mock.calls.some(([line]) => String(line).includes('DB_POOL_INTERACTIVE_RESERVE'))).toBe(true);

      vi.resetModules();
      process.env.DB_POOL_INTERACTIVE_RESERVE = '0';
      warn.mockClear();
      const killSwitched = await import('./index');
      expect(killSwitched.getRequestPoolAdmission()!.snapshot()).toMatchObject({ interactiveReserve: 0, sharedCapacity: 34 });
      expect(warn.mock.calls.some(([line]) => String(line).includes('interactive reserve is disabled'))).toBe(true);
    });

    it('a worker-role process keeps the whole pool shared, without a warning', async () => {
      process.env.DB_POOL_MAX = '35';
      process.env.BREEZE_ROLE = 'worker';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const db = await import('./index');
      expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ interactiveReserve: 0, sharedCapacity: 34 });
      expect(warn.mock.calls.some(([line]) => String(line).includes('interactive reserve'))).toBe(false);
    });
  });
});
