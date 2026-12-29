import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { SortedSetRedisFake } from '../__tests__/helpers/sortedSetRedisFake';

// The real sliding-window limiter over an in-memory sorted set, so these tests
// exercise what a source sees when its demand stays above a budget.
const fake = vi.hoisted(() => ({ redis: null as unknown }));
vi.mock('./redis', () => ({ getRedis: () => fake.redis }));
vi.mock('./clientIp', () => ({
  getTrustedClientIp: () => '203.0.113.7',
  getImmediatePeerIpOrUndefined: () => '203.0.113.7',
  proxyHeaderTrustEnabled: () => true,
  hasTrustGatedForwardedHeaders: () => false,
  rateLimitIpKey: (ip: string) => ip,
}));

import { enforceCredentialLookupSourceLimit } from './credentialLookupSourceLimit';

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

describe('pre-lookup budgets under sustained demand above the limit', () => {
  let redis: SortedSetRedisFake;

  beforeEach(() => {
    redis = new SortedSetRedisFake();
    fake.redis = redis;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['agent-renew-cert', 'helper-auth'])(
    '%s: still admits the limit in every window, and stores no more than the limit for the source',
    async (bucket) => {
      const app = appFor(bucket);
      const WINDOWS = 4;
      // Four requests per limit slot, spread evenly over each window: the
      // retry shape of many agents behind one address that keep trying.
      const PER_WINDOW = LIMIT * 4;
      const stepMs = (WINDOW_SECONDS * 1000) / PER_WINDOW;
      const acceptedPerWindow: number[] = [];
      let largestStoredState = 0;

      for (let w = 0; w < WINDOWS; w += 1) {
        let accepted = 0;
        for (let i = 0; i < PER_WINDOW; i += 1) {
          const res = await app.request('/probe');
          if (res.status === 200) accepted += 1;
          else expect(res.status).toBe(429);
          largestStoredState = Math.max(largestStoredState, await redis.zcard(`${bucket}:ip:203.0.113.7`));
          vi.advanceTimersByTime(stepMs);
        }
        acceptedPerWindow.push(accepted);
      }

      expect(acceptedPerWindow).toEqual(Array(WINDOWS).fill(LIMIT));
      expect(largestStoredState).toBeLessThanOrEqual(LIMIT);
    },
  );
});
