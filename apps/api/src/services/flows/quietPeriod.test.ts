import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  ttl: new Map<string, number>(),
  redis: null as unknown,
  activeTokens: new Set<string>(),
  lookups: [] as string[][],
  /** What the run rows say. */
  holds: [] as Array<{ deviceId: string; token: string; firedAt: string | null; createdAt: Date; active: boolean }>,
}));

vi.mock('../../db', () => ({
  runOutsideDbContext: <T>(fn: () => T) => fn(),
  withSystemDbAccessContext: <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock('../redis', () => ({ getRedis: () => h.redis }));
vi.mock('../rate-limit', () => ({ assertOutsideHeldDbContextSafe: () => {} }));
vi.mock('./runStore', () => ({
  activeRunTokens: async (_flowId: string, _orgId: string, tokens: string[]) => {
    h.lookups.push([...tokens]);
    return new Set(tokens.filter((t) => h.activeTokens.has(t)));
  },
  flowRunsHoldingDevices: async (input: { excludeToken: string; deviceIds: string[] }) =>
    h.holds.filter((hold) => hold.token !== input.excludeToken && input.deviceIds.includes(hold.deviceId)),
}));

import { claimFlowDevices, EVENT_RUNS_PER_MINUTE, takeFlowEventRunSlot } from './quietPeriod';

/** Just the commands the module uses, with Redis' semantics. */
function fakeRedis() {
  const set = (key: string, value: string, ttlMs: number, nx: boolean) => {
    if (nx && h.store.has(key)) return null;
    h.store.set(key, value);
    h.ttl.set(key, ttlMs);
    return 'OK';
  };
  const run = (script: string, key: string, args: string[]) => {
    if ((h.store.get(key) ?? '') !== args[0]) return 0;
    if (script.includes("'DEL'")) h.store.delete(key);
    else set(key, args[1]!, Number(args[2]), false);
    return 1;
  };
  return {
    pipeline() {
      const ops: Array<() => unknown> = [];
      const p = {
        set: (key: string, value: string, _px: string, ttl: number, _nx: string) => { ops.push(() => set(key, value, ttl, true)); return p; },
        incr: (key: string) => { ops.push(() => { const n = Number(h.store.get(key) ?? 0) + 1; h.store.set(key, String(n)); return n; }); return p; },
        eval: (script: string, _n: number, key: string, ...args: string[]) => { ops.push(() => run(script, key, args)); return p; },
        expire: (key: string, s: number) => { ops.push(() => { h.ttl.set(key, s * 1000); return 1; }); return p; },
        exec: async () => ops.map((op) => [null, op()]),
      };
      return p;
    },
    mget: async (...keys: string[]) => keys.map((k) => h.store.get(k) ?? null),
    eval: async (script: string, _n: number, key: string, ...args: string[]) => run(script, key, args),
  };
}

const FLOW = 'f0000000-0000-4000-8000-000000000001';
const ORG = 'a0000000-0000-4000-8000-000000000001';
const D1 = 'd0000000-0000-4000-8000-000000000001';
const D2 = 'd0000000-0000-4000-8000-000000000002';
const T0 = new Date('2026-12-15T06:10:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const claim = (token: string, deviceIds: string[], now: Date, over: Record<string, unknown> = {}) =>
  claimFlowDevices({ flowId: FLOW, orgId: ORG, token, deviceIds, quietMinutes: 60, now, ...over });

beforeEach(() => {
  h.store.clear(); h.ttl.clear(); h.activeTokens.clear(); h.lookups = []; h.holds = [];
  h.redis = fakeRedis();
});

describe('claimFlowDevices', () => {
  it('a device that came online at 06:10 runs from the event; the 06:15 slot counts it as covered', async () => {
    expect((await claim('event:e1', [D1], at(0))).allowed).toEqual([D1]);
    const slot = await claim('schedule:t:06:15', [D1, D2], at(5));
    expect(slot.allowed).toEqual([D2]);
    expect(slot.covered).toEqual([{ deviceId: D1, by: 'event:e1' }]);
  });

  it('fifty reconnects in an hour give one run', async () => {
    let runs = 0;
    for (let i = 0; i < 50; i += 1) runs += (await claim(`event:${i}`, [D1], at(i))).allowed.length;
    expect(runs).toBe(1);
  });

  it('a run\'s own claim never covers it: a later step, a retried slice and a redelivered event pass', async () => {
    await claim('event:e1', [D1], at(0));
    const again = await claim('event:e1', [D1], at(30));
    expect(again.allowed).toEqual([D1]);
    expect(again.covered).toEqual([]);
  });

  it('after the period the device runs again, unless the run that holds it is still active', async () => {
    await claim('event:e1', [D1], at(0));
    h.activeTokens.add('event:e1');
    expect((await claim('event:e2', [D1], at(61))).covered).toEqual([{ deviceId: D1, by: 'event:e1' }]);
    h.activeTokens.clear();
    expect((await claim('event:e3', [D1], at(62))).allowed).toEqual([D1]);
    // e3 took the claim over, so its own period starts now.
    expect((await claim('event:e4', [D1], at(63))).covered).toEqual([{ deviceId: D1, by: 'event:e3' }]);
  });

  it('asks for the holders once, whatever the number of devices', async () => {
    await claim('schedule:a', [D1, D2], at(0));
    await claim('schedule:b', [D1, D2], at(61));
    expect(h.lookups).toEqual([['schedule:a']]);
  });

  it('a run of the period has its device although the key is gone, and gives nothing else away', async () => {
    h.holds = [{ deviceId: D1, token: 'event:e1', firedAt: at(0).toISOString(), createdAt: at(0), active: false }];
    const second = await claim('event:e2', [D1, D2], at(30));
    expect(second.allowed).toEqual([D2]);
    expect(second.covered).toEqual([{ deviceId: D1, by: 'event:e1' }]);
    // The key it took for D1 is given back: after the period the device runs.
    expect((await claim('event:e3', [D1], at(60))).allowed).toEqual([D1]);
  });

  it('counts a run from its trigger, not from when its row was written, unless it is still active', async () => {
    const hold = { deviceId: D1, token: 'schedule:t:06', firedAt: at(0).toISOString(), createdAt: at(2) };
    h.holds = [{ ...hold, active: false }];
    expect((await claim('schedule:t:07', [D1], at(60))).allowed).toEqual([D1]);
    h.store.clear();
    h.holds = [{ ...hold, active: true }];
    expect((await claim('schedule:t:07', [D1], at(60))).covered).toEqual([{ deviceId: D1, by: 'schedule:t:06' }]);
  });

  it('two slots exactly one period apart both run', async () => {
    for (const hour of [0, 60, 120]) expect((await claim(`schedule:t:${hour}`, [D1], at(hour))).allowed).toEqual([D1]);
  });

  it('two claims that both see an expired holder: one gets the device', async () => {
    await claim('event:e1', [D1], at(0));
    const results = await Promise.all([claim('event:e2', [D1], at(61)), claim('event:e3', [D1], at(61))]);
    expect(results.map((r) => r.allowed.length).sort()).toEqual([0, 1]);
  });

  it('another organization or another flow is never covered', async () => {
    await claim('event:e1', [D1], at(0));
    expect((await claim('event:e2', [D1], at(1), { orgId: 'a0000000-0000-4000-8000-000000000002' })).allowed).toEqual([D1]);
    expect((await claim('event:e2', [D1], at(1), { flowId: 'f0000000-0000-4000-8000-000000000002' })).allowed).toEqual([D1]);
  });

  it('quiet period 0 runs every occurrence and writes nothing', async () => {
    for (let i = 0; i < 3; i += 1) expect((await claim(`event:${i}`, [D1], at(0), { quietMinutes: 0 })).allowed).toEqual([D1]);
    expect(h.store.size).toBe(0);
  });

  it('release gives back only what this claim took', async () => {
    await claim('event:e1', [D1], at(0));
    const mixed = await claim('event:e1', [D1, D2], at(1));
    await mixed.release();
    expect((await claim('event:e2', [D1, D2], at(2))).allowed).toEqual([D2]);
  });

  it('release puts back nothing over a later holder', async () => {
    const first = await claim('event:e1', [D1], at(0));
    await claim('event:e2', [D1], at(61));
    await first.release();
    expect((await claim('event:e3', [D1], at(62))).covered).toEqual([{ deviceId: D1, by: 'event:e2' }]);
  });

  it('a claim that fails half way gives back what it had already taken', async () => {
    await claim('event:e1', [D1], at(0));
    const redis = fakeRedis();
    h.redis = { ...redis, mget: async () => { throw new Error('connection lost'); } };
    await expect(claim('schedule:a', [D1, D2], at(5))).rejects.toThrow('connection lost');
    h.redis = redis;
    expect((await claim('event:e2', [D1, D2], at(6))).allowed).toEqual([D2]);
  });

  it('without Redis the claim fails: nothing is decided on a guess', async () => {
    h.redis = null;
    await expect(claim('event:e1', [D1], at(0))).rejects.toThrow(/Redis/);
  });
});

describe('takeFlowEventRunSlot', () => {
  it('the 61st event-started run in a minute is refused; the next minute starts over', async () => {
    const results: boolean[] = [];
    for (let i = 0; i < 61; i += 1) results.push(await takeFlowEventRunSlot(FLOW, ORG, at(0)));
    expect(results.filter(Boolean)).toHaveLength(EVENT_RUNS_PER_MINUTE);
    expect(results[60]).toBe(false);
    expect(await takeFlowEventRunSlot(FLOW, ORG, at(1))).toBe(true);
  });

  it('one organization never spends another organization\'s slots of a partner-wide flow', async () => {
    for (let i = 0; i < 61; i += 1) await takeFlowEventRunSlot(FLOW, ORG, at(0));
    expect(await takeFlowEventRunSlot(FLOW, 'a0000000-0000-4000-8000-000000000002', at(0))).toBe(true);
  });
});
