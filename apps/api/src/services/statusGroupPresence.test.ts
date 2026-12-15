import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A small in-memory stand-in for the ioredis calls the module makes: GET,
 * MGET, SET (NX, EX, PX) and DEL, with expiry driven by `clock.now`.
 */
const { store, zsets, clock, fake, state, mockCaptureException, mockRunAfterDbContextExit } = vi.hoisted(() => {
  const store = new Map<string, { value: string; expiresAt: number | null }>();
  const zsets = new Map<string, Map<string, number>>();
  const clock = { now: 1_000_000 };
  const state = {
    failing: false, available: true, throwOnGet: false, nullExec: false,
    betweenCommands: null as null | (() => Promise<unknown>),
  };
  const live = (key: string) => {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= clock.now) {
      store.delete(key);
      return null;
    }
    return entry.value;
  };
  const guard = () => { if (state.failing) throw new Error('redis down'); };
  const zset = (key: string) => {
    if (!zsets.has(key)) zsets.set(key, new Map());
    return zsets.get(key)!;
  };
  const score = (v: string | number) => (v === '+inf' ? Infinity : v === '-inf' ? -Infinity : Number(v));
  const commands = {
    get: (key: string) => live(key),
    mget: (...keys: string[]) => keys.map(live),
    set: (key: string, value: string, ...args: Array<string | number>) => {
      let expiresAt: number | null = null;
      let nx = false;
      for (let i = 0; i < args.length; i += 1) {
        const flag = String(args[i]).toUpperCase();
        if (flag === 'NX') nx = true;
        else if (flag === 'EX') expiresAt = clock.now + Number(args[++i]) * 1000;
        else if (flag === 'PX') expiresAt = clock.now + Number(args[++i]);
      }
      if (nx && live(key) !== null) return null;
      store.set(key, { value, expiresAt });
      return 'OK';
    },
    del: (key: string) => (store.delete(key) ? 1 : 0),
    zadd: (key: string, s: number, member: string) => { zset(key).set(member, s); return 1; },
    zrem: (key: string, member: string) => (zset(key).delete(member) ? 1 : 0),
    zcount: (key: string, min: string | number, max: string | number) =>
      [...zset(key).values()].filter((v) => v >= score(min) && v <= score(max)).length,
    zremrangebyscore: (key: string, min: string | number, max: string | number) => {
      let removed = 0;
      for (const [m, v] of zset(key)) if (v >= score(min) && v <= score(max)) { zset(key).delete(m); removed += 1; }
      return removed;
    },
    pexpire: () => 1,
  };
  type Name = keyof typeof commands;
  /** pipeline()/multi(): queue calls, run them in order on exec(). */
  /**
   * pipeline(): commands run in order, but another client's commands may run
   * between them (`state.betweenCommands`, fired once after the first one).
   * multi(): all run together, nothing in between; `state.nullExec` makes
   * EXEC answer null (an aborted transaction).
   */
  const batch = (atomic: boolean) => () => {
    const queued: Array<[Name, unknown[]]> = [];
    const proxy: Record<string, unknown> = {
      exec: async () => {
        guard();
        if (atomic && state.nullExec) return null;
        const results: Array<[null, unknown]> = [];
        for (const [index, [name, args]] of queued.entries()) {
          results.push([null, (commands[name] as (...a: unknown[]) => unknown)(...args)]);
          if (!atomic && index === 0 && state.betweenCommands) {
            const hook = state.betweenCommands;
            state.betweenCommands = null;
            await hook();
          }
        }
        return results;
      },
    };
    for (const name of Object.keys(commands) as Name[]) {
      proxy[name] = (...args: unknown[]) => { queued.push([name, args]); return proxy; };
    }
    return proxy;
  };
  const fake: Record<string, unknown> = { pipeline: vi.fn(batch(false)), multi: vi.fn(batch(true)) };
  for (const name of Object.keys(commands) as Name[]) {
    fake[name] = vi.fn(async (...args: unknown[]) => { guard(); return (commands[name] as (...a: unknown[]) => unknown)(...args); });
  }
  return {
    store, zsets, clock, fake, state,
    mockCaptureException: vi.fn(),
    mockRunAfterDbContextExit: vi.fn(),
  };
});

vi.mock('./redis', () => ({
  getRedis: () => {
    if (state.throwOnGet) throw new Error('bad REDIS_URL');
    return state.available ? fake : null;
  },
}));
vi.mock('./sentry', () => ({ captureException: mockCaptureException }));
vi.mock('../db', () => ({ runAfterDbContextExit: mockRunAfterDbContextExit }));

import {
  IN_FLIGHT_TTL_MS,
  STATUS_GROUP_ABSENCE_TTL_MS,
  beginStatusGroupEvaluation,
  forgetStatusGroupsAbsent,
  invalidateStatusGroupPresence,
  readStatusGroupPresence,
  recordStatusGroupsAbsent,
  statusGroupsKnownAbsent,
} from './statusGroupPresence';

const ORG = 'aaaa0000-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OTHER_ORG = 'bbbb0000-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

/** What a job does when its evaluation found no status group. */
async function learnAbsent(orgId: string): Promise<void> {
  const presence = await readStatusGroupPresence(orgId);
  expect(presence).not.toBeNull();
  await recordStatusGroupsAbsent(orgId, presence!.generation);
}

let testHour = 0;

beforeEach(() => {
  store.clear();
  zsets.clear();
  // A fresh hour per test: the module throttles its logs per minute.
  testHour += 1;
  clock.now = testHour * 3_600_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
  state.failing = false;
  state.available = true;
  state.throwOnGet = false;
  state.nullExec = false;
  state.betweenCommands = null;
  vi.clearAllMocks();
  mockRunAfterDbContextExit.mockImplementation(() => undefined);
});

describe('statusGroupPresence', () => {
  it('knows nothing until a job records absence for the current generation', async () => {
    expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
    const presence = await readStatusGroupPresence(ORG);
    expect(presence).toEqual({ generation: expect.any(String), absent: false });
    await recordStatusGroupsAbsent(ORG, presence!.generation);
    expect(await statusGroupsKnownAbsent(ORG)).toBe(true);
    expect(await readStatusGroupPresence(ORG)).toEqual({ generation: presence!.generation, absent: true });
    // Per organization.
    expect(await statusGroupsKnownAbsent(OTHER_ORG)).toBe(false);
  });

  it('an absence recorded under an older generation is never believed', async () => {
    const before = await readStatusGroupPresence(ORG);
    // A whole-group evaluation starts after the job read its generation and
    // before it recorded what its query found.
    await invalidateStatusGroupPresence(ORG);
    await recordStatusGroupsAbsent(ORG, before!.generation);
    expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
  });

  it('invalidation ends a known absence at once', async () => {
    await learnAbsent(ORG);
    await invalidateStatusGroupPresence(ORG);
    expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
  });

  it('a known absence lasts at most STATUS_GROUP_ABSENCE_TTL_MS', async () => {
    await learnAbsent(ORG);
    clock.now += STATUS_GROUP_ABSENCE_TTL_MS - 1;
    expect(await statusGroupsKnownAbsent(ORG)).toBe(true);
    clock.now += 1;
    expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
  });

  it('a lost generation key cannot revive an old absence', async () => {
    await learnAbsent(ORG);
    store.delete(`breeze:device-groups:status-generation:${ORG}`);
    expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
    // A new generation is minted, and the old absence does not match it.
    expect((await readStatusGroupPresence(ORG))!.absent).toBe(false);
  });

  it('forget clears a known absence', async () => {
    await learnAbsent(ORG);
    await forgetStatusGroupsAbsent(ORG);
    expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
  });

  describe('a whole-group evaluation', () => {
    /** Begin one, returning its end (what runs once its transaction ends). */
    async function begin(orgId: string): Promise<() => Promise<unknown>> {
      let end: (() => unknown) | undefined;
      mockRunAfterDbContextExit.mockImplementationOnce((_label: string, work: () => unknown) => { end = work; });
      await beginStatusGroupEvaluation(orgId);
      expect(end).toBeTypeOf('function');
      return async () => end!();
    }

    it('ends a known absence when it begins', async () => {
      await learnAbsent(ORG);
      await begin(ORG);
      expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
    });

    it('no absence is believed while it is in flight, even one recorded under the new generation', async () => {
      await learnAbsent(ORG);
      const end = await begin(ORG);
      // A job reads the generation the evaluation just minted and, its query
      // not seeing the uncommitted group, records absence under it.
      await learnAbsent(ORG);
      expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
      expect((await readStatusGroupPresence(ORG))!.absent).toBe(false);
      // Its end replaces the generation: that absence is never believed.
      await end();
      expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
    });

    it('overlapping evaluations: absence stays unbelievable until the last one ends', async () => {
      const endFirst = await begin(ORG);
      const endSecond = await begin(ORG);
      await endFirst();
      await learnAbsent(ORG);
      expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
      await endSecond();
      // Learned again after every evaluation ended.
      await learnAbsent(ORG);
      expect(await statusGroupsKnownAbsent(ORG)).toBe(true);
    });

    it('an evaluation whose end is never recorded stops counting after IN_FLIGHT_TTL_MS', async () => {
      await begin(ORG);
      await learnAbsent(ORG);
      expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
      clock.now += IN_FLIGHT_TTL_MS + 1;
      await learnAbsent(ORG);
      expect(await statusGroupsKnownAbsent(ORG)).toBe(true);
    });

    it('a check whose read straddles the end of an evaluation does not believe the absence it made obsolete', async () => {
      const end = await begin(ORG);
      // Recorded under the generation the evaluation minted, while it is in flight.
      await learnAbsent(ORG);
      // The evaluation ends between the check's commands, if they can be split.
      state.betweenCommands = end;
      expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
      // An atomic read leaves no gap, so the end runs after the check instead.
      if (state.betweenCommands) {
        state.betweenCommands = null;
        await end();
      }
      // Once it has ended, that absence is obsolete.
      expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
    });

    it('an aborted MULTI (null EXEC) is an error, never an empty success', async () => {
      await learnAbsent(ORG);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      state.nullExec = true;
      expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
      expect(await readStatusGroupPresence(ORG)).toBeNull();
      const end = await begin(OTHER_ORG);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      clock.now += 61_000; // past the per-message log throttle
      await end();
      expect(mockCaptureException).toHaveBeenCalledTimes(2);
      warn.mockRestore();
      error.mockRestore();
    });

    it('another organization is not affected', async () => {
      await learnAbsent(OTHER_ORG);
      await begin(ORG);
      expect(await statusGroupsKnownAbsent(OTHER_ORG)).toBe(true);
    });

    it('registers its end even when Redis fails at the start, and reports the failure', async () => {
      state.failing = true;
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const end = await begin(ORG);
      expect(mockCaptureException).toHaveBeenCalled();
      state.failing = false;
      await end();
      error.mockRestore();
    });
  });

  describe('Redis unavailable or failing: every answer is the one that queues the job', () => {
    it('no client', async () => {
      state.available = false;
      expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
      expect(await readStatusGroupPresence(ORG)).toBeNull();
      await expect(recordStatusGroupsAbsent(ORG, 'g')).resolves.toBeUndefined();
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(invalidateStatusGroupPresence(ORG)).resolves.toBeUndefined();
      error.mockRestore();
    });

    it('commands fail', async () => {
      await learnAbsent(ORG);
      state.failing = true;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
      expect(await readStatusGroupPresence(ORG)).toBeNull();
      await expect(recordStatusGroupsAbsent(ORG, 'g')).resolves.toBeUndefined();
      await expect(beginStatusGroupEvaluation(ORG)).resolves.toBeUndefined();
      warn.mockRestore();
      error.mockRestore();
    });

    it('a failed invalidation or clear is reported, a failed read only warned', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      state.failing = true;
      await statusGroupsKnownAbsent(OTHER_ORG);
      expect(mockCaptureException).not.toHaveBeenCalled();
      await invalidateStatusGroupPresence(ORG);
      await forgetStatusGroupsAbsent(OTHER_ORG);
      const fingerprints = mockCaptureException.mock.calls.map((call) => call[3].fingerprint[0]);
      expect(fingerprints).toEqual(expect.arrayContaining([
        'status-group-presence-invalidate', 'status-group-presence-forget',
      ]));
      error.mockRestore();
      warn.mockRestore();
    });

    it('an invalidation skipped because Redis is marked unavailable is reported', async () => {
      state.available = false;
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await invalidateStatusGroupPresence(ORG);
      expect(mockCaptureException).toHaveBeenCalled();
      error.mockRestore();
    });

    it('a throwing client lookup is treated as no Redis', async () => {
      state.throwOnGet = true;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(await statusGroupsKnownAbsent(ORG)).toBe(false);
      expect(await readStatusGroupPresence(ORG)).toBeNull();
      await expect(recordStatusGroupsAbsent(ORG, 'g')).resolves.toBeUndefined();
      await expect(forgetStatusGroupsAbsent(ORG)).resolves.toBeUndefined();
      await expect(beginStatusGroupEvaluation(ORG)).resolves.toBeUndefined();
      warn.mockRestore();
      error.mockRestore();
    });
  });
});
