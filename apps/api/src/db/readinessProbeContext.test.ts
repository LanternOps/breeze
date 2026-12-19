// apps/api/src/db/readinessProbeContext.test.ts
/**
 * #14533 (the decision on #14260): `/ready`'s database probes take ONE capped
 * interactive permit with a bounded acquisition deadline, at the real opener
 * and the real admission gate. drizzle is faked as in poolAdmissionWiring.test.ts,
 * so a transaction can be made to hang on demand.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

const okTx = () => ({ execute: vi.fn(() => Promise.resolve([])) });

/** Transactions that run their callback, then hold their permit until released. */
function holdingTransactions() {
  const releases: Array<() => void> = [];
  transactionImpl.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => {
    const value = await fn(okTx());
    await new Promise<void>((resolve) => { releases.push(resolve); });
    return value;
  });
  return { releaseAll: () => { for (const release of releases.splice(0)) release(); } };
}

describe('withReadinessProbeDbContext (#14533)', () => {
  // The first import transforms the whole db module graph: slow on a loaded host.
  beforeAll(async () => {
    process.env.DATABASE_URL = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
    await import('./index');
  }, 120_000);

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
    process.env.DATABASE_URL_APP = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
    process.env.DB_ACCESS_CONTEXT_PROLOGUE_TIMEOUT_MS = '15000';
    process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '10000';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('holds at most one permit: a probe while one is held is refused at once, and a user still gets a permit', async () => {
    process.env.DB_POOL_MAX = '10';
    const { releaseAll } = holdingTransactions();
    const db = await import('./index');
    const { runWithPoolLane } = await import('./poolLane');

    const first = db.withReadinessProbeDbContext(async () => 'probe', { acquireTimeoutMs: 1_000, deadlineMs: 6_000 });
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i += 1) {
      await expect(db.withReadinessProbeDbContext(async () => 'again', { acquireTimeoutMs: 1_000, deadlineMs: 6_000 }))
        .rejects.toBeInstanceOf(db.ReadinessProbeBusyError);
    }
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({
      inUse: 1,
      waiting: 0,
      lanes: { interactive: { inUse: 1, waiting: 0 } },
    });

    // An interactive user request is admitted beside the one probe permit.
    const user = runWithPoolLane('interactive', () => db.withSystemDbAccessContext(async () => 'user'));
    await vi.advanceTimersByTimeAsync(0);
    expect(db.getRequestPoolAdmission()!.snapshot().lanes.interactive.inUse).toBe(2);

    releaseAll();
    await expect(first).resolves.toBe('probe');
    await expect(user).resolves.toBe('user');
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
  });

  it('is granted while background work fills every permit it may hold', async () => {
    // P = 10: nested reserve 1, interactive reserve 2, shared 7.
    process.env.DB_POOL_MAX = '10';
    const { releaseAll } = holdingTransactions();
    const db = await import('./index');

    const background = Array.from({ length: 7 }, () => db.withSystemDbAccessContext(async () => 'bg'));
    await vi.advanceTimersByTimeAsync(0);
    const queued = db.withSystemDbAccessContext(async () => 'queued');
    await vi.advanceTimersByTimeAsync(0);
    expect(db.getRequestPoolAdmission()!.snapshot().lanes.background).toEqual({ inUse: 7, waiting: 1 });

    const probe = db.withReadinessProbeDbContext(async () => 'probe', { acquireTimeoutMs: 1_000, deadlineMs: 6_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(db.getRequestPoolAdmission()!.snapshot().lanes.interactive.inUse).toBe(1);

    releaseAll();
    await expect(probe).resolves.toBe('probe');
    releaseAll();
    await Promise.all([...background, queued]);
  });

  /**
   * The probe's hard deadline (#14533 round 3): a hung BEGIN, query or COMMIT
   * releases the permit within `deadlineMs`, the caller is answered, and the
   * next evaluation runs a fresh probe. Never two probe permits at once.
   */
  describe('a hung probe releases its permit at the hard deadline', () => {
    const DEADLINE_MS = 6_000;
    const probeOptions = { acquireTimeoutMs: 1_000, statementTimeoutMs: 3_000, deadlineMs: DEADLINE_MS };
    /** A transaction that answers the pid query with `pid`, then runs normally. */
    const pidTx = (pid: number) => ({
      execute: vi.fn((query: { queryChunks?: unknown[] }) => {
        const text = JSON.stringify(query?.queryChunks ?? '');
        return Promise.resolve(text.includes('pg_backend_pid') ? [{ pid }] : []);
      }),
    });

    async function expectReleasedThenFresh(
      db: typeof import('./index'),
      first: Promise<unknown>,
      answeredWith: new (...args: never[]) => Error = db.ReadinessProbeDeadlineError,
    ): Promise<void> {
      const answered = expect(first).rejects.toBeInstanceOf(answeredWith);
      // Inside the bound: still one permit, and a second probe is refused, never started.
      await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
      expect(db.getRequestPoolAdmission()!.snapshot().lanes.interactive.inUse).toBe(1);
      await expect(db.withReadinessProbeDbContext(async () => 'early', probeOptions))
        .rejects.toBeInstanceOf(db.ReadinessProbeBusyError);
      expect(db.getRequestPoolAdmission()!.snapshot().lanes.interactive.inUse).toBe(1);
      // At the bound: the permit is back and the caller is answered.
      await vi.advanceTimersByTimeAsync(1);
      await answered;
      expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
      // The next evaluation runs a fresh probe on a fresh transaction.
      transactionImpl.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(okTx()));
      await expect(db.withReadinessProbeDbContext(async () => 'fresh', probeOptions)).resolves.toBe('fresh');
      expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
    }

    it('a hung BEGIN: the driver never opens the transaction', async () => {
      process.env.DB_POOL_MAX = '10';
      process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '60000';
      transactionImpl.mockImplementationOnce(() => new Promise(() => {}));
      const db = await import('./index');
      const terminate = vi.spyOn(await import('./wedgedBackends'), 'terminateBackends');

      // Its caller is answered at the acquisition deadline; the permit stays held to the bound.
      await expectReleasedThenFresh(
        db, db.withReadinessProbeDbContext(async () => 'never', probeOptions), db.DbPoolAcquireTimeoutError);
      // No backend is known before BEGIN answered, so nothing is terminated.
      expect(terminate).not.toHaveBeenCalled();
    });

    it('a hung query: its backend is terminated', async () => {
      process.env.DB_POOL_MAX = '10';
      transactionImpl.mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => fn(pidTx(4242)));
      const db = await import('./index');
      const terminate = vi.spyOn(await import('./wedgedBackends'), 'terminateBackends').mockResolvedValue([4242]);

      await expectReleasedThenFresh(db, db.withReadinessProbeDbContext(() => new Promise<never>(() => {}), probeOptions));
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledWith([4242]);
    });

    it('a hung COMMIT: the work answered, the transaction never settles', async () => {
      process.env.DB_POOL_MAX = '10';
      transactionImpl.mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => {
        await fn(pidTx(5151));
        return new Promise(() => {});
      });
      const db = await import('./index');
      const terminate = vi.spyOn(await import('./wedgedBackends'), 'terminateBackends').mockResolvedValue([5151]);

      // Answered work is not a probe that succeeded: only a settled COMMIT is.
      await expectReleasedThenFresh(db, db.withReadinessProbeDbContext(async () => 'answered', probeOptions));
      expect(terminate).toHaveBeenCalledWith([5151]);
    });

    it('a hung prologue (a frozen database): released at the bound, not when the connection answers', async () => {
      process.env.DB_POOL_MAX = '10';
      process.env.DB_ACCESS_CONTEXT_PROLOGUE_TIMEOUT_MS = '15000';
      const hungTx = { execute: vi.fn(() => new Promise(() => {})) };
      transactionImpl.mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => fn(hungTx));
      const db = await import('./index');

      await expectReleasedThenFresh(db, db.withReadinessProbeDbContext(async () => 'never', probeOptions));
    });

    it('a late settle of the expired transaction releases nothing twice and frees no second probe early', async () => {
      process.env.DB_POOL_MAX = '10';
      let settleLate!: () => void;
      transactionImpl.mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => {
        const value = await fn(okTx());
        await new Promise<void>((resolve) => { settleLate = resolve; });
        return value;
      });
      const db = await import('./index');
      vi.spyOn(await import('./wedgedBackends'), 'terminateBackends').mockResolvedValue([]);

      const first = db.withReadinessProbeDbContext(async () => 'x', probeOptions);
      const answered = expect(first).rejects.toBeInstanceOf(db.ReadinessProbeDeadlineError);
      await vi.advanceTimersByTimeAsync(DEADLINE_MS);
      await answered;

      // A second probe holds the one permit; the first transaction settles late.
      const { releaseAll } = holdingTransactions();
      const second = db.withReadinessProbeDbContext(async () => 'second', probeOptions);
      await vi.advanceTimersByTimeAsync(0);
      settleLate();
      await vi.advanceTimersByTimeAsync(0);
      expect(db.getRequestPoolAdmission()!.snapshot().lanes.interactive.inUse).toBe(1);
      await expect(db.withReadinessProbeDbContext(async () => 'third', probeOptions))
        .rejects.toBeInstanceOf(db.ReadinessProbeBusyError);
      releaseAll();
      await expect(second).resolves.toBe('second');
      expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
    });

    it('bounds the probe on the server too: statement and idle-in-transaction timeouts, set locally', async () => {
      process.env.DB_POOL_MAX = '10';
      const { PgDialect } = await import('drizzle-orm/pg-core');
      const dialect = new PgDialect();
      const issued: Array<{ sql: string; params: unknown[] }> = [];
      transactionImpl.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn({
        execute: vi.fn((query: Parameters<typeof dialect.sqlToQuery>[0]) => {
          issued.push(dialect.sqlToQuery(query));
          return Promise.resolve([]);
        }),
      }));
      const db = await import('./index');

      await db.withReadinessProbeDbContext(async () => 'ok', probeOptions);
      const prologue = issued[0]!;
      expect(prologue.sql).toContain("set_config('statement_timeout', $8, true)");
      expect(prologue.sql).toContain("set_config('idle_in_transaction_session_timeout', $9, true)");
      expect(prologue.params.slice(7)).toEqual(['3000', '3000']);
      // An ordinary context sets no idle-in-transaction limit.
      issued.length = 0;
      await db.withSystemDbAccessContext(async () => 'plain');
      expect(issued[0]!.sql).not.toContain('idle_in_transaction_session_timeout');
    });
  });

  it('gives up waiting for a permit at its own acquisition deadline, and the next probe may wait again', async () => {
    // P = 1: no reserves, so a background holder keeps the probe waiting.
    process.env.DB_POOL_MAX = '1';
    const { releaseAll } = holdingTransactions();
    const db = await import('./index');

    const holder = db.withSystemDbAccessContext(async () => 'held');
    await vi.advanceTimersByTimeAsync(0);
    const probe = db.withReadinessProbeDbContext(async () => 'never', { acquireTimeoutMs: 500, deadlineMs: 6_000 });
    const assertion = expect(probe).rejects.toBeInstanceOf(db.DbPoolAcquireTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 1, waiting: 0 });

    // Nothing is held for the probe any more: the next one waits instead of being refused.
    const again = db.withReadinessProbeDbContext(async () => 'again', { acquireTimeoutMs: 500, deadlineMs: 6_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(db.getRequestPoolAdmission()!.snapshot().waiting).toBe(1);
    releaseAll();
    await expect(holder).resolves.toBe('held');
    await vi.advanceTimersByTimeAsync(0);
    releaseAll();
    await expect(again).resolves.toBe('again');
  });

  it('opens its own top-level transaction even when called inside a held context', async () => {
    process.env.DB_POOL_MAX = '10';
    transactionImpl.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(okTx()));
    const db = await import('./index');

    await db.withSystemDbAccessContext(async () => {
      await db.withReadinessProbeDbContext(async () => 'probe', { acquireTimeoutMs: 1_000, deadlineMs: 6_000 });
    });
    expect(transactionImpl).toHaveBeenCalledTimes(2);
  });
});
