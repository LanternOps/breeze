import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  hashes: new Map<string, Map<string, number>>(),
  ttlSeconds: new Map<string, number>(),
  redis: null as unknown,
  running: new Map<string, string>(),
  lookups: [] as Array<{ excludeRunId: string; deviceIds: string[] }>,
}));

vi.mock('./redis', () => ({ getRedis: () => h.redis }));
vi.mock('./configPolicyAutomationTriggerReads', () => ({
  runningItemRunsHolding: async (input: { excludeRunId: string; deviceIds: string[] }) => {
    h.lookups.push({ excludeRunId: input.excludeRunId, deviceIds: [...input.deviceIds] });
    return new Map(input.deviceIds.filter((id) => h.running.has(id)).map((id) => [id, h.running.get(id)!]));
  },
}));

import {
  AUTOMATION_EVENT_RUNS_PER_MINUTE,
  claimAutomationDevices,
  configPolicyRunIdFor,
  countTriggerOutcome,
  readTriggerCounters,
  takeAutomationEventRunSlot,
} from './automationQuietPeriod';

/** Just the commands the module uses, with Redis' semantics. */
function fakeRedis() {
  const set = (key: string, value: string, ttl: number, nx: boolean) => {
    if (nx && h.store.has(key)) return null;
    h.store.set(key, value);
    h.ttlSeconds.set(key, ttl);
    return 'OK';
  };
  const del = (key: string, expected: string) => {
    if (h.store.get(key) !== expected) return 0;
    h.store.delete(key);
    return 1;
  };
  const hincrby = (key: string, field: string, by: number) => {
    const hash = h.hashes.get(key) ?? new Map<string, number>();
    hash.set(field, (hash.get(field) ?? 0) + by);
    h.hashes.set(key, hash);
    return hash.get(field);
  };
  return {
    pipeline() {
      const ops: Array<() => unknown> = [];
      const p = {
        set: (key: string, value: string, _ex: string, ttl: number, _nx: string) => { ops.push(() => set(key, value, ttl, true)); return p; },
        incr: (key: string) => { ops.push(() => { const n = Number(h.store.get(key) ?? 0) + 1; h.store.set(key, String(n)); return n; }); return p; },
        expire: (key: string, s: number) => { ops.push(() => { h.ttlSeconds.set(key, s); return 1; }); return p; },
        hincrby: (key: string, field: string, by: number) => { ops.push(() => hincrby(key, field, by)); return p; },
        hgetall: (key: string) => { ops.push(() => Object.fromEntries([...(h.hashes.get(key) ?? new Map()).entries()].map(([f, v]) => [f, String(v)]))); return p; },
        eval: (_script: string, _n: number, key: string, expected: string) => { ops.push(() => del(key, expected)); return p; },
        exec: async () => ops.map((op) => [null, op()]),
      };
      return p;
    },
    mget: async (...keys: string[]) => keys.map((k) => h.store.get(k) ?? null),
    eval: async (_script: string, _n: number, key: string, expected: string) => del(key, expected),
  };
}

const POLICY = 'c0000000-0000-4000-8000-000000000001';
const ITEM = 'b0000000-0000-4000-8000-000000000001';
const TRIGGER = 'e0000000-0000-4000-8000-000000000001';
const D1 = 'd0000000-0000-4000-8000-000000000001';
const D2 = 'd0000000-0000-4000-8000-000000000002';
const RUN_A = 'a0000000-0000-4000-8000-00000000000a';
const RUN_B = 'a0000000-0000-4000-8000-00000000000b';
const quietKey = (deviceId: string) => `automation-quiet:${POLICY}:${ITEM}:${deviceId}`;

const claim = (runId: string, deviceIds: string[], quietPeriodMinutes = 60) =>
  claimAutomationDevices({ configPolicyId: POLICY, itemKey: ITEM, runId, occurrenceKey: `${ITEM}:occurrence-of-${runId}`, deviceIds, quietPeriodMinutes });

beforeEach(() => {
  h.store.clear();
  h.hashes.clear();
  h.ttlSeconds.clear();
  h.running.clear();
  h.lookups = [];
  h.redis = fakeRedis();
});

describe('claimAutomationDevices (#13838, C10)', () => {
  it('quiet period 0 runs every occurrence: everything allowed, nothing read or written', async () => {
    h.redis = null;
    const result = await claim(RUN_A, [D1, D2], 0);
    expect(result.allowed).toEqual([D1, D2]);
    expect(result.covered).toEqual([]);
  });

  it('the first run of a period claims each device for the period, keyed per policy, item and device', async () => {
    const result = await claim(RUN_A, [D1, D2]);
    expect(result.allowed).toEqual([D1, D2]);
    expect(h.store.get(quietKey(D1))).toBe(RUN_A);
    expect(h.ttlSeconds.get(quietKey(D1))).toBe(3600);
  });

  it('another run inside the period finds the device covered by the run that holds it', async () => {
    await claim(RUN_A, [D1]);
    const result = await claim(RUN_B, [D1, D2]);
    expect(result.allowed).toEqual([D2]);
    expect(result.covered).toEqual([{ deviceId: D1, runId: RUN_A }]);
  });

  it('the same run claiming again (a replayed job) keeps its devices and reports them held', async () => {
    await claim(RUN_A, [D1]);
    const result = await claim(RUN_A, [D1]);
    expect(result.allowed).toEqual([D1]);
    expect(result.held).toEqual([D1]);
    expect(result.covered).toEqual([]);
  });

  it('a device whose run is still running after the period is covered by that run, and the new claim is given back', async () => {
    h.running.set(D1, RUN_A);
    const result = await claim(RUN_B, [D1, D2]);
    expect(result.allowed).toEqual([D2]);
    expect(result.covered).toEqual([{ deviceId: D1, runId: RUN_A }]);
    expect(h.store.has(quietKey(D1))).toBe(false);
    expect(h.lookups).toEqual([{ excludeRunId: RUN_B, deviceIds: [D1, D2] }]);
  });

  it('release gives back only the devices this call claimed', async () => {
    await claim(RUN_A, [D1]);
    const result = await claim(RUN_B, [D1, D2]);
    await result.release();
    expect(h.store.get(quietKey(D1))).toBe(RUN_A);
    expect(h.store.has(quietKey(D2))).toBe(false);
  });

  it('a pipeline that fails after sending its SETs leaves no claim behind', async () => {
    const real = fakeRedis();
    h.redis = {
      ...real,
      pipeline() {
        const p = real.pipeline();
        const exec = p.exec;
        p.exec = async () => { await exec(); throw new Error('connection reset'); };
        return p;
      },
    };
    await expect(claim(RUN_A, [D1, D2])).rejects.toThrow(/connection reset/);
    expect(h.store.has(quietKey(D1))).toBe(false);
    expect(h.store.has(quietKey(D2))).toBe(false);
  });

  it('a pipeline with one failed reply gives back the claims it did set', async () => {
    const real = fakeRedis();
    h.redis = {
      ...real,
      pipeline() {
        const p = real.pipeline();
        const exec = p.exec;
        p.exec = async () => {
          const replies = await exec();
          return replies.map((reply, n) => (n === 1 ? [new Error('OOM'), null] : reply));
        };
        return p;
      },
    };
    await expect(claim(RUN_A, [D1, D2])).rejects.toThrow(/OOM/);
    expect(h.store.has(quietKey(D1))).toBe(false);
  });

  it('throws when Redis is unavailable and the period is not 0: nothing runs on a guess', async () => {
    h.redis = null;
    await expect(claim(RUN_A, [D1])).rejects.toThrow(/Redis/);
  });
});

describe('takeAutomationEventRunSlot (#13838, C10)', () => {
  it(`allows ${AUTOMATION_EVENT_RUNS_PER_MINUTE} event-started runs per policy item and minute, then refuses`, async () => {
    const now = new Date('2027-01-01T06:10:30Z');
    const results: boolean[] = [];
    for (let i = 0; i < AUTOMATION_EVENT_RUNS_PER_MINUTE + 1; i++) {
      results.push(await takeAutomationEventRunSlot(POLICY, ITEM, now));
    }
    expect(results.filter(Boolean)).toHaveLength(AUTOMATION_EVENT_RUNS_PER_MINUTE);
    expect(results.at(-1)).toBe(false);
    const key = `automation-event-rate:${POLICY}:${ITEM}:${Math.floor(now.getTime() / 60_000)}`;
    expect(h.store.get(key)).toBe(String(AUTOMATION_EVENT_RUNS_PER_MINUTE + 1));
    expect(h.ttlSeconds.get(key)).toBe(120);
    // The next minute starts again.
    expect(await takeAutomationEventRunSlot(POLICY, ITEM, new Date('2027-01-01T06:11:00Z'))).toBe(true);
  });

  it('without Redis, or when Redis fails, the limit lets the event run (a flood guard, not a correctness check)', async () => {
    h.redis = null;
    expect(await takeAutomationEventRunSlot(POLICY, ITEM)).toBe(true);
    h.redis = { pipeline: () => ({ incr() { return this; }, expire() { return this; }, exec: async () => { throw new Error('down'); } }) };
    expect(await takeAutomationEventRunSlot(POLICY, ITEM)).toBe(true);
  });
});

describe('trigger counters (#13838, C10)', () => {
  it('counts covered and dropped per trigger and UTC day, kept 8 days', async () => {
    const now = new Date('2027-01-08T23:30:00Z');
    await countTriggerOutcome(TRIGGER, 'covered', 3, now);
    await countTriggerOutcome(TRIGGER, 'dropped', 1, now);
    const key = `automation-trigger-counters:${TRIGGER}:2027-01-08`;
    expect(Object.fromEntries(h.hashes.get(key)!)).toEqual({ covered: 3, dropped: 1 });
    expect(h.ttlSeconds.get(key)).toBe(8 * 24 * 60 * 60);
  });

  it('reads the last 7 days, skipping days with no count', async () => {
    const now = new Date('2027-01-08T12:00:00Z');
    await countTriggerOutcome(TRIGGER, 'covered', 2, new Date('2027-01-08T01:00:00Z'));
    await countTriggerOutcome(TRIGGER, 'dropped', 5, new Date('2027-01-02T01:00:00Z'));
    await countTriggerOutcome(TRIGGER, 'covered', 9, new Date('2027-01-01T01:00:00Z'));
    expect(await readTriggerCounters([TRIGGER], now)).toEqual([
      { triggerKey: TRIGGER, day: '2027-01-08', covered: 2, dropped: 0 },
      { triggerKey: TRIGGER, day: '2027-01-02', covered: 0, dropped: 5 },
    ]);
  });

  it('a counter write without Redis is skipped, not thrown; a read without Redis answers null', async () => {
    h.redis = null;
    await expect(countTriggerOutcome(TRIGGER, 'covered', 1)).resolves.toBeUndefined();
    expect(await readTriggerCounters([TRIGGER])).toBeNull();
  });
});

describe('configPolicyRunIdFor', () => {
  it('is a stable uuid per policy and occurrence', () => {
    const a = configPolicyRunIdFor(POLICY, `${ITEM}:${TRIGGER}:schedule:202701010615`);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(configPolicyRunIdFor(POLICY, `${ITEM}:${TRIGGER}:schedule:202701010615`)).toBe(a);
    expect(configPolicyRunIdFor(POLICY, `${ITEM}:${TRIGGER}:schedule:202701010616`)).not.toBe(a);
    expect(configPolicyRunIdFor('c0000000-0000-4000-8000-000000000002', `${ITEM}:${TRIGGER}:schedule:202701010615`)).not.toBe(a);
  });
});
