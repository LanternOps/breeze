import { afterEach, expect, it, vi } from 'vitest';
import { evaluateStorageSessionBudget, type StorageSessionBudgetState } from './backupStorageSessionBudget';
import * as boost from './backupStorageSessionBoost';
import { metricsRegistry } from './metricsRegistry';

const empty = {
  callCount: 0, resolvedObjectCount: 0, maxCalls: 200_000, maxResolvedObjects: 2_000_000,
  rateCallsAvailable: 100, rateObjectsAvailable: 0, rateRefilledAt: new Date(0),
};
const batch = { calls: 1, objects: 100 };
afterEach(() => { vi.restoreAllMocks(); });

it('refills at the supplied rate, preserving the floor and both ceilings', () => {
  expect(evaluateStorageSessionBudget(empty, batch, new Date(200), 500).kind).toBe('granted');
  expect(evaluateStorageSessionBudget(empty, batch, new Date(1000), 20).kind).toBe('granted');
  for (const state of [{ ...empty, callCount: empty.maxCalls }, { ...empty, resolvedObjectCount: empty.maxResolvedObjects }]) {
    expect(evaluateStorageSessionBudget(state, batch, new Date(200), 500).kind).toBe('exhausted');
  }
});

it('rounds the actual wait up to HTTP seconds, including the call wait', () => {
  // Larger synthetic debit distinguishes rounded waits. Wire batches are at most 100.
  for (const [rate, seconds] of [[100, 6], [500, 2], [1000, 1]] as const) {
    expect(evaluateStorageSessionBudget(empty, { calls: 1, objects: 501 }, new Date(0), rate))
      .toEqual({ kind: 'throttled', retryAfterSeconds: seconds });
    expect(evaluateStorageSessionBudget(empty, batch, new Date(1), rate))
      .toEqual({ kind: 'throttled', retryAfterSeconds: 1 });
  }
  expect(evaluateStorageSessionBudget({ ...empty, rateCallsAvailable: 0 }, batch, new Date(0), 500).kind).toBe('throttled');
});

it('clamps integer settings and warns once per process for malformed input', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const [raw, expected] of [['', 500], ['-1', 100], ['100', 100], ['700', 700], ['1001', 1000]] as const) {
    expect(boost.storageObjectCeiling(raw)).toBe(expected);
  }
  expect(warn).not.toHaveBeenCalled();
  const pool = new boost.StorageSessionBoost('200x');
  for (let i = 0; i < 2; i++) {
    expect(pool.evaluate(empty, batch, new Date(200), { mode: 'observe', level: 0, healthySinceMs: 0 }).kind).toBe('granted');
  }
  expect(warn).toHaveBeenCalledTimes(1);
});

const healthy = { mode: 'observe', level: 0, healthySinceMs: 0 } as const;
function remaining(decision: ReturnType<typeof evaluateStorageSessionBudget>) {
  if (decision.kind !== 'granted') throw Error(decision.kind);
  return decision.next.rateObjectsAvailable;
}

it('uses only known healthy time, at most 1.5 seconds, and drops immediately on pressure', () => {
  const pool = new boost.StorageSessionBoost();
  expect(remaining(pool.evaluate(empty, batch, new Date(1000), healthy))).toBe(400);
  for (const runtime of [null, { ...healthy, mode: 'off' }, { ...healthy, healthySinceMs: null },
    { ...healthy, level: 1 }, { ...healthy, level: 2 }, { ...healthy, level: 3 }] as const) {
    expect(remaining(pool.evaluate(empty, batch, new Date(1000), runtime))).toBe(0);
  }
  expect(remaining(pool.evaluate(empty, batch, new Date(3000), { ...healthy, healthySinceMs: 2900 }))).toBe(240);
  expect(remaining(pool.evaluate(empty, batch, new Date(3000), healthy))).toBe(800);
  expect(remaining(new boost.StorageSessionBoost('100').evaluate(empty, batch, new Date(1000), healthy))).toBe(0);
});

it('shares 1600 extra objects in a rolling second while ten sessions keep their floors', () => {
  let ms = 0;
  const pool = new boost.StorageSessionBoost('500', () => ms);
  const sessions: StorageSessionBudgetState[] = Array.from({ length: 10 }, () => ({ ...empty }));
  for (ms = 1000; ms <= 3000; ms += 1000) {
    const extras = sessions.map(state => {
      const decision = pool.evaluate(state, batch, new Date(ms), healthy);
      const extra = remaining(decision);
      if (decision.kind !== 'granted') throw Error(decision.kind);
      Object.assign(state, decision.next);
      // Spend the balance in full batches without advancing either clock.
      for (let n = 0; n < extra; n += 100) {
        const next = pool.evaluate(state, batch, new Date(ms), healthy);
        if (next.kind !== 'granted') throw Error(next.kind);
        Object.assign(state, next.next);
      }
      expect(pool.evaluate(state, batch, new Date(ms), healthy)).toEqual({ kind: 'throttled', retryAfterSeconds: 1 });
      return extra;
    });
    expect(extras.reduce((a, b) => a + b)).toBe(1600);
    expect(extras.filter(n => n === 0)).toHaveLength(6);
    sessions.reverse();
    expect(remaining(pool.evaluate(empty, batch, new Date(1000), healthy))).toBe(0);
  }
});

it('releases only grants that aged out, including a partial grant across a second boundary', () => {
  let ms = 999;
  const pool = new boost.StorageSessionBoost('1000', () => ms);
  const grant = () => remaining(pool.evaluate(empty, batch, new Date(1000), { ...healthy, mode: 'enforce' }));
  expect(grant()).toBe(900);
  ms = 1000;
  expect(grant()).toBe(700);
  ms = 1998;
  expect(grant()).toBe(0);
  ms = 1999;
  expect(grant()).toBe(900);
  ms = 2000;
  expect(grant()).toBe(700);
});

it('counts granted classes only and does not spend boost on a refusal or a full bucket', async () => {
  const pool = new boost.StorageSessionBoost();
  const metric = metricsRegistry.getSingleMetric('breeze_backup_storage_session_rate_grants_total')!;
  const values = async () => (await metric.get()).values.map(v => [v.labels, v.value] as const);
  const before = await values();
  for (let i = 0; i < 5; i++) {
    pool.evaluate({ ...empty, rateObjectsAvailable: 1000 }, batch, new Date(1000), healthy);
    pool.evaluate({ ...empty, maxCalls: 0 }, batch, new Date(1000), healthy);
  }
  expect(remaining(pool.evaluate(empty, batch, new Date(1000), healthy))).toBe(400);
  expect(await values()).toEqual(before.map(([labels, n]) =>
    [labels, n + (labels.rate === 'floor' ? 5 : 1)]));
  expect(before.map(([labels]) => labels)).toEqual([{ rate: 'floor' }, { rate: 'boosted' }]);
});

it('sustains the ceiling for a helper that waits 1 to 1.5 seconds after each refusal', () => {
  // The helper sleeps for Retry-After plus up to half as much again
  // (agent storagesession/control.go), then asks for batches until refused.
  let ms = 0;
  const pool = new boost.StorageSessionBoost('500', () => ms);
  let state: StorageSessionBudgetState = { ...empty };
  const waits = [1000, 1500, 1250, 1100, 1400];
  for (let n = 0; ms < 60_000; n++) {
    ms += waits[n % waits.length]!;
    for (;;) {
      const decision = pool.evaluate(state, batch, new Date(ms), healthy);
      if (decision.kind !== 'granted') {
        expect(decision).toEqual({ kind: 'throttled', retryAfterSeconds: 1 });
        break;
      }
      state = { ...state, ...decision.next };
    }
  }
  expect(state.resolvedObjectCount / (ms / 1000)).toBeGreaterThan(490);
  expect(state.resolvedObjectCount / (ms / 1000)).toBeLessThanOrEqual(500);
});

it('recovers from a server clock that steps back instead of waiting for it to catch up', () => {
  const at = new Date(3_600_000);
  for (const [back, refilledAt] of [[5_000, at], [5_001, new Date(at.getTime() - 5_001)], [600_000, new Date(at.getTime() - 600_000)]] as const) {
    const state = { ...empty, rateObjectsAvailable: 100, rateRefilledAt: at };
    const now = new Date(at.getTime() - back);
    const decision = evaluateStorageSessionBudget(state, batch, now);
    if (decision.kind !== 'granted') throw Error(decision.kind);
    expect(decision.next.rateRefilledAt).toEqual(refilledAt);
    // Nothing is credited for the step itself.
    expect(decision.next.rateObjectsAvailable).toBe(0);
  }
});

it('never rewinds a refill timestamp when older calls get the lock later', () => {
  const state = { ...empty, rateObjectsAvailable: 100, rateRefilledAt: new Date(1500) };
  const first = evaluateStorageSessionBudget(state, batch, new Date(200), 500);
  if (first.kind !== 'granted') throw Error(first.kind);
  expect(evaluateStorageSessionBudget({ ...state, ...first.next }, batch, new Date(1500), 500).kind).toBe('throttled');
});
