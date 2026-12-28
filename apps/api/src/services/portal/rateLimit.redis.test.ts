import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// releaseRateLimitAttempt on the Redis backend, against a fake client whose
// `eval` runs the release script's steps in one synchronous step, as Redis does.

const { store, blocks, redisRef } = vi.hoisted(() => {
  const store = new Map<string, number>();
  const blocks = new Set<string>();
  const client = {
    ttl: vi.fn(async (key: string) => (blocks.has(key) ? 60 : -2)),
    incr: vi.fn(async (key: string) => { const n = (store.get(key) ?? 0) + 1; store.set(key, n); return n; }),
    expire: vi.fn(async () => 1),
    // checkRateLimit counts an attempt with MULTI [INCR, EXPIRE NX] (#13504).
    multi: vi.fn((commands: Array<[string, string, ...unknown[]]>) => ({
      exec: async () => commands.map(([command, key]) => {
        if (command === 'incr') {
          const n = (store.get(key) ?? 0) + 1;
          store.set(key, n);
          return [null, n] as [null, number];
        }
        return [null, 1] as [null, number];
      }),
    })),
    setex: vi.fn(async (key: string) => { blocks.add(key); return 'OK'; }),
    eval: vi.fn(async (_script: string, _n: number, attemptsKey: string, blockKey: string) => {
      if (blocks.has(blockKey)) return -1;
      const n = (store.get(attemptsKey) ?? 0) - 1;
      if (n <= 0) store.delete(attemptsKey); else store.set(attemptsKey, n);
      return n;
    }),
  };
  return { store, blocks, redisRef: { current: client } };
});

vi.mock('../redis', () => ({ getRedis: () => redisRef.current }));

vi.stubEnv('PORTAL_STATE_BACKEND', 'redis');
const { checkRateLimit, releaseRateLimitAttempt, PORTAL_RATE_LIMIT_REDIS_KEYS } = await import('./rateLimit');

afterAll(() => { vi.unstubAllEnvs(); });

describe('releaseRateLimitAttempt (Redis backend)', () => {
  const config = { windowMs: 60_000, maxAttempts: 2, blockMs: 120_000 };
  beforeEach(() => { store.clear(); blocks.clear(); vi.clearAllMocks(); });

  it('gives back one attempt with one script call naming the attempts and block keys', async () => {
    await checkRateLimit('k', config);
    await checkRateLimit('k', config);
    await releaseRateLimitAttempt('k');
    expect(redisRef.current.eval).toHaveBeenCalledWith(
      expect.stringContaining('DECR'), 2,
      PORTAL_RATE_LIMIT_REDIS_KEYS.attempts('k'), PORTAL_RATE_LIMIT_REDIS_KEYS.block('k'),
    );
    expect((await checkRateLimit('k', config)).allowed).toBe(true);
    expect((await checkRateLimit('k', config)).allowed).toBe(false);
  });

  it('does not lift a block already in force', async () => {
    for (let i = 0; i <= config.maxAttempts; i++) await checkRateLimit('k', config);
    await releaseRateLimitAttempt('k');
    expect((await checkRateLimit('k', config)).allowed).toBe(false);
  });

  it('a failing release leaves the attempt counted and does not throw', async () => {
    redisRef.current.eval.mockRejectedValueOnce(new Error('connection lost'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await checkRateLimit('k', config);
    await expect(releaseRateLimitAttempt('k')).resolves.toBeUndefined();
    expect(store.get(PORTAL_RATE_LIMIT_REDIS_KEYS.attempts('k'))).toBe(1);
    err.mockRestore();
  });
});
