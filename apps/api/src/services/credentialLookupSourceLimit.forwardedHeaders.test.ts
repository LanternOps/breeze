import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { SortedSetRedisFake } from '../__tests__/helpers/sortedSetRedisFake';

// The real client-address resolver and the real sliding-window limiter over an
// in-memory sorted set: these tests pin which bucket a request is charged to,
// and when it is refused, from what the request actually carries.
const fake = vi.hoisted(() => ({ redis: null as unknown }));
vi.mock('./redis', () => ({ getRedis: () => fake.redis }));

import {
  UNRESOLVED_SOURCE_LIMIT_MULTIPLIER,
  __resetUnresolvedSourceWarningForTests,
  enforceCredentialLookupSourceLimit,
} from './credentialLookupSourceLimit';
import { _resetProxyTrustWarnStateForTests } from './clientIp';

const LIMIT = 5;
const WINDOW_SECONDS = 60;

function appFor(bucket: string) {
  const app = new Hono();
  app.get('/probe', async (c) => {
    const refused = await enforceCredentialLookupSourceLimit(c, bucket, { limit: LIMIT, windowSeconds: WINDOW_SECONDS });
    if (refused) return refused;
    return c.json({ ok: true });
  });
  return app;
}

function socketEnv(remoteAddress: string | undefined) {
  return remoteAddress ? { incoming: { socket: { remoteAddress } } } : {};
}

/** Send `count` requests; return the 1-based index of the first 429, or 0. */
async function firstRefusal(
  app: Hono,
  count: number,
  peer: string | undefined,
  headersFor: (i: number) => Record<string, string>,
): Promise<number> {
  for (let i = 1; i <= count; i += 1) {
    const res = await app.request('/probe', { headers: headersFor(i) }, socketEnv(peer));
    if (res.status === 429) return i;
    expect(res.status).toBe(200);
  }
  return 0;
}

const FORWARDED = (i: number) => ({
  'X-Forwarded-For': `198.51.100.${i % 250}`,
  'X-Forwarded-Proto': 'https',
});
const NONE = () => ({});

describe('pre-lookup budgets: a forwarded header never chooses the bucket of an untrusted caller', () => {
  let redis: SortedSetRedisFake;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    redis = new SortedSetRedisFake();
    fake.redis = redis;
    __resetUnresolvedSourceWarningForTests();
    _resetProxyTrustWarnStateForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    warn.mockRestore();
  });

  describe('proxy headers not trusted', () => {
    beforeEach(() => {
      vi.stubEnv('TRUST_PROXY_HEADERS', 'false');
      vi.stubEnv('TRUSTED_PROXY_CIDRS', '');
    });

    it.each(['agent-renew-cert', 'helper-auth'])(
      '%s: a direct caller that adds a forwarded header is charged and refused exactly as without it',
      async (bucket) => {
        const peer = '203.0.113.50';
        const app = appFor(bucket);

        const withoutHeader = await firstRefusal(app, LIMIT * 3, peer, NONE);
        const keyWithout = `${bucket}:ip:${peer}`;
        const storedWithout = await redis.zcard(keyWithout);

        redis = new SortedSetRedisFake();
        fake.redis = redis;
        const withHeader = await firstRefusal(app, LIMIT * 3, peer, FORWARDED);
        const storedWith = await redis.zcard(keyWithout);

        expect(withoutHeader).toBe(LIMIT + 1);
        expect(withHeader).toBe(withoutHeader);
        expect(storedWith).toBe(storedWithout);

        // Mixed traffic from the one caller lands in the one bucket.
        redis = new SortedSetRedisFake();
        fake.redis = redis;
        const mixed = await firstRefusal(app, LIMIT * 3, peer, (i) => (i % 2 ? FORWARDED(i) : {}));
        expect(mixed).toBe(LIMIT + 1);
        expect(await redis.zcard(keyWithout)).toBe(LIMIT);
      },
    );
  });

  describe('proxy headers trusted', () => {
    beforeEach(() => {
      vi.stubEnv('TRUST_PROXY_HEADERS', 'true');
      vi.stubEnv('TRUSTED_PROXY_CIDRS', '10.0.0.0/8');
    });

    it.each(['agent-renew-cert', 'helper-auth'])(
      '%s: a caller outside the trusted list is refused above the unresolved-source budget, whatever it forwards',
      async (bucket) => {
        const peer = '198.51.100.9';
        const app = appFor(bucket);
        const widened = LIMIT * UNRESOLVED_SOURCE_LIMIT_MULTIPLIER;

        const refusedAt = await firstRefusal(app, widened + 10, peer, FORWARDED);

        expect(refusedAt).toBe(widened + 1);
        expect(await redis.zcard(`${bucket}:ip:peer:${peer}`)).toBe(widened);
      },
    );

    it('a caller inside the trusted list is charged to the client address it forwards', async () => {
      const app = appFor('helper-auth');
      const refusedAt = await firstRefusal(app, LIMIT * 3, '10.0.0.5', () => ({ 'X-Forwarded-For': '203.0.113.7' }));
      expect(refusedAt).toBe(LIMIT + 1);
      expect(await redis.zcard('helper-auth:ip:203.0.113.7')).toBe(LIMIT);
    });

    it('a request with no socket address is refused above one shared unresolved-source budget', async () => {
      const app = appFor('agent-renew-cert');
      const widened = LIMIT * UNRESOLVED_SOURCE_LIMIT_MULTIPLIER;
      const refusedAt = await firstRefusal(app, widened + 10, undefined, FORWARDED);
      expect(refusedAt).toBe(widened + 1);
      expect(await redis.zcard('agent-renew-cert:ip:unresolved')).toBe(widened);
    });
  });
});
