import { afterEach, describe, it, expect, vi } from 'vitest';
import { portalAccountRateLimitKey } from './rateLimit';

const redis = vi.hoisted(() => ({
  ttl: vi.fn<(key: string) => Promise<number>>(),
  incr: vi.fn<(key: string) => Promise<number>>(),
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
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    { environment: 'production', allowed: false, retryAfterSeconds: 60 },
    { environment: 'development', allowed: true, retryAfterSeconds: 0 },
  ])('applies the $environment fallback when a bucket command times out', async ({
    environment, allowed, retryAfterSeconds,
  }) => {
    vi.stubEnv('NODE_ENV', environment);
    vi.stubEnv('PORTAL_STATE_BACKEND', 'redis');
    vi.resetModules();
    const { checkRateLimit } = await import('./rateLimit');
    redis.ttl.mockResolvedValueOnce(-2);
    redis.incr.mockRejectedValueOnce(new Error('Command timed out'));
    await expect(checkRateLimit('test', { windowMs: 60_000, maxAttempts: 5, blockMs: 60_000 }))
      .resolves.toEqual({ allowed, retryAfterSeconds });
  });
});
