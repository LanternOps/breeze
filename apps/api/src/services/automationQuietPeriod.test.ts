import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  hashes: new Map<string, Map<string, number>>(),
  ttlSeconds: new Map<string, number>(),
  /** The fake's clock and each key's expiry on it. */
  now: 0,
  expiresAt: new Map<string, number>(),
  /** Runs after a read of the claims, before anything is written: another process in between. */
  afterRead: null as (() => void) | null,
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
  const get = (key: string) => {
    if ((h.expiresAt.get(key) ?? Infinity) <= h.now) { h.store.delete(key); h.expiresAt.delete(key); }
    return h.store.get(key) ?? '';
  };
  /** The module's two scripts, told apart by their arguments: (seen, next, ttl) sets, (entry) releases. */
  const script = (key: string, args: string[]) => {
    if (args.length === 3) {
      if (get(key) !== args[0]) return 0;
      h.store.set(key, args[1]!);
      h.expiresAt.set(key, h.now + Number(args[2]));
      return 1;
    }
    const kept = get(key).split(',').filter((entry) => entry !== '' && entry !== args[0]);
    if (kept.join(',') === get(key)) return 0;
    if (kept.length === 0) h.store.delete(key);
    else h.store.set(key, kept.join(','));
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
        incr: (key: string) => { ops.push(() => { const n = Number(h.store.get(key) ?? 0) + 1; h.store.set(key, String(n)); return n; }); return p; },
        expire: (key: string, s: number) => { ops.push(() => { h.ttlSeconds.set(key, s); return 1; }); return p; },
        pttl: (key: string) => { ops.push(() => (get(key) ? (h.expiresAt.get(key) ?? h.now - 1) - h.now : -2)); return p; },
        hincrby: (key: string, field: string, by: number) => { ops.push(() => hincrby(key, field, by)); return p; },
        hgetall: (key: string) => { ops.push(() => Object.fromEntries([...(h.hashes.get(key) ?? new Map()).entries()].map(([f, v]) => [f, String(v)]))); return p; },
        eval: (_script: string, _n: number, key: string, ...args: string[]) => { ops.push(() => script(key, args)); return p; },
        exec: async () => ops.map((op) => [null, op()] as [Error | null, unknown]),
      };
      return p;
    },
    mget: async (...keys: string[]) => {
      const values = keys.map((k) => get(k) || null);
      h.afterRead?.();
      return values;
    },
    eval: async (_script: string, _n: number, key: string, ...args: string[]) => script(key, args),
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

const at = (time: string) => new Date(`2027-01-08T${time}Z`);
const slotOccurrence = (slot: string) => `${ITEM}:${TRIGGER}:schedule:20270108${slot.replace(':', '')}`;
const eventOccurrence = (id: string) => `${ITEM}:${TRIGGER}:event:${D1}:${id}`;

/**
 * One occurrence of the item processed at `processedAt`: the schedule slot
 * `slot`, else an event. Its run id is the occurrence's, as in the worker.
 */
function claimAt(
  runId: string | null,
  processedAt: string,
  o: { slot?: string; event?: string; deviceIds?: string[]; minutes?: number } = {},
) {
  const occurrenceKey = o.slot ? slotOccurrence(o.slot) : eventOccurrence(o.event ?? `event-${processedAt}`);
  h.now = at(processedAt).getTime();
  return claimAutomationDevices({
    configPolicyId: POLICY,
    itemKey: ITEM,
    runId: runId ?? configPolicyRunIdFor(POLICY, occurrenceKey),
    occurrenceKey,
    deviceIds: o.deviceIds ?? [D1],
    quietPeriodMinutes: o.minutes ?? 60,
    now: at(processedAt),
  });
}
const ran = (result: { allowed: string[] }) => result.allowed.length > 0;

beforeEach(() => {
  h.store.clear();
  h.hashes.clear();
  h.ttlSeconds.clear();
  h.now = Date.now();
  h.expiresAt.clear();
  h.afterRead = null;
  h.running.clear();
  h.lookups = [];
  h.redis = fakeRedis();
});

describe('claimAutomationDevices (#13838, C10)', () => {
  it('quiet period 0 runs every occurrence: everything allowed, nothing left to take, nothing read or written', async () => {
    h.redis = null;
    const result = await claim(RUN_A, [D1, D2, D1], 0);
    expect(result.allowed).toEqual([D1, D2]);
    // `held` is what tells the worker that no event run slot has to be taken.
    expect(result.held).toEqual([D1, D2]);
    expect(result.covered).toEqual([]);
    await expect(result.release()).resolves.toBeUndefined();
    expect(h.lookups).toEqual([]);
  });

  it('the first run of a period claims each device for the period, keyed per policy, item and device', async () => {
    const result = await claimAt(RUN_A, '10:07:00', { slot: '10:00', deviceIds: [D1, D2] });
    expect(result.allowed).toEqual([D1, D2]);
    expect(h.store.get(quietKey(D1))).toBe(`${at('10:00:00').getTime()}|${RUN_A}`);
    // It outlives the period by the 6 hours in which a late slot is still accepted.
    expect(h.expiresAt.get(quietKey(D1))! - h.now).toBe(7 * 60 * 60_000);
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
    expect(h.store.get(quietKey(D1))).toMatch(new RegExp(`^\\d+\\|${RUN_A}$`));
    expect(h.store.has(quietKey(D2))).toBe(false);
  });

  it('a pipeline that fails after sending its writes leaves no claim behind', async () => {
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

describe('the period counts from the trigger (#13824)', () => {
  it.each([
    ['both on time', '10:00:01', '11:00:01'],
    ['the first later than the second', '10:00:20', '11:00:05'],
    ['the first seven minutes late', '10:07:00', '11:00:00'],
    ['the second late', '10:00:00', '11:09:00'],
    ['both late', '10:30:00', '11:30:00'],
  ])('an hourly schedule with 60 minutes runs every hour: %s', async (_name, first, second) => {
    expect(ran(await claimAt(null, first, { slot: '10:00' }))).toBe(true);
    expect(ran(await claimAt(null, second, { slot: '11:00' }))).toBe(true);
  });

  it('an hourly schedule runs every hour when the slots are processed out of order, and each stays claimed', async () => {
    expect(ran(await claimAt(null, '11:00:02', { slot: '11:00' }))).toBe(true);
    expect(ran(await claimAt(null, '11:00:03', { slot: '10:00' }))).toBe(true);
    // The late slot took nothing from the later one: 11:00 still covers what follows it.
    expect(ran(await claimAt(null, '11:30:00'))).toBe(false);
    // Nor is it forgotten: another late slot of its hour is covered by it.
    const late = await claimAt(null, '11:31:00', { slot: '09:30' });
    expect(late.covered).toEqual([{ deviceId: D1, runId: configPolicyRunIdFor(POLICY, slotOccurrence('10:00')) }]);
  });

  it('every 15 minutes: with 60 one slot an hour runs, with 0 every slot', async () => {
    const slots = ['10:00', '10:15', '10:30', '10:45', '11:00', '11:15'];
    const run = async (minutes: number) => {
      const out: string[] = [];
      for (const slot of slots) if (ran(await claimAt(null, `${slot}:09`, { slot, minutes }))) out.push(slot);
      return out;
    };
    expect(await run(60)).toEqual(['10:00', '11:00']);
    expect(await run(0)).toEqual(slots);
  });

  it('an event at 10:10 covers the 11:00 slot and not the 11:15 slot', async () => {
    const event = await claimAt(null, '10:10:00', { event: 'e1' });
    expect(ran(event)).toBe(true);
    expect((await claimAt(null, '11:12:00', { slot: '11:00' })).covered)
      .toEqual([{ deviceId: D1, runId: configPolicyRunIdFor(POLICY, eventOccurrence('e1')) }]);
    expect(ran(await claimAt(null, '11:15:01', { slot: '11:15' }))).toBe(true);
  });

  it('a slot processed late covers an event from its own time, not from its processing', async () => {
    expect(ran(await claimAt(null, '10:20:00', { slot: '10:00' }))).toBe(true);
    expect(ran(await claimAt(null, '10:59:59'))).toBe(false);
    expect(ran(await claimAt(null, '11:00:00'))).toBe(true);
  });

  it('a slot is covered by an event that ran after it was due, before it was processed', async () => {
    expect(ran(await claimAt(null, '11:10:00'))).toBe(true);
    expect(ran(await claimAt(null, '11:12:00', { slot: '11:00' }))).toBe(false);
  });

  it('a slot processed before its time, by a clock that is behind, is claimed until its period has ended', async () => {
    expect(ran(await claimAt(null, '09:56:00', { slot: '10:00' }))).toBe(true);
    expect(h.expiresAt.get(quietKey(D1))! - at('10:00:00').getTime()).toBe(7 * 60 * 60_000);
  });

  it('clocks that differ: a claim from a clock ahead covers its period and no more', async () => {
    // The slot was claimed by a process whose clock runs three minutes ahead.
    expect(ran(await claimAt(null, '11:00:00', { slot: '11:00' }))).toBe(true);
    expect(ran(await claimAt(null, '10:57:30'))).toBe(false);
    // A clock years ahead does not cover the device until then, and its claim is dropped.
    h.store.set(quietKey(D2), `${new Date('2031-01-01T00:00:00Z').getTime()}|${RUN_A}`);
    expect(ran(await claimAt(RUN_B, '12:00:00', { deviceIds: [D2] }))).toBe(true);
    expect(h.store.get(quietKey(D2))).toBe(`${at('12:00:00').getTime()}|${RUN_B}`);
  });

  it('the change of the clocks: slots are UTC minutes, so both 01:30 of the longer night run', async () => {
    // 01:30 in New York on 2026-11-01, before and after the clocks go back.
    const slot = (key: string, now: string) => {
      h.now = new Date(now).getTime();
      return claimAutomationDevices({
        configPolicyId: POLICY, itemKey: ITEM, runId: key, occurrenceKey: `${ITEM}:${TRIGGER}:schedule:${key}`,
        deviceIds: [D1], quietPeriodMinutes: 60, now: new Date(now),
      });
    };
    expect(ran(await slot('202611010530', '2026-11-01T05:30:40Z'))).toBe(true);
    expect(ran(await slot('202611010630', '2026-11-01T06:30:02Z'))).toBe(true);
  });

  it('minutes are elapsed time: a daily slot with 1440 minutes is covered on the 23-hour day', async () => {
    // 03:00 in New York on the day before the clocks go forward (2027-03-14), that day, and the day after.
    const slot = (key: string, now: string) => {
      h.now = new Date(now).getTime();
      return claimAutomationDevices({
        configPolicyId: POLICY, itemKey: ITEM, runId: key, occurrenceKey: `${ITEM}:${TRIGGER}:schedule:${key}`,
        deviceIds: [D1], quietPeriodMinutes: 1440, now: new Date(now),
      });
    };
    expect(ran(await slot('202703130800', '2027-03-13T08:00:05Z'))).toBe(true);
    expect(ran(await slot('202703140700', '2027-03-14T07:00:05Z'))).toBe(false);
    expect(ran(await slot('202703150700', '2027-03-15T07:00:05Z'))).toBe(true);
  });

  it('a run an execute job still runs keeps its devices, also from the slot a period later', async () => {
    const first = configPolicyRunIdFor(POLICY, slotOccurrence('10:00'));
    expect(ran(await claimAt(null, '10:58:00', { slot: '10:00', deviceIds: [D1, D2] }))).toBe(true);
    h.running.set(D1, first);
    const second = await claimAt(null, '11:00:01', { slot: '11:00', deviceIds: [D1, D2] });
    expect(second.covered).toEqual([{ deviceId: D1, runId: first }]);
    expect(second.allowed).toEqual([D2]);
    // Only the refused claim was given back: the run that holds D1 keeps its own.
    expect(h.store.get(quietKey(D1))).toBe(`${at('10:00:00').getTime()}|${first}`);
  });

  it('a replay after a crash meets its own claim, whenever it comes and whatever ran since', async () => {
    await claimAt(null, '10:00:01', { slot: '10:00' });
    await claimAt(null, '11:00:01', { slot: '11:00' });
    const slot = await claimAt(null, '11:05:00', { slot: '10:00' });
    expect(slot.held).toEqual([D1]);
    expect(slot.allowed).toEqual([D1]);
    // Giving back is for the call that claimed: a replay's release changes nothing.
    const before = h.store.get(quietKey(D1));
    await slot.release();
    expect(h.store.get(quietKey(D1))).toBe(before);

    await claimAt(null, '10:00:00', { event: 'e1', deviceIds: [D2] });
    expect((await claimAt(null, '10:40:00', { event: 'e1', deviceIds: [D2] })).held).toEqual([D2]);
  });

  it('release takes back its own claim and leaves the others of the device', async () => {
    await claimAt(RUN_A, '10:00:01', { slot: '10:00' });
    const second = await claimAt(RUN_B, '11:00:01', { slot: '11:00' });
    await second.release();
    expect(h.store.get(quietKey(D1))).toBe(`${at('10:00:00').getTime()}|${RUN_A}`);
    expect(ran(await claimAt(null, '11:01:00'))).toBe(true);
  });

  it('one write of several that fails in its reply is given back with the others', async () => {
    const redis = fakeRedis();
    h.redis = {
      ...redis,
      pipeline: () => {
        const p = redis.pipeline();
        const { exec } = p;
        // Every write is applied; the reply to the second one is an error.
        p.exec = async () => (await exec()).map((reply, n) => (n === 1 ? [new Error('reply lost'), null] : reply) as [Error | null, unknown]);
        return p;
      },
    };
    await expect(claimAt(RUN_A, '10:00:00', { deviceIds: [D1, D2] })).rejects.toThrow('reply lost');
    expect(h.store.get(quietKey(D1))).toBeUndefined();
    expect(h.store.get(quietKey(D2))).toBeUndefined();
  });

  it('two processes at the same moment: the one whose write lands second reads again and is covered', async () => {
    h.afterRead = () => {
      h.afterRead = null;
      h.store.set(quietKey(D1), `${at('10:00:00').getTime()}|${RUN_A}`);
    };
    const result = await claimAt(RUN_B, '10:00:00', { event: 'e2' });
    expect(result.covered).toEqual([{ deviceId: D1, runId: RUN_A }]);
    expect(h.store.get(quietKey(D1))).toBe(`${at('10:00:00').getTime()}|${RUN_A}`);
  });

  it('two processes at the same moment with slots a period apart: both run', async () => {
    h.afterRead = () => {
      h.afterRead = null;
      h.store.set(quietKey(D1), `${at('10:00:00').getTime()}|${RUN_A}`);
    };
    expect(ran(await claimAt(RUN_B, '11:00:00', { slot: '11:00' }))).toBe(true);
    expect(h.store.get(quietKey(D1))).toBe(`${at('10:00:00').getTime()}|${RUN_A},${at('11:00:00').getTime()}|${RUN_B}`);
  });

  /** Before each of the next `times` writes another process claims a slot of its own, a period further back. */
  const contend = (times: number) => {
    let n = 0;
    h.afterRead = () => {
      if (n >= times) return;
      n += 1;
      const entry = `${at('11:00:00').getTime() - n * 60 * 60_000}|other-${n}`;
      const stored = h.store.get(quietKey(D1));
      h.store.set(quietKey(D1), stored ? `${entry},${stored}` : entry);
    };
  };

  it('losing the write to many processes in turn is not being covered: the device still runs', async () => {
    contend(20);
    expect(ran(await claimAt(RUN_B, '11:00:00', { slot: '11:00' }))).toBe(true);
  });

  it('a device whose key never stands still is undecided: the claim throws and gives back what it took', async () => {
    contend(Infinity);
    await expect(claimAt(RUN_B, '11:00:00', { slot: '11:00', deviceIds: [D1, D2] })).rejects.toThrow(/kept changing/);
    expect(h.store.get(quietKey(D2))).toBeUndefined();
    expect(h.store.get(quietKey(D1))).not.toContain(RUN_B);
  });

  it('the claims kept for a device are bounded, and the newest are the ones kept', async () => {
    for (let minute = 0; minute < 50; minute++) {
      const mm = String(minute).padStart(2, '0');
      expect(ran(await claimAt(`run-${mm}`, `10:${mm}:01`, { slot: `10:${mm}`, minutes: 1 }))).toBe(true);
    }
    const kept = h.store.get(quietKey(D1))!.split(',');
    expect(kept).toHaveLength(32);
    expect(kept.at(-1)).toBe(`${at('10:49:00').getTime()}|run-49`);
  });
});

describe('a claim in the old form, `<runId>` alone (#13838)', () => {
  /** As the code before wrote it: the value, with the period as its expiry from the time of processing. */
  const oldClaim = (runId: string, processedAt: string) => {
    h.store.set(quietKey(D1), runId);
    h.expiresAt.set(quietKey(D1), at(processedAt).getTime() + 60 * 60_000);
  };

  it('covers the rest of its period', async () => {
    oldClaim(RUN_A, '10:10:20');
    expect((await claimAt(RUN_B, '10:40:00')).covered).toEqual([{ deviceId: D1, runId: RUN_A }]);
  });

  it('of an hourly slot does not cover the next hour', async () => {
    oldClaim(RUN_A, '10:00:20');
    expect(ran(await claimAt(RUN_B, '11:00:05', { slot: '11:00' }))).toBe(true);
  });

  it('is met by a replay of its own run', async () => {
    oldClaim(RUN_A, '10:00:20');
    expect((await claimAt(RUN_A, '10:01:00', { slot: '10:00' })).held).toEqual([D1]);
  });

  it.each([['old', RUN_A], ['damaged', 'x|'], ['damaged', 'not a time|run'], ['damaged', ',,']])(
    'a value without an expiry that is %s (%s) covers nothing and does not throw', async (_name, value) => {
      h.store.set(quietKey(D1), value);
      expect(ran(await claimAt(RUN_B, '12:00:00'))).toBe(true);
      expect(h.store.get(quietKey(D1))).toBe(`${at('12:00:00').getTime()}|${RUN_B}`);
    });
});

describe('takeAutomationEventRunSlot (#13838, C10)', () => {
  const ORG_A = 'e0000000-0000-4000-8000-00000000000a';
  const ORG_B = 'e0000000-0000-4000-8000-00000000000b';

  it(`allows ${AUTOMATION_EVENT_RUNS_PER_MINUTE} event-started runs per policy item, organization and minute, then refuses`, async () => {
    const now = new Date('2027-01-01T06:10:30Z');
    const results: boolean[] = [];
    for (let i = 0; i < AUTOMATION_EVENT_RUNS_PER_MINUTE + 1; i++) {
      results.push(await takeAutomationEventRunSlot(POLICY, ITEM, ORG_A, now));
    }
    expect(results.filter(Boolean)).toHaveLength(AUTOMATION_EVENT_RUNS_PER_MINUTE);
    expect(results.at(-1)).toBe(false);
    const key = `automation-event-rate:${POLICY}:${ITEM}:${ORG_A}:${Math.floor(now.getTime() / 60_000)}`;
    expect(h.store.get(key)).toBe(String(AUTOMATION_EVENT_RUNS_PER_MINUTE + 1));
    expect(h.ttlSeconds.get(key)).toBe(120);
    // The next minute starts again.
    expect(await takeAutomationEventRunSlot(POLICY, ITEM, ORG_A, new Date('2027-01-01T06:11:00Z'))).toBe(true);
  });

  it('counts each organization of a policy item on its own', async () => {
    const now = new Date('2027-01-01T06:10:30Z');
    for (let i = 0; i < AUTOMATION_EVENT_RUNS_PER_MINUTE; i++) await takeAutomationEventRunSlot(POLICY, ITEM, ORG_A, now);
    expect(await takeAutomationEventRunSlot(POLICY, ITEM, ORG_A, now)).toBe(false);
    expect(await takeAutomationEventRunSlot(POLICY, ITEM, ORG_B, now)).toBe(true);
  });

  it('counts one organization\'s items and policies on their own', async () => {
    const now = new Date('2027-01-01T06:10:30Z');
    for (let i = 0; i < AUTOMATION_EVENT_RUNS_PER_MINUTE; i++) await takeAutomationEventRunSlot(POLICY, ITEM, ORG_A, now);
    expect(await takeAutomationEventRunSlot(POLICY, ITEM, ORG_A, now)).toBe(false);
    expect(await takeAutomationEventRunSlot(POLICY, 'b0000000-0000-4000-8000-0000000000ff', ORG_A, now)).toBe(true);
    expect(await takeAutomationEventRunSlot('c0000000-0000-4000-8000-0000000000ff', ITEM, ORG_A, now)).toBe(true);
  });

  it('without Redis, or when Redis fails, the limit lets the event run (a flood guard, not a correctness check)', async () => {
    h.redis = null;
    expect(await takeAutomationEventRunSlot(POLICY, ITEM, ORG_A)).toBe(true);
    h.redis = { pipeline: () => ({ incr() { return this; }, expire() { return this; }, exec: async () => { throw new Error('down'); } }) };
    expect(await takeAutomationEventRunSlot(POLICY, ITEM, ORG_A)).toBe(true);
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
