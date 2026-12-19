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

    const first = db.withReadinessProbeDbContext(async () => 'probe', { acquireTimeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i += 1) {
      await expect(db.withReadinessProbeDbContext(async () => 'again', { acquireTimeoutMs: 1_000 }))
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

    const probe = db.withReadinessProbeDbContext(async () => 'probe', { acquireTimeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(db.getRequestPoolAdmission()!.snapshot().lanes.interactive.inUse).toBe(1);

    releaseAll();
    await expect(probe).resolves.toBe('probe');
    releaseAll();
    await Promise.all([...background, queued]);
  });

  it('keeps the hold until the transaction settles, not until the caller gives up', async () => {
    process.env.DB_POOL_MAX = '10';
    let finishQuery!: () => void;
    transactionImpl.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(okTx()));
    const db = await import('./index');

    const first = db.withReadinessProbeDbContext(
      () => new Promise<string>((resolve) => { finishQuery = () => resolve('late'); }),
      { acquireTimeoutMs: 1_000 },
    );
    await vi.advanceTimersByTimeAsync(5_000);
    // The caller (the evaluator) answered not-ready long ago; the query still runs.
    await expect(db.withReadinessProbeDbContext(async () => 'x', { acquireTimeoutMs: 1_000 }))
      .rejects.toBeInstanceOf(db.ReadinessProbeBusyError);

    finishQuery();
    await expect(first).resolves.toBe('late');
    await expect(db.withReadinessProbeDbContext(async () => 'next', { acquireTimeoutMs: 1_000 })).resolves.toBe('next');
  });

  it('a probe abandoned at its prologue keeps the hold until its transaction settles', async () => {
    // The caller is answered (prologue timeout) while the transaction is still
    // open on a connection that does not answer: a frozen database.
    process.env.DB_POOL_MAX = '10';
    process.env.DB_ACCESS_CONTEXT_PROLOGUE_TIMEOUT_MS = '1000';
    let finishPrologue!: () => void;
    const hungTx = { execute: vi.fn(() => new Promise((resolve) => { finishPrologue = () => resolve([]); })) };
    transactionImpl.mockImplementationOnce(async (fn: (t: unknown) => Promise<unknown>) => fn(hungTx));
    transactionImpl.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(okTx()));
    const db = await import('./index');

    const first = db.withReadinessProbeDbContext(async () => 'never', { acquireTimeoutMs: 1_000 });
    const answered = expect(first).rejects.toBeInstanceOf(db.DbAccessContextPrologueTimeoutError);
    await vi.advanceTimersByTimeAsync(5_000);
    await answered;
    await expect(db.withReadinessProbeDbContext(async () => 'x', { acquireTimeoutMs: 1_000 }))
      .rejects.toBeInstanceOf(db.ReadinessProbeBusyError);

    finishPrologue();
    await vi.advanceTimersByTimeAsync(0);
    await expect(db.withReadinessProbeDbContext(async () => 'next', { acquireTimeoutMs: 1_000 })).resolves.toBe('next');
  });

  it('gives up waiting for a permit at its own acquisition deadline, and the next probe may wait again', async () => {
    // P = 1: no reserves, so a background holder keeps the probe waiting.
    process.env.DB_POOL_MAX = '1';
    const { releaseAll } = holdingTransactions();
    const db = await import('./index');

    const holder = db.withSystemDbAccessContext(async () => 'held');
    await vi.advanceTimersByTimeAsync(0);
    const probe = db.withReadinessProbeDbContext(async () => 'never', { acquireTimeoutMs: 500 });
    const assertion = expect(probe).rejects.toBeInstanceOf(db.DbPoolAcquireTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
    expect(db.getRequestPoolAdmission()!.snapshot()).toMatchObject({ inUse: 1, waiting: 0 });

    // Nothing is held for the probe any more: the next one waits instead of being refused.
    const again = db.withReadinessProbeDbContext(async () => 'again', { acquireTimeoutMs: 500 });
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
      await db.withReadinessProbeDbContext(async () => 'probe', { acquireTimeoutMs: 1_000 });
    });
    expect(transactionImpl).toHaveBeenCalledTimes(2);
  });
});
