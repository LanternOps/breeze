import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { authRoutes } from './auth';

const {
  dbState,
  redisMock,
  passkeyMocks,
  authState,
} = vi.hoisted(() => {
  const makeSelectChain = (rows: unknown[]) => {
    const chain: any = {
      from: vi.fn(() => chain),
      leftJoin: vi.fn(() => chain),
      innerJoin: vi.fn(() => chain),
      where: vi.fn(() => chain),
      orderBy: vi.fn(() => chain),
      limit: vi.fn(() => Promise.resolve(rows)),
    };
    return chain;
  };

  return {
    dbState: {
      selectQueue: [] as unknown[][],
      updateSets: [] as Record<string, unknown>[],
      insertReturning: [{ id: 'passkey-credential-1' }] as unknown[],
      updateReturningQueue: [] as unknown[][],
      makeSelectChain,
    },
    redisMock: {
      setex: vi.fn(),
      get: vi.fn(),
      del: vi.fn(),
    },
    passkeyMocks: {
      generatePasskeyRegistrationOptions: vi.fn(),
      verifyPasskeyRegistration: vi.fn(),
      registrationInfoToPasskeyFields: vi.fn(),
      generatePasskeyAuthenticationOptions: vi.fn(),
      verifyPasskeyAuthentication: vi.fn(),
      authenticationInfoToPasskeyUpdateFields: vi.fn(),
    },
    authState: {
      requireAuthorizationHeader: true,
      mfaSatisfied: true,
    },
  };
});

vi.mock('../services', () => {
  const createTokenPair = vi.fn().mockResolvedValue({
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    refreshJti: 'refresh-jti',
    expiresInSeconds: 900,
  });
  const mintRefreshTokenFamily = vi.fn().mockResolvedValue('family-passkey');
  const bindRefreshJtiToFamily = vi.fn().mockResolvedValue(undefined);
  const getUserEpochs = vi.fn().mockResolvedValue({ authEpoch: 1, mfaEpoch: 1 });
  const issueLegacy = vi.fn(async (identity: any) => {
    const familyId = identity.legacyFamilyId ?? await mintRefreshTokenFamily(identity.userId);
    const epochs = await getUserEpochs(identity.userId);
    const tokens = await createTokenPair({
      sub: identity.userId,
      email: identity.email,
      roleId: identity.roleId,
      orgId: identity.orgId,
      partnerId: identity.partnerId,
      scope: identity.scope,
      mfa: identity.mfa,
      mfa_src: identity.mfaSrc,
      aep: epochs.authEpoch,
      mep: epochs.mfaEpoch,
      mdid: identity.mobileDeviceId,
    }, { refreshFam: familyId });
    await bindRefreshJtiToFamily(tokens.refreshJti, familyId);
    return { ...tokens, familyId };
  });
  const runFactorWrite = async (input: any) => {
    const tx: any = {
      select: vi.fn(() => dbState.makeSelectChain(dbState.selectQueue.shift() ?? [])),
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          returning: vi.fn(() => Promise.resolve(dbState.insertReturning)),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((values: Record<string, unknown>) => {
          dbState.updateSets.push(values);
          const whereResult: any = Promise.resolve(undefined);
          whereResult.returning = vi.fn(() => Promise.resolve([{
            id: 'user-123',
            mfaEnabled: values.mfaEnabled ?? true,
            mfaMethod: 'mfaMethod' in values ? values.mfaMethod : 'totp',
          }]));
          return { where: vi.fn(() => whereResult) };
        }),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => {
          const result: any = Promise.resolve(undefined);
          result.returning = vi.fn(() => Promise.resolve([{ id: 'credential-1' }]));
          return result;
        }),
      })),
    };
    const value = await input.persistFactor(tx, input.recoveryCodeHashes ?? []);
    return {
      value,
      recoveryCodes: [...(input.recoveryCodes ?? [])],
      issued: {
        accessToken: 'replacement-access-token',
        refreshToken: 'replacement-refresh-token',
        refreshJti: 'replacement-jti',
        expiresInSeconds: 900,
        familyId: 'replacement-family',
        transitionId: 'transition-1',
        generation: 1,
      },
      mfaEpoch: 2,
      cleanup: { redisOk: true, permissionCacheOk: true, oauthOk: true, remoteSessionsTerminated: 0 },
    };
  };
  class AuthBindingRotationRequiredError extends Error {
    status = 428;
    constructor(readonly replacement: unknown) { super('rotation required'); }
  }
  class AuthBindingUnavailableError extends Error {}
  class AuthIssuanceConflictError extends Error {}
  class AuthIssuanceCapabilityError extends Error {}
  return {
  hashPassword: vi.fn().mockResolvedValue('$argon2id$hashed'),
  verifyPassword: vi.fn().mockResolvedValue(true),
  isPasswordStrong: vi.fn().mockReturnValue({ valid: true, errors: [] }),
  createTokenPair,
  verifyToken: vi.fn(),
  generateMFASecret: vi.fn(),
  generateOTPAuthURL: vi.fn(),
  generateQRCode: vi.fn(),
  generateRecoveryCodes: vi.fn(() => ['CODE-0001', 'CODE-0002']),
  createSession: vi.fn(),
  invalidateSession: vi.fn(),
  invalidateAllUserSessions: vi.fn(),
  isUserTokenRevoked: vi.fn().mockResolvedValue(false),
  revokeAllUserTokens: vi.fn().mockResolvedValue(undefined),
  lookupRefreshTokenJti: vi.fn(async (_jti: string) => 'clean' as const),
  revokeRefreshTokenJti: vi.fn().mockResolvedValue(true),
  markRefreshTokenJtiRotated: vi.fn().mockResolvedValue(undefined),
  wasRefreshTokenJtiRecentlyRotated: vi.fn().mockResolvedValue(false),
  rememberJtiFamily: vi.fn().mockResolvedValue(undefined),
  getFamilyForJti: vi.fn().mockResolvedValue(null),
  revokeFamily: vi.fn().mockResolvedValue({ redis: 'confirmed', database: 'confirmed' }),
  isFamilyRevoked: vi.fn().mockResolvedValue(false),
  touchFamilyLastUsed: vi.fn().mockResolvedValue(undefined),
  mintRefreshTokenFamily,
  bindRefreshJtiToFamily,
  getUserEpochs,
  rateLimiter: vi.fn().mockResolvedValue({ allowed: true, remaining: 4, resetAt: new Date() }),
  loginLimiter: { limit: 5, windowSeconds: 300 },
  forgotPasswordLimiter: { limit: 3, windowSeconds: 3600 },
  mfaLimiter: { limit: 5, windowSeconds: 300 },
  reserveAccountAttempt: vi.fn().mockResolvedValue({ allowed: true, count: 1, reachesLimit: false }),
  releaseAccountAttempt: vi.fn().mockResolvedValue(undefined),
  clearAccountFailures: vi.fn().mockResolvedValue(undefined),
  ACCOUNT_LOCKOUT_MAX: 5,
  ACCOUNT_LOCKOUT_WINDOW_SECONDS: 15 * 60,
  getAccountLockoutMax: vi.fn(() => 5),
  getAccountLockoutWindowSeconds: vi.fn(() => 15 * 60),
  getTrustedClientIp: vi.fn(() => '127.0.0.1'),
  getRedis: vi.fn(() => redisMock),
  beginAuthIssuance: vi.fn(async () => ({ transitionId: 'transition-1', generation: 1 })),
  finishAuthIssuance: vi.fn(async (_capability: unknown, callback: (tx: unknown) => Promise<unknown>) => callback({
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(async () => [{ id: 'user-1' }]),
        })),
      })),
    })),
  })),
  cancelAuthIssuance: vi.fn(async () => undefined),
  assertAuthIssuanceCapability: vi.fn(async () => undefined),
  AuthBindingRotationRequiredError,
  AuthBindingUnavailableError,
  AuthIssuanceConflictError,
  AuthIssuanceCapabilityError,
  issueUserSession: vi.fn(async (identity: any) => ({
    ...await issueLegacy(identity),
    transitionId: 'transition-1',
    generation: 1,
  })),
  // All three session-replacing factor writes share one body: run the caller's
  // `persistFactor` against a queue-backed transaction stub and hand back a
  // replacement session. They differ only in whether a recovery-code pair rides
  // along — a REMOVAL (#4934 /mfa/disable, #5038 passkey delete) and a
  // SECONDARY ADDITION (#5038 passkey register on a protected account) install
  // none, so the real service omits those fields from the input type entirely
  // and the mock must default them rather than read `input.recoveryCodeHashes`
  // off an object that never carries it.
  completeInitialMfaEnrollment: vi.fn(async (input: any) => runFactorWrite(input)),
  completeMfaFactorRemoval: vi.fn(async (input: any) => runFactorWrite(input)),
  completeAdditionalMfaFactorEnrollment: vi.fn(async (input: any) => runFactorWrite(input)),
  issueUserSessionLegacyDuringTransition: issueLegacy,
  bindIssuedUserSession: vi.fn(async () => undefined),
  authBrowserTransitionsEnforced: vi.fn(() => process.env.AUTH_BROWSER_TRANSITIONS_ENFORCED === 'true'),
  recordAuthTransitionLegacyIssuer: vi.fn(),
  ...passkeyMocks,
  };
});

vi.mock('../services/passkeys', () => ({
  PasskeyChallengeError: class PasskeyChallengeError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'PasskeyChallengeError';
    }
  },
  PasskeyVerificationError: class PasskeyVerificationError extends Error {
    readonly detail: string;
    readonly purpose: string;
    constructor(purpose: string, cause: unknown) {
      super('Passkey verification failed');
      this.name = 'PasskeyVerificationError';
      this.purpose = purpose;
      this.detail = cause instanceof Error ? cause.message : String(cause);
      this.cause = cause;
    }
  },
  ...passkeyMocks,
}));

vi.mock('../services/email', () => ({
  getEmailService: vi.fn(() => ({
    sendAccountLocked: vi.fn().mockResolvedValue(undefined),
    sendPasswordReset: vi.fn().mockResolvedValue(undefined),
    sendVerificationEmail: vi.fn().mockResolvedValue(undefined),
    sendInvite: vi.fn().mockResolvedValue(undefined),
    sendAlertNotification: vi.fn().mockResolvedValue(undefined),
    sendEmail: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../services/twilio', () => ({
  getTwilioService: vi.fn(() => ({
    sendVerificationCode: vi.fn().mockResolvedValue({ success: true }),
    checkVerificationCode: vi.fn().mockResolvedValue({ valid: true }),
  })),
}));

vi.mock('../services/tenantStatus', () => ({
  TenantInactiveError: class TenantInactiveError extends Error {},
  assertActiveTenantContext: vi.fn().mockResolvedValue(undefined),
}));

// #4067: passkey continuation of the link-on-first-SSO-login ceremony.
vi.mock('./auth/ssoLinkCompletion', () => ({
  finalizeSsoPendingLink: vi.fn(),
}));

vi.mock('./auth/ssoPolicy', () => ({
  SsoPasswordAuthRequiredError: class SsoPasswordAuthRequiredError extends Error {},
  assertPasswordAuthAllowedBySso: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/passwordResetEligibility', () => ({
  getPasswordResetEligibility: vi.fn().mockResolvedValue({ allowed: false, reason: 'unknown_user' }),
  getPasswordResetEligibilityForUser: vi.fn().mockResolvedValue({
    allowed: true,
    userId: 'user-123',
    email: 'test@example.com',
  }),
}));

// SR2-20: the real './helpers' (used unmocked elsewhere in this suite) calls
// validateStepUpGrant/consumeStepUpGrant for its existing-factor step-up gate.
// Mocked here so individual tests control grant validity without touching Redis.
vi.mock('../services/mfaStepUpGrant', () => ({
  mintStepUpGrant: vi.fn(),
  validateStepUpGrant: vi.fn(),
  consumeStepUpGrant: vi.fn(),
  passkeyRemovalResourceDigest: vi.fn((passkeyId: string) => `digest:${passkeyId}`),
}));

vi.mock('../services/ipAllowlist', () => ({
  enforceIpAllowlist: vi.fn().mockResolvedValue({ decision: 'allow' }),
  IP_NOT_ALLOWED_BODY: { error: 'IP address is not allowed' },
  isBlocked: vi.fn((result: { decision: string }) => result.decision === 'deny'),
}));

// Task 7: `db.transaction` runs its callback with `db` ITSELF as `tx` — every
// mutating factor route now folds its write into
// `invalidateMfaAssuranceAfterFactorChange`'s `mutate(tx)`, and `tx.insert` /
// `tx.select` / `tx.update` / `tx.delete` need the exact same queue-backed
// mock behaviour as the top-level `db` calls this suite already asserts
// against (`dbState.updateSets` etc). The epoch-bump's own
// `tx.update(users)...returning(...)` shares the same `updateReturningQueue`;
// most tests don't care about the epoch value, so the fallback below supplies
// a valid row instead of `[]` (which would make `advanceUserEpochs` throw
// "user not found"). Tests that need a SPECIFIC returning value (e.g. the
// rename PATCH route) still take priority by pushing onto the queue first.
const DEFAULT_EPOCH_ROW = [{ authEpoch: 1, mfaEpoch: 2, emailEpoch: 1, passwordResetEpoch: 1 }];

vi.mock('../services/monitors/builtInMonitors', () => ({
  ensureBuiltInMonitorsForPartner: vi.fn(async () => ({ provisioned: true, monitorIds: [] })),
  ensureBuiltInMonitorsForAllPartners: vi.fn(async () => ({ provisioned: 0, skipped: 0, failed: 0 })),
}));
vi.mock('../db', () => {
  const dbMock: any = {
    select: vi.fn(() => dbState.makeSelectChain(dbState.selectQueue.shift() ?? [])),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve(dbState.insertReturning)),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((values: Record<string, unknown>) => {
        dbState.updateSets.push(values);
        // `.where()` is awaited directly by most callers (verify/delete), but the
        // rename PATCH route chains `.where(...).returning()`. Return a thenable
        // that also exposes `.returning()` so both shapes work.
        const whereResult: any = Promise.resolve(undefined);
        whereResult.returning = vi.fn(() =>
          Promise.resolve(dbState.updateReturningQueue.shift() ?? DEFAULT_EPOCH_ROW)
        );
        return {
          where: vi.fn(() => whereResult),
        };
      }),
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => Promise.resolve(undefined)),
    })),
  };
  dbMock.transaction = vi.fn((fn: (tx: unknown) => Promise<unknown>) => fn(dbMock));
  return {
    db: dbMock,
    withSystemDbAccessContext: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  };
});

// Task 7: keep advanceUserEpochs/revokeAllRefreshFamilies REAL (they just
// issue `tx.update(...)` against the stubbed transaction above); only
// runPostCommitCleanup — which fans out to real Redis/permission-cache/OAuth
// side effects — is mocked.
vi.mock('../services/authLifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/authLifecycle')>();
  return {
    ...actual,
    runPostCommitCleanup: vi.fn().mockResolvedValue({
      redisOk: true,
      permissionCacheOk: true,
      oauthOk: true,
      oauthResult: { grantsRevoked: 0, refreshTokensRevoked: 0, jtisRevoked: 0 },
    }),
  };
});

// Mocked (rather than left real) because the real module pulls in agentWs →
// configurationPolicy → a much bigger `db/schema` surface than this suite's
// schema mock provides.
vi.mock('../services/remoteSessionTeardown', () => ({
  TEARDOWN_FAILED: -1,
  terminateUserRemoteSessions: vi.fn().mockResolvedValue(0),
}));

// Keep the REAL resolver (login.ts already depends on it and this suite's
// existing login tests exercise it for real), but wrap it in a `vi.fn` so the
// passkey last-factor-guard tests can override just their own call via
// `mockResolvedValueOnce` without disturbing login's calls.
vi.mock('../services/mfaPolicy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/mfaPolicy')>();
  return {
    ...actual,
    getEffectiveMfaPolicy: vi.fn(actual.getEffectiveMfaPolicy),
  };
});

vi.mock('../db/schema', () => ({
  users: {
    id: 'users.id',
    email: 'users.email',
    passwordHash: 'users.passwordHash',
    status: 'users.status',
    mfaEnabled: 'users.mfaEnabled',
    mfaMethod: 'users.mfaMethod',
    mfaSecret: 'users.mfaSecret',
    phoneVerified: 'users.phoneVerified',
    forceMfa: 'users.forceMfa',
  },
  organizations: {
    id: 'organizations.id',
    partnerId: 'organizations.partnerId',
    name: 'organizations.name',
    forceMfa: 'organizations.forceMfa',
  },
  partners: {
    id: 'partners.id',
    name: 'partners.name',
  },
  partnerUsers: {
    userId: 'partnerUsers.userId',
    partnerId: 'partnerUsers.partnerId',
    roleId: 'partnerUsers.roleId',
  },
  organizationUsers: {
    userId: 'organizationUsers.userId',
    orgId: 'organizationUsers.orgId',
    roleId: 'organizationUsers.roleId',
  },
  refreshTokenFamilies: {
    familyId: 'refreshTokenFamilies.familyId',
    userId: 'refreshTokenFamilies.userId',
  },
  userPasskeys: {
    id: 'userPasskeys.id',
    userId: 'userPasskeys.userId',
    credentialId: 'userPasskeys.credentialId',
    publicKey: 'userPasskeys.publicKey',
    counter: 'userPasskeys.counter',
    deviceType: 'userPasskeys.deviceType',
    backedUp: 'userPasskeys.backedUp',
    transports: 'userPasskeys.transports',
    name: 'userPasskeys.name',
    aaguid: 'userPasskeys.aaguid',
    lastUsedAt: 'userPasskeys.lastUsedAt',
    disabledAt: 'userPasskeys.disabledAt',
  },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    if (authState.requireAuthorizationHeader && !c.req.header('authorization')) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      orgId: 'org-123',
      partnerId: 'partner-123',
      // sid: SR2-20's enforceExistingFactorStepUp binds the grant to the
      // caller's session id; without it the gate fails closed (503).
      token: { mfa: authState.mfaSatisfied, sid: 'session-123', aep: 1, mep: 1 },
    });
    return next();
  }),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => (_c: any, next: any) => next()),
}));

import {
  AuthBindingRotationRequiredError,
  AuthIssuanceCapabilityError,
  AuthIssuanceConflictError,
  beginAuthIssuance,
  bindIssuedUserSession,
  cancelAuthIssuance,
  completeAdditionalMfaFactorEnrollment,
  completeInitialMfaEnrollment,
  completeMfaFactorRemoval,
  createTokenPair,
  finishAuthIssuance,
  getRedis,
  getUserEpochs,
  issueUserSession,
  rateLimiter,
  verifyPassword,
} from '../services';
import { PasskeyChallengeError, PasskeyVerificationError } from '../services/passkeys';
import { authMiddleware } from '../middleware/auth';
import { withSystemDbAccessContext } from '../db';
import { getEffectiveMfaPolicy } from '../services/mfaPolicy';
import { validateStepUpGrant, consumeStepUpGrant } from '../services/mfaStepUpGrant';
import { finalizeSsoPendingLink } from './auth/ssoLinkCompletion';
import { verifyStepUpPasskeyAssertion } from './auth/passkeys';
import { enforceIpAllowlist } from '../services/ipAllowlist';

const user = {
  id: 'user-123',
  email: 'test@example.com',
  name: 'Test User',
  avatarUrl: '/api/v1/users/user-123/avatar',
  passwordHash: '$argon2id$hash',
  status: 'active',
  mfaEnabled: true,
  mfaMethod: 'passkey',
};

// SR2-06: the pending MFA record now carries an epoch/status binding.
// `parsePendingMfa` is STRICT — a record missing any of these fields returns
// null and is rejected — so every `redisMock.get` fixture in this file must be
// a full record. Defaults match the default `getUserEpochs` mock
// ({ authEpoch: 1, mfaEpoch: 1 }) and the `user` fixture's `status: 'active'`
// so most tests don't need to think about epochs at all; tests that DO care
// (epoch/status mismatch) pass explicit overrides.
function pendingMfaJson(overrides: Partial<{
  userId: string;
  mfaMethod: string;
  passkeyAvailable: boolean;
  recoveryAvailable: boolean;
  authEpoch: number;
  mfaEpoch: number;
  statusExpectation: string;
  allowedMethods: { totp: boolean; sms: boolean; passkey: boolean };
  transitionId: string;
  browserGeneration: number;
  expiresAt: number;
  ssoLinkTokenHash: string;
}> = {}): string {
  return JSON.stringify({
    userId: 'user-123',
    mfaMethod: 'totp',
    passkeyAvailable: false,
    recoveryAvailable: true,
    authEpoch: 1,
    mfaEpoch: 1,
    statusExpectation: 'active',
    allowedMethods: { totp: true, sms: true, passkey: true },
    transitionId: 'transition-1',
    browserGeneration: 1,
    expiresAt: Date.now() + 5 * 60 * 1000,
    ...overrides,
  });
}

// Full row shape returned by the passkey INSERT `.returning()`. The
// register/verify route now passes the inserted row straight to
// `toPublicPasskey(...)`, which reads name/deviceType/backedUp/transports plus
// the `.toISOString()`-able timestamps — so the fixture must carry real Dates.
const insertedPasskeyRow = {
  id: 'passkey-credential-1',
  userId: 'user-123',
  credentialId: 'credential-1',
  publicKey: 'public-key',
  counter: 0,
  deviceType: 'singleDevice',
  backedUp: false,
  transports: ['internal'],
  name: 'Passkey',
  aaguid: null,
  lastUsedAt: null,
  disabledAt: null,
  createdAt: new Date('2026-06-11T00:00:00.000Z'),
  updatedAt: new Date('2026-06-11T00:00:00.000Z'),
};

describe('passkey MFA auth routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyPassword).mockReset().mockResolvedValue(true);
    delete process.env.AUTH_BROWSER_TRANSITIONS_ENFORCED;
    vi.mocked(getUserEpochs).mockResolvedValue({ authEpoch: 1, mfaEpoch: 1 });
    vi.mocked(rateLimiter).mockResolvedValue({ allowed: true, remaining: 4, resetAt: new Date() });
    vi.mocked(validateStepUpGrant).mockReset().mockResolvedValue(true);
    vi.mocked(consumeStepUpGrant).mockReset().mockResolvedValue(true);
    vi.mocked(enforceIpAllowlist).mockResolvedValue({ decision: 'allow' });
    vi.mocked(getEffectiveMfaPolicy).mockResolvedValue({
      required: false,
      allowedMethods: { totp: true, sms: true, passkey: true },
      idpStepUpAllowed: false,
      pendingEnrollment: null,
      source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: false, graceWindow: 'none' as const },
    });
    dbState.selectQueue = [];
    dbState.updateSets = [];
    dbState.insertReturning = [insertedPasskeyRow];
    dbState.updateReturningQueue = [];
    redisMock.get.mockReset();
    redisMock.setex.mockReset();
    redisMock.del.mockReset();
    authState.requireAuthorizationHeader = true;
    authState.mfaSatisfied = true;
    passkeyMocks.generatePasskeyRegistrationOptions.mockResolvedValue({
      challenge: 'register-challenge',
      rp: { name: 'Breeze' },
    });
    passkeyMocks.verifyPasskeyRegistration.mockResolvedValue({
      verified: true,
      registrationInfo: {},
    });
    passkeyMocks.registrationInfoToPasskeyFields.mockReturnValue({
      credentialId: 'credential-1',
      publicKey: 'public-key',
      counter: 0,
      deviceType: 'singleDevice',
      backedUp: false,
      transports: ['internal'],
      aaguid: null,
    });
    passkeyMocks.generatePasskeyAuthenticationOptions.mockResolvedValue({
      challenge: 'login-challenge',
      allowCredentials: [{ id: 'credential-1', type: 'public-key' }],
    });
    passkeyMocks.verifyPasskeyAuthentication.mockResolvedValue({
      verified: true,
      authenticationInfo: {
        newCounter: 2,
        credentialDeviceType: 'singleDevice',
        credentialBackedUp: false,
      },
    });
    passkeyMocks.authenticationInfoToPasskeyUpdateFields.mockReturnValue({
      counter: 2,
      deviceType: 'singleDevice',
      backedUp: false,
      lastUsedAt: new Date('2026-06-11T00:00:00.000Z'),
    });
    app = new Hono();
    app.route('/auth', authRoutes);
  });

  it('marks authenticated passkey step-up challenges as non-cacheable', async () => {
    dbState.selectQueue.push([insertedPasskeyRow]);

    const res = await app.request('/auth/mfa/step-up/options', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ options: { challenge: 'login-challenge' } });
  });

  it('requires an authenticated password step-up before starting passkey registration', async () => {
    let res = await app.request('/auth/passkeys/register/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: '10000000-0000-4000-8000-000000000009' }),
    });
    expect(res.status).toBe(401);
    expect(passkeyMocks.generatePasskeyRegistrationOptions).not.toHaveBeenCalled();

    vi.mocked(verifyPassword).mockResolvedValueOnce(false);
    dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);

    res = await app.request('/auth/passkeys/register/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'wrong-password' }),
    });

    expect(res.status).toBe(400);
    expect(passkeyMocks.generatePasskeyRegistrationOptions).not.toHaveBeenCalled();
  });

  // #4470: the two statuses above are the whole point, so pin them apart.
  // `ProfilePage.handleAddPasskey` calls this endpoint through `fetchWithAuth`
  // with no 401 opt-out, so while a wrong step-up password answered 401 it was
  // fed to refresh-and-replay and could sign the user out of the settings page
  // for a typo. A MISSING bearer must still be the 401 that refreshes.
  it('#4470: a wrong step-up password is 400 invalid_credentials, a missing bearer is still 401', async () => {
    vi.mocked(verifyPassword).mockResolvedValueOnce(false);
    dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);

    const rejected = await app.request('/auth/passkeys/register/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'wrong-password' }),
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({
      error: 'Invalid credentials',
      message: 'Invalid credentials',
      code: 'invalid_credentials',
    });

    const noBearer = await app.request('/auth/passkeys/register/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: '10000000-0000-4000-8000-000000000009' }),
    });
    expect(noBearer.status).toBe(401);
    expect(passkeyMocks.generatePasskeyRegistrationOptions).not.toHaveBeenCalled();
  });

  it('returns registration options only after the current password is verified', async () => {
    vi.mocked(verifyPassword).mockResolvedValueOnce(true);
    dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);
    // enforceExistingFactorStepUp's userIsMfaProtected probe. Previously
    // omitted: the empty queue fell through to `[]` and the helper's
    // `row?.mfaEnabled` reported the account unprotected, so this test passed
    // through a branch it never modelled. userIsMfaProtected now raises on a
    // missing row (that answer is the permissive one), so the row is explicit.
    dbState.selectQueue.push([{ mfaEnabled: false, passkeyCount: 0 }]);

    const res = await app.request('/auth/passkeys/register/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'correct-password' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      options: { challenge: 'register-challenge' },
    });
    expect(passkeyMocks.generatePasskeyRegistrationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        user: expect.objectContaining({ id: 'user-123', email: 'test@example.com' }),
      }),
    );
  });

  // SR2-20: adding a factor to an ALREADY-PROTECTED account additionally
  // requires a fresh existing-factor step-up grant; a no-factor account's
  // initial enrollment stays password-only (no grant needed).
  describe('SR2-20 existing-factor step-up gate on passkey registration', () => {
    it('rejects register/options on an already-protected account with no grant', async () => {
      vi.mocked(verifyPassword).mockResolvedValueOnce(true);
      dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);
      dbState.selectQueue.push([{ mfaEnabled: true, passkeyCount: 0 }]);

      const res = await app.request('/auth/passkeys/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
        body: JSON.stringify({ currentPassword: 'correct-password' }),
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toMatchObject({ error: 'existing_factor_step_up_required' });
      expect(passkeyMocks.generatePasskeyRegistrationOptions).not.toHaveBeenCalled();
    });

    it('allows register/options on an already-protected account with a valid grant', async () => {
      vi.mocked(verifyPassword).mockResolvedValueOnce(true);
      dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);
      dbState.selectQueue.push([{ mfaEnabled: true, passkeyCount: 0 }]);
      dbState.selectQueue.push([]); // listActivePasskeys
      vi.mocked(validateStepUpGrant).mockResolvedValueOnce(true);

      const res = await app.request('/auth/passkeys/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
        body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: 'grant-1' }),
      });

      expect(res.status).toBe(200);
      // Non-consuming: register/options validates, register/verify consumes.
      expect(validateStepUpGrant).toHaveBeenCalledWith('grant-1', expect.objectContaining({ userId: 'user-123' }));
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
    });

    it('allows register/options on a no-factor account with no grant (initial enrollment stays password-only)', async () => {
      vi.mocked(verifyPassword).mockResolvedValueOnce(true);
      dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);
      dbState.selectQueue.push([{ mfaEnabled: false, passkeyCount: 0 }]);
      dbState.selectQueue.push([]); // listActivePasskeys

      const res = await app.request('/auth/passkeys/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
        body: JSON.stringify({ currentPassword: 'correct-password' }),
      });

      expect(res.status).toBe(200);
      expect(validateStepUpGrant).not.toHaveBeenCalled();
    });
  });

  // #4018 review finding 2: nothing at the route level proved the SSO
  // re-auth road actually works end to end (only sso.reauth.test.ts and
  // schemas.test.ts referenced ssoReauthGrantId, and neither calls these
  // routes). A passwordless account (no `currentPassword` field sent, no
  // password on the account) with zero existing factors and a fresh
  // `enroll_first_factor` grant from GET /sso/callback (reauth mode) must be
  // able to register a passkey as its first MFA factor; an invalid/expired
  // grant must be rejected with the same opaque 401 the password road uses.
  describe('#4018 SSO re-auth road on passkey registration', () => {
    it('register/options SUCCEEDS for a passwordless, zero-factor account with a valid enrollment grant (validates, does not consume)', async () => {
      dbState.selectQueue.push([{ passwordHash: null }]); // resolveEnrollmentStepUp probe
      dbState.selectQueue.push([{ mfaEnabled: false, passkeyCount: 0 }]); // resolveEnrollmentStepUp's userIsMfaProtected
      dbState.selectQueue.push([{ mfaEnabled: false, passkeyCount: 0 }]); // enforceExistingFactorStepUp's own userIsMfaProtected
      dbState.selectQueue.push([]); // listActivePasskeys
      vi.mocked(validateStepUpGrant).mockResolvedValueOnce(true);

      const res = await app.request('/auth/passkeys/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
        body: JSON.stringify({ ssoReauthGrantId: '11111111-1111-4111-8111-111111111111' }),
      });

      expect(res.status).toBe(200);
      expect(verifyPassword).not.toHaveBeenCalled();
      expect(validateStepUpGrant).toHaveBeenCalledWith(
        '11111111-1111-4111-8111-111111111111',
        expect.objectContaining({ userId: 'user-123', operation: 'enroll_first_factor' }),
      );
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(passkeyMocks.generatePasskeyRegistrationOptions).toHaveBeenCalled();
    });

    // #4050: the 400 STATUS stays uniform with every sibling rejection (that
    // is the half of the opacity rule that still matters); only the BODY is
    // distinguishable now. Reaching this branch already required the account
    // to be passwordless, which the `enrollment_proof_required` branch
    // discloses anyway, so nothing new leaks — see
    // ENROLLMENT_GRANT_EXPIRED_CODE in ./auth/helpers.
    it('register/options returns the distinct expired-grant 400 for a passwordless account with an invalid/expired grant', async () => {
      dbState.selectQueue.push([{ passwordHash: null }]); // resolveEnrollmentStepUp probe
      dbState.selectQueue.push([{ mfaEnabled: false, passkeyCount: 0 }]); // resolveEnrollmentStepUp's userIsMfaProtected
      vi.mocked(validateStepUpGrant).mockResolvedValueOnce(false);

      const res = await app.request('/auth/passkeys/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
        body: JSON.stringify({ ssoReauthGrantId: '11111111-1111-4111-8111-111111111111' }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Your identity verification has expired. Please verify with your identity provider again.',
        message: 'Your identity verification has expired. Please verify with your identity provider again.',
        code: 'enrollment_grant_expired',
        reauthUrl: '/sso/reauth/start',
      });
      expect(passkeyMocks.generatePasskeyRegistrationOptions).not.toHaveBeenCalled();
    });

    it('register/verify SUCCEEDS for a passwordless, zero-factor account with a valid enrollment grant (consumes it)', async () => {
      dbState.selectQueue.push([{ mfaEnabled: false, passkeyCount: 0 }]); // enforceExistingFactorStepUp's userIsMfaProtected
      dbState.selectQueue.push([{ passwordHash: null }]); // resolveEnrollmentStepUp probe
      dbState.selectQueue.push([{ mfaEnabled: false, passkeyCount: 0 }]); // resolveEnrollmentStepUp's userIsMfaProtected
      dbState.selectQueue.push([{ mfaSecret: null, mfaMethod: null }]); // tx hasExistingFactor check — no factor yet
      vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(true);

      const res = await app.request('/auth/passkeys/register/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
        body: JSON.stringify({
          credential: { id: 'credential-1' },
          ssoReauthGrantId: '11111111-1111-4111-8111-111111111111',
        }),
      });

      expect(res.status).toBe(200);
      expect(await res.clone().json()).toMatchObject({
        success: true,
        mfaEnabled: true,
        mfaMethod: 'passkey',
      });
      expect(consumeStepUpGrant).toHaveBeenCalledWith(
        '11111111-1111-4111-8111-111111111111',
        expect.objectContaining({ userId: 'user-123', operation: 'enroll_first_factor' }),
      );
      // The passkey this call installs is what assures the replacement
      // session, so the enrollment identity is factor-sourced (spec D6) — the
      // real primitive rejects any other source.
      const enrollInput = vi.mocked(completeInitialMfaEnrollment).mock.calls[0]?.[0] as any;
      expect(enrollInput.identity).toMatchObject({ mfa: true, mfaSrc: 'factor' });
    });

    it('register/verify returns the distinct expired-grant 400 for a passwordless account with an invalid/expired grant (no passkey written)', async () => {
      dbState.selectQueue.push([{ mfaEnabled: false, passkeyCount: 0 }]); // enforceExistingFactorStepUp's userIsMfaProtected
      dbState.selectQueue.push([{ passwordHash: null }]); // resolveEnrollmentStepUp probe
      dbState.selectQueue.push([{ mfaEnabled: false, passkeyCount: 0 }]); // resolveEnrollmentStepUp's userIsMfaProtected
      vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(false);

      const res = await app.request('/auth/passkeys/register/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
        body: JSON.stringify({
          credential: { id: 'credential-1' },
          ssoReauthGrantId: '11111111-1111-4111-8111-111111111111',
        }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Your identity verification has expired. Please verify with your identity provider again.',
        message: 'Your identity verification has expired. Please verify with your identity provider again.',
        code: 'enrollment_grant_expired',
        reauthUrl: '/sso/reauth/start',
      });
    });
  });

  it('rejects invalid or expired passkey registration challenges', async () => {
    passkeyMocks.verifyPasskeyRegistration.mockRejectedValueOnce(
      new PasskeyChallengeError('Passkey challenge is missing or expired'),
    );

    const res = await app.request('/auth/passkeys/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/challenge|expired|invalid/i) });
  });

  // #6499: the SR2-20 step-up helper is the third path that used to let a
  // library rejection escape as a 500. It must fail CLOSED (false), never
  // throw — `mfa.ts` turns `false` into a generic rejected-factor response.
  it('verifyStepUpPasskeyAssertion returns false — not a throw — on a rejected assertion', async () => {
    dbState.selectQueue.push([insertedPasskeyRow]);
    passkeyMocks.verifyPasskeyAuthentication.mockRejectedValueOnce(
      new PasskeyVerificationError(
        'authentication',
        new Error('Unexpected authentication response origin "http://localhost:33032", expected "http://localhost:32902"'),
      ),
    );

    await expect(
      verifyStepUpPasskeyAssertion('user-123', { id: 'credential-1' }),
    ).resolves.toBe(false);
    // A rejected proof must not advance the stored signature counter.
    expect(dbState.updateSets).toHaveLength(0);
  });

  it('verifyStepUpPasskeyAssertion still rethrows an unrecognized error', async () => {
    dbState.selectQueue.push([insertedPasskeyRow]);
    passkeyMocks.verifyPasskeyAuthentication.mockRejectedValueOnce(new Error('redis exploded'));

    await expect(
      verifyStepUpPasskeyAssertion('user-123', { id: 'credential-1' }),
    ).rejects.toThrow('redis exploded');
  });

  // #6499: a WebAuthn origin/RP-ID mismatch used to escape the route as a 500
  // whose body echoed the server's configured expected origin.
  it('maps a passkey registration verification rejection to 400 without echoing the expected origin', async () => {
    passkeyMocks.verifyPasskeyRegistration.mockRejectedValueOnce(
      new PasskeyVerificationError(
        'registration',
        new Error('Unexpected registration response origin "http://localhost:33032", expected "http://localhost:32902"'),
      ),
    );

    const res = await app.request('/auth/passkeys/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).not.toMatch(/localhost|expected|origin|rp_?id/i);
    expect(JSON.parse(body)).toMatchObject({ code: 'mfa_proof_invalid' });
  });

  it('maps a passkey MFA verification rejection to 401 without echoing the expected origin', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({
      mfaMethod: 'passkey',
      allowedMethods: { totp: false, sms: false, passkey: true },
    }));
    dbState.selectQueue.push(
      [user],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
        disabledAt: null,
      }],
    );
    passkeyMocks.verifyPasskeyAuthentication.mockRejectedValueOnce(
      new PasskeyVerificationError(
        'authentication',
        new Error('Unexpected authentication response origin "http://localhost:33032", expected "http://localhost:32902"'),
      ),
    );

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(401);
    const body = await res.text();
    expect(body).not.toMatch(/localhost|expected|origin|rp_?id/i);
    expect(createTokenPair).not.toHaveBeenCalled();
    // The admitted auth-issuance lease must be released on a rejected proof,
    // exactly as the sibling `verified: false` branch does — otherwise every
    // origin-mismatch attempt strands one.
    expect(cancelAuthIssuance).toHaveBeenCalledOnce();
  });

  it('returns passkey MFA state after password login for passkey-enrolled users', async () => {
    authState.requireAuthorizationHeader = false;
    vi.mocked(verifyPassword).mockResolvedValueOnce(true);
    // [user] = the login user lookup; the partner-membership row lets
    // resolveCurrentUserTokenContext resolve a partner scope rather than the
    // (now-rejected) membership-less system default. (security review #2)
    dbState.selectQueue.push(
      [user],
      [{ partnerId: 'partner-1', roleId: 'role-1' }],
      [{ id: 'credential-row-1', userId: 'user-123', disabledAt: null }],
    );

    const res = await app.request('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com', password: 'correct-password' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      mfaRequired: true,
      mfaMethod: 'passkey',
      user: null,
      tokens: null,
    });
    expect(redisMock.setex).toHaveBeenCalledWith(
      expect.stringMatching(/^mfa:pending:/),
      300,
      expect.stringContaining('"mfaMethod":"passkey"'),
    );
  });

  // #2153: a TOTP-primary account with a registered passkey must be offered the
  // passkey as an ALTERNATE factor — login advertises passkeyAvailable and the
  // pending token records it, without changing the primary mfaMethod.
  it('advertises passkeyAvailable at login for a TOTP user who also has a passkey', async () => {
    authState.requireAuthorizationHeader = false;
    vi.mocked(verifyPassword).mockResolvedValueOnce(true);
    const totpUser = {
      ...user,
      mfaMethod: 'totp',
      mfaSecret: 'enc-secret',
    };
    dbState.selectQueue.push(
      [totpUser],
      [{ partnerId: 'partner-1', roleId: 'role-1' }],
      // passkey-availability probe → one active passkey exists
      [{ id: 'passkey-credential-1' }],
    );

    const res = await app.request('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com', password: 'correct-password' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      mfaRequired: true,
      mfaMethod: 'totp',
      passkeyAvailable: true,
      user: null,
      tokens: null,
    });
    expect(redisMock.setex).toHaveBeenCalledWith(
      expect.stringMatching(/^mfa:pending:/),
      300,
      expect.stringContaining('"passkeyAvailable":true'),
    );
    // The passkey probe must run under system DB context (pre-auth); otherwise
    // the RLS user_passkeys read returns 0 rows and silently hides the option.
    // Two+ system-scoped reads: the login user lookup + the passkey probe.
    expect(vi.mocked(withSystemDbAccessContext).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('reports passkeyAvailable=false at login for a TOTP user with no passkey', async () => {
    authState.requireAuthorizationHeader = false;
    vi.mocked(verifyPassword).mockResolvedValueOnce(true);
    const totpUser = {
      ...user,
      mfaMethod: 'totp',
      mfaSecret: 'enc-secret',
    };
    dbState.selectQueue.push(
      [totpUser],
      [{ partnerId: 'partner-1', roleId: 'role-1' }],
      // passkey-availability probe → no passkeys
      [],
    );

    const res = await app.request('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com', password: 'correct-password' }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      mfaRequired: true,
      mfaMethod: 'totp',
      passkeyAvailable: false,
    });
    expect(redisMock.setex).toHaveBeenCalledWith(
      expect.stringMatching(/^mfa:pending:/),
      300,
      expect.stringContaining('"passkeyAvailable":false'),
    );
  });

  // #2153: the passkey MFA endpoints must accept a pending session whose PRIMARY
  // method is totp/sms as long as the session flags a passkey as available.
  it('returns passkey options for a TOTP-primary pending session flagged passkeyAvailable', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'totp', passkeyAvailable: true }));
    dbState.selectQueue.push(
      [user],
      [{ partnerId: 'partner-123', roleId: 'role-123' }],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
      }],
    );

    const res = await app.request('/auth/mfa/passkey/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tempToken: 'temp-token' }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      options: { challenge: 'login-challenge' },
    });
    expect(passkeyMocks.generatePasskeyAuthenticationOptions).toHaveBeenCalled();
  });

  it('verifies a passkey for a TOTP-primary pending session flagged passkeyAvailable', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'totp', passkeyAvailable: true }));
    dbState.selectQueue.push(
      [{ ...user, mfaMethod: 'totp', mfaSecret: 'enc-secret' }],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
        disabledAt: null,
      }],
      [{ partnerId: 'partner-123', roleId: 'role-123' }],
    );

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(200);
    expect(createTokenPair).toHaveBeenCalledWith(
      expect.objectContaining({ sub: 'user-123', mfa: true, mfa_src: 'factor' }),
      expect.objectContaining({ refreshFam: 'family-passkey' }),
    );
    expect(redisMock.del).toHaveBeenCalledWith('mfa:pending:temp-token');
  });

  // #2153 security guard: the token-minting /verify endpoint must REFUSE a
  // non-passkey session that does not flag a passkey as available. This is the
  // half of pendingAllowsPasskey that mints tokens — regressing it to accept
  // any session would be a bypass, so it needs its own explicit test.
  it('rejects /mfa/passkey/verify for a challenge that did not authorize passkey', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({
      mfaMethod: 'totp',
      passkeyAvailable: false,
      allowedMethods: { totp: true, sms: false, passkey: false },
    }));

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-breeze-auth-transition': 'v1' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(401);
    expect(createTokenPair).not.toHaveBeenCalled();
    expect(rateLimiter).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
  });

  it('treats allowedMethods.passkey as authoritative even when the legacy compatibility flag is true', async () => {
    redisMock.get.mockResolvedValue(pendingMfaJson({
      mfaMethod: 'totp',
      passkeyAvailable: true,
      allowedMethods: { totp: true, sms: false, passkey: false },
    }));

    const options = await app.request('/auth/mfa/passkey/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tempToken: 'temp-token' }),
    });
    const verify = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(options.status).toBe(401);
    expect(verify.status).toBe(401);
    expect(passkeyMocks.generatePasskeyAuthenticationOptions).not.toHaveBeenCalled();
    expect(passkeyMocks.verifyPasskeyAuthentication).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
  });

  it('consumes an epoch-drifted challenge before issuing passkey options', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({
      mfaMethod: 'passkey',
      allowedMethods: { totp: false, sms: false, passkey: true },
    }));
    dbState.selectQueue.push([user]);
    vi.mocked(getUserEpochs).mockResolvedValueOnce({ authEpoch: 1, mfaEpoch: 2 });

    const res = await app.request('/auth/mfa/passkey/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tempToken: 'temp-token' }),
    });

    expect(res.status).toBe(401);
    expect(redisMock.del).toHaveBeenCalledWith('mfa:pending:temp-token');
    expect(passkeyMocks.generatePasskeyAuthenticationOptions).not.toHaveBeenCalled();
  });

  it('consumes a challenge when live policy no longer permits passkey verification', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({
      mfaMethod: 'passkey',
      allowedMethods: { totp: false, sms: false, passkey: true },
    }));
    dbState.selectQueue.push(
      [user],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
        disabledAt: null,
      }],
      [{ partnerId: 'partner-123', roleId: 'role-123' }],
    );
    vi.mocked(getEffectiveMfaPolicy).mockResolvedValueOnce({
      required: false,
      allowedMethods: { totp: true, sms: true, passkey: false },
      idpStepUpAllowed: false,
      pendingEnrollment: null,
      source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: false, graceWindow: 'none' as const },
    });

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(401);
    expect(redisMock.del).toHaveBeenCalledWith('mfa:pending:temp-token');
    // Live policy is checked after the local WebAuthn proof so an acquired
    // capability lease can be cancelled, but before any session is minted.
    expect(passkeyMocks.verifyPasskeyAuthentication).toHaveBeenCalledOnce();
    expect(createTokenPair).not.toHaveBeenCalled();
  });

  // SR2-06: parsePendingMfa is STRICT — a legacy pre-rollout pending token
  // (bare userId string, not valid JSON, no epoch/status binding) now fails
  // to parse entirely and is rejected with the generic "expired session"
  // error, rather than falling back to a synthesized TOTP-no-passkey record.
  // In-flight legacy sessions vanish within the 5-minute TTL; forcing a fresh
  // login is correct — completing them with no live epoch/status re-check
  // would be exactly the gap SR2-06 closes.
  it('rejects a legacy bare-string pending token (pre-SR2-06 format) with a generic 401', async () => {
    redisMock.get.mockResolvedValueOnce('user-123');

    const res = await app.request('/auth/mfa/passkey/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tempToken: 'temp-token' }),
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/invalid or expired/i) });
    expect(passkeyMocks.generatePasskeyAuthenticationOptions).not.toHaveBeenCalled();
  });

  it('returns passkey authentication options for a pending passkey MFA login', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    dbState.selectQueue.push(
      [user],
      [{ partnerId: 'partner-123', roleId: 'role-123' }],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
      }],
    );

    const res = await app.request('/auth/mfa/passkey/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tempToken: 'temp-token' }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      options: {
        challenge: 'login-challenge',
        allowCredentials: [{ id: 'credential-1', type: 'public-key' }],
      },
    });
    expect(passkeyMocks.generatePasskeyAuthenticationOptions).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-123' }),
    );
    expect(withSystemDbAccessContext).toHaveBeenCalled();
  });

  it('verifies a passkey MFA challenge and mints MFA-satisfied tokens', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    dbState.selectQueue.push(
      [user],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
      }],
      [{ partnerId: 'partner-123', roleId: 'role-123' }],
    );

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(200);
    expect(createTokenPair).toHaveBeenCalledWith(
      expect.objectContaining({ sub: 'user-123', email: 'test@example.com', mfa: true, mfa_src: 'factor' }),
      expect.objectContaining({ refreshFam: 'family-passkey' }),
    );
    expect(await res.json()).toMatchObject({
      mfaRequired: false,
      tokens: { accessToken: 'access-token', expiresInSeconds: 900 },
      user: { id: 'user-123', mfaEnabled: true, avatarUrl: user.avatarUrl },
    });
    expect(redisMock.del).toHaveBeenCalledWith('mfa:pending:temp-token');
    expect(vi.mocked(withSystemDbAccessContext).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('denies passkey MFA completion when the client moved outside the partner IP allowlist', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    dbState.selectQueue.push(
      [user],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
        disabledAt: null,
      }],
      [{ partnerId: 'partner-123', roleId: 'role-123' }],
    );
    vi.mocked(enforceIpAllowlist).mockResolvedValueOnce({
      decision: 'deny',
      reason: 'not_in_list',
    });

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'IP address is not allowed' });
    expect(createTokenPair).not.toHaveBeenCalled();
    expect(dbState.updateSets).toEqual([]);
    expect(redisMock.del).not.toHaveBeenCalled();
  });

  it('does not update the passkey counter, last login, pending key, or cookie when logout wins finalization', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    dbState.selectQueue.push(
      [user],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
      }],
      [{ partnerId: 'partner-123', roleId: 'role-123' }],
    );
    vi.mocked(finishAuthIssuance).mockRejectedValueOnce(new AuthIssuanceCapabilityError());

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-breeze-auth-transition': 'v1',
      },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(409);
    expect(issueUserSession).not.toHaveBeenCalled();
    expect(dbState.updateSets).toEqual([]);
    expect(redisMock.del).not.toHaveBeenCalled();
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('releases the issuance lease when tenant context resolution fails after factor proof', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    dbState.selectQueue.push(
      [user],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
      }],
      [],
    );

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-breeze-auth-transition': 'v1',
      },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(500);
    expect(beginAuthIssuance).toHaveBeenCalledOnce();
    expect(cancelAuthIssuance).toHaveBeenCalledOnce();
    expect(issueUserSession).not.toHaveBeenCalled();
    expect(dbState.updateSets).toEqual([]);
    expect(redisMock.del).not.toHaveBeenCalled();
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('releases the issuance lease when verified passkey metadata cannot be normalized', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    dbState.selectQueue.push(
      [user],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
      }],
    );
    passkeyMocks.authenticationInfoToPasskeyUpdateFields.mockImplementationOnce(() => {
      throw new Error('invalid authenticator metadata');
    });

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-breeze-auth-transition': 'v1',
      },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(500);
    expect(cancelAuthIssuance).toHaveBeenCalledOnce();
    expect(issueUserSession).not.toHaveBeenCalled();
    expect(dbState.updateSets).toEqual([]);
    expect(redisMock.del).not.toHaveBeenCalled();
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('rejects a passkey credential that belongs to another user', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    dbState.selectQueue.push(
      [user],
      [{ id: 'passkey-2', userId: 'user-456', credentialId: 'credential-2' }],
    );

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-2', response: {} },
      }),
    });

    expect(res.status).toBe(403);
    expect(createTokenPair).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
  });

  it('blocks deleting the last MFA factor when MFA is required', async () => {
    vi.mocked(verifyPassword).mockResolvedValueOnce(true);
    // I3/SR2-05: mfaRequired now comes from getEffectiveMfaPolicy, not the old
    // inline forceMfa/orgRequiresMfa EXISTS columns.
    vi.mocked(getEffectiveMfaPolicy).mockResolvedValueOnce({
      required: true,
      allowedMethods: { totp: true, sms: true, passkey: true },
      idpStepUpAllowed: false,
      pendingEnrollment: null,
      source: { roleForceMfa: true, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const },
    });
    dbState.selectQueue.push(
      [{ passwordHash: '$argon2id$hash' }],
      [{ id: 'credential-1', userId: 'user-123' }],
      [{ passkeyCount: 1, hasTotp: false, hasSms: false }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
    );

    const res = await app.request('/auth/passkeys/credential-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'correct-password' }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/last.*factor|requires mfa/i) });
    expect(validateStepUpGrant).not.toHaveBeenCalled();
    expect(consumeStepUpGrant).not.toHaveBeenCalled();
  });

  it('rejects an unowned passkey before requesting a current-factor grant', async () => {
    dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }], []);

    const res = await app.request('/auth/passkeys/credential-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'correct-password' }),
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'Passkey not found' });
    expect(validateStepUpGrant).not.toHaveBeenCalled();
    expect(consumeStepUpGrant).not.toHaveBeenCalled();
    expect(beginAuthIssuance).not.toHaveBeenCalled();
  });

  it('requires an MFA-satisfied session before deleting a passkey', async () => {
    authState.mfaSatisfied = false;

    const res = await app.request('/auth/passkeys/credential-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: '10000000-0000-4000-8000-000000000009' }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/mfa.*required/i) });
    expect(verifyPassword).not.toHaveBeenCalled();
  });

  it('rejects password plus a historical MFA claim without a fresh current-factor grant', async () => {
    dbState.selectQueue.push(
      [{ passwordHash: '$argon2id$hash' }],
      [{ id: 'credential-1', userId: 'user-123' }],
      [{ passkeyCount: 1, hasTotp: true, hasSms: false }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
    );

    const res = await app.request('/auth/passkeys/credential-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'correct-password' }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
    expect(validateStepUpGrant).not.toHaveBeenCalled();
    expect(beginAuthIssuance).not.toHaveBeenCalled();
  });

  it('falls back to TOTP preference when deleting the last passkey and TOTP remains', async () => {
    vi.mocked(verifyPassword).mockResolvedValueOnce(true);
    dbState.selectQueue.push(
      [{ passwordHash: '$argon2id$hash' }],
      [{ id: 'credential-1', userId: 'user-123' }],
      [{ passkeyCount: 1, hasTotp: true, hasSms: false, currentMfaMethod: 'passkey', forceMfa: false }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
      [{ passkeyCount: 1, hasTotp: true, hasSms: false, currentMfaMethod: 'passkey' }],
    );

    const res = await app.request('/auth/passkeys/credential-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: '10000000-0000-4000-8000-000000000009' }),
    });

    expect(res.status).toBe(200);
    expect(dbState.updateSets).toContainEqual(expect.objectContaining({
      mfaEnabled: true,
      mfaMethod: 'totp',
    }));
    const binding = {
      userId: 'user-123',
      operation: 'delete_passkey',
      authEpoch: 1,
      mfaEpoch: 1,
      sid: 'session-123',
      resourceDigest: 'digest:credential-1',
    };
    expect(validateStepUpGrant).toHaveBeenCalledWith(
      '10000000-0000-4000-8000-000000000009',
      binding,
    );
    expect(consumeStepUpGrant).toHaveBeenCalledWith(
      '10000000-0000-4000-8000-000000000009',
      binding,
    );
  });

  // (a) Failed assertion must not mint a session.
  it('rejects a passkey MFA challenge that fails WebAuthn verification without minting tokens', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    dbState.selectQueue.push(
      [user],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
        disabledAt: null,
      }],
      [{ partnerId: 'partner-123', roleId: 'role-123' }],
    );
    passkeyMocks.verifyPasskeyAuthentication.mockResolvedValueOnce({ verified: false });

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/verification failed/i) });
    expect(createTokenPair).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
  });

  // (b) A disabled credential owned by the user is still rejected (403).
  it('rejects a disabled passkey credential even when the userId matches', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    dbState.selectQueue.push(
      [user],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        disabledAt: new Date('2026-06-01T00:00:00.000Z'),
      }],
    );

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(403);
    expect(createTokenPair).not.toHaveBeenCalled();
    expect(passkeyMocks.verifyPasskeyAuthentication).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
  });

  // (c) Rate limiter denial → 429, before any DB / credential work.
  it('returns 429 when the MFA rate limiter denies a passkey verify attempt', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    vi.mocked(rateLimiter).mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetAt: new Date(),
    });

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/too many/i) });
    expect(createTokenPair).not.toHaveBeenCalled();
    // The limiter must short-circuit before any credential lookup/verification.
    expect(passkeyMocks.verifyPasskeyAuthentication).not.toHaveBeenCalled();
  });

  it('returns 503 from passkey verify when Redis is unavailable', async () => {
    vi.mocked(getRedis).mockReturnValueOnce(null);

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/unavailable/i) });
    expect(createTokenPair).not.toHaveBeenCalled();
    expect(rateLimiter).not.toHaveBeenCalled();
  });

  // (d) A suspended user cannot complete passkey MFA even with a valid assertion.
  it('rejects passkey verify when the user account is no longer active', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    dbState.selectQueue.push([{ ...user, status: 'suspended' }]);

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/invalid or expired/i) });
    expect(createTokenPair).not.toHaveBeenCalled();
    expect(redisMock.del).toHaveBeenCalledWith('mfa:pending:temp-token');
  });

  // SR2-06: a factor change (mfa_epoch bump) during the 5-minute MFA window
  // must invalidate the pending passkey session — the epoch captured at login
  // no longer matches the live user row, so the session is rejected generically
  // and consumed (single-use) rather than allowed to mint tokens.
  it('rejects passkey verify when the live mfaEpoch has advanced past the pending record (SR2-06)', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey', authEpoch: 1, mfaEpoch: 1 }));
    dbState.selectQueue.push([user]);
    vi.mocked(getUserEpochs).mockResolvedValueOnce({ authEpoch: 1, mfaEpoch: 2 });

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/invalid or expired/i) });
    expect(createTokenPair).not.toHaveBeenCalled();
    expect(passkeyMocks.verifyPasskeyAuthentication).not.toHaveBeenCalled();
    // Single-use: a rejected (invalidated) session must still be consumed so
    // it can't be retried.
    expect(redisMock.del).toHaveBeenCalledWith('mfa:pending:temp-token');
  });

  // #4067: pending records carrying ssoLinkTokenHash finalize the SSO link
  // ceremony (SSO-style mint) instead of the password-login mint.
  it('finalizes the SSO link ceremony on a verified passkey when the pending record carries ssoLinkTokenHash', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey', ssoLinkTokenHash: 'link-hash-1' }));
    dbState.selectQueue.push(
      [user],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
        disabledAt: null,
      }],
      [{ partnerId: 'partner-123', roleId: 'role-123' }],
    );
    vi.mocked(finalizeSsoPendingLink).mockResolvedValue({
      ok: true,
      accessToken: 'sso-access',
      refreshToken: 'sso-refresh',
      expiresInSeconds: 900,
      mfa: true,
      session: { refreshToken: 'sso-refresh' },
      redirectPath: '/dashboard',
    } as any);

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-breeze-auth-transition': 'v1' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      mfaRequired: false,
      tokens: { accessToken: 'sso-access', expiresInSeconds: 900 },
      user: { id: 'user-123', avatarUrl: user.avatarUrl },
      redirectPath: '/dashboard',
    });
    expect(finalizeSsoPendingLink).toHaveBeenCalledWith(
      expect.anything(),
      'link-hash-1',
      {
        breezeMfaVerified: true,
        expectedUserId: 'user-123',
        capability: expect.objectContaining({ transitionId: 'transition-1', generation: 1 }),
      },
    );
    // The temp token was consumed; the password-login mint must NOT run.
    expect(redisMock.del).toHaveBeenCalledWith('mfa:pending:temp-token');
    expect(createTokenPair).not.toHaveBeenCalled();
  });

  it('rejects the passkey link continuation with the distinct sso_link_expired code when the finalizer refuses', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey', ssoLinkTokenHash: 'link-hash-1' }));
    dbState.selectQueue.push(
      [user],
      [{
        id: 'credential-row-1',
        userId: 'user-123',
        credentialId: 'credential-1',
        publicKey: 'public-key',
        counter: 0,
        transports: ['internal'],
        disabledAt: null,
      }],
      [{ partnerId: 'partner-123', roleId: 'role-123' }],
    );
    vi.mocked(finalizeSsoPendingLink).mockResolvedValue({ ok: false, error: 'link_expired' } as any);

    const res = await app.request('/auth/mfa/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tempToken: 'temp-token',
        credential: { id: 'credential-1', response: {} },
      }),
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'sso_link_expired' });
    expect(createTokenPair).not.toHaveBeenCalled();
  });

  // (e) /mfa/passkey/options guards.
  it('returns 401 from passkey options when the pending challenge did not authorize passkey', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({
      mfaMethod: 'totp',
      passkeyAvailable: false,
      allowedMethods: { totp: true, sms: false, passkey: false },
    }));

    const res = await app.request('/auth/mfa/passkey/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tempToken: 'temp-token' }),
    });

    expect(res.status).toBe(401);
    expect(passkeyMocks.generatePasskeyAuthenticationOptions).not.toHaveBeenCalled();
  });

  it('returns 400 from passkey options when the account has no registered passkeys', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    dbState.selectQueue.push(
      [user],
      [{ partnerId: 'partner-123', roleId: 'role-123' }],
      [],
    );

    const res = await app.request('/auth/mfa/passkey/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tempToken: 'temp-token' }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/no passkeys/i) });
    expect(passkeyMocks.generatePasskeyAuthenticationOptions).not.toHaveBeenCalled();
  });

  // (f) register/verify must NOT clobber an existing TOTP/SMS factor's method.
  it('does not overwrite an existing TOTP factor method when registering a passkey', async () => {
    // SR2-20: this account is already MFA-protected (has TOTP), so
    // register/verify requires a fresh existing-factor step-up grant.
    // Query order: userIsMfaProtected (gate) first, then #4018's
    // resolveEnrollmentStepUp terminal read (passwordHash — this is a password
    // account, so it is a no-op), then the terminal route's live enrollment
    // state read.
    dbState.selectQueue.push([{ mfaEnabled: true, passkeyCount: 0 }]);
    dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);
    dbState.selectQueue.push([{ mfaEnabled: true, mfaSecret: 'enc-secret', mfaMethod: 'totp' }]);
    vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(true);

    const res = await app.request('/auth/passkeys/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ credential: { id: 'credential-1', response: {} }, stepUpGrantId: 'grant-1' }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      passkey: { id: 'passkey-credential-1', name: 'Passkey' },
    });
    // The users UPDATE enables MFA but must leave mfaMethod untouched.
    const userUpdate = dbState.updateSets.find((set) => 'mfaEnabled' in set);
    expect(userUpdate).toBeDefined();
    expect(userUpdate).toMatchObject({ mfaEnabled: true });
    expect(userUpdate).not.toHaveProperty('mfaMethod');
  });

  // #10650 invariant: the first-passkey branch turns MFA ON with passkey as the
  // primary. A dormant secret left from an earlier MFA-off transition must not
  // come back as a "backup" authenticator the user never chose.
  it('clears any dormant TOTP secret when the first passkey turns MFA on', async () => {
    dbState.selectQueue.push([{ mfaEnabled: false, passkeyCount: 0 }]);
    dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);
    dbState.selectQueue.push([{ mfaEnabled: false, mfaSecret: 'enc-dormant-secret', mfaMethod: null }]);

    const res = await app.request('/auth/passkeys/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ credential: { id: 'credential-1', response: {} } }),
    });

    expect(res.status).toBe(200);
    const userUpdate = dbState.updateSets.find((set) => 'mfaEnabled' in set);
    expect(userUpdate).toMatchObject({ mfaEnabled: true, mfaMethod: 'passkey', mfaSecret: null });
  });

  it('rejects registering a passkey on an already-protected account without a step-up grant', async () => {
    dbState.selectQueue.push([{ mfaEnabled: true, passkeyCount: 0 }]);

    const res = await app.request('/auth/passkeys/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ credential: { id: 'credential-1', response: {} } }),
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toMatchObject({ error: 'existing_factor_step_up_required' });
    expect(dbState.updateSets).toHaveLength(0);
  });

  it('makes passkey the primary MFA method when the user has no existing factor', async () => {
    // SR2-20: no-factor account — initial enrollment stays password-only, no
    // step-up grant required. #4018 adds the passwordHash read between the
    // gate and the transaction's own "current MFA" read.
    dbState.selectQueue.push([{ mfaEnabled: false, passkeyCount: 0 }]);
    dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);
    dbState.selectQueue.push([{ mfaSecret: null, mfaMethod: null }]);

    const res = await app.request('/auth/passkeys/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ credential: { id: 'credential-1', response: {} } }),
    });

    expect(res.status).toBe(200);
    const userUpdate = dbState.updateSets.find((set) => 'mfaEnabled' in set);
    expect(userUpdate).toMatchObject({ mfaEnabled: true, mfaMethod: 'passkey' });
  });

  // (g) DELETE branches.
  it('blocks deleting a passkey when the current-password step-up fails', async () => {
    vi.mocked(verifyPassword).mockResolvedValueOnce(false);
    dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);

    const res = await app.request('/auth/passkeys/credential-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'wrong-password', stepUpGrantId: '10000000-0000-4000-8000-000000000009' }),
    });

    expect(res.status).toBe(400);
    // No passkey delete and no users update should run when the password is wrong.
    expect(dbState.updateSets).toHaveLength(0);
  });

  it('switches the primary method to SMS when deleting the last passkey and SMS remains', async () => {
    vi.mocked(verifyPassword).mockResolvedValueOnce(true);
    dbState.selectQueue.push(
      [{ passwordHash: '$argon2id$hash' }],
      [{ id: 'credential-1', userId: 'user-123' }],
      [{ passkeyCount: 1, hasTotp: false, hasSms: true, currentMfaMethod: 'passkey', forceMfa: false, orgRequiresMfa: false }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
      [{ passkeyCount: 1, hasTotp: false, hasSms: true, currentMfaMethod: 'passkey' }],
    );

    const res = await app.request('/auth/passkeys/credential-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: '10000000-0000-4000-8000-000000000009' }),
    });

    expect(res.status).toBe(200);
    expect(dbState.updateSets).toContainEqual(expect.objectContaining({
      mfaEnabled: true,
      mfaMethod: 'sms',
    }));
  });

  it('disables MFA when deleting the only passkey and no other factor remains', async () => {
    vi.mocked(verifyPassword).mockResolvedValueOnce(true);
    dbState.selectQueue.push(
      [{ passwordHash: '$argon2id$hash' }],
      [{ id: 'credential-1', userId: 'user-123' }],
      [{ passkeyCount: 1, hasTotp: false, hasSms: false, currentMfaMethod: 'passkey', forceMfa: false, orgRequiresMfa: false }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
      [{ passkeyCount: 1, hasTotp: false, hasSms: false, currentMfaMethod: 'passkey' }],
    );

    const res = await app.request('/auth/passkeys/credential-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: '10000000-0000-4000-8000-000000000009' }),
    });

    expect(res.status).toBe(200);
    expect(dbState.updateSets).toContainEqual(expect.objectContaining({
      mfaEnabled: false,
      mfaMethod: null,
      mfaRecoveryCodes: null,
    }));
  });

  // #10650 invariant: a TOTP secret survives only while MFA is on with a
  // TOTP/passkey primary. Switching MFA off here must not leave a dormant
  // secret that a later first-passkey enrollment would resurrect as a backup.
  it('clears a policy-disallowed TOTP secret in the same UPDATE when deleting the last passkey switches MFA off', async () => {
    vi.mocked(verifyPassword).mockResolvedValueOnce(true);
    const totpDisallowed = {
      required: false,
      allowedMethods: { totp: false, sms: true, passkey: true },
      idpStepUpAllowed: false,
      pendingEnrollment: null,
      source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: false, graceWindow: 'none' as const },
    };
    vi.mocked(getEffectiveMfaPolicy).mockResolvedValue(totpDisallowed);
    dbState.selectQueue.push(
      [{ passwordHash: '$argon2id$hash' }],
      [{ id: 'credential-1', userId: 'user-123' }],
      [{ passkeyCount: 1, hasTotp: true, hasSms: false, currentMfaMethod: 'passkey' }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
      [{ passkeyCount: 1, hasTotp: true, hasSms: false, currentMfaMethod: 'passkey' }],
    );

    const res = await app.request('/auth/passkeys/credential-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: '10000000-0000-4000-8000-000000000009' }),
    });

    expect(res.status).toBe(200);
    const userUpdate = dbState.updateSets.find((set) => 'mfaEnabled' in set);
    expect(userUpdate).toMatchObject({
      mfaEnabled: false,
      mfaMethod: null,
      mfaRecoveryCodes: null,
      mfaSecret: null,
    });
  });

  it('keeps an allowed backup TOTP secret and promotes it when the last passkey is deleted', async () => {
    vi.mocked(verifyPassword).mockResolvedValueOnce(true);
    dbState.selectQueue.push(
      [{ passwordHash: '$argon2id$hash' }],
      [{ id: 'credential-1', userId: 'user-123' }],
      [{ passkeyCount: 1, hasTotp: true, hasSms: false, currentMfaMethod: 'passkey' }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
      [{ mfaEnabled: true, passkeyCount: 1 }],
      [{ passkeyCount: 1, hasTotp: true, hasSms: false, currentMfaMethod: 'passkey' }],
    );

    const res = await app.request('/auth/passkeys/credential-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: '10000000-0000-4000-8000-000000000009' }),
    });

    expect(res.status).toBe(200);
    const userUpdate = dbState.updateSets.find((set) => 'mfaEnabled' in set);
    expect(userUpdate).toMatchObject({ mfaEnabled: true, mfaMethod: 'totp' });
    expect(userUpdate).not.toHaveProperty('mfaSecret');
    expect(userUpdate).not.toHaveProperty('mfaRecoveryCodes');
  });

  // #4045: DELETE /passkeys/:id was password-only on its "user at the
  // keyboard" leg, so a passwordless SSO account could register a passkey
  // (#4041) but never remove one. It now also takes a fresh IdP re-auth grant
  // minted for `sso_reauth_manage_factor` — NEVER the `enroll_first_factor`
  // grant — and the existing-factor `delete_passkey` grant stays mandatory.
  describe('#4045 SSO re-auth road on passkey deletion', () => {
    const SSO_GRANT = '11111111-1111-4111-8111-111111111111';
    const FACTOR_GRANT = '10000000-0000-4000-8000-000000000009';
    const opOf = (call: unknown[]) => (call[1] as { operation: string }).operation;
    const callsFor = (fn: typeof validateStepUpGrant, op: string) =>
      vi.mocked(fn).mock.calls.filter((call) => opOf(call) === op);
    const del = (body: Record<string, unknown>) => app.request('/auth/passkeys/credential-1', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify(body),
    });

    it('deletes with an SSO re-auth grant PLUS the delete_passkey factor grant, spending each once', async () => {
      dbState.selectQueue.push(
        [{ passwordHash: null }], // resolveFactorManagementStepUp road probe
        [{ mfaEnabled: true, passkeyCount: 2 }], // its userIsMfaProtected
        [{ mfaEnabled: true, passkeyCount: 2 }], // enforceExistingFactorStepUp (validate)
        [{ id: 'credential-1', userId: 'user-123' }],
        [{ passkeyCount: 2, hasTotp: true, hasSms: false, currentMfaMethod: 'totp' }],
        [{ mfaEnabled: true, passkeyCount: 2 }], // enforceExistingFactorStepUp (consume)
        [{ mfaEnabled: true, passkeyCount: 2 }], // consumeFactorManagementReauthGrant
        [{ passkeyCount: 2, hasTotp: true, hasSms: false, currentMfaMethod: 'totp' }],
      );

      const res = await del({ ssoReauthGrantId: SSO_GRANT, stepUpGrantId: FACTOR_GRANT });

      expect(res.status).toBe(200);
      expect(verifyPassword).not.toHaveBeenCalled();
      expect(callsFor(validateStepUpGrant, 'sso_reauth_manage_factor')).toEqual([
        [SSO_GRANT, expect.objectContaining({ userId: 'user-123', sid: 'session-123' })],
      ]);
      expect(callsFor(consumeStepUpGrant, 'sso_reauth_manage_factor')).toHaveLength(1);
      expect(callsFor(consumeStepUpGrant, 'delete_passkey')).toHaveLength(1);
      expect(callsFor(validateStepUpGrant, 'enroll_first_factor')).toHaveLength(0);
    });

    it('answers a passwordless caller with no proof with an actionable sso_reauth_required', async () => {
      dbState.selectQueue.push([{ passwordHash: null }]);

      const res = await del({ stepUpGrantId: FACTOR_GRANT });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'sso_reauth_required', reauthUrl: '/sso/reauth/start' });
      expect(beginAuthIssuance).not.toHaveBeenCalled();
    });

    it('still demands the delete_passkey factor grant — the SSO grant never stands in for it', async () => {
      dbState.selectQueue.push(
        [{ passwordHash: null }],
        [{ mfaEnabled: true, passkeyCount: 2 }],
        [{ id: 'credential-1', userId: 'user-123' }],
        [{ passkeyCount: 2, hasTotp: true, hasSms: false }],
        [{ mfaEnabled: true, passkeyCount: 2 }],
      );

      const res = await del({ ssoReauthGrantId: SSO_GRANT });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(beginAuthIssuance).not.toHaveBeenCalled();
    });

    it('rejects a stale/reused/foreign SSO grant with sso_reauth_grant_expired', async () => {
      dbState.selectQueue.push(
        [{ passwordHash: null }],
        [{ mfaEnabled: true, passkeyCount: 2 }],
      );
      vi.mocked(validateStepUpGrant).mockResolvedValue(false);

      const res = await del({ ssoReauthGrantId: SSO_GRANT, stepUpGrantId: FACTOR_GRANT });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'sso_reauth_grant_expired', reauthUrl: '/sso/reauth/start' });
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(dbState.updateSets).toHaveLength(0);
    });

    it('refuses an SSO grant from an account that HAS a password (opaque, grant untouched)', async () => {
      dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);

      const res = await del({ ssoReauthGrantId: SSO_GRANT, stepUpGrantId: FACTOR_GRANT });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_credentials' });
      expect(validateStepUpGrant).not.toHaveBeenCalled();
    });

    it('writes nothing when the SSO grant was spent between gate and write (reuse race)', async () => {
      dbState.selectQueue.push(
        [{ passwordHash: null }],
        [{ mfaEnabled: true, passkeyCount: 2 }],
        [{ mfaEnabled: true, passkeyCount: 2 }],
        [{ id: 'credential-1', userId: 'user-123' }],
        [{ passkeyCount: 2, hasTotp: true, hasSms: false, currentMfaMethod: 'totp' }],
        [{ mfaEnabled: true, passkeyCount: 2 }],
        [{ mfaEnabled: true, passkeyCount: 2 }],
      );
      vi.mocked(consumeStepUpGrant).mockImplementation(async (_id, bind) => bind.operation !== 'sso_reauth_manage_factor');

      const res = await del({ ssoReauthGrantId: SSO_GRANT, stepUpGrantId: FACTOR_GRANT });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'sso_reauth_grant_expired' });
      expect(dbState.updateSets).toHaveLength(0);
      expect(cancelAuthIssuance).toHaveBeenCalledTimes(1);
    });
  });

  // #7369: a passwordless SSO account that already holds a passkey could not
  // add a second one. resolveEnrollmentStepUp refused its SSO grant outright
  // once the account was protected, and it has no password for the other road,
  // so the SR2-20 existing-factor proof was never even reached. The grant the
  // callback mints for a protected account (`sso_reauth_manage_factor`) now
  // stands in for the password leg; the `add_factor` existing-factor grant
  // stays mandatory and must be fresh.
  describe('#7369 passwordless account holding a passkey adds a second one', () => {
    const SSO_GRANT = '11111111-1111-4111-8111-111111111111';
    const FACTOR_GRANT = '10000000-0000-4000-8000-000000000009';
    const opOf = (call: unknown[]) => (call[1] as { operation: string }).operation;
    const callsFor = (fn: typeof validateStepUpGrant, op: string) =>
      vi.mocked(fn).mock.calls.filter((call) => opOf(call) === op);

    // Grant store keyed by id -> minted operation; mirrors bindsMatch, which
    // fails closed on any operation mismatch.
    function useGrants(grants: Record<string, string>) {
      const store = new Map(Object.entries(grants));
      vi.mocked(validateStepUpGrant).mockImplementation(async (id, bind) => store.get(id) === bind.operation);
      vi.mocked(consumeStepUpGrant).mockImplementation(async (id, bind) => {
        const op = store.get(id);
        store.delete(id);
        return op === bind.operation;
      });
      return store;
    }

    const PROTECTED = { mfaEnabled: true, passkeyCount: 1 };
    const post = (path: string, body: Record<string, unknown>) => app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify(body),
    });

    function queueOptionsReads(factorState: Record<string, unknown> = PROTECTED) {
      dbState.selectQueue.push(
        [{ passwordHash: null }], // resolveEnrollmentStepUp road probe
        [factorState], // its userIsMfaProtected
        [factorState], // enforceExistingFactorStepUp's userIsMfaProtected
        [], // listActivePasskeys
      );
    }

    function queueVerifyReads() {
      dbState.selectQueue.push(
        [PROTECTED], // enforceExistingFactorStepUp's userIsMfaProtected (consume)
        [{ passwordHash: null }], // resolveEnrollmentStepUp road probe
        [PROTECTED], // its userIsMfaProtected
        [{ mfaEnabled: true, mfaSecret: null, mfaMethod: 'passkey' }], // live enrollment state
      );
    }

    it('register/options SUCCEEDS with the SSO manage grant PLUS a fresh add_factor grant (validates both, spends neither)', async () => {
      queueOptionsReads();
      useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor', [FACTOR_GRANT]: 'add_factor' });

      const res = await post('/auth/passkeys/register/options', { ssoReauthGrantId: SSO_GRANT, stepUpGrantId: FACTOR_GRANT });

      expect(res.status).toBe(200);
      expect(verifyPassword).not.toHaveBeenCalled();
      expect(callsFor(validateStepUpGrant, 'sso_reauth_manage_factor')).toEqual([
        [SSO_GRANT, expect.objectContaining({ userId: 'user-123', sid: 'session-123' })],
      ]);
      expect(callsFor(validateStepUpGrant, 'add_factor')).toEqual([
        [FACTOR_GRANT, expect.objectContaining({ userId: 'user-123', sid: 'session-123' })],
      ]);
      expect(callsFor(validateStepUpGrant, 'enroll_first_factor')).toHaveLength(0);
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(passkeyMocks.generatePasskeyRegistrationOptions).toHaveBeenCalled();
    });

    it('register/options still demands the existing-factor proof — the SSO grant alone gets the SR2-20 step-up 403', async () => {
      queueOptionsReads();
      useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor' });

      const res = await post('/auth/passkeys/register/options', { ssoReauthGrantId: SSO_GRANT });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
      expect(passkeyMocks.generatePasskeyRegistrationOptions).not.toHaveBeenCalled();
    });

    it('register/options refuses a stale add_factor proof (expired, replayed, or minted before a factor change)', async () => {
      queueOptionsReads();
      useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor' }); // FACTOR_GRANT is no longer live

      const res = await post('/auth/passkeys/register/options', { ssoReauthGrantId: SSO_GRANT, stepUpGrantId: FACTOR_GRANT });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
      expect(passkeyMocks.generatePasskeyRegistrationOptions).not.toHaveBeenCalled();
    });

    it('register/verify writes the second passkey, spending each grant exactly once', async () => {
      queueVerifyReads();
      const grants = useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor', [FACTOR_GRANT]: 'add_factor' });

      const res = await post('/auth/passkeys/register/verify', {
        credential: { id: 'credential-1', response: {} },
        ssoReauthGrantId: SSO_GRANT,
        stepUpGrantId: FACTOR_GRANT,
      });

      expect(res.status).toBe(200);
      expect(callsFor(consumeStepUpGrant, 'add_factor')).toHaveLength(1);
      expect(callsFor(consumeStepUpGrant, 'sso_reauth_manage_factor')).toHaveLength(1);
      expect(grants.size).toBe(0);
      expect(completeAdditionalMfaFactorEnrollment).toHaveBeenCalledTimes(1);
      expect(completeInitialMfaEnrollment).not.toHaveBeenCalled();
    });

    it('register/verify writes nothing when the add_factor proof went stale between options and verify', async () => {
      dbState.selectQueue.push([PROTECTED]); // enforceExistingFactorStepUp's userIsMfaProtected (consume)
      const grants = useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor' });

      const res = await post('/auth/passkeys/register/verify', {
        credential: { id: 'credential-1', response: {} },
        ssoReauthGrantId: SSO_GRANT,
        stepUpGrantId: FACTOR_GRANT,
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
      // The SSO grant is not burned by a request that never reached the write.
      expect(grants.has(SSO_GRANT)).toBe(true);
      expect(completeAdditionalMfaFactorEnrollment).not.toHaveBeenCalled();
    });

    it('a passwordless account with NO factor is unchanged: its manage grant is refused, only enroll_first_factor works', async () => {
      queueOptionsReads({ mfaEnabled: false, passkeyCount: 0 });
      useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor' });

      const res = await post('/auth/passkeys/register/options', { ssoReauthGrantId: SSO_GRANT });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'enrollment_grant_expired' });
      expect(callsFor(validateStepUpGrant, 'enroll_first_factor')).toHaveLength(1);
      expect(passkeyMocks.generatePasskeyRegistrationOptions).not.toHaveBeenCalled();
    });
  });

  // #5038: adding a passkey to an ALREADY-PROTECTED account and deleting a
  // passkey both used to run through invalidateMfaAssuranceAfterFactorChange,
  // which bumps mfa_epoch and revokes every refresh family WITHOUT re-issuing
  // the actor. The caller's own next request then 401s on the stale `mep`, its
  // refresh fails against a family revoked in the same transaction, and the web
  // client hard-redirects to /login?reason=session-expired — the user is signed
  // out by the very action they just took. Same class #4934/#5008 fixed for
  // /mfa/disable: evict every OTHER session, keep the caller.
  describe('#5038 passkey factor writes keep the calling session', () => {
    // Query order for register/verify on a protected account: the
    // userIsMfaProtected gate, #4018's resolveEnrollmentStepUp passwordHash
    // read, then the terminal route's live enrollment-state read.
    function queueProtectedRegisterReads() {
      dbState.selectQueue.push([{ mfaEnabled: true, passkeyCount: 1 }]);
      dbState.selectQueue.push([{ passwordHash: '$argon2id$hash' }]);
      dbState.selectQueue.push([{ mfaEnabled: true, mfaSecret: 'enc-secret', mfaMethod: 'totp' }]);
      vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(true);
    }

    function registerSecondPasskey() {
      return app.request('/auth/passkeys/register/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
        body: JSON.stringify({ credential: { id: 'credential-1', response: {} }, stepUpGrantId: 'grant-1' }),
      });
    }

    // The deletion proof and serialized factor write both read the live state.
    // Keep the replacement-session assertions alongside the
    // purpose/resource-bound proof and locked factor-count fixtures.
    function queueDeleteReads(state: Record<string, unknown> = {}) {
      vi.mocked(verifyPassword).mockResolvedValueOnce(true);
      vi.mocked(validateStepUpGrant).mockResolvedValueOnce(true);
      vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(true);
      const live = { passkeyCount: 2, hasTotp: true, hasSms: false, currentMfaMethod: 'totp', forceMfa: false, orgRequiresMfa: false, ...state };
      dbState.selectQueue.push(
        [{ passwordHash: '$argon2id$hash' }],
        [{ mfaEnabled: true, passkeyCount: live.passkeyCount }],
        [{ id: 'credential-1', userId: 'user-123' }],
        [live],
        [{ mfaEnabled: true, passkeyCount: live.passkeyCount }],
        [live],
      );
    }

    function deletePasskey() {
      return app.request('/auth/passkeys/credential-1', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
        body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: '11111111-1111-4111-8111-111111111111' }),
      });
    }

    it('re-issues the caller when a second passkey is added to a protected account', async () => {
      queueProtectedRegisterReads();

      const res = await registerSecondPasskey();

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        success: true,
        passkey: { id: 'passkey-credential-1' },
        mfaEnabled: true,
        mfaMethod: 'totp',
        // The replacement access token is what keeps the caller authenticated
        // past its own epoch bump.
        tokens: { accessToken: 'replacement-access-token', expiresInSeconds: 900 },
      });
      // Adding a SECOND factor must not rotate the account's existing recovery
      // codes — there is no one-time secret in this response.
      expect(body.recoveryCodes).toBeUndefined();
      // ...and the rotated refresh cookie is what survives the family revoke.
      expect(res.headers.get('set-cookie') ?? '').toContain('replacement-refresh-token');

      expect(completeAdditionalMfaFactorEnrollment).toHaveBeenCalledTimes(1);
      const input = vi.mocked(completeAdditionalMfaFactorEnrollment).mock.calls[0]?.[0] as any;
      expect(input).toMatchObject({ userId: 'user-123', revokeReason: 'passkey-register' });
      // A secondary addition installs NO code set.
      expect(input.recoveryCodes).toBeUndefined();
      expect(input.recoveryCodeHashes).toBeUndefined();
    });

    it('does not clear the session cookies when a second passkey is added', async () => {
      queueProtectedRegisterReads();

      const res = await registerSecondPasskey();

      expect(res.status).toBe(200);
      const cookies = res.headers.getSetCookie?.() ?? [];
      expect(cookies.length).toBeGreaterThan(0);
      for (const cookie of cookies) {
        // A cleared cookie is `<name>=; ... Max-Age=0` — the shape the eviction
        // path used to leave the browser with.
        expect(cookie).not.toContain('Max-Age=0');
        expect(cookie).not.toMatch(/breeze_(refresh|csrf)_token=;/);
      }
      expect(cookies.find((cookie) => cookie.startsWith('breeze_refresh_token=')))
        .toContain('replacement-refresh-token');
    });

    // SR-001 + the "carry forward, never elevate" rule: the replacement inherits
    // the SIGNED `mdid` binding (never the forgeable header) and the caller's
    // own assurance claim.
    it('carries the signed binding and the caller assurance into the replacement', async () => {
      vi.mocked(authMiddleware).mockImplementationOnce(((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          orgId: 'org-5',
          partnerId: 'partner-2',
          scope: 'organization',
          token: { sid: 'session-123', mfa: true, mfa_src: 'factor', aep: 4, mep: 9, mdid: 'signed-device-1', roleId: 'role-7' },
        });
        return next();
      }) as never);
      queueProtectedRegisterReads();

      const res = await app.request('/auth/passkeys/register/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer access-token',
          'x-breeze-mobile-device-id': 'forged-device-header',
        },
        body: JSON.stringify({ credential: { id: 'credential-1', response: {} }, stepUpGrantId: 'grant-1' }),
      });

      expect(res.status).toBe(200);
      const input = vi.mocked(completeAdditionalMfaFactorEnrollment).mock.calls[0]?.[0] as any;
      expect(input.expectedAuthEpoch).toBe(4);
      expect(input.expectedMfaEpoch).toBe(9);
      expect(input.identity).toMatchObject({
        userId: 'user-123',
        roleId: 'role-7',
        orgId: 'org-5',
        partnerId: 'partner-2',
        scope: 'organization',
        mfa: true,
        // Carried verbatim from the caller's signed token, never recomputed.
        mfaSrc: 'factor',
        mobileDeviceId: 'signed-device-1',
      });
      expect(input.identity.mobileDeviceId).not.toBe('forged-device-header');
    });

    // Post-commit: the passkey is already registered and every other session is
    // already dead, so a failure installing the replacement must not turn a
    // completed registration into a 500 the user retries.
    it('still reports the registration when the replacement session install fails', async () => {
      queueProtectedRegisterReads();
      vi.mocked(bindIssuedUserSession).mockRejectedValueOnce(new Error('redis down'));

      const res = await registerSecondPasskey();

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body).toMatchObject({ mfaEnabled: true, mfaMethod: 'totp' });
      // Discriminating even though a pre-fix route also answers 200 with no
      // tokens: the install has to have been ATTEMPTED for its failure to be
      // the reason they are missing.
      expect(bindIssuedUserSession).toHaveBeenCalledTimes(1);
      // The refresh JTI was never bound, so the access token would die at its
      // first refresh — withhold it rather than sell the caller a few minutes.
      expect(body.tokens).toBeUndefined();
    });

    it('surfaces a lost issuance race on registration as 409', async () => {
      queueProtectedRegisterReads();
      vi.mocked(completeAdditionalMfaFactorEnrollment).mockRejectedValueOnce(new AuthIssuanceConflictError());

      const res = await registerSecondPasskey();

      expect(res.status).toBe(409);
      expect(cancelAuthIssuance).toHaveBeenCalledTimes(1);
    });

    it('re-issues the caller when a passkey is deleted', async () => {
      queueDeleteReads();

      const res = await deletePasskey();

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        mfaEnabled: true,
        mfaMethod: 'totp',
        success: true,
        tokens: { accessToken: 'replacement-access-token', expiresInSeconds: 900 },
      });
      expect(res.headers.get('set-cookie') ?? '').toContain('replacement-refresh-token');

      expect(completeMfaFactorRemoval).toHaveBeenCalledTimes(1);
      const input = vi.mocked(completeMfaFactorRemoval).mock.calls[0]?.[0] as any;
      expect(input).toMatchObject({ userId: 'user-123', revokeReason: 'passkey-delete' });
      // This caller's token predates the claim, so the re-mint carries none —
      // absent stays absent, it is never recomputed into a source.
      expect(input.identity).toMatchObject({ mfa: true });
      expect(input.identity.mfaSrc).toBeUndefined();
      expect(input.recoveryCodes).toBeUndefined();
      expect(input.recoveryCodeHashes).toBeUndefined();
    });

    it('does not clear the session cookies when a passkey is deleted', async () => {
      queueDeleteReads();

      const res = await deletePasskey();

      expect(res.status).toBe(200);
      const cookies = res.headers.getSetCookie?.() ?? [];
      expect(cookies.length).toBeGreaterThan(0);
      for (const cookie of cookies) {
        expect(cookie).not.toContain('Max-Age=0');
        expect(cookie).not.toMatch(/breeze_(refresh|csrf)_token=;/);
      }
      expect(cookies.find((cookie) => cookie.startsWith('breeze_refresh_token=')))
        .toContain('replacement-refresh-token');
    });

    // Removing the LAST factor leaves the account unprotected — the caller keeps
    // whatever assurance it already had (a fresh login would mint `mfa` true
    // vacuously once mfa_enabled is false), and is still not evicted.
    it('re-issues the caller when the last passkey is deleted and MFA turns off', async () => {
      queueDeleteReads({ passkeyCount: 1, hasTotp: false, hasSms: false, currentMfaMethod: 'passkey' });

      const res = await deletePasskey();

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        mfaEnabled: false,
        mfaMethod: null,
        success: true,
        tokens: { accessToken: 'replacement-access-token' },
      });
      expect(dbState.updateSets).toContainEqual(expect.objectContaining({
        mfaEnabled: false,
        mfaMethod: null,
      }));
    });

    it('still reports the deletion when the replacement session install fails', async () => {
      queueDeleteReads();
      vi.mocked(bindIssuedUserSession).mockRejectedValueOnce(new Error('redis down'));

      const res = await deletePasskey();

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body).toMatchObject({ mfaEnabled: true, mfaMethod: 'totp' });
      expect(bindIssuedUserSession).toHaveBeenCalledTimes(1);
      expect(body.tokens).toBeUndefined();
    });

    // Every other beginAuthIssuance caller in this repo asserts the 428 the
    // shared admission helper answers when the client's auth binding must be
    // rotated before a session can be issued (login.test.ts, invite.test.ts,
    // cfAccessRedirectLogin.test.ts). These two call sites are new, so they get
    // the same guard: a regression in the wiring — a dropped
    // `if (!response) throw error` fallback, or a branch that forgets to cancel
    // the capability — would otherwise go unnoticed.
    it('answers 428 and writes nothing when the binding must be rotated before registration', async () => {
      queueProtectedRegisterReads();
      vi.mocked(beginAuthIssuance).mockRejectedValueOnce(
        // The real constructor takes (replacement, reason); this suite's mock
        // class only stores the first, so the reason is a placeholder.
        new AuthBindingRotationRequiredError({ id: 'binding-2' } as never, 'rotation-required' as never),
      );

      const res = await registerSecondPasskey();

      expect(res.status).toBe(428);
      expect(await res.json()).toMatchObject({ reason: 'auth_binding_rotation_required' });
      expect(completeAdditionalMfaFactorEnrollment).not.toHaveBeenCalled();
      // Nothing was admitted, so there is no capability to cancel.
      expect(cancelAuthIssuance).not.toHaveBeenCalled();
      expect(dbState.updateSets).toHaveLength(0);
    });

    it('answers 428 and deletes nothing when the binding must be rotated before deletion', async () => {
      queueDeleteReads();
      vi.mocked(beginAuthIssuance).mockRejectedValueOnce(
        // The real constructor takes (replacement, reason); this suite's mock
        // class only stores the first, so the reason is a placeholder.
        new AuthBindingRotationRequiredError({ id: 'binding-2' } as never, 'rotation-required' as never),
      );

      const res = await deletePasskey();

      expect(res.status).toBe(428);
      expect(await res.json()).toMatchObject({ reason: 'auth_binding_rotation_required' });
      expect(completeMfaFactorRemoval).not.toHaveBeenCalled();
      expect(cancelAuthIssuance).not.toHaveBeenCalled();
      expect(dbState.updateSets).toHaveLength(0);
    });

    it('surfaces a lost issuance race on deletion as 409 without deleting the passkey', async () => {
      queueDeleteReads();
      vi.mocked(completeMfaFactorRemoval).mockRejectedValueOnce(new AuthIssuanceConflictError());

      const res = await deletePasskey();

      expect(res.status).toBe(409);
      expect(cancelAuthIssuance).toHaveBeenCalledTimes(1);
    });
  });

  // mfa.ts guard: a passkey pending session must be routed to passkey verification.
  it('rejects /mfa/verify (TOTP path) for a pending passkey MFA session', async () => {
    redisMock.get.mockResolvedValueOnce(pendingMfaJson({ mfaMethod: 'passkey' }));
    // user lookup inside /mfa/verify happens before the passkey guard returns,
    // so provide the user row. SR2-06 now also hoists a
    // resolveCurrentUserTokenContext call ahead of the passkey guard (reused
    // for the method-allowed policy check and the eventual mint), so a
    // partner-membership row is needed too — otherwise the membership-less
    // user would hit NoTenantMembershipError before ever reaching the guard.
    dbState.selectQueue.push([user], [{ partnerId: 'partner-123', roleId: 'role-123' }]);

    const res = await app.request('/auth/mfa/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tempToken: 'temp-token', code: '123456' }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/use passkey verification/i) });
    expect(createTokenPair).not.toHaveBeenCalled();
  });

  // PATCH /passkeys/:id rename.
  it('renames a passkey and returns the updated row', async () => {
    dbState.selectQueue.push([{ ...insertedPasskeyRow, name: 'Old Name' }]);
    dbState.updateReturningQueue.push([{ ...insertedPasskeyRow, name: 'New Name' }]);

    const res = await app.request('/auth/passkeys/passkey-credential-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ name: 'New Name' }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, passkey: { name: 'New Name' } });
    expect(dbState.updateSets).toContainEqual(expect.objectContaining({ name: 'New Name' }));
  });

  it('returns 404 renaming a passkey the user does not own', async () => {
    dbState.selectQueue.push([]);

    const res = await app.request('/auth/passkeys/passkey-credential-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer access-token' },
      body: JSON.stringify({ name: 'New Name' }),
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/not found/i) });
    expect(dbState.updateSets).toHaveLength(0);
  });
});
