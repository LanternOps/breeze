/**
 * #13889 (W06 of #13883) — `rateLimiter` sends its sliding-window step as one
 * single-key EVAL instead of a seven-frame MULTI/EXEC. Every decision must be
 * the one main made. This suite runs the SAME call sequences, on the same
 * clock, against main's implementation (rateLimiterMainReference.ts, a copy
 * of the old code) and the current one, each on its own key in a REAL Redis,
 * and requires identical answers and identical bucket state after every step.
 *
 * Every caller of rateLimiter shares this code (agent auth, the credential
 * lookup source budget, the front-door and user budgets, login and the other
 * user-facing limiters), so this suite is their equivalence proof as well.
 */
import './setup';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rateLimiter, type RateLimiterOptions, type RateLimitResult } from '../../services/rate-limit';
import { REDIS_CLIENT_BASE_OPTIONS } from '../../services/redis';
import { rateLimiterMainReference } from './rateLimiterMainReference';
import { getTestRedis } from './setup';
import {
  installRedisRoundTripRecorder,
  startRedisRecording,
  stopRedisRecording,
  summarizeRedisCalls,
} from './redisRoundTripRecorder';

const runRedis = it.runIf(!!process.env.REDIS_URL);

type Impl = typeof rateLimiter;
const IMPLS: Array<[label: 'main' | 'new', impl: Impl]> = [
  ['main', rateLimiterMainReference],
  ['new', rateLimiter],
];

let nowMs = 0;
const T0 = 1_800_000_000_000;

interface Observed {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  entryCount: number | null;
}

function observe(r: RateLimitResult): Observed {
  return {
    allowed: r.allowed,
    remaining: r.remaining,
    resetAt: r.resetAt.getTime(),
    entryCount: r.entries ? r.entries.length : null,
  };
}

/** Bucket state a later call can observe: scores (members are random), and the TTL. */
async function bucketState(key: string): Promise<{ type: string; scores: string[]; ttl: number }> {
  const redis = getTestRedis();
  // TTL first: it rounds to the second, so read it before the (large) ZRANGE.
  const ttl = await redis.ttl(key);
  const type = await redis.type(key);
  if (type !== 'zset') return { type, scores: [], ttl };
  const withScores = await redis.zrange(key, 0, -1, 'WITHSCORES');
  return { type, scores: withScores.filter((_, i) => i % 2 === 1), ttl };
}

interface Step {
  /** Absolute clock for this call. */
  at: number;
  limit: number;
  windowSeconds: number;
  cost?: number;
  options?: RateLimiterOptions;
}

/** Run `steps` against both implementations on separate keys; return both traces. */
async function runBoth(name: string, steps: Step[]): Promise<Record<'main' | 'new', Array<{ result: Observed; state: Awaited<ReturnType<typeof bucketState>> }>>> {
  const traces = { main: [], new: [] } as Record<'main' | 'new', Array<{ result: Observed; state: Awaited<ReturnType<typeof bucketState>> }>>;
  for (const [label, impl] of IMPLS) {
    const key = `w06eq:${name}:${label}`;
    for (const step of steps) {
      nowMs = step.at;
      const result = await impl(getTestRedis(), key, step.limit, step.windowSeconds, step.cost ?? 1, step.options ?? {});
      traces[label].push({ result: observe(result), state: await bucketState(key) });
    }
  }
  return traces;
}

function repeat(n: number, step: Step): Step[] {
  return Array.from({ length: n }, () => ({ ...step }));
}

describe('rateLimiter: EVAL implementation decides exactly as main\'s MULTI implementation (#13889)', () => {
  beforeEach(() => {
    nowMs = T0;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  runRedis('at and past the limit, punitive (default): same answers, same bucket after each call', async () => {
    const traces = await runBoth('punitive', repeat(6, { at: T0, limit: 3, windowSeconds: 60 }));
    expect(traces.new).toEqual(traces.main);
    expect(traces.main.map((t) => t.result.allowed)).toEqual([true, true, true, false, false, false]);
    expect(traces.main.at(-1)!.state.scores).toHaveLength(6); // rejected attempts stay charged
  });

  runRedis('at and past the limit, refundOnReject: same answers, rejected attempts given back', async () => {
    const traces = await runBoth('refund', repeat(6, { at: T0, limit: 3, windowSeconds: 60, options: { refundOnReject: true } }));
    expect(traces.new).toEqual(traces.main);
    expect(traces.main.map((t) => t.result.allowed)).toEqual([true, true, true, false, false, false]);
    expect(traces.main.at(-1)!.state.scores).toHaveLength(3);
    expect(traces.main.at(-1)!.result.entryCount).toBeNull(); // refunded: no entries handed back
  });

  runRedis('the window edge: an entry scored exactly windowSeconds ago is trimmed, one ms younger is not', async () => {
    const steps: Step[] = [
      { at: T0, limit: 2, windowSeconds: 60 },
      { at: T0 + 1, limit: 2, windowSeconds: 60 },
      { at: T0 + 59_999, limit: 2, windowSeconds: 60 }, // both still in the window: refused
      { at: T0 + 60_000, limit: 2, windowSeconds: 60 }, // T0 trimmed (inclusive bound)
      { at: T0 + 60_001, limit: 2, windowSeconds: 60 },
      { at: T0 + 200_000, limit: 2, windowSeconds: 60 }, // whole window idle
    ];
    const traces = await runBoth('edge', steps);
    expect(traces.new).toEqual(traces.main);
    expect(traces.main.map((t) => t.result.allowed)).toEqual([true, true, false, false, false, true]);
  });

  runRedis('the same edge with refundOnReject', async () => {
    const steps: Step[] = [0, 1, 59_999, 60_000, 60_001, 60_002, 200_000]
      .map((d) => ({ at: T0 + d, limit: 2, windowSeconds: 60, options: { refundOnReject: true } }));
    const traces = await runBoth('edge-refund', steps);
    expect(traces.new).toEqual(traces.main);
    expect(traces.main.map((t) => t.result.allowed)).toEqual([true, true, false, true, true, false, true]);
  });

  runRedis('weighted cost: a charge that overshoots is refused (and refunded) the same way', async () => {
    const steps: Step[] = [
      { at: T0, limit: 5, windowSeconds: 30, cost: 3 },
      { at: T0 + 10, limit: 5, windowSeconds: 30, cost: 3, options: { refundOnReject: true } },
      { at: T0 + 20, limit: 5, windowSeconds: 30, cost: 2, options: { refundOnReject: true } },
      { at: T0 + 30, limit: 5, windowSeconds: 30, cost: 1 },
      { at: T0 + 40, limit: 5, windowSeconds: 30, cost: 2.9 }, // floored to 2
      { at: T0 + 50, limit: 5, windowSeconds: 30, cost: Number.NaN }, // non-finite -> 1
      { at: T0 + 60, limit: 5, windowSeconds: 30, cost: 0 }, // clamped to 1
    ];
    const traces = await runBoth('weighted', steps);
    expect(traces.new).toEqual(traces.main);
    expect(traces.main.map((t) => t.result.allowed)).toEqual([true, false, true, false, false, false, false]);
  });

  runRedis('a large weighted charge (5,000 members in one call) is handled the same way', async () => {
    const traces = await runBoth('large-cost', [
      { at: T0, limit: 10_000, windowSeconds: 60, cost: 5_000 },
      { at: T0 + 1, limit: 10_000, windowSeconds: 60, cost: 5_000 },
      { at: T0 + 2, limit: 10_000, windowSeconds: 60, cost: 5_000, options: { refundOnReject: true } },
    ]);
    expect(traces.new).toEqual(traces.main);
    expect(traces.main.map((t) => t.result.allowed)).toEqual([true, true, false]);
    expect(traces.main.at(-1)!.state.scores).toHaveLength(10_000);
  });

  runRedis('TTL: every call keeps the key alive for exactly one window from now', async () => {
    const traces = await runBoth('ttl', [
      { at: T0, limit: 10, windowSeconds: 45 },
      { at: T0 + 5_000, limit: 10, windowSeconds: 120 },
    ]);
    expect(traces.new).toEqual(traces.main);
    expect(traces.main.map((t) => t.state.ttl)).toEqual([45, 120]);
  });

  runRedis('concurrency: N simultaneous calls admit exactly the same number on both (each step is atomic)', async () => {
    for (const options of [{}, { refundOnReject: true }] as RateLimiterOptions[]) {
      const admitted: Record<string, number> = {};
      const finalCount: Record<string, number> = {};
      for (const [label, impl] of IMPLS) {
        const key = `w06eq:concurrent:${options.refundOnReject ? 'refund' : 'punitive'}:${label}`;
        const results = await Promise.all(
          Array.from({ length: 40 }, () => impl(getTestRedis(), key, 7, 60, 1, options)),
        );
        admitted[label] = results.filter((r) => r.allowed).length;
        finalCount[label] = await getTestRedis().zcard(key);
      }
      expect(admitted.new).toBe(admitted.main);
      expect(admitted.main).toBe(7);
      expect(finalCount.new).toBe(finalCount.main);
      expect(finalCount.main).toBe(options.refundOnReject ? 7 : 40);
    }
  });

  runRedis('a key holding another type (WRONGTYPE): main\'s per-command error handling, with and without onStoreUnavailable', async () => {
    for (const [label, impl] of IMPLS) {
      await getTestRedis().set(`w06eq:wrongtype:${label}`, 'not-a-zset');
      await getTestRedis().set(`w06eq:wrongtype-strict:${label}`, 'not-a-zset');
    }
    const lenient: Record<string, Observed> = {};
    const strictCause: Record<string, string> = {};
    for (const [label, impl] of IMPLS) {
      lenient[label] = observe(await impl(getTestRedis(), `w06eq:wrongtype:${label}`, 3, 60));
      let cause: unknown;
      const onStoreUnavailable = ((c: unknown) => { cause = c; throw new Error('store unavailable'); }) as (c: unknown) => never;
      await expect(
        impl(getTestRedis(), `w06eq:wrongtype-strict:${label}`, 3, 60, 1, { onStoreUnavailable }),
        `${label}: onStoreUnavailable's throw propagates`,
      ).rejects.toThrow('store unavailable');
      strictCause[label] = String((cause as Error)?.message ?? cause);
    }
    expect(lenient.new).toEqual(lenient.main);
    // Main's behaviour, pinned so both sides cannot drift together: every
    // command failed while running, ZCARD read as 0, so the call is admitted.
    expect(lenient.main).toEqual({ allowed: true, remaining: 3, resetAt: T0 + 60_000, entryCount: 1 });
    expect(strictCause.new).toEqual(strictCause.main);
    expect(strictCause.main).toMatch(/WRONGTYPE/);
    expect(await bucketState('w06eq:wrongtype:new')).toEqual(await bucketState('w06eq:wrongtype:main'));
  });

  runRedis('no Redis client: both fail closed and both report the store unavailable', async () => {
    for (const [, impl] of IMPLS) {
      const cause = vi.fn();
      const result = await impl(null, 'w06eq:none', 3, 60, 1, { onStoreUnavailable: cause as unknown as (c: unknown) => never });
      expect(observe(result)).toEqual({ allowed: false, remaining: 0, resetAt: T0 + 60_000, entryCount: null });
      expect(cause).toHaveBeenCalledTimes(1);
    }
  });

  runRedis('Redis unreachable or erroring: both fail closed, same response, same onStoreUnavailable call', async () => {
    // A client that cannot connect and does not queue: every command rejects.
    const dead = new Redis('redis://127.0.0.1:1', {
      ...REDIS_CLIENT_BASE_OPTIONS,
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    try {
      const seen: Record<string, { result: Observed; causes: number }> = {};
      for (const [label, impl] of IMPLS) {
        const cause = vi.fn();
        const result = await impl(dead, `w06eq:dead:${label}`, 3, 60, 1, { onStoreUnavailable: cause as unknown as (c: unknown) => never });
        seen[label] = { result: observe(result), causes: cause.mock.calls.length };
        const plain = await impl(dead, `w06eq:dead:${label}`, 3, 60, 1, { refundOnReject: true });
        expect(observe(plain)).toEqual(observe(result));
      }
      expect(seen.new).toEqual(seen.main);
      expect(seen.main).toEqual({ result: { allowed: false, remaining: 0, resetAt: T0 + 60_000, entryCount: null }, causes: 1 });
    } finally {
      dead.disconnect();
    }
  });

  /**
   * Run one call per implementation and report what a caller sees: the result,
   * or the cause handed to onStoreUnavailable when it is given (its throw is
   * the caller's 503), plus the bucket left behind.
   */
  async function oneCallEach(
    clientFor: () => Redis,
    keyFor: (label: string) => string,
    args: { limit: number; windowSeconds: number; cost?: number; strict?: boolean; seed?: (key: string) => Promise<void> },
  ) {
    const seen = {} as Record<'main' | 'new', { result: Observed | null; cause: string | null; state: Awaited<ReturnType<typeof bucketState>> }>;
    for (const [label, impl] of IMPLS) {
      const key = keyFor(label);
      await args.seed?.(key);
      let cause: string | null = null;
      let result: Observed | null = null;
      const onStoreUnavailable = ((c: unknown) => {
        cause = String((c as Error)?.message ?? c);
        throw new Error('store unavailable');
      }) as (c: unknown) => never;
      try {
        result = observe(await impl(clientFor(), key, args.limit, args.windowSeconds, args.cost ?? 1,
          args.strict ? { onStoreUnavailable } : {}));
      } catch (err) {
        expect((err as Error).message).toBe('store unavailable');
      }
      seen[label] = { result, cause, state: await bucketState(key) };
    }
    return seen;
  }

  /** An expired member, so a bucket left untouched is told apart from one that was trimmed. */
  const seedExpired = async (key: string) => {
    await getTestRedis().zadd(key, T0 - 120_000, 'expired-member');
  };

  runRedis('out of memory under noeviction (the production default): both refuse the whole step and fail closed', async () => {
    const redis = getTestRedis();
    const [, policy] = await redis.config('GET', 'maxmemory-policy') as [string, string];
    const [, maxmemory] = await redis.config('GET', 'maxmemory') as [string, string];
    const keyFor = (strict: boolean) => (label: string) => `w06eq:oom:${strict ? 'strict' : 'plain'}:${label}`;
    for (const strict of [false, true]) {
      for (const [label] of IMPLS) await seedExpired(keyFor(strict)(label));
    }
    let plain: Awaited<ReturnType<typeof oneCallEach>>;
    let strict: Awaited<ReturnType<typeof oneCallEach>>;
    try {
      await redis.config('SET', 'maxmemory-policy', 'noeviction');
      await redis.config('SET', 'maxmemory', '1');
      plain = await oneCallEach(() => redis, keyFor(false), { limit: 3, windowSeconds: 60 });
      strict = await oneCallEach(() => redis, keyFor(true), { limit: 3, windowSeconds: 60, strict: true });
    } finally {
      // Each restored on its own, so one failing cannot leave the other set.
      await redis.config('SET', 'maxmemory', maxmemory).catch(() => undefined);
      await redis.config('SET', 'maxmemory-policy', policy).catch(() => undefined);
    }
    expect(await redis.config('GET', 'maxmemory')).toEqual(['maxmemory', maxmemory]);
    const pick = (seen: Awaited<ReturnType<typeof oneCallEach>>) => ({ main: seen.main!, new: seen.new! });
    const p = pick(plain);
    const st = pick(strict);
    expect(p.main.result).toEqual({ allowed: false, remaining: 0, resetAt: T0 + 60_000, entryCount: null });
    expect(p.new.result).toEqual(p.main.result);
    expect(st.main.cause).toMatch(/EXECABORT/);
    expect(st.new.cause).toMatch(/^OOM /);
    expect(st.new.result).toBeNull();
    expect(st.main.result).toBeNull();
    for (const s of [p, st]) {
      // Nothing ran: not even the trim (EXEC discarded it; Redis refused the flagged script up front).
      expect(s.new.state).toEqual(s.main.state);
      expect(s.main.state.scores).toEqual([String(T0 - 120_000)]);
    }
  });

  runRedis('an ACL that refuses a write: both fail closed and leave no charged member (the script rolls back its ZADD)', async () => {
    const redis = getTestRedis();
    const url = new URL(process.env.REDIS_URL!);
    const restricted: Redis[] = [];
    const clientAs = (user: string) => {
      const u = new URL(url.toString());
      u.username = user;
      u.password = 'w06-acl-test';
      const c = new Redis(u.toString(), { ...REDIS_CLIENT_BASE_OPTIONS, maxRetriesPerRequest: 0 });
      restricted.push(c);
      return c;
    };
    try {
      await redis.call('ACL', 'SETUSER', 'w06-no-zadd', 'reset', 'on', '>w06-acl-test', '~w06eq:*', '+@all', '-zadd');
      await redis.call('ACL', 'SETUSER', 'w06-no-expire', 'reset', 'on', '>w06-acl-test', '~w06eq:*', '+@all', '-expire');
      const noZadd = clientAs('w06-no-zadd');
      const noExpire = clientAs('w06-no-expire');
      const cases = [
        ['no-zadd', noZadd, 1],
        ['no-expire', noExpire, 1],
        // 1,200 members: three ZADD chunks, all rolled back when EXPIRE is refused.
        ['no-expire-large', noExpire, 1_200],
      ] as const;
      for (const [name, client, cost] of cases) {
        for (const strict of [false, true]) {
          const seen = await oneCallEach(() => client, (label) => `w06eq:acl:${name}:${strict}:${label}`,
            { limit: 5_000, windowSeconds: 60, cost, strict, seed: seedExpired });
          expect(seen.main.result, `${name} strict=${strict}`).toEqual(strict ? null
            : { allowed: false, remaining: 0, resetAt: T0 + 60_000, entryCount: null });
          expect(seen.new.result, `${name} strict=${strict}`).toEqual(seen.main.result);
          if (strict) {
            expect(seen.main.cause).toMatch(/EXECABORT/);
            expect(seen.new.cause).toMatch(/ACL|NOPERM|permission/i);
          }
          // Same members as main's discarded transaction: none of this call's.
          // The new script may have trimmed the expired member first (it is
          // outside every window, so no later decision can see it).
          expect(seen.new.state.scores.filter((sc) => sc !== String(T0 - 120_000)), `${name} strict=${strict}`).toEqual([]);
          expect(seen.main.state.scores, `${name} strict=${strict}`).toEqual([String(T0 - 120_000)]);
        }
      }
    } finally {
      for (const c of restricted) c.disconnect();
      await redis.call('ACL', 'DELUSER', 'w06-no-zadd', 'w06-no-expire');
    }
  });

  runRedis('one command failing while running (EXPIRE with a fractional window): reported per command, as EXEC did', async () => {
    for (const strict of [false, true]) {
      const seen = await oneCallEach(() => getTestRedis(), (label) => `w06eq:fractional:${strict}:${label}`,
        { limit: 3, windowSeconds: 0.5, strict });
      expect(seen.new).toEqual(seen.main);
      if (strict) {
        expect(seen.main.cause).toMatch(/not an integer/);
      } else {
        // The other four commands ran: the call is charged and decided normally.
        expect(seen.main.result).toEqual({ allowed: true, remaining: 2, resetAt: T0 + 500, entryCount: 1 });
        expect(seen.main.state.scores).toEqual([String(T0)]);
      }
    }
  });

  runRedis('Redis slow: past the command timeout both fail closed; under it both decide as usual', async () => {
    const client = (commandTimeout: number) => new Redis(process.env.REDIS_URL!, {
      ...REDIS_CLIENT_BASE_OPTIONS,
      commandTimeout,
      maxRetriesPerRequest: 0,
    });
    const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // CLIENT PAUSE holds every client's commands on the server for the given
    // time; they run when it ends. It is server-wide: safe here because the
    // integration config runs one file at a time (fileParallelism: false).
    const pausedCall = async (redis: Redis, impl: Impl, key: string, pauseMs: number) => {
      await getTestRedis().client('PAUSE', pauseMs);
      return impl(redis, key, 1, 60, 1, { refundOnReject: true });
    };

    const fast = client(150);
    const patient = client(5_000);
    try {
      await fast.ping();
      await patient.ping();
      const timedOut: Record<string, Observed> = {};
      const slowOk: Record<string, Observed[]> = {};
      for (const [label, impl] of IMPLS) {
        timedOut[label] = observe(await pausedCall(fast, impl, `w06eq:slow-timeout:${label}`, 600));
        await settle(700); // the held command still runs once the pause ends
        slowOk[label] = [
          observe(await pausedCall(patient, impl, `w06eq:slow-ok:${label}`, 200)),
          observe(await pausedCall(patient, impl, `w06eq:slow-ok:${label}`, 200)),
        ];
      }
      expect(timedOut.new).toEqual(timedOut.main);
      expect(timedOut.main).toEqual({ allowed: false, remaining: 0, resetAt: T0 + 60_000, entryCount: null });
      expect(slowOk.new).toEqual(slowOk.main);
      expect(slowOk.main!.map((o) => o.allowed)).toEqual([true, false]);
      // Real seconds pass between the two runs, so the TTLs are compared as
      // "one window, minus the time since", not to the second.
      for (const name of ['slow-timeout', 'slow-ok']) {
        const [mainState, newState] = [await bucketState(`w06eq:${name}:main`), await bucketState(`w06eq:${name}:new`)];
        expect({ ...newState, ttl: 0 }).toEqual({ ...mainState, ttl: 0 });
        for (const state of [mainState, newState]) expect(state.ttl).toBeGreaterThan(50);
      }
    } finally {
      fast.disconnect();
      patient.disconnect();
    }
  });

  runRedis('both implementations share one bucket: alternating calls on ONE key behave as either alone would', async () => {
    // A mixed fleet during a rolling deploy runs old and new API processes on
    // the same keys. Each must read the other's members as its own.
    const key = 'w06eq:mixed';
    const allowed: boolean[] = [];
    for (let i = 0; i < 6; i += 1) {
      const impl = i % 2 === 0 ? rateLimiterMainReference : rateLimiter;
      allowed.push((await impl(getTestRedis(), key, 4, 60, 1, { refundOnReject: true })).allowed);
    }
    expect(allowed).toEqual([true, true, true, true, false, false]);
    expect(await getTestRedis().zcard(key)).toBe(4);
  });

  runRedis('cost on the wire: main sends 7 commands in 1 round trip, the EVAL implementation 1 command in 1 round trip', async () => {
    installRedisRoundTripRecorder();
    const summaries: Record<string, { commands: number; roundTrips: number; names: string[] }> = {};
    for (const [label, impl] of IMPLS) {
      startRedisRecording();
      await impl(getTestRedis(), `w06eq:wire:${label}`, 3, 60);
      const s = summarizeRedisCalls(stopRedisRecording());
      summaries[label] = { commands: s.commands, roundTrips: s.roundTrips, names: s.trips.flatMap((t) => t.commands) };
    }
    expect(summaries.main).toEqual({
      commands: 7, roundTrips: 1, names: ['multi', 'zremrangebyscore', 'zadd', 'zcard', 'zrange', 'expire', 'exec'],
    });
    expect(summaries.new).toEqual({ commands: 1, roundTrips: 1, names: ['eval'] });
  });
});
