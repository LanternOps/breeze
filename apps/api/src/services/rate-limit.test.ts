import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  SLIDING_WINDOW_CHARGE_SCRIPT,
  rateLimiter,
  peekRateLimit,
  reserveRateLimitSlot,
  refundRateLimitEntries,
  restampRateLimitSlot,
  loginLimiter,
  forgotPasswordLimiter,
  mfaLimiter,
  clearAccountFailures,
  ACCOUNT_LOCKOUT_MAX,
  ACCOUNT_LOCKOUT_WINDOW_SECONDS,
  getRefreshRateLimit,
  getRefreshRateWindowSeconds
} from './rate-limit';
import type { Redis } from 'ioredis';
import { slidingWindowEvalViaMulti } from '../__tests__/helpers/slidingWindowEvalViaMulti';

describe('rate-limit service', () => {
  let mockRedis: Partial<Redis>;
  let mockMulti: {
    zremrangebyscore: ReturnType<typeof vi.fn>;
    zadd: ReturnType<typeof vi.fn>;
    zcard: ReturnType<typeof vi.fn>;
    zrange: ReturnType<typeof vi.fn>;
    expire: ReturnType<typeof vi.fn>;
    exec: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockMulti = {
      zremrangebyscore: vi.fn().mockReturnThis(),
      zadd: vi.fn().mockReturnThis(),
      zcard: vi.fn().mockReturnThis(),
      zrange: vi.fn().mockReturnThis(),
      expire: vi.fn().mockReturnThis(),
      exec: vi.fn()
    };

    mockRedis = {
      multi: vi.fn(() => mockMulti),
      // #13889: rateLimiter sends its sliding window as one EVAL; the adapter
      // replays it through mockMulti so the canned exec results still drive it.
      eval: vi.fn((script: unknown, ...args: Array<string | number>) =>
        slidingWindowEvalViaMulti(() => mockRedis.multi!(), script, ...args)),
      // #3696: refundOnReject issues a standalone zrem (not part of the
      // multi/exec pipeline above) — default to a resolved no-op so tests
      // that don't care about the refund path don't need to stub it.
      zrem: vi.fn().mockResolvedValue(0)
    } as unknown as Partial<Redis>;
  });

  describe('rateLimiter', () => {
    it('should allow request when under limit', async () => {
      const now = Date.now();
      mockMulti.exec.mockResolvedValue([
        [null, 0],           // zremrangebyscore
        [null, 1],           // zadd
        [null, 1],           // zcard - count is 1
        [null, [now.toString(), now.toString()]], // zrange with scores
        [null, 1]            // expire
      ]);

      const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60);

      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(4);
      expect(result.resetAt).toBeInstanceOf(Date);
    });

    it('should deny request when at limit', async () => {
      const now = Date.now();
      mockMulti.exec.mockResolvedValue([
        [null, 0],
        [null, 1],
        [null, 6],           // count is 6, over limit of 5
        [null, [(now - 30000).toString(), (now - 30000).toString()]],
        [null, 1]
      ]);

      const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60);

      expect(result.allowed).toBe(false);
      expect(result.remaining).toBe(0);
    });

    it('should deny request when over limit', async () => {
      const now = Date.now();
      mockMulti.exec.mockResolvedValue([
        [null, 0],
        [null, 1],
        [null, 10],          // count is 10, way over limit
        [null, [(now - 30000).toString(), (now - 30000).toString()]],
        [null, 1]
      ]);

      const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60);

      expect(result.allowed).toBe(false);
      expect(result.remaining).toBe(0);
    });

    it('should calculate correct reset time from oldest entry', async () => {
      const now = Date.now();
      const oldestTime = now - 30000; // 30 seconds ago
      const windowSeconds = 60;

      mockMulti.exec.mockResolvedValue([
        [null, 0],
        [null, 1],
        [null, 3],
        [null, ['member', oldestTime.toString()]], // oldest entry
        [null, 1]
      ]);

      const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, windowSeconds);

      const expectedResetAt = oldestTime + windowSeconds * 1000;
      expect(result.resetAt.getTime()).toBe(expectedResetAt);
    });

    it('should deny when transaction is aborted (fail closed)', async () => {
      mockMulti.exec.mockResolvedValue(null);

      const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60);
      expect(result.allowed).toBe(false);
      expect(result.remaining).toBe(0);
    });

    it.each([[], null, 'OK', [0, 1, 1]])('fails closed on an EVAL reply that is not the script\'s ten slots (%j) (#13889)', async (reply) => {
      (mockRedis.eval as ReturnType<typeof vi.fn>).mockResolvedValueOnce(reply);
      const onStoreUnavailable = vi.fn() as unknown as (cause: unknown) => never;

      const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60, 1, { onStoreUnavailable });

      expect(result).toMatchObject({ allowed: false, remaining: 0 });
      expect(onStoreUnavailable).toHaveBeenCalledTimes(1);
    });

    it.each(['transaction aborted', 'command failed', 'connection failed'] as const)(
      'signals store unavailability once when %s', async fault => {
        const cause = new Error('Store unavailable');
        if (fault === 'connection failed') mockMulti.exec.mockRejectedValue(cause);
        else mockMulti.exec.mockResolvedValue(fault === 'transaction aborted' ? null : [
          [cause, null], [null, 1], [null, 1], [null, []], [null, 1],
        ]);
        const unavailable = vi.fn((_error: unknown): never => { throw cause; });
        await expect(rateLimiter(mockRedis as Redis, 'test-key', 5, 60, 1, {
          onStoreUnavailable: unavailable,
        })).rejects.toThrow(cause);
        expect(unavailable).toHaveBeenCalledOnce();
      },
    );

    it('should handle empty zrange result', async () => {
      const now = Date.now();
      mockMulti.exec.mockResolvedValue([
        [null, 0],
        [null, 1],
        [null, 1],
        [null, []],          // empty zrange
        [null, 1]
      ]);

      const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60);

      expect(result.allowed).toBe(true);
      // resetAt should use current time when no entries
      expect(result.resetAt.getTime()).toBeGreaterThanOrEqual(now);
    });

    it('should account for weighted request cost', async () => {
      const now = Date.now();
      mockMulti.exec.mockResolvedValue([
        [null, 0],
        [null, 3],
        [null, 3],
        [null, ['member', now.toString()]],
        [null, 1]
      ]);

      const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60, 3);

      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(2);
      expect(mockMulti.zadd).toHaveBeenCalledWith(
        'test-key',
        expect.any(Number),
        expect.any(String),
        expect.any(Number),
        expect.any(String),
        expect.any(Number),
        expect.any(String)
      );
    });

    it('should call Redis with correct commands', async () => {
      const now = Date.now();
      mockMulti.exec.mockResolvedValue([
        [null, 0],
        [null, 1],
        [null, 1],
        [null, []],
        [null, 1]
      ]);

      await rateLimiter(mockRedis as Redis, 'test-key', 5, 60);

      // #13889: one EVAL carries the whole sliding-window step.
      expect(mockRedis.eval).toHaveBeenCalledTimes(1);
      const [script, numKeys, key, windowStart, windowSeconds, scoreArg, memberArg] =
        (mockRedis.eval as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(script).toBe(SLIDING_WINDOW_CHARGE_SCRIPT);
      expect(numKeys).toBe(1);
      expect(key).toBe('test-key');
      expect(windowStart).toBe(String(Number(scoreArg) - 60 * 1000));
      expect(windowSeconds).toBe('60');
      expect(scoreArg).toEqual(expect.any(Number));
      expect(memberArg).toEqual(expect.any(String));
      expect((mockRedis.eval as ReturnType<typeof vi.fn>).mock.calls[0]).toHaveLength(7);
      // The adapter replays the script's five commands through the fake chain.
      expect(mockMulti.zremrangebyscore).toHaveBeenCalledWith('test-key', '-inf', expect.any(Number));
      expect(mockMulti.zadd).toHaveBeenCalledWith('test-key', expect.any(Number), expect.any(String));
      expect(mockMulti.zcard).toHaveBeenCalledWith('test-key');
      expect(mockMulti.zrange).toHaveBeenCalledWith('test-key', 0, 0, 'WITHSCORES');
      expect(mockMulti.expire).toHaveBeenCalledWith('test-key', 60);
    });

    // #12566: a caller that learns only AFTER the check that a request should
    // not have used the bucket (a refusal on a proven-valid credential) needs
    // the exact members this call added, to give back that request's slot.
    describe('entries + refundRateLimitEntries', () => {
      function mockAllowedExec() {
        const now = Date.now();
        mockMulti.exec.mockResolvedValue([
          [null, 0],
          [null, 1],
          [null, 1],
          [null, [now.toString(), now.toString()]],
          [null, 1]
        ]);
      }

      it('returns exactly the members an allowed call added', async () => {
        mockAllowedExec();

        const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60);

        const zaddCallArgs = mockMulti.zadd.mock.calls[0] as unknown[];
        const added = zaddCallArgs.slice(1).filter((_, i) => i % 2 === 1);
        expect(added).toHaveLength(1);
        expect(result.entries).toEqual(added);
      });

      it('removes exactly the given members from the bucket', async () => {
        const ok = await refundRateLimitEntries(mockRedis as Redis, 'test-key', ['m-1', 'm-2']);

        expect(ok).toBe(true);
        expect(mockRedis.zrem).toHaveBeenCalledWith('test-key', 'm-1', 'm-2');
      });

      it('reports failure, without throwing, when Redis is missing or errors', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        mockRedis.zrem = vi.fn().mockRejectedValue(new Error('redis down'));

        expect(await refundRateLimitEntries(mockRedis as Redis, 'test-key', ['m-1'])).toBe(false);
        expect(await refundRateLimitEntries(null, 'test-key', ['m-1'])).toBe(false);

        consoleErrorSpy.mockRestore();
      });

      it('does nothing for an empty member list', async () => {
        expect(await refundRateLimitEntries(mockRedis as Redis, 'test-key', [])).toBe(false);
        expect(mockRedis.zrem).not.toHaveBeenCalled();
      });
    });

    // A read-only check of a bucket: whether one more charge would still fit,
    // without adding anything. Used where only some requests may be charged
    // (e.g. only successful token exchanges), decided after the request.
    describe('peekRateLimit', () => {
      it('reports room without charging the bucket', async () => {
        mockMulti.exec.mockResolvedValue([
          [null, 0], // zremrangebyscore
          [null, 29], // zcard
        ]);

        const result = await peekRateLimit(mockRedis as Redis, 'peek-key', 30, 60);

        expect(result.allowed).toBe(true);
        expect(result.remaining).toBe(1);
        expect(mockMulti.zadd).not.toHaveBeenCalled();
        expect(mockMulti.zremrangebyscore).toHaveBeenCalledWith('peek-key', '-inf', expect.any(Number));
        expect(mockMulti.zcard).toHaveBeenCalledWith('peek-key');
      });

      it('refuses once the bucket holds the limit', async () => {
        mockMulti.exec.mockResolvedValue([
          [null, 0],
          [null, 30],
        ]);

        const result = await peekRateLimit(mockRedis as Redis, 'peek-key', 30, 60);

        expect(result.allowed).toBe(false);
        expect(result.remaining).toBe(0);
      });

      it('fails closed when Redis is missing, errors, or returns no result', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        expect((await peekRateLimit(null, 'peek-key', 30, 60)).allowed).toBe(false);

        mockMulti.exec.mockResolvedValueOnce(null);
        expect((await peekRateLimit(mockRedis as Redis, 'peek-key', 30, 60)).allowed).toBe(false);

        mockMulti.exec.mockRejectedValueOnce(new Error('redis down'));
        expect((await peekRateLimit(mockRedis as Redis, 'peek-key', 30, 60)).allowed).toBe(false);

        consoleErrorSpy.mockRestore();
      });
    });

    // #3696: refundOnReject — rejected attempts must not consume window
    // capacity, so a client honouring the advertised Retry-After isn't
    // rejected again by its own queued-up rejections.
    describe('refundOnReject', () => {
      function mockRejectedExec(cost: number) {
        const now = Date.now();
        mockMulti.exec.mockResolvedValue([
          [null, 0],
          [null, cost],
          [null, 6], // count over the limit of 5
          [null, [(now - 1000).toString(), (now - 1000).toString()]],
          [null, 1]
        ]);
      }

      it('zrems exactly the members this call just zadded when rejected', async () => {
        mockRejectedExec(2);

        const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60, 2, { refundOnReject: true });

        expect(result.allowed).toBe(false);
        const zaddCallArgs = mockMulti.zadd.mock.calls[0] as unknown[];
        // zadd(key, score, member, score, member, ...) — odd indices (1-based
        // after the key) are the member strings.
        const expectedMembers = zaddCallArgs.slice(1).filter((_, i) => i % 2 === 1);
        expect(expectedMembers).toHaveLength(2);
        expect(mockRedis.zrem).toHaveBeenCalledWith('test-key', ...expectedMembers);
      });

      // #3984: `remaining` used to be computed from the pre-refund `count`, so
      // a well-behaved client honouring Retry-After would read `remaining: 0`
      // even though its own rejected attempt's slot was just refunded. Uses
      // cost=2 deliberately: at cost=1 (both current refundOnReject callers)
      // a rejection always means `remaining` is 0 either way, since refunding
      // only this call's own 1 entry can never bring the count below `limit`
      // — see the NOTE in rate-limit.ts. This proves the general contract for
      // any weighted-cost caller, present or future.
      it('reports remaining from the post-refund count, not the pre-refund count', async () => {
        mockRejectedExec(2); // count=6, limit=5, cost=2 -> post-refund count=4

        const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60, 2, { refundOnReject: true });

        expect(result.allowed).toBe(false);
        // Pre-refund this would be Math.max(0, 5 - 6) = 0; post-refund it's
        // Math.max(0, 5 - 4) = 1 — the capacity the refund actually restored.
        expect(result.remaining).toBe(1);
      });

      it('reports remaining from the pre-refund count when the refund itself fails', async () => {
        mockRejectedExec(2);
        mockRedis.zrem = vi.fn().mockRejectedValue(new Error('redis down'));
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60, 2, { refundOnReject: true });

        // The zrem never landed, so the entries are still in Redis — reporting
        // restored capacity here would be a lie in the other direction.
        expect(result.allowed).toBe(false);
        expect(result.remaining).toBe(0);

        consoleErrorSpy.mockRestore();
      });

      it('does NOT call zrem when refundOnReject is true but the request is allowed', async () => {
        const now = Date.now();
        mockMulti.exec.mockResolvedValue([
          [null, 0],
          [null, 1],
          [null, 1], // under the limit of 5
          [null, [now.toString(), now.toString()]],
          [null, 1]
        ]);

        const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60, 1, { refundOnReject: true });

        expect(result.allowed).toBe(true);
        expect(mockRedis.zrem).not.toHaveBeenCalled();
      });

      it('does NOT call zrem on rejection when refundOnReject is omitted (default, non-regression)', async () => {
        mockRejectedExec(1);

        const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60);

        expect(result.allowed).toBe(false);
        expect(mockRedis.zrem).not.toHaveBeenCalled();
      });

      it('does NOT call zrem on rejection when refundOnReject is explicitly false', async () => {
        mockRejectedExec(1);

        const result = await rateLimiter(mockRedis as Redis, 'test-key', 5, 60, 1, { refundOnReject: false });

        expect(result.allowed).toBe(false);
        expect(mockRedis.zrem).not.toHaveBeenCalled();
      });

      it('swallows a zrem failure, logs it, and still resolves with allowed:false', async () => {
        mockRejectedExec(1);
        mockRedis.zrem = vi.fn().mockRejectedValue(new Error('redis down'));
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(
          rateLimiter(mockRedis as Redis, 'test-key', 5, 60, 1, { refundOnReject: true })
        ).resolves.toMatchObject({ allowed: false });

        expect(consoleErrorSpy).toHaveBeenCalledWith(
          '[rate-limit] refund failed for key:',
          'test-key',
          expect.any(Error)
        );

        consoleErrorSpy.mockRestore();
      });
    });
  });

  // Reserve one slot of a sliding-window bucket in a single Redis step: a
  // member is added only while the bucket is below the limit, so concurrent
  // reservations cannot pass it. The caller gives the slot back with
  // refundRateLimitEntries when the request turns out not to spend it.
  describe('reserveRateLimitSlot', () => {
    it('reserves a unique member in one script call that trims, checks the limit and adds', async () => {
      const evalMock = vi.fn().mockResolvedValue([1, 30]);
      const redis = { eval: evalMock } as unknown as Redis;

      const first = await reserveRateLimitSlot(redis, 'reserve-key', 30, 60);

      expect(first.allowed).toBe(true);
      expect(first.remaining).toBe(0);
      expect(typeof first.member).toBe('string');
      expect(evalMock).toHaveBeenCalledTimes(1);
      const [script, numKeys, key, , , limit, member, windowSeconds] = evalMock.mock.calls[0]!;
      expect(numKeys).toBe(1);
      expect(key).toBe('reserve-key');
      expect(limit).toBe('30');
      expect(member).toBe(first.member);
      expect(windowSeconds).toBe('60');
      const text = String(script);
      expect(text.indexOf('ZREMRANGEBYSCORE')).toBeGreaterThan(-1);
      expect(text.indexOf('ZCARD')).toBeGreaterThan(text.indexOf('ZREMRANGEBYSCORE'));
      expect(text.indexOf('ZADD')).toBeGreaterThan(text.indexOf('ZCARD'));

      const second = await reserveRateLimitSlot(redis, 'reserve-key', 30, 60);
      expect(second.member).not.toBe(first.member);
    });

    it('refuses, holding nothing, once the bucket is full', async () => {
      const redis = { eval: vi.fn().mockResolvedValue([0, 30]) } as unknown as Redis;

      const result = await reserveRateLimitSlot(redis, 'reserve-key', 30, 60);

      expect(result).toMatchObject({ allowed: false, remaining: 0, member: null });
    });

    it('fails closed when Redis is missing, errors, or answers in an unexpected shape', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      expect(await reserveRateLimitSlot(null, 'reserve-key', 30, 60)).toMatchObject({ allowed: false, member: null });
      const failing = { eval: vi.fn().mockRejectedValue(new Error('redis down')) } as unknown as Redis;
      expect(await reserveRateLimitSlot(failing, 'reserve-key', 30, 60)).toMatchObject({ allowed: false, member: null });
      const odd = { eval: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
      expect(await reserveRateLimitSlot(odd, 'reserve-key', 30, 60)).toMatchObject({ allowed: false, member: null });

      consoleErrorSpy.mockRestore();
    });
  });

  // A reserved slot is scored when it was reserved; a caller that keeps it
  // (the request succeeded) moves it to the time of success, so the window is
  // measured from then.
  describe('restampRateLimitSlot', () => {
    afterEach(() => vi.useRealTimers());

    it('re-scores only an existing member to now, and keeps the key alive for a window from now', async () => {
      vi.useFakeTimers({ now: 1_700_000_123_000, toFake: ['Date'] });
      const evalMock = vi.fn().mockResolvedValue(1);
      const redis = { eval: evalMock } as unknown as Redis;

      expect(await restampRateLimitSlot(redis, 'reserve-key', 'm-1', 60)).toBe(true);

      expect(evalMock).toHaveBeenCalledTimes(1);
      const [script, numKeys, key, now, member, windowSeconds] = evalMock.mock.calls[0]!;
      expect(numKeys).toBe(1);
      expect(key).toBe('reserve-key');
      expect(now).toBe('1700000123000');
      expect(member).toBe('m-1');
      expect(windowSeconds).toBe('60');
      const text = String(script);
      expect(text).toMatch(/ZADD',\s*KEYS\[1\],\s*'XX'/);
      expect(text).toContain('EXPIRE');
    });

    it('reports false when the member is gone, Redis is missing, or Redis errors', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await restampRateLimitSlot({ eval: vi.fn().mockResolvedValue(0) } as unknown as Redis, 'k', 'm', 60)).toBe(false);
      expect(await restampRateLimitSlot(null, 'k', 'm', 60)).toBe(false);
      expect(await restampRateLimitSlot({ eval: vi.fn().mockRejectedValue(new Error('down')) } as unknown as Redis, 'k', 'm', 60)).toBe(false);
      consoleErrorSpy.mockRestore();
    });
  });

  describe('rate limit configs', () => {
    it('loginLimiter should have correct values', () => {
      expect(loginLimiter.limit).toBe(5);
      expect(loginLimiter.windowSeconds).toBe(5 * 60); // 5 minutes
    });

    it('forgotPasswordLimiter should have correct values', () => {
      expect(forgotPasswordLimiter.limit).toBe(3);
      expect(forgotPasswordLimiter.windowSeconds).toBe(60 * 60); // 1 hour
    });

    it('mfaLimiter should have correct values', () => {
      expect(mfaLimiter.limit).toBe(5);
      expect(mfaLimiter.windowSeconds).toBe(5 * 60); // 5 minutes
    });
  });

  describe('per-account lockout helpers (Task 10)', () => {
    let accountRedis: {
      get: ReturnType<typeof vi.fn>;
      incr: ReturnType<typeof vi.fn>;
      expire: ReturnType<typeof vi.fn>;
      del: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
      accountRedis = {
        get: vi.fn(),
        incr: vi.fn(),
        expire: vi.fn(),
        del: vi.fn()
      };
    });

    it('exposes lockout policy constants', () => {
      expect(ACCOUNT_LOCKOUT_MAX).toBe(5);
      expect(ACCOUNT_LOCKOUT_WINDOW_SECONDS).toBe(15 * 60);
    });

    it('clearAccountFailures deletes the counter', async () => {
      accountRedis.del.mockResolvedValue(1);

      await clearAccountFailures(accountRedis as unknown as Redis, 'victim@example.com');

      expect(accountRedis.del).toHaveBeenCalledWith('login:account-fail:victim@example.com');
    });

    it('clearAccountFailures swallows redis errors (best-effort)', async () => {
      accountRedis.del.mockRejectedValue(new Error('redis down'));
      // Must not throw — login should still complete.
      await expect(
        clearAccountFailures(accountRedis as unknown as Redis, 'victim@example.com')
      ).resolves.toBeUndefined();
    });

    it('clearAccountFailures no-ops when redis is null', async () => {
      await expect(clearAccountFailures(null, 'victim@example.com')).resolves.toBeUndefined();
    });

  });
});

// Env-driven overrides: covered separately because they require dynamic
// re-import to pick up new process.env values. Setting MAX=0 disables the
// feature entirely — the helpers must short-circuit BEFORE touching Redis
// so a Redis outage during the disabled state can't fail requests closed.
describe('rate-limit env overrides', () => {
  const LOCKOUT_ENV_KEYS = [
    'LOGIN_ACCOUNT_LOCKOUT_MAX',
    'LOGIN_ACCOUNT_LOCKOUT_WINDOW_SECONDS'
  ] as const;

  const clearLockoutEnv = () => {
    for (const k of LOCKOUT_ENV_KEYS) delete process.env[k];
  };

  beforeEach(() => {
    clearLockoutEnv();
    vi.resetModules();
  });

  afterEach(() => {
    clearLockoutEnv();
  });

  it('defaults ACCOUNT_LOCKOUT_MAX to 5 when unset', async () => {
    const mod = await import('./rate-limit');
    expect(mod.ACCOUNT_LOCKOUT_MAX).toBe(5);
  });

  it('defaults ACCOUNT_LOCKOUT_WINDOW_SECONDS to 900 when unset', async () => {
    const mod = await import('./rate-limit');
    expect(mod.ACCOUNT_LOCKOUT_WINDOW_SECONDS).toBe(15 * 60);
  });

  it('reads LOGIN_ACCOUNT_LOCKOUT_MAX from env', async () => {
    process.env.LOGIN_ACCOUNT_LOCKOUT_MAX = '10';
    const mod = await import('./rate-limit');
    expect(mod.ACCOUNT_LOCKOUT_MAX).toBe(10);
  });

  it('reads LOGIN_ACCOUNT_LOCKOUT_WINDOW_SECONDS from env', async () => {
    process.env.LOGIN_ACCOUNT_LOCKOUT_WINDOW_SECONDS = '600';
    const mod = await import('./rate-limit');
    expect(mod.ACCOUNT_LOCKOUT_WINDOW_SECONDS).toBe(600);
  });

  it('falls back to default when env value is not a positive integer', async () => {
    process.env.LOGIN_ACCOUNT_LOCKOUT_MAX = 'abc';
    process.env.LOGIN_ACCOUNT_LOCKOUT_WINDOW_SECONDS = '-1';
    const mod = await import('./rate-limit');
    expect(mod.ACCOUNT_LOCKOUT_MAX).toBe(5);
    expect(mod.ACCOUNT_LOCKOUT_WINDOW_SECONDS).toBe(15 * 60);
  });

});

// #3696: per-refresh-family rate limit getters. Unlike ACCOUNT_LOCKOUT_MAX
// above, these read process.env at CALL time (not module load), so a plain
// static import + process.env mutation is enough — no vi.resetModules /
// dynamic import needed.
describe('refresh rate limit getters (#3696)', () => {
  const REFRESH_RATE_ENV_KEYS = [
    'AUTH_REFRESH_RATE_LIMIT',
    'AUTH_REFRESH_RATE_WINDOW_SECONDS'
  ] as const;

  const originalEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of REFRESH_RATE_ENV_KEYS) {
      originalEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of REFRESH_RATE_ENV_KEYS) {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    }
  });

  it('getRefreshRateLimit defaults to 60 when AUTH_REFRESH_RATE_LIMIT is unset', () => {
    expect(getRefreshRateLimit()).toBe(60);
  });

  it('getRefreshRateWindowSeconds defaults to 60 when AUTH_REFRESH_RATE_WINDOW_SECONDS is unset', () => {
    expect(getRefreshRateWindowSeconds()).toBe(60);
  });

  it('getRefreshRateLimit honours AUTH_REFRESH_RATE_LIMIT', () => {
    process.env.AUTH_REFRESH_RATE_LIMIT = '120';
    expect(getRefreshRateLimit()).toBe(120);
  });

  it('getRefreshRateWindowSeconds honours AUTH_REFRESH_RATE_WINDOW_SECONDS', () => {
    process.env.AUTH_REFRESH_RATE_WINDOW_SECONDS = '30';
    expect(getRefreshRateWindowSeconds()).toBe(30);
  });

  it('getRefreshRateLimit falls back to 60 on a non-numeric value', () => {
    process.env.AUTH_REFRESH_RATE_LIMIT = 'not-a-number';
    expect(getRefreshRateLimit()).toBe(60);
  });

  it('getRefreshRateLimit falls back to 60 on a negative value', () => {
    process.env.AUTH_REFRESH_RATE_LIMIT = '-5';
    expect(getRefreshRateLimit()).toBe(60);
  });

  it('getRefreshRateWindowSeconds falls back to 60 on a non-numeric value', () => {
    process.env.AUTH_REFRESH_RATE_WINDOW_SECONDS = 'nope';
    expect(getRefreshRateWindowSeconds()).toBe(60);
  });

  it('getRefreshRateWindowSeconds falls back to 60 on a negative value', () => {
    process.env.AUTH_REFRESH_RATE_WINDOW_SECONDS = '-1';
    expect(getRefreshRateWindowSeconds()).toBe(60);
  });
});
