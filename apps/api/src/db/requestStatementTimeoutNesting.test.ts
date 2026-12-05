/**
 * `withDbAccessContext(ctx, fn, { statementTimeoutMs })` called while a DB
 * context is already held joins that context: it just runs `fn`, opens no
 * transaction, and is NOT treated like an isolation level (which needs a new
 * top-level transaction and is refused when nested). Only `isolationLevel`
 * triggers the nesting guard.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
