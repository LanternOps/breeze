import { beforeEach, describe, expect, it, vi } from 'vitest';

const rateLimiterMock = vi.hoisted(() => vi.fn());
const refundMock = vi.hoisted(() => vi.fn(async (_redis: unknown, _key: string, _entries: readonly string[]) => true));
vi.mock('../rate-limit', () => ({ rateLimiter: rateLimiterMock, refundRateLimitEntries: refundMock }));

import { createEdrRateLimiter } from './rateLimiter';

const redis = {} as never;
const allow = () => ({ allowed: true, remaining: 1, resetAt: new Date(Date.now() + 1000) });
const deny = (ms: number) => ({ allowed: false, remaining: 0, resetAt: new Date(Date.now() + ms) });

describe('edr rate limiter', () => {
  beforeEach(() => { rateLimiterMock.mockReset(); refundMock.mockClear(); });

  it('keys by fingerprint, window and operation class', async () => {
    rateLimiterMock.mockResolvedValue(allow());
    const l = createEdrRateLimiter({
      redis, fingerprint: 'fp', budget: { perSecond: 10 },
      operationBudgets: { incidents: { perMinute: 10 } },
    });
    await l.acquire('incidents');
    const keys = rateLimiterMock.mock.calls.map((c) => c[1]);
    expect(keys).toEqual(['edr:fp:s', 'edr:fp:m:incidents']);
    expect(rateLimiterMock.mock.calls[0]!.slice(2, 5)).toEqual([10, 1, 1]);
    expect(rateLimiterMock.mock.calls[1]!.slice(2, 5)).toEqual([10, 60, 1]);
    expect(rateLimiterMock.mock.calls[0]![5]).toEqual({ refundOnReject: true });
  });

  it('does not apply operation budgets when no class is given', async () => {
    rateLimiterMock.mockResolvedValue(allow());
    const l = createEdrRateLimiter({
      redis, fingerprint: 'fp', budget: { perSecond: 10 }, operationBudgets: { incidents: { perMinute: 10 } },
    });
    await l.acquire();
    expect(rateLimiterMock).toHaveBeenCalledTimes(1);
  });

  it('sleeps until resetAt on a denied window, then retries', async () => {
    rateLimiterMock.mockResolvedValueOnce(deny(500)).mockResolvedValue(allow());
    const sleep = vi.fn().mockResolvedValue(undefined);
    const l = createEdrRateLimiter({ redis, fingerprint: 'fp', budget: { perSecond: 1 }, sleep });
    await l.acquire();
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0]![0]).toBeGreaterThan(0);
    expect(sleep.mock.calls[0]![0]).toBeLessThanOrEqual(500);
    expect(rateLimiterMock).toHaveBeenCalledTimes(2);
  });

  it('throws rate_budget_exhausted beyond maxWaitMs', async () => {
    rateLimiterMock.mockResolvedValue(deny(5000));
    const sleep = vi.fn().mockResolvedValue(undefined);
    const l = createEdrRateLimiter({ redis, fingerprint: 'fp', budget: { perSecond: 1 }, maxWaitMs: 1000, sleep });
    await expect(l.acquire()).rejects.toMatchObject({
      code: 'rate_budget_exhausted', reauth: false, scope: 'connection',
    });
    expect(sleep).not.toHaveBeenCalled();
  });

  describe('action reserve (spec §4.4: polling cannot starve actions; W03)', () => {
    const budgets = { inventory: { perSecond: 5 }, actions: { perMinute: 30 } };

    it('with an actions class declared, non-action classes see the shared window at limit * (1 - 0.2)', async () => {
      rateLimiterMock.mockResolvedValue(allow());
      const l = createEdrRateLimiter({ redis, fingerprint: 'fp', budget: { perSecond: 10 }, operationBudgets: budgets });
      await l.acquire('inventory');
      expect(rateLimiterMock.mock.calls[0]!.slice(1, 3)).toEqual(['edr:fp:s', 8]);
      // The class's own window is not reduced.
      expect(rateLimiterMock.mock.calls[1]!.slice(1, 3)).toEqual(['edr:fp:s:inventory', 5]);
      rateLimiterMock.mockClear();
      await l.acquire();
      expect(rateLimiterMock.mock.calls[0]!.slice(1, 3)).toEqual(['edr:fp:s', 8]);
    });

    it("'actions' may use the full shared window, plus its own class cap (the polling floor)", async () => {
      rateLimiterMock.mockResolvedValue(allow());
      const l = createEdrRateLimiter({ redis, fingerprint: 'fp', budget: { perSecond: 10 }, operationBudgets: budgets });
      await l.acquire('actions');
      expect(rateLimiterMock.mock.calls.map((c) => c.slice(1, 4))).toEqual([
        ['edr:fp:s', 10, 1],
        ['edr:fp:m:actions', 30, 60],
      ]);
    });

    it('at 8 of 10 used, polling waits while an action is admitted (same key, different ceilings)', async () => {
      // Simulate the sliding window: 8 entries already in edr:fp:s.
      const used = new Map<string, number>([['edr:fp:s', 8]]);
      rateLimiterMock.mockImplementation(async (_r: unknown, key: string, limit: number) => {
        const n = used.get(key) ?? 0;
        if (n >= limit) return deny(500);
        used.set(key, n + 1);
        return allow();
      });
      const l = createEdrRateLimiter({ redis, fingerprint: 'fp', budget: { perSecond: 10 }, operationBudgets: budgets, maxWaitMs: 0 });
      await expect(l.acquire('inventory')).rejects.toMatchObject({ code: 'rate_budget_exhausted' });
      await expect(l.acquire('actions')).resolves.toBeUndefined();
    });

    it('an adapter with no actions class keeps its full budget for everything (unchanged behaviour)', async () => {
      rateLimiterMock.mockResolvedValue(allow());
      const l = createEdrRateLimiter({ redis, fingerprint: 'fp', budget: { perSecond: 10 }, operationBudgets: { inventory: { perSecond: 5 } } });
      await l.acquire('inventory');
      expect(rateLimiterMock.mock.calls[0]!.slice(1, 3)).toEqual(['edr:fp:s', 10]);
    });

    it('a reserve never drops a non-action ceiling below 1', async () => {
      rateLimiterMock.mockResolvedValue(allow());
      const l = createEdrRateLimiter({ redis, fingerprint: 'fp', budget: { perSecond: 1 }, operationBudgets: budgets });
      await l.acquire('inventory');
      expect(rateLimiterMock.mock.calls[0]![2]).toBe(1);
    });
  });

  describe('provider-wide windows (opt-in, #8169)', () => {
    /** A counting stand-in for the sliding windows, shared by every limiter in a test. */
    const windows = (preset: Record<string, number> = {}) => {
      const used = new Map(Object.entries(preset));
      let n = 0;
      rateLimiterMock.mockImplementation(async (_r: unknown, key: string, limit: number) => {
        const count = used.get(key) ?? 0;
        if (count >= limit) return deny(500);
        used.set(key, count + 1);
        return { ...allow(), entries: [`m${(n += 1)}`] };
      });
      refundMock.mockImplementation(async (_r, key, entries) => { used.set(key, (used.get(key) ?? 0) - entries.length); return true; });
      return used;
    };
    const limiter = (fingerprint: string, over: Partial<Parameters<typeof createEdrRateLimiter>[0]> = {}) => createEdrRateLimiter({
      redis, fingerprint, budget: { perSecond: 10 }, providerKey: 'examplevendor', providerBudget: { perSecond: 2 }, maxWaitMs: 0, ...over,
    });

    it('two connections with different credentials share the provider window', async () => {
      const used = windows();
      await limiter('fp-1').acquire();
      await limiter('fp-2').acquire();
      await expect(limiter('fp-2').acquire()).rejects.toMatchObject({
        code: 'rate_budget_exhausted', reauth: false, scope: 'connection',
        message: 'Vendor request budget shared by all connections of this provider exhausted',
      });
      expect(used.get('edr:provider:examplevendor:s')).toBe(2);
    });

    it('another provider has its own window', async () => {
      windows({ 'edr:provider:examplevendor:s': 2 });
      await expect(limiter('fp-1', { providerKey: 'othervendor' }).acquire()).resolves.toBeUndefined();
    });

    it('waits for the shared window like any other, then goes', async () => {
      const used = windows({ 'edr:provider:examplevendor:s': 2 });
      const sleep = vi.fn(async () => { used.set('edr:provider:examplevendor:s', 0); });
      await limiter('fp-1', { maxWaitMs: 60_000, sleep }).acquire();
      expect(sleep).toHaveBeenCalledTimes(1);
      // The refused pass gave its credential slot back BEFORE waiting: one call, one slot.
      expect(used.get('edr:fp-1:s')).toBe(1);
    });

    it('a pass the shared window refuses costs the credential nothing (its windows are given back)', async () => {
      const used = windows({ 'edr:provider:examplevendor:s': 2 });
      const l = limiter('fp-1', { budget: { perSecond: 10, perHour: 100 }, operationBudgets: { inventory: { perMinute: 5 } } });
      await expect(l.acquire('inventory')).rejects.toMatchObject({ code: 'rate_budget_exhausted' });
      expect([used.get('edr:fp-1:s'), used.get('edr:fp-1:h'), used.get('edr:fp-1:m:inventory')]).toEqual([0, 0, 0]);
      expect(used.get('edr:provider:examplevendor:s')).toBe(2);
    });

    it('a call the credential budget refuses never touches the shared window', async () => {
      const used = windows({ 'edr:fp-1:s': 10 });
      await expect(limiter('fp-1').acquire()).rejects.toMatchObject({ code: 'rate_budget_exhausted', message: 'Vendor request budget exhausted' });
      expect(used.has('edr:provider:examplevendor:s')).toBe(false);
    });

    it('the actions reserve applies to the shared window the same way', async () => {
      windows({ 'edr:provider:examplevendor:s': 8 });
      const l = limiter('fp-1', { providerBudget: { perSecond: 10 }, operationBudgets: { inventory: { perSecond: 5 }, actions: { perMinute: 30 } } });
      await expect(l.acquire('inventory')).rejects.toMatchObject({ code: 'rate_budget_exhausted' });
      await expect(l.acquire('actions')).resolves.toBeUndefined();
    });

    it('without a provider budget nothing changes: same windows, no refund on a refused pass', async () => {
      const used = windows({ 'edr:fp-1:m:inventory': 5 });
      const l = createEdrRateLimiter({
        redis, fingerprint: 'fp-1', budget: { perSecond: 10 }, operationBudgets: { inventory: { perMinute: 5 } }, providerKey: 'examplevendor', maxWaitMs: 0,
      });
      await expect(l.acquire('inventory')).rejects.toMatchObject({ code: 'rate_budget_exhausted' });
      expect(rateLimiterMock.mock.calls.map((c) => c[1])).toEqual(['edr:fp-1:s', 'edr:fp-1:m:inventory']);
      expect(used.get('edr:fp-1:s')).toBe(1);
      expect(refundMock).not.toHaveBeenCalled();
    });

    it('no Redis still fails closed', async () => {
      await expect(limiter('fp-1', { redis: null }).acquire()).rejects.toMatchObject({ code: 'rate_budget_exhausted' });
      expect(rateLimiterMock).not.toHaveBeenCalled();
    });

    it('a provider budget with no provider key is a bug, not an unmetered window', () => {
      expect(() => limiter('fp-1', { providerKey: undefined })).toThrow(/providerKey/);
    });
  });

  it('fails closed with no Redis: never an unthrottled vendor call', async () => {
    const l = createEdrRateLimiter({ redis: null, fingerprint: 'fp', budget: { perSecond: 10 } });
    await expect(l.acquire()).rejects.toMatchObject({
      code: 'rate_budget_exhausted', reauth: false, scope: 'connection',
    });
    expect(rateLimiterMock).not.toHaveBeenCalled();
  });
});
