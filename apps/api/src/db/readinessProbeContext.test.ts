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
    unsafe: vi.fn(() => Promise.resolve([{ signalled: true }])),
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
    /** The backend identity a probe reads first thing in its transaction (round 4). */
    const identityOf = (pid: number, xactStartUs: string | null = '1797700000500000') => ({
      pid,
      backendStartUs: '1797700000000000',
      xactStartUs,
    });
    /** A transaction that answers the identity query with `identity`, then runs normally. */
    const pidTx = (pid: number, identity: Record<string, unknown> = identityOf(pid)) => ({
      execute: vi.fn((query: { queryChunks?: unknown[] }) => {
        const text = JSON.stringify(query?.queryChunks ?? '');
        return Promise.resolve(text.includes('pg_backend_pid') ? [identity] : []);
      }),
    });
    /**
     * The next transaction runs `impl` and ends (rejects, as when its backend
     * is terminated and the socket closes) only when `end()` is called.
     */
    function endableTransaction(impl: (fn: (t: unknown) => Promise<unknown>) => Promise<unknown>): { end: () => void } {
      let end!: () => void;
      const ended = new Promise<never>((_, reject) => { end = () => reject(new Error('terminated')); });
      transactionImpl.mockImplementationOnce((fn: (t: unknown) => Promise<unknown>) => Promise.race([impl(fn), ended]));
      return { end: () => end() };
    }

    async function expectReleasedThenFresh(
      db: typeof import('./index'),
      first: Promise<unknown>,
      endAbandoned: () => void,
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
      // Round 4: while the abandoned transaction has not ended, no second
      // database probe starts (it would be one more connection a hanging
      // database keeps): each evaluation is refused at once, with no
      // transaction and no permit, and so answers not ready.
      transactionImpl.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(okTx()));
      const opened = transactionImpl.mock.calls.length;
      for (let i = 0; i < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(db.withReadinessProbeDbContext(async () => 'too soon', probeOptions))
          .rejects.toBeInstanceOf(db.ReadinessProbeAbandonedError);
      }
      expect(transactionImpl.mock.calls.length).toBe(opened);
      expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
      // Once it ended, the next evaluation runs a fresh probe on a fresh transaction.
      endAbandoned();
      await vi.advanceTimersByTimeAsync(0);
      await expect(db.withReadinessProbeDbContext(async () => 'fresh', probeOptions)).resolves.toBe('fresh');
      expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
    }

    it('a hung BEGIN: the driver never opens the transaction', async () => {
      process.env.DB_POOL_MAX = '10';
      process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '60000';
      const { end } = endableTransaction(() => new Promise(() => {}));
      const db = await import('./index');
      const wedged = await import('./wedgedBackends');
      const terminate = vi.spyOn(wedged, 'terminateBackendIfUnchanged');
      const terminateByPid = vi.spyOn(wedged, 'terminateBackends');

      // Its caller is answered at the acquisition deadline; the permit stays held to the bound.
      await expectReleasedThenFresh(
        db, db.withReadinessProbeDbContext(async () => 'never', probeOptions), end, db.DbPoolAcquireTimeoutError);
      // No backend is known before BEGIN answered, so nothing is terminated.
      expect(terminate).not.toHaveBeenCalled();
      expect(terminateByPid).not.toHaveBeenCalled();
    });

    it('a hung query: its backend is terminated, only while it is still this probe\'s transaction', async () => {
      process.env.DB_POOL_MAX = '10';
      const { end } = endableTransaction(async (fn) => fn(pidTx(4242)));
      const db = await import('./index');
      const wedged = await import('./wedgedBackends');
      const terminate = vi.spyOn(wedged, 'terminateBackendIfUnchanged').mockResolvedValue(true);
      // Never by a bare pid: a reused pid could be another session's.
      const terminateByPid = vi.spyOn(wedged, 'terminateBackends');

      await expectReleasedThenFresh(db, db.withReadinessProbeDbContext(() => new Promise<never>(() => {}), probeOptions), end);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledWith(identityOf(4242));
      expect(terminateByPid).not.toHaveBeenCalled();
    });

    it('a backend whose transaction start is unknown (activity tracking off) is not terminated', async () => {
      process.env.DB_POOL_MAX = '10';
      const { end } = endableTransaction(async (fn) => fn(pidTx(4343, identityOf(4343, null))));
      const db = await import('./index');
      const wedged = await import('./wedgedBackends');
      const terminate = vi.spyOn(wedged, 'terminateBackendIfUnchanged').mockResolvedValue(true);
      const terminateByPid = vi.spyOn(wedged, 'terminateBackends');

      await expectReleasedThenFresh(db, db.withReadinessProbeDbContext(() => new Promise<never>(() => {}), probeOptions), end);
      expect(terminate).not.toHaveBeenCalled();
      expect(terminateByPid).not.toHaveBeenCalled();
    });

    it('the side-client terminate matches the pid, the backend start and the transaction start', async () => {
      const wedged = await import('./wedgedBackends');
      const sqlText = wedged.TERMINATE_BACKEND_IF_UNCHANGED_SQL.replace(/\s+/g, ' ');
      expect(sqlText).toContain('from pg_stat_activity');
      expect(sqlText).toContain('pid = $1');
      expect(sqlText).toContain('(extract(epoch from backend_start) * 1000000)::bigint = $2::bigint');
      expect(sqlText).toContain('(extract(epoch from xact_start) * 1000000)::bigint = $3::bigint');
      const postgres = (await import('postgres')).default as unknown as ReturnType<typeof vi.fn>;
      postgres.mockClear();
      await expect(wedged.terminateBackendIfUnchanged(identityOf(4242) as never)).resolves.toBe(true);
      const client = postgres.mock.results.at(-1)!.value as { unsafe: ReturnType<typeof vi.fn> };
      expect(client.unsafe).toHaveBeenCalledWith(
        wedged.TERMINATE_BACKEND_IF_UNCHANGED_SQL, [4242, '1797700000000000', '1797700000500000']);
    });

    it('a hung COMMIT: the work answered, the transaction never settles', async () => {
      process.env.DB_POOL_MAX = '10';
      const { end } = endableTransaction(async (fn) => {
        await fn(pidTx(5151));
        return new Promise(() => {});
      });
      const db = await import('./index');
      const terminate = vi.spyOn(await import('./wedgedBackends'), 'terminateBackendIfUnchanged').mockResolvedValue(true);

      // Answered work is not a probe that succeeded: only a settled COMMIT is.
      await expectReleasedThenFresh(db, db.withReadinessProbeDbContext(async () => 'answered', probeOptions), end);
      expect(terminate).toHaveBeenCalledWith(identityOf(5151));
    });

    it('a hung prologue (a frozen database): released at the bound, not when the connection answers', async () => {
      process.env.DB_POOL_MAX = '10';
      process.env.DB_ACCESS_CONTEXT_PROLOGUE_TIMEOUT_MS = '15000';
      const hungTx = { execute: vi.fn(() => new Promise(() => {})) };
      const { end } = endableTransaction(async (fn) => fn(hungTx));
      const db = await import('./index');

      await expectReleasedThenFresh(db, db.withReadinessProbeDbContext(async () => 'never', probeOptions), end);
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
      vi.spyOn(await import('./wedgedBackends'), 'terminateBackendIfUnchanged').mockResolvedValue(false);

      const first = db.withReadinessProbeDbContext(async () => 'x', probeOptions);
      const answered = expect(first).rejects.toBeInstanceOf(db.ReadinessProbeDeadlineError);
      await vi.advanceTimersByTimeAsync(DEADLINE_MS);
      await answered;
      await expect(db.withReadinessProbeDbContext(async () => 'early', probeOptions))
        .rejects.toBeInstanceOf(db.ReadinessProbeAbandonedError);

      // The first transaction settles late (a COMMIT that finally answered):
      // its permit, already returned, is not returned twice.
      settleLate();
      await vi.advanceTimersByTimeAsync(0);
      expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
      // Now a second probe may run, and holds the one permit.
      const { releaseAll } = holdingTransactions();
      const second = db.withReadinessProbeDbContext(async () => 'second', probeOptions);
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

  it('never waits for a permit past its hard deadline, whatever acquisition timeout it is given', async () => {
    // P = 1: a background holder keeps the probe waiting. The acquisition
    // timeout (60 s) is longer than the hard deadline (2 s): the wait must end
    // at the deadline, or a waiter still queued could be granted after the
    // probe's hold was given up and run beside the next probe.
    process.env.DB_POOL_MAX = '1';
    const { releaseAll } = holdingTransactions();
    const db = await import('./index');

    const holder = db.withSystemDbAccessContext(async () => 'held');
    await vi.advanceTimersByTimeAsync(0);
    const probe = db.withReadinessProbeDbContext(async () => 'never', { acquireTimeoutMs: 60_000, deadlineMs: 2_000 });
    let outcome: unknown = 'pending';
    probe.catch((err: unknown) => { outcome = err; });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(outcome).toBeInstanceOf(db.DbPoolAcquireTimeoutError);
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 1, waiting: 0 });

    releaseAll();
    await expect(holder).resolves.toBe('held');
    await vi.advanceTimersByTimeAsync(0);
    releaseAll();
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 0, waiting: 0 });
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
