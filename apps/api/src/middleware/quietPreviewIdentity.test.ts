import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { SignJWT } from 'jose';

const h = vi.hoisted(() => ({
  redis: null as null | { get: (key: string) => Promise<string | null> },
  redisValues: new Map<string, string>(),
  chargeUserRateBudget: vi.fn(),
  writeAuditEvent: vi.fn(),
  writeAuditEventAsync: vi.fn(),
  writeAuditEventStrict: vi.fn(),
  getUserPermissions: vi.fn(),
  authMiddleware: vi.fn(),
  dbTouched: vi.fn(),
  captureException: vi.fn(),
  /** When set, verifyToken rejects with it (an unexpected failure, not a bad token). */
  verifyThrows: null as Error | null,
}));

vi.mock('../services/jwt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/jwt')>();
  return {
    ...actual,
    verifyToken: async (token: string) => {
      if (h.verifyThrows) throw h.verifyThrows;
      return actual.verifyToken(token);
    },
  };
});
vi.mock('../services/sentry', () => ({ captureException: h.captureException }));

// Real verifyToken (services/jwt) and real isUserTokenRevoked (services/tokenRevocation),
// with Redis replaced by an in-memory map (or null for "unavailable").
vi.mock('../services/redis', () => ({ getRedis: () => h.redis }));

// Everything the quiet check must never reach. Each is a spy; any call fails the side-effect test.
vi.mock('./rateLimitBudget', () => ({ chargeUserRateBudget: h.chargeUserRateBudget }));
vi.mock('../services/auditEvents', () => ({
  writeAuditEvent: h.writeAuditEvent,
  writeAuditEventAsync: h.writeAuditEventAsync,
  writeAuditEventStrict: h.writeAuditEventStrict,
}));
vi.mock('../services/permissions', () => ({ getUserPermissions: h.getUserPermissions }));
vi.mock('./auth', () => ({ authMiddleware: h.authMiddleware }));
vi.mock('../db', () => {
  const touch = (name: string) => (...args: unknown[]) => {
    h.dbTouched(name, args);
    throw new Error(`database touched: ${name}`);
  };
  return {
    db: new Proxy({}, { get: (_t, prop) => touch(`db.${String(prop)}`) }),
    withDbAccessContext: touch('withDbAccessContext'),
    withSystemDbAccessContext: touch('withSystemDbAccessContext'),
    runOutsideDbContext: touch('runOutsideDbContext'),
  };
});

import { createAccessToken, createRefreshToken } from '../services/jwt';
import { quietPreviewPartnerId } from './quietPreviewIdentity';

const SECRET = 'quiet-preview-identity-test-secret-0123456789';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const PARTNER_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';

function claims(scope: 'system' | 'partner' | 'organization', partnerId: string | null = PARTNER_ID) {
  return {
    sub: USER_ID,
    email: 'quiet@example.com',
    roleId: null,
    orgId: scope === 'organization' ? ORG_ID : null,
    partnerId,
    scope,
    mfa: true,
  };
}

/** A route that answers with what the quiet check returned; `/plain` answers the same JSON without calling it. */
function appUnderTest() {
  const app = new Hono();
  app.get('/quiet', async (c) => c.json({ partnerId: await quietPreviewPartnerId(c) }));
  app.get('/plain', (c) => c.json({ partnerId: null }));
  return app;
}

async function resolve(authorization?: string): Promise<string | null> {
  const res = await appUnderTest().request('/quiet', authorization ? { headers: { authorization } } : undefined);
  expect(res.status).toBe(200);
  return ((await res.json()) as { partnerId: string | null }).partnerId;
}

beforeEach(() => {
  vi.stubEnv('JWT_SECRET', SECRET);
  vi.stubEnv('JWT_SIGNING_KEYRING', '');
  vi.stubEnv('JWT_ACTIVE_KID', '');
  h.redisValues.clear();
  h.redis = { get: async (key) => h.redisValues.get(key) ?? null };
  h.verifyThrows = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('quietPreviewPartnerId', () => {
  it('no Authorization header → null', async () => {
    expect(await resolve()).toBeNull();
    expect(await resolve('Basic abc')).toBeNull();
    expect(await resolve('Bearer ')).toBeNull();
  });

  it('a token that fails verification, an expired token and a refresh token → null', async () => {
    expect(await resolve('Bearer not-a-jwt')).toBeNull();

    const wrongKey = await new SignJWT({ ...claims('partner'), type: 'access' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .setIssuer('breeze')
      .setAudience('breeze-api')
      .sign(new TextEncoder().encode('a-different-secret-that-is-long-enough-000'));
    expect(await resolve(`Bearer ${wrongKey}`)).toBeNull();

    const nowSeconds = Math.floor(Date.now() / 1000);
    const expired = await new SignJWT({ ...claims('partner'), type: 'access' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt(nowSeconds - 3600)
      .setExpirationTime(nowSeconds - 60)
      .setIssuer('breeze')
      .setAudience('breeze-api')
      .sign(new TextEncoder().encode(SECRET));
    expect(await resolve(`Bearer ${expired}`)).toBeNull();

    const refresh = await createRefreshToken(claims('partner'));
    expect(await resolve(`Bearer ${refresh}`)).toBeNull();
  });

  it('a revoked token → null; Redis unavailable → null', async () => {
    const token = await createAccessToken(claims('partner'));
    // Control: the same token resolves while nothing is revoked and Redis answers.
    expect(await resolve(`Bearer ${token}`)).toBe(PARTNER_ID);

    h.redisValues.set(`token:revoked:${USER_ID}`, '1');
    expect(await resolve(`Bearer ${token}`)).toBeNull();

    h.redisValues.clear();
    h.redis = null;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await resolve(`Bearer ${token}`)).toBeNull();
    errors.mockRestore();

    h.redis = { get: async () => { throw new Error('redis down'); } };
    const errors2 = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await resolve(`Bearer ${token}`)).toBeNull();
    errors2.mockRestore();
  });

  it('a system-scope token → null', async () => {
    expect(await resolve(`Bearer ${await createAccessToken(claims('system', null))}`)).toBeNull();
    // Even if a system-scope token ever carried a partner id, it is not a partner caller.
    expect(await resolve(`Bearer ${await createAccessToken(claims('system', PARTNER_ID))}`)).toBeNull();
  });

  it('a partner- or organization-scope access token without a partner id → null', async () => {
    expect(await resolve(`Bearer ${await createAccessToken(claims('partner', null))}`)).toBeNull();
    expect(await resolve(`Bearer ${await createAccessToken(claims('organization', null))}`)).toBeNull();
  });

  it('a partner- or organization-scope access token → its partnerId', async () => {
    expect(await resolve(`Bearer ${await createAccessToken(claims('partner'))}`)).toBe(PARTNER_ID);
    expect(await resolve(`Bearer ${await createAccessToken(claims('organization'))}`)).toBe(PARTNER_ID);
  });

  it('never touches the rate budget, the audit writer or the database, and sets no response header', async () => {
    const app = appUnderTest();
    const tokens = [
      undefined,
      'Bearer not-a-jwt',
      `Bearer ${await createRefreshToken(claims('partner'))}`,
      `Bearer ${await createAccessToken(claims('system', null))}`,
      `Bearer ${await createAccessToken(claims('organization'))}`,
      `Bearer ${await createAccessToken(claims('partner'))}`,
    ];
    const plain = await app.request('/plain');
    const plainHeaders = [...plain.headers.keys()].sort();
    for (const authorization of tokens) {
      const res = await app.request('/quiet', authorization ? { headers: { authorization } } : undefined);
      expect(res.status).toBe(200);
      expect([...res.headers.keys()].sort(), `headers for ${authorization ?? 'no credentials'}`).toEqual(plainHeaders);
    }
    expect(h.chargeUserRateBudget).not.toHaveBeenCalled();
    expect(h.writeAuditEvent).not.toHaveBeenCalled();
    expect(h.writeAuditEventAsync).not.toHaveBeenCalled();
    expect(h.writeAuditEventStrict).not.toHaveBeenCalled();
    expect(h.getUserPermissions).not.toHaveBeenCalled();
    expect(h.authMiddleware).not.toHaveBeenCalled();
    expect(h.dbTouched).not.toHaveBeenCalled();
  });

  it('a token checked with no verification key configured → null', async () => {
    // No signing key at all: getVerifyKey throws, and verifyToken itself answers null.
    const token = await createAccessToken(claims('partner'));
    vi.stubEnv('JWT_SECRET', '');
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    expect(await resolve(`Bearer ${token}`)).toBeNull();
    debug.mockRestore();
  });

  it('an unexpected error → null, logged and reported at most once a minute, with the same response headers', async () => {
    const token = await createAccessToken(claims('partner'));
    h.verifyThrows = new Error('unexpected verifier failure');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = appUnderTest();
    const plainHeaders = [...(await app.request('/plain')).headers.keys()].sort();
    for (let i = 0; i < 3; i += 1) {
      const res = await app.request('/quiet', { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ partnerId: null });
      expect([...res.headers.keys()].sort()).toEqual(plainHeaders);
    }
    expect(errors).toHaveBeenCalledTimes(1);
    expect(h.captureException).toHaveBeenCalledTimes(1);
    expect(h.captureException).toHaveBeenCalledWith(h.verifyThrows, undefined, { subsystem: 'quietPreviewIdentity' });
    errors.mockRestore();
  });
});
