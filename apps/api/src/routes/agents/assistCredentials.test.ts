import { createHash, randomUUID } from 'node:crypto';
import { Hono, type MiddlewareHandler } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agentRoutes } from './index';

const mocks = vi.hoisted(() => ({
  lock: vi.fn(), mint: vi.fn(), revoke: vi.fn(), settings: vi.fn(), limit: vi.fn(),
}));
vi.mock('../../services/agentOwnDeviceRow', async (original) => ({
  ...await original<typeof import('../../services/agentOwnDeviceRow')>(), selectOwnDeviceRowForUpdate: mocks.lock,
}));
vi.mock('../../services/helperPrincipalTokens', async (original) => ({
  ...await original<typeof import('../../services/helperPrincipalTokens')>(),
  mintPrincipalToken: mocks.mint, revokePrincipalTokens: mocks.revoke,
}));
vi.mock('../../services/helperSettings', async (original) => ({
  ...await original<typeof import('../../services/helperSettings')>(), buildHelperConfigUpdate: mocks.settings,
}));
vi.mock('../../services/rate-limit', async (original) => ({
  ...await original<typeof import('../../services/rate-limit')>(), rateLimiter: mocks.limit,
}));
vi.mock('../../db', async (original) => ({
  ...await original<typeof import('../../db')>(),
  withDbAccessContext: async (_ctx: unknown, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('../../middleware/agentAuth', async (original) => ({
  ...await original<typeof import('../../middleware/agentAuth')>(),
  agentAuthMiddleware: ((c, next) => {
    c.set('agent', { ...agent, authTokenHash: c.req.header('authorization') });
    return next();
  }) satisfies MiddlewareHandler,
}));

const agent = { deviceId: randomUUID(), agentId: 'agent-one', orgId: randomUUID(), siteId: randomUUID(),
  partnerId: randomUUID(), role: 'agent' as const, installIncarnation: 1 };
const owner = { principalKey: 'win:S-1-5-21-1001', principalKind: 'windows_sid' };
const device = { id: agent.deviceId, orgId: agent.orgId, agentId: agent.agentId, ownershipEpoch: 3,
  agentTokenHash: 'current', assistIdentityEnforcedAt: null, assistPrincipalProtocolVersion: 1 };
const app = new Hono().route('/agents', agentRoutes);
function post(body: unknown = owner, token = 'current', path = agent.agentId + '/assist-credentials') {
  return app.request('/agents/' + path, {method: 'POST',
    headers: { authorization: token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
  mocks.lock.mockResolvedValue(device);
  mocks.settings.mockResolvedValue({ enabled: true });
  mocks.limit.mockResolvedValue({ allowed: true });
  mocks.mint.mockResolvedValue({ id: 'issuance', token: 'brz_p_test', expiresAt: new Date(3600000) });
});
afterEach(() => vi.unstubAllEnvs());

it('mints only for the device the agent credential belongs to', async () => {
  expect((await post()).status).toBe(201);
  expect(mocks.mint).toHaveBeenCalledWith(expect.objectContaining({ ...owner, deviceId: agent.deviceId, ownershipEpoch: 3 }));
  expect((await post(owner, 'current', 'another-agent/assist-credentials')).status).toBe(404);
  expect(mocks.mint).toHaveBeenCalledTimes(1);
});
it.each(['previous', 'pending'])('refuses a %s agent credential under the device lock', async token => {
  expect((await post(owner, token)).status).toBe(401);
  expect(mocks.lock).toHaveBeenCalled();
  expect(mocks.mint).not.toHaveBeenCalled();
});
it.each([
  { agentTokenSuspendedAt: new Date() }, { status: 'decommissioned' }, { status: 'quarantined' },
])('checks credential lifecycle changes on the locked row', async patch => {
  mocks.lock.mockResolvedValue({ ...device, ...patch });
  const response = await post();
  expect([401, 403]).toContain(response.status);
  expect(mocks.mint).not.toHaveBeenCalled();
});

it('refuses with assist_identity_off outside the rollout or with Assist disabled', async () => {
  vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'off');
  const off = await post();
  expect(off.status).toBe(403);
  expect(await off.json()).toMatchObject({ code: 'assist_identity_off' });
  vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
  mocks.settings.mockResolvedValue({ enabled: false });
  expect(await (await post()).json()).toMatchObject({ code: 'assist_identity_off' });
  expect(mocks.mint).not.toHaveBeenCalled();
});
it('refuses a principalKey that does not match its kind', async () => {
  expect((await post({ ...owner, principalKind: 'linux_uid' })).status).toBe(400);
});
function countRequestsByBucket() {
  const counts = new Map<string, number>();
  mocks.limit.mockImplementation(async (_redis, key: string, limit: number, seconds: number) => {
    expect(seconds).toBe(3600);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return { allowed: count <= limit };
  });
  return counts;
}

it('limits the seventh mint for one owner before charging the device and admits a second owner', async () => {
  const counts = countRequestsByBucket();
  const deviceKey = 'assist_mint:' + agent.deviceId;
  const ownerHash = createHash('sha256').update(owner.principalKey).digest('hex').slice(0, 32);
  for (let i = 0; i < 6; i++) expect((await post()).status).toBe(201);
  expect((await post()).status).toBe(429);
  expect(counts.get(deviceKey)).toBe(6);
  expect(counts.get(deviceKey + ':' + ownerHash)).toBe(7);
  expect((await post({ ...owner, principalKey: 'win:S-1-5-21-1002' })).status).toBe(201);
});

it.each([
  { scope: 'owner', untilResetMs: 1250, entries: undefined, expectedSeconds: '2' },
  { scope: 'device', untilResetMs: 90750, entries: undefined, expectedSeconds: '91' },
  { scope: 'owner', untilResetMs: null, entries: undefined, expectedSeconds: '3600' },
  { scope: 'device', untilResetMs: 1000, entries: ['retained-attempt'], expectedSeconds: '3600' },
])('returns the limiting $scope bucket and a Retry-After of $expectedSeconds seconds', async ({ scope, untilResetMs, expectedSeconds, entries }) => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    if (scope === 'device') mocks.limit.mockResolvedValueOnce({ allowed: true, resetAt: new Date(now + 8000) });
    mocks.limit.mockResolvedValueOnce({ allowed: false, entries, resetAt: untilResetMs === null ? undefined : new Date(now + untilResetMs) });
    const response = await post();
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ code: 'rate_limited', scope });
    expect(response.headers.get('Retry-After')).toBe(expectedSeconds);
    expect(mocks.limit.mock.lastCall?.[5]).toEqual({ refundOnReject: true });
    expect(mocks.lock).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it('fails closed before the device bucket when the owner limiter denies the request', async () => {
  mocks.limit.mockResolvedValueOnce({ allowed: false });
  expect((await post()).status).toBe(429);
  expect(mocks.limit.mock.calls.map(([, key]) => key)).toEqual([expect.stringMatching(/^assist_mint:[^:]+:[0-9a-f]{32}$/)]);
  expect(mocks.lock).not.toHaveBeenCalled();
});

it('limits the 61st mint across different owners on one device', async () => {
  const counts = countRequestsByBucket();
  for (let i = 0; i < 61; i++) {
    const response = await post({ ...owner, principalKey: 'win:S-1-5-21-' + i });
    expect(response.status).toBe(i === 60 ? 429 : 201);
  }
  expect(counts.get('assist_mint:' + agent.deviceId)).toBe(61);
  expect(mocks.mint).toHaveBeenCalledTimes(60);
});
it('revoke by issuance id leaves a newer credential for the same owner live', async () => {
  const issuanceId = randomUUID();
  const res = await post({ issuanceId, reason: 'session_ended' }, 'current', agent.agentId + '/assist-credentials/revoke');
  expect(res.status).toBe(204);
  expect(mocks.revoke).toHaveBeenCalledWith(agent.deviceId, { issuanceId, reason: 'session_ended' });
});
