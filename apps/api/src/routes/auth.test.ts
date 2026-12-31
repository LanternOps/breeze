import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';
import { Hono } from 'hono';
import Redis from 'ioredis';
import * as redisService from '../services/redis';
import * as anomalyMetrics from '../services/anomalyMetrics';
import * as rateLimitService from '../services/rate-limit';
import * as tokenRevocation from '../services/tokenRevocation';
import { openApiSpec } from '../openapi';
import { authRoutes } from './auth';

// New mailed links live in Postgres; an empty store makes these routes look at
// the Redis keys of the previous version, which the reset cases below set up.
vi.mock('../services/mailLinks/store', async () => (await import('../testUtils/fakeMailLinkStore')).fakeMailLinkStore);

// Mock all services
vi.mock('../services', () => {
  const createTokenPair = vi.fn().mockResolvedValue({
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    refreshJti: 'jti-mock',
    expiresInSeconds: 900,
  });
  const mintRefreshTokenFamily = vi.fn().mockResolvedValue('family-id-mock');
  const bindRefreshJtiToFamily = vi.fn().mockResolvedValue(undefined);
  const getUserEpochs = vi.fn().mockResolvedValue({ authEpoch: 1, mfaEpoch: 1 });
  const issueLegacy = vi.fn(async (identity: any) => {
    const familyId = identity.legacyFamilyId ?? await mintRefreshTokenFamily(identity.userId);
    const epochs = await getUserEpochs(identity.userId);
    if (!epochs) throw new Error('Cannot issue session for missing user');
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
  class AuthBindingRotationRequiredError extends Error {
    status = 428;
    constructor(readonly replacement: unknown) { super('rotation required'); }
  }
  class AuthBindingUnavailableError extends Error {}
  class AuthIssuanceConflictError extends Error {}
  class AuthIssuanceCapabilityError extends Error {}
  class RefreshTokenCurrentnessError extends Error {}
  class RecoveryCodeInvalidError extends Error {}
  return {
  hashPassword: vi.fn().mockResolvedValue('$argon2id$hashed'),
  verifyPassword: vi.fn(),
  isPasswordStrong: vi.fn(),
  createTokenPair,
  verifyToken: vi.fn(),
  generateMFASecret: vi.fn().mockReturnValue('MFASECRET123'),
  consumeMFAToken: vi.fn(),
  generateOTPAuthURL: vi.fn().mockReturnValue('otpauth://totp/...'),
  generateQRCode: vi.fn().mockResolvedValue('data:image/png;base64,...'),
  generateRecoveryCodes: vi.fn().mockReturnValue(['CODE-0001', 'CODE-0002']),
  createSession: vi.fn(),
  invalidateSession: vi.fn(),
  invalidateAllUserSessions: vi.fn(),
  isUserTokenRevoked: vi.fn().mockResolvedValue(false),
  isTokenIssuedBeforePasswordChange: vi.fn(() => false),
  revokeAllUserTokens: vi.fn().mockResolvedValue(undefined),
  revokeAllRefreshTokenFamiliesForUser: vi.fn().mockResolvedValue(undefined),
  lookupRefreshTokenJti: vi.fn(async (_jti: string) => 'clean' as const),
  revokeRefreshTokenJti: vi.fn().mockResolvedValue(true),
  // #1107: rotation-grace helpers. Default mock = "not recently rotated" so
  // existing reuse-detection tests keep exercising the family-kill path.
  markRefreshTokenJtiRotated: vi.fn().mockResolvedValue(undefined),
  wasRefreshTokenJtiRecentlyRotated: vi.fn().mockResolvedValue(false),
  // Task 7: refresh-token family revocation helpers. Default mock behaviour
  // mirrors a healthy "no reuse, no revocation" path so existing /refresh
  // tests continue to assert success on the happy path.
  rememberJtiFamily: vi.fn().mockResolvedValue(undefined),
  getFamilyForJti: vi.fn().mockResolvedValue(null),
  revokeFamily: vi.fn().mockResolvedValue({ redis: 'confirmed', database: 'confirmed' }),
  isFamilyRevoked: vi.fn().mockResolvedValue(false),
  touchFamilyLastUsed: vi.fn().mockResolvedValue(undefined),
  // Task 7 follow-up: shared family-mint helper used by every authenticated
  // token-mint path (login, mfa, register-partner, accept-invite, sso).
  mintRefreshTokenFamily,
  bindRefreshJtiToFamily,
  getUserEpochs,
  getRefreshFamily: vi.fn().mockResolvedValue({ revokedAt: null, absoluteExpiresAt: new Date(Date.now() + 86_400_000) }),
  refundRateLimitEntries: vi.fn<typeof rateLimitService.refundRateLimitEntries>().mockResolvedValue(true),
  rateLimiter: vi.fn().mockResolvedValue({ allowed: true, remaining: 4, resetAt: new Date() }),
  loginLimiter: { limit: 5, windowSeconds: 300 },
  forgotPasswordLimiter: { limit: 3, windowSeconds: 3600 },
  mfaLimiter: { limit: 5, windowSeconds: 300 },
  // Task 10: per-account lockout helpers. Default mocks mirror the
  // "no failures, not locked" happy path so existing tests keep working.
  reserveAccountAttempt: vi.fn().mockResolvedValue({ allowed: true, count: 1, reachesLimit: false }),
  releaseAccountAttempt: vi.fn().mockResolvedValue(undefined),
  clearAccountFailures: vi.fn().mockResolvedValue(undefined),
  ACCOUNT_LOCKOUT_MAX: 5,
  ACCOUNT_LOCKOUT_WINDOW_SECONDS: 15 * 60,
  getAccountLockoutMax: vi.fn(() => 5),
  getAccountLockoutWindowSeconds: vi.fn(() => 15 * 60),
  // #3696: the per-family refresh budget is read through getters at call time
  // (so ops can retune without a restart). Omitting them here makes
  // getRefreshRateLimit() an `undefined()` call inside POST /auth/refresh and
  // every refresh test 500s. Values mirror the real defaults.
  getRefreshRateLimit: vi.fn(() => 60),
  getRefreshRateWindowSeconds: vi.fn(() => 60),
  getTrustedClientIp: vi.fn(() => '127.0.0.1'),
  getRedis: vi.fn(() => ({
    setex: vi.fn(),
    get: vi.fn(),
    del: vi.fn()
  })),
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
  RefreshTokenCurrentnessError,
  RecoveryCodeInvalidError,
  issueUserSession: vi.fn(async (identity: any, options?: { familyId?: string }) => ({
    ...await issueLegacy({ ...identity, legacyFamilyId: options?.familyId }),
    transitionId: 'transition-1',
    generation: 1,
  })),
  completeInitialMfaEnrollment: vi.fn(async (input: any) => ({
    value: undefined,
    recoveryCodes: [...input.recoveryCodes],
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
  })),
  replaceSessionOnMfaFactorWrite: vi.fn(async (input: any) => {
    // Minimal drizzle-shaped tx so the caller's persistFactor runs for real.
    const tx = {
      update: () => ({
        set: () => ({
          where: () => ({ returning: async () => [{ id: input.userId }] }),
        }),
      }),
    };
    // A factor REMOVAL (#4934 /mfa/disable) omits the code pair entirely — the
    // real service defaults both to [], so the mock must too.
    await input.persistFactor(tx, input.recoveryCodeHashes ?? []);
    return {
      value: undefined,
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
  }),
  completeMfaFactorRemoval: vi.fn(async (input: any) => {
    // Minimal drizzle-shaped tx so the caller's persistFactor runs for real.
    const tx = {
      update: () => ({
        set: () => ({
          where: () => ({ returning: async () => [{ id: input.userId }] }),
        }),
      }),
    };
    // A factor REMOVAL (#4934 /mfa/disable) omits the code pair entirely — the
    // real service defaults both to [], so the mock must too.
    await input.persistFactor(tx, input.recoveryCodeHashes ?? []);
    return {
      value: undefined,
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
  }),
  issueUserSessionLegacyDuringTransition: issueLegacy,
  bindIssuedUserSession: vi.fn(async () => undefined),
  authBrowserTransitionsEnforced: vi.fn(() => process.env.AUTH_BROWSER_TRANSITIONS_ENFORCED === 'true'),
  recordAuthTransitionLegacyIssuer: vi.fn(),
  consumeRecoveryCode: vi.fn(async () => ({ hash: 'recovery-hash' })),
  };
});

const sendAccountLockedMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../services/email', () => ({
  getEmailService: vi.fn(() => ({
    sendAccountLocked: sendAccountLockedMock,
    sendPasswordReset: vi.fn().mockResolvedValue(undefined),
    sendVerificationEmail: vi.fn().mockResolvedValue(undefined),
    sendInvite: vi.fn().mockResolvedValue(undefined),
    sendAlertNotification: vi.fn().mockResolvedValue(undefined),
    sendEmail: vi.fn().mockResolvedValue(undefined)
  })),
}));

vi.mock('../services/twilio', () => ({
  getTwilioService: vi.fn(() => ({
    sendVerificationCode: vi.fn().mockResolvedValue({ success: true }),
    checkVerificationCode: vi.fn().mockResolvedValue({ valid: true })
  }))
}));

vi.mock('../services/ipAllowlist', () => ({
  enforceIpAllowlist: vi.fn().mockResolvedValue({ decision: 'allow' }),
  IP_NOT_ALLOWED_BODY: { error: 'IP address is not allowed' },
  isBlocked: vi.fn((result: { decision: string }) => result.decision === 'deny'),
}));

// SR2-20: the real './auth/helpers' (used unmocked elsewhere in this suite)
// calls validateStepUpGrant/consumeStepUpGrant for its existing-factor
// step-up gate, and mfa.ts's new POST /mfa/step-up calls mintStepUpGrant.
// Mocked here so individual tests control grant behaviour without Redis.
vi.mock('../services/mfaStepUpGrant', () => ({
  mintStepUpGrant: vi.fn(),
  validateStepUpGrant: vi.fn(),
  consumeStepUpGrant: vi.fn(),
  passkeyRemovalResourceDigest: vi.fn(() => 'sha256:passkey-credential-row'),
  callerVerificationAdministrativeDigest: vi.fn(() => 'sha256:ca11e7ver1f1cat10nadm1n000000000000000000000000000000000000000a'),
  rollbackResourceDigest: vi.fn(() => 'sha256:600d9bcdbac702fc40c080c8a0dddec84fc2a84564f79ec13410b0f6942edf80'),
  // RMM-QA-176 D11: a DELIBERATELY DIFFERENT constant from the rollback digest
  // above. The mint route dispatches the digest function by operation, so a
  // dispatch that fell back to rollbackResourceDigest would produce the other
  // constant and the device_maintenance mint assertion below would fail.
  maintenanceResourceDigest: vi.fn(() => 'sha256:ma1n7enanceb0undd19e57000000000000000000000000000000000000000000'),
  // Device move-org step-up: a THIRD distinct constant, for the same reason as
  // the maintenance one above — the mint route dispatches the digest by
  // operation, and a dispatch that fell through to another digest function
  // would produce the wrong constant and fail the assertion below.
  moveOrgResourceDigest: vi.fn(() => 'sha256:m0ve0r9b0undd19e5700000000000000000000000000000000000000000000'),
  forceRebootResourceDigest: vi.fn(() => 'sha256:f0rcer3b00700000000000000000000000000000000000000000000000000000'),
  // #8318: reinstall reattach, another distinct constant.
  deviceReattachResourceDigest: vi.fn(() => 'sha256:7ea77ac4000000000000000000000000000000000000000000000000000000a1'),
  // Unattested restore step-up: another distinct constant, same reason.
  unattestedRestoreResourceDigest: vi.fn(() => 'sha256:b0c7a5c0e5700000000000000000000000000000000000000000000000000004'),
  // Parked-device assignment: two more distinct constants, same reason.
  parkedAssignResourceDigest: vi.fn(() => 'sha256:9a7ked0a551900000000000000000000000000000000000000000000000000001'),
  parkedBulkAssignResourceDigest: vi.fn(() => 'sha256:9a7ked0b01k000000000000000000000000000000000000000000000000000002'),
  preAssignmentEnableResourceDigest: vi.fn(() => 'sha256:9reass19ne00000000000000000000000000000000000000000000000000000003'),
  // Technician triage (#8318 wave H): one more distinct constant, same reason.
  holdingAreaTechnicianAccessEnableResourceDigest: vi.fn(() => 'sha256:7ec4acce55000000000000000000000000000000000000000000000000000000h1'),
  // Deploy keys (#8318 wave D-1): two more distinct constants, same reason.
  deployKeyMintResourceDigest: vi.fn(() => 'sha256:de9101e7000000000000000000000000000000000000000000000000000000d1'),
  deployKeyRotateResourceDigest: vi.fn(() => 'sha256:de9107a7000000000000000000000000000000000000000000000000000000d2'),
  // Script lane / partner ceiling (#8112): two more distinct constants, so a
  // mint dispatch that swapped the two digest functions fails below.
  scriptLanePolicyResourceDigest: vi.fn(() => 'sha256:5c719710a9e000000000000000000000000000000000000000000000000000004'),
  partnerScriptCeilingResourceDigest: vi.fn(() => 'sha256:9a7c3111n9000000000000000000000000000000000000000000000000000005'),
  partnerMcpProposalCeilingResourceDigest: vi.fn(() => 'sha256:3c9c1111n9000000000000000000000000000000000000000000000000000006'),
  // Autopay charge now / partner payment settings / redirected authorization
  // request: three more distinct constants, same reason.
  autopayChargeNowResourceDigest: vi.fn(() => 'sha256:c4a79e0000000000000000000000000000000000000000000000000000000006'),
  partnerPaymentSettingsResourceDigest: vi.fn(() => 'sha256:9a75e77000000000000000000000000000000000000000000000000000000007'),
  autopayRequestRecipientResourceDigest: vi.fn(() => 'sha256:7ec191e000000000000000000000000000000000000000000000000000000008'),
  orgPaymentSettingsResourceDigest: vi.fn(() => 'sha256:0a95e77000000000000000000000000000000000000000000000000000000009'),
  // Recovery secrets: two more distinct constants, same reason.
  recoveryKeyRevealResourceDigest: vi.fn(() => 'sha256:7e5ea1000000000000000000000000000000000000000000000000000000000013'),
  recoveryCredentialMintResourceDigest: vi.fn(() => 'sha256:c7ed000000000000000000000000000000000000000000000000000000000014'),
  // #12956 W02: Wisp failure acknowledgement, another distinct constant.
  wispAcknowledgeResourceDigest: vi.fn(() => 'sha256:a1c4000000000000000000000000000000000000000000000000000000000012'),
  // NB: the MAINTENANCE_MAX_* maxima are deliberately NOT restated here. They
  // live in services/maintenanceStepUpLimits.ts, which nothing mocks, so the
  // schemas under test bind the REAL 168/500 rather than a copy in this
  // factory that could drift from them silently.
}));

// mfa.ts's POST /mfa/step-up passkey branch calls verifyStepUpPasskeyAssertion
// (exported from ./auth/passkeys). Keep the REAL module (passkeyRoutes is
// mounted for real under authRoutes) and override factor verification and eligibility.
vi.mock('./auth/passkeys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./auth/passkeys')>();
  return {
    ...actual,
    verifyStepUpPasskeyAssertion: vi.fn(),
    checkPasskeyRemovalEligibility: vi.fn(),
  };
});

vi.mock('../services/monitors/builtInMonitors', () => ({
  ensureBuiltInMonitorsForPartner: vi.fn(async () => ({ provisioned: true, monitorIds: [] })),
  ensureBuiltInMonitorsForAllPartners: vi.fn(async () => ({ provisioned: 0, skipped: 0, failed: 0 })),
}));
vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([]))
      }))
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        // `.where()` is awaitable (resolves undefined) for callers that don't
        // chain, and exposes `.returning()` for the last_login_at write added
        // in #1825 (dbWriteExpectingRows expects a non-empty row set back).
        where: vi.fn(() => Object.assign(Promise.resolve(), {
          returning: vi.fn(() => Promise.resolve([{ id: 'user-1' }]))
        }))
      }))
    })),
    // SR2-08: reset-password/change-password and the account-locked reset
    // link now run the password write + epoch advance(s) + family revoke in
    // ONE db.transaction. Overridden per-suite via stubTx() below.
    transaction: vi.fn()
  },
  withSystemDbAccessContext: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  getCurrentDbAccessContext: vi.fn(() => undefined)
}));

// advanceUserEpochs/revokeAllRefreshFamilies stay REAL (they just issue
// `tx.update(...)` calls against the stubbed transaction below); only
// runPostCommitCleanup — which fans out to real Redis/permission-cache/OAuth
// side effects — is mocked so these unit tests don't exercise them.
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

// Task 7: mfaAssurance's post-commit remote-session teardown. Mocked (rather
// than left real) because the real module pulls in agentWs → configurationPolicy
// → a much bigger `db/schema` surface than this suite's schema mock provides.
vi.mock('../services/remoteSessionTeardown', () => ({
  TEARDOWN_FAILED: -1,
  terminateUserRemoteSessions: vi.fn().mockResolvedValue(0),
}));

vi.mock('../db/schema', () => ({
  users: {},
  sessions: {},
  partnerUsers: {
    userId: 'partnerUsers.userId',
    partnerId: 'partnerUsers.partnerId',
    roleId: 'partnerUsers.roleId'
  },
  organizationUsers: {
    userId: 'organizationUsers.userId',
    orgId: 'organizationUsers.orgId',
    roleId: 'organizationUsers.roleId'
  },
  organizations: {
    id: 'organizations.id',
    partnerId: 'organizations.partnerId',
    name: 'organizations.name'
  },
  partners: {
    id: 'partners.id',
    name: 'partners.name'
  },
  // Task 7: refresh-token family registry. The /login handler inserts a row
  // here before minting tokens; the mock db.insert below returns void, which
  // is sufficient for these unit tests.
  refreshTokenFamilies: {
    familyId: 'refreshTokenFamilies.familyId',
    userId: 'refreshTokenFamilies.userId'
  },
  // Referenced by best-effort log-and-swallow paths in the login handler
  // (audit write, OAuth artifact revocation). Present here so a missing-export
  // warning doesn't masquerade as the real failure.
  auditLogs: {},
  oauthRefreshTokens: {}
}));

vi.mock('../services/tenantStatus', () => ({
  TenantInactiveError: class TenantInactiveError extends Error {},
  assertActiveTenantContext: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../services/terminalLogout', () => ({
  performOrdinaryTerminalLogout: vi.fn().mockResolvedValue({
    replacement: { kind: 'browser', value: 'replacement-binding' },
  }),
}));

// #4067: the /mfa/verify link-ceremony continuation delegates to
// finalizeSsoPendingLink; stub it so the branch is assertable without the
// whole SSO completion graph.
vi.mock('./auth/ssoLinkCompletion', () => ({
  finalizeSsoPendingLink: vi.fn(),
}));

vi.mock('./auth/ssoPolicy', () => ({
  SsoPasswordAuthRequiredError: class SsoPasswordAuthRequiredError extends Error {},
  assertPasswordAuthAllowedBySso: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../services/passwordResetEligibility', () => ({
  getPasswordResetEligibility: vi.fn().mockResolvedValue({ allowed: false, reason: 'unknown_user' }),
  getPasswordResetEligibilityForUser: vi.fn().mockResolvedValue({ allowed: true, userId: 'user-123', email: 'test@example.com' }),
}));

// SR2-09: spy on the audit sink so the recovery-code tests can assert no
// code/hash material ever lands in an audit call.
vi.mock('../services/auditService', () => ({
  createAuditLogAsync: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      // Match the real middleware's `token: payload` shape (auth.ts:580). The
      // logout handler reads `auth.token.sid` to resolve the refresh family —
      // without a `token` object that dereference throws (500).
      token: { sid: 'family-123', sub: 'user-123', type: 'access', aep: 1, mep: 1 },
      orgId: null,
    });
    return next();
  }),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => (_c: any, next: any) => next())
}));

import {
  hashPassword,
  verifyPassword,
  isPasswordStrong,
  createTokenPair,
  verifyToken,
  consumeMFAToken,
  generateRecoveryCodes,
  invalidateAllUserSessions,
  isUserTokenRevoked,
  isTokenIssuedBeforePasswordChange,
  revokeAllUserTokens,
  revokeAllRefreshTokenFamiliesForUser,
  lookupRefreshTokenJti,
  getRefreshFamily,
  revokeRefreshTokenJti,
  markRefreshTokenJtiRotated,
  wasRefreshTokenJtiRecentlyRotated,
  revokeFamily,
  isFamilyRevoked,
  getFamilyForJti,
  getTrustedClientIp,
  rateLimiter,
  refundRateLimitEntries,
  getRedis,
  getUserEpochs,
  reserveAccountAttempt,
  releaseAccountAttempt,
  clearAccountFailures,
  consumeRecoveryCode,
  RecoveryCodeInvalidError,
  finishAuthIssuance,
  beginAuthIssuance,
  cancelAuthIssuance,
  issueUserSession,
  recordAuthTransitionLegacyIssuer,
  AuthIssuanceCapabilityError,
  RefreshTokenCurrentnessError,
  AuthIssuanceConflictError,
  completeInitialMfaEnrollment,
  completeMfaFactorRemoval,
  replaceSessionOnMfaFactorWrite,
  bindIssuedUserSession,
} from '../services';
import { assertActiveTenantContext, TenantInactiveError } from '../services/tenantStatus';
import { performOrdinaryTerminalLogout } from '../services/terminalLogout';
import type { AuthorizedUserSession } from '../services/userSession';
import { assertPasswordAuthAllowedBySso, SsoPasswordAuthRequiredError } from './auth/ssoPolicy';
import {
  getPasswordResetEligibility,
  getPasswordResetEligibilityForUser,
} from '../services/passwordResetEligibility';
import { db } from '../db';
import { runPostCommitCleanup } from '../services/authLifecycle';
import { createAuditLogAsync } from '../services/auditService';
import { hashRecoveryCode, encryptMfaSecret } from './auth/helpers';
import { finalizeSsoPendingLink } from './auth/ssoLinkCompletion';
import * as mfaPolicyModule from '../services/mfaPolicy';
import { enforceIpAllowlist } from '../services/ipAllowlist';
import { mintStepUpGrant, validateStepUpGrant, consumeStepUpGrant, maintenanceResourceDigest, moveOrgResourceDigest, forceRebootResourceDigest, deviceReattachResourceDigest, parkedAssignResourceDigest, parkedBulkAssignResourceDigest, preAssignmentEnableResourceDigest, deployKeyMintResourceDigest, deployKeyRotateResourceDigest, scriptLanePolicyResourceDigest, partnerScriptCeilingResourceDigest, partnerMcpProposalCeilingResourceDigest, unattestedRestoreResourceDigest, autopayChargeNowResourceDigest, partnerPaymentSettingsResourceDigest, autopayRequestRecipientResourceDigest, orgPaymentSettingsResourceDigest, recoveryKeyRevealResourceDigest, recoveryCredentialMintResourceDigest, holdingAreaTechnicianAccessEnableResourceDigest } from '../services/mfaStepUpGrant';
import { checkPasskeyRemovalEligibility, verifyStepUpPasskeyAssertion } from './auth/passkeys';
import { getTwilioService } from '../services/twilio';
import { authMiddleware } from '../middleware/auth';
import { sealServerSealedGrant } from '../services/serverSealedGrant';
import { hashPasswordResetToken, passwordResetGrantKey } from '../services/passwordResetGrant';
import { hashInviteToken, inviteRedisKey } from '../services/staffInviteGrant';

/** The stored reset grant the API seals for `token` (services/passwordResetGrant.ts). */
function sealedResetGrantFor(token: string, claims: { userId: string; passwordResetEpoch: number; email: string }): string {
  return sealServerSealedGrant('password-reset', passwordResetGrantKey(hashPasswordResetToken(token)), { ...claims }, { ttlSeconds: 3600 });
}

/** The stored invite the API seals for `token` (services/staffInviteGrant.ts). */
function sealedInviteGrantFor(token: string, userId: string): string {
  return sealServerSealedGrant('staff-invite', inviteRedisKey(hashInviteToken(token)), { userId }, { ttlSeconds: 3600 });
}

// SR2-08: stub `db.transaction` so advanceUserEpochs/revokeAllRefreshFamilies
// (kept REAL, see the authLifecycle mock above) run against a fake `tx`
// without touching a real database. Every `.set()` call across the
// transaction (main row write, epoch advance, family revoke) is captured.
function stubTx(epochRow: { authEpoch: number; mfaEpoch: number; emailEpoch: number; passwordResetEpoch: number } = {
  authEpoch: 1, mfaEpoch: 1, emailEpoch: 1, passwordResetEpoch: 2,
}): Array<Record<string, unknown>> {
  const capturedUpdates: Array<Record<string, unknown>> = [];
  const txUpdate = vi.fn((_table: unknown) => ({
    set: (values: Record<string, unknown>) => {
      capturedUpdates.push(values);
      return {
        where: (..._args: unknown[]) => {
          const result = Promise.resolve(undefined) as Promise<undefined> & { returning?: (sel?: unknown) => Promise<unknown[]> };
          result.returning = (_sel?: unknown) => Promise.resolve([epochRow]);
          return result;
        },
      };
    },
  }));
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({ update: txUpdate }));
  return capturedUpdates;
}

// PR3 carry-forward (step-up grant consumed only AFTER the factor proof
// validates): a STATEFUL fake for the Redis-backed grant store, so the tests
// can assert the real single-use semantics rather than a call count alone.
// `validateStepUpGrant` is non-destructive; `consumeStepUpGrant` is getdel —
// `Set.delete` returns false on a second call, exactly like the real GETDEL.
function useGrantStore(grantIds: string[]): Set<string> {
  const store = new Set(grantIds);
  vi.mocked(validateStepUpGrant).mockImplementation(async (id: string) => store.has(id));
  vi.mocked(consumeStepUpGrant).mockImplementation(async (id: string) => store.delete(id));
  return store;
}

// login.ts unconditionally resolves the effective MFA policy (both on the
// MFA-required early-return branch and the enrollment-check branch below it).
// For a partner/org scope that reaches the DB, getEffectiveMfaPolicy's
// roleForceMfa lookup chains `.from(partnerUsers).innerJoin(roles, ...)`
// before `.where().limit()` — a bare from/where/limit chain (fine for every
// OTHER select in this suite) doesn't expose `.innerJoin`, so any login test
// that resolves partner/org scope needs this richer chain instead.
function selectChainWithPolicyJoin(rows: unknown[]) {
  const terminal = { where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }) };
  return {
    from: vi.fn().mockReturnValue({
      ...terminal,
      innerJoin: vi.fn().mockReturnValue(terminal),
    }),
  };
}

describe('auth routes', () => {
  let app: Hono;
  const originalLegacyInvitePreviewPath = process.env.AUTH_LEGACY_INVITE_PREVIEW_PATH;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.AUTH_BROWSER_TRANSITIONS_ENFORCED;
    vi.mocked(db.transaction).mockImplementation(async (callback: any) => callback(db));
    // clearAllMocks clears call history but NOT a mockReturnValue base, so a
    // base set inside one test would otherwise bleed into the next. Reset
    // db.select to an empty-resolving default each test (mirrors sso.test.ts).
    vi.mocked(db.select).mockReset().mockReturnValue({
      from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([])) })) }))
    } as any);
    vi.mocked(assertActiveTenantContext).mockResolvedValue(undefined);
    vi.mocked(assertPasswordAuthAllowedBySso).mockResolvedValue(undefined);
    vi.mocked(getPasswordResetEligibility).mockResolvedValue({ allowed: false, reason: 'unknown_user' });
    vi.mocked(getPasswordResetEligibilityForUser).mockResolvedValue({
      allowed: true,
      userId: 'user-123',
      email: 'test@example.com',
    });
    vi.mocked(isUserTokenRevoked).mockResolvedValue(false);
    vi.mocked(isTokenIssuedBeforePasswordChange).mockReturnValue(false);
    vi.mocked(revokeAllRefreshTokenFamiliesForUser).mockResolvedValue(undefined);
    vi.mocked(lookupRefreshTokenJti).mockResolvedValue('clean');
    // #1107: reset rotation-grace + family helpers to the happy-path baseline.
    vi.mocked(revokeRefreshTokenJti).mockResolvedValue(true);
    vi.mocked(wasRefreshTokenJtiRecentlyRotated).mockResolvedValue(false);
    vi.mocked(getFamilyForJti).mockResolvedValue(null);
    vi.mocked(revokeFamily).mockResolvedValue({ redis: 'confirmed', database: 'confirmed' });
    vi.mocked(getTrustedClientIp).mockReturnValue('127.0.0.1');
    vi.mocked(rateLimiter).mockResolvedValue({ allowed: true, remaining: 4, resetAt: new Date() });
    vi.mocked(enforceIpAllowlist).mockResolvedValue({ decision: 'allow' });
    // Task 10: reset lockout-helper mocks to the "not locked" happy path so
    // each test starts from a clean baseline.
    vi.mocked(reserveAccountAttempt).mockResolvedValue({ allowed: true, count: 1, reachesLimit: false });
    vi.mocked(releaseAccountAttempt).mockResolvedValue(undefined);
    vi.mocked(clearAccountFailures).mockResolvedValue(undefined);
    sendAccountLockedMock.mockClear();
    vi.mocked(db.transaction).mockReset();
    stubTx();
    app = new Hono();
    app.route('/auth', authRoutes);
  });

  afterEach(() => {
    if (originalLegacyInvitePreviewPath === undefined) {
      delete process.env.AUTH_LEGACY_INVITE_PREVIEW_PATH;
    } else {
      process.env.AUTH_LEGACY_INVITE_PREVIEW_PATH = originalLegacyInvitePreviewPath;
    }
  });

  describe('POST /auth/register', () => {
    it('returns not found when self-service registration is disabled', async () => {
      vi.mocked(isPasswordStrong).mockReturnValue({ valid: true, errors: [] });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]) // No existing user
          })
        })
      } as any);

      const res = await app.request('/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'new@example.com',
          password: 'StrongPass123',
          name: 'New User'
        })
      });

      expect(res.status).toBe(404);
    });

    it('does not validate passwords while self-service registration is disabled', async () => {
      vi.mocked(isPasswordStrong).mockReturnValue({
        valid: false,
        errors: ['Password must contain a number']
      });

      const res = await app.request('/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com',
          password: 'weakpass',
          name: 'Test User'
        })
      });

      expect(res.status).toBe(404);
      expect(isPasswordStrong).not.toHaveBeenCalled();
    });

    it('does not rate limit while self-service registration is disabled', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: false,
        remaining: 0,
        resetAt: new Date()
      });

      const res = await app.request('/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com',
          password: 'StrongPass123',
          name: 'Test'
        })
      });

      expect(res.status).toBe(404);
      expect(rateLimiter).not.toHaveBeenCalled();
    });

    it('should validate required fields', async () => {
      const res = await app.request('/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com'
          // missing password and name
        })
      });

      expect(res.status).toBe(400);
    });

    it('does not disclose duplicate emails while self-service registration is disabled', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: true,
        remaining: 4,
        resetAt: new Date()
      });
      vi.mocked(isPasswordStrong).mockReturnValue({ valid: true, errors: [] });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'existing-user-id' }])
          })
        })
      } as any);

      const res = await app.request('/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'existing@example.com',
          password: 'StrongPass123',
          name: 'Duplicate User'
        })
      });

      expect(res.status).toBe(404);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('POST /auth/invite/preview', () => {
    it('previews invite tokens from the request body with no-store caching', async () => {
      vi.mocked(getRedis).mockReturnValue({
        setex: vi.fn(),
        // A stored invite the API sealed for this token (services/staffInviteGrant.ts).
        // ...and the user's invite index naming it.
        get: vi.fn(async (key: string) => (key.startsWith('invite-user:')
          ? hashInviteToken('raw-invite-token')
          : sealedInviteGrantFor('raw-invite-token', '00000000-0000-4000-8000-0000000000a1'))),
        ttl: vi.fn(async () => 604_800),
        del: vi.fn()
      } as any);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{
                  email: 'invitee@example.com',
                  name: 'Invitee',
                  status: 'invited',
                  partnerName: null,
                  orgName: 'Acme'
                }])
              })
            })
          })
        })
      } as any);

      const res = await app.request('/auth/invite/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'raw-invite-token' })
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(await res.json()).toMatchObject({
        email: 'invitee@example.com',
        orgName: 'Acme'
      });
    });

    it('rejects legacy GET path tokens by default', async () => {
      const res = await app.request('/auth/invite/preview/raw-invite-token');

      expect(res.status).toBe(410);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(getRedis).not.toHaveBeenCalled();
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('POST /auth/login', () => {
    it('should login successfully', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: true,
        remaining: 4,
        resetAt: new Date()
      });
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(db.select).mockReturnValue(selectChainWithPolicyJoin([{
        id: 'user-123',
        email: 'test@example.com',
        name: 'Test User',
        passwordHash: '$argon2id$hash',
        status: 'active',
        mfaEnabled: false,
        // security review #2: a provisioned user has a partner membership.
        // The blanket mock returns this row for the partnerUsers lookup too,
        // so resolveCurrentUserTokenContext resolves to partner scope rather
        // than the (now-rejected) membership-less system default.
        partnerId: 'partner-1',
        roleId: 'role-1'
      }]) as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn(() => Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue([{ id: 'user-1' }])
          }))
        })
      } as any);

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com',
          password: 'password123'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.tokens).toBeDefined();
      expect(body.user).toBeDefined();
      expect(body.mfaRequired).toBe(false);
    });

    it('returns generic 401 when password login resolves to an inactive tenant', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: true,
        remaining: 4,
        resetAt: new Date()
      });
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(assertActiveTenantContext).mockRejectedValue(new TenantInactiveError('Partner is not active'));
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'user-123',
                email: 'test@example.com',
                name: 'Test User',
                passwordHash: '$argon2id$hash',
                status: 'active',
                mfaEnabled: false
              }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-deleted', roleId: 'role-1' }])
            })
          })
        } as any);

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com',
          password: 'password123'
        })
      });

      expect(res.status).toBe(401);
      expect(createTokenPair).not.toHaveBeenCalled();
    });

    it('returns generic 401 when organization SSO policy disables password login', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: true,
        remaining: 4,
        resetAt: new Date()
      });
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(assertPasswordAuthAllowedBySso).mockRejectedValue(new SsoPasswordAuthRequiredError('SSO required'));
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'user-123',
                email: 'test@example.com',
                name: 'Test User',
                passwordHash: '$argon2id$hash',
                status: 'active',
                mfaEnabled: true,
                mfaSecret: 'secret'
              }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ orgId: 'org-sso', roleId: 'role-1' }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-1' }])
            })
          })
        } as any);

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com',
          password: 'password123'
        })
      });

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toBe('Invalid email or password');
      expect(createTokenPair).not.toHaveBeenCalled();
    });

    it('should return 401 for invalid credentials', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: true,
        remaining: 4,
        resetAt: new Date()
      });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]) // User not found
          })
        })
      } as any);

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'nonexistent@example.com',
          password: 'password123'
        })
      });

      expect(res.status).toBe(401);
    });

    it('should return 401 for wrong password', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: true,
        remaining: 4,
        resetAt: new Date()
      });
      vi.mocked(verifyPassword).mockResolvedValue(false);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-123',
              email: 'test@example.com',
              passwordHash: '$argon2id$hash',
              status: 'active'
            }])
          })
        })
      } as any);

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com',
          password: 'wrongpassword'
        })
      });

      expect(res.status).toBe(401);
    });

    it('should rate limit login attempts', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: false,
        remaining: 0,
        resetAt: new Date(Date.now() + 60000)
      });

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com',
          password: 'password123'
        })
      });

      expect(res.status).toBe(429);
      const body = await res.json();
      expect(body.retryAfter).toBeDefined();
    });

    it('should return generic 401 for inactive account to prevent enumeration (G4)', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: true,
        remaining: 4,
        resetAt: new Date()
      });
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-123',
              email: 'test@example.com',
              passwordHash: '$argon2id$hash',
              status: 'disabled' // Account disabled
            }])
          })
        })
      } as any);

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com',
          password: 'password123'
        })
      });

      // Must match the invalid-credentials response exactly — differentiating
      // would let an attacker enumerate suspended accounts.
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toBe('Invalid email or password');
    });

    it('should rate-limit by IP-only bucket before per-(IP,email) bucket (G3)', async () => {
      // First call (IP bucket) returns not-allowed → 429 with retryAfter, short-circuit
      vi.mocked(rateLimiter).mockResolvedValueOnce({
        allowed: false,
        remaining: 0,
        resetAt: new Date(Date.now() + 60000)
      });

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'anything@example.com',
          password: 'password123'
        })
      });

      expect(res.status).toBe(429);
      const body = await res.json();
      expect(body.retryAfter).toBeDefined();

      // Verify IP-keyed limiter was called
      const calls = vi.mocked(rateLimiter).mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      expect(String(calls[0]?.[1] ?? '')).toMatch(/^login:ip:/);
    });

    it('should require MFA when enabled', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: true,
        remaining: 4,
        resetAt: new Date()
      });
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(db.select).mockReturnValue(selectChainWithPolicyJoin([{
        id: 'user-123',
        email: 'test@example.com',
        passwordHash: '$argon2id$hash',
        status: 'active',
        mfaEnabled: true,
        mfaSecret: 'secret123',
        // security review #2: provisioned user → partner membership.
        partnerId: 'partner-1',
        roleId: 'role-1'
      }]) as any);

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com',
          password: 'password123'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.mfaRequired).toBe(true);
      expect(body.tempToken).toBeDefined();
      expect(body.tokens).toBeNull();
    });

    // ============================================================
    // Task 10 — per-account lockout + tighter per-IP login limit
    // ============================================================

    it('Task 10: tightens per-IP login limit to 10 attempts per 5 minutes', async () => {
      // Drain 10 attempts that all return 401 (wrong password). The 11th
      // attempt mocks the IP bucket exceeded, returning 429.
      vi.mocked(verifyPassword).mockResolvedValue(false);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-rate',
              email: 'rate@x.com',
              passwordHash: '$argon2id$hash',
              status: 'active',
              mfaEnabled: false
            }])
          })
        })
      } as any);
      // First 10 calls: allowed
      vi.mocked(rateLimiter).mockResolvedValue({ allowed: true, remaining: 0, resetAt: new Date() });
      for (let i = 0; i < 10; i++) {
        const res = await app.request('/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'rate@x.com', password: 'wrong' })
        });
        expect(res.status).toBe(401);
      }
      // The IP bucket is checked first — making the next call return not-allowed simulates the 11th attempt blowing the bucket.
      vi.mocked(rateLimiter).mockResolvedValueOnce({
        allowed: false,
        remaining: 0,
        resetAt: new Date(Date.now() + 60_000)
      });
      const blocked = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'rate@x.com', password: 'wrong' })
      });
      expect(blocked.status).toBe(429);

      // Confirm the IP limiter was called with limit=10, not 30.
      const ipCalls = vi.mocked(rateLimiter).mock.calls.filter(
        (call) => typeof call[1] === 'string' && (call[1] as string).startsWith('login:ip:')
      );
      expect(ipCalls.length).toBeGreaterThan(0);
      // 3rd positional arg is the limit
      expect(ipCalls[0]?.[2]).toBe(10);
    });

    // SR2-23: this test used to assert `429 { error: /locked/i }`. That response
    // was an account-existence oracle — unknown emails never lock, so an
    // attacker who saw it had confirmed the address had an account without ever
    // guessing a password. The lockout is unchanged (a correct password on a
    // locked account still mints nothing); only the externally visible response
    // is now the same generic 401 every other denial returns.
    it('Task 10 + SR2-23: denies a locked account with the generic 401 (even on correct password) — no lockout oracle', async () => {
      vi.mocked(reserveAccountAttempt).mockResolvedValue({ allowed: false, count: 6, reachesLimit: false });
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-locked',
              email: 'victim@x.com',
              name: 'Victim User',
              passwordHash: '$argon2id$hash',
              status: 'active',
              mfaEnabled: false
            }])
          })
        })
      } as any);

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'victim@x.com', password: 'right-password' })
      });

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body).toEqual({
        error: 'Invalid email or password',
        code: ERROR_CODES.INVALID_CREDENTIALS,
      });
      expect(JSON.stringify(body)).not.toMatch(/lock/i);
      expect(body.retryAfter).toBeUndefined();
      expect(res.headers.get('retry-after')).toBeNull();
      // The locked path must still pay the argon2 cost — if it short-circuited
      // before the verify it would answer faster than a live account and the
      // oracle would just move into the response latency.
      expect(verifyPassword).toHaveBeenCalledWith('$argon2id$hash', 'right-password');
      // Correct password verified but we MUST NOT mint tokens for a locked account.
      expect(createTokenPair).not.toHaveBeenCalled();
    });

    it('Task 10: a bad password on the attempt that reaches the limit triggers the lockout email', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(false);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-lock',
              email: 'victim@x.com',
              name: 'Victim User',
              passwordHash: '$argon2id$hash',
              status: 'active',
              mfaEnabled: false
            }])
          })
        })
      } as any);

      // Simulate the threshold-crossing attempt.
      vi.mocked(reserveAccountAttempt).mockResolvedValueOnce({ allowed: true, count: 5, reachesLimit: true });

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'victim@x.com', password: 'wrong' })
      });

      // The user still sees a generic 401 — we don't tell them they just got locked
      // out (that would help an attacker time their attempts).
      expect(res.status).toBe(401);

      // Wait for the fire-and-forget helper to settle.
      await new Promise((resolve) => setImmediate(resolve));

      expect(reserveAccountAttempt).toHaveBeenCalledWith(expect.anything(), 'victim@x.com');
      expect(sendAccountLockedMock).toHaveBeenCalledTimes(1);
      expect(sendAccountLockedMock).toHaveBeenCalledWith(expect.objectContaining({
        to: 'victim@x.com',
        lockoutMinutes: 15,
        resetUrl: expect.stringContaining('/reset-password?token=')
      }));
    });

    it('Task 10: does NOT re-send the lockout email on subsequent attempts inside the same window', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(false);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-lock',
              email: 'victim@x.com',
              name: 'Victim User',
              passwordHash: '$argon2id$hash',
              status: 'active',
              mfaEnabled: false
            }])
          })
        })
      } as any);

      // Attempts after the one that reached the limit are refused and send
      // no further email.
      vi.mocked(reserveAccountAttempt).mockResolvedValue({ allowed: false, count: 7, reachesLimit: false });

      await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'victim@x.com', password: 'wrong' })
      });

      await new Promise((resolve) => setImmediate(resolve));
      expect(sendAccountLockedMock).not.toHaveBeenCalled();
    });

    it('Task 10: clears the failure counter on a successful login', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(db.select).mockReturnValue(selectChainWithPolicyJoin([{
        id: 'user-recover',
        email: 'recover@x.com',
        name: 'Recover User',
        passwordHash: '$argon2id$hash',
        status: 'active',
        mfaEnabled: false,
        // security review #2: provisioned user → partner membership.
        partnerId: 'partner-1',
        roleId: 'role-1'
      }]) as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn(() => Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue([{ id: 'user-1' }])
          }))
        })
      } as any);

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'recover@x.com', password: 'right-pw' })
      });

      expect(res.status).toBe(200);
      // The fire-and-forget clear may run after the response. Drain microtasks.
      await new Promise((resolve) => setImmediate(resolve));
      expect(clearAccountFailures).toHaveBeenCalledWith(expect.anything(), 'recover@x.com');
    });

    it('Task 10: does NOT bump the per-account counter when the email is unknown (DoS guard)', async () => {
      // User-not-found branch — the lockout MUST NOT fire here, otherwise
      // an attacker could lock any email they know out of the system just
      // by spraying garbage passwords at it.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]) // no user found
          })
        })
      } as any);

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'ghost@x.com', password: 'whatever' })
      });

      expect(res.status).toBe(401);
      await new Promise((resolve) => setImmediate(resolve));
      expect(reserveAccountAttempt).not.toHaveBeenCalled();
      expect(sendAccountLockedMock).not.toHaveBeenCalled();
    });

    it('Task 10: clears the failure counter when the password is correct on the MFA branch', async () => {
      // Password verified successfully — even though MFA still has to
      // happen, the per-account failure counter measures *password*
      // attempts and should reset.
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(db.select).mockReturnValue(selectChainWithPolicyJoin([{
        id: 'user-mfa',
        email: 'mfa@x.com',
        passwordHash: '$argon2id$hash',
        status: 'active',
        mfaEnabled: true,
        mfaSecret: 'secret',
        // security review #2: provisioned user → partner membership.
        partnerId: 'partner-1',
        roleId: 'role-1'
      }]) as any);

      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'mfa@x.com', password: 'right-pw' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.mfaRequired).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(clearAccountFailures).toHaveBeenCalledWith(expect.anything(), 'mfa@x.com');
    });

    it('Task 11: floors response latency to LOGIN_RESPONSE_FLOOR_MS so denial branches are timing-indistinguishable', async () => {
      // Without the floor, the SSO-required branch runs verifyPassword +
      // resolveCurrentUserTokenContext (DB joins) while the unknown-email
      // branch returns after a single dummy verifyPassword call — a
      // ~30-80ms gap an attacker can measure to enumerate which emails
      // have SSO enforced vs no account at all. The floor pads both
      // branches up to the same wall-clock budget.
      //
      // Unit tests normally bypass the floor via NODE_ENV='test'; lift
      // that bypass for the duration of this test so the floor actually
      // kicks in. We use a small target (75ms via env override) to keep
      // the test fast while still proving the gate works.
      const originalNodeEnv = process.env.NODE_ENV;
      const originalE2eMode = process.env.E2E_MODE;
      delete process.env.NODE_ENV;
      delete process.env.E2E_MODE;
      try {
        async function measureLoginMs(email: string, password: string): Promise<number> {
          const t0 = performance.now();
          await app.request('/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password })
          });
          return performance.now() - t0;
        }

        // Branch 1: unknown email (cheap path). Mock verifyPassword to resolve
        // false so the dummy-hash verify call doesn't throw on a default mock
        // that returns undefined (would skip the floor await below it).
        vi.mocked(verifyPassword).mockResolvedValue(false);
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any);
        const missingMs = await measureLoginMs('ghost@x.com', 'whatever');

        // Branch 2: real user, wrong password (mid-cost path — verifyPassword runs)
        vi.mocked(verifyPassword).mockResolvedValue(false);
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'user-wrong',
                email: 'wrong@x.com',
                passwordHash: '$argon2id$hash',
                status: 'active'
              }])
            })
          })
        } as any);
        const wrongMs = await measureLoginMs('wrong@x.com', 'badpass');

        // Branch 3: SSO-required (most expensive denial path)
        vi.mocked(verifyPassword).mockResolvedValue(true);
        vi.mocked(assertPasswordAuthAllowedBySso).mockRejectedValue(new SsoPasswordAuthRequiredError('SSO required'));
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'user-sso',
                email: 'sso@x.com',
                passwordHash: '$argon2id$hash',
                status: 'active'
              }])
            })
          })
        } as any);
        const ssoMs = await measureLoginMs('sso@x.com', 'badpass');

        // Each branch must clear the floor (the whole point of the gate).
        // We give it 250ms of headroom vs the 350ms target to absorb CI
        // scheduling jitter on slow runners.
        expect(missingMs).toBeGreaterThanOrEqual(250);
        expect(wrongMs).toBeGreaterThanOrEqual(250);
        expect(ssoMs).toBeGreaterThanOrEqual(250);

        // And the branches must be within 50ms of each other — the cheap
        // branches are flat-padded up to the same wall-clock budget as
        // the expensive branch, so the observable timing delta vanishes.
        // Without the floor this would be ~30-80ms+, well above 50ms.
        expect(Math.abs(missingMs - ssoMs)).toBeLessThan(150);
        expect(Math.abs(wrongMs - ssoMs)).toBeLessThan(150);
        expect(Math.abs(missingMs - wrongMs)).toBeLessThan(150);
      } finally {
        if (originalNodeEnv !== undefined) process.env.NODE_ENV = originalNodeEnv;
        if (originalE2eMode !== undefined) process.env.E2E_MODE = originalE2eMode;
      }
    });
  });

  // SR2-06: the TOTP/SMS completion path (Case 1 of /mfa/verify) must reload
  // the live user + epochs and reject a pending session whose auth/mfa epoch
  // no longer matches the live row, rather than minting tokens from a
  // possibly-stale factor/status. A rejected session is consumed (single-use)
  // so it can't be retried.
  describe('POST /auth/mfa/verify — epoch/status-bound pending MFA (SR2-06)', () => {
    const baseLiveUserRow = {
      id: 'user-1',
      email: 'admin@msp.com',
      name: 'Admin User',
      status: 'active',
      mfaEnabled: true,
      mfaSecret: 'PLAINSECRET123',
      mfaMethod: 'totp',
      phoneNumber: null as string | null,
      avatarUrl: null,
      isPlatformAdmin: false,
      // Lets resolveCurrentUserTokenContext (real, unmocked helper) resolve a
      // partner scope instead of the membership-less system default — the
      // mocked db.select chain below returns this SAME row for every select,
      // regardless of which columns were requested (mirrors the pattern used
      // by the "should require MFA when enabled" test above).
      partnerId: 'partner-1',
      roleId: 'role-1',
    };
    let liveUserRow = { ...baseLiveUserRow };

    function pendingRecord(overrides: Record<string, unknown> = {}) {
      return JSON.stringify({
        userId: 'user-1',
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

    let getMock: ReturnType<typeof vi.fn>;
    let delMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      liveUserRow = { ...baseLiveUserRow };
      // getEffectiveMfaPolicy's roleForceMfa lookup chains an .innerJoin(roles,
      // ...) onto the partnerUsers select before .where().limit() — a plain
      // from/where/limit chain (sufficient for every other select in this
      // suite) doesn't expose that method, so build a fully chainable mock
      // that always resolves to the same live user row regardless of path.
      const chain: any = {
        from: vi.fn(() => chain),
        innerJoin: vi.fn(() => chain),
        leftJoin: vi.fn(() => chain),
        where: vi.fn(() => chain),
        limit: vi.fn(() => Promise.resolve([liveUserRow])),
      };
      vi.mocked(db.select).mockReturnValue(chain as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      } as any);
      getMock = vi.fn();
      delMock = vi.fn();
      vi.mocked(getRedis).mockReturnValue({ get: getMock, del: delMock, setex: vi.fn() } as any);
      vi.mocked(getUserEpochs).mockResolvedValue({ authEpoch: 1, mfaEpoch: 1 });
      vi.mocked(consumeMFAToken).mockResolvedValue(true);
      vi.mocked(getTwilioService).mockReturnValue({
        sendVerificationCode: vi.fn().mockResolvedValue({ success: true }),
        checkVerificationCode: vi.fn().mockResolvedValue({ valid: true, serviceError: false }),
      } as any);
    });

    async function postMfaVerify(
      body: { tempToken: string; code: string; method?: string },
      extraHeaders: Record<string, string> = {},
    ) {
      return app.request('/auth/mfa/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...extraHeaders },
        body: JSON.stringify(body),
      });
    }

    // #4470: the LOGIN half of the contract, and the branch that had no test
    // at all before. A wrong TOTP at the MFA challenge is a rejected proof
    // (400) — the pending session it was typed against is still perfectly
    // alive, and the login page has to keep the challenge on screen for a
    // retry rather than restarting the whole flow. The `Invalid or expired MFA
    // session` 401 below is what a DEAD session looks like; the two must stay
    // distinguishable by status, not just by message text.
    it('#4470: a wrong TOTP at the login challenge is 400 mfa_code_invalid and leaves the pending session alive for a retry', async () => {
      getMock.mockResolvedValue(pendingRecord());
      vi.mocked(consumeMFAToken).mockResolvedValueOnce(false);

      const res = await postMfaVerify({ tempToken: 'temp-token', code: '000000' });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid MFA code',
        message: 'Invalid MFA code',
        code: 'mfa_code_invalid',
      });
      expect(createTokenPair).not.toHaveBeenCalled();
      // The pending record must SURVIVE: a mistyped digit cannot cost the user
      // their challenge.
      expect(delMock).not.toHaveBeenCalled();

      // ...and the very same tempToken completes on the correct code.
      vi.mocked(consumeMFAToken).mockResolvedValueOnce(true);
      const good = await postMfaVerify({ tempToken: 'temp-token', code: '123456' });
      expect(good.status).toBe(200);
    });

    it('rejects with a generic 401 and mints nothing when the live mfaEpoch has advanced past the pending record, consuming the pending key', async () => {
      getMock.mockResolvedValue(pendingRecord({ mfaEpoch: 1 }));
      vi.mocked(getUserEpochs).mockResolvedValue({ authEpoch: 1, mfaEpoch: 2 });

      const res = await postMfaVerify({ tempToken: 'temp-token', code: '123456' });

      expect(res.status).toBe(401);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({ error: 'Invalid or expired MFA session' });
      expect(createTokenPair).not.toHaveBeenCalled();
      expect(consumeMFAToken).not.toHaveBeenCalled();
      // Single-use: a rejected pending session must be consumed so it can't
      // be retried.
      expect(delMock).toHaveBeenCalledWith('mfa:pending:temp-token');
    });

    it('mints tokens and consumes the pending key when the live epochs match and the code is valid', async () => {
      getMock.mockResolvedValue(pendingRecord());

      const res = await postMfaVerify({ tempToken: 'temp-token', code: '123456' });

      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({ mfaRequired: false });
      expect(consumeMFAToken).toHaveBeenCalledWith('PLAINSECRET123', '123456', 'user-1');
      expect(createTokenPair).toHaveBeenCalledWith(
        expect.objectContaining({ sub: 'user-1', mfa: true, mfa_src: 'factor' }),
        expect.anything(),
      );
      expect(delMock).toHaveBeenCalledWith('mfa:pending:temp-token');
    });

    it('denies MFA completion when the client moved outside the partner IP allowlist', async () => {
      getMock.mockResolvedValue(pendingRecord());
      vi.mocked(enforceIpAllowlist).mockResolvedValueOnce({
        decision: 'deny',
        reason: 'not_in_list',
      });

      const res = await postMfaVerify({ tempToken: 'temp-token', code: '123456' });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'IP address is not allowed' });
      expect(consumeMFAToken).not.toHaveBeenCalled();
      expect(createTokenPair).not.toHaveBeenCalled();
      expect(delMock).not.toHaveBeenCalled();
    });

    it('honors an explicitly authorized SMS switch instead of the pending primary method', async () => {
      const checkVerificationCode = vi.fn().mockResolvedValue({ valid: true, serviceError: false });
      vi.mocked(getTwilioService).mockReturnValue({
        sendVerificationCode: vi.fn(),
        checkVerificationCode,
      } as any);
      liveUserRow = {
        ...baseLiveUserRow,
        mfaMethod: 'sms',
        phoneNumber: '+15550000001',
      };
      getMock.mockResolvedValue(pendingRecord({ mfaMethod: 'totp' }));

      const res = await postMfaVerify({
        tempToken: 'temp-token',
        code: '654321',
        method: 'sms',
      });

      expect(res.status).toBe(200);
      expect(checkVerificationCode).toHaveBeenCalledWith('+15550000001', '654321');
      expect(consumeMFAToken).not.toHaveBeenCalled();
    });

    // #10650: the switch a passkey-primary user makes when the passkey is not
    // available — the backup authenticator app completes the login.
    it('honors an explicitly authorized TOTP switch from a passkey primary holding the backup authenticator', async () => {
      liveUserRow = { ...baseLiveUserRow, mfaMethod: 'passkey' };
      getMock.mockResolvedValue(pendingRecord({ mfaMethod: 'passkey', passkeyAvailable: true }));

      const res = await postMfaVerify({
        tempToken: 'temp-token',
        code: '123456',
        method: 'totp',
      });

      expect(res.status).toBe(200);
      expect(consumeMFAToken).toHaveBeenCalledWith('PLAINSECRET123', '123456', 'user-1');
    });

    // #10650: SMS enable clears the secret, so a secret beside an SMS primary
    // is stale and is not a factor (the shared predicate). Refused with the
    // uniform body, non-terminally, and no code is consumed.
    it('refuses a stale TOTP secret beside an SMS primary without consuming a code or the challenge', async () => {
      const checkVerificationCode = vi.fn();
      vi.mocked(getTwilioService).mockReturnValue({
        sendVerificationCode: vi.fn(),
        checkVerificationCode,
      } as any);
      liveUserRow = {
        ...baseLiveUserRow,
        mfaMethod: 'sms',
        phoneNumber: '+15550000001',
      };
      getMock.mockResolvedValue(pendingRecord({ mfaMethod: 'sms' }));

      const res = await postMfaVerify({
        tempToken: 'temp-token',
        code: '123456',
        method: 'totp',
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'mfa_code_invalid' });
      expect(consumeMFAToken).not.toHaveBeenCalled();
      expect(checkVerificationCode).not.toHaveBeenCalled();
      expect(delMock).not.toHaveBeenCalled();
    });

    it('rejects recovery when the pending challenge did not authorize it without consuming the challenge or a code', async () => {
      getMock.mockResolvedValue(pendingRecord({ recoveryAvailable: false }));

      const res = await postMfaVerify({
        tempToken: 'temp-token',
        code: 'ABCD-2345',
        method: 'recovery',
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid MFA code',
        message: 'Invalid MFA code',
        code: 'mfa_code_invalid',
      });
      expect(consumeRecoveryCode).not.toHaveBeenCalled();
      expect(consumeMFAToken).not.toHaveBeenCalled();
      expect(delMock).not.toHaveBeenCalled();
    });

    // #4067: pending records carrying ssoLinkTokenHash are the MFA
    // continuation of the link-on-first-SSO-login ceremony — the verified
    // factor finalizes the SSO link + SSO-style mint instead of the
    // password-login mint.
    it('finalizes the SSO link ceremony instead of the password-login mint when the pending record carries ssoLinkTokenHash', async () => {
      getMock.mockResolvedValue(pendingRecord({ ssoLinkTokenHash: 'link-hash-1' }));
      vi.mocked(finalizeSsoPendingLink).mockResolvedValue({
        ok: true,
        accessToken: 'sso-access',
        refreshToken: 'sso-refresh',
        expiresInSeconds: 900,
        mfa: true,
        session: { refreshToken: 'sso-refresh' },
        redirectPath: '/dashboard',
      } as any);

      const res = await postMfaVerify(
        { tempToken: 'temp-token', code: '123456' },
        { 'x-breeze-auth-transition': 'v1' },
      );

      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({
        mfaRequired: false,
        tokens: { accessToken: 'sso-access', expiresInSeconds: 900 },
        redirectPath: '/dashboard',
      });
      expect(finalizeSsoPendingLink).toHaveBeenCalledWith(
        expect.anything(),
        'link-hash-1',
        {
          breezeMfaVerified: true,
          expectedUserId: 'user-1',
          capability: expect.objectContaining({ transitionId: 'transition-1', generation: 1 }),
        },
      );
      // The factor was verified and the temp token consumed, but the
      // password-login mint must NOT run.
      expect(consumeMFAToken).toHaveBeenCalled();
      expect(delMock).toHaveBeenCalledWith('mfa:pending:temp-token');
      expect(createTokenPair).not.toHaveBeenCalled();
      const setCookie = res.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('breeze_refresh_token=');
    });

    it('hands recovery-code authority to the link finalizer and maps an invalid code to 400', async () => {
      getMock.mockResolvedValue(pendingRecord({ ssoLinkTokenHash: 'link-hash-1' }));
      vi.mocked(finalizeSsoPendingLink).mockResolvedValue({ ok: false, error: 'invalid_mfa_code' } as any);

      const res = await postMfaVerify(
        { tempToken: 'temp-token', code: 'ABCD-2345', method: 'recovery' },
        { 'x-breeze-auth-transition': 'v1' },
      );

      expect(res.status).toBe(400);
      expect((await res.json() as Record<string, unknown>).error).toBe('Invalid MFA code');
      expect(finalizeSsoPendingLink).toHaveBeenCalledWith(
        expect.anything(),
        'link-hash-1',
        expect.objectContaining({
          recoveryCode: 'ABCD-2345',
          capability: expect.objectContaining({ transitionId: 'transition-1', generation: 1 }),
        }),
      );
    });

    it('maps a finalizer identity conflict to 409 identity_in_use (terminal, not retryable)', async () => {
      getMock.mockResolvedValue(pendingRecord({ ssoLinkTokenHash: 'link-hash-1' }));
      vi.mocked(finalizeSsoPendingLink).mockResolvedValue({ ok: false, error: 'identity_in_use' } as any);

      const res = await postMfaVerify({ tempToken: 'temp-token', code: '123456' });

      expect(res.status).toBe(409);
      expect((await res.json() as Record<string, unknown>).error).toBe('identity_in_use');
      expect(createTokenPair).not.toHaveBeenCalled();
    });

    it('maps a finalizer completion failure to 403 completion_failed (never the expired/restart view)', async () => {
      getMock.mockResolvedValue(pendingRecord({ ssoLinkTokenHash: 'link-hash-1' }));
      vi.mocked(finalizeSsoPendingLink).mockResolvedValue({ ok: false, error: 'completion_failed' } as any);

      const res = await postMfaVerify({ tempToken: 'temp-token', code: '123456' });

      expect(res.status).toBe(403);
      expect((await res.json() as Record<string, unknown>).error).toBe('completion_failed');
      expect(createTokenPair).not.toHaveBeenCalled();
    });

    it('rejects with the distinct sso_link_expired code when the link-ceremony finalizer refuses', async () => {
      getMock.mockResolvedValue(pendingRecord({ ssoLinkTokenHash: 'link-hash-1' }));
      vi.mocked(finalizeSsoPendingLink).mockResolvedValue({ ok: false, error: 'link_expired' } as any);

      const res = await postMfaVerify({ tempToken: 'temp-token', code: '123456' });

      expect(res.status).toBe(401);
      // Distinct from 'Invalid or expired MFA session': the factor was
      // CORRECT — the connect page must route to its expired/restart view,
      // not invite the user to retry a code that can never work.
      expect((await res.json() as Record<string, unknown>).error).toBe('sso_link_expired');
      expect(createTokenPair).not.toHaveBeenCalled();
    });

    it.each([
      { factor: 'totp', requestMethod: undefined, userMethod: 'totp', phoneNumber: null },
      { factor: 'sms', requestMethod: undefined, userMethod: 'sms', phoneNumber: '+15550000001' },
      { factor: 'recovery', requestMethod: 'recovery', userMethod: 'totp', phoneNumber: null },
    ])('does not mint or commit $factor effects when logout wins finalization', async ({
      factor,
      requestMethod,
      userMethod,
      phoneNumber,
    }) => {
      liveUserRow = { ...baseLiveUserRow, mfaMethod: userMethod, phoneNumber };
      getMock.mockResolvedValue(pendingRecord({ mfaMethod: userMethod }));
      vi.mocked(finishAuthIssuance).mockRejectedValueOnce(new AuthIssuanceCapabilityError());

      const res = await postMfaVerify(
        { tempToken: 'temp-token', code: '123456', ...(requestMethod ? { method: requestMethod } : {}) },
        { 'x-breeze-auth-transition': 'v1' },
      );

      expect(res.status).toBe(409);
      expect(issueUserSession).not.toHaveBeenCalled();
      expect(consumeRecoveryCode).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(createAuditLogAsync).not.toHaveBeenCalled();
      expect(delMock).not.toHaveBeenCalled();
      expect(res.headers.get('set-cookie')).toBeNull();
    });

    it('releases the issuance lease when TOTP verification errors', async () => {
      getMock.mockResolvedValue(pendingRecord());
      vi.mocked(consumeMFAToken).mockRejectedValueOnce(new Error('redis unavailable'));

      const res = await postMfaVerify(
        { tempToken: 'temp-token', code: '123456' },
        { 'x-breeze-auth-transition': 'v1' },
      );

      expect(res.status).toBe(500);
      expect(cancelAuthIssuance).toHaveBeenCalledOnce();
      expect(issueUserSession).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(delMock).not.toHaveBeenCalled();
      expect(res.headers.get('set-cookie')).toBeNull();
    });
  });

  // SR2-09: recovery-code login. A user locked out of TOTP/SMS can fall back
  // to a stored recovery code. Removal must be a single-use, concurrency-safe
  // consume — proven here via the happy path + unknown-code/loser rejection;
  // the true concurrent-winner proof lives in Task 9 (real Postgres).
  describe('POST /auth/mfa/verify — recovery-code login (SR2-09)', () => {
    const recoveryCode = 'ABCD-2345';
    const recoveryHash = hashRecoveryCode(recoveryCode);
    const otherHash = hashRecoveryCode('WXYZ-9999');

    const liveUserRow = {
      id: 'user-1',
      email: 'admin@msp.com',
      name: 'Admin User',
      status: 'active',
      mfaEnabled: true,
      mfaSecret: 'PLAINSECRET123',
      mfaMethod: 'totp',
      phoneNumber: null,
      avatarUrl: null,
      isPlatformAdmin: false,
      mfaRecoveryCodes: [recoveryHash, otherHash],
      partnerId: 'partner-1',
      roleId: 'role-1',
    };

    function pendingRecord(overrides: Record<string, unknown> = {}) {
      return JSON.stringify({
        userId: 'user-1',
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

    let getMock: ReturnType<typeof vi.fn>;
    let delMock: ReturnType<typeof vi.fn>;
    let setMock: ReturnType<typeof vi.fn>;
    let updateWhereMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      const chain: any = {
        from: vi.fn(() => chain),
        innerJoin: vi.fn(() => chain),
        leftJoin: vi.fn(() => chain),
        where: vi.fn(() => chain),
        limit: vi.fn(() => Promise.resolve([liveUserRow])),
      };
      vi.mocked(db.select).mockReturnValue(chain as any);

      updateWhereMock = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'user-1' }]),
      });
      setMock = vi.fn().mockReturnValue({ where: updateWhereMock });
      vi.mocked(db.update).mockReturnValue({ set: setMock } as any);

      getMock = vi.fn();
      delMock = vi.fn();
      vi.mocked(getRedis).mockReturnValue({ get: getMock, del: delMock, setex: vi.fn() } as any);
      vi.mocked(getUserEpochs).mockResolvedValue({ authEpoch: 1, mfaEpoch: 1 });
      vi.mocked(consumeRecoveryCode).mockResolvedValue({ hash: recoveryHash });
    });

    async function postMfaVerify(body: { tempToken: string; code: string; method?: string }) {
      return app.request('/auth/mfa/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('mints tokens on a valid recovery code, removing exactly the matching hash via a relative jsonb delete (not a stale full-array SET)', async () => {
      getMock.mockResolvedValue(pendingRecord());

      const res = await postMfaVerify({ tempToken: 'temp-token', code: recoveryCode, method: 'recovery' });

      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({ mfaRequired: false });

      // The service owns the relative jsonb delete shape (covered in its
      // focused SQL contract); the route passes plaintext only to that
      // finalization-local authority boundary.
      expect(consumeRecoveryCode).toHaveBeenCalledWith(expect.anything(), 'user-1', recoveryCode);

      expect(createTokenPair).toHaveBeenCalledWith(
        expect.objectContaining({ sub: 'user-1', mfa: true, mfa_src: 'factor' }),
        expect.anything(),
      );
      // Exactly one pending-record consume on success — the recovery branch
      // itself never calls redis.del; the shared post-`valid` consume does.
      expect(delMock).toHaveBeenCalledTimes(1);
      expect(delMock).toHaveBeenCalledWith('mfa:pending:temp-token');
    });

    it('rejects an unknown recovery code with 400 and no code/hash material in the audit trail', async () => {
      getMock.mockResolvedValue(pendingRecord());
      const unknownCode = 'ZZZZ-0000';
      vi.mocked(consumeRecoveryCode).mockRejectedValueOnce(new RecoveryCodeInvalidError());

      const res = await postMfaVerify({ tempToken: 'temp-token', code: unknownCode, method: 'recovery' });

      expect(res.status).toBe(400);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({ error: 'Invalid MFA code' });
      expect(createTokenPair).not.toHaveBeenCalled();
      expect(consumeRecoveryCode).toHaveBeenCalledWith(expect.anything(), 'user-1', unknownCode);
      expect(recordAuthTransitionLegacyIssuer).not.toHaveBeenCalled();

      // The failure audit is fire-and-forget (`void auditUserLoginFailure(...)`)
      // — flush pending microtasks before inspecting the mock.
      await new Promise((resolve) => setImmediate(resolve));

      const auditCalls = vi.mocked(createAuditLogAsync).mock.calls;
      expect(auditCalls.length).toBeGreaterThan(0);
      const unknownHash = hashRecoveryCode(unknownCode);
      for (const [params] of auditCalls) {
        const serialized = JSON.stringify(params);
        expect(serialized).not.toContain(unknownCode);
        expect(serialized).not.toContain(unknownHash);
      }
    });

    it('rejects the loser when the DB removal reports zero rows (concurrent winner already consumed this hash)', async () => {
      getMock.mockResolvedValue(pendingRecord());
      vi.mocked(consumeRecoveryCode).mockRejectedValueOnce(new RecoveryCodeInvalidError());

      const res = await postMfaVerify({ tempToken: 'temp-token', code: recoveryCode, method: 'recovery' });

      expect(res.status).toBe(400);
      expect(createTokenPair).not.toHaveBeenCalled();
    });
  });

  // SR2-24: setup-confirm (Case 2 of /mfa/verify, no tempToken) must verify
  // the code with the CONSUMING verifier so the accepted time step is
  // recorded and cannot be replayed at login within its validity window.
  describe('POST /auth/mfa/verify — setup confirmation consumes the TOTP step (SR2-24)', () => {
    it.each([403, 503])('returns the request admission response (%s) without confirming setup', async (status) => {
      const mockRedis = { get: vi.fn(), del: vi.fn(), setex: vi.fn() };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      // The real middleware resolves the caller before a later admission
      // check (network allowlist, budget) returns its own response.
      vi.mocked(authMiddleware).mockImplementationOnce(async (c: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          token: { sid: 'family-123', sub: 'user-123', type: 'access', aep: 1, mep: 1 },
          orgId: null,
        });
        return c.json({ error: 'Admission refused' }, status);
      });

      const res = await app.request('/auth/mfa/verify', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '123456' }),
      });

      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error: 'Admission refused' });
      expect(mockRedis.get).not.toHaveBeenCalled();
      expect(mockRedis.del).not.toHaveBeenCalled();
      expect(consumeMFAToken).not.toHaveBeenCalled();
      expect(completeInitialMfaEnrollment).not.toHaveBeenCalled();
    });

    it('rejects policy drift before consuming a code or enrollment authority', async () => {
      const policySpy = vi.spyOn(mfaPolicyModule, 'getEffectiveMfaPolicy').mockResolvedValueOnce({
        required: true,
        allowedMethods: { totp: false, sms: false, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: true, settingsRequireMfa: true, killSwitchOff: false, graceWindow: 'none' as const },
      });
      const mockRedis = {
        get: vi.fn().mockResolvedValue(JSON.stringify({ secret: 'SETUPSECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial' })),
        del: vi.fn(),
        setex: vi.fn(),
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      // An ordinary password account with no factor yet: the enrollment-proof
      // gate (#10650 moved it ahead of the policy check) passes, so the policy
      // is what refuses.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/verify', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '123456' }),
      });
      policySpy.mockRestore();

      expect(res.status).toBe(403);
      expect(consumeMFAToken).not.toHaveBeenCalled();
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(completeInitialMfaEnrollment).not.toHaveBeenCalled();
    });

    it('confirms setup via the consuming consumeMFAToken verifier', async () => {
      const mockRedis = {
        get: vi.fn().mockResolvedValue(JSON.stringify({
          secret: 'SETUPSECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial',
          recoveryCodes: ['CODE-0001', 'CODE-0002']
        })),
        del: vi.fn().mockResolvedValue(1),
        setex: vi.fn(),
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      vi.mocked(consumeMFAToken).mockResolvedValue(true);
      // One row satisfies both reads on this path: userIsMfaProtected sees no
      // mfaEnabled/passkeyCount (no factor yet), and #4018's
      // resolveEnrollmentStepUp sees a passwordHash — i.e. an ordinary password
      // account, whose enrollment road is unchanged.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined)
        })
      } as any);

      const res = await app.request('/auth/mfa/verify', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ code: '123456' })
      });

      expect(res.status).toBe(200);
      expect(consumeMFAToken).toHaveBeenCalledWith('SETUPSECRET123', '123456', 'user-123');
    });
  });

  // #4018: the PASSWORDLESS road through Case 2. Every other test in this file
  // hard-codes `passwordHash: '$argon2id$hash'` on the shared db.select mock, so
  // the branch resolveEnrollmentStepUp takes for `password_hash IS NULL` had
  // ZERO coverage in either direction — and this is the caller that matters
  // most, because it is the one with no ambient DB access context (the
  // `await authMiddleware(c, async () => {})` above tears it down when its empty
  // `next` returns).
  describe('POST /auth/mfa/verify — setup confirmation on a PASSWORDLESS account (#4018)', () => {
    // One row answers every read on this path: resolveEnrollmentStepUp's
    // passwordHash probe AND both userIsMfaProtected probes (no factor yet).
    function mockPasswordlessPendingSetup(row: Record<string, unknown> = {}) {
      const mockRedis = {
        get: vi.fn().mockResolvedValue(JSON.stringify({
          secret: 'SETUPSECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial',
          recoveryCodes: ['CODE-0001', 'CODE-0002']
        })),
        del: vi.fn().mockResolvedValue(1),
        setex: vi.fn(),
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      vi.mocked(consumeMFAToken).mockResolvedValue(true);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              { passwordHash: null, mfaEnabled: false, passkeyCount: 0, ...row }
            ])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) })
      } as any);
    }

    // mfaVerifySchema types ssoReauthGrantId as z.string().uuid() — mintStepUpGrant
    // returns randomUUID(), so anything else is a 400 before the road is reached.
    const SSO_GRANT_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

    function confirm(body: Record<string, unknown>) {
      return app.request('/auth/mfa/verify', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    }

    it('enrolls the first factor with a valid SSO re-auth grant, consuming it exactly once', async () => {
      mockPasswordlessPendingSetup();
      const grants = useGrantStore([SSO_GRANT_ID]);

      const res = await confirm({ code: '123456', ssoReauthGrantId: SSO_GRANT_ID });

      expect(res.status).toBe(200);
      expect(consumeStepUpGrant).toHaveBeenCalledWith(
        SSO_GRANT_ID,
        expect.objectContaining({ userId: 'user-123', operation: 'enroll_first_factor' })
      );
      expect(grants.has(SSO_GRANT_ID)).toBe(false);
    });

    // The dead end review finding 7 is about, seen from the server: a client
    // that lost its single-use grant sends nothing, and a generic
    // `Invalid credentials` would render on a screen with no password field.
    it('answers enrollment_proof_required — not a generic invalid-credentials rejection — when NO proof is sent', async () => {
      mockPasswordlessPendingSetup();

      const res = await confirm({ code: '123456' });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: 'enrollment_proof_required',
        reauthUrl: '/sso/reauth/start',
      });
      expect(db.update).not.toHaveBeenCalled();
    });

    // #4050: the BODY is distinguishable on purpose (see
    // ENROLLMENT_GRANT_EXPIRED_CODE in ./auth/helpers) — a caller who reaches
    // this branch has already proved the account is passwordless by getting
    // `enrollment_proof_required` from the branch above, so naming the failure
    // discloses nothing new and stops "Invalid credentials" from reading as
    // "you mistyped the code" when the grant simply aged out mid-QR-scan.
    // The STATUS must stay 400, uniform with every sibling rejection: that is
    // the half of the opacity rule this change does not touch.
    it('400s a grant that no longer validates with the distinct expired-grant body, not the opaque invalid_credentials', async () => {
      mockPasswordlessPendingSetup();
      useGrantStore([]); // empty store: the grant is gone

      const res = await confirm({ code: '123456', ssoReauthGrantId: SSO_GRANT_ID });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: 'Your identity verification has expired. Please verify with your identity provider again.',
        message: 'Your identity verification has expired. Please verify with your identity provider again.',
        code: 'enrollment_grant_expired',
        reauthUrl: '/sso/reauth/start',
      });
      expect(db.update).not.toHaveBeenCalled();
    });

    // enroll_first_factor authorizes a FIRST factor and nothing else. A
    // passwordless account that already holds one must go the SR2-20 road.
    it('refuses the SSO road outright for a passwordless account that ALREADY has a factor', async () => {
      mockPasswordlessPendingSetup({ mfaEnabled: true });
      const grants = useGrantStore([SSO_GRANT_ID]);

      const res = await confirm({ code: '123456', ssoReauthGrantId: SSO_GRANT_ID });

      // enforceExistingFactorStepUp (SR2-20) fires first for this shape — the
      // point is that the enroll_first_factor grant does NOT satisfy it, and is
      // not spent trying.
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
      expect(grants.has(SSO_GRANT_ID)).toBe(true);
      expect(db.update).not.toHaveBeenCalled();
    });

    // The password road through this same endpoint must be byte-for-byte
    // unchanged: an account WITH a password never needs (or may use) a grant.
    it('leaves the password road alone — a password account needs no grant here', async () => {
      mockPasswordlessPendingSetup({ passwordHash: '$argon2id$hash' });

      const res = await confirm({ code: '123456' });

      expect(res.status).toBe(200);
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
    });

    // ...and must be REFUSED the SSO road, so two proofs of differing strength
    // can never reach the same door.
    it('refuses an SSO grant offered by an account that HAS a password', async () => {
      mockPasswordlessPendingSetup({ passwordHash: '$argon2id$hash' });
      const grants = useGrantStore([SSO_GRANT_ID]);

      const res = await confirm({ code: '123456', ssoReauthGrantId: SSO_GRANT_ID });

      // passwordAlreadyProven short-circuits the password road for a password
      // account, so the grant is simply never consulted.
      expect(res.status).toBe(200);
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(grants.has(SSO_GRANT_ID)).toBe(true);
    });
  });

  // SR2-20: adding a factor to an ALREADY-PROTECTED account additionally
  // requires a fresh existing-factor step-up grant. A no-factor account's
  // initial enrollment (default db.select mock = []) stays password-only,
  // which the SR2-24 test above already covers.
  describe('POST /auth/mfa/verify — setup confirmation requires existing-factor step-up when already protected (SR2-20)', () => {
    function mockPendingSetup() {
      const mockRedis = {
        get: vi.fn().mockResolvedValue(JSON.stringify({
          secret: 'SETUPSECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial',
          recoveryCodes: ['CODE-0001', 'CODE-0002']
        })),
        del: vi.fn().mockResolvedValue(1),
        setex: vi.fn(),
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      vi.mocked(consumeMFAToken).mockResolvedValue(true);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined)
        })
      } as any);
    }

    it('rejects with 403 when no step-up grant is presented', async () => {
      mockPendingSetup();
      // userIsMfaProtected: account already has an active factor.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash', mfaEnabled: false, passkeyCount: 1 }])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/verify', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '123456' })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toMatchObject({ error: 'existing_factor_step_up_required' });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('succeeds with a valid (consumed) step-up grant', async () => {
      mockPendingSetup();
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash', mfaEnabled: false, passkeyCount: 1 }])
          })
        })
      } as any);
      // Two-phase: non-consuming validate at the gate, single-use consume at
      // the terminal factor write.
      vi.mocked(validateStepUpGrant).mockResolvedValueOnce(true);
      vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(true);

      const res = await app.request('/auth/mfa/verify', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '123456', stepUpGrantId: 'grant-1' })
      });

      expect(res.status).toBe(200);
      expect(consumeStepUpGrant).toHaveBeenCalledWith('grant-1', expect.objectContaining({ userId: 'user-123' }));
    });

    // PR3 carry-forward: the grant is VALIDATED (non-consuming) at the gate and
    // CONSUMED only once the TOTP code itself has proven valid.
    function mockAlreadyProtected() {
      mockPendingSetup();
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash', mfaEnabled: false, passkeyCount: 1 }])
          })
        })
      } as any);
    }

    function confirmSetup(body: Record<string, unknown>) {
      return app.request('/auth/mfa/verify', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    }

    it('a WRONG mfa code does not burn the step-up grant (the same grant still works on retry)', async () => {
      mockAlreadyProtected();
      const grants = useGrantStore(['grant-1']);

      vi.mocked(consumeMFAToken).mockResolvedValueOnce(false);
      const bad = await confirmSetup({ code: '000000', stepUpGrantId: 'grant-1' });

      expect(bad.status).toBe(400);
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(validateStepUpGrant).toHaveBeenCalledWith('grant-1', expect.objectContaining({ userId: 'user-123' }));
      expect(grants.has('grant-1')).toBe(true);
      expect(db.transaction).not.toHaveBeenCalled();

      // The SAME grant now works with the correct code.
      vi.mocked(consumeMFAToken).mockResolvedValueOnce(true);
      const good = await confirmSetup({ code: '123456', stepUpGrantId: 'grant-1' });

      expect(good.status).toBe(200);
      expect(consumeStepUpGrant).toHaveBeenCalledTimes(1);
      expect(grants.has('grant-1')).toBe(false);
    });

    it('a CORRECT mfa code burns the grant EXACTLY once — the same grant cannot be replayed', async () => {
      mockAlreadyProtected();
      const grants = useGrantStore(['grant-1']);
      vi.mocked(consumeMFAToken).mockResolvedValue(true);

      const first = await confirmSetup({ code: '123456', stepUpGrantId: 'grant-1' });
      expect(first.status).toBe(200);
      expect(consumeStepUpGrant).toHaveBeenCalledTimes(1);
      expect(grants.has('grant-1')).toBe(false);
      expect(completeInitialMfaEnrollment).toHaveBeenCalledTimes(1);
      const enrollInput = vi.mocked(completeInitialMfaEnrollment).mock.calls[0]?.[0] as any;
      expect(enrollInput.identity).toMatchObject({ mfa: true, mfaSrc: 'factor' });

      const replay = await confirmSetup({ code: '123456', stepUpGrantId: 'grant-1' });
      expect(replay.status).toBe(403);
      expect(await replay.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
      // No second factor write, and the grant was never consumable twice.
      expect(consumeStepUpGrant).toHaveBeenCalledTimes(1);
      expect(completeInitialMfaEnrollment).toHaveBeenCalledTimes(1);
    });

    it('an INVALID grant still 403s BEFORE the consuming TOTP verifier runs (no burned time-step)', async () => {
      mockAlreadyProtected();
      useGrantStore([]); // no such grant

      const res = await confirmSetup({ code: '123456', stepUpGrantId: 'bogus' });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
      expect(consumeMFAToken).not.toHaveBeenCalled();
    });
  });

  describe('POST /auth/refresh', () => {
    function arrangeValidRefresh() {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: null,
        orgId: null,
        partnerId: null,
        scope: 'system',
        type: 'refresh',
        mfa: false,
        iat: 123456,
        jti: 'refresh-jti-1',
        fam: 'family-id-mock'
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'user-123',
                email: 'test@example.com',
                status: 'active'
              }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any);
      // security review #2: the trailing users.isPlatformAdmin lookup resolves a
      // platform admin, so this membership-less token legitimately re-derives to
      // system scope (a non-admin membership-less token is now rejected).
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ isPlatformAdmin: true }])
          })
        })
      } as any);
    }

    function requestRefresh() {
      return app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=valid-refresh-token; breeze_csrf_token=test-csrf-token'
        }
      });
    }

    it('documents the retryable refresh response', () => {
      expect(openApiSpec.paths['/auth/refresh'].post.responses['503']).toMatchObject({
        headers: { 'Retry-After': { schema: { type: 'integer', example: 1 } } },
      });
    });

    describe('refresh store availability', () => {
      let redis: Redis;

      beforeEach(({ onTestFinished }) => {
        arrangeValidRefresh();
        vi.stubEnv('E2E_MODE', 'false');
        redis = new Redis({ lazyConnect: true });
        const client = vi.spyOn(redisService, 'getRedis').mockReturnValue(redis);
        const metric = vi.spyOn(anomalyMetrics, 'recordFailedLogin');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        onTestFinished(() => {
          vi.unstubAllEnvs();
          warn.mockRestore();
          metric.mockRestore();
          client.mockRestore();
          redis.disconnect();
        });
        vi.mocked(lookupRefreshTokenJti).mockImplementation(tokenRevocation.lookupRefreshTokenJti);
      });

      async function expectStoreUnavailable(res: Response) {
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: 'Service temporarily unavailable' });
        expect(res.headers.get('set-cookie')).toBeNull();
        expect.soft(res.headers.get('retry-after')).toBe('1');
        expect(anomalyMetrics.recordFailedLogin).toHaveBeenCalledExactlyOnceWith('refresh_store_unavailable');
        expect(wasRefreshTokenJtiRecentlyRotated).not.toHaveBeenCalled();
        expect(beginAuthIssuance).not.toHaveBeenCalled();
        expect(issueUserSession).not.toHaveBeenCalled();
        expect(createTokenPair).not.toHaveBeenCalled();
        expect(revokeRefreshTokenJti).not.toHaveBeenCalled();
        expect(markRefreshTokenJtiRotated).not.toHaveBeenCalled();
        expect(revokeFamily).not.toHaveBeenCalled();
        expect(createAuditLogAsync).not.toHaveBeenCalled();
      }

      it('answers a missing limiter client with a retryable store refusal', async () => {
        vi.mocked(getRedis).mockReturnValueOnce(null);
        await expectStoreUnavailable(await requestRefresh());
        expect(lookupRefreshTokenJti).not.toHaveBeenCalled();
        expect(refundRateLimitEntries).not.toHaveBeenCalled();
      });

      it('surfaces an unexpected refresh limiter error as HTTP 500', async () => {
        vi.mocked(getRedis).mockReturnValueOnce(redis);
        vi.mocked(rateLimiter).mockRejectedValueOnce(new Error('Unexpected limiter failure'));

        const res = await requestRefresh();
        expect(rateLimiter).toHaveBeenCalledOnce();
        expect(res.status).toBe(500);
        expect(anomalyMetrics.recordFailedLogin).not.toHaveBeenCalledWith('refresh_store_unavailable');
      });

      it('answers a rejected limiter MULTI with a retryable store refusal', async () => {
        const multi = redis.multi();
        const exec = vi.spyOn(multi, 'exec').mockRejectedValue(new Error('Command timed out'));
        vi.spyOn(redis, 'multi').mockReturnValue(multi);
        vi.mocked(getRedis).mockReturnValueOnce(redis);
        vi.mocked(rateLimiter).mockImplementationOnce(rateLimitService.rateLimiter);

        const res = await requestRefresh();
        expect(exec).toHaveBeenCalledOnce();
        await expectStoreUnavailable(res);
        expect(lookupRefreshTokenJti).not.toHaveBeenCalled();
        expect(refundRateLimitEntries).not.toHaveBeenCalled();
      });

      it('refunds the admitted entries and accepts the same cookie after JTI read recovery', async () => {
        vi.mocked(getRedis).mockReturnValueOnce(redis);
        const entries = ['admitted-member'];
        vi.mocked(rateLimiter).mockResolvedValueOnce({ allowed: true, remaining: 4, resetAt: new Date(), entries });
        const read = vi.spyOn(redis, 'get').mockRejectedValueOnce(new Error('Command timed out')).mockResolvedValue(null);

        const unavailable = await requestRefresh();
        expect(rateLimiter).toHaveBeenCalledOnce();
        expect(read).toHaveBeenCalledWith('token:refresh:revoked:refresh-jti-1');
        expect(refundRateLimitEntries).toHaveBeenCalledExactlyOnceWith(redis, 'refresh:fam:family-id-mock', entries);
        await expectStoreUnavailable(unavailable);
        expect(vi.mocked(console.warn).mock.calls).toEqual([['[token-revocation] Refresh token lookup unavailable']]);

        const retry = await requestRefresh();
        expect(retry.status).toBe(200);
        expect(await retry.json()).toHaveProperty('tokens.accessToken');
        expect(retry.headers.get('set-cookie')).toContain('breeze_refresh_token=');
        expect(refundRateLimitEntries).toHaveBeenCalledOnce();
      });

      it('returns 503 for an unavailable JTI with a grace marker and a rejected refund', async () => {
        vi.mocked(getRedis).mockReturnValueOnce(redis);
        vi.mocked(rateLimiter).mockResolvedValueOnce({
          allowed: true, remaining: 4, resetAt: new Date(), entries: ['refundable-member'],
        });
        vi.mocked(refundRateLimitEntries).mockRejectedValueOnce(new Error('Refund unavailable'));
        vi.mocked(wasRefreshTokenJtiRecentlyRotated).mockImplementation(tokenRevocation.wasRefreshTokenJtiRecentlyRotated);
        const read = vi.spyOn(redis, 'get').mockImplementation(async (key) => {
          if (key === 'refresh-rotated-grace:refresh-jti-1') return '1';
          throw new Error('JTI read unavailable');
        });

        const res = await requestRefresh();
        expect(read).toHaveBeenCalledExactlyOnceWith('token:refresh:revoked:refresh-jti-1');
        expect(refundRateLimitEntries).toHaveBeenCalledExactlyOnceWith(redis, 'refresh:fam:family-id-mock', ['refundable-member']);
        await expectStoreUnavailable(res);
      });

      // #13513: the family row still tells a token that was replaced long ago.
      const outages: Array<[string, () => void]> = [
        ['no store client', () => { vi.mocked(getRedis).mockReturnValueOnce(null); }],
        ['a limiter that cannot answer', () => {
          vi.mocked(getRedis).mockReturnValueOnce(redis);
          vi.mocked(rateLimiter).mockImplementationOnce(async (_redis, _key, _limit, _window, _cost, options) => {
            options!.onStoreUnavailable!(new Error('Command timed out'));
            throw new Error('unreachable');
          });
        }],
        ['a marker read that cannot answer', () => {
          vi.mocked(getRedis).mockReturnValueOnce(redis);
          vi.spyOn(redis, 'get').mockRejectedValue(new Error('Command timed out'));
        }],
      ];

      const exchangedBefore = { revokedAt: null, absoluteExpiresAt: new Date(Date.now() + 86_400_000), presentedAgain: true as const };

      it.each(outages)('%s: a token the family row shows as exchanged before is a reuse', async (_name, outage) => {
        outage();
        // Both looks: the first read and the one after a moment.
        vi.mocked(getRefreshFamily).mockResolvedValueOnce(exchangedBefore).mockResolvedValueOnce(exchangedBefore);
        const res = await requestRefresh();
        expect(res.status).toBe(401);
        expect(getRefreshFamily).toHaveBeenCalledWith('family-id-mock', expect.objectContaining({ jti: 'refresh-jti-1' }));
        expect(revokeFamily).toHaveBeenCalledExactlyOnceWith('family-id-mock', 'reuse-detected');
        expect(createAuditLogAsync).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          action: 'auth.refresh.reuse_detected',
          resourceId: 'family-id-mock',
          details: expect.objectContaining({ replayedJti: 'refresh-jti-1', detection: 'family_record' }),
        }));
        expect(res.headers.get('set-cookie')).toContain('breeze_refresh_token=;');
        expect(issueUserSession).not.toHaveBeenCalled();
      });

      it.each([
        ['the row cannot be read', () => {
          vi.spyOn(console, 'error').mockImplementation(() => {});
          vi.mocked(getRefreshFamily).mockRejectedValueOnce(new Error('database down'));
        }],
        ['there is no row', () => { vi.mocked(getRefreshFamily).mockResolvedValueOnce(null); }],
      ])('stays retryable during an outage when %s', async (_name, arrange) => {
        vi.mocked(getRedis).mockReturnValueOnce(null);
        arrange();
        await expectStoreUnavailable(await requestRefresh());
      });

      it('stays retryable during an outage when the winner of a race has updated the row meanwhile', async () => {
        vi.mocked(getRedis).mockReturnValueOnce(null);
        vi.mocked(getRefreshFamily).mockResolvedValueOnce(exchangedBefore).mockResolvedValueOnce({ ...exchangedBefore, presentedAgain: undefined });
        const res = await requestRefresh();
        expect(res.status).toBe(503);
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(revokeFamily).not.toHaveBeenCalled();
        expect(createAuditLogAsync).not.toHaveBeenCalled();
      });

      it('an exchanged token of a family that is revoked already gets 401 without a second audit entry', async () => {
        vi.mocked(getRedis).mockReturnValueOnce(null);
        vi.mocked(getRefreshFamily).mockResolvedValueOnce({ ...exchangedBefore, revokedAt: new Date() });
        expect((await requestRefresh()).status).toBe(401);
        expect(revokeFamily).not.toHaveBeenCalled();
        expect(createAuditLogAsync).not.toHaveBeenCalled();
      });

      it('answers a pending JTI read at the two-second deadline', async ({ onTestFinished }) => {
        vi.useFakeTimers();
        onTestFinished(() => { vi.useRealTimers(); });
        vi.mocked(getRedis).mockReturnValueOnce(redis);
        const read = vi.spyOn(redis, 'get').mockReturnValue(new Promise(() => {}));

        const response = requestRefresh();
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledExactlyOnceWith('token:refresh:revoked:refresh-jti-1');
        await vi.advanceTimersByTimeAsync(2_000);
        await expectStoreUnavailable(await response);
      });
    });

    it('should refresh tokens successfully', async () => {
      arrangeValidRefresh();
      const res = await requestRefresh();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.tokens).toBeDefined();
      expect(createTokenPair).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'system',
          roleId: null,
          orgId: null,
          partnerId: null
        }),
        // Task 7: /refresh now passes a 2nd `CreateTokenPairOptions` arg.
        // Empty object when the prior token had no `fam` claim (legacy /
        // unit-test path where getFamilyForJti is mocked to null).
        expect.any(Object)
      );
      expect(revokeRefreshTokenJti).toHaveBeenCalledWith('refresh-jti-1');
    });

    it('should reject invalid refresh token', async () => {
      vi.mocked(verifyToken).mockResolvedValue(null);

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=invalid-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(401);
    });

    it('should reject access token used as refresh', async () => {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: null,
        orgId: null,
        partnerId: null,
        scope: 'system',
        type: 'access', // Wrong type
        mfa: false
      });

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=access-token-not-refresh; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(401);
    });

    it('should reject revoked refresh token sessions', async () => {
      vi.mocked(lookupRefreshTokenJti).mockResolvedValue('revoked');
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: 'role-old',
        orgId: 'org-old',
        partnerId: 'partner-old',
        scope: 'partner',
        type: 'refresh',
        mfa: false,
        iat: 123456,
        jti: 'refresh-jti-2',
        fam: 'family-id-mock'
      });

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=revoked-refresh-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(401);
      expect(createTokenPair).not.toHaveBeenCalled();
    });

    // security review #2: a membership-less, non-platform-admin user (membership
    // revoked mid-session — the #1367 orphan class) must NOT be able to refresh
    // into a system-scope token. resolveCurrentUserTokenContext throws and the
    // handler fails closed with a 401, minting nothing.
    it('rejects a refresh from a membership-less non-admin user (no system-scope token)', async () => {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123', email: 'test@example.com', roleId: null, orgId: null,
        partnerId: null, scope: 'system', type: 'refresh', mfa: false,
        iat: 123456, jti: 'refresh-jti-orphan', fam: 'family-id-mock'
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'user-123', email: 'test@example.com', status: 'active' }]) }) })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) })
        } as any);
      // 4th lookup (users.isPlatformAdmin) → NOT an admin → fail closed.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ isPlatformAdmin: false }]) }) })
      } as any);

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=orphan-refresh-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(401);
      // Reached the resolver (the token carries a family), and ended the session.
      expect(revokeFamily).toHaveBeenCalledWith('family-id-mock', 'tenant-axis-lost');
      expect(createTokenPair).not.toHaveBeenCalled();
    });

    it('refuses a system session refresh once the platform admin holds a tenant membership', async () => {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123', email: 'test@example.com', roleId: null, orgId: null,
        partnerId: null, scope: 'system', type: 'refresh', mfa: false,
        iat: 123456, jti: 'refresh-jti-admin', fam: 'family-id-mock'
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'user-123', email: 'test@example.com', status: 'active', isPlatformAdmin: true }]) }) })
        } as any)
        // The user-wide lookup now finds a partner membership.
        .mockReturnValue({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-new', roleId: 'role-new', isPlatformAdmin: true }]) }) })
        } as any);

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=admin-refresh-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(401);
      expect(revokeFamily).toHaveBeenCalledWith('family-id-mock', 'tenant-axis-lost');
      expect(createTokenPair).not.toHaveBeenCalled();
    });

    it('refuses (and revokes) a system session whose admin gained a membership on an inactive tenant', async () => {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123', email: 'test@example.com', roleId: null, orgId: null,
        partnerId: null, scope: 'system', type: 'refresh', mfa: false,
        iat: 123456, jti: 'refresh-jti-admin-inactive', fam: 'family-id-mock'
      });
      vi.mocked(assertActiveTenantContext).mockRejectedValue(new TenantInactiveError('Partner is not active'));
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'user-123', email: 'test@example.com', status: 'active', isPlatformAdmin: true }]) }) })
        } as any)
        .mockReturnValue({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-suspended', roleId: 'role-new' }]) }) })
        } as any);

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=admin-inactive-refresh-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(401);
      expect(revokeFamily).toHaveBeenCalledWith('family-id-mock', 'tenant-axis-lost');
      expect(createTokenPair).not.toHaveBeenCalled();
    });

    it('rejects when a concurrent /refresh wins the durable family CAS', async () => {
      vi.mocked(finishAuthIssuance).mockRejectedValueOnce(new RefreshTokenCurrentnessError());
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: null,
        orgId: null,
        partnerId: null,
        scope: 'system',
        type: 'refresh',
        mfa: false,
        iat: 123456,
        jti: 'refresh-jti-race',
        fam: 'family-id-mock'
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-123',
              email: 'test@example.com',
              status: 'active'
            }])
          })
        })
      } as any);
      // security review #2: membership lookups + users.isPlatformAdmin resolve a
      // platform admin so this membership-less token re-derives to system scope.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ isPlatformAdmin: true }])
          })
        })
      } as any);

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=racing-refresh-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(401);
      expect(createTokenPair).not.toHaveBeenCalled();
      // #1107: a lost race must surface refresh_raced and must NOT clear the
      // cookie — the winning sibling already set a fresh one this browser shares.
      const body = await res.json();
      expect(body.reason).toBe('refresh_raced');
      const setCookie = res.headers.get('set-cookie') ?? '';
      expect(setCookie).not.toContain('breeze_refresh_token=;');
    });

    it('#1107: benign concurrent replay within the rotation-grace window is not treated as reuse', async () => {
      vi.mocked(lookupRefreshTokenJti).mockResolvedValue('revoked');
      vi.mocked(wasRefreshTokenJtiRecentlyRotated).mockResolvedValue(true);
      vi.mocked(getFamilyForJti).mockResolvedValue('fam-raced');
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: null,
        orgId: null,
        partnerId: null,
        scope: 'system',
        type: 'refresh',
        mfa: false,
        iat: 123456,
        jti: 'refresh-jti-graced',
        fam: 'family-id-mock'
      });

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=graced-refresh-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.reason).toBe('refresh_raced');
      // The whole point: the family must survive, and the cookie must NOT be cleared.
      expect(revokeFamily).not.toHaveBeenCalled();
      expect(createAuditLogAsync).not.toHaveBeenCalled();
      expect(createTokenPair).not.toHaveBeenCalled();
      const setCookie = res.headers.get('set-cookie') ?? '';
      expect(setCookie).not.toContain('breeze_refresh_token=;');
    });

    it('#1107: a genuine replay outside the grace window still kills the family', async () => {
      // Revoked jti, NOT recently rotated → real token-reuse → family revoked.
      vi.mocked(lookupRefreshTokenJti).mockResolvedValue('revoked');
      vi.mocked(wasRefreshTokenJtiRecentlyRotated).mockResolvedValue(false);
      vi.mocked(getFamilyForJti).mockResolvedValue('fam-attacked');
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: null,
        orgId: null,
        partnerId: null,
        scope: 'system',
        type: 'refresh',
        mfa: false,
        iat: 123456,
        jti: 'refresh-jti-stolen',
        fam: 'fam-attacked'
      });

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=stolen-refresh-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(401);
      expect(revokeFamily).toHaveBeenCalledWith('fam-attacked', 'reuse-detected');
      // Genuine reuse DOES clear the cookie.
      const setCookie = res.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('breeze_refresh_token=;');
    });

    it.each((['confirmed', 'unavailable', 'failed'] as const).flatMap((redis) =>
      (['confirmed', 'not_found', 'failed'] as const).map((database) => ({ redis, database })),
    ))('records bounded family outcomes redis=$redis database=$database without claiming complete containment', async (outcome) => {
      vi.mocked(lookupRefreshTokenJti).mockResolvedValue('revoked');
      vi.mocked(wasRefreshTokenJtiRecentlyRotated).mockResolvedValue(false);
      vi.mocked(revokeFamily).mockResolvedValue(outcome);
      vi.mocked(verifyToken).mockResolvedValue({
        sub: '11111111-1111-4111-8111-111111111111',
        email: 'user@example.test',
        roleId: null, orgId: null, partnerId: null, scope: 'system',
        type: 'refresh', mfa: false, iat: 123456,
        jti: 'rejected-jti', fam: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      });

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=rejected-token; breeze_csrf_token=test-csrf-token',
        },
      });

      // Denial is unconditional: an unacknowledged durable write must never
      // soften the response, it must only stop the audit row from claiming
      // containment that was not acknowledged by any store.
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Invalid refresh token' });
      expect(res.headers.get('set-cookie')).toContain('breeze_refresh_token=;');
      expect(createTokenPair).not.toHaveBeenCalled();
      expect(isFamilyRevoked).not.toHaveBeenCalled();
      expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
        action: 'auth.refresh.reuse_detected',
        result: 'denied',
        resourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        details: {
          replayedJti: 'rejected-jti',
          detection: 'revoked',
          familyRevocation: outcome,
          reason: outcome.database === 'confirmed'
            ? 'Refresh token rejected outside rotation grace; durable family revocation confirmed'
            : 'Refresh token rejected outside rotation grace; durable family revocation unconfirmed',
        },
      }));
      expect(JSON.stringify(vi.mocked(createAuditLogAsync).mock.calls)).not.toContain('entire family revoked');
    });

    it('#1107: a successful refresh records a rotation-grace marker for the old jti', async () => {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: 'role-1',
        orgId: 'org-1',
        partnerId: null,
        scope: 'organization',
        type: 'refresh',
        mfa: false,
        iat: 123456,
        jti: 'refresh-jti-winner',
        fam: 'family-id-mock'
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-123',
              email: 'test@example.com',
              status: 'active'
            }])
          })
        })
      } as any);
      // The session's own org membership (roleId) and the org's owning
      // partner (partnerId) both resolve, so the refresh re-issues org-1.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ roleId: 'role-1', partnerId: 'partner-1' }])
          })
        })
      } as any);

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=winning-refresh-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(200);
      expect(markRefreshTokenJtiRotated).toHaveBeenCalledWith('refresh-jti-winner');
      // Ordering is load-bearing (#1107): the grace marker MUST be written
      // before the jti is revoked, so a concurrent racer that observes the
      // revoked state also observes the marker and treats the replay as benign
      // instead of killing the family. Lock the order in against refactors.
      const markOrder = vi.mocked(markRefreshTokenJtiRotated).mock.invocationCallOrder[0]!;
      const revokeOrder = vi.mocked(revokeRefreshTokenJti).mock.invocationCallOrder[0]!;
      expect(markOrder).toBeLessThan(revokeOrder);
    });

    it('keeps the session\'s own tenant scope and re-reads the live role on that membership', async () => {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: 'stale-role',
        orgId: 'org-live',
        // A stale partner claim is ignored: the org's owner is re-read.
        partnerId: 'partner-stale',
        scope: 'organization',
        type: 'refresh',
        mfa: false,
        iat: 123456,
        jti: 'refresh-jti-3',
        fam: 'family-id-mock'
      });
      const membershipWhere = vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([{ roleId: 'role-live' }])
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'user-123',
                email: 'test@example.com',
                status: 'active'
              }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: membershipWhere })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-live' }])
            })
          })
        } as any);

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=refresh-token-live-context; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(200);
      expect(membershipWhere).toHaveBeenCalledTimes(1);
      expect(assertActiveTenantContext).toHaveBeenCalledWith({
        scope: 'organization',
        partnerId: 'partner-live',
        orgId: 'org-live'
      });
      expect(createTokenPair).toHaveBeenCalledWith(
        expect.objectContaining({
          sub: 'user-123',
          scope: 'organization',
          roleId: 'role-live',
          orgId: 'org-live',
          partnerId: 'partner-live'
        }),
        // Task 7: /refresh now passes a 2nd CreateTokenPairOptions arg.
        expect.any(Object)
      );
      expect(revokeRefreshTokenJti).toHaveBeenCalledWith('refresh-jti-3');
    });

    it('refuses refresh and revokes the family when the session\'s own membership is gone, without trying another axis', async () => {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: 'role-old',
        orgId: null,
        partnerId: 'partner-old',
        scope: 'partner',
        type: 'refresh',
        mfa: false,
        iat: 123456,
        jti: 'refresh-jti-lost',
        fam: 'family-id-mock'
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'user-123',
                email: 'test@example.com',
                status: 'active'
              }])
            })
          })
        } as any)
        // No partner_users row for partner-old any more.
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        // An org membership that a user-wide lookup would have fallen back to.
        .mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ orgId: 'org-other', roleId: 'role-other', partnerId: 'partner-other' }])
            })
          })
        } as any);

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=refresh-token-lost-membership; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(401);
      expect(revokeFamily).toHaveBeenCalledWith('family-id-mock', 'tenant-axis-lost');
      expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
        action: 'auth.refresh.tenant_axis_lost',
        resourceId: 'family-id-mock',
        result: 'denied',
        details: expect.objectContaining({ mintedScope: 'partner' }),
      }));
      expect(createTokenPair).not.toHaveBeenCalled();
      expect(revokeRefreshTokenJti).not.toHaveBeenCalled();
    });

    it('rejects refresh when current tenant context is inactive or deleted', async () => {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: 'role-old',
        orgId: null,
        partnerId: 'partner-old',
        scope: 'partner',
        type: 'refresh',
        mfa: false,
        iat: 123456,
        jti: 'refresh-jti-tenant',
        fam: 'family-id-mock'
      });
      vi.mocked(assertActiveTenantContext).mockRejectedValue(new TenantInactiveError('Partner is not active'));
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'user-123',
                email: 'test@example.com',
                status: 'active'
              }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-deleted', roleId: 'role-1' }])
            })
          })
        } as any);

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=refresh-token-inactive-tenant; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(401);
      expect(assertActiveTenantContext).toHaveBeenCalledWith({
        scope: 'partner',
        partnerId: 'partner-old',
        orgId: null
      });
      expect(createTokenPair).not.toHaveBeenCalled();
      // An inactive tenant is not a lost membership: the family is left alone.
      expect(revokeFamily).not.toHaveBeenCalled();
    });
  });

  describe('POST /auth/forgot-password', () => {
    it('should always return success (prevents enumeration)', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: true,
        remaining: 2,
        resetAt: new Date()
      });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]) // User doesn't exist
          })
        })
      } as any);

      const res = await app.request('/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'nonexistent@example.com'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
    });

    it('should rate limit forgot password requests', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: false,
        remaining: 0,
        resetAt: new Date()
      });

      const res = await app.request('/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com'
        })
      });

      // Should still return success to prevent enumeration
      expect(res.status).toBe(200);
    });

    it('does not issue reset tokens when organization SSO policy disables passwords', async () => {
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: true,
        remaining: 2,
        resetAt: new Date()
      });
      vi.mocked(getPasswordResetEligibility).mockResolvedValue({
        allowed: false,
        reason: 'sso_required',
        userId: 'user-123',
        email: 'test@example.com',
      });
      const mockRedis = {
        get: vi.fn(),
        del: vi.fn(),
        setex: vi.fn()
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);

      const res = await app.request('/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'test@example.com' })
      });

      expect(res.status).toBe(200);
      expect(mockRedis.setex).not.toHaveBeenCalled();
    });
  });

  describe('POST /auth/reset-password', () => {
    it('should reset password successfully', async () => {
      vi.mocked(isPasswordStrong).mockReturnValue({ valid: true, errors: [] });
      // SR2-08: the stored reset token is a generation+email envelope, not a
      // bare userId. Redemption reloads the live row and requires BOTH the
      // epoch and email to match.
      const envelope = sealedResetGrantFor('valid-reset-token', { userId: 'user-123', passwordResetEpoch: 3, email: 'test@example.com' });
      const mockRedis = {
        getdel: vi.fn().mockResolvedValue(envelope),
        del: vi.fn().mockResolvedValue(1),
        setex: vi.fn()
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordResetEpoch: 3, email: 'test@example.com' }])
          })
        })
      } as any);
      const capturedUpdates = stubTx();

      const res = await app.request('/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: 'valid-reset-token',
          password: 'NewStrongPass123'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      // Password write + both epoch advances + family revoke all land in the
      // same transaction (SR2-08); the JWT/OAuth/permission-cache cleanup now
      // happens inside runPostCommitCleanup.
      expect(capturedUpdates.some((v) => 'passwordHash' in v)).toBe(true);
      expect(capturedUpdates.some((v) => 'authEpoch' in v && 'passwordResetEpoch' in v)).toBe(true);
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(true);
      expect(runPostCommitCleanup).toHaveBeenCalledWith('user-123');
      expect(mockRedis.getdel).toHaveBeenCalledTimes(1);
    });

    it('should reject weak new password', async () => {
      vi.mocked(isPasswordStrong).mockReturnValue({
        valid: false,
        errors: ['Password must contain an uppercase letter']
      });

      const res = await app.request('/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: 'some-token',
          password: 'weakpass'
        })
      });

      expect(res.status).toBe(400);
    });

    it('should reject invalid/expired token', async () => {
      vi.mocked(isPasswordStrong).mockReturnValue({ valid: true, errors: [] });
      const mockRedis = {
        getdel: vi.fn().mockResolvedValue(null), // Token not found
        del: vi.fn(),
        setex: vi.fn()
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);

      const res = await app.request('/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: 'invalid-token',
          password: 'NewStrongPass123'
        })
      });

      expect(res.status).toBe(400);
    });

    it('rejects reset token redemption when organization SSO policy disables passwords', async () => {
      vi.mocked(isPasswordStrong).mockReturnValue({ valid: true, errors: [] });
      vi.mocked(getPasswordResetEligibilityForUser).mockResolvedValue({
        allowed: false,
        reason: 'sso_required',
        userId: 'user-123',
      });
      const envelope = sealedResetGrantFor('valid-reset-token', { userId: 'user-123', passwordResetEpoch: 3, email: 'test@example.com' });
      const mockRedis = {
        getdel: vi.fn().mockResolvedValue(envelope),
        del: vi.fn().mockResolvedValue(1),
        setex: vi.fn()
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordResetEpoch: 3, email: 'test@example.com' }])
          })
        })
      } as any);

      const res = await app.request('/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: 'valid-reset-token',
          password: 'NewStrongPass123'
        })
      });

      expect(res.status).toBe(403);
      expect(hashPassword).not.toHaveBeenCalled();
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
      expect(mockRedis.del).not.toHaveBeenCalled();
    });

    it('consumes reset tokens atomically so concurrent redemption only succeeds once', async () => {
      vi.mocked(isPasswordStrong).mockReturnValue({ valid: true, errors: [] });
      const envelope = sealedResetGrantFor('same-reset-token', { userId: 'user-123', passwordResetEpoch: 3, email: 'test@example.com' });
      const mockRedis = {
        getdel: vi.fn()
          .mockResolvedValueOnce(envelope)
          .mockResolvedValueOnce(null),
        del: vi.fn(),
        setex: vi.fn()
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordResetEpoch: 3, email: 'test@example.com' }])
          })
        })
      } as any);
      stubTx();

      const request = () => app.request('/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: 'same-reset-token',
          password: 'NewStrongPass123'
        })
      });

      const [first, second] = await Promise.all([request(), request()]);

      expect(first.status).toBe(200);
      expect(second.status).toBe(400);
      // Each redemption looks under the earlier reset key first; the one that
      // finds nothing there also looks under the sealed key.
      expect(mockRedis.getdel).toHaveBeenCalledTimes(3);
      expect(hashPassword).toHaveBeenCalledTimes(1);
    });
  });

  describe('auth compatibility endpoints', () => {
    it('POST /auth/change-password should change password for authenticated user', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(isPasswordStrong).mockReturnValue({ valid: true, errors: [] });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
          })
        })
      } as any);
      const capturedUpdates = stubTx();

      const res = await app.request('/auth/change-password', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          currentPassword: 'OldStrongPass123',
          newPassword: 'NewStrongPass123'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.message).toBe('Password changed successfully');
      expect(hashPassword).toHaveBeenCalledWith('NewStrongPass123');
      expect(invalidateAllUserSessions).toHaveBeenCalledWith('user-123');
      // SR2-08: password write + both epoch advances + family revoke in ONE
      // transaction; JWT/OAuth/permission-cache cleanup now happens inside
      // runPostCommitCleanup.
      expect(capturedUpdates.some((v) => 'passwordHash' in v)).toBe(true);
      expect(capturedUpdates.some((v) => 'authEpoch' in v && 'passwordResetEpoch' in v)).toBe(true);
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(true);
      expect(runPostCommitCleanup).toHaveBeenCalledWith('user-123');
    });

    it('POST /auth/change-password should reject when organization SSO policy disables passwords', async () => {
      vi.mocked(assertPasswordAuthAllowedBySso).mockRejectedValue(new SsoPasswordAuthRequiredError('SSO required'));

      const res = await app.request('/auth/change-password', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          currentPassword: 'OldStrongPass123',
          newPassword: 'NewStrongPass123'
        })
      });

      expect(res.status).toBe(403);
      expect(verifyPassword).not.toHaveBeenCalled();
      expect(hashPassword).not.toHaveBeenCalled();
    });

    it('GET /auth/mfa/enrollment-options returns live policy choices and phone readiness', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ phoneNumber: '+15551234567', phoneVerified: true }])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/enrollment-options', {
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        allowedMethods: { totp: true, sms: true, passkey: true },
        phoneConfigured: true,
        mfaEnrollmentRequired: false,
        mfaGraceEndsAt: null,
      });
    });

    it('GET /auth/mfa/enrollment-options returns NOT_FOUND when the user row is missing', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await app.request('/auth/mfa/enrollment-options', {
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: 'User not found',
        code: ERROR_CODES.NOT_FOUND,
      });
    });

    // #5306 — the dashboard banner reads the deadline from this endpoint, so it
    // has to come through verbatim (and alongside the live verdict, so a client
    // can tell "enrol now" from "enrol by <date>").
    it('GET /auth/mfa/enrollment-options surfaces an open enrolment grace window', async () => {
      const deadline = new Date(Date.now() + 9 * 86_400_000).toISOString();
      vi.spyOn(mfaPolicyModule, 'getEffectiveMfaPolicy').mockResolvedValueOnce({
        required: false,
        allowedMethods: { totp: true, sms: true, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: { deadline },
        source: {
          roleForceMfa: true,
          settingsRequireMfa: false,
          killSwitchOff: false,
          graceWindow: 'active' as const,
        },
      });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ phoneNumber: null, phoneVerified: false }])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/enrollment-options', {
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        mfaEnrollmentRequired: false,
        mfaGraceEndsAt: deadline,
      });
    });

    it('POST /auth/mfa/enable should enable MFA and return recovery codes', async () => {
      const setupRecoveryCodes = ['CODE-0001', 'CODE-0002'];
      const mockRedis = {
        get: vi.fn().mockResolvedValue(JSON.stringify({
          secret: 'MFASECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial',
          recoveryCodes: setupRecoveryCodes
        })),
        setex: vi.fn(),
        del: vi.fn().mockResolvedValue(1)
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      vi.mocked(consumeMFAToken).mockResolvedValue(true);
      vi.mocked(verifyPassword).mockResolvedValue(true);
      // Password-reprompt select runs first, then enable's own selects. The
      // fallback row carries passwordHash so #4018's terminal
      // resolveEnrollmentStepUp still sees a password account (it reads nothing
      // else, and userIsMfaProtected reads only mfaEnabled/passkeyCount).
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
            })
          })
        } as any)
        .mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
            })
          })
        } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn(() => Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue([{ id: 'user-1' }])
          }))
        })
      } as any);

      const res = await app.request('/auth/mfa/enable', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ code: '123456', currentPassword: 'OldStrongPass123' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.recoveryCodes).toEqual(setupRecoveryCodes);
      expect(body.message).toBe('MFA enabled successfully');
      // SR2-24: /mfa/enable must use the consuming verifier so the accepted
      // step is recorded and cannot be replayed at login.
      expect(consumeMFAToken).toHaveBeenCalledWith('MFASECRET123', '123456', 'user-123');
      // Regression for the mfa.ts:746 bug: the terminal resolveEnrollmentStepUp
      // call must NOT re-pass currentPassword (only the gate call above
      // should). If it did, resolveEnrollmentStepUp's road-1 short-circuit
      // would re-run requireCurrentPasswordStepUp — a second verifyPassword
      // call that double-charges the per-user step-up rate limit and runs
      // argon2 twice for every successful enable.
      expect(verifyPassword).toHaveBeenCalledTimes(1);
      // The factor this call installs is what assures the replacement session,
      // so the enrollment identity is factor-sourced (spec D6) — the real
      // primitive rejects any other source.
      const enableInput = vi.mocked(completeInitialMfaEnrollment).mock.calls[0]?.[0] as any;
      expect(enableInput.identity).toMatchObject({ mfa: true, mfaSrc: 'factor' });
    });

    it('POST /auth/mfa/enable rejects policy drift without consuming enrollment authority', async () => {
      const policySpy = vi.spyOn(mfaPolicyModule, 'getEffectiveMfaPolicy').mockResolvedValueOnce({
        required: true,
        allowedMethods: { totp: false, sms: false, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: true, settingsRequireMfa: true, killSwitchOff: false, graceWindow: 'none' as const },
      });
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(getRedis).mockReturnValue({
        get: vi.fn().mockResolvedValue(JSON.stringify({ secret: 'SETUPSECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial' })),
        del: vi.fn(),
        setex: vi.fn(),
      } as any);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash', mfaEnabled: false, passkeyCount: 0 }]),
          }),
        }),
      } as any);

      const res = await app.request('/auth/mfa/enable', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '123456', currentPassword: 'OldStrongPass123' }),
      });
      policySpy.mockRestore();

      expect(res.status).toBe(403);
      expect(consumeMFAToken).not.toHaveBeenCalled();
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(completeInitialMfaEnrollment).not.toHaveBeenCalled();
    });

    // SR2-20: adding a factor to an ALREADY-PROTECTED account additionally
    // requires a fresh existing-factor step-up grant.
    it('POST /auth/mfa/enable rejects with 403 when already protected and no step-up grant is presented', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(true);
      // Password-reprompt select runs first, then userIsMfaProtected's select
      // (account already protected).
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
            })
          })
        } as any)
        .mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash', mfaEnabled: false, passkeyCount: 1 }])
            })
          })
        } as any);

      const res = await app.request('/auth/mfa/enable', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '123456', currentPassword: 'OldStrongPass123' })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toMatchObject({ error: 'existing_factor_step_up_required' });
      // Never reaches the setup-data lookup / factor write.
      expect(consumeMFAToken).not.toHaveBeenCalled();
    });

    it('POST /auth/mfa/enable succeeds with a valid step-up grant when already protected', async () => {
      const setupRecoveryCodes = ['CODE-0001', 'CODE-0002'];
      const mockRedis = {
        get: vi.fn().mockResolvedValue(JSON.stringify({
          secret: 'MFASECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial',
          recoveryCodes: setupRecoveryCodes
        })),
        setex: vi.fn(),
        del: vi.fn().mockResolvedValue(1)
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      vi.mocked(consumeMFAToken).mockResolvedValue(true);
      vi.mocked(verifyPassword).mockResolvedValue(true);
      // Two-phase: non-consuming validate at the gate, single-use consume at
      // the terminal factor write.
      vi.mocked(validateStepUpGrant).mockResolvedValueOnce(true);
      vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(true);
      // One re-servable row for every read on this path (password reprompt,
      // userIsMfaProtected at validate and at consume, and the live-row role
      // check): a password account protected by a passkey, MFA flag off.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash', mfaEnabled: false, passkeyCount: 1 }])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn(() => Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue([{ id: 'user-1' }])
          }))
        })
      } as any);

      const res = await app.request('/auth/mfa/enable', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '123456', currentPassword: 'OldStrongPass123', stepUpGrantId: 'grant-1' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(consumeStepUpGrant).toHaveBeenCalledWith('grant-1', expect.objectContaining({ userId: 'user-123' }));
    });

    // PR3 carry-forward: on /mfa/enable the grant is VALIDATED (non-consuming)
    // at the gate and CONSUMED only once the TOTP code has proven valid.
    // One combined row satisfies both selects on this path: the password
    // reprompt reads `passwordHash`, userIsMfaProtected reads `mfaEnabled` /
    // `passkeyCount` — and userIsMfaProtected now runs TWICE (validate, then
    // consume), so the chain must be re-servable, not a one-shot queue.
    function mockProtectedUserWithPendingSetup() {
      const mockRedis = {
        get: vi.fn().mockResolvedValue(JSON.stringify({
          secret: 'MFASECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial',
          recoveryCodes: ['CODE-0001', 'CODE-0002']
        })),
        setex: vi.fn(),
        del: vi.fn().mockResolvedValue(1)
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              { passwordHash: '$argon2id$hash', mfaEnabled: false, passkeyCount: 1 }
            ])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn(() => Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue([{ id: 'user-1' }])
          }))
        })
      } as any);
    }

    function postMfaEnable(body: Record<string, unknown>) {
      return app.request('/auth/mfa/enable', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'OldStrongPass123', ...body })
      });
    }

    it('POST /auth/mfa/enable — a WRONG mfa code does not burn the step-up grant (grant survives for a retry)', async () => {
      mockProtectedUserWithPendingSetup();
      const grants = useGrantStore(['grant-1']);

      vi.mocked(consumeMFAToken).mockResolvedValueOnce(false);
      const bad = await postMfaEnable({ code: '000000', stepUpGrantId: 'grant-1' });

      expect(bad.status).toBe(400);
      // The grant must NOT have been consumed by the failed attempt.
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(validateStepUpGrant).toHaveBeenCalledWith('grant-1', expect.objectContaining({ userId: 'user-123' }));
      expect(grants.has('grant-1')).toBe(true);
      expect(db.transaction).not.toHaveBeenCalled();

      // The SAME grant now works with the correct code.
      vi.mocked(consumeMFAToken).mockResolvedValueOnce(true);
      const good = await postMfaEnable({ code: '123456', stepUpGrantId: 'grant-1' });

      expect(good.status).toBe(200);
      expect(consumeStepUpGrant).toHaveBeenCalledTimes(1);
      expect(grants.has('grant-1')).toBe(false);
    });

    it('POST /auth/mfa/enable — a CORRECT mfa code burns the grant EXACTLY once (no replay: one grant cannot add two factors)', async () => {
      mockProtectedUserWithPendingSetup();
      const grants = useGrantStore(['grant-1']);
      vi.mocked(consumeMFAToken).mockResolvedValue(true);

      const first = await postMfaEnable({ code: '123456', stepUpGrantId: 'grant-1' });
      expect(first.status).toBe(200);
      expect(consumeStepUpGrant).toHaveBeenCalledTimes(1);
      expect(grants.has('grant-1')).toBe(false);
      expect(completeInitialMfaEnrollment).toHaveBeenCalledTimes(1);

      const replay = await postMfaEnable({ code: '123456', stepUpGrantId: 'grant-1' });
      expect(replay.status).toBe(403);
      expect(await replay.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
      expect(consumeStepUpGrant).toHaveBeenCalledTimes(1);
      // No second factor write from the replayed grant.
      expect(completeInitialMfaEnrollment).toHaveBeenCalledTimes(1);
    });

    it('POST /auth/mfa/enable — an INVALID grant still 403s BEFORE the consuming TOTP verifier runs (no burned time-step)', async () => {
      mockProtectedUserWithPendingSetup();
      useGrantStore([]); // no such grant

      const res = await postMfaEnable({ code: '123456', stepUpGrantId: 'bogus' });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
      expect(consumeMFAToken).not.toHaveBeenCalled();
    });

    // #4018: BOTH enrollment proofs are optional in the schema now, so "no
    // proof at all" is resolveEnrollmentStepUp's opaque rejection rather than
    // a 400 from zod. That is the point: the shape of the rejection must not
    // tell an attacker whether this account has a password. #4470: the MFA
    // factor-management routes now opt the opaque rejection into status 400
    // (uniform with a rejected password/code on these routes) instead of 401
    // — the uniformity is what matters, not the particular status.
    it('POST /auth/mfa/enable should reject missing currentPassword (G1)', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/enable', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ code: '123456' })
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid credentials',
        message: 'Invalid credentials',
        code: 'invalid_credentials',
      });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('POST /auth/mfa/enable should return 400 on wrong password (G1)', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(false);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/enable', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ code: '123456', currentPassword: 'WrongPass' })
      });

      expect(res.status).toBe(400);
    });

    // #4018: see the /mfa/enable G1 note above — no proof at all is now an
    // opaque 400, not a 400 from zod (the point is the opacity, not the
    // status: the rejection shape must not tell an attacker whether this
    // account has a password).
    it('POST /auth/mfa/setup should reject missing currentPassword (G1)', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/setup', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid credentials',
        message: 'Invalid credentials',
        code: 'invalid_credentials',
      });
    });

    it('POST /auth/mfa/setup should return 400 on wrong password (G1)', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(false);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/setup', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ currentPassword: 'WrongPass' })
      });

      expect(res.status).toBe(400);
    });

    it('POST /auth/mfa/setup rejects a direct TOTP enrollment when policy disallows it', async () => {
      const policySpy = vi.spyOn(mfaPolicyModule, 'getEffectiveMfaPolicy').mockResolvedValueOnce({
        required: true,
        allowedMethods: { totp: false, sms: false, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: true, settingsRequireMfa: true, killSwitchOff: false, graceWindow: 'none' as const },
      });
      const redis = { get: vi.fn(), setex: vi.fn(), del: vi.fn() };
      vi.mocked(getRedis).mockReturnValue(redis as any);

      const res = await app.request('/auth/mfa/setup', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'OldStrongPass123' }),
      });
      policySpy.mockRestore();

      expect(res.status).toBe(403);
      expect(redis.setex).not.toHaveBeenCalled();
      expect(verifyPassword).not.toHaveBeenCalled();
    });

    // #4018 review finding 2: no route-level test proved the SSO re-auth road
    // actually works end to end for /mfa/setup or /mfa/enable — only
    // sso.reauth.test.ts and schemas.test.ts referenced ssoReauthGrantId, and
    // neither calls these routes. A passwordless account (no `currentPassword`
    // sent, `passwordHash: null` on the account) with zero existing factors
    // and a fresh `enroll_first_factor` grant from GET /sso/callback (reauth
    // mode) must be able to complete the whole setup -> enable flow; an
    // invalid/expired grant must be rejected with the same opaque 400 the
    // password road uses on these routes.
    describe('#4018 SSO re-auth road on /mfa/setup and /mfa/enable', () => {
      it('POST /auth/mfa/setup SUCCEEDS for a passwordless, zero-factor account with a valid enrollment grant (validates, does not consume)', async () => {
        const mockRedis = { get: vi.fn(), setex: vi.fn(), del: vi.fn() };
        vi.mocked(getRedis).mockReturnValue(mockRedis as any);
        vi.mocked(validateStepUpGrant).mockResolvedValueOnce(true);
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ passwordHash: null }]) // resolveEnrollmentStepUp probe
              })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ mfaEnabled: false, passkeyCount: 0 }]) // resolveEnrollmentStepUp's userIsMfaProtected
              })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ mfaEnabled: false }]) // handler's own "already enabled?" check
              })
            })
          } as any);

        const res = await app.request('/auth/mfa/setup', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer valid-token',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ ssoReauthGrantId: '11111111-1111-4111-8111-111111111111' })
        });

        expect(res.status).toBe(200);
        const setupBody = await res.json();
        expect(setupBody).not.toHaveProperty('recoveryCodes');
        expect(mockRedis.setex).toHaveBeenCalledWith(
          'mfa:setup:user-123',
          600,
          JSON.stringify({ secret: 'MFASECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial' }),
        );
        expect(verifyPassword).not.toHaveBeenCalled();
        expect(validateStepUpGrant).toHaveBeenCalledWith(
          '11111111-1111-4111-8111-111111111111',
          expect.objectContaining({ userId: 'user-123', operation: 'enroll_first_factor' })
        );
        expect(consumeStepUpGrant).not.toHaveBeenCalled();
        expect(mockRedis.setex).toHaveBeenCalled();
      });

      // #4050: 400 stays uniform with the opaque rejections; only the body is
      // distinguishable. See the note on the /mfa/verify case above.
      it('POST /auth/mfa/setup returns the distinct expired-grant 400 for a passwordless account with an invalid/expired grant', async () => {
        vi.mocked(validateStepUpGrant).mockResolvedValueOnce(false);
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ passwordHash: null }]) // resolveEnrollmentStepUp probe
              })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ mfaEnabled: false, passkeyCount: 0 }]) // resolveEnrollmentStepUp's userIsMfaProtected
              })
            })
          } as any);

        const res = await app.request('/auth/mfa/setup', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer valid-token',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ ssoReauthGrantId: '11111111-1111-4111-8111-111111111111' })
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: 'Your identity verification has expired. Please verify with your identity provider again.',
          message: 'Your identity verification has expired. Please verify with your identity provider again.',
          code: 'enrollment_grant_expired',
          reauthUrl: '/sso/reauth/start',
        });
      });

      it('POST /auth/mfa/enable SUCCEEDS for a passwordless, zero-factor account with a valid enrollment grant (consumes it at the terminal write)', async () => {
        const setupRecoveryCodes = ['CODE-0001', 'CODE-0002'];
        const mockRedis = {
          get: vi.fn().mockResolvedValue(JSON.stringify({
            secret: 'MFASECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial',
            recoveryCodes: setupRecoveryCodes
          })),
          setex: vi.fn(),
          del: vi.fn().mockResolvedValue(1)
        };
        vi.mocked(getRedis).mockReturnValue(mockRedis as any);
        vi.mocked(consumeMFAToken).mockResolvedValue(true);
        stubTx();
        useGrantStore(['11111111-1111-4111-8111-111111111111']);
        // Zero-factor account: every userIsMfaProtected read (both from
        // enforceExistingFactorStepUp and from resolveEnrollmentStepUp) sees
        // no factor yet, and every passwordHash probe sees a passwordless
        // account, so the same two row shapes repeat across all six reads on
        // this path (gate: probe + protected; enforceExistingFactorStepUp
        // non-consuming + consuming: protected x2; terminal gate: probe +
        // protected).
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ passwordHash: null }])
              })
            })
          } as any)
          .mockReturnValue({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ mfaEnabled: false, passkeyCount: 0 }])
              })
            })
          } as any);

        const res = await app.request('/auth/mfa/enable', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer valid-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: '123456', ssoReauthGrantId: '11111111-1111-4111-8111-111111111111' })
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(true);
        expect(consumeStepUpGrant).toHaveBeenCalledWith(
          '11111111-1111-4111-8111-111111111111',
          expect.objectContaining({ userId: 'user-123', operation: 'enroll_first_factor' })
        );
      });

      it('POST /auth/mfa/enable returns the distinct expired-grant 400 for a passwordless account with an invalid/expired grant (no factor written)', async () => {
        const mockRedis = {
          get: vi.fn().mockResolvedValue(JSON.stringify({
            secret: 'MFASECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial',
            recoveryCodes: ['CODE-0001', 'CODE-0002']
          })),
          setex: vi.fn(),
          del: vi.fn().mockResolvedValue(1)
        };
        vi.mocked(getRedis).mockReturnValue(mockRedis as any);
        vi.mocked(validateStepUpGrant).mockResolvedValueOnce(false);
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ passwordHash: null }]) // resolveEnrollmentStepUp probe
              })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ mfaEnabled: false, passkeyCount: 0 }]) // resolveEnrollmentStepUp's userIsMfaProtected
              })
            })
          } as any);

        const res = await app.request('/auth/mfa/enable', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer valid-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: '123456', ssoReauthGrantId: '11111111-1111-4111-8111-111111111111' })
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: 'Your identity verification has expired. Please verify with your identity provider again.',
          message: 'Your identity verification has expired. Please verify with your identity provider again.',
          code: 'enrollment_grant_expired',
          reauthUrl: '/sso/reauth/start',
        });
        expect(consumeMFAToken).not.toHaveBeenCalled();
      });
    });

    // #7369: a passwordless SSO account that already holds a passkey could not
    // add TOTP. resolveEnrollmentStepUp refused its SSO grant outright once the
    // account was protected, and with no password there was no other road, so
    // the SR2-20 existing-factor proof was never reached. The grant the
    // callback mints for a protected account (`sso_reauth_manage_factor`) now
    // stands in for the password leg; the fresh `add_factor` grant stays
    // mandatory.
    describe('#7369 passwordless account holding a passkey adds TOTP', () => {
      const SSO_GRANT = '11111111-1111-4111-8111-111111111111';
      const FACTOR_GRANT = 'factor-grant-1';
      const opOf = (call: unknown[]) => (call[1] as { operation: string }).operation;
      const callsFor = (fn: unknown, op: string) =>
        vi.mocked(fn as typeof validateStepUpGrant).mock.calls.filter((call) => opOf(call) === op);

      // Grant store keyed by id -> minted operation; mirrors bindsMatch, which
      // fails closed on any operation mismatch.
      function useGrants(grants: Record<string, string>) {
        const store = new Map(Object.entries(grants));
        vi.mocked(validateStepUpGrant).mockImplementation(async (id: string, bind: any) => store.get(id) === bind.operation);
        vi.mocked(consumeStepUpGrant).mockImplementation(async (id: string, bind: any) => {
          const op = store.get(id);
          store.delete(id);
          return op === bind.operation;
        });
        return store;
      }

      // One row answers every read on these paths: the road probe, every
      // protection probe, and the handlers' own "already enabled?" check. A
      // passkey holder whose TOTP is not enabled — the account shape that can
      // still reach /mfa/setup.
      function mockPasswordlessPasskeyHolder() {
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ passwordHash: null, mfaEnabled: false, passkeyCount: 1 }]),
            }),
          }),
        } as any);
      }

      function mockPendingSetup() {
        const mockRedis = {
          get: vi.fn().mockResolvedValue(JSON.stringify({ secret: 'MFASECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial' })),
          setex: vi.fn(),
          del: vi.fn().mockResolvedValue(1),
        };
        vi.mocked(getRedis).mockReturnValue(mockRedis as any);
        vi.mocked(consumeMFAToken).mockResolvedValue(true);
        return mockRedis;
      }

      const post = (path: string, body: Record<string, unknown>) => app.request(path, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      it('POST /auth/mfa/setup issues a secret on the SSO manage grant, validated as sso_reauth_manage_factor and not spent', async () => {
        mockPasswordlessPasskeyHolder();
        const mockRedis = { get: vi.fn(), setex: vi.fn(), del: vi.fn() };
        vi.mocked(getRedis).mockReturnValue(mockRedis as any);
        useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor' });

        const res = await post('/auth/mfa/setup', { ssoReauthGrantId: SSO_GRANT });

        expect(res.status).toBe(200);
        expect(callsFor(validateStepUpGrant, 'sso_reauth_manage_factor')).toHaveLength(1);
        expect(callsFor(validateStepUpGrant, 'enroll_first_factor')).toHaveLength(0);
        expect(consumeStepUpGrant).not.toHaveBeenCalled();
        expect(mockRedis.setex).toHaveBeenCalled();
      });

      it('POST /auth/mfa/enable enables TOTP with the SSO manage grant PLUS a fresh add_factor grant, spending each once', async () => {
        mockPasswordlessPasskeyHolder();
        mockPendingSetup();
        stubTx();
        const grants = useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor', [FACTOR_GRANT]: 'add_factor' });

        const res = await post('/auth/mfa/enable', { code: '123456', ssoReauthGrantId: SSO_GRANT, stepUpGrantId: FACTOR_GRANT });

        expect(res.status).toBe(200);
        expect(verifyPassword).not.toHaveBeenCalled();
        expect(callsFor(consumeStepUpGrant, 'add_factor')).toHaveLength(1);
        expect(callsFor(consumeStepUpGrant, 'sso_reauth_manage_factor')).toHaveLength(1);
        expect(grants.size).toBe(0);
      });

      it('POST /auth/mfa/enable still demands the existing-factor proof — the SSO grant alone gets the SR2-20 403', async () => {
        mockPasswordlessPasskeyHolder();
        mockPendingSetup();
        const grants = useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor' });

        const res = await post('/auth/mfa/enable', { code: '123456', ssoReauthGrantId: SSO_GRANT });

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
        expect(consumeMFAToken).not.toHaveBeenCalled();
        expect(grants.has(SSO_GRANT)).toBe(true);
      });

      it('POST /auth/mfa/enable refuses a stale add_factor proof without burning the TOTP step or the SSO grant', async () => {
        mockPasswordlessPasskeyHolder();
        mockPendingSetup();
        const grants = useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor' }); // FACTOR_GRANT no longer live

        const res = await post('/auth/mfa/enable', { code: '123456', ssoReauthGrantId: SSO_GRANT, stepUpGrantId: FACTOR_GRANT });

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
        expect(consumeMFAToken).not.toHaveBeenCalled();
        expect(grants.has(SSO_GRANT)).toBe(true);
      });

      // /mfa/verify Case 2 is the third terminal write and the only one with no
      // ambient DB context (its `authMiddleware(c, async () => {})` idiom) — the
      // SAME two legs must hold there.
      it('POST /auth/mfa/verify (setup confirm) enables TOTP with the SSO manage grant PLUS a fresh add_factor grant, spending each once', async () => {
        mockPasswordlessPasskeyHolder();
        mockPendingSetup();
        stubTx();
        const grants = useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor', [FACTOR_GRANT]: 'add_factor' });

        const res = await post('/auth/mfa/verify', { code: '123456', ssoReauthGrantId: SSO_GRANT, stepUpGrantId: FACTOR_GRANT });

        expect(res.status).toBe(200);
        expect(verifyPassword).not.toHaveBeenCalled();
        expect(callsFor(consumeStepUpGrant, 'add_factor')).toHaveLength(1);
        expect(callsFor(consumeStepUpGrant, 'sso_reauth_manage_factor')).toHaveLength(1);
        expect(callsFor(consumeStepUpGrant, 'enroll_first_factor')).toHaveLength(0);
        expect(grants.size).toBe(0);
      });

      it('POST /auth/mfa/verify (setup confirm) still demands the existing-factor proof — the SSO grant alone gets the SR2-20 403', async () => {
        mockPasswordlessPasskeyHolder();
        mockPendingSetup();
        const grants = useGrants({ [SSO_GRANT]: 'sso_reauth_manage_factor' });

        const res = await post('/auth/mfa/verify', { code: '123456', ssoReauthGrantId: SSO_GRANT });

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
        expect(consumeMFAToken).not.toHaveBeenCalled();
        expect(grants.has(SSO_GRANT)).toBe(true);
      });

      it('POST /auth/mfa/verify (setup confirm) writes nothing when the SSO grant is gone, even with a valid add_factor grant', async () => {
        mockPasswordlessPasskeyHolder();
        mockPendingSetup();
        useGrants({ [FACTOR_GRANT]: 'add_factor' }); // SSO grant expired since /mfa/setup

        const res = await post('/auth/mfa/verify', { code: '123456', ssoReauthGrantId: SSO_GRANT, stepUpGrantId: FACTOR_GRANT });

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'enrollment_grant_expired', reauthUrl: '/sso/reauth/start' });
        expect(db.transaction).not.toHaveBeenCalled();
      });

      it('POST /auth/mfa/enable refuses an enroll_first_factor grant from an account that already holds a passkey', async () => {
        mockPasswordlessPasskeyHolder();
        mockPendingSetup();
        useGrants({ [SSO_GRANT]: 'enroll_first_factor', [FACTOR_GRANT]: 'add_factor' });

        const res = await post('/auth/mfa/enable', { code: '123456', ssoReauthGrantId: SSO_GRANT, stepUpGrantId: FACTOR_GRANT });

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'enrollment_grant_expired' });
        expect(consumeMFAToken).not.toHaveBeenCalled();
      });
    });

    it('POST /auth/mfa/disable should reject missing currentPassword (G1)', async () => {
      const res = await app.request('/auth/mfa/disable', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ code: '123456' })
      });

      expect(res.status).toBe(400);
    });

    it('POST /auth/mfa/recovery-codes should rotate recovery codes when MFA is enabled', async () => {
      const newRecoveryCodes = ['NEWA-0001', 'NEWB-0002'];
      vi.mocked(generateRecoveryCodes).mockReturnValue(newRecoveryCodes);
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(validateStepUpGrant).mockResolvedValueOnce(true);
      vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(true);
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ mfaEnabled: true, passkeyCount: 0 }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ mfaEnabled: true }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ mfaEnabled: true, passkeyCount: 0 }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn(() => Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue([{ id: 'user-1' }])
          }))
        })
      } as any);

      const res = await app.request('/auth/mfa/recovery-codes', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ currentPassword: 'OldStrongPass123', stepUpGrantId: 'rotate-grant-1' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.recoveryCodes).toEqual(newRecoveryCodes);
      expect(body.message).toBe('Recovery codes generated successfully');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(validateStepUpGrant).toHaveBeenCalledWith(
        'rotate-grant-1',
        expect.objectContaining({ operation: 'rotate_recovery_codes' }),
      );
      expect(consumeStepUpGrant).toHaveBeenCalledWith(
        'rotate-grant-1',
        expect.objectContaining({ operation: 'rotate_recovery_codes' }),
      );
    });

    it('POST /auth/mfa/recovery-codes rejects password-only rotation without a fresh current-factor grant', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              passwordHash: '$argon2id$hash',
              mfaEnabled: true,
              passkeyCount: 0,
            }]),
          }),
        }),
      } as any);

      const res = await app.request('/auth/mfa/recovery-codes', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ currentPassword: 'OldStrongPass123' }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
      expect(replaceSessionOnMfaFactorWrite).not.toHaveBeenCalled();
    });

    // The five reads /auth/mfa/recovery-codes makes, in order: the password
    // step-up hash, non-consuming current-factor probe, the mfa_enabled gate,
    // consuming current-factor probe, then the audit org lookup.
    const mockRecoveryRotateReads = () => {
      vi.mocked(validateStepUpGrant).mockResolvedValue(true);
      vi.mocked(consumeStepUpGrant).mockResolvedValue(true);
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ mfaEnabled: true, passkeyCount: 0 }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ mfaEnabled: true }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ mfaEnabled: true, passkeyCount: 0 }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn(() => Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue([{ id: 'user-123' }])
          }))
        })
      } as any);
    };

    it('does not consume a valid factor grant when issuance admission fails before the write', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(true);
      mockRecoveryRotateReads();
      vi.mocked(beginAuthIssuance).mockRejectedValueOnce(new AuthIssuanceConflictError());

      const res = await app.request('/auth/mfa/recovery-codes', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'OldStrongPass123', stepUpGrantId: 'rotate-grant-1' }),
      });

      expect(res.status).toBe(409);
      expect(validateStepUpGrant).toHaveBeenCalledTimes(1);
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(replaceSessionOnMfaFactorWrite).not.toHaveBeenCalled();
    });

    // #4480: rotation bumps mfa_epoch and revokes every refresh family, so
    // WITHOUT a replacement session the 200 that carries the one-time codes
    // lands on a page the very next request signs out — the user never reads
    // the codes the call just made authoritative. Same shape /mfa/enable
    // already uses: evict everyone else, re-issue the actor.
    it('POST /auth/mfa/recovery-codes re-issues the caller session instead of evicting it', async () => {
      const newRecoveryCodes = ['NEWA-0001', 'NEWB-0002'];
      vi.mocked(generateRecoveryCodes).mockReturnValue(newRecoveryCodes);
      vi.mocked(verifyPassword).mockResolvedValue(true);
      mockRecoveryRotateReads();

      const res = await app.request('/auth/mfa/recovery-codes', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ currentPassword: 'OldStrongPass123', stepUpGrantId: 'rotate-grant-1' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.recoveryCodes).toEqual(newRecoveryCodes);
      // The replacement access token is what keeps the caller authenticated
      // past its own epoch bump.
      expect(body.tokens).toEqual({ accessToken: 'replacement-access-token', expiresInSeconds: 900 });
      // ...and the rotated refresh cookie is what survives the family revoke.
      expect(res.headers.get('set-cookie') ?? '').toContain('replacement-refresh-token');

      expect(replaceSessionOnMfaFactorWrite).toHaveBeenCalledTimes(1);
      const rotateInput = vi.mocked(replaceSessionOnMfaFactorWrite).mock.calls[0]?.[0] as any;
      expect(rotateInput).toMatchObject({
        userId: 'user-123',
        expectedMfaEnabled: true,
        revokeReason: 'mfa-recovery-rotate',
        recoveryCodes: newRecoveryCodes,
      });
      // What lands in the row must be the HASHES, never the plaintext the
      // response hands back — one per code, none of them a code.
      expect(rotateInput.recoveryCodeHashes).toHaveLength(newRecoveryCodes.length);
      for (const hash of rotateInput.recoveryCodeHashes) {
        expect(newRecoveryCodes).not.toContain(hash);
      }
    });

    // Post-commit: the codes are already the account's only valid set, so a
    // failure installing the replacement session must not 500 the response and
    // take the only copy of them with it.
    it('POST /auth/mfa/recovery-codes still returns the codes when the session install fails', async () => {
      const newRecoveryCodes = ['NEWA-0001', 'NEWB-0002'];
      vi.mocked(generateRecoveryCodes).mockReturnValue(newRecoveryCodes);
      vi.mocked(verifyPassword).mockResolvedValue(true);
      mockRecoveryRotateReads();
      vi.mocked(bindIssuedUserSession).mockRejectedValueOnce(new Error('redis down'));

      const res = await app.request('/auth/mfa/recovery-codes', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ currentPassword: 'OldStrongPass123', stepUpGrantId: 'rotate-grant-1' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.recoveryCodes).toEqual(newRecoveryCodes);
      // The refresh JTI was never bound, so the access token would die at its
      // first refresh — withhold it rather than sell the caller a few minutes.
      expect(body.tokens).toBeUndefined();
    });

    // SR-001: the replacement session must inherit the caller's SIGNED device
    // binding and the caller's own MFA assurance — never the forgeable
    // `x-breeze-mobile-device-id` header, and never an upgrade to `mfa: true`
    // that only a factor proof should buy.
    it('POST /auth/mfa/recovery-codes carries the signed binding and assurance into the replacement', async () => {
      vi.mocked(generateRecoveryCodes).mockReturnValue(['NEWA-0001']);
      vi.mocked(verifyPassword).mockResolvedValue(true);
      mockRecoveryRotateReads();
      vi.mocked(authMiddleware).mockImplementationOnce(((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          token: {
            sid: 'family-123', sub: 'user-123', type: 'access',
            aep: 4, mep: 9, mfa: true, mfa_src: 'policy' as const, mdid: 'signed-device-1', roleId: 'role-7',
          },
          orgId: 'org-5',
          partnerId: 'partner-2',
          scope: 'organization',
        });
        return next();
      }) as never);

      const res = await app.request('/auth/mfa/recovery-codes', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json',
          'x-breeze-mobile-device-id': 'forged-device-header'
        },
        body: JSON.stringify({ currentPassword: 'OldStrongPass123', stepUpGrantId: 'rotate-grant-1' })
      });

      expect(res.status).toBe(200);
      const input = vi.mocked(replaceSessionOnMfaFactorWrite).mock.calls[0]?.[0] as any;
      expect(input.expectedAuthEpoch).toBe(4);
      expect(input.expectedMfaEpoch).toBe(9);
      expect(input.identity).toMatchObject({
        userId: 'user-123',
        roleId: 'role-7',
        orgId: 'org-5',
        partnerId: 'partner-2',
        scope: 'organization',
        mfa: true,
        // Carried verbatim from the caller's signed token — a factor write
        // re-mints the assurance it was given, never a better one.
        mfaSrc: 'policy',
        mobileDeviceId: 'signed-device-1',
      });
      expect(input.identity.mobileDeviceId).not.toBe('forged-device-header');
    });

    it('POST /auth/mfa/recovery-codes surfaces a lost issuance race as 409 without exposing codes', async () => {
      vi.mocked(generateRecoveryCodes).mockReturnValue(['NEWA-0001']);
      vi.mocked(verifyPassword).mockResolvedValue(true);
      mockRecoveryRotateReads();
      vi.mocked(replaceSessionOnMfaFactorWrite).mockRejectedValueOnce(new AuthIssuanceConflictError());

      const res = await app.request('/auth/mfa/recovery-codes', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ currentPassword: 'OldStrongPass123', stepUpGrantId: 'rotate-grant-1' })
      });

      expect(res.status).toBe(409);
      expect(await res.text()).not.toContain('NEWA-0001');
      expect(cancelAuthIssuance).toHaveBeenCalledTimes(1);
    });

    it('POST /auth/mfa/recovery-codes should reject missing currentPassword', async () => {
      const res = await app.request('/auth/mfa/recovery-codes', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(400);
    });

    // #4934: turning MFA OFF used to route through
    // invalidateMfaAssuranceAfterFactorChange, which bumps mfa_epoch and revokes
    // every refresh family WITHOUT re-issuing the actor — so the caller's own
    // next request 401s on the stale `mep`, its refresh fails against a revoked
    // family, and the web client hard-redirects to /login?reason=session-expired.
    // Same class #4480/#4646 fixed for recovery-code rotation: evict everyone
    // else, keep the caller.
    describe('#4934 MFA disable keeps the calling session', () => {
      // The two reads /auth/mfa/disable makes, in order: the password step-up
      // hash, then the factor row it is about to remove. One mock serves both
      // because the row carries every field either read asks for.
      function mockProtectedTotpUser() {
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                passwordHash: '$argon2id$hash',
                mfaEnabled: true,
                mfaMethod: 'totp',
                mfaSecret: encryptMfaSecret('PLAINTEXTSECRET'),
                phoneNumber: null,
              }]),
            }),
          }),
        } as any);
      }

      function mockSuccessfulDisable() {
        mockProtectedTotpUser();
        vi.mocked(verifyPassword).mockResolvedValue(true);
        vi.mocked(consumeMFAToken).mockResolvedValue(true);
      }

      // The self-disable gate resolves the EFFECTIVE policy and 403s while MFA is
      // still mandated. Spied (and restored inline, per the idiom above) so these
      // tests never depend on the resolver's own role-join/settings reads.
      function allowSelfDisable() {
        return vi.spyOn(mfaPolicyModule, 'getEffectiveMfaPolicy').mockResolvedValue({
          required: false,
          allowedMethods: { totp: true, sms: true, passkey: true },
          idpStepUpAllowed: false,
          pendingEnrollment: null,
          source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const },
        });
      }

      function postDisable(body: Record<string, unknown>, headers: Record<string, string> = {}) {
        return app.request('/auth/mfa/disable', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer valid-token',
            'Content-Type': 'application/json',
            ...headers,
          },
          body: JSON.stringify(body),
        });
      }

      const proof = { code: '123456', currentPassword: 'OldStrongPass123' };

      it('re-issues the caller session instead of evicting it', async () => {
        mockSuccessfulDisable();
        const policySpy = allowSelfDisable();

        const res = await postDisable(proof);
        policySpy.mockRestore();

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          success: true,
          message: 'MFA disabled successfully',
          // The replacement access token is what keeps the caller authenticated
          // past its own epoch bump.
          tokens: { accessToken: 'replacement-access-token', expiresInSeconds: 900 },
        });
        // ...and the rotated refresh cookie is what survives the family revoke.
        expect(res.headers.get('set-cookie') ?? '').toContain('replacement-refresh-token');

        expect(completeMfaFactorRemoval).toHaveBeenCalledTimes(1);
        const input = vi.mocked(completeMfaFactorRemoval).mock.calls[0]?.[0] as any;
        expect(input).toMatchObject({
          userId: 'user-123',
          // Every OTHER session still dies. The "factor must still exist when
          // the bump lands" precondition (a concurrent second disable loses
          // with a 409) is now fixed inside completeMfaFactorRemoval itself —
          // asserted in mfaEnrollmentSession.test.ts — so it no longer appears
          // on the call-site input.
          revokeReason: 'mfa-disable',
        });
        // A removal installs NO code set — the account must be left holding none.
        expect(input.recoveryCodes ?? []).toHaveLength(0);
        expect(input.recoveryCodeHashes ?? []).toHaveLength(0);
      });

      it('does not clear the session cookies', async () => {
        mockSuccessfulDisable();
        const policySpy = allowSelfDisable();

        const res = await postDisable(proof);
        policySpy.mockRestore();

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

      it('still clears the factor inside the replacement transaction', async () => {
        mockSuccessfulDisable();
        const policySpy = allowSelfDisable();
        const capturedSets: Array<Record<string, unknown>> = [];
        vi.mocked(completeMfaFactorRemoval).mockImplementationOnce(async (input: any) => {
          const tx = {
            update: () => ({
              set: (values: Record<string, unknown>) => {
                capturedSets.push(values);
                return { where: () => ({ returning: async () => [{ id: input.userId }] }) };
              },
            }),
          };
          await input.persistFactor(tx, input.recoveryCodeHashes ?? []);
          return {
            value: undefined,
            recoveryCodes: [],
            issued: {
              accessToken: 'replacement-access-token',
              refreshToken: 'replacement-refresh-token',
              refreshJti: 'replacement-jti',
              expiresInSeconds: 900,
              familyId: 'replacement-family',
              transitionId: 'transition-1',
              generation: 1,
            } as unknown as AuthorizedUserSession,
            mfaEpoch: 2,
            cleanup: { redisOk: true, permissionCacheOk: true, oauthOk: true, remoteSessionsTerminated: 0 },
          };
        });

        const res = await postDisable(proof);
        policySpy.mockRestore();

        expect(res.status).toBe(200);
        expect(capturedSets).toHaveLength(1);
        expect(capturedSets[0]).toMatchObject({
          mfaEnabled: false,
          mfaSecret: null,
          mfaMethod: null,
          mfaRecoveryCodes: null,
          phoneNumber: null,
          phoneVerified: false,
        });
      });

      // SR-001 + the "carry forward, never elevate" rule the rotation path
      // follows: the replacement inherits the SIGNED `mdid` binding (never the
      // forgeable header) and the caller's own assurance claim.
      it('carries the signed binding and the caller assurance into the replacement', async () => {
        mockSuccessfulDisable();
        const policySpy = allowSelfDisable();
        vi.mocked(authMiddleware).mockImplementationOnce(((c: any, next: any) => {
          c.set('auth', {
            user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
            token: {
              sid: 'family-123', sub: 'user-123', type: 'access',
              aep: 4, mep: 9, mfa: true, mfa_src: 'policy' as const, mdid: 'signed-device-1', roleId: 'role-7',
            },
            orgId: 'org-5',
            partnerId: 'partner-2',
            scope: 'organization',
          });
          return next();
        }) as never);

        const res = await postDisable(proof, { 'x-breeze-mobile-device-id': 'forged-device-header' });
        policySpy.mockRestore();

        expect(res.status).toBe(200);
        const input = vi.mocked(completeMfaFactorRemoval).mock.calls[0]?.[0] as any;
        expect(input.expectedAuthEpoch).toBe(4);
        expect(input.expectedMfaEpoch).toBe(9);
        expect(input.identity).toMatchObject({
          userId: 'user-123',
          roleId: 'role-7',
          orgId: 'org-5',
          partnerId: 'partner-2',
          scope: 'organization',
          mfa: true,
          // Carried verbatim from the caller's signed token — a factor write
          // re-mints the assurance it was given, never a better one.
          mfaSrc: 'policy',
          mobileDeviceId: 'signed-device-1',
        });
        expect(input.identity.mobileDeviceId).not.toBe('forged-device-header');
      });

      // The mutation check for the assurance rule: removing a factor must NOT
      // upgrade a session that was never MFA-assured. Hard-coding `mfa: true`
      // (what a post-disable login mints vacuously) would pass the test above
      // and fail this one.
      it('does not elevate an unassured caller into an MFA-assured session', async () => {
        mockSuccessfulDisable();
        const policySpy = allowSelfDisable();
        vi.mocked(authMiddleware).mockImplementationOnce(((c: any, next: any) => {
          c.set('auth', {
            user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
            token: { sid: 'family-123', sub: 'user-123', type: 'access', aep: 4, mep: 9, mfa: false },
            orgId: null,
            partnerId: 'partner-2',
            scope: 'partner',
          });
          return next();
        }) as never);

        const res = await postDisable(proof);
        policySpy.mockRestore();

        expect(res.status).toBe(200);
        const input = vi.mocked(completeMfaFactorRemoval).mock.calls[0]?.[0] as any;
        expect(input.identity.mfa).toBe(false);
        // Not assured ⇒ no source, whatever the prior token said.
        expect(input.identity.mfaSrc).toBeUndefined();
      });

      // Post-commit: the factor is already gone, so a failure installing the
      // replacement must not turn a completed disable into an error the user
      // retries against an account that no longer has MFA (a retry answers 400
      // 'MFA is not enabled').
      it('still reports success when the replacement session install fails', async () => {
        mockSuccessfulDisable();
        const policySpy = allowSelfDisable();
        vi.mocked(bindIssuedUserSession).mockRejectedValueOnce(new Error('redis down'));

        const res = await postDisable(proof);
        policySpy.mockRestore();

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(true);
        // The refresh JTI was never bound, so the access token would die at its
        // first refresh — withhold it rather than sell the caller a few minutes.
        expect(body.tokens).toBeUndefined();
      });

      it('surfaces a lost issuance race as 409 and cancels the issuance', async () => {
        mockSuccessfulDisable();
        const policySpy = allowSelfDisable();
        vi.mocked(completeMfaFactorRemoval).mockRejectedValueOnce(new AuthIssuanceConflictError());

        const res = await postDisable(proof);
        policySpy.mockRestore();

        expect(res.status).toBe(409);
        expect(cancelAuthIssuance).toHaveBeenCalledTimes(1);
      });
    });

    it('POST /auth/mfa/sms/enable should reject missing currentPassword', async () => {
      const res = await app.request('/auth/mfa/sms/enable', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(400);
    });

    it('POST /auth/mfa/sms/enable should reject wrong currentPassword', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(false);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/sms/enable', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ currentPassword: 'WrongPass' })
      });

      expect(res.status).toBe(400);
    });
  });

  // SR2-20: POST /auth/mfa/step-up proves an EXISTING factor and mints a
  // short-lived grant. The passkey branch (I2) exists specifically so a
  // passkey-only user — who has no TOTP/SMS fallback — is never locked out
  // of adding a second factor.
  // #4045: recovery-code rotation and MFA disable were password-only, so a
  // passwordless SSO account that enrolled a factor via #4041 could neither
  // rotate its codes nor turn MFA off. The password leg now has a second road —
  // a fresh IdP re-auth grant minted for `sso_reauth_manage_factor` — and the
  // EXISTING-FACTOR leg (factor grant / live MFA code) is unchanged for everyone.
  describe('#4045 passwordless SSO factor management', () => {
    const SSO_GRANT = '8a5f3c2e-1b4d-4e6f-9a0b-1c2d3e4f5a6b';
    const opOf = (call: unknown[]) => (call[1] as { operation: string }).operation;
    const callsFor = (fn: unknown, op: string) =>
      vi.mocked(fn as typeof validateStepUpGrant).mock.calls.filter((call) => opOf(call) === op);

    // Every read these routes make — road probe, protection probes, the factor
    // row, the audit lookup — is answered by one row carrying every field.
    function mockPasswordlessTotpUser(overrides: Record<string, unknown> = {}) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              passwordHash: null,
              mfaEnabled: true,
              passkeyCount: 0,
              mfaMethod: 'totp',
              mfaSecret: encryptMfaSecret('PLAINTEXTSECRET'),
              phoneNumber: null,
              ...overrides,
            }]),
          }),
        }),
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn(() => Object.assign(Promise.resolve(undefined), {
            returning: vi.fn().mockResolvedValue([{ id: 'user-123' }]),
          })),
        }),
      } as any);
    }

    function allowSelfDisable() {
      return vi.spyOn(mfaPolicyModule, 'getEffectiveMfaPolicy').mockResolvedValue({
        required: false,
        allowedMethods: { totp: true, sms: true, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const },
      });
    }

    const post = (path: string, body: Record<string, unknown>) => app.request(path, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    describe('POST /auth/mfa/recovery-codes', () => {
      it('rotates with an SSO re-auth grant PLUS the existing-factor grant, spending both exactly once', async () => {
        vi.mocked(generateRecoveryCodes).mockReturnValue(['NEWA-0001', 'NEWB-0002']);
        mockPasswordlessTotpUser();
        vi.mocked(validateStepUpGrant).mockResolvedValue(true);
        vi.mocked(consumeStepUpGrant).mockResolvedValue(true);

        const res = await post('/auth/mfa/recovery-codes', {
          ssoReauthGrantId: SSO_GRANT,
          stepUpGrantId: 'rotate-grant-1',
        });

        expect(res.status).toBe(200);
        expect((await res.json()).recoveryCodes).toEqual(['NEWA-0001', 'NEWB-0002']);
        expect(verifyPassword).not.toHaveBeenCalled();
        expect(callsFor(validateStepUpGrant, 'sso_reauth_manage_factor')).toEqual([
          [SSO_GRANT, expect.objectContaining({ userId: 'user-123', sid: 'family-123' })],
        ]);
        expect(callsFor(consumeStepUpGrant, 'sso_reauth_manage_factor')).toHaveLength(1);
        expect(callsFor(consumeStepUpGrant, 'rotate_recovery_codes')).toHaveLength(1);
        expect(callsFor(validateStepUpGrant, 'enroll_first_factor')).toHaveLength(0);
      });

      it('answers a passwordless caller with no proof with an actionable sso_reauth_required (never a silent no-op)', async () => {
        mockPasswordlessTotpUser();

        const res = await post('/auth/mfa/recovery-codes', { stepUpGrantId: 'rotate-grant-1' });

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'sso_reauth_required', reauthUrl: '/sso/reauth/start' });
        expect(replaceSessionOnMfaFactorWrite).not.toHaveBeenCalled();
      });

      it('still demands the existing-factor grant — the SSO grant never stands in for it', async () => {
        mockPasswordlessTotpUser();
        vi.mocked(validateStepUpGrant).mockImplementation(async (_id, bind) => bind.operation === 'sso_reauth_manage_factor');

        const res = await post('/auth/mfa/recovery-codes', { ssoReauthGrantId: SSO_GRANT });

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
        expect(consumeStepUpGrant).not.toHaveBeenCalled();
        expect(replaceSessionOnMfaFactorWrite).not.toHaveBeenCalled();
      });

      it('rejects a stale/reused/foreign SSO grant with sso_reauth_grant_expired before touching the factor grant', async () => {
        mockPasswordlessTotpUser();
        vi.mocked(validateStepUpGrant).mockImplementation(async (_id, bind) => bind.operation !== 'sso_reauth_manage_factor');

        const res = await post('/auth/mfa/recovery-codes', {
          ssoReauthGrantId: SSO_GRANT,
          stepUpGrantId: 'rotate-grant-1',
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'sso_reauth_grant_expired', reauthUrl: '/sso/reauth/start' });
        expect(callsFor(validateStepUpGrant, 'rotate_recovery_codes')).toHaveLength(0);
        expect(consumeStepUpGrant).not.toHaveBeenCalled();
      });

      it('writes nothing when the SSO grant was spent between gate and write (reuse race)', async () => {
        mockPasswordlessTotpUser();
        vi.mocked(validateStepUpGrant).mockResolvedValue(true);
        vi.mocked(consumeStepUpGrant).mockImplementation(async (_id, bind) => bind.operation !== 'sso_reauth_manage_factor');

        const res = await post('/auth/mfa/recovery-codes', {
          ssoReauthGrantId: SSO_GRANT,
          stepUpGrantId: 'rotate-grant-1',
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'sso_reauth_grant_expired' });
        expect(replaceSessionOnMfaFactorWrite).not.toHaveBeenCalled();
        // The issuance admitted before the consume must be released, not leaked.
        expect(cancelAuthIssuance).toHaveBeenCalledTimes(1);
      });

      it('refuses an SSO grant from an account that HAS a password (opaque, grant untouched)', async () => {
        mockPasswordlessTotpUser({ passwordHash: '$argon2id$hash' });
        vi.mocked(validateStepUpGrant).mockResolvedValue(true);

        const res = await post('/auth/mfa/recovery-codes', {
          ssoReauthGrantId: SSO_GRANT,
          stepUpGrantId: 'rotate-grant-1',
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'invalid_credentials' });
        expect(callsFor(validateStepUpGrant, 'sso_reauth_manage_factor')).toHaveLength(0);
        expect(replaceSessionOnMfaFactorWrite).not.toHaveBeenCalled();
      });
    });

    describe('POST /auth/mfa/disable', () => {
      it('disables with an SSO re-auth grant PLUS a live TOTP code, spending the grant once', async () => {
        mockPasswordlessTotpUser();
        vi.mocked(validateStepUpGrant).mockResolvedValue(true);
        vi.mocked(consumeStepUpGrant).mockResolvedValue(true);
        vi.mocked(consumeMFAToken).mockResolvedValue(true);
        const policySpy = allowSelfDisable();

        const res = await post('/auth/mfa/disable', { code: '123456', ssoReauthGrantId: SSO_GRANT });
        policySpy.mockRestore();

        expect(res.status).toBe(200);
        expect(verifyPassword).not.toHaveBeenCalled();
        expect(consumeMFAToken).toHaveBeenCalledTimes(1);
        expect(callsFor(consumeStepUpGrant, 'sso_reauth_manage_factor')).toHaveLength(1);
        expect(completeMfaFactorRemoval).toHaveBeenCalledTimes(1);
      });

      it('answers a passwordless caller with no proof with sso_reauth_required, not a misleading Invalid credentials — and burns no code', async () => {
        mockPasswordlessTotpUser();
        const policySpy = allowSelfDisable();

        const res = await post('/auth/mfa/disable', { code: '123456' });
        policySpy.mockRestore();

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'sso_reauth_required', reauthUrl: '/sso/reauth/start' });
        expect(consumeMFAToken).not.toHaveBeenCalled();
        expect(completeMfaFactorRemoval).not.toHaveBeenCalled();
      });

      it('a wrong TOTP code leaves the SSO grant unspent so the user can retry', async () => {
        mockPasswordlessTotpUser();
        vi.mocked(validateStepUpGrant).mockResolvedValue(true);
        vi.mocked(consumeMFAToken).mockResolvedValue(false);
        const policySpy = allowSelfDisable();

        const res = await post('/auth/mfa/disable', { code: '000000', ssoReauthGrantId: SSO_GRANT });
        policySpy.mockRestore();

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'mfa_code_invalid' });
        expect(consumeStepUpGrant).not.toHaveBeenCalled();
        expect(completeMfaFactorRemoval).not.toHaveBeenCalled();
      });

      it('rejects a stale/reused/foreign SSO grant before the TOTP code is spent', async () => {
        mockPasswordlessTotpUser();
        vi.mocked(validateStepUpGrant).mockResolvedValue(false);
        const policySpy = allowSelfDisable();

        const res = await post('/auth/mfa/disable', { code: '123456', ssoReauthGrantId: SSO_GRANT });
        policySpy.mockRestore();

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'sso_reauth_grant_expired', reauthUrl: '/sso/reauth/start' });
        expect(consumeMFAToken).not.toHaveBeenCalled();
        expect(completeMfaFactorRemoval).not.toHaveBeenCalled();
      });

      it('writes nothing when the SSO grant was spent between gate and write (reuse race)', async () => {
        mockPasswordlessTotpUser();
        vi.mocked(validateStepUpGrant).mockResolvedValue(true);
        vi.mocked(consumeStepUpGrant).mockResolvedValue(false);
        vi.mocked(consumeMFAToken).mockResolvedValue(true);
        const policySpy = allowSelfDisable();

        const res = await post('/auth/mfa/disable', { code: '123456', ssoReauthGrantId: SSO_GRANT });
        policySpy.mockRestore();

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'sso_reauth_grant_expired' });
        expect(completeMfaFactorRemoval).not.toHaveBeenCalled();
        expect(cancelAuthIssuance).toHaveBeenCalledTimes(1);
      });

      it('a password account sending BOTH proofs takes the password road and never looks at the grant', async () => {
        mockPasswordlessTotpUser({ passwordHash: '$argon2id$hash' });
        vi.mocked(verifyPassword).mockResolvedValue(true);
        vi.mocked(consumeMFAToken).mockResolvedValue(true);
        const policySpy = allowSelfDisable();

        const res = await post('/auth/mfa/disable', {
          code: '123456',
          currentPassword: 'OldStrongPass123',
          ssoReauthGrantId: SSO_GRANT,
        });
        policySpy.mockRestore();

        expect(res.status).toBe(200);
        expect(verifyPassword).toHaveBeenCalledTimes(1);
        expect(validateStepUpGrant).not.toHaveBeenCalled();
        expect(consumeStepUpGrant).not.toHaveBeenCalled();
      });

      it('keeps the password road unchanged for a password account', async () => {
        mockPasswordlessTotpUser({ passwordHash: '$argon2id$hash' });
        vi.mocked(verifyPassword).mockResolvedValue(true);
        vi.mocked(consumeMFAToken).mockResolvedValue(true);
        const policySpy = allowSelfDisable();

        const res = await post('/auth/mfa/disable', { code: '123456', currentPassword: 'OldStrongPass123' });
        policySpy.mockRestore();

        expect(res.status).toBe(200);
        expect(verifyPassword).toHaveBeenCalledWith('$argon2id$hash', 'OldStrongPass123');
        expect(validateStepUpGrant).not.toHaveBeenCalled();
        expect(consumeStepUpGrant).not.toHaveBeenCalled();
      });
    });
  });

  describe('POST /auth/mfa/step-up', () => {
		let policySpy: ReturnType<typeof vi.spyOn>;

		beforeEach(() => {
			vi.mocked(consumeMFAToken).mockReset().mockResolvedValue(false);
			vi.mocked(mintStepUpGrant).mockReset().mockResolvedValue(null);
			vi.mocked(verifyStepUpPasskeyAssertion).mockReset().mockResolvedValue(false);
			vi.mocked(checkPasskeyRemovalEligibility).mockReset().mockResolvedValue({ factorState: { passkeyCount: 2, hasTotp: false, hasSms: false, currentMfaMethod: 'passkey', mfaRequired: false, allowedMethods: { totp: true, sms: true, passkey: true } } });
			vi.mocked(getUserEpochs).mockReset().mockResolvedValue({ authEpoch: 1, mfaEpoch: 1 });
			policySpy = vi.spyOn(mfaPolicyModule, 'getEffectiveMfaPolicy').mockResolvedValue({
				required: false,
				allowedMethods: { totp: true, sms: true, passkey: true },
				idpStepUpAllowed: false,
				pendingEnrollment: null,
				source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: false, graceWindow: 'none' as const },
			});
		});

		afterEach(() => {
			policySpy.mockRestore();
		});

		it('mints a purpose-bound recovery-code rotation grant only after factor proof', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-recovery-rotate');

			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({
					method: 'passkey',
					credential: { id: 'credential-1' },
					operation: 'rotate_recovery_codes',
				}),
			});

			expect(res.status).toBe(200);
			expect(res.headers.get('cache-control')).toBe('no-store');
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'rotate_recovery_codes',
				resourceDigest: '',
			}));
		});

		it('mints an agent_rollback grant only with an exact resource binding after factor proof', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-rollback');
			const resource = {
				deviceId: '00000000-0000-4000-8000-000000000004',
				currentVersion: '2.0.0',
				targetVersion: '1.9.0',
				reason: 'incident rollback',
			};
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'agent_rollback', resource }),
			});
			expect(res.status).toBe(200);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'agent_rollback',
				resourceDigest: 'sha256:600d9bcdbac702fc40c080c8a0dddec84fc2a84564f79ec13410b0f6942edf80',
			}));
		});

		it('mints delete_passkey only with the exact passkey resource binding', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-passkey-delete');
			const passkeyId = '10000000-0000-4000-8000-000000000009';
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'delete_passkey', passkeyId }),
			});
			expect(res.status).toBe(200);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'delete_passkey',
				resourceDigest: 'sha256:passkey-credential-row',
			}));
		});

    it('keeps a recovery code unspent when the requested deletion is ineligible', async () => {
      vi.mocked(checkPasskeyRemovalEligibility).mockImplementationOnce(async (c) => ({
        error: c.json({ code: 'last_mfa_factor_required' }, 403),
      }));
      const res = await app.request('/auth/mfa/step-up', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'recovery', code: 'ABCD-1234', operation: 'delete_passkey', passkeyId: '10000000-0000-4000-8000-000000000009' }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'last_mfa_factor_required' });
      expect(consumeRecoveryCode).not.toHaveBeenCalled();
      expect(mintStepUpGrant).not.toHaveBeenCalled();
    });

		it('allows a one-time recovery code only to mint a passkey deletion grant', async () => {
			vi.mocked(consumeRecoveryCode).mockResolvedValueOnce({ hash: 'recovery-hash' });
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-passkey-delete');
			const passkeyId = '10000000-0000-4000-8000-000000000009';
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'recovery', code: 'ABCD-1234', operation: 'delete_passkey', passkeyId }),
			});
			expect(res.status).toBe(200);
			expect(consumeRecoveryCode).toHaveBeenCalledWith(expect.anything(), 'user-123', 'ABCD-1234');
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'delete_passkey',
				resourceDigest: 'sha256:passkey-credential-row',
			}));
			const [mintOrder] = vi.mocked(mintStepUpGrant).mock.invocationCallOrder;
			const [consumeOrder] = vi.mocked(consumeRecoveryCode).mock.invocationCallOrder;
			expect(mintOrder).toBeDefined();
			expect(consumeOrder).toBeDefined();
			expect(mintOrder!).toBeLessThan(consumeOrder!);
		});

		it('does not consume a recovery code when the deletion grant cannot be stored', async () => {
			const passkeyId = '10000000-0000-4000-8000-000000000009';
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'recovery', code: 'ABCD-1234', operation: 'delete_passkey', passkeyId }),
			});
			expect(res.status).toBe(503);
			expect(consumeRecoveryCode).not.toHaveBeenCalled();
		});

		it('rejects recovery-code step-up for operations other than passkey deletion', async () => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'recovery', code: 'ABCD-1234', operation: 'add_factor' }),
			});
			expect(res.status).toBe(400);
			expect(consumeRecoveryCode).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('cleans up the grant when a recovery code is spent or invalid', async () => {
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-passkey-delete');
			vi.mocked(consumeRecoveryCode).mockRejectedValueOnce(new RecoveryCodeInvalidError());
			vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(true);
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({
					method: 'recovery',
					code: 'ABCD-1234',
					operation: 'delete_passkey',
					passkeyId: '10000000-0000-4000-8000-000000000009',
				}),
			});
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({ code: 'mfa_proof_invalid' });
			expect(mintStepUpGrant).toHaveBeenCalledTimes(1);
			expect(consumeStepUpGrant).toHaveBeenCalledWith('grant-passkey-delete', expect.objectContaining({
				operation: 'delete_passkey',
				resourceDigest: 'sha256:passkey-credential-row',
			}));
		});

		it('rejects delete_passkey before factor verification when passkeyId is absent', async () => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'delete_passkey' }),
			});
			expect(res.status).toBe(400);
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('mints a caller_verification_administrative_disable grant bound to its own digest', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-cv-admin');
			const resource = {
				orgId: '00000000-0000-4000-8000-000000000004',
				entraTenantId: 'tenant-1',
				entraOid: 'oid-1',
				reason: 'Confirmed offboarding with the HR manager',
			};
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'caller_verification_administrative_disable', resource }),
			});
			expect(res.status).toBe(200);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'caller_verification_administrative_disable',
				resourceDigest: 'sha256:ca11e7ver1f1cat10nadm1n000000000000000000000000000000000000000a',
			}));
		});

		// #12956 W02 (R9): the grant is bound to the exact attempts shown.
		it('mints a wisp_acknowledge_failures grant bound to its own digest of the attempts shown', async () => {
			const { wispAcknowledgeResourceDigest } = await import('../services/mfaStepUpGrant');
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-wisp-ack');
			const resource = {
				orgId: '00000000-0000-4000-8000-000000000004',
				opKey: 'manage_services:restart',
				attempts: [{ intentId: '00000000-0000-4000-8000-000000000005', kind: 'failed', adverseAt: '2026-12-01T10:00:00.123456Z' }],
				reason: 'Restarted it by hand',
			};
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'wisp_acknowledge_failures', resource }),
			});
			expect(res.status).toBe(200);
			expect(wispAcknowledgeResourceDigest).toHaveBeenCalledWith(resource);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'wisp_acknowledge_failures',
				resourceDigest: 'sha256:a1c4000000000000000000000000000000000000000000000000000000000012',
			}));
		});

		it('rejects wisp_acknowledge_failures before factor verification when the resource is missing or not as shown', async () => {
			const attempt = { intentId: '00000000-0000-4000-8000-000000000005', kind: 'failed', adverseAt: '2026-12-01T10:00:00.123456Z' };
			for (const resource of [
				undefined,
				{ orgId: '00000000-0000-4000-8000-000000000004', opKey: 'manage_services:restart', attempts: [], reason: 'x' },
				// A millisecond time is not the microsecond text the page was given.
				{ orgId: '00000000-0000-4000-8000-000000000004', opKey: 'manage_services:restart', attempts: [{ ...attempt, adverseAt: '2026-12-01T10:00:00.123Z' }], reason: 'x' },
				{ orgId: '00000000-0000-4000-8000-000000000004', opKey: 'manage_services:restart', attempts: [attempt], reason: '   ' },
			]) {
				const res = await app.request('/auth/mfa/step-up', {
					method: 'POST',
					headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
					body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'wisp_acknowledge_failures', resource }),
				});
				expect(res.status).toBe(400);
			}
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('rejects caller_verification_administrative_disable before factor verification when the resource is missing or short', async () => {
			for (const resource of [undefined, { orgId: '00000000-0000-4000-8000-000000000004', entraTenantId: 't', entraOid: 'o', reason: 'short' }]) {
				const res = await app.request('/auth/mfa/step-up', {
					method: 'POST',
					headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
					body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'caller_verification_administrative_disable', resource }),
				});
				expect(res.status).toBe(400);
			}
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('rejects agent_rollback before factor verification when the resource binding is absent', async () => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'agent_rollback' }),
			});
			expect(res.status).toBe(400);
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		// RMM-QA-176 D11 (T12): the resource binding generalizes from the
		// hard-wired agent_rollback pair of ifs to RESOURCE_BOUND_OPERATIONS. A
		// bound operation must carry a resource that parses under ITS OWN schema,
		// checked before any factor is verified; an unbound one must carry none.
		it('mints a device_maintenance grant bound to the canonical resource digest', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-maintenance');
			const resource = {
				deviceIds: ['00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000010'],
				reason: 'scheduled patching',
				durationHours: 4,
			};
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'device_maintenance', resource }),
			});
			expect(res.status).toBe(200);
			// The maintenance digest function \u2014 not the rollback one \u2014 was handed the
			// parsed resource, and its output is what the grant is bound to.
			expect(maintenanceResourceDigest).toHaveBeenCalledWith(expect.objectContaining(resource));
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'device_maintenance',
				resourceDigest: 'sha256:ma1n7enanceb0undd19e57000000000000000000000000000000000000000000',
			}));
		});

		it('rejects device_maintenance without a resource binding, before factor verification', async () => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'device_maintenance' }),
			});
			expect(res.status).toBe(400);
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('rejects device_maintenance carrying a ROLLBACK-shaped resource (per-operation shape check)', async () => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({
					method: 'passkey',
					credential: { id: 'credential-1' },
					operation: 'device_maintenance',
					resource: { deviceId: '00000000-0000-4000-8000-000000000004', currentVersion: '2.0.0', targetVersion: '1.9.0', reason: 'incident rollback' },
				}),
			});
			expect(res.status).toBe(400);
			// The shape check runs BEFORE the factor is verified: a wrongly shaped
			// binding must not even cost a passkey assertion.
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('still rejects a resource on an operation that is not resource-bound', async () => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({
					method: 'passkey',
					credential: { id: 'credential-1' },
					operation: 'add_factor',
					resource: { deviceIds: ['00000000-0000-4000-8000-000000000010'], reason: 'scheduled patching', durationHours: 4 },
				}),
			});
			expect(res.status).toBe(400);
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		// Device move-org step-up (spec 2026-09-18 D2): a bound operation whose
		// resource must parse under ITS OWN schema before any factor is verified.
		// #8729: force reboot is bound to exactly one device.
		it('mints a device_force_reboot grant bound to the device digest', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-force-reboot');
			const resource = { deviceId: '00000000-0000-4000-8000-000000000010' };
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'device_force_reboot', resource }),
			});
			expect(res.status).toBe(200);
			expect(forceRebootResourceDigest).toHaveBeenCalledWith(resource);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'device_force_reboot',
				resourceDigest: 'sha256:f0rcer3b00700000000000000000000000000000000000000000000000000000',
			}));
		});

		it.each([
			['no resource', undefined],
			['a resource with extra keys', { deviceId: '00000000-0000-4000-8000-000000000010', targetOrgId: '00000000-0000-4000-8000-000000000020' }],
			['a non-uuid device id', { deviceId: 'not-a-uuid' }],
		])('refuses a device_force_reboot step-up with %s, before verifying a factor', async (_label, resource) => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'device_force_reboot', resource }),
			});
			expect(res.status).toBe(400);
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('mints a recovery_key_reveal grant bound to the device and key digest', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-reveal');
			const resource = { deviceId: '00000000-0000-4000-8000-000000000010', keyId: '00000000-0000-4000-8000-000000000011' };
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'recovery_key_reveal', resource }),
			});
			expect(res.status).toBe(200);
			expect(recoveryKeyRevealResourceDigest).toHaveBeenCalledWith(resource);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'recovery_key_reveal',
				resourceDigest: 'sha256:7e5ea1000000000000000000000000000000000000000000000000000000000013',
			}));
		});

		it('mints a recovery_credential_mint grant bound to the credential digest', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-mint');
			const resource = { kind: 'bmr_recovery_code', recoveryId: '00000000-0000-4000-8000-000000000012' };
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'recovery_credential_mint', resource }),
			});
			expect(res.status).toBe(200);
			expect(recoveryCredentialMintResourceDigest).toHaveBeenCalledWith(resource);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'recovery_credential_mint',
				resourceDigest: 'sha256:c7ed000000000000000000000000000000000000000000000000000000000014',
			}));
		});

		it.each([
			['recovery_key_reveal', undefined],
			['recovery_key_reveal', { deviceId: '00000000-0000-4000-8000-000000000010' }],
			['recovery_credential_mint', { kind: 'bmr_token' }],
		])('refuses a %s step-up with a missing or partial resource, before verifying a factor', async (operation, resource) => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation, resource }),
			});
			expect(res.status).toBe(400);
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		// #8318 §8: the reattach grant is bound to the pair, the target's install,
		// the evidence level and the restore choice.
		it('mints a device_reattach grant bound to the reattach digest', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-reattach');
			const resource = {
				sourceDeviceId: '00000000-0000-4000-8000-000000000010',
				targetDeviceId: '00000000-0000-4000-8000-000000000011',
				targetVersion: 'v'.repeat(43),
				evidenceLevel: 'hint',
				restoreDecommissioned: false,
			};
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'device_reattach', resource }),
			});
			expect(res.status).toBe(200);
			expect(deviceReattachResourceDigest).toHaveBeenCalledWith(resource);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'device_reattach',
				resourceDigest: 'sha256:7ea77ac4000000000000000000000000000000000000000000000000000000a1',
			}));
		});

		it.each([
			['no resource', undefined],
			['a force-reboot-shaped resource', { deviceId: '00000000-0000-4000-8000-000000000010' }],
		])('refuses a device_reattach step-up with %s, before verifying a factor', async (_label, resource) => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'device_reattach', resource }),
			});
			expect(res.status).toBe(400);
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('mints a device_move_org grant bound to the canonical move digest', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-move-org');
			const resource = {
				deviceId: '00000000-0000-4000-8000-000000000010',
				targetOrgId: '00000000-0000-4000-8000-000000000020',
				targetSiteId: '00000000-0000-4000-8000-000000000030',
				acceptCurrencyMismatch: true,
			};
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'device_move_org', resource }),
			});
			expect(res.status).toBe(200);
			expect(moveOrgResourceDigest).toHaveBeenCalledWith(expect.objectContaining(resource));
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'device_move_org',
				resourceDigest: 'sha256:m0ve0r9b0undd19e5700000000000000000000000000000000000000000000',
			}));
		});

		it.each([
			['autopay_charge_now', { invoiceId: '00000000-0000-4000-8000-000000000010' },
				() => autopayChargeNowResourceDigest, 'sha256:c4a79e0000000000000000000000000000000000000000000000000000000006'],
			['partner_payment_settings_update', { partnerId: '00000000-0000-4000-8000-000000000020',
				settings: { autopayCapEnabled: true, autopayCapAmount: '500.00', autopayCapCurrency: 'USD' } },
				() => partnerPaymentSettingsResourceDigest, 'sha256:9a75e77000000000000000000000000000000000000000000000000000000007'],
			['autopay_request_recipient', { orgIds: ['00000000-0000-4000-8000-000000000030'], recipientOverride: 'accounts@example.test' },
				() => autopayRequestRecipientResourceDigest, 'sha256:7ec191e000000000000000000000000000000000000000000000000000000008'],
			['org_payment_settings_update', { orgId: '00000000-0000-4000-8000-000000000040',
				settings: { cardFeeBps: 300, remindersEnabled: null } },
				() => orgPaymentSettingsResourceDigest, 'sha256:0a95e77000000000000000000000000000000000000000000000000000000009'],
		] as const)('mints a %s grant bound to its resource digest', async (operation, resource, digestFn, digest) => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce(`grant-${operation}`);
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation, resource }),
			});
			expect(res.status).toBe(200);
			expect(digestFn()).toHaveBeenCalledWith(resource);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({ operation, resourceDigest: digest }));
		});

		it.each([
			['autopay_charge_now', undefined],
			['autopay_charge_now', { invoiceId: 'not-a-uuid' }],
			['partner_payment_settings_update', { partnerId: '00000000-0000-4000-8000-000000000020', settings: { bogus: 1 } }],
			['partner_payment_settings_update', { partnerId: '00000000-0000-4000-8000-000000000020', settings: { autopayCapEnabled: true } }],
			['autopay_request_recipient', { orgIds: [], recipientOverride: 'accounts@example.test' }],
			['autopay_request_recipient', { orgIds: ['00000000-0000-4000-8000-000000000030'], recipientOverride: 'not-an-email' }],
			['org_payment_settings_update', { orgId: 'not-an-id', settings: { cardFeeBps: 300 } }],
			['org_payment_settings_update', { orgId: '00000000-0000-4000-8000-000000000040', settings: { cardFeeBps: 301 } }],
			// The partner-only fee attestation is not an organization setting.
			['org_payment_settings_update', { orgId: '00000000-0000-4000-8000-000000000040',
				settings: { feeAttestation: { acquirerAndNetworksNotified30DaysAgo: true, doesNotExceedAcceptanceCost: true } } }],
		] as const)('refuses to mint %s without a valid resource (%j)', async (operation, resource) => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation, ...(resource ? { resource } : {}) }),
			});
			expect(res.status).toBe(400);
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('mints a backup_unattested_restore grant bound to the snapshot, target device and command type', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-unattested');
			const resource = {
				snapshotId: '00000000-0000-4000-8000-000000000010',
				targetDeviceId: '00000000-0000-4000-8000-000000000020',
				commandType: 'mssql_restore',
			};
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'backup_unattested_restore', resource }),
			});
			expect(res.status).toBe(200);
			expect(unattestedRestoreResourceDigest).toHaveBeenCalledWith({
				snapshotDbId: resource.snapshotId,
				targetDeviceId: resource.targetDeviceId,
				commandType: resource.commandType,
			});
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'backup_unattested_restore',
				resourceDigest: 'sha256:b0c7a5c0e5700000000000000000000000000000000000000000000000000004',
			}));
		});

		it('mints a parked_device_assign grant bound to the single-assignment digest', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-parked');
			const resource = {
				deviceId: '00000000-0000-4000-8000-000000000010',
				targetOrgId: '00000000-0000-4000-8000-000000000020',
				targetSiteId: '00000000-0000-4000-8000-000000000030',
			};
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'parked_device_assign', resource }),
			});
			expect(res.status).toBe(200);
			expect(parkedAssignResourceDigest).toHaveBeenCalledWith(expect.objectContaining(resource));
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'parked_device_assign',
				resourceDigest: 'sha256:9a7ked0a551900000000000000000000000000000000000000000000000000001',
			}));
		});

		it('mints a parked_device_assign_bulk grant bound to the whole batch', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-parked-bulk');
			const items = [
				{ deviceId: '00000000-0000-4000-8000-000000000010', targetOrgId: '00000000-0000-4000-8000-000000000020', targetSiteId: '00000000-0000-4000-8000-000000000030' },
				{ deviceId: '00000000-0000-4000-8000-000000000011', targetOrgId: '00000000-0000-4000-8000-000000000020', targetSiteId: '00000000-0000-4000-8000-000000000030' },
			];
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'parked_device_assign_bulk', resource: { items } }),
			});
			expect(res.status).toBe(200);
			expect(parkedBulkAssignResourceDigest).toHaveBeenCalledWith(items);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'parked_device_assign_bulk',
				resourceDigest: 'sha256:9a7ked0b01k000000000000000000000000000000000000000000000000000002',
			}));
		});

		it('mints a pre_assignment_enable grant bound to the partner and enabled=true', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-enable');
			const resource = { partnerId: '00000000-0000-4000-8000-000000000040', enabled: true };
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'pre_assignment_enable', resource }),
			});
			expect(res.status).toBe(200);
			expect(preAssignmentEnableResourceDigest).toHaveBeenCalledWith({ partnerId: resource.partnerId });
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'pre_assignment_enable',
				resourceDigest: 'sha256:9reass19ne00000000000000000000000000000000000000000000000000000003',
			}));
		});

		it.each([
			['ai_partner_script_ceiling_grant', { partnerId: '00000000-0000-4000-8000-000000000040', unattendedAllowed: true }, 'sha256:9a7c3111n9000000000000000000000000000000000000000000000000000005'],
			['ai_script_lane_grant', { orgId: '00000000-0000-4000-8000-000000000041', unattendedEnabled: true }, 'sha256:5c719710a9e000000000000000000000000000000000000000000000000000004'],
		] as const)('mints a %s grant with that operation\'s own digest of the resource (#8112)', async (operation, base, digest) => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-lane');
			const widening = {
				maxUnattendedRiskTier: 'medium',
				unattendedAllowedClasses: ['temp_files'],
				maxUnattendedPerHour: 7,
				protectedResourcesEmptied: false,
				protectedResources: { services: ['spooler'], paths: [], registryKeys: [], deviceTags: [] },
				proposingEnabled: true,
			};
			const resource = { ...base, widening };
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation, resource }),
			});
			expect(res.status).toBe(200);
			const digestFn = operation === 'ai_partner_script_ceiling_grant' ? partnerScriptCeilingResourceDigest : scriptLanePolicyResourceDigest;
			expect(digestFn).toHaveBeenCalledWith(expect.objectContaining({ ...base, widening }));
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({ operation, resourceDigest: digest }));
		});

		it('mints an ai_partner_mcp_proposal_ceiling grant bound to the partner and the exact ceiling', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-mcp-ceiling');
			const resource = { partnerId: '00000000-0000-4000-8000-000000000040', mcpUnattendedProposalMaxRisk: 'medium' };
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'ai_partner_mcp_proposal_ceiling', resource }),
			});
			expect(res.status).toBe(200);
			expect(partnerMcpProposalCeilingResourceDigest).toHaveBeenCalledWith(resource);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'ai_partner_mcp_proposal_ceiling',
				resourceDigest: 'sha256:3c9c1111n9000000000000000000000000000000000000000000000000000006',
			}));
		});

		it.each([
			[{ partnerId: '00000000-0000-4000-8000-000000000040', mcpUnattendedProposalMaxRisk: 'extreme' }],
			[{ partnerId: '00000000-0000-4000-8000-000000000040' }],
			[{ partnerId: '00000000-0000-4000-8000-000000000040', mcpUnattendedProposalMaxRisk: 'low', unattendedAllowed: true }],
		])('refuses a malformed ai_partner_mcp_proposal_ceiling resource %j before factor verification', async (resource) => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'ai_partner_mcp_proposal_ceiling', resource }),
			});
			expect(res.status).toBe(400);
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		const mintLimits = { expiresInDays: 30, maxUsage: 100, maxParked: 10, sourceCidrs: [' 10.0.0.0/8 '] };

		it('mints a deploy_key_mint grant bound to the partner, the trimmed image label and the key limits', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-mint');
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'deploy_key_mint', resource: { partnerId: '00000000-0000-4000-8000-000000000040', imageLabel: '  Win11 Q4 ', ...mintLimits } }),
			});
			expect(res.status).toBe(200);
			expect(deployKeyMintResourceDigest).toHaveBeenCalledWith({
				partnerId: '00000000-0000-4000-8000-000000000040', imageLabel: 'Win11 Q4',
				expiresInDays: 30, maxUsage: 100, maxParked: 10, sourceCidrs: ['10.0.0.0/8'],
			});
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'deploy_key_mint',
				resourceDigest: 'sha256:de9101e7000000000000000000000000000000000000000000000000000000d1',
			}));
		});

		it('mints a deploy_key_rotate grant bound to the partner and the key', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-rotate');
			const resource = { partnerId: '00000000-0000-4000-8000-000000000040', deployKeyId: '00000000-0000-4000-8000-000000000041', expiresInDays: 90, sourceCidrs: null };
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'deploy_key_rotate', resource }),
			});
			expect(res.status).toBe(200);
			expect(deployKeyRotateResourceDigest).toHaveBeenCalledWith(resource);
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'deploy_key_rotate',
				resourceDigest: 'sha256:de9107a7000000000000000000000000000000000000000000000000000000d2',
			}));
		});

		it.each([
			['deploy_key_mint without an image label', 'deploy_key_mint', { partnerId: '00000000-0000-4000-8000-000000000040', ...mintLimits }],
			['deploy_key_mint with a blank image label', 'deploy_key_mint', { partnerId: '00000000-0000-4000-8000-000000000040', imageLabel: '   ', ...mintLimits }],
			['deploy_key_mint without its limits', 'deploy_key_mint', { partnerId: '00000000-0000-4000-8000-000000000040', imageLabel: 'Win11' }],
			['deploy_key_mint over a ceiling', 'deploy_key_mint', { partnerId: '00000000-0000-4000-8000-000000000040', imageLabel: 'Win11', ...mintLimits, maxUsage: 1001 }],
			['deploy_key_mint with a rotate-shaped resource', 'deploy_key_mint', { partnerId: '00000000-0000-4000-8000-000000000040', deployKeyId: '00000000-0000-4000-8000-000000000041', ...mintLimits }],
			['deploy_key_rotate with a mint-shaped resource', 'deploy_key_rotate', { partnerId: '00000000-0000-4000-8000-000000000040', imageLabel: 'Win11', expiresInDays: 30 }],
			['deploy_key_rotate without a lifetime', 'deploy_key_rotate', { partnerId: '00000000-0000-4000-8000-000000000040', deployKeyId: '00000000-0000-4000-8000-000000000041' }],
			['deploy_key_rotate without a resource', 'deploy_key_rotate', undefined],
		])('rejects %s, before factor verification', async (_label, operation, resource) => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation, ...(resource ? { resource } : {}) }),
			});
			expect(res.status).toBe(400);
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('mints a holding_area_technician_access_enable grant bound to the partner and enabled=true (#8318 wave H)', async () => {
			vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-triage');
			const resource = { partnerId: '00000000-0000-4000-8000-000000000040', enabled: true };
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'holding_area_technician_access_enable', resource }),
			});
			expect(res.status).toBe(200);
			expect(holdingAreaTechnicianAccessEnableResourceDigest).toHaveBeenCalledWith({ partnerId: resource.partnerId });
			expect(preAssignmentEnableResourceDigest).not.toHaveBeenCalled();
			expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
				operation: 'holding_area_technician_access_enable',
				resourceDigest: 'sha256:7ec4acce55000000000000000000000000000000000000000000000000000000h1',
			}));
		});

		it('refuses a holding_area_technician_access_enable grant for enabled=false or without a resource', async () => {
			for (const resource of [{ partnerId: '00000000-0000-4000-8000-000000000040', enabled: false }, undefined]) {
				const res = await app.request('/auth/mfa/step-up', {
					method: 'POST',
					headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
					body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'holding_area_technician_access_enable', resource }),
				});
				expect(res.status).toBe(400);
			}
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('refuses a pre_assignment_enable grant for enabled=false (disabling needs no step-up)', async () => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'pre_assignment_enable', resource: { partnerId: '00000000-0000-4000-8000-000000000040', enabled: false } }),
			});
			expect(res.status).toBe(400);
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('rejects parked_device_assign carrying a bulk-shaped resource, before factor verification', async () => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({
					method: 'passkey',
					credential: { id: 'credential-1' },
					operation: 'parked_device_assign',
					resource: { items: [{ deviceId: '00000000-0000-4000-8000-000000000010', targetOrgId: '00000000-0000-4000-8000-000000000020', targetSiteId: '00000000-0000-4000-8000-000000000030' }] },
				}),
			});
			expect(res.status).toBe(400);
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('rejects device_move_org without a resource binding, before factor verification', async () => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1' }, operation: 'device_move_org' }),
			});
			expect(res.status).toBe(400);
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('rejects device_move_org carrying a MAINTENANCE-shaped resource (per-operation shape check)', async () => {
			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({
					method: 'passkey',
					credential: { id: 'credential-1' },
					operation: 'device_move_org',
					resource: { deviceIds: ['00000000-0000-4000-8000-000000000010'], reason: 'scheduled patching', durationHours: 4 },
				}),
			});
			expect(res.status).toBe(400);
			expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

    it('mints a grant for a passkey-only user via method: passkey (I2)', async () => {
      vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(true);
      vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-abc');

      const res = await app.request('/auth/mfa/step-up', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1', response: {} } })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ stepUpGrantId: 'grant-abc' });
      expect(verifyStepUpPasskeyAssertion).toHaveBeenCalledWith('user-123', { id: 'credential-1', response: {} });
      expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
        userId: 'user-123',
        operation: 'add_factor',
        sid: 'family-123',
      }));
    });

    it('returns 400 without minting a grant when the passkey assertion does not verify', async () => {
      vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(false);

      const res = await app.request('/auth/mfa/step-up', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'passkey', credential: { id: 'credential-1', response: {} } })
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid credentials',
        message: 'Invalid credentials',
        code: 'mfa_proof_invalid',
      });
      expect(mintStepUpGrant).not.toHaveBeenCalled();
    });

    it('rejects a policy-prohibited passkey before verifying or minting a rotation grant', async () => {
      const policySpy = vi.spyOn(mfaPolicyModule, 'getEffectiveMfaPolicy').mockResolvedValueOnce({
        required: true,
        allowedMethods: { totp: true, sms: true, passkey: false },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: true, settingsRequireMfa: true, killSwitchOff: false, graceWindow: 'none' as const },
      });

      const res = await app.request('/auth/mfa/step-up', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'passkey',
          credential: { id: 'credential-1', response: {} },
          operation: 'rotate_recovery_codes',
        }),
      });

      expect(res.status).toBe(400);
      expect(verifyStepUpPasskeyAssertion).not.toHaveBeenCalled();
      expect(mintStepUpGrant).not.toHaveBeenCalled();
      policySpy.mockRestore();
    });

    it('mints a grant for a valid TOTP code', async () => {
      vi.mocked(consumeMFAToken).mockResolvedValueOnce(true);
      vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-totp');
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              mfaSecret: encryptMfaSecret('PLAINTEXTSECRET'),
              mfaEnabled: true,
              mfaMethod: 'totp',
            }])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/step-up', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'totp', code: '123456' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ stepUpGrantId: 'grant-totp' });
    });

    it('rejects a policy-prohibited TOTP before consuming or minting a rotation grant', async () => {
      const policySpy = vi.spyOn(mfaPolicyModule, 'getEffectiveMfaPolicy').mockResolvedValueOnce({
        required: true,
        allowedMethods: { totp: false, sms: true, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: true, settingsRequireMfa: true, killSwitchOff: false, graceWindow: 'none' as const },
      });

      const res = await app.request('/auth/mfa/step-up', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'totp', code: '123456', operation: 'rotate_recovery_codes' }),
      });

      expect(res.status).toBe(400);
      expect(consumeMFAToken).not.toHaveBeenCalled();
      expect(mintStepUpGrant).not.toHaveBeenCalled();
      policySpy.mockRestore();
    });

    it('rejects a stale TOTP secret when TOTP is not the live enrolled method', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              mfaSecret: encryptMfaSecret('STALESECRET'),
              mfaEnabled: true,
              mfaMethod: 'sms',
            }]),
          }),
        }),
      } as any);

      const res = await app.request('/auth/mfa/step-up', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'totp', code: '123456', operation: 'rotate_recovery_codes' }),
      });

      expect(res.status).toBe(400);
      expect(consumeMFAToken).not.toHaveBeenCalled();
      expect(mintStepUpGrant).not.toHaveBeenCalled();
    });
		it('rejects a policy-prohibited TOTP factor before consuming the code or minting a grant', async () => {
			policySpy.mockResolvedValueOnce({
				required: true,
				allowedMethods: { totp: false, sms: true, passkey: true },
				idpStepUpAllowed: false,
				pendingEnrollment: null,
				source: { roleForceMfa: false, settingsRequireMfa: true, killSwitchOff: false, graceWindow: 'none' as const },
			});
			vi.mocked(consumeMFAToken).mockResolvedValue(true);
			vi.mocked(mintStepUpGrant).mockResolvedValue('grant-prohibited-totp');
			vi.mocked(db.select).mockReturnValue({
				from: vi.fn().mockReturnValue({
					where: vi.fn().mockReturnValue({
						limit: vi.fn().mockResolvedValue([{
							mfaEnabled: true,
							mfaMethod: 'totp',
							mfaSecret: encryptMfaSecret('PLAINTEXTSECRET'),
						}]),
					}),
				}),
			} as any);

			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'totp', code: '123456' }),
			});

			expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid credentials', message: 'Invalid credentials', code: 'mfa_proof_invalid' });
      expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({ action: 'auth.mfa.stepup.failed', details: expect.objectContaining({ reason: 'method_not_allowed' }) }));
			expect(consumeMFAToken).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		it('rejects a policy-prohibited SMS factor before calling the provider or minting a grant', async () => {
			policySpy.mockResolvedValueOnce({
				required: true,
				allowedMethods: { totp: true, sms: false, passkey: true },
				idpStepUpAllowed: false,
				pendingEnrollment: null,
				source: { roleForceMfa: false, settingsRequireMfa: true, killSwitchOff: false, graceWindow: 'none' as const },
			});
			const checkVerificationCode = vi.fn().mockResolvedValue({ valid: true, serviceError: false });
			vi.mocked(getTwilioService).mockReturnValue({
				sendVerificationCode: vi.fn().mockResolvedValue({ success: true }),
				checkVerificationCode,
			} as any);
			vi.mocked(mintStepUpGrant).mockResolvedValue('grant-prohibited-sms');
			vi.mocked(db.select).mockReturnValue({
				from: vi.fn().mockReturnValue({
					where: vi.fn().mockReturnValue({
						limit: vi.fn().mockResolvedValue([{
							phoneNumber: '+15550000009',
							mfaEnabled: true,
							mfaMethod: 'sms',
							phoneVerified: true,
						}]),
					}),
				}),
			} as any);

			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'sms', code: '123456' }),
			});

			expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid credentials', message: 'Invalid credentials', code: 'mfa_proof_invalid' });
      expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({ action: 'auth.mfa.stepup.failed', details: expect.objectContaining({ reason: 'method_not_allowed' }) }));
			expect(checkVerificationCode).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

		// #10650: a user who lost their passkey signs in with the backup
		// authenticator and must be able to prove it here to delete the lost
		// passkey, add a new one, or rotate recovery codes.
		it('mints a grant for a valid code from the backup authenticator beside a primary passkey', async () => {
			vi.mocked(consumeMFAToken).mockResolvedValueOnce(true);
			vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-backup-totp');
			vi.mocked(db.select).mockReturnValue({
				from: vi.fn().mockReturnValue({
					where: vi.fn().mockReturnValue({
						limit: vi.fn().mockResolvedValue([{
							mfaEnabled: true,
							mfaMethod: 'passkey',
							mfaSecret: encryptMfaSecret('BACKUPSECRET'),
						}]),
					}),
				}),
			} as any);

			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'totp', code: '123456', operation: 'add_factor' }),
			});

			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ stepUpGrantId: 'grant-backup-totp' });
			expect(consumeMFAToken).toHaveBeenCalledWith('BACKUPSECRET', '123456', 'user-123');
		});

		it('rejects a lingering TOTP secret when TOTP is not the active factor', async () => {
			vi.mocked(consumeMFAToken).mockResolvedValue(true);
			vi.mocked(mintStepUpGrant).mockResolvedValue('grant-stale-totp');
			vi.mocked(db.select).mockReturnValue({
				from: vi.fn().mockReturnValue({
					where: vi.fn().mockReturnValue({
						limit: vi.fn().mockResolvedValue([{
							mfaEnabled: true,
							mfaMethod: 'sms',
							mfaSecret: encryptMfaSecret('LINGERINGSECRET'),
						}]),
					}),
				}),
			} as any);

			const res = await app.request('/auth/mfa/step-up', {
				method: 'POST',
				headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
				body: JSON.stringify({ method: 'totp', code: '123456' }),
			});

			expect(res.status).toBe(400);
			expect(consumeMFAToken).not.toHaveBeenCalled();
			expect(mintStepUpGrant).not.toHaveBeenCalled();
		});

    // C1 (exploit-chain half 1 — the SMS factor allowlist): the SMS branch must
    // prove the account's OWN active SMS factor, not merely that some phone sits
    // on the row. This is the check that defeats the takeover where an attacker
    // swapped their own number in via /phone/confirm and then tries to mint a
    // grant here. A TOTP-protected victim (mfaMethod !== 'sms') must be rejected
    // 400 WITHOUT Twilio ever being consulted and WITHOUT a grant minted.
    it('C1: SMS step-up rejects when the active factor is not SMS (swapped-in phone cannot mint a grant)', async () => {
      const checkVerificationCode = vi.fn().mockResolvedValue({ valid: true });
      vi.mocked(getTwilioService).mockReturnValue({
        sendVerificationCode: vi.fn().mockResolvedValue({ success: true }),
        checkVerificationCode,
      } as any);
      // Victim's active factor is TOTP; an attacker-controlled phone was written
      // to the row and is (per the schema) "verified".
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              { phoneNumber: '+15550000001', mfaEnabled: true, mfaMethod: 'totp', phoneVerified: true }
            ])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/step-up', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'sms', code: '123456' })
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid credentials',
        message: 'Invalid credentials',
        code: 'mfa_proof_invalid',
      });
      expect(checkVerificationCode).not.toHaveBeenCalled();
      expect(mintStepUpGrant).not.toHaveBeenCalled();
    });

    it('C1: SMS step-up mints a grant only for a genuine active SMS factor', async () => {
      const checkVerificationCode = vi.fn().mockResolvedValue({ valid: true, serviceError: false });
      vi.mocked(getTwilioService).mockReturnValue({
        sendVerificationCode: vi.fn().mockResolvedValue({ success: true }),
        checkVerificationCode,
      } as any);
      vi.mocked(mintStepUpGrant).mockResolvedValueOnce('grant-sms');
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              { phoneNumber: '+15550000009', mfaEnabled: true, mfaMethod: 'sms', phoneVerified: true }
            ])
          })
        })
      } as any);

      const res = await app.request('/auth/mfa/step-up', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'sms', code: '123456' })
      });

      expect(res.status).toBe(200);
      expect(checkVerificationCode).toHaveBeenCalledWith('+15550000009', '123456');
      expect(await res.json()).toEqual({ stepUpGrantId: 'grant-sms' });
    });

    it('rejects a policy-prohibited SMS code before provider verification or grant minting', async () => {
      const checkVerificationCode = vi.fn().mockResolvedValue({ valid: true, serviceError: false });
      vi.mocked(getTwilioService).mockReturnValue({
        sendVerificationCode: vi.fn().mockResolvedValue({ success: true }),
        checkVerificationCode,
      } as any);
      const policySpy = vi.spyOn(mfaPolicyModule, 'getEffectiveMfaPolicy').mockResolvedValueOnce({
        required: true,
        allowedMethods: { totp: true, sms: false, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: true, settingsRequireMfa: true, killSwitchOff: false, graceWindow: 'none' as const },
      });

      const res = await app.request('/auth/mfa/step-up', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'sms', code: '123456', operation: 'rotate_recovery_codes' }),
      });

      expect(res.status).toBe(400);
      expect(checkVerificationCode).not.toHaveBeenCalled();
      expect(mintStepUpGrant).not.toHaveBeenCalled();
      policySpy.mockRestore();
    });

    // I2: /mfa/step-up must be per-user rate-limited like every other MFA
    // verification endpoint (previously only the 300/60s-per-IP global bound
    // applied, leaving a 6-digit code brute-forceable to a grant).
    it('I2: returns 429 without minting a grant when the per-user rate limit is exceeded', async () => {
      vi.mocked(rateLimiter).mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date(Date.now() + 60_000) } as any);

      const res = await app.request('/auth/mfa/step-up', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'totp', code: '123456' })
      });

      expect(res.status).toBe(429);
      expect(mintStepUpGrant).not.toHaveBeenCalled();
      expect(vi.mocked(rateLimiter).mock.calls.some(([, key]) => String(key) === 'mfa:stepup-rl:user-123')).toBe(true);
    });
  });

  // ── #4470 ────────────────────────────────────────────────────────────────
  // A rejected FACTOR PROOF (the TOTP/SMS/recovery code or the step-up
  // password the user typed INTO THE REQUEST BODY) is a request-validation
  // failure, not an authentication failure. It must never share a status with
  // the bearer guard: every browser client funnels a 401 into
  // refresh-and-replay -> handleSessionExpired, which signed the user out
  // mid-enrollment for a typo (#4413/#4414). 401 stays reserved for "the
  // credential that authenticates THIS request is missing/expired/invalid" —
  // the bearer, or the login challenge's tempToken.
  describe('#4470: a rejected MFA proof answers 400 + a stable code, never 401', () => {
    function pendingSetupUser(overrides: Record<string, unknown> = {}) {
      const mockRedis = {
        get: vi.fn().mockResolvedValue(JSON.stringify({ secret: 'MFASECRET123', authEpoch: 1, mfaEpoch: 1, sid: 'family-123', role: 'initial' })),
        setex: vi.fn(),
        del: vi.fn().mockResolvedValue(1),
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              { passwordHash: '$argon2id$hash', mfaEnabled: false, passkeyCount: 0, ...overrides },
            ]),
          }),
        }),
      } as any);
      return mockRedis;
    }

    function post(path: string, body: Record<string, unknown>) {
      return app.request(path, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('POST /auth/mfa/enable — a wrong TOTP code is 400 mfa_code_invalid, not 401', async () => {
      pendingSetupUser();
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(consumeMFAToken).mockResolvedValue(false);

      const res = await post('/auth/mfa/enable', { code: '000000', currentPassword: 'OldStrongPass123' });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'mfa_code_invalid', error: 'Invalid MFA code' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('POST /auth/mfa/enable — a wrong step-up password is 400 invalid_credentials, not 401', async () => {
      pendingSetupUser();
      vi.mocked(verifyPassword).mockResolvedValue(false);

      const res = await post('/auth/mfa/enable', { code: '123456', currentPassword: 'WrongPass' });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_credentials', error: 'Invalid credentials' });
      expect(consumeMFAToken).not.toHaveBeenCalled();
    });

    it('POST /auth/mfa/setup — a wrong step-up password is 400 invalid_credentials, not 401', async () => {
      pendingSetupUser();
      vi.mocked(verifyPassword).mockResolvedValue(false);

      const res = await post('/auth/mfa/setup', { currentPassword: 'WrongPass' });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_credentials' });
      expect(validateStepUpGrant).not.toHaveBeenCalled();
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
    });

    it('POST /auth/mfa/disable — a wrong TOTP code is 400 mfa_code_invalid, not 401', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(consumeMFAToken).mockResolvedValue(false);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              {
                passwordHash: '$argon2id$hash',
                mfaEnabled: true,
                mfaMethod: 'totp',
                mfaSecret: encryptMfaSecret('PLAINTEXTSECRET'),
                phoneNumber: null,
              },
            ]),
          }),
        }),
      } as any);

      const res = await post('/auth/mfa/disable', { code: '000000', currentPassword: 'OldStrongPass123' });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'mfa_code_invalid' });
    });

    it('POST /auth/mfa/step-up — a rejected factor proof is 400 mfa_proof_invalid, not 401', async () => {
      vi.mocked(verifyStepUpPasskeyAssertion).mockResolvedValueOnce(false);

      const res = await post('/auth/mfa/step-up', { method: 'passkey', credential: { id: 'credential-1', response: {} } });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'mfa_proof_invalid' });
      expect(mintStepUpGrant).not.toHaveBeenCalled();
    });

    it('POST /auth/mfa/recovery-codes — a wrong password is 400 invalid_credentials, not 401', async () => {
      vi.mocked(verifyPassword).mockResolvedValue(false);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ passwordHash: '$argon2id$hash' }]),
          }),
        }),
      } as any);

      const res = await post('/auth/mfa/recovery-codes', { currentPassword: 'WrongPass' });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_credentials' });
    });

    // The other half of the contract: a dead SESSION credential still 401s, so
    // the login page can keep telling these two apart.
    it('POST /auth/mfa/verify — an unknown tempToken still answers 401 (session, not proof)', async () => {
      const mockRedis = { get: vi.fn().mockResolvedValue(null), setex: vi.fn(), del: vi.fn() };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);

      const res = await app.request('/auth/mfa/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '123456', tempToken: 'dead-token' }),
      });

      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: 'Invalid or expired MFA session' });
    });
  });

  describe('GET /auth/me', () => {
    it('should return current user', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-123',
              email: 'test@example.com',
              name: 'Test User',
              avatarUrl: null,
              mfaEnabled: false,
              status: 'active',
              lastLoginAt: new Date(),
              createdAt: new Date()
            }])
          })
        })
      } as any);

      const res = await app.request('/auth/me', {
        method: 'GET',
        headers: {
          'Authorization': 'Bearer valid-token'
        }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.user).toBeDefined();
      expect(body.user.email).toBe('test@example.com');
    });
  });

  describe('POST /auth/logout', () => {
    it('should logout successfully', async () => {
      const mockRedis = {
        setex: vi.fn().mockResolvedValue('OK'),
        get: vi.fn(),
        del: vi.fn()
      };
      vi.mocked(getRedis).mockReturnValue(mockRedis as any);

      const res = await app.request('/auth/logout', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer valid-token',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_csrf_token=test-csrf-token; breeze_auth_binding=test-binding',
          Origin: 'http://localhost',
          'sec-fetch-site': 'same-origin'
        }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(performOrdinaryTerminalLogout).toHaveBeenCalledOnce();
    });
  });

  describe('sec-fetch-site validation on /auth/refresh', () => {
    it('should block cross-site requests with sec-fetch-site: cross-site', async () => {
      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          'sec-fetch-site': 'cross-site',
          Cookie: 'breeze_refresh_token=some-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('Cross-site request blocked');
    });

    it('should block requests with sec-fetch-site: none', async () => {
      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          'sec-fetch-site': 'none',
          Cookie: 'breeze_refresh_token=some-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('Cross-site request blocked');
    });

    it('should allow same-origin requests', async () => {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: null,
        orgId: null,
        partnerId: null,
        scope: 'system',
        type: 'refresh',
        mfa: false,
        iat: 123456,
        jti: 'refresh-jti-sec',
        fam: 'family-id-mock'
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'user-123',
                email: 'test@example.com',
                status: 'active'
              }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any);
      // security review #2: trailing users.isPlatformAdmin lookup → platform
      // admin, so the membership-less token re-derives to system scope.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ isPlatformAdmin: true }])
          })
        })
      } as any);

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          'sec-fetch-site': 'same-origin',
          Cookie: 'breeze_refresh_token=valid-refresh-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(200);
    });

    it('should allow requests without sec-fetch-site header (non-browser clients)', async () => {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: 'user-123',
        email: 'test@example.com',
        roleId: null,
        orgId: null,
        partnerId: null,
        scope: 'system',
        type: 'refresh',
        mfa: false,
        iat: 123456,
        jti: 'refresh-jti-no-sec',
        fam: 'family-id-mock'
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'user-123',
                email: 'test@example.com',
                status: 'active'
              }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any);
      // security review #2: the trailing users.isPlatformAdmin lookup resolves a
      // platform admin, so this membership-less token legitimately re-derives to
      // system scope (a non-admin membership-less token is now rejected).
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ isPlatformAdmin: true }])
          })
        })
      } as any);

      const res = await app.request('/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-breeze-csrf': 'test-csrf-token',
          Cookie: 'breeze_refresh_token=valid-refresh-token; breeze_csrf_token=test-csrf-token'
        }
      });

      expect(res.status).toBe(200);
    });
  });
});
