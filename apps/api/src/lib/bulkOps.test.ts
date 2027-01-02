import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// runBulkIsolated wraps each item in withDbAccessContext + runOutsideDbContext.
// Stub both as passthrough spies so the loop runs without a real DB and we can
// assert the per-item isolation wiring. Implementations are (re)set per test in
// beforeEach so the afterEach restoreAllMocks (which clears the console spy in
// the failure test) can't strip them.
const withDbAccessContext = vi.fn();
const runOutsideDbContext = vi.fn();
vi.mock('../db', () => ({
  withDbAccessContext: (ctx: unknown, fn: () => unknown) => withDbAccessContext(ctx, fn),
  runOutsideDbContext: (fn: () => unknown) => runOutsideDbContext(fn),
}));

import { runBulk, runBulkIsolated, runBulkItems, BulkItemRefusal } from './bulkOps';

class SvcError extends Error {
  constructor(msg: string, public status: number, public code?: string) { super(msg); }
}

beforeEach(() => {
  vi.clearAllMocks();
  withDbAccessContext.mockImplementation((_ctx: unknown, fn: () => unknown) => fn());
  runOutsideDbContext.mockImplementation((fn: () => unknown) => fn());
});
afterEach(() => vi.restoreAllMocks());

describe('runBulk', () => {
  it('counts successes', async () => {
    const fn = vi.fn().mockResolvedValue(undefined);
    const r = await runBulk(['a', 'b', 'c'], fn);
    expect(r).toMatchObject({ total: 3, succeeded: 3, skipped: 0, failed: 0 });
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('treats 4xx service errors as skipped and tallies reasons by code', async () => {
    const fn = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new SvcError('not a draft', 409, 'NOT_A_DRAFT'))
      .mockRejectedValueOnce(new SvcError('denied', 403, 'ORG_DENIED'));
    const r = await runBulk(['a', 'b', 'c'], fn);
    expect(r).toMatchObject({ total: 3, succeeded: 1, skipped: 2, failed: 0 });
    expect(r.skippedReasons).toEqual({ NOT_A_DRAFT: 1, ORG_DENIED: 1 });
  });

  it('treats unexpected errors as failed without throwing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fn = vi.fn().mockRejectedValue(new Error('boom'));
    const r = await runBulk(['a'], fn);
    expect(r).toMatchObject({ total: 1, succeeded: 0, skipped: 0, failed: 1 });
  });
});

describe('runBulkIsolated', () => {
  const ctx = { scope: 'partner', orgId: null, accessibleOrgIds: ['o1'] } as never;

  it('runs the loop outside the ambient context and each item in its own access context', async () => {
    const perItem = vi.fn().mockResolvedValue(undefined);
    const r = await runBulkIsolated(ctx, ['a', 'b', 'c'], perItem);

    expect(r).toMatchObject({ total: 3, succeeded: 3, skipped: 0, failed: 0 });
    // whole loop wrapped once in runOutsideDbContext (releases the request txn)
    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
    // each item re-enters the caller's exact context in its own transaction
    expect(withDbAccessContext).toHaveBeenCalledTimes(3);
    expect(withDbAccessContext).toHaveBeenCalledWith(ctx, expect.any(Function));
    expect(perItem).toHaveBeenCalledTimes(3);
  });

  it('isolates a per-item failure without aborting siblings (accurate counts)', async () => {
    const perItem = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new SvcError('not a draft', 409, 'NOT_A_DRAFT'))
      .mockResolvedValueOnce(undefined);
    const r = await runBulkIsolated(ctx, ['a', 'b', 'c'], perItem);

    // 'b' failing does not prevent 'c' from running and succeeding
    expect(r).toMatchObject({ total: 3, succeeded: 2, skipped: 1, failed: 0 });
    expect(r.skippedReasons).toEqual({ NOT_A_DRAFT: 1 });
    expect(withDbAccessContext).toHaveBeenCalledTimes(3);
  });
});

describe('runBulkItems', () => {
  const ctx = { scope: 'organization', orgId: 'o1', accessibleOrgIds: ['o1'] } as never;
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  it('a refusal is skipped with its code', async () => {
    const r = await runBulkItems(ctx, ['a'], (id) => id, async () => {
      throw new BulkItemRefusal('NOT_FOUND');
    });
    expect(r.skipped).toBe(1);
    expect(r.skippedReasons).toEqual({ NOT_FOUND: 1 });
    expect(r.results).toEqual([{ id: 'a', outcome: 'skipped', code: 'NOT_FOUND' }]);
  });

  it('an error is failed with no code', async () => {
    quiet();
    const r = await runBulkItems(ctx, ['a'], (id) => id, async () => {
      throw new Error('boom');
    });
    expect(r.failed).toBe(1);
    expect(r.results[0]).toEqual({ id: 'a', outcome: 'failed' });
    expect(console.error).toHaveBeenCalledWith('[runBulkItems] item failed:', expect.objectContaining({ item: 'a', error: 'boom' }));
  });

  it('one failure does not roll back an earlier item', async () => {
    quiet();
    const r = await runBulkItems(ctx, ['a', 'b', 'c'], (id) => id, async (id) => {
      if (id === 'b') throw new Error('boom');
      return { outcome: 'succeeded' as const };
    });
    expect(withDbAccessContext).toHaveBeenCalledTimes(3);
    for (const call of withDbAccessContext.mock.calls) expect(call[0]).toBe(ctx);
    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
    expect(r.results.map((x) => x.outcome)).toEqual(['succeeded', 'failed', 'succeeded']);
  });

  it('duplicate keys are folded', async () => {
    const perItem = vi.fn().mockResolvedValue({ outcome: 'succeeded' });
    const r = await runBulkItems(ctx, [{ k: 'x', n: 1 }, { k: 'y', n: 2 }, { k: 'x', n: 3 }], (i) => i.k, perItem);
    expect(r.total).toBe(2);
    expect(perItem).toHaveBeenCalledTimes(2);
    expect(r.results.map((x) => x.id)).toEqual([{ k: 'x', n: 1 }, { k: 'y', n: 2 }]);
  });

  it('counts sum to total', async () => {
    quiet();
    const r = await runBulkItems(ctx, ['a', 'b', 'c', 'd'], (id) => id, async (id) => {
      if (id === 'b') throw new BulkItemRefusal('X');
      if (id === 'c') throw new Error('boom');
      return { outcome: id === 'a' ? ('succeeded' as const) : ('unchanged' as const), code: 'INFO' };
    });
    expect(r.succeeded + r.unchanged + r.skipped + r.failed).toBe(r.total);
    expect(r).toMatchObject({ total: 4, succeeded: 1, unchanged: 1, skipped: 1, failed: 1 });
    expect(r.results[0]).toEqual({ id: 'a', outcome: 'succeeded', code: 'INFO' });
  });

  it('every item receives the same batchId and the result carries it', async () => {
    const perItem = vi.fn().mockResolvedValue({ outcome: 'succeeded' });
    const r = await runBulkItems(ctx, ['a', 'b'], (id) => id, perItem);
    expect(r.batchId).toMatch(/^[0-9a-f-]{36}$/);
    expect(perItem.mock.calls.map((c) => c[1])).toEqual([r.batchId, r.batchId]);
    const r2 = await runBulkItems(ctx, ['a'], (id) => id, perItem, { batchId: 'fixed' });
    expect(r2.batchId).toBe('fixed');
    expect(perItem.mock.calls[2]?.[1]).toBe('fixed');
  });

  it('items run in sequence', async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const p = runBulkItems(ctx, ['a', 'b'], (id) => id, async (id) => {
      events.push(`start ${id}`);
      if (id === 'a') await gate;
      events.push(`end ${id}`);
      return { outcome: 'succeeded' as const };
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(['start a']);
    release();
    await p;
    expect(events).toEqual(['start a', 'end a', 'start b', 'end b']);
  });
});

describe('runBulkItems onItemCommitted', () => {
  const ctx = { scope: 'organization', orgId: 'o1', accessibleOrgIds: ['o1'] } as never;

  it('is called once per committed item, in order, after its transaction and before the next item starts', async () => {
    const events: string[] = [];
    withDbAccessContext.mockImplementation(async (_ctx: unknown, fn: () => Promise<unknown>) => {
      const value = await fn();
      events.push('commit');
      return value;
    });
    const r = await runBulkItems(ctx, ['a', 'b', 'c'], (id) => id, async (id) => {
      events.push(`item ${id}`);
      return id === 'b' ? { outcome: 'unchanged' as const } : { outcome: 'succeeded' as const, code: 'INFO' };
    }, {
      batchId: 'batch-1',
      onItemCommitted: async (id, itemResult, batchId) => {
        events.push(`hook ${id} ${itemResult.outcome} ${itemResult.code ?? '-'} ${batchId}`);
      },
    });
    expect(events).toEqual([
      'item a', 'commit', 'hook a succeeded INFO batch-1',
      'item b', 'commit', 'hook b unchanged - batch-1',
      'item c', 'commit', 'hook c succeeded INFO batch-1',
    ]);
    expect(r.results.map((x) => x.outcome)).toEqual(['succeeded', 'unchanged', 'succeeded']);
  });

  it('is not called for a refused or failed item', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const hook = vi.fn();
    const r = await runBulkItems(ctx, ['a', 'b', 'c'], (id) => id, async (id) => {
      if (id === 'a') throw new BulkItemRefusal('NOT_FOUND');
      if (id === 'b') throw new Error('boom');
      return { outcome: 'succeeded' as const };
    }, { onItemCommitted: hook });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith('c', { outcome: 'succeeded' }, r.batchId);
  });

  it('a throwing hook is logged with the batch id and changes no outcome or later item', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const perItem = vi.fn().mockResolvedValue({ outcome: 'succeeded' });
    const r = await runBulkItems(ctx, ['a', 'b'], (id) => id, perItem, {
      batchId: 'batch-2',
      onItemCommitted: async (id) => { if (id === 'a') throw new Error('audit down'); },
    });
    expect(perItem).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({ total: 2, succeeded: 2, failed: 0 });
    expect(r.results).toEqual([{ id: 'a', outcome: 'succeeded' }, { id: 'b', outcome: 'succeeded' }]);
    expect(console.error).toHaveBeenCalledWith(
      '[runBulkItems] onItemCommitted failed:',
      expect.objectContaining({ batchId: 'batch-2', item: 'a', error: 'audit down' }),
    );
  });
});
