import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  checkRateLimit,
  portalAccountRateLimitKey,
  portalAccountSourceRateLimitKey,
  portalRateLimitBuckets,
  releaseRateLimitAttempt,
} from './rateLimit';

const redis = vi.hoisted(() => ({
  ttl: vi.fn<(key: string) => Promise<number>>(),
  incr: vi.fn<(key: string) => Promise<number>>(),
  expire: vi.fn<(key: string, seconds: number) => Promise<number>>(),
  multi: vi.fn<(commands: Array<Array<string | number>>) => { exec: () => Promise<Array<[Error | null, unknown]>> }>(),
  setex: vi.fn<(key: string, seconds: number, value: string) => Promise<string>>(),
}));
vi.mock('../redis', () => ({ getRedis: () => redis }));

describe('portalAccountRateLimitKey', () => {
  it('is keyed on the normalized email alone, independent of any org axis', () => {
    // The whole point of the fix: two requests for the same address must
    // land in the SAME bucket regardless of what org context accompanies
    // each one — a caller-supplied `orgId` is unvalidated at the point this
    // key is built (no DB lookup has run) and must not be able to fragment
    // the bucket into a fresh cache-miss on every attempt.
    const key1 = portalAccountRateLimitKey('login', 'person@example.com');
    const key2 = portalAccountRateLimitKey('login', 'person@example.com');
    expect(key1).toBe(key2);
    expect(key1).toBe('portal:login:account:person@example.com');
  });

  it('produces the login and forgot-password buckets identically, differing only by prefix', () => {
    expect(portalAccountRateLimitKey('login', 'person@example.com'))
      .toBe('portal:login:account:person@example.com');
    expect(portalAccountRateLimitKey('forgot', 'person@example.com'))
      .toBe('portal:forgot:account:person@example.com');
  });

  it('distinguishes different email addresses', () => {
    expect(portalAccountRateLimitKey('login', 'a@example.com'))
      .not.toBe(portalAccountRateLimitKey('login', 'b@example.com'));
  });
});

describe('portal rate-limit store availability', () => {
  const config = { windowMs: 60_000, maxAttempts: 5, blockMs: 30_000 };
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PORTAL_STATE_BACKEND', 'redis');
    vi.resetModules();
    redis.ttl.mockResolvedValue(-2);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    ['production', {}, true],
    ['production', { PORTAL_STATE_BACKEND: 'memory' }, true],
    ['staging', { REDIS_URL: 'redis://:x@localhost:6379' }, true],
    ['development', { REDIS_HOST: 'redis' }, true],
    ['development', { REDIS_HOST: 'redis', PORTAL_STATE_BACKEND: 'memory' }, false],
    ['development', { PORTAL_STATE_BACKEND: 'redis' }, true],
    ['development', {}, false],
    ['staging', {}, false],
    ['test', { REDIS_URL: 'redis://:x@localhost:6379' }, false],
  ])('NODE_ENV=%s with %o keeps portal state in Redis: %s', async (environment, env, expected) => {
    for (const name of ['PORTAL_STATE_BACKEND', 'REDIS_URL', 'REDIS_HOST', 'REDIS_PASSWORD', 'REDIS_PASSWORD_FILE']) vi.stubEnv(name, '');
    vi.stubEnv('NODE_ENV', environment);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    expect((await import('./rateLimit')).PORTAL_USE_REDIS).toBe(expected);
  });

  it.each(['production', 'staging', 'development'])('refuses with a retry time in %s when a bucket command times out', async (environment) => {
    vi.stubEnv('NODE_ENV', environment);
    const { checkRateLimit } = await import('./rateLimit');
    redis.ttl.mockRejectedValueOnce(new Error('Command timed out'));
    await expect(checkRateLimit('test', config))
      .resolves.toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[portal] Rate limit store failed', 'Command timed out');
  });

  it('discards a queued increment when the connection drops at the expiry command', async () => {
    const { checkRateLimit } = await import('./rateLimit');
    let count = 0;
    const drop = new Error('Connection is closed.');
    redis.incr.mockImplementation(async () => ++count);
    redis.expire.mockRejectedValue(drop);
    redis.multi.mockImplementation(commands => ({
      exec: async () => {
        let queuedCount = count;
        for (const [command] of commands) {
          if (command === 'incr') queuedCount++;
          if (command === 'expire') throw drop;
        }
        count = queuedCount;
        return [[null, count]];
      },
    }));

    await expect(checkRateLimit('test', config)).resolves.toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(count).toBe(0);
    expect(redis.multi).toHaveBeenCalledExactlyOnceWith([
      ['incr', 'portal:rl:attempts:test'],
      ['expire', 'portal:rl:attempts:test', 60, 'NX'],
    ]);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[portal] Rate limit store failed', 'Connection is closed.');
  });

  it('uses the increment result when the bucket already has a fixed-window expiry', async () => {
    const { checkRateLimit } = await import('./rateLimit');
    redis.multi.mockReturnValue({ exec: async () => [[null, 6], [null, 0]] });

    await expect(checkRateLimit('test', config)).resolves.toEqual({ allowed: false, retryAfterSeconds: 30 });
    expect(redis.setex).toHaveBeenCalledWith('portal:rl:block:test', 30, '1');
  });

  it('applies the store-outage policy to an error returned inside EXEC', async () => {
    const { checkRateLimit } = await import('./rateLimit');
    redis.multi.mockReturnValue({ exec: async () => [[new Error('Command timed out'), null], [null, 0]] });

    await expect(checkRateLimit('test', config)).resolves.toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[portal] Rate limit store failed', 'Command timed out');
  });
});

describe('portalAccountSourceRateLimitKey', () => {
  it('keys on the address and the source together, never on an org', () => {
    expect(portalAccountSourceRateLimitKey('login', 'person@example.com', '203.0.113.5'))
      .toBe('portal:login:account-source:203.0.113.5|person@example.com');
    expect(portalAccountSourceRateLimitKey('login', 'person@example.com', '203.0.113.5'))
      .not.toBe(portalAccountSourceRateLimitKey('login', 'person@example.com', '203.0.113.6'));
    expect(portalAccountSourceRateLimitKey('forgot', 'person@example.com', '2001:db8::/64'))
      .toBe('portal:forgot:account-source:2001:db8::/64|person@example.com');
  });
});

describe('releaseRateLimitAttempt (in-memory backend)', () => {
  const config = { windowMs: 60_000, maxAttempts: 3, blockMs: 120_000 };
  beforeEach(() => portalRateLimitBuckets.clear());

  it('gives back one counted attempt so the budget is not spent', async () => {
    const now = 1_000_000;
    for (let i = 0; i < config.maxAttempts; i++) {
      expect((await checkRateLimit('k', config, now)).allowed).toBe(true);
    }
    await releaseRateLimitAttempt('k', now);
    expect((await checkRateLimit('k', config, now)).allowed).toBe(true);
    expect((await checkRateLimit('k', config, now)).allowed).toBe(false);
  });

  it('never lifts a block that is already in force', async () => {
    const now = 1_000_000;
    for (let i = 0; i <= config.maxAttempts; i++) await checkRateLimit('k', config, now);
    await releaseRateLimitAttempt('k', now);
    expect((await checkRateLimit('k', config, now)).allowed).toBe(false);
  });

  it('does nothing for a key with no attempts and never counts below zero', async () => {
    const now = 1_000_000;
    await releaseRateLimitAttempt('missing', now);
    expect(portalRateLimitBuckets.has('missing')).toBe(false);
    await checkRateLimit('k', config, now);
    await releaseRateLimitAttempt('k', now);
    await releaseRateLimitAttempt('k', now);
    for (let i = 0; i < config.maxAttempts; i++) {
      expect((await checkRateLimit('k', config, now)).allowed).toBe(true);
    }
    expect((await checkRateLimit('k', config, now)).allowed).toBe(false);
  });
});
