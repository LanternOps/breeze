import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', () => ({
  db: { select: vi.fn(), insert: vi.fn() },
}));

vi.mock('../../db/schema', () => ({
  users: { id: 'users.id', name: 'users.name' },
  devices: { id: 'devices.id', orgId: 'devices.orgId', siteId: 'devices.siteId', hostname: 'devices.hostname', osType: 'devices.osType' },
  deviceRecoveryKeys: {
    id: 'drk.id', deviceId: 'drk.deviceId', orgId: 'drk.orgId', keyType: 'drk.keyType',
    volumeMount: 'drk.volumeMount', protectorId: 'drk.protectorId', encryptedKey: 'drk.encryptedKey',
    status: 'drk.status', escrowedAt: 'drk.escrowedAt', supersededAt: 'drk.supersededAt',
  },
  recoveryKeyAccessEvents: {
    id: 'rkae.id', keyId: 'rkae.keyId', deviceId: 'rkae.deviceId', orgId: 'rkae.orgId',
    userId: 'rkae.userId', userEmail: 'rkae.userEmail', action: 'rkae.action', createdAt: 'rkae.createdAt',
  },
}));

const { getUserPermissionsMock, writeRouteAuditMock, queueCommandMock, decryptForColumnMock, encryptFieldsMock, rateLimiterMock, getRedisMock, userIsMfaProtectedMock, requireFreshMfaStepUpMock, validateStepUpGrantMock, consumeStepUpGrantMock, getUserEpochsMock } = vi.hoisted(() => ({
  validateStepUpGrantMock: vi.fn(),
  consumeStepUpGrantMock: vi.fn(),
  getUserEpochsMock: vi.fn(),
  userIsMfaProtectedMock: vi.fn(),
  requireFreshMfaStepUpMock: vi.fn(),
  rateLimiterMock: vi.fn(),
  getRedisMock: vi.fn(),
  getUserPermissionsMock: vi.fn(),
  writeRouteAuditMock: vi.fn(),
  queueCommandMock: vi.fn(async () => ({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' })),
  decryptForColumnMock: vi.fn(() => '111111-222222-333333-444444-555555-666666-777777-888888'),
  encryptFieldsMock: vi.fn((_t: string, p: Record<string, unknown>) => ({ ...p, __encrypted: true })),
}));

vi.mock('../../services/permissions', async () => {
  const actual = await vi.importActual<any>('../../services/permissions');
  return { ...actual, getUserPermissions: getUserPermissionsMock };
});
vi.mock('../../middleware/auth', async () => {
  const actual = await vi.importActual<any>('../../middleware/auth');
  return { ...actual, requireScope: vi.fn(() => async (_c: any, next: any) => next()) };
});
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: writeRouteAuditMock }));
vi.mock('../../services/commandQueue', () => ({
  CommandTypes: { ENCRYPTION_ROTATE_KEY: 'encryption_rotate_key', ENCRYPTION_COLLECT_KEYS: 'encryption_collect_keys' },
  queueCommand: queueCommandMock,
}));
vi.mock('../../services/rate-limit', () => ({ rateLimiter: rateLimiterMock }));
vi.mock('../../services/redis', () => ({ getRedis: getRedisMock }));
vi.mock('../../services/secretCrypto', () => ({ decryptForColumn: decryptForColumnMock }));
vi.mock('../auth/helpers', () => ({
  userIsMfaProtected: userIsMfaProtectedMock,
  requireFreshMfaStepUp: requireFreshMfaStepUpMock,
}));
vi.mock('../../services/sensitiveCommandPayload', () => ({ encryptSensitivePayloadFields: encryptFieldsMock }));
vi.mock('../../services/authEpochs', () => ({ getUserEpochs: getUserEpochsMock }));
vi.mock('../../services/mfaStepUpGrant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/mfaStepUpGrant')>()),
  validateStepUpGrant: validateStepUpGrantMock,
  consumeStepUpGrant: consumeStepUpGrantMock,
}));

import { db } from '../../db';
import { PROVEN_FACTOR_CODE_RATE_LIMIT_PREFIX } from '../../middleware/provenSecondFactor';
import { recoveryKeyRevealResourceDigest } from '../../services/mfaStepUpGrant';
import {
  recoveryKeysRoutes,
  RECOVERY_KEY_REVEAL_DEVICE_LIMIT,
  RECOVERY_KEY_REVEAL_LIMIT,
  RECOVERY_KEY_REVEAL_WINDOW_SECONDS,
} from './recoveryKeys';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const DEVICE_ID = '22222222-2222-2222-2222-222222222222';
const KEY_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_KEY_ID = '44444444-4444-4444-8444-444444444444';

function buildApp(mfaOverride?: { mfa: boolean; mfa_src?: string } | null): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      accessibleOrgIds: [ORG_ID],
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      canAccessOrg: () => true,
      orgCondition: () => undefined,
      // Default: a session whose second factor was proven at sign-in. Every
      // access token carries the epochs it was authenticated under.
      token: mfaOverride === undefined
        ? { mfa: true, mfa_src: 'factor', aep: 1, mep: 2 }
        : mfaOverride && { aep: 1, mep: 2, ...mfaOverride },
      principal: { kind: 'user_session' },
    } as any);
    await next();
  });
  app.route('/security', recoveryKeysRoutes);
  return app;
}

function mockDeviceSelect(overrides: Partial<{ siteId: string | null; osType: string }> = {}) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([{
          id: DEVICE_ID,
          hostname: 'test-host',
          orgId: ORG_ID,
          siteId: overrides.siteId ?? null,
          osType: overrides.osType ?? 'windows',
        }]),
      }),
    }),
  } as any);
}

function mockKeysListSelect(keys: any[] = []) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(keys),
        }),
      }),
    }),
  } as any);
}

function mockAccessEventsSelect(events: any[] = []) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      leftJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(events),
          }),
        }),
      }),
    }),
  } as any);
}

function mockKeyLookupSelect(key: any | null) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(key ? [key] : []),
      }),
    }),
  } as any);
}

function mockInsert() {
  const values = vi.fn().mockResolvedValue(undefined);
  vi.mocked(db.insert).mockReturnValueOnce({ values } as any);
  return values;
}

const SAMPLE_KEY_ROW = {
  id: KEY_ID,
  deviceId: DEVICE_ID,
  orgId: ORG_ID,
  keyType: 'bitlocker',
  volumeMount: 'C:',
  protectorId: 'protector-1',
  encryptedKey: 'enc:blob',
  status: 'active',
  escrowedAt: new Date('2026-01-01'),
  supersededAt: null,
};

const PLAINTEXT_KEY = '111111-222222-333333-444444-555555-666666-777777-888888';

describe('recoveryKeysRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' }],
      allowedSiteIds: undefined,
    });
    getRedisMock.mockReturnValue({ fake: 'redis' });
    rateLimiterMock.mockResolvedValue({ allowed: true, remaining: 9, resetAt: new Date(Date.now() + 60_000) });
    userIsMfaProtectedMock.mockResolvedValue(true);
    requireFreshMfaStepUpMock.mockResolvedValue(null);
    validateStepUpGrantMock.mockResolvedValue(true);
    consumeStepUpGrantMock.mockResolvedValue(true);
    getUserEpochsMock.mockResolvedValue({ authEpoch: 1, mfaEpoch: 2 });
  });

  it('list returns key metadata + access history without encryptedKey or plaintext', async () => {
    mockDeviceSelect();
    mockKeysListSelect([
      { id: KEY_ID, keyType: 'bitlocker', volumeMount: 'C:', protectorId: 'protector-1', status: 'active', escrowedAt: new Date('2026-01-01'), supersededAt: null },
    ]);
    mockAccessEventsSelect([
      { id: 'evt-1', keyId: KEY_ID, userEmail: 'test@example.com', userName: 'Test User', action: 'revealed', createdAt: new Date('2026-01-02') },
    ]);
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys`, { method: 'GET' });
    expect(res.status).toBe(200);
    const body = await res.json();
    const raw = JSON.stringify(body);
    expect(raw).not.toContain('encryptedKey');
    expect(raw).not.toContain(PLAINTEXT_KEY);
    expect(body.data.device).toEqual({ id: DEVICE_ID, hostname: 'test-host', os: 'windows' });
    expect(body.data.keys).toHaveLength(1);
    expect(body.data.keys[0].id).toBe(KEY_ID);
    expect(body.data.accessHistory).toHaveLength(1);
    expect(body.data.accessHistory[0].keyId).toBe(KEY_ID);
    expect(body.data.accessHistory[0].userName).toBe('Test User');
  });

  it('reveal happy path returns decrypted key, writes ledger row + audit without plaintext', async () => {
    mockDeviceSelect();
    mockKeyLookupSelect(SAMPLE_KEY_ROW);
    const insertValues = mockInsert();
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/${KEY_ID}/reveal`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.recoveryKey).toBe(PLAINTEXT_KEY);

    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', userEmail: 'test@example.com', keyId: KEY_ID })
    );

    expect(writeRouteAuditMock).toHaveBeenCalledTimes(1);
    const auditArg = writeRouteAuditMock.mock.calls[0]![1] as any;
    expect(auditArg.action).toBe('device.recovery_key.reveal');
    expect(JSON.stringify(auditArg.details)).not.toContain(PLAINTEXT_KEY);
  });

  it('reveal is rate limited per user and checks the limit before decrypting', async () => {
    mockDeviceSelect();
    mockKeyLookupSelect(SAMPLE_KEY_ROW);
    mockInsert();
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/${KEY_ID}/reveal`, { method: 'POST' });
    expect(res.status).toBe(200);
    const userCall = rateLimiterMock.mock.calls.findIndex((call) => call[1] === 'recovery-key-reveal:user:user-1');
    expect(userCall).toBeGreaterThanOrEqual(0);
    const [redisArg, key, limit, windowSeconds] = rateLimiterMock.mock.calls[userCall]!;
    expect(redisArg).toEqual({ fake: 'redis' });
    expect(key).toBe('recovery-key-reveal:user:user-1');
    expect(limit).toBe(RECOVERY_KEY_REVEAL_LIMIT);
    expect(windowSeconds).toBe(RECOVERY_KEY_REVEAL_WINDOW_SECONDS);
    expect(rateLimiterMock.mock.invocationCallOrder[userCall]!).toBeLessThan(decryptForColumnMock.mock.invocationCallOrder[0]!);
  });

  it('reveal is also rate limited per device, before decrypting', async () => {
    mockDeviceSelect();
    mockKeyLookupSelect(SAMPLE_KEY_ROW);
    mockInsert();
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/${KEY_ID}/reveal`, { method: 'POST' });
    expect(res.status).toBe(200);
    const deviceCall = rateLimiterMock.mock.calls.findIndex((call) => call[1] === `recovery-key-reveal:device:${DEVICE_ID}`);
    expect(deviceCall).toBeGreaterThanOrEqual(0);
    const [, , limit, windowSeconds] = rateLimiterMock.mock.calls[deviceCall]!;
    expect(limit).toBe(RECOVERY_KEY_REVEAL_DEVICE_LIMIT);
    expect(windowSeconds).toBe(RECOVERY_KEY_REVEAL_WINDOW_SECONDS);
    expect(rateLimiterMock.mock.invocationCallOrder[deviceCall]!).toBeLessThan(decryptForColumnMock.mock.invocationCallOrder[0]!);
  });

  it('the per-device limit and audit use the stored device id, whatever the letter case of the request path', async () => {
    const lettered = 'abcdef12-3456-4abc-8def-abcdef123456';
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: lettered, hostname: 'test-host', orgId: ORG_ID, siteId: null, osType: 'windows' }]),
        }),
      }),
    } as any);
    mockKeyLookupSelect({ ...SAMPLE_KEY_ROW, deviceId: lettered });
    mockInsert();
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${lettered.toUpperCase()}/recovery-keys/${KEY_ID}/reveal`, { method: 'POST' });
    expect(res.status).toBe(200);
    const deviceKeys = rateLimiterMock.mock.calls
      .map((call) => String(call[1]))
      .filter((key) => key.startsWith('recovery-key-reveal:device:'));
    expect(deviceKeys).toEqual([`recovery-key-reveal:device:${lettered}`]);
    const auditArg = writeRouteAuditMock.mock.calls.at(-1)![1] as any;
    expect(auditArg.resourceId).toBe(lettered);
  });

  it('a reveal of a key the device does not hold spends no per-device slot', async () => {
    mockDeviceSelect();
    mockKeyLookupSelect(null);
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/${OTHER_KEY_ID}/reveal`, { method: 'POST' });
    expect(res.status).toBe(404);
    expect(rateLimiterMock.mock.calls.some((call) => String(call[1]).startsWith('recovery-key-reveal:device:'))).toBe(false);
  });

  it('reveal over the per-device limit returns 429 and never decrypts', async () => {
    rateLimiterMock.mockImplementation(async (_redis: unknown, key: string) => ({
      allowed: !key.startsWith('recovery-key-reveal:device:'),
      remaining: 0,
      resetAt: new Date(Date.now() + 120_000),
    }));
    mockDeviceSelect();
    mockKeyLookupSelect(SAMPLE_KEY_ROW);
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/${KEY_ID}/reveal`, { method: 'POST' });
    expect(res.status).toBe(429);
    expect(decryptForColumnMock).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    const auditArg = writeRouteAuditMock.mock.calls[0]![1] as any;
    expect(auditArg).toMatchObject({ result: 'denied', details: { keyId: KEY_ID, reason: 'device_rate_limited' } });
  });

  describe('second factor', () => {
    const revealUrl = `/security/encryption/devices/${DEVICE_ID}/recovery-keys/${KEY_ID}/reveal`;

    it('refuses a session admitted by tenant policy alone when the user has no factor enrolled', async () => {
      userIsMfaProtectedMock.mockResolvedValue(false);
      mockDeviceSelect();
      const app = buildApp({ mfa: true, mfa_src: 'policy' });

      const res = await app.request(revealUrl, { method: 'POST' });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('MFA_FACTOR_ENROLLMENT_REQUIRED');
      expect(typeof body.error).toBe('string');
      expect(body.error.length).toBeGreaterThan(20);
      expect(decryptForColumnMock).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(requireFreshMfaStepUpMock).not.toHaveBeenCalled();
    });

    it('refuses a token that carries no factor source (read as policy admission)', async () => {
      userIsMfaProtectedMock.mockResolvedValue(false);
      mockDeviceSelect();
      const app = buildApp({ mfa: true });

      const res = await app.request(revealUrl, { method: 'POST' });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_FACTOR_ENROLLMENT_REQUIRED');
      expect(decryptForColumnMock).not.toHaveBeenCalled();
    });

    it('asks a policy-admitted session for a code when the user holds a factor', async () => {
      mockDeviceSelect();
      const app = buildApp({ mfa: true, mfa_src: 'policy' });

      const res = await app.request(revealUrl, { method: 'POST' });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_STEP_UP_REQUIRED');
      expect(decryptForColumnMock).not.toHaveBeenCalled();
      expect(requireFreshMfaStepUpMock).not.toHaveBeenCalled();
    });

    it('refuses an identity-provider-asserted session without a fresh code', async () => {
      mockDeviceSelect();
      const app = buildApp({ mfa: true, mfa_src: 'idp' });

      const res = await app.request(revealUrl, { method: 'POST' });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_STEP_UP_REQUIRED');
      expect(decryptForColumnMock).not.toHaveBeenCalled();
    });

    it('reveals for a policy-admitted session that sends a fresh authenticator code', async () => {
      mockDeviceSelect();
      mockKeyLookupSelect(SAMPLE_KEY_ROW);
      mockInsert();
      const app = buildApp({ mfa: true, mfa_src: 'policy' });

      const res = await app.request(revealUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reauthMfaCode: '123456' }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).data.recoveryKey).toBe(PLAINTEXT_KEY);
      expect(requireFreshMfaStepUpMock).toHaveBeenCalledTimes(1);
      const [, userId, code, keyPrefix] = requireFreshMfaStepUpMock.mock.calls[0]!;
      expect(userId).toBe('user-1');
      expect(code).toBe('123456');
      // One attempt budget per user across every door behind this gate.
      expect(keyPrefix).toBe(PROVEN_FACTOR_CODE_RATE_LIMIT_PREFIX);
    });

    it('refuses when the code check rejects the code, and never decrypts', async () => {
      mockDeviceSelect();
      requireFreshMfaStepUpMock.mockImplementation(async (c: any) => c.json({ error: 'Invalid credentials', code: 'invalid_credentials' }, 400));
      const app = buildApp({ mfa: true, mfa_src: 'policy' });

      const res = await app.request(revealUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reauthMfaCode: '000000' }),
      });
      expect(res.status).toBe(400);
      expect(decryptForColumnMock).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('refuses a code from a user with no factor enrolled with the enrollment message', async () => {
      userIsMfaProtectedMock.mockResolvedValue(false);
      mockDeviceSelect();
      const app = buildApp({ mfa: true, mfa_src: 'policy' });

      const res = await app.request(revealUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reauthMfaCode: '123456' }),
      });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_FACTOR_ENROLLMENT_REQUIRED');
      expect(requireFreshMfaStepUpMock).not.toHaveBeenCalled();
      expect(decryptForColumnMock).not.toHaveBeenCalled();
    });

    it('refuses a non-interactive principal even with a factor-sourced token', async () => {
      const app = new Hono();
      app.use('*', async (c, next) => {
        c.set('auth', {
          scope: 'organization', orgId: ORG_ID, partnerId: null, accessibleOrgIds: [ORG_ID],
          user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
          canAccessOrg: () => true, orgCondition: () => undefined,
          token: { mfa: true, mfa_src: 'factor' },
          principal: { kind: 'api_key' },
        } as any);
        await next();
      });
      app.route('/security', recoveryKeysRoutes);
      mockDeviceSelect();

      const res = await app.request(revealUrl, { method: 'POST' });
      expect(res.status).toBe(403);
      expect(decryptForColumnMock).not.toHaveBeenCalled();
    });

    it('checks the second factor before spending the reveal rate-limit budget', async () => {
      userIsMfaProtectedMock.mockResolvedValue(false);
      mockDeviceSelect();
      const app = buildApp({ mfa: true, mfa_src: 'policy' });

      const res = await app.request(revealUrl, { method: 'POST' });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_FACTOR_ENROLLMENT_REQUIRED');
      expect(rateLimiterMock).not.toHaveBeenCalled();
    });

    it('checks device access before a code is spent', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
      } as any);
      const app = buildApp({ mfa: true, mfa_src: 'policy' });

      const res = await app.request(revealUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reauthMfaCode: '123456' }),
      });
      expect(res.status).toBe(404);
      expect(requireFreshMfaStepUpMock).not.toHaveBeenCalled();
    });

    it('names the action and the exact key in the step-up request', async () => {
      mockDeviceSelect();
      const app = buildApp({ mfa: true, mfa_src: 'idp' });

      const res = await app.request(revealUrl, { method: 'POST' });
      expect(res.status).toBe(403);
      expect((await res.json()).stepUp).toEqual({ operation: 'recovery_key_reveal', resource: { deviceId: DEVICE_ID, keyId: KEY_ID } });
    });

    it('reveals with a step-up grant bound to this key, spending it after the limits and before decrypting', async () => {
      mockDeviceSelect();
      mockKeyLookupSelect(SAMPLE_KEY_ROW);
      mockInsert();
      const app = buildApp({ mfa: true, mfa_src: 'idp', sid: 'sid-1' } as any);
      const grant = '55555555-5555-4555-8555-555555555555';

      const res = await app.request(revealUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secondFactorGrant: grant }),
      });
      expect(res.status).toBe(200);
      const binding = {
        userId: 'user-1', operation: 'recovery_key_reveal', authEpoch: 1, mfaEpoch: 2, sid: 'sid-1',
        resourceDigest: recoveryKeyRevealResourceDigest({ deviceId: DEVICE_ID, keyId: KEY_ID }),
      };
      expect(consumeStepUpGrantMock).toHaveBeenCalledWith(grant, binding);
      const deviceLimit = rateLimiterMock.mock.calls.findIndex((call) => String(call[1]).startsWith('recovery-key-reveal:device:'));
      expect(rateLimiterMock.mock.invocationCallOrder[deviceLimit]!).toBeLessThan(consumeStepUpGrantMock.mock.invocationCallOrder[0]!);
      expect(consumeStepUpGrantMock.mock.invocationCallOrder[0]!).toBeLessThan(decryptForColumnMock.mock.invocationCallOrder[0]!);
    });

    it('keeps the grant unspent when the key is not found, and never decrypts when it cannot be spent', async () => {
      mockDeviceSelect();
      mockKeyLookupSelect(null);
      const app = buildApp({ mfa: true, mfa_src: 'idp', sid: 'sid-1' } as any);
      const body = JSON.stringify({ secondFactorGrant: '55555555-5555-4555-8555-555555555555' });
      const headers = { 'Content-Type': 'application/json' };

      expect((await app.request(revealUrl, { method: 'POST', headers, body })).status).toBe(404);
      expect(consumeStepUpGrantMock).not.toHaveBeenCalled();

      consumeStepUpGrantMock.mockResolvedValue(false);
      mockDeviceSelect();
      mockKeyLookupSelect(SAMPLE_KEY_ROW);
      const res = await app.request(revealUrl, { method: 'POST', headers, body });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_STEP_UP_REQUIRED');
      expect(decryptForColumnMock).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  it('reveal over the limit returns 429 with Retry-After, never decrypts, and writes a denied audit event', async () => {
    rateLimiterMock.mockResolvedValue({ allowed: false, remaining: 0, resetAt: new Date(Date.now() + 120_000) });
    mockDeviceSelect();
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/${KEY_ID}/reveal`, { method: 'POST' });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(JSON.stringify(await res.json())).not.toContain(PLAINTEXT_KEY);
    expect(decryptForColumnMock).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();

    expect(writeRouteAuditMock).toHaveBeenCalledTimes(1);
    const auditArg = writeRouteAuditMock.mock.calls[0]![1] as any;
    expect(auditArg).toMatchObject({
      orgId: ORG_ID,
      action: 'device.recovery_key.reveal',
      resourceType: 'device',
      resourceId: DEVICE_ID,
      result: 'denied',
    });
    expect(auditArg.details).toMatchObject({ keyId: KEY_ID, reason: 'rate_limited' });
  });

  it('reveal returns 503 and never decrypts when the rate limiter backend is unavailable', async () => {
    getRedisMock.mockReturnValue(null);
    mockDeviceSelect();
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/${KEY_ID}/reveal`, { method: 'POST' });
    expect(res.status).toBe(503);
    expect(decryptForColumnMock).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('reveal refuses without a fresh MFA-satisfied session', async () => {
    const app = buildApp({ mfa: false });

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/${KEY_ID}/reveal`, { method: 'POST' });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('MFA_REQUIRED');
    expect(db.select).not.toHaveBeenCalled();
  });

  it('reveal returns 404 when key id not found for device', async () => {
    mockDeviceSelect();
    mockKeyLookupSelect(null);
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/${OTHER_KEY_ID}/reveal`, { method: 'POST' });
    expect(res.status).toBe(404);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('site-scope denial returns 403 for list', async () => {
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'read' }],
      allowedSiteIds: ['other-site'],
    });
    mockDeviceSelect({ siteId: 'site-1' });
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys`, { method: 'GET' });
    expect(res.status).toBe(403);
  });

  it('site-scope denial returns 403 for reveal', async () => {
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'read' }],
      allowedSiteIds: ['other-site'],
    });
    mockDeviceSelect({ siteId: 'site-1' });
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/${KEY_ID}/reveal`, { method: 'POST' });
    expect(res.status).toBe(403);
  });

  function mockEscrowedVolumes(mounts: string[]) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(mounts.map((volumeMount) => ({ volumeMount }))),
      }),
    } as any);
  }

  async function rotate(body: Record<string, unknown>) {
    return buildApp().request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/rotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('rotate windows with exactly one escrowed volume defaults to it and queues command', async () => {
    mockDeviceSelect({ osType: 'windows' });
    mockEscrowedVolumes(['C:']);
    const res = await rotate({});
    expect(res.status).toBe(202);
    expect(queueCommandMock).toHaveBeenCalledWith(DEVICE_ID, 'encryption_rotate_key', { volumeMount: 'C:' }, 'user-1');
    const auditArg = writeRouteAuditMock.mock.calls[0]![1] as any;
    expect(auditArg.action).toBe('device.recovery_key.rotate');
    expect(auditArg.details.volumeMount).toBe('C:');
  });

  it('rotate windows honors an explicit data volume', async () => {
    mockDeviceSelect({ osType: 'windows' });
    const res = await rotate({ volumeMount: 'D:' });
    expect(res.status).toBe(202);
    expect(queueCommandMock).toHaveBeenCalledWith(DEVICE_ID, 'encryption_rotate_key', { volumeMount: 'D:' }, 'user-1');
    expect((writeRouteAuditMock.mock.calls[0]![1] as any).details.volumeMount).toBe('D:');
  });

  it('rotate windows without a volume is a 400 when several volumes are escrowed', async () => {
    mockDeviceSelect({ osType: 'windows' });
    mockEscrowedVolumes(['C:', 'D:']);
    const res = await rotate({});
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/volumeMount/);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('rotate windows without a volume is a 400 when no volume is escrowed', async () => {
    mockDeviceSelect({ osType: 'windows' });
    mockEscrowedVolumes([]);
    const res = await rotate({});
    expect(res.status).toBe(400);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('rotate macos without credentials returns 400 and does not queue', async () => {
    mockDeviceSelect({ osType: 'macos' });
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/rotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('rotate macos with credentials encrypts payload and audit omits password', async () => {
    mockDeviceSelect({ osType: 'macos' });
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/rotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'hunter2' }),
    });
    expect(res.status).toBe(202);
    expect(encryptFieldsMock).toHaveBeenCalledWith('encryption_rotate_key', expect.objectContaining({ username: 'admin', password: 'hunter2' }));
    const queuedPayload = (queueCommandMock.mock.calls[0] as any[])[2];
    expect(queuedPayload).toEqual(expect.objectContaining({ __encrypted: true }));

    const auditArg = writeRouteAuditMock.mock.calls[0]![1] as any;
    expect(JSON.stringify(auditArg.details)).not.toContain('hunter2');
  });

  it('rotate linux returns 400 unsupported', async () => {
    mockDeviceSelect({ osType: 'linux' });
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/rotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('collect queues encryption_collect_keys and returns 202', async () => {
    mockDeviceSelect();
    const app = buildApp();

    const res = await app.request(`/security/encryption/devices/${DEVICE_ID}/recovery-keys/collect`, { method: 'POST' });
    expect(res.status).toBe(202);
    expect(queueCommandMock).toHaveBeenCalledWith(DEVICE_ID, 'encryption_collect_keys', {}, 'user-1');
    const body = await res.json();
    expect(body.data.status).toBe('queued');
    expect(body.data.commandId).toBe('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  });
});
