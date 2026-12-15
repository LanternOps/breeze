/**
 * The request statement budget store: which async work carries the default
 * per-statement limit of the user-facing request that started it.
 *
 * The store is entered by the user-facing auth middlewares and read by the two
 * fresh-transaction openers in `./index`. These tests pin the store's own
 * propagation rules (what inherits it, what does not); the openers' use of it
 * is pinned in `accessContextGucs.test.ts` and
 * `requestStatementTimeoutNesting.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import {
  getRequestStatementBudgetMs,
  runDetachedFromRequest,
  runWithRequestStatementBudget,
} from './requestStatementBudget';

const tick = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('request statement budget store', () => {
  it('is absent outside any request', () => {
    expect(getRequestStatementBudgetMs()).toBeUndefined();
  });

  it('carries the value through awaits inside the request, and is gone after it', async () => {
    const seen = await runWithRequestStatementBudget(45_000, async () => {
      const first = getRequestStatementBudgetMs();
      await tick();
      return [first, getRequestStatementBudgetMs()];
    });
    expect(seen).toEqual([45_000, 45_000]);
    expect(getRequestStatementBudgetMs()).toBeUndefined();
  });

  it('keeps an explicit 0 (the limit turned off) distinct from absent', () => {
    expect(runWithRequestStatementBudget(0, () => getRequestStatementBudgetMs())).toBe(0);
  });

  it('returns what fn returns, synchronously or as a promise', async () => {
    expect(runWithRequestStatementBudget(1_000, () => 'sync')).toBe('sync');
    await expect(runWithRequestStatementBudget(1_000, async () => 'async')).resolves.toBe('async');
  });

  it('runDetachedFromRequest runs fn with no budget, and the request keeps its own afterwards', async () => {
    const seen = await runWithRequestStatementBudget(30_000, async () => {
      const detached = await runDetachedFromRequest(async () => {
        await tick();
        return getRequestStatementBudgetMs();
      });
      return { detached, after: getRequestStatementBudgetMs() };
    });
    expect(seen).toEqual({ detached: undefined, after: 30_000 });
  });

  it('two interleaved requests with different budgets and an unmarked worker do not leak into each other', async () => {
    const observations: Array<[string, number | undefined]> = [];
    const step = async (label: string) => {
      for (let i = 0; i < 3; i += 1) {
        observations.push([label, getRequestStatementBudgetMs()]);
        await tick(1);
      }
    };
    await Promise.all([
      runWithRequestStatementBudget(10_000, () => step('a')),
      runWithRequestStatementBudget(20_000, () => step('b')),
      step('worker'),
    ]);
    const byLabel = (label: string) => observations.filter(([l]) => l === label).map(([, v]) => v);
    expect(byLabel('a')).toEqual([10_000, 10_000, 10_000]);
    expect(byLabel('b')).toEqual([20_000, 20_000, 20_000]);
    expect(byLabel('worker')).toEqual([undefined, undefined, undefined]);
  });

  it('a timer first created under a request carries its budget, unless created through runDetachedFromRequest', async () => {
    const fired: Record<string, number | undefined> = {};
    const timers: Array<ReturnType<typeof setInterval>> = [];
    await runWithRequestStatementBudget(15_000, async () => {
      const done = Promise.all([
        new Promise<void>((resolve) => {
          timers.push(setInterval(() => {
            fired.attached = getRequestStatementBudgetMs();
            resolve();
          }, 1));
        }),
        new Promise<void>((resolve) => {
          runDetachedFromRequest(() => {
            timers.push(setInterval(() => {
              fired.detached = getRequestStatementBudgetMs();
              resolve();
            }, 1));
          });
        }),
      ]);
      await done;
    });
    for (const timer of timers) clearInterval(timer);
    // The control proves the test can see a leak: a timer created directly
    // inside the request keeps the request's budget on every tick.
    expect(fired.attached).toBe(15_000);
    expect(fired.detached).toBeUndefined();
  });
});
