import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { refundEntriesMock } = vi.hoisted(() => ({ refundEntriesMock: vi.fn(async () => true) }));
const { rateLimiterMock, getTrustedClientIpMock, getImmediatePeerIpMock, proxyTrustMock, forwardedHeadersMock } = vi.hoisted(() => ({
  rateLimiterMock: vi.fn(),
  getTrustedClientIpMock: vi.fn(),
  getImmediatePeerIpMock: vi.fn((): string | undefined => undefined),
  proxyTrustMock: vi.fn(() => true),
  forwardedHeadersMock: vi.fn(() => false),
}));

vi.mock('./rate-limit', () => ({ rateLimiter: rateLimiterMock, refundRateLimitEntries: refundEntriesMock }));
vi.mock('./redis', () => ({ getRedis: vi.fn(() => ({ redis: true })) }));
vi.mock('./clientIp', () => ({
  getTrustedClientIp: getTrustedClientIpMock,
  getImmediatePeerIpOrUndefined: getImmediatePeerIpMock,
  proxyHeaderTrustEnabled: proxyTrustMock,
  hasTrustGatedForwardedHeaders: forwardedHeadersMock,
  // The real fold: an IPv6 address shares one key with its /64.
  rateLimitIpKey: (ip: string) => (ip.includes(':') ? `${ip.split(':').slice(0, 4).join(':')}::/64` : ip),
}));

import {
  AGENT_LANE_SOURCE_LIMIT,
  AGENT_RENEW_CERT_SOURCE_LIMIT,
  HELPER_SOURCE_LIMIT,
  chargeCredentialLookupSource,
  UNRESOLVED_SOURCE_LIMIT_MULTIPLIER,
  UNRESOLVED_OVER_BUDGET_WARN_INTERVAL_MS,
  __resetUnresolvedSourceWarningForTests,
  enforceCredentialLookupSourceLimit,
} from './credentialLookupSourceLimit';

function appFor(bucket: string, limit = { limit: 5, windowSeconds: 60 }) {
  const app = new Hono();
  app.get('/probe', async (c) => {
    const refused = await enforceCredentialLookupSourceLimit(c, bucket, limit);
    if (refused) return refused;
    return c.json({ ok: true });
  });
  return app;
}

describe('enforceCredentialLookupSourceLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetUnresolvedSourceWarningForTests();
    getTrustedClientIpMock.mockReturnValue('203.0.113.7');
    getImmediatePeerIpMock.mockReturnValue(undefined);
    proxyTrustMock.mockReturnValue(true);
    forwardedHeadersMock.mockReturnValue(false);
    rateLimiterMock.mockResolvedValue({ allowed: true, remaining: 4, resetAt: new Date(Date.now() + 60_000) });
  });

  it('charges one bucket per source address and lets the request through while it has room', async () => {
    const res = await appFor('helper-auth').request('/probe');
    expect(res.status).toBe(200);
    expect(rateLimiterMock).toHaveBeenCalledTimes(1);
    expect(rateLimiterMock).toHaveBeenCalledWith({ redis: true }, 'helper-auth:ip:203.0.113.7', 5, 60, 1, {
      refundOnReject: true,
    });
  });

  it('answers 429 with Retry-After once the source has used its budget', async () => {
    rateLimiterMock.mockResolvedValue({ allowed: false, remaining: 0, resetAt: new Date(Date.now() + 42_000) });
    const res = await appFor('helper-auth').request('/probe');
    expect(res.status).toBe(429);
    const retryAfter = Number(res.headers.get('Retry-After'));
    expect(retryAfter).toBeGreaterThanOrEqual(41);
    expect(retryAfter).toBeLessThanOrEqual(42);
    expect(await res.json()).toEqual({ error: 'Too many requests from this address; retry later' });
  });

  it('folds an IPv6 source to its /64, so walking the low bits does not mint new budgets', async () => {
    getTrustedClientIpMock.mockReturnValue('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    await appFor('agent-renew-cert').request('/probe');
    expect(rateLimiterMock.mock.calls[0]![1]).toBe('agent-renew-cert:ip:2001:db8:1:2::/64');
  });

  describe('when the client address cannot be told apart', () => {
    const OVER_BUDGET = { allowed: false, remaining: 0, resetAt: new Date(Date.now() + 42_000) };
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      rateLimiterMock.mockResolvedValue(OVER_BUDGET);
    });
    afterEach(() => {
      warn.mockRestore();
      vi.useRealTimers();
    });
    const firstRequestWarnings = () =>
      warn.mock.calls.filter((call: unknown[]) => /cannot be resolved/.test(String(call[0])));

    it('proxy not in the trusted list: charged on the socket peer, widened, and refused above that', async () => {
      getTrustedClientIpMock.mockReturnValue('unknown');
      getImmediatePeerIpMock.mockReturnValue('198.51.100.9');
      const res = await appFor('helper-auth').request('/probe');
      expect(res.status).toBe(429);
      expect(rateLimiterMock).toHaveBeenCalledWith(
        { redis: true },
        'helper-auth:ip:peer:198.51.100.9',
        5 * UNRESOLVED_SOURCE_LIMIT_MULTIPLIER,
        60,
        1,
        { refundOnReject: true },
      );
    });

    it('proxy headers not trusted while forwarded headers arrive: charged on the socket peer as without them, and refused', async () => {
      proxyTrustMock.mockReturnValue(false);
      forwardedHeadersMock.mockReturnValue(true);
      // With trust off the resolver returns the socket peer.
      getTrustedClientIpMock.mockReturnValue('10.0.0.5');
      getImmediatePeerIpMock.mockReturnValue('10.0.0.5');
      const res = await appFor('agent-renew-cert').request('/probe');
      expect(res.status).toBe(429);
      expect(rateLimiterMock).toHaveBeenCalledWith(
        { redis: true },
        'agent-renew-cert:ip:10.0.0.5',
        5,
        60,
        1,
        { refundOnReject: true },
      );
    });

    it('proxy headers not trusted and none sent: the socket peer is the client, and its budget is enforced', async () => {
      proxyTrustMock.mockReturnValue(false);
      forwardedHeadersMock.mockReturnValue(false);
      getTrustedClientIpMock.mockReturnValue('203.0.113.50');
      getImmediatePeerIpMock.mockReturnValue('203.0.113.50');
      const res = await appFor('agent-renew-cert').request('/probe');
      expect(res.status).toBe(429);
      expect(rateLimiterMock.mock.calls[0]![1]).toBe('agent-renew-cert:ip:203.0.113.50');
    });

    it('with no socket peer either: charged to one shared bucket, widened, and refused above that', async () => {
      getTrustedClientIpMock.mockReturnValue('unknown');
      getImmediatePeerIpMock.mockReturnValue(undefined);
      const res = await appFor('helper-auth').request('/probe');
      expect(res.status).toBe(429);
      expect(rateLimiterMock.mock.calls[0]!.slice(1, 3)).toEqual(['helper-auth:ip:unresolved', 5 * UNRESOLVED_SOURCE_LIMIT_MULTIPLIER]);
    });

    it('warns once per process, at the first such request, naming both settings to correct', async () => {
      vi.useFakeTimers();
      getTrustedClientIpMock.mockReturnValue('unknown');
      getImmediatePeerIpMock.mockReturnValue('198.51.100.9');
      await appFor('helper-auth').request('/probe');
      expect(firstRequestWarnings()).toHaveLength(1);
      const message = String(firstRequestWarnings()[0]![0]);
      expect(message).toMatch(/TRUSTED_PROXY_CIDRS/);
      expect(message).toMatch(/TRUST_PROXY_HEADERS/);

      vi.advanceTimersByTime(24 * 60 * 60_000);
      proxyTrustMock.mockReturnValue(false);
      forwardedHeadersMock.mockReturnValue(true);
      getTrustedClientIpMock.mockReturnValue('10.0.0.5');
      await appFor('agent-renew-cert').request('/probe');
      expect(firstRequestWarnings()).toHaveLength(1);
    });

    it('logs that the shared source is over its budget and refused, at most once per interval', async () => {
      vi.useFakeTimers();
      getTrustedClientIpMock.mockReturnValue('unknown');
      getImmediatePeerIpMock.mockReturnValue('198.51.100.9');
      const overBudget = () => warn.mock.calls.filter((call: unknown[]) => /over its budget/.test(String(call[0])));
      await appFor('helper-auth').request('/probe');
      await appFor('helper-auth').request('/probe');
      expect(overBudget()).toHaveLength(1);
      vi.advanceTimersByTime(UNRESOLVED_OVER_BUDGET_WARN_INTERVAL_MS);
      await appFor('helper-auth').request('/probe');
      expect(overBudget()).toHaveLength(2);
    });
  });

  it('sizes the shipped budgets above what a fleet behind one address sends in normal use', () => {
    // Renewal: at most three requests per device per renewal (challenge,
    // renew, confirm); 3,000/min lets 1,000 devices behind one address renew
    // in the same minute.
    expect(AGENT_RENEW_CERT_SOURCE_LIMIT).toEqual({ limit: 3000, windowSeconds: 60 });
    // Helper: about 30 requests/min per active Helper at its busiest (the
    // per-device chat ceiling); 6,000/min covers 200 of them at once.
    expect(HELPER_SOURCE_LIMIT).toEqual({ limit: 6000, windowSeconds: 60 });
  });
});

describe('chargeCredentialLookupSource', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTrustedClientIpMock.mockReturnValue('203.0.113.7');
    proxyTrustMock.mockReturnValue(true);
  });

  it('gives back exactly the slot it took when the caller refunds it', async () => {
    rateLimiterMock.mockResolvedValue({
      allowed: true, remaining: 4, resetAt: new Date(Date.now() + 60_000), entries: ['slot-1'],
    });
    let refundOk: (() => Promise<void>) | undefined;
    const app = new Hono();
    app.get('/probe', async (c) => {
      const charge = await chargeCredentialLookupSource(c, 'agent-auth', AGENT_LANE_SOURCE_LIMIT);
      if (charge.refusal) return charge.refusal;
      refundOk = charge.refund;
      return c.json({ ok: true });
    });
    expect((await app.request('/probe')).status).toBe(200);
    expect(refundEntriesMock).not.toHaveBeenCalled();
    await refundOk!();
    expect(refundEntriesMock).toHaveBeenCalledWith({ redis: true }, 'agent-auth:ip:203.0.113.7', ['slot-1']);
  });

  it('a refused charge has nothing to give back', async () => {
    rateLimiterMock.mockResolvedValue({ allowed: false, remaining: 0, resetAt: new Date(Date.now() + 5_000) });
    const app = new Hono();
    app.get('/probe', async (c) => {
      const charge = await chargeCredentialLookupSource(c, 'agent-auth', AGENT_LANE_SOURCE_LIMIT);
      await charge.refund();
      return charge.refusal ?? c.json({ ok: true });
    });
    expect((await app.request('/probe')).status).toBe(429);
    expect(refundEntriesMock).not.toHaveBeenCalled();
  });

  it('the agent lane budget covers 1,000 devices behind one address at their per-source ceiling', () => {
    expect(AGENT_LANE_SOURCE_LIMIT).toEqual({ limit: 30_000, windowSeconds: 60 });
  });
});
