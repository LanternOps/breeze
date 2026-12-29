import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeLegacyRemoteWsTicket,
  readWithFrozenLegacyRemoteWsTicketCodec,
} from '../__tests__/fixtures/legacyRemoteWsTicketCodec';

// Mock Redis so module load doesn't reach out to a real instance.
const { getRedisMock } = vi.hoisted(() => ({
  getRedisMock: vi.fn<() => unknown>(() => null),
}));
vi.mock('./redis', () => ({
  getRedis: getRedisMock,
}));

beforeEach(() => {
  getRedisMock.mockReset();
  getRedisMock.mockReturnValue(null);
});

describe('shouldUseRedis', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalOverride = process.env.WS_TICKETS_REQUIRE_REDIS;

  beforeEach(() => {
    vi.resetModules();
    delete process.env.NODE_ENV;
    delete process.env.WS_TICKETS_REQUIRE_REDIS;
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalOverride === undefined) delete process.env.WS_TICKETS_REQUIRE_REDIS;
    else process.env.WS_TICKETS_REQUIRE_REDIS = originalOverride;
  });

  async function loadShouldUseRedis(): Promise<() => boolean> {
    const mod = await import('./remoteSessionAuth');
    return mod.shouldUseRedis;
  }

  it('returns false in NODE_ENV=development (no override)', async () => {
    process.env.NODE_ENV = 'development';
    const shouldUseRedis = await loadShouldUseRedis();
    expect(shouldUseRedis()).toBe(false);
  });

  it('returns false in NODE_ENV=test (no override)', async () => {
    process.env.NODE_ENV = 'test';
    const shouldUseRedis = await loadShouldUseRedis();
    expect(shouldUseRedis()).toBe(false);
  });

  it('returns true in NODE_ENV=staging (no override)', async () => {
    process.env.NODE_ENV = 'staging';
    const shouldUseRedis = await loadShouldUseRedis();
    expect(shouldUseRedis()).toBe(true);
  });

  it('returns true in NODE_ENV=production (no override)', async () => {
    process.env.NODE_ENV = 'production';
    const shouldUseRedis = await loadShouldUseRedis();
    expect(shouldUseRedis()).toBe(true);
  });

  it('WS_TICKETS_REQUIRE_REDIS=true forces true even in development', async () => {
    process.env.NODE_ENV = 'development';
    process.env.WS_TICKETS_REQUIRE_REDIS = 'true';
    const shouldUseRedis = await loadShouldUseRedis();
    expect(shouldUseRedis()).toBe(true);
  });

  it('WS_TICKETS_REQUIRE_REDIS=1 forces true even in development', async () => {
    process.env.NODE_ENV = 'development';
    process.env.WS_TICKETS_REQUIRE_REDIS = '1';
    const shouldUseRedis = await loadShouldUseRedis();
    expect(shouldUseRedis()).toBe(true);
  });

  it('WS_TICKETS_REQUIRE_REDIS=false forces false even in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.WS_TICKETS_REQUIRE_REDIS = 'false';
    const shouldUseRedis = await loadShouldUseRedis();
    expect(shouldUseRedis()).toBe(false);
  });

  it('WS_TICKETS_REQUIRE_REDIS=0 forces false even in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.WS_TICKETS_REQUIRE_REDIS = '0';
    const shouldUseRedis = await loadShouldUseRedis();
    expect(shouldUseRedis()).toBe(false);
  });

  it('unrecognized override value falls back to NODE_ENV-based default', async () => {
    process.env.NODE_ENV = 'staging';
    process.env.WS_TICKETS_REQUIRE_REDIS = 'yes';
    const shouldUseRedis = await loadShouldUseRedis();
    expect(shouldUseRedis()).toBe(true);
  });
});

describe('WS ticket caller binding (IP + UA)', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalBindIp = process.env.WS_TICKET_BIND_IP;

  beforeEach(() => {
    vi.resetModules();
    // Force in-memory backend so tests don't need Redis.
    process.env.NODE_ENV = 'test';
    delete process.env.WS_TICKET_BIND_IP;
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalBindIp === undefined) delete process.env.WS_TICKET_BIND_IP;
    else process.env.WS_TICKET_BIND_IP = originalBindIp;
  });

  async function loadModule() {
    return import('./remoteSessionAuth');
  }

  it('rejects when consumed from a different IP than issued', async () => {
    const { createWsTicket, consumeWsTicket } = await loadModule();
    const { ticket } = await createWsTicket({
      sessionId: 's1',
      sessionType: 'terminal',
      userId: 'u1',
      mfaSatisfied: true,
      ip: '203.0.113.1',
      userAgent: 'Mozilla/5.0',
    });
    const consumed = await consumeWsTicket(ticket, {
      ip: '198.51.100.7',
      userAgent: 'Mozilla/5.0',
    });
    expect(consumed.ok).toBe(false);
    expect(consumed.ok === false && consumed.reason).toBe('ip_mismatch');
  });

  it('rejects when consumed from a different UA than issued', async () => {
    const { createWsTicket, consumeWsTicket } = await loadModule();
    const { ticket } = await createWsTicket({
      sessionId: 's1',
      sessionType: 'terminal',
      userId: 'u1',
      mfaSatisfied: true,
      ip: '203.0.113.1',
      userAgent: 'Mozilla/5.0',
    });
    const consumed = await consumeWsTicket(ticket, {
      ip: '203.0.113.1',
      userAgent: 'curl/8.5',
    });
    expect(consumed.ok).toBe(false);
    expect(consumed.ok === false && consumed.reason).toBe('ua_mismatch');
  });

  it('accepts when IP and UA match', async () => {
    const { createWsTicket, consumeWsTicket } = await loadModule();
    const { ticket } = await createWsTicket({
      sessionId: 's1',
      sessionType: 'terminal',
      userId: 'u1',
      mfaSatisfied: true,
      ip: '203.0.113.1',
      userAgent: 'Mozilla/5.0',
    });
    const consumed = await consumeWsTicket(ticket, {
      ip: '203.0.113.1',
      userAgent: 'Mozilla/5.0',
    });
    expect(consumed.ok).toBe(true);
    if (consumed.ok) {
      expect(consumed.userId).toBe('u1');
      expect(consumed.sessionId).toBe('s1');
      expect(consumed.sessionType).toBe('terminal');
    }
  });

  it('deletes the ticket on first mismatch (no probing)', async () => {
    const { createWsTicket, consumeWsTicket } = await loadModule();
    const { ticket } = await createWsTicket({
      sessionId: 's1',
      sessionType: 'terminal',
      userId: 'u1',
      mfaSatisfied: true,
      ip: '203.0.113.1',
      userAgent: 'Mozilla/5.0',
    });
    // First attempt with WRONG IP — must be rejected and ticket burned.
    const r1 = await consumeWsTicket(ticket, {
      ip: '198.51.100.7',
      userAgent: 'Mozilla/5.0',
    });
    expect(r1.ok).toBe(false);
    expect(r1.ok === false && r1.reason).toBe('ip_mismatch');

    // Second attempt — even with the CORRECT IP+UA — must now fail with not_found.
    const r2 = await consumeWsTicket(ticket, {
      ip: '203.0.113.1',
      userAgent: 'Mozilla/5.0',
    });
    expect(r2.ok).toBe(false);
    expect(r2.ok === false && r2.reason).toBe('not_found');
  });

  it('honors WS_TICKET_BIND_IP=false (UA still bound, IP relaxed)', async () => {
    process.env.WS_TICKET_BIND_IP = 'false';
    const { createWsTicket, consumeWsTicket } = await loadModule();

    // IP mismatch with bind disabled: accept.
    const issued1 = await createWsTicket({
      sessionId: 's1',
      sessionType: 'terminal',
      userId: 'u1',
      mfaSatisfied: true,
      ip: '203.0.113.1',
      userAgent: 'Mozilla/5.0',
    });
    const consumed = await consumeWsTicket(issued1.ticket, {
      ip: '198.51.100.7',
      userAgent: 'Mozilla/5.0',
    });
    expect(consumed.ok).toBe(true);

    // UA mismatch with bind disabled: still rejected.
    const issued2 = await createWsTicket({
      sessionId: 's1',
      sessionType: 'terminal',
      userId: 'u1',
      mfaSatisfied: true,
      ip: '203.0.113.1',
      userAgent: 'Mozilla/5.0',
    });
    const consumed2 = await consumeWsTicket(issued2.ticket, {
      ip: '203.0.113.1',
      userAgent: 'curl/8.5',
    });
    expect(consumed2.ok).toBe(false);
    expect(consumed2.ok === false && consumed2.reason).toBe('ua_mismatch');
  });

  it('atomic claim — concurrent consume calls yield exactly one success', async () => {
    // Regression for the TOCTOU between consumeWsTicket's GET and DEL that
    // briefly slipped in (microtask boundary between read and burn). With
    // the atomic get-then-sync-delete path, only one parallel claim can
    // observe the record; the other gets not_found.
    const { createWsTicket, consumeWsTicket } = await loadModule();
    const { ticket } = await createWsTicket({
      sessionId: 's1',
      sessionType: 'terminal',
      userId: 'u1',
      mfaSatisfied: true,
      ip: '203.0.113.1',
      userAgent: 'Mozilla/5.0',
    });

    const [a, b] = await Promise.all([
      consumeWsTicket(ticket, { ip: '203.0.113.1', userAgent: 'Mozilla/5.0' }),
      consumeWsTicket(ticket, { ip: '203.0.113.1', userAgent: 'Mozilla/5.0' }),
    ]);

    const successes = [a, b].filter((r) => r.ok).length;
    const notFounds = [a, b].filter((r) => !r.ok && r.reason === 'not_found').length;
    expect(successes).toBe(1);
    expect(notFounds).toBe(1);
  });

  it('returns not_found for an unknown ticket', async () => {
    const { consumeWsTicket } = await loadModule();
    const consumed = await consumeWsTicket('does-not-exist', {
      ip: '203.0.113.1',
      userAgent: 'Mozilla/5.0',
    });
    expect(consumed.ok).toBe(false);
    expect(consumed.ok === false && consumed.reason).toBe('not_found');
  });
});

describe('tunnel-http ticket TTL', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.NODE_ENV = 'test';
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('tunnel-http tickets remain valid at 61s while tunnel tickets are expired', async () => {
    const { createWsTicket, consumeWsTicket } = await import('./remoteSessionAuth');

    const tunnelIssued = await createWsTicket({
      sessionId: 's-tunnel',
      sessionType: 'tunnel',
      userId: 'u1',
      mfaSatisfied: true,
      ip: '1.2.3.4',
      userAgent: 'ua',
    });
    const httpIssued = await createWsTicket({
      sessionId: 's-http',
      sessionType: 'tunnel-http',
      userId: 'u1',
      mfaSatisfied: true,
      ip: '1.2.3.4',
      userAgent: 'ua',
      ttlMs: 5 * 60 * 1000, // 5 minutes
    });

    // Advance time past the 60s tunnel TTL but well within the 5-min http TTL.
    vi.advanceTimersByTime(61_000);

    const tunnelResult = await consumeWsTicket(tunnelIssued.ticket, { ip: '1.2.3.4', userAgent: 'ua' });
    expect(tunnelResult.ok).toBe(false);
    expect(tunnelResult.ok === false && tunnelResult.reason).toBe('expired');

    const httpResult = await consumeWsTicket(httpIssued.ticket, { ip: '1.2.3.4', userAgent: 'ua' });
    expect(httpResult.ok).toBe(true);
    if (httpResult.ok) {
      expect(httpResult.sessionType).toBe('tunnel-http');
    }
  });
});

describe('Wave 4 ticket version and assurance compatibility', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalOverride = process.env.WS_TICKETS_REQUIRE_REDIS;

  function makeRedisStore() {
    const values = new Map<string, string>();
    const expiries = new Map<string, number>();
    return {
      values,
      expiries,
      setex: vi.fn(async (key: string, ttl: number, value: string) => {
        values.set(key, value);
        expiries.set(key, ttl);
        return 'OK';
      }),
      eval: vi.fn(async (_script: string, _keyCount: number, key: string) => {
        const value = values.get(key) ?? null;
        values.delete(key);
        return value;
      }),
    };
  }

  beforeEach(() => {
    vi.resetModules();
    process.env.NODE_ENV = 'test';
    process.env.WS_TICKETS_REQUIRE_REDIS = 'true';
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalOverride === undefined) delete process.env.WS_TICKETS_REQUIRE_REDIS;
    else process.env.WS_TICKETS_REQUIRE_REDIS = originalOverride;
  });

  it('reads a truthful unversioned V0 with literal null JTI and no MFA assertion', async () => {
    const redis = makeRedisStore();
    getRedisMock.mockReturnValue(redis);
    redis.values.set(
      'remote:ws_ticket:legacy-ticket',
      encodeLegacyRemoteWsTicket({
        sessionId: 'legacy-session',
        sessionType: 'desktop',
        userId: 'legacy-user',
        expiresAt: Date.now() + 60_000,
        ip: '203.0.113.1',
      }),
    );

    const { consumeWsTicket } = await import('./remoteSessionAuth');
    const consumed = await consumeWsTicket('legacy-ticket', {
      ip: '203.0.113.1',
      userAgent: 'legacy-agent',
    });

    expect(consumed).toMatchObject({
      ok: true,
      version: 0,
      ticketJti: null,
    });
    expect(consumed).not.toHaveProperty('mfaSatisfied');
  });

  it('normal issuers write V2 with unique JTI, true MFA, and the frozen old reader tolerates it', async () => {
    const redis = makeRedisStore();
    getRedisMock.mockReturnValue(redis);
    const { createWsTicket, WS_TICKET_TTL_SECONDS } = await import('./remoteSessionAuth');

    const first = await createWsTicket({
      sessionId: 'session-v2',
      sessionType: 'terminal',
      userId: 'user-v2',
      mfaSatisfied: true,
    });
    const second = await createWsTicket({
      sessionId: 'session-v2',
      sessionType: 'terminal',
      userId: 'user-v2',
      mfaSatisfied: true,
    });

    const records = [...redis.values.values()].map((raw) => JSON.parse(raw));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ version: 2, mfaSatisfied: true });
    expect(records[0].jti).toEqual(expect.any(String));
    expect(records[1].jti).not.toBe(records[0].jti);
    expect(redis.expiries.get(`remote:ws_ticket:${first.ticket}`)).toBe(WS_TICKET_TTL_SECONDS);

    const legacyRead = readWithFrozenLegacyRemoteWsTicketCodec(
      redis.values.get(`remote:ws_ticket:${second.ticket}`)!,
    );
    expect(legacyRead).toMatchObject({
      sessionId: 'session-v2',
      sessionType: 'terminal',
      userId: 'user-v2',
    });
  });

  it('with BREEZE_REMOTE_TICKET_V3 off, naming the agent changes nothing and reads nothing', async () => {
    const redis = { ...makeRedisStore(), get: vi.fn() };
    getRedisMock.mockReturnValue(redis);
    const { createWsTicket } = await import('./remoteSessionAuth');
    const issued = await createWsTicket({
      sessionId: 's', sessionType: 'terminal', userId: 'u', mfaSatisfied: true, agentId: 'agent-1',
    });
    expect(issued).toEqual({ ticket: expect.any(String), expiresInSeconds: 60 });
    expect(JSON.parse([...redis.values.values()][0]!).version).toBe(2);
    expect(redis.get).not.toHaveBeenCalled();
  });

  it('names a slot URL only for a slot the proxy routes to: with BREEZE_API_SLOTS unset the answer is as on main', async () => {
    vi.stubEnv('BREEZE_REMOTE_TICKET_V3', 'true');
    const redis = makeRedisStore();
    getRedisMock.mockReturnValue({
      ...redis,
      get: async (key: string) => (key === 'agent-presence:agent-1'
        ? JSON.stringify({ instanceId: 'other', connectionToken: 't', epoch: 1 })
        : JSON.stringify({ v: 1, token: 't', slot: 'api-2' })),
    });
    const { createWsTicket } = await import('./remoteSessionAuth');
    const mint = () => createWsTicket({ sessionId: 's', sessionType: 'terminal', userId: 'u', mfaSatisfied: true, agentId: 'agent-1' });
    const asOnMain = { ticket: expect.any(String), expiresInSeconds: 60 };
    try {
      expect(await mint()).toEqual(asOnMain);
      vi.stubEnv('BREEZE_API_SLOTS', 'api-1');
      expect(await mint()).toEqual(asOnMain);
      vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
      expect(await mint()).toEqual({ ...asOnMain, slotUrl: '/i/api-2' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses exported 60-second WebSocket and 300-second tunnel HTTP lifetimes', async () => {
    const redis = makeRedisStore();
    getRedisMock.mockReturnValue(redis);
    const {
      createWsTicket,
      HTTP_TUNNEL_TICKET_TTL_SECONDS,
      WS_TICKET_TTL_SECONDS,
    } = await import('./remoteSessionAuth');

    const ws = await createWsTicket({
      sessionId: 'ws-session',
      sessionType: 'tunnel',
      userId: 'user',
      mfaSatisfied: true,
    });
    const http = await createWsTicket({
      sessionId: 'http-session',
      sessionType: 'tunnel-http',
      userId: 'user',
      mfaSatisfied: true,
    });

    expect(WS_TICKET_TTL_SECONDS).toBe(60);
    expect(HTTP_TUNNEL_TICKET_TTL_SECONDS).toBe(300);
    expect(redis.expiries.get(`remote:ws_ticket:${ws.ticket}`)).toBe(60);
    expect(redis.expiries.get(`remote:ws_ticket:${http.ticket}`)).toBe(300);
  });
});
