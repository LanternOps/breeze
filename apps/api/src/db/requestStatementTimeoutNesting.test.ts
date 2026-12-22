/**
 * `withDbAccessContext(ctx, fn, { statementTimeoutMs })` called while a DB
 * context is already held joins that context: it just runs `fn`, opens no
 * transaction, and is NOT treated like an isolation level (which needs a new
 * top-level transaction and is refused when nested). Only `isolationLevel`
 * triggers the nesting guard.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const { drizzleFactory, transactionCalls, executeCalls } = vi.hoisted(() => {
  const transactionCalls: unknown[] = [];
  const executeCalls: unknown[] = [];
  const tx = {
    execute: (query: unknown) => {
      executeCalls.push(query);
      return Promise.resolve([]);
    },
    transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
  };
  const drizzleFactory = vi.fn(() => ({
    transaction: async (fn: (t: unknown) => Promise<unknown>, config?: unknown) => {
      transactionCalls.push(config);
      return fn(tx);
    },
  }));
  return { drizzleFactory, transactionCalls, executeCalls };
});

vi.mock('drizzle-orm/postgres-js', () => ({ drizzle: drizzleFactory }));
vi.mock('postgres', () => ({
  default: vi.fn(() => Object.assign(vi.fn(), { options: { parsers: {}, serializers: {} } })),
}));

const originalEnv = { ...process.env };
const ORG = '44444444-4444-4444-8444-444444444444';
const OTHER_ORG = '55555555-5555-4555-8555-555555555555';
const OUTER = { scope: 'organization' as const, orgId: ORG, accessibleOrgIds: [ORG] };
const INNER = { scope: 'organization' as const, orgId: OTHER_ORG, accessibleOrgIds: [OTHER_ORG] };

describe('withDbAccessContext statementTimeoutMs while a context is held', { timeout: 30_000 }, () => {
  beforeEach(() => {
    vi.resetModules();
    transactionCalls.length = 0;
    executeCalls.length = 0;
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
    process.env.DATABASE_URL_APP = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('runs fn in the held context: no nesting error, no new transaction, no second prologue, context unchanged', async () => {
    const db = await import('./index');
    const result = await db.withDbAccessContext(OUTER, async () => {
      const before = db.getCurrentDbAccessContext();
      const inner = await db.withDbAccessContext(
        INNER,
        async () => ({ value: 'inner', context: db.getCurrentDbAccessContext() }),
        { statementTimeoutMs: 5_000 },
      );
      return { before, inner };
    });

    expect(result.inner.value).toBe('inner');
    expect(result.inner.context).toBe(result.before);
    expect(transactionCalls).toHaveLength(1);
    expect(executeCalls).toHaveLength(1);
  });

  it('withRequestDbAccessContext nested inside a held context just runs fn', async () => {
    const db = await import('./index');
    const value = await db.withDbAccessContext(OUTER, () =>
      db.withRequestDbAccessContext(INNER, async () => 'inner'),
    );
    expect(value).toBe('inner');
    expect(transactionCalls).toHaveLength(1);
  });

  it('withResolvedRequestDbAccessContext nested inside a held context joins it, as withResolvedDbAccessContext does', async () => {
    const db = await import('./index');
    const value = await db.withDbAccessContext(OUTER, () =>
      db.withResolvedRequestDbAccessContext(async () => ({ context: INNER, value: 7 }), async (v) => v * 2),
    );
    expect(value).toBe(14);
    expect(transactionCalls).toHaveLength(1);
  });

  it('an isolationLevel nested inside a held context still throws the nesting error', async () => {
    const db = await import('./index');
    await expect(
      db.withDbAccessContext(OUTER, () =>
        db.withDbAccessContext(INNER, async () => 'inner', { isolationLevel: 'serializable' }),
      ),
    ).rejects.toThrow(/SELF_MANAGED_DB_CONTEXT_ROUTES/);
  });
});

/**
 * The request statement budget (set by the user-facing auth middlewares) at
 * the boundaries a request crosses: joining a held context, escaping it with
 * `runOutsideDbContext`, deferred after-exit work, and explicitly detached
 * work.
 */
describe('request statement budget across context boundaries', { timeout: 30_000 }, () => {
  const dialect = new PgDialect();
  const LIMIT = "set_config('statement_timeout'";
  /** Rendered SQL of every statement the fake transactions received, in order. */
  const issuedSql = (): string[] => executeCalls.map((q) => dialect.sqlToQuery(q as SQL).sql);
  const limitParams = (): unknown[] =>
    executeCalls
      .map((q) => dialect.sqlToQuery(q as SQL))
      .filter((r) => r.sql.includes(LIMIT))
      .map((r) => r.params.at(-1));

  beforeEach(() => {
    vi.resetModules();
    transactionCalls.length = 0;
    executeCalls.length = 0;
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
    process.env.DATABASE_URL_APP = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('is ignored when joining a held context: one transaction, one prologue, no limit added', async () => {
    const db = await import('./index');
    const budget = await import('./requestStatementBudget');
    await db.withDbAccessContext(OUTER, () =>
      budget.runWithRequestStatementBudget(9_000, () => db.withDbAccessContext(INNER, async () => 'inner')),
    );
    expect(transactionCalls).toHaveLength(1);
    expect(issuedSql()).toHaveLength(1);
    expect(limitParams()).toEqual([]);
  });

  it('survives runOutsideDbContext: the escaped tenant transaction (the withAuthDbAccessContext shape) carries it', async () => {
    const db = await import('./index');
    const budget = await import('./requestStatementBudget');
    await budget.runWithRequestStatementBudget(9_000, () =>
      db.withDbAccessContext(OUTER, () =>
        db.runOutsideDbContext(() => db.withDbAccessContext(INNER, async () => 'escaped')),
      ),
    );
    expect(transactionCalls).toHaveLength(2);
    expect(limitParams()).toEqual(['9000', '9000']);
  });

  it('is absent inside runAfterDbContextExit and runAfterDbContextCommit work', async () => {
    const db = await import('./index');
    const budget = await import('./requestStatementBudget');
    const seen: Record<string, number | undefined> = {};
    const settled: Array<Promise<void>> = [];
    const deferred = (label: string) => {
      let resolve!: () => void;
      settled.push(new Promise<void>((r) => { resolve = r; }));
      return async () => {
        seen[label] = budget.getRequestStatementBudgetMs();
        await db.withDbAccessContext(INNER, async () => 'deferred');
        resolve();
      };
    };
    await budget.runWithRequestStatementBudget(9_000, () =>
      db.withDbAccessContext(OUTER, async () => {
        db.runAfterDbContextExit('budget-test-exit', deferred('exit'));
        db.runAfterDbContextCommit('budget-test-commit', deferred('commit'));
      }),
    );
    await Promise.all(settled);
    expect(seen).toEqual({ exit: undefined, commit: undefined });
    // The request transaction carried it; the two deferred ones did not.
    expect(transactionCalls).toHaveLength(3);
    expect(limitParams()).toEqual(['9000']);
  });

  it('is absent in after-exit work started immediately (no context held)', async () => {
    const db = await import('./index');
    const budget = await import('./requestStatementBudget');
    let seen: number | undefined = -1;
    await budget.runWithRequestStatementBudget(9_000, async () => {
      db.runAfterDbContextExit('budget-test-immediate', () => { seen = budget.getRequestStatementBudgetMs(); });
    });
    expect(seen).toBeUndefined();
  });

  it('is absent inside runDetachedFromRequest', async () => {
    const db = await import('./index');
    const budget = await import('./requestStatementBudget');
    await budget.runWithRequestStatementBudget(9_000, () =>
      budget.runDetachedFromRequest(() => db.withDbAccessContext(INNER, async () => 'detached')),
    );
    expect(transactionCalls).toHaveLength(1);
    expect(limitParams()).toEqual([]);
  });
});
