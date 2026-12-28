import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createHmac } from 'node:crypto';
import Redis from 'ioredis';
import { createDeviceMoveSsoStepUp } from './ssoDeviceMoveStepUp';
import { refreshTokenFamilies, ssoProviders, userSsoIdentities } from '../db/schema';
import { moveOrgResourceDigest } from '../services/mfaStepUpGrant';
import { openServerSealedGrant, sealServerSealedGrant } from '../services/serverSealedGrant';
import { buildAuthorizationUrl, exchangeCodeForTokens, verifyIdTokenSignature } from '../services/sso';

const mocks = vi.hoisted(() => ({
  auth: {} as any, provider: {} as any, identity: {} as any, family: {} as any,
  store: new Map<string, string>(), select: vi.fn(), binding: vi.fn(),
  redisAvailable: true, throttled: false, throttleDown: false, authenticated: true,
  permissions: true, mfa: true, mint: vi.fn(), evalFails: false,
  policy: vi.fn(), audit: vi.fn(), ambiguousIdentity: false,
  realRedis: null as import('ioredis').default | null,
}));

vi.mock('../db', () => ({
  db: { select: mocks.select },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));
vi.mock('../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    if (!mocks.authenticated) return c.json({ error: 'Unauthenticated' }, 401);
    c.set('auth', mocks.auth);
    return next();
  },
  requireInteractiveSession: () => async (c: any, next: any) =>
    mocks.auth.principal?.kind === 'user_session' ? next() : c.json({ error: 'Interactive session required' }, 403),
  requireScope: (scope: string) => async (c: any, next: any) =>
    mocks.auth.scope === scope ? next() : c.json({ error: 'Wrong scope' }, 403),
  requirePermission: () => async (c: any, next: any) =>
    mocks.permissions ? next() : c.json({ error: 'Permission denied' }, 403),
  requireMfa: () => async (c: any, next: any) =>
    mocks.mfa ? next() : c.json({ error: 'MFA required' }, 403),
  withAuthDbAccessContext: (_auth: any, fn: () => unknown) => fn(),
}));
vi.mock('../services/redis', () => ({
  getRedis: () => mocks.realRedis ?? (mocks.redisAvailable ? {
    get: async (key: string) => mocks.store.get(key) ?? null,
    setex: async (key: string, _ttl: number, value: string) => { mocks.store.set(key, value); return 'OK'; },
    set: async (key: string, value: string) => {
      if (mocks.store.has(key)) return null;
      mocks.store.set(key, value);
      return 'OK';
    },
    eval: async (script: string, _count: number, key: string, raw: string, replacement?: string) => {
      if (mocks.evalFails) throw new Error('Redis write unavailable');
      if (mocks.store.get(key) !== raw) return 0;
      if (script.includes("'DEL'")) mocks.store.delete(key);
      else mocks.store.set(key, replacement!);
      return 1;
    },
  } : null),
}));
vi.mock('../services/rate-limit', () => ({
  rateLimiter: async (_r: any, _k: any, _l: any, _w: any, _c: any, options: any) => {
    if (mocks.throttleDown) options.onStoreUnavailable(new Error('Redis unavailable'));
    return { allowed: !mocks.throttled };
  },
}));
vi.mock('../services/mfaStepUpGrant', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/mfaStepUpGrant')>(),
  mintStepUpGrant: mocks.mint,
}));
vi.mock('../services/mfaPolicy', () => ({ getEffectiveMfaPolicy: mocks.policy }));
vi.mock('../services/sso', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/sso')>(),
  buildAuthorizationUrl: vi.fn((await importOriginal<typeof import('../services/sso')>()).buildAuthorizationUrl),
  exchangeCodeForTokens: vi.fn(),
  verifyIdTokenSignature: vi.fn(),
}));
vi.mock('./auth/helpers', () => ({
  writeAuthAudit: mocks.audit,
  getCookieValue: (header: string | undefined, name: string) =>
    header?.split(';').map(v => v.trim()).find(v => v.startsWith(`${name}=`))?.slice(name.length + 1),
}));

const id = {
  user: '11111111-1111-4111-8111-111111111111',
  partner: '22222222-2222-4222-8222-222222222222',
  provider: '33333333-3333-4333-8333-333333333333',
  sid: '44444444-4444-4444-8444-444444444444',
  identity: '55555555-5555-4555-8555-555555555555',
};
const resource = {
  deviceId: '66666666-6666-4666-8666-666666666666',
  targetOrgId: '77777777-7777-4777-8777-777777777777',
  targetSiteId: '88888888-8888-4888-8888-888888888888',
  acceptCurrencyMismatch: true,
};
const config = {
  issuer: 'https://idp.example', clientId: 'client', clientSecret: 'secret',
  authorizationUrl: 'https://idp.example/authorize', tokenUrl: 'https://idp.example/token',
  userInfoUrl: 'https://idp.example/userinfo', jwksUrl: 'https://idp.example/jwks', scopes: 'openid',
};
const signature = (state: string) => createHmac('sha256', 'test-key').update(state).digest('hex');
let app: Hono;
let flow: ReturnType<typeof createDeviceMoveSsoStepUp>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.store.clear();
  mocks.redisAvailable = mocks.authenticated = mocks.permissions = mocks.mfa = true;
  mocks.throttled = mocks.throttleDown = mocks.evalFails = false;
  mocks.ambiguousIdentity = false;
  mocks.policy.mockResolvedValue({ idpStepUpAllowed: true });
  mocks.realRedis = null;
  mocks.auth = {
    principal: { kind: 'user_session' }, user: { id: id.user }, token: { sid: id.sid, aep: 3, mep: 7 },
    scope: 'partner', partnerId: id.partner, orgId: null,
  };
  mocks.provider = {
    id: id.provider, name: 'Trusted SSO', type: 'oidc', status: 'active', partnerId: id.partner,
    orgId: null, trustsIdpMfa: true, stepUpAcr: 'urn:example:mfa', issuer: config.issuer,
    configVersion: 4, redirectUriMode: 'per_provider',
  };
  mocks.identity = { id: id.identity, userId: id.user, providerId: id.provider, externalId: 'bound-subject' };
  mocks.family = { userId: id.user };
  mocks.binding.mockResolvedValue({
    ok: true, user: { id: id.user }, initiating: { authEpoch: 3, mfaEpoch: 7, sid: id.sid },
  });

  mocks.mint.mockResolvedValue('grant');
  mocks.select.mockImplementation(() => ({
    from: (table: unknown) => {
      const rows = table === ssoProviders ? (mocks.provider ? [mocks.provider] : [])
        : table === userSsoIdentities ? (mocks.identity
          ? mocks.ambiguousIdentity ? [mocks.identity, { ...mocks.identity, id: 'second', externalId: 'other' }] : [mocks.identity]
          : [])
          : table === refreshTokenFamilies ? (mocks.family ? [mocks.family] : []) : [];
      return {
        where: () => ({ limit: async (limit: number) => rows.slice(0, limit) }),
        innerJoin: () => ({ where: async () => mocks.provider && mocks.identity
          ? Array.from({ length: mocks.ambiguousIdentity ? 2 : 1 }, () => ({ provider: mocks.provider })) : [] }),
      };
    },
  }));
  vi.mocked(exchangeCodeForTokens).mockResolvedValue({ access_token: 'access', token_type: 'Bearer', id_token: 'signed' });
  vi.mocked(verifyIdTokenSignature).mockImplementation(async (_token, _config, nonce) => ({
    iss: config.issuer, sub: 'bound-subject', aud: 'client', exp: Math.floor(Date.now() / 1000) + 60,
    iat: Math.floor(Date.now() / 1000), auth_time: Math.floor(Date.now() / 1000),
    nonce, acr: 'urn:example:mfa', amr: ['mfa'],
  }));
  flow = createDeviceMoveSsoStepUp({
    getOIDCConfig: () => config, validateSessionBinding: mocks.binding, signState: signature,
    callbackUri: p => `https://app.example/api/v1/sso/callback/${p.id}`,
  });
  app = new Hono();
  app.route('/sso/step-up/device-move', flow.routes);
  app.get('/sso/callback/:providerId', c => flow.handleCallback(c, c.req.param('providerId')));
  app.get('/sso/callback', c => flow.handleCallback(c, null));
});

async function start(body: unknown = { providerId: id.provider, resource }) {
  return app.request('/sso/step-up/device-move/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}
async function ceremony() {
  const response = await start();
  expect(response.status).toBe(200);
  const body = await response.json() as { authUrl: string; requestId: string };
  return {
    ...body, state: new URL(body.authUrl).searchParams.get('state')!,
    cookie: response.headers.get('set-cookie')!.split(';')[0]!,
  };
}
function callback(attempt: Awaited<ReturnType<typeof ceremony>>, extra = '', cookie = attempt.cookie) {
  return app.request(`/sso/callback/${id.provider}?state=${encodeURIComponent(attempt.state)}&code=code${extra}`,
    { headers: { Cookie: cookie } });
}
/** The attempt inside a stored value, which must be one the API sealed for that key. */
function read(raw: string, key: string): Record<string, any> {
  const opened = openServerSealedGrant('sso-device-move-attempt', key, raw);
  if (!opened.ok) throw new Error(`not a sealed attempt: ${opened.reason}`);
  return opened.claims;
}
const poll = (requestId: string) => app.request(`/sso/step-up/device-move/result/${requestId}`);

// Explicit opt-in only: normal unit runs never create a Redis connection.
describe.runIf(process.env.BREEZE_DEVICE_MOVE_REAL_REDIS === '1')('device-move real Redis atomic handoff', () => {
  let redis: Redis;
  let createdKeys: string[] = [];

  beforeAll(async () => {
    const url = process.env.BREEZE_DEVICE_MOVE_REAL_REDIS_URL;
    if (!url) throw new Error('BREEZE_DEVICE_MOVE_REAL_REDIS_URL is required');
    const endpoint = new URL(url);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
      throw new Error('Real Redis verification requires an isolated loopback test instance');
    }
    redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
    await redis.connect();
    expect(await redis.ping()).toBe('PONG');
  });

  beforeEach(() => {
    mocks.realRedis = redis;
    createdKeys = [];
  });

  afterEach(async () => {
    if (createdKeys.length) await redis.del(...createdKeys);
    mocks.realRedis = null;
  });

  afterAll(() => redis?.disconnect());

  async function realCeremony() {
    const attempt = await ceremony();
    const stateKey = `sso:device-move:state:${attempt.state}`;
    createdKeys.push(`sso:device-move:result:${attempt.requestId}`, stateKey, `${stateKey}:claimed`);
    return attempt;
  }

  it('claims a callback only once using Redis SET NX and preserves the pending record TTL on completion', async () => {
    const attempt = await realCeremony();
    const responses = await Promise.all([callback(attempt), callback(attempt)]);
    expect(responses.filter(response => response.status === 200)).toHaveLength(1);
    expect(responses.filter(response => [409, 410].includes(response.status))).toHaveLength(1);
    expect(mocks.mint).toHaveBeenCalledTimes(1);
    const key = `sso:device-move:result:${attempt.requestId}`;
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(300);
    expect(read((await redis.get(key))!, key).result).toEqual({ status: 'complete', stepUpGrantId: 'grant' });
  });

  it('prevents a wrong session burning a result and hands a grant to exactly one concurrent rightful poll', async () => {
    const attempt = await realCeremony();
    expect((await callback(attempt)).status).toBe(200);
    const sid = mocks.auth.token.sid;
    mocks.auth.token.sid = '99999999-9999-4999-8999-999999999999';
    expect((await poll(attempt.requestId)).status).toBe(404);
    expect(await redis.exists(`sso:device-move:result:${attempt.requestId}`)).toBe(1);
    mocks.auth.token.sid = sid;
    const responses = await Promise.all([poll(attempt.requestId), poll(attempt.requestId)]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 410]);
    const winner = responses.find(response => response.status === 200)!;
    expect(await winner.json()).toEqual({ stepUpGrantId: 'grant' });
    expect(await redis.exists(`sso:device-move:result:${attempt.requestId}`)).toBe(0);
    expect(mocks.mint).toHaveBeenCalledTimes(1);
  });
});

describe('device-move OIDC step-up', () => {
  it('discovers eligible providers, requests essential fresh MFA, and hands off a resource-bound grant once', async () => {
    expect(await (await app.request('/sso/step-up/device-move/options')).json())
      .toEqual({ providers: [{ id: id.provider, name: 'Trusted SSO' }] });
    const attempt = await ceremony();
    const url = new URL(attempt.authUrl);
    expect(url.searchParams.has('prompt')).toBe(false);
    expect(url.searchParams.get('max_age')).toBe('0');
    expect(url.searchParams.get('acr_values')).toBe('urn:example:mfa');
    expect(JSON.parse(url.searchParams.get('claims')!)).toEqual({
      id_token: { acr: { essential: true, value: 'urn:example:mfa' }, amr: { essential: true } },
    });
    expect(vi.mocked(buildAuthorizationUrl).mock.calls[0]![0].pkce?.codeChallenge).toBeTruthy();
    expect(attempt.authUrl).not.toContain(attempt.requestId);
    expect((await poll(attempt.requestId)).status).toBe(202);
    const response = await callback(attempt);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain('grant');
    expect(verifyIdTokenSignature).toHaveBeenCalledWith('signed', config, expect.any(String),
      { clockToleranceSeconds: 300, mode: 'reauth' });
    expect(mocks.mint).toHaveBeenCalledExactlyOnceWith({
      operation: 'device_move_org', userId: id.user, sid: id.sid, authEpoch: 3, mfaEpoch: 7,
      resourceDigest: moveOrgResourceDigest(resource),
    });
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      action: 'auth.mfa.stepup.granted', result: 'success', userId: id.user, partnerId: id.partner,
      details: { providerId: id.provider, method: 'idp_step_up', operation: 'device_move_org' },
    }));
    expect(await (await poll(attempt.requestId)).json()).toEqual({ stepUpGrantId: 'grant' });
    expect((await poll(attempt.requestId)).status).toBe(410);
    expect((await callback(attempt)).status).toBe(410);
  });

  it.each(['system', 'organization'])('returns empty discovery but denies %s start/result', async scope => {
    mocks.auth.scope = scope;
    expect(await (await app.request('/sso/step-up/device-move/options')).json()).toEqual({ providers: [] });
    expect((await start()).status).toBe(403);
    expect((await poll('a'.repeat(64))).status).toBe(403);
    expect(mocks.store.size).toBe(0);
  });

  it.each([
    ['trust', { trustsIdpMfa: false }], ['ACR opt-in', { stepUpAcr: null }],
    ['blank ACR', { stepUpAcr: ' ' }], ['other partner', { partnerId: resource.targetOrgId }],
    ['org axis', { orgId: resource.targetOrgId }], ['inactive', { status: 'inactive' }],
    ['testing', { status: 'testing' }], ['SAML', { type: 'saml' }],
  ])('rejects provider without eligible %s', async (_label, change) => {
    Object.assign(mocks.provider, change);
    expect((await start()).status).toBe(403);
    expect(await (await app.request('/sso/step-up/device-move/options')).json()).toEqual({ providers: [] });
  });

  it('requires an existing identity and validates the exact move resource', async () => {
    mocks.identity = null;
    expect((await start()).status).toBe(403);
    expect((await start({ providerId: id.provider, resource: { ...resource, targetSiteId: 'bad' } })).status).toBe(400);
    expect((await start({ providerId: id.provider, resource: { ...resource, extra: true } })).status).toBe(400);
    expect((await start({})).status).toBe(400);
  });

  it.each(['unauthenticated', 'machine', 'permission', 'mfa'])('denies %s without creating state', async mode => {
    if (mode === 'unauthenticated') mocks.authenticated = false;
    if (mode === 'machine') mocks.auth.principal = { kind: 'api_key' };
    if (mode === 'permission') mocks.permissions = false;
    if (mode === 'mfa') mocks.mfa = false;
    const response = await start();
    expect(response.status).toBe(mode === 'unauthenticated' ? 401 : 403);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.store.size).toBe(0);
  });

  it.each([
    ['subject', { sub: 'other' }], ['issuer', { iss: 'https://other.example' }],
    ['missing MFA', { amr: undefined }], ['single factor', { amr: ['pwd', 'otp'] }],
    ['missing ACR', { acr: undefined }], ['wrong ACR', { acr: 'urn:other' }],
    ['missing iat', { iat: undefined }], ['string iat', { iat: '1' }],
    ['fractional iat', { iat: 1.5 }], ['invalid iat', { iat: NaN }],
    ['stale iat', { iat: 1 }], ['future iat', { iat: 9999999999 }],
    ['negative auth_time', { auth_time: -1 }], ['invalid auth_time', { auth_time: NaN }],
    ['string auth_time', { auth_time: '1' }],
    ['future auth_time', { auth_time: 9999999999 }], ['expired token', { exp: 1 }],
  ])('rejects signed claims with %s and records coarse failure', async (_label, change) => {
    const attempt = await ceremony();
    const claims = await vi.mocked(verifyIdTokenSignature).getMockImplementation()!('signed', config, 'nonce');
    vi.mocked(verifyIdTokenSignature).mockResolvedValue(Object.assign(claims, change));
    expect((await callback(attempt)).status).toBe(403);
    expect(mocks.mint).not.toHaveBeenCalled();
    const result = await poll(attempt.requestId);
    expect(result.status).toBe(403);
    expect(await result.json()).toEqual({
      error: 'Identity provider verification failed', code: 'SSO_DEVICE_MOVE_VERIFICATION_FAILED',
    });
  });

  it.each([undefined, 1])('rejects fresh tokens and ACR with missing or stale auth_time %s', async authTime => {
    const attempt = await ceremony();
    const claims = await vi.mocked(verifyIdTokenSignature).getMockImplementation()!('signed', config, 'nonce');
    vi.mocked(verifyIdTokenSignature).mockResolvedValue({ ...claims, auth_time: authTime });
    expect((await callback(attempt)).status).toBe(403);
    expect((await poll(attempt.requestId)).status).toBe(403);
    expect((await poll(attempt.requestId)).status).toBe(410);
    expect((await callback(attempt)).status).toBe(410);
    expect(mocks.mint).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      action: 'auth.mfa.stepup.failed', result: 'failure', userId: id.user, partnerId: id.partner,
      details: { providerId: id.provider, method: 'idp_step_up', operation: 'device_move_org' },
    }));
  });

  it('accepts the bounded Entra re-auth clock quirk only with fresh auth_time', async () => {
    const attempt = await ceremony();
    const claims = await vi.mocked(verifyIdTokenSignature).getMockImplementation()!('signed', config, 'nonce');
    const now = Math.floor(Date.now() / 1000);
    vi.mocked(verifyIdTokenSignature).mockResolvedValue({ ...claims, iat: now - 299, exp: now - 2 });
    expect((await callback(attempt)).status).toBe(200);
    expect(mocks.mint).toHaveBeenCalledTimes(1);
  });

  it.each([false, undefined])('requires explicit partner policy approval (%s)', async idpStepUpAllowed => {
    mocks.policy.mockResolvedValue({ idpStepUpAllowed });
    expect(await (await app.request('/sso/step-up/device-move/options')).json()).toEqual({ providers: [] });
    expect((await start()).status).toBe(403);
    expect(mocks.store.size).toBe(0);
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'auth.mfa.stepup.failed', details: expect.objectContaining({ providerId: id.provider, method: 'idp_step_up' }),
    }));
  });

  it.each(['callback', 'exchange', 'poll'])('rechecks policy revocation at %s', async phase => {
    const attempt = await ceremony();
    if (phase === 'poll') expect((await callback(attempt)).status).toBe(200);
    if (phase === 'exchange') {
      vi.mocked(exchangeCodeForTokens).mockImplementationOnce(async () => {
        mocks.policy.mockResolvedValue({ idpStepUpAllowed: false });
        return { access_token: 'access', token_type: 'Bearer', id_token: 'signed' };
      });
    } else mocks.policy.mockResolvedValue({ idpStepUpAllowed: false });
    expect((await (phase === 'poll' ? poll(attempt.requestId) : callback(attempt))).status).toBe(403);
    if (phase !== 'poll') expect(mocks.mint).not.toHaveBeenCalled();
  });

  it('fails closed when the policy service is unavailable', async () => {
    const attempt = await ceremony();
    mocks.policy.mockRejectedValue(new Error('policy unavailable'));
    expect((await app.request('/sso/step-up/device-move/options')).status).toBe(503);
    expect((await start()).status).toBe(503);
    expect((await callback(attempt)).status).toBe(503);
    expect((await poll(attempt.requestId)).status).toBe(503);
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it.each(['start', 'callback', 'exchange', 'poll'])('refuses ambiguous linked identities at %s', async phase => {
    const attempt = phase === 'start' ? null : await ceremony();
    if (phase === 'poll') expect((await callback(attempt!)).status).toBe(200);
    if (phase === 'exchange') {
      vi.mocked(exchangeCodeForTokens).mockImplementationOnce(async () => {
        mocks.ambiguousIdentity = true;
        return { access_token: 'access', token_type: 'Bearer', id_token: 'signed' };
      });
    } else mocks.ambiguousIdentity = true;
    if (phase !== 'exchange') {
      expect(await (await app.request('/sso/step-up/device-move/options')).json()).toEqual({ providers: [] });
    }
    const response = phase === 'start' ? await start()
      : phase === 'poll' ? await poll(attempt!.requestId) : await callback(attempt!);
    expect(response.status).toBe(403);
    if (phase !== 'poll') expect(mocks.mint).not.toHaveBeenCalled();
  });

  it('reports a token endpoint outage as unavailable rather than an invalid proof', async () => {
    const attempt = await ceremony();
    vi.mocked(exchangeCodeForTokens).mockRejectedValue(new Error('upstream unavailable'));
    expect((await callback(attempt)).status).toBe(503);
    expect((await poll(attempt.requestId)).status).toBe(503);
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'auth.mfa.stepup.failed', reason: 'token_exchange_unavailable',
    }));
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it('rejects a token expiring before its issuance despite valid clock skew', async () => {
    const attempt = await ceremony();
    const claims = await vi.mocked(verifyIdTokenSignature).getMockImplementation()!('signed', config, 'nonce');
    const now = Math.floor(Date.now() / 1000);
    vi.mocked(verifyIdTokenSignature).mockResolvedValue({ ...claims, iat: now + 60, exp: now + 30 });
    expect((await callback(attempt)).status).toBe(403);
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it('refuses invalid signature and missing ID token', async () => {
    let attempt = await ceremony();
    vi.mocked(verifyIdTokenSignature).mockRejectedValue(new Error('signature'));
    expect((await callback(attempt)).status).toBe(403);
    attempt = await ceremony();
    vi.mocked(exchangeCodeForTokens).mockResolvedValue({ access_token: 'access', token_type: 'Bearer' });
    expect((await callback(attempt)).status).toBe(403);
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it.each(['provider', 'trust', 'acr', 'identity', 'epochs', 'family'])('rechecks changed %s after IdP verification', async field => {
    const attempt = await ceremony();
    const verify = vi.mocked(verifyIdTokenSignature).getMockImplementation()!;
    vi.mocked(verifyIdTokenSignature).mockImplementation(async (...args) => {
      const claims = await verify(...args);
      if (field === 'provider') mocks.provider.configVersion++;
      if (field === 'trust') mocks.provider.trustsIdpMfa = false;
      if (field === 'acr') mocks.provider.stepUpAcr = 'changed';
      if (field === 'identity') mocks.identity.id = 'replacement';
      if (field === 'epochs') mocks.binding.mockResolvedValue({ ok: false, reason: 'link_auth_epoch_mismatch' });
      if (field === 'family') mocks.family.userId = 'another-user';
      return claims;
    });
    expect((await callback(attempt)).status).toBe(403);
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it.each(['revoked', 'expired', 'membership', 'mfa-epoch'])('rejects %s live binding on callback and poll', async reason => {
    const attempt = await ceremony();
    mocks.binding.mockResolvedValue({ ok: false, reason });
    expect((await callback(attempt)).status).toBe(403);
    expect((await poll(attempt.requestId)).status).toBe(403);
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it('does not let a wrong user or session burn a rightful result', async () => {
    const attempt = await ceremony();
    expect((await callback(attempt)).status).toBe(200);
    for (const change of [{ user: { id: 'other' } }, { token: { sid: 'other', aep: 3, mep: 7 } },
      { token: { sid: id.sid, aep: 4, mep: 7 } }, { partnerId: 'other' }]) {
      const old = { ...mocks.auth };
      Object.assign(mocks.auth, change);
      expect((await poll(attempt.requestId)).status).toBe(404);
      mocks.auth = old;
    }
    const responses = await Promise.all([poll(attempt.requestId), poll(attempt.requestId)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 410]);
  });

  it('uses independent cookies for concurrent attempts and refuses missing/wrong browser cookies', async () => {
    const first = await ceremony();
    const second = await ceremony();
    expect(first.cookie.split('=')[0]).not.toBe(second.cookie.split('=')[0]);
    expect((await callback(first, '', '')).status).toBe(403);
    expect((await callback(first, '', second.cookie)).status).toBe(403);
    const both = `${first.cookie}; ${second.cookie}`;
    expect((await callback(first, '', both)).status).toBe(200);
    expect((await callback(second, '', both)).status).toBe(200);
    expect(mocks.mint).toHaveBeenCalledTimes(2);
  });

  it('claims a callback once even when two copies arrive together', async () => {
    const attempt = await ceremony();
    const responses = await Promise.all([callback(attempt), callback(attempt)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect(mocks.mint).toHaveBeenCalledTimes(1);
    expect((await poll(attempt.requestId)).status).toBe(200);
  });

  it('requires a live initiating family and preserves a 503 mint failure for the opener', async () => {
    mocks.family = null;
    expect((await start()).status).toBe(401);
    mocks.family = { userId: id.user };
    const attempt = await ceremony();
    mocks.mint.mockResolvedValue(null);
    expect((await callback(attempt)).status).toBe(503);
    expect((await poll(attempt.requestId)).status).toBe(503);
  });

  it('returns explicit 503 when persisting a callback rejection fails', async () => {
    const attempt = await ceremony();
    mocks.evalFails = true;
    expect((await callback(attempt, '&iss=https://other.example')).status).toBe(503);
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it('records a fixed unavailable result after a binding query fails', async () => {
    const attempt = await ceremony();
    mocks.binding.mockRejectedValueOnce(new Error('database connection unavailable'));
    expect((await callback(attempt)).status).toBe(503);
    const response = await poll(attempt.requestId);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('database');
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it('uses scoped HttpOnly cookies and does not cache callback or polling responses', async () => {
    const response = await start();
    expect(response.headers.get('set-cookie')).toContain('; Path=/api/v1/sso/callback; HttpOnly; SameSite=Lax');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const attempt = await ceremony();
    expect((await callback(attempt)).headers.get('Cache-Control')).toBe('no-store');
    expect((await poll(attempt.requestId)).headers.get('Cache-Control')).toBe('no-store');
  });

  it('checks callback address/response issuer before sending codes and isolates IdP errors', async () => {
    let attempt = await ceremony();
    expect((await callback(attempt, '&iss=https://other.example')).status).toBe(400);
    attempt = await ceremony();
    expect((await app.request(`/sso/callback?state=${attempt.state}&code=code`, { headers: { Cookie: attempt.cookie } })).status).toBe(400);
    attempt = await ceremony();
    expect((await callback(attempt, '&error=access_denied&error_description=private-data')).status).toBe(400);
    expect(flow.isState(attempt.state)).toBe(true);
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('reads a stored attempt it did not seal as expired, whatever it says', async () => {
    const attempt = await ceremony();
    const key = `sso:device-move:result:${attempt.requestId}`;
    const own = read(mocks.store.get(key)!, key);
    const complete = { ...own, result: { status: 'complete', stepUpGrantId: 'other-grant' } };
    const other = `sso:device-move:result:${'f'.repeat(64)}`;
    for (const value of [
      JSON.stringify(complete),
      // Sealed by the API, for another attempt.
      sealServerSealedGrant('sso-device-move-attempt', other, complete, { ttlSeconds: 300 }),
    ]) {
      mocks.store.set(key, value);
      const polled = await poll(attempt.requestId);
      expect(polled.status).toBe(410);
      expect(JSON.stringify(await polled.json())).not.toContain('other-grant');
      expect((await callback(attempt)).status).toBe(410);
    }
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('expires attempts absolutely, prevents replay, and fails closed on Redis/throttle failures', async () => {
    const attempt = await ceremony();
    const key = `sso:device-move:result:${attempt.requestId}`;
    mocks.store.set(key, sealServerSealedGrant('sso-device-move-attempt', key,
      { ...read(mocks.store.get(key)!, key), expiresAt: Date.now() - 1 }, { ttlSeconds: 300 }));
    expect((await callback(attempt)).status).toBe(410);
    expect((await poll(attempt.requestId)).status).toBe(410);
    mocks.redisAvailable = false;
    expect((await start()).status).toBe(503);
    expect((await poll(attempt.requestId)).status).toBe(503);
    mocks.redisAvailable = true;
    mocks.throttleDown = true;
    expect((await start()).status).toBe(503);
    mocks.throttleDown = false;
    mocks.throttled = true;
    expect((await start()).status).toBe(429);
  });
});
