import { describe, it, expect, beforeEach, vi } from 'vitest';

// --- Mocks must be declared before importing the unit under test ---
// vi.mock factories are hoisted above module-scope consts, so the shared mock
// references are declared via vi.hoisted (which is also hoisted) and reused here.
const { selectLimit, db, getRedis, rateLimiter, consumeMFAToken, decryptMfaTotpSecret, getEffectiveMfaPolicy } = vi.hoisted(() => {
  const selectLimit = vi.fn();
  const db = {
    // db.select(...).from(...).where(...).limit(...) chain returning the mocked user row.
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: selectLimit,
        })),
      })),
    })),
  };
  return {
    selectLimit,
    db,
    getRedis: vi.fn(),
    rateLimiter: vi.fn(),
    consumeMFAToken: vi.fn(),
    decryptMfaTotpSecret: vi.fn(),
    getEffectiveMfaPolicy: vi.fn(),
  };
});

vi.mock('../../db', () => ({
  db,
  // Passthrough, matching production's real withSystemDbAccessContext when it
  // is nested inside an existing context. NOT `undefined`: runWithSystemDbAccess
  // now THROWS rather than silently running the probe contextless, because that
  // fallback degraded a security read into a zero-row read whose answer is the
  // permissive one (see the helper's doc comment).
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../db/schema', () => ({
  users: { id: 'id', mfaEnabled: 'mfa_enabled', mfaSecret: 'mfa_secret', mfaMethod: 'mfa_method' },
  partnerUsers: {},
  organizationUsers: {},
  organizations: {},
}));

vi.mock('../../services', () => ({
  verifyToken: vi.fn(),
  isUserTokenRevoked: vi.fn(),
  revokeRefreshTokenJti: vi.fn(),
  getTrustedClientIp: vi.fn(() => 'unknown'),
  getRedis,
  rateLimiter,
  verifyPassword: vi.fn(),
}));

vi.mock('../../services/mfa', () => ({
  consumeMFAToken,
}));

vi.mock('../../services/mfaSecretCrypto', () => ({
  decryptMfaTotpSecret,
  decryptMfaTotpSecretForMigration: vi.fn(),
  encryptMfaTotpSecret: vi.fn(),
}));

vi.mock('../../services/auditService', () => ({ createAuditLogAsync: vi.fn() }));
vi.mock('../../services/anomalyMetrics', () => ({ recordFailedLogin: vi.fn() }));
vi.mock('../../services/corsOrigins', () => ({
  DEFAULT_ALLOWED_ORIGINS: [],
  shouldIncludeDefaultOrigins: vi.fn(() => false),
}));
vi.mock('../../services/tenantStatus', () => ({ assertActiveTenantContext: vi.fn() }));
vi.mock('../../services/mfaPolicy', () => ({ getEffectiveMfaPolicy }));

import { requireFreshMfaStepUp } from './helpers';

// Minimal Hono Context stub: only c.json is exercised by the helper.
function makeContext(auth: Record<string, unknown> = {
  scope: 'organization',
  user: { id: USER_ID },
  orgId: 'org-1',
  partnerId: null,
}) {
  const json = vi.fn((body: unknown, status?: number) => ({ __body: body, __status: status ?? 200 }));
  return { json, get: vi.fn(() => auth) } as any;
}

const USER_ID = 'user-123';

function mockUserRow(row: Record<string, unknown> | undefined) {
  selectLimit.mockResolvedValue(row ? [row] : []);
}

describe('requireFreshMfaStepUp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default happy-path wiring; individual tests override as needed.
    getRedis.mockReturnValue({} as any);
    rateLimiter.mockResolvedValue({ allowed: true, resetAt: new Date(Date.now() + 60_000) });
    mockUserRow({ mfaEnabled: true, mfaSecret: 'enc-secret', mfaMethod: 'totp' });
    decryptMfaTotpSecret.mockReturnValue('PLAINTEXT-SECRET');
    consumeMFAToken.mockResolvedValue(true);
    getEffectiveMfaPolicy.mockResolvedValue({
      required: true,
      allowedMethods: { totp: true, sms: true, passkey: true },
      pendingEnrollment: null,
      source: { roleForceMfa: true, settingsRequireMfa: false, killSwitchOff: false, graceWindow: 'none' as const },
    });
  });

  it('returns null for a valid TOTP code', async () => {
    const c = makeContext();
    const result = await requireFreshMfaStepUp(c, USER_ID, '123456');
    expect(result).toBeNull();
    expect(consumeMFAToken).toHaveBeenCalledWith('PLAINTEXT-SECRET', '123456', USER_ID);
    expect(c.json).not.toHaveBeenCalled();
  });

  it('returns 401 for an invalid TOTP code', async () => {
    consumeMFAToken.mockResolvedValue(false);
    const c = makeContext();
    const result = await requireFreshMfaStepUp(c, USER_ID, '000000');
    expect(c.json).toHaveBeenCalledWith(
      { error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' },
      401,
    );
    expect(result).toEqual({
      __body: { error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' },
      __status: 401,
    });
  });

  it('returns the caller-chosen rejection status for an invalid code', async () => {
    consumeMFAToken.mockResolvedValue(false);
    const c = makeContext();
    await requireFreshMfaStepUp(c, USER_ID, '000000', 'auth:mfa-stepup', { rejectionStatus: 400 });
    expect(c.json).toHaveBeenCalledWith(
      { error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' },
      400,
    );
  });

  it.each([
    {
      scope: 'organization',
      user: { id: USER_ID },
      orgId: 'org-1',
      partnerId: null,
    },
    {
      scope: 'partner',
      user: { id: USER_ID },
      orgId: null,
      partnerId: 'partner-1',
    },
  ])('returns 403 before factor lookup when $scope policy prohibits TOTP', async (auth) => {
    getEffectiveMfaPolicy.mockResolvedValue({
      required: true,
      allowedMethods: { totp: false, sms: true, passkey: true },
      pendingEnrollment: null,
      source: { roleForceMfa: false, settingsRequireMfa: true, killSwitchOff: false, graceWindow: 'none' as const },
    });
    const c = makeContext(auth);

    const result = await requireFreshMfaStepUp(c, USER_ID, '123456');

    expect(result).toEqual({
      __body: {
        error: 'This MFA method is not permitted',
        message: 'This MFA method is not permitted',
        code: 'mfa_method_not_permitted',
      },
      __status: 403,
    });
    expect(db.select).not.toHaveBeenCalled();
    expect(consumeMFAToken).not.toHaveBeenCalled();
  });

  it('preserves system-scope TOTP because platform policy allows every method', async () => {
    const c = makeContext({
      scope: 'system',
      user: { id: USER_ID },
      orgId: null,
      partnerId: null,
    });

    await expect(requireFreshMfaStepUp(c, USER_ID, '123456')).resolves.toBeNull();
    expect(consumeMFAToken).toHaveBeenCalled();
  });

  it('returns 401 when MFA is disabled', async () => {
    mockUserRow({ mfaEnabled: false, mfaSecret: 'enc-secret', mfaMethod: 'totp' });
    const c = makeContext();
    await requireFreshMfaStepUp(c, USER_ID, '123456');
    expect(c.json).toHaveBeenCalledWith(
      { error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' },
      401,
    );
    expect(consumeMFAToken).not.toHaveBeenCalled();
  });

  it('returns 401 when the MFA method is sms', async () => {
    mockUserRow({ mfaEnabled: true, mfaSecret: 'enc-secret', mfaMethod: 'sms' });
    const c = makeContext();
    await requireFreshMfaStepUp(c, USER_ID, '123456');
    expect(c.json).toHaveBeenCalledWith(
      { error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' },
      401,
    );
    expect(consumeMFAToken).not.toHaveBeenCalled();
  });

  // #10650: a passkey primary WITH a secret is the authenticator-app backup and
  // is accepted (helpers.totpFactor.test.ts). Without one there is no TOTP.
  it('returns 401 when the MFA method is passkey and no authenticator app is enrolled', async () => {
    mockUserRow({ mfaEnabled: true, mfaSecret: null, mfaMethod: 'passkey' });
    const c = makeContext();
    await requireFreshMfaStepUp(c, USER_ID, '123456');
    expect(c.json).toHaveBeenCalledWith(
      { error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' },
      401,
    );
    expect(consumeMFAToken).not.toHaveBeenCalled();
  });

  it('returns 401 when no MFA secret is stored', async () => {
    mockUserRow({ mfaEnabled: true, mfaSecret: null, mfaMethod: 'totp' });
    const c = makeContext();
    await requireFreshMfaStepUp(c, USER_ID, '123456');
    expect(c.json).toHaveBeenCalledWith(
      { error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' },
      401,
    );
    expect(consumeMFAToken).not.toHaveBeenCalled();
  });

  it('returns 401 when the stored secret cannot be decrypted', async () => {
    decryptMfaTotpSecret.mockReturnValue(null);
    const c = makeContext();
    await requireFreshMfaStepUp(c, USER_ID, '123456');
    expect(c.json).toHaveBeenCalledWith(
      { error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' },
      401,
    );
    expect(consumeMFAToken).not.toHaveBeenCalled();
  });

  it('returns 401 when the user does not exist', async () => {
    mockUserRow(undefined);
    const c = makeContext();
    await requireFreshMfaStepUp(c, USER_ID, '123456');
    expect(c.json).toHaveBeenCalledWith(
      { error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' },
      401,
    );
  });

  it('returns 429 when rate-limited', async () => {
    rateLimiter.mockResolvedValue({ allowed: false, resetAt: new Date(Date.now() + 120_000) });
    const c = makeContext();
    const result = await requireFreshMfaStepUp(c, USER_ID, '123456');
    expect(c.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Too many attempts. Please try again later.' }),
      429,
    );
    expect((result as any).__status).toBe(429);
    expect(consumeMFAToken).not.toHaveBeenCalled();
  });

  it('returns 503 when redis is unavailable', async () => {
    getRedis.mockReturnValue(null);
    const c = makeContext();
    await requireFreshMfaStepUp(c, USER_ID, '123456');
    // #4746: `message` mirrors `error` on both non-rejection bodies, because
    // the web profile form reads `data.message` only.
    expect(c.json).toHaveBeenCalledWith(
      { error: 'Service temporarily unavailable', message: 'Service temporarily unavailable', code: 'mfa_check_unavailable' },
      503,
    );
    expect(rateLimiter).not.toHaveBeenCalled();
  });

  it('uses the provided keyPrefix when building the rate-limit key', async () => {
    const c = makeContext();
    await requireFreshMfaStepUp(c, USER_ID, '123456', 'approval:reauth-mfa');
    expect(rateLimiter).toHaveBeenCalledWith(expect.anything(), `approval:reauth-mfa:${USER_ID}`, 5, 5 * 60);
  });
});
