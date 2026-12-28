import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { createHash } from 'node:crypto';

// Task 7: `db.transaction` runs its callback with `db` itself as `tx` — the
// factor-mutating routes fold their write into
// `invalidateMfaAssuranceAfterFactorChange`'s `mutate(tx)`, and `tx.update`
// needs the same mock behaviour as the top-level `db.update` this suite
// already asserts against. The epoch-bump's own
// `tx.update(users)...returning(...)` gets a valid row by default so
// `advanceUserEpochs` doesn't throw "user not found" in tests that don't care
// about the epoch value.
vi.mock('../../db', () => {
  const dbMock: any = {
    select: vi.fn(),
    update: vi.fn(() => ({
      set: vi.fn(() => {
        const whereResult: any = Promise.resolve();
        whereResult.returning = vi.fn(() =>
          Promise.resolve([{ authEpoch: 1, mfaEpoch: 2, emailEpoch: 1, passwordResetEpoch: 1 }])
        );
        return {
          where: vi.fn(() => whereResult)
        };
      })
    })),
  };
  dbMock.transaction = vi.fn((fn: (tx: unknown) => Promise<unknown>) => fn(dbMock));
  return {
    db: dbMock,
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});

// Keep advanceUserEpochs/revokeAllRefreshFamilies REAL; only
// runPostCommitCleanup (Redis/permission-cache/OAuth fan-out) is mocked.
vi.mock('../../services/authLifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/authLifecycle')>();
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
vi.mock('../../services/remoteSessionTeardown', () => ({
  TEARDOWN_FAILED: -1,
  terminateUserRemoteSessions: vi.fn().mockResolvedValue(0),
}));

vi.mock('../../db/schema', () => ({
  users: {
    id: 'users.id',
    phoneNumber: 'users.phoneNumber',
    phoneVerified: 'users.phoneVerified',
    mfaEnabled: 'users.mfaEnabled',
    mfaMethod: 'users.mfaMethod',
    mfaSecret: 'users.mfaSecret',
    mfaRecoveryCodes: 'users.mfaRecoveryCodes',
  },
  organizations: {
    id: 'organizations.id',
    settings: 'organizations.settings',
  },
}));

vi.mock('../../services', () => ({
  generateRecoveryCodes: vi.fn(() => ['CODE-1', 'CODE-2']),
  rateLimiter: vi.fn(async () => ({ allowed: true, resetAt: new Date(Date.now() + 60_000) })),
  getRedis: vi.fn(() => ({})),
  getUserEpochs: vi.fn(async () => ({ authEpoch: 1, mfaEpoch: 1 })),
  smsPhoneVerifyLimiter: { limit: 5, windowSeconds: 300 },
  smsPhoneVerifyUserLimiter: { limit: 5, windowSeconds: 300 },
  smsLoginSendLimiter: { limit: 5, windowSeconds: 300 },
  smsLoginGlobalLimiter: { limit: 100, windowSeconds: 300 },
  phoneConfirmLimiter: { limit: 5, windowSeconds: 300 },
  beginAuthIssuance: vi.fn(async () => ({ transitionId: 'transition-1', generation: 1 })),
  cancelAuthIssuance: vi.fn(async () => undefined),
  bindIssuedUserSession: vi.fn(async () => undefined),
  completeMfaFactorReplacement: vi.fn(async () => ({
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
    },
    mfaEpoch: 2,
    cleanup: { redisOk: true, permissionCacheOk: true, oauthOk: true, remoteSessionsTerminated: 0 },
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
  AuthBindingRotationRequiredError: class AuthBindingRotationRequiredError extends Error {
    constructor(readonly replacement: unknown) { super('rotation required'); }
  },
  AuthBindingUnavailableError: class AuthBindingUnavailableError extends Error {},
  AuthIssuanceConflictError: class AuthIssuanceConflictError extends Error {},
  AuthIssuanceCapabilityError: class AuthIssuanceCapabilityError extends Error {},
}));

vi.mock('../../services/sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('../../services/twilio', () => ({
  getTwilioService: vi.fn(() => ({
    sendVerificationCode: vi.fn(),
    checkVerificationCode: vi.fn(),
  })),
}));

// The boundary under test: phone.ts must consult the resolver for the
// canonical allowedMethods.sms flag rather than reading the dead
// `security.allowedMfaMethods` key directly off the org row.
vi.mock('../../services/mfaPolicy', () => ({
  getEffectiveMfaPolicy: vi.fn(),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: () => unknown) => {
    c.set('auth', {
      scope: 'organization',
      partnerId: null,
      orgId: 'org-1',
      user: { id: 'user-1', email: 'user@example.test', name: 'Sample User' },
      token: { sid: 'family-1', aep: 1, mep: 1 },
    });
    return next();
  }),
}));

vi.mock('./helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers')>()),
  mfaDisabledResponse: vi.fn((c: any) => c.json({ error: 'Not Found' }, 404)),
  hashRecoveryCodes: vi.fn((codes: string[]) => codes.map((code) => `hashed-${code}`)),
  resolveUserAuditOrgId: vi.fn(async () => 'org-1'),
  writeAuthAudit: vi.fn(),
  requireCurrentPasswordStepUp: vi.fn(async () => null),
  // SR2-20: default = "not already protected" (initial enrollment), matching
  // this suite's default account state. Individual tests override via
  // mockResolvedValueOnce to exercise the already-protected gate.
  enforceExistingFactorStepUp: vi.fn(async () => null),
  resolveCurrentUserTokenContext: vi.fn(async () => ({
    scope: 'organization', roleId: 'role-1', orgId: 'org-1', partnerId: null,
  })),
  auditUserLoginFailure: vi.fn(async () => undefined),
}));

import { phoneRoutes } from './phone';
import { db } from '../../db';
import { getEffectiveMfaPolicy } from '../../services/mfaPolicy';
import { getTwilioService } from '../../services/twilio';
import { writeAuthAudit, enforceExistingFactorStepUp } from './helpers';
import { authMiddleware } from '../../middleware/auth';
import {
  bindIssuedUserSession,
  completeInitialMfaEnrollment,
  completeMfaFactorReplacement,
  getRedis,
  getUserEpochs,
  rateLimiter,
} from '../../services';

function selectChain(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows),
      }),
    }),
  };
}

describe('phone routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRedis).mockReturnValue({
      get: vi.fn().mockResolvedValue(JSON.stringify({
        phoneDigest: createHash('sha256').update('+15555550100').digest('hex'), authEpoch: 1, mfaEpoch: 1,
      })),
      set: vi.fn().mockResolvedValue('OK'),
    } as any);
    app = new Hono();
    app.route('/auth', phoneRoutes);
  });

  describe('POST /auth/mfa/step-up/sms/send', () => {
    it('sends only to the authenticated user active SMS factor under allowed policy', async () => {
      vi.mocked(db.select).mockReturnValue(selectChain([{
        mfaEnabled: true,
        mfaMethod: 'sms',
        phoneVerified: true,
        phoneNumber: '+15555550100',
      }]) as any);
      vi.mocked(getEffectiveMfaPolicy).mockResolvedValue({
        required: true,
        allowedMethods: { totp: true, sms: true, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: true, settingsRequireMfa: true, killSwitchOff: false, graceWindow: 'none' as const },
      });
      const sendVerificationCode = vi.fn().mockResolvedValue({ success: true });
      vi.mocked(getTwilioService).mockReturnValue({
        sendVerificationCode,
        checkVerificationCode: vi.fn(),
      } as any);

      const res = await app.request('/auth/mfa/step-up/sms/send', { method: 'POST' });

      expect(res.status).toBe(200);
      expect(sendVerificationCode).toHaveBeenCalledWith('+15555550100');
      expect(rateLimiter).toHaveBeenNthCalledWith(1, expect.anything(), 'sms:stepup-send:user-1', 5, 300);
      expect(rateLimiter).toHaveBeenNthCalledWith(2, expect.anything(), 'sms:stepup-global:+15555550100', 100, 300);
      expect(writeAuthAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'auth.mfa.stepup.sms.sent',
        userId: 'user-1',
      }));
    });

    it('fails closed without sending when the live factor is not SMS', async () => {
      vi.mocked(db.select).mockReturnValue(selectChain([{
        mfaEnabled: true,
        mfaMethod: 'totp',
        phoneVerified: true,
        phoneNumber: '+15555550100',
      }]) as any);
      vi.mocked(getEffectiveMfaPolicy).mockResolvedValue({
        required: true,
        allowedMethods: { totp: true, sms: true, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: true, settingsRequireMfa: true, killSwitchOff: false, graceWindow: 'none' as const },
      });
      const sendVerificationCode = vi.fn();
      vi.mocked(getTwilioService).mockReturnValue({ sendVerificationCode } as any);

      const res = await app.request('/auth/mfa/step-up/sms/send', { method: 'POST' });

      expect(res.status).toBe(400);
      expect(sendVerificationCode).not.toHaveBeenCalled();
      expect(rateLimiter).not.toHaveBeenCalled();
    });

    it('fails closed without provider delivery when Redis is unavailable', async () => {
      vi.mocked(getRedis).mockReturnValueOnce(null);
      const sendVerificationCode = vi.fn();
      vi.mocked(getTwilioService).mockReturnValue({ sendVerificationCode } as any);

      const res = await app.request('/auth/mfa/step-up/sms/send', { method: 'POST' });

      expect(res.status).toBe(503);
      expect(db.select).not.toHaveBeenCalled();
      expect(sendVerificationCode).not.toHaveBeenCalled();
    });
  });

  describe('POST /auth/mfa/sms/enable', () => {
    function mockVerifiedUnenrolledUser() {
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ phoneNumber: '+15555550100', phoneVerified: true, mfaEnabled: false }]) as any
      );
    }

    it('rejects with 403 when the resolved policy disallows SMS', async () => {
      mockVerifiedUnenrolledUser();
      vi.mocked(getEffectiveMfaPolicy).mockResolvedValue({
        required: false,
        allowedMethods: { totp: true, sms: false, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const },
      });

      const res = await app.request('/auth/mfa/sms/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'correct-password' }),
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toBe('Your organization does not allow SMS MFA');
      // Mirrors enforceTotpEnrollmentPolicy's convention (routes/auth/mfa.ts):
      // enrollment is a tenant-disableable-method control gate, so an
      // unreadable settings read must fail closed on both axes, not silently
      // fall through to "allowed".
      expect(getEffectiveMfaPolicy).toHaveBeenCalledWith({
        scope: 'organization',
        userId: 'user-1',
        orgId: 'org-1',
        partnerId: null,
      }, { failClosed: true, failClosedMethods: true });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('allows enabling SMS MFA when the resolved policy permits it', async () => {
      mockVerifiedUnenrolledUser();
      vi.mocked(getEffectiveMfaPolicy).mockResolvedValue({
        required: false,
        allowedMethods: { totp: true, sms: true, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const },
      });

      const res = await app.request('/auth/mfa/sms/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'correct-password' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(completeInitialMfaEnrollment).toHaveBeenCalledOnce();
      // The factor this call installs is what assures the replacement session,
      // so its source is 'factor' (spec D6) — the enrollment primitive rejects
      // any other source.
      const enrollInput = vi.mocked(completeInitialMfaEnrollment).mock.calls[0]?.[0] as any;
      expect(enrollInput.identity).toMatchObject({ mfa: true, mfaSrc: 'factor' });
    });

    // SR2-20: adding SMS as a NEW factor on an ALREADY-PROTECTED account
    // additionally requires a fresh existing-factor step-up grant.
    it('rejects with 403 when the account is already protected and no step-up grant is presented', async () => {
      mockVerifiedUnenrolledUser();
      vi.mocked(getEffectiveMfaPolicy).mockResolvedValue({
        required: false,
        allowedMethods: { totp: true, sms: true, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const },
      });
      vi.mocked(enforceExistingFactorStepUp).mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'existing_factor_step_up_required', stepUpUrl: '/auth/mfa/step-up' }), {
          status: 403,
        }) as any
      );

      const res = await app.request('/auth/mfa/sms/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'correct-password' }),
      });

      expect(res.status).toBe(403);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('allows enabling SMS MFA on an already-protected account when a valid step-up grant is presented', async () => {
      mockVerifiedUnenrolledUser();
      vi.mocked(getEffectiveMfaPolicy).mockResolvedValue({
        required: false,
        allowedMethods: { totp: true, sms: true, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const },
      });
      vi.mocked(enforceExistingFactorStepUp).mockResolvedValueOnce(null);

      const res = await app.request('/auth/mfa/sms/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: 'grant-1' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      // PR3 carry-forward: two-phase. Non-consuming validate at the gate, then
      // the single-use consume immediately before the terminal factor write.
      expect(enforceExistingFactorStepUp).toHaveBeenCalledTimes(2);
      expect(enforceExistingFactorStepUp).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.anything(),
        'grant-1',
        { consume: false }
      );
      expect(enforceExistingFactorStepUp).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.anything(),
        'grant-1',
        { consume: true }
      );
    });

    // PR3 carry-forward: a benign 400 (phone never verified) must NOT burn the
    // user's single-use grant — the consume only happens at the factor write.
    it('does NOT consume the step-up grant when the request fails a precondition (unverified phone)', async () => {
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ phoneNumber: null, phoneVerified: false, mfaEnabled: false }]) as any
      );

      const res = await app.request('/auth/mfa/sms/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: 'grant-1' }),
      });

      expect(res.status).toBe(400);
      expect(enforceExistingFactorStepUp).toHaveBeenCalledTimes(1);
      expect(enforceExistingFactorStepUp).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'grant-1',
        { consume: false }
      );
      expect(db.update).not.toHaveBeenCalled();
    });

    it('does NOT consume the step-up grant when the effective policy disallows SMS', async () => {
      mockVerifiedUnenrolledUser();
      vi.mocked(getEffectiveMfaPolicy).mockResolvedValue({
        required: false,
        allowedMethods: { totp: true, sms: false, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const },
      });

      const res = await app.request('/auth/mfa/sms/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'correct-password', stepUpGrantId: 'grant-1' }),
      });

      expect(res.status).toBe(403);
      expect(enforceExistingFactorStepUp).toHaveBeenCalledTimes(1);
      expect(enforceExistingFactorStepUp).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'grant-1',
        { consume: false }
      );
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  describe('POST /auth/mfa/sms/send', () => {
    const pending = (overrides: Record<string, unknown> = {}) => JSON.stringify({
      userId: 'user-1',
      mfaMethod: 'totp',
      passkeyAvailable: false,
      recoveryAvailable: true,
      authEpoch: 1,
      mfaEpoch: 1,
      transitionId: 'transition-1',
      browserGeneration: 1,
      statusExpectation: 'active',
      allowedMethods: { totp: true, sms: true, passkey: false },
      expiresAt: Date.now() + 300_000,
      ...overrides,
    });

    const user = {
      id: 'user-1',
      email: 'user@example.test',
      name: 'Sample User',
      status: 'active',
      mfaEnabled: true,
      mfaMethod: 'sms',
      phoneNumber: '+15555550100',
    };

    function arrange(raw: string | null, liveUser: Record<string, unknown> = user) {
      const redis = {
        get: vi.fn().mockResolvedValue(raw),
        del: vi.fn().mockResolvedValue(1),
      };
      const sendVerificationCode = vi.fn().mockResolvedValue({ success: true });
      vi.mocked(getRedis).mockReturnValue(redis as any);
      vi.mocked(getUserEpochs).mockResolvedValue({ authEpoch: 1, mfaEpoch: 1 });
      vi.mocked(rateLimiter).mockResolvedValue({
        allowed: true,
        remaining: 4,
        resetAt: new Date(Date.now() + 60_000),
      } as any);
      vi.mocked(getEffectiveMfaPolicy).mockResolvedValue({
        required: false,
        allowedMethods: { totp: true, sms: true, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: false, graceWindow: 'none' as const },
      });
      vi.mocked(db.select).mockReturnValue(selectChain([liveUser]) as any);
      vi.mocked(getTwilioService).mockReturnValue({
        sendVerificationCode,
        checkVerificationCode: vi.fn(),
      } as any);
      return { redis, sendVerificationCode };
    }

    async function send() {
      return app.request('/auth/mfa/sms/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tempToken: 'temp-token' }),
      });
    }

    it('sends for an SMS-enrolled account when a TOTP-primary challenge authorizes switching to SMS', async () => {
      const { sendVerificationCode } = arrange(pending());

      const res = await send();

      expect(res.status).toBe(200);
      expect(sendVerificationCode).toHaveBeenCalledWith('+15555550100');
    });

    it('rejects malformed pending data before looking up or sending to a phone', async () => {
      const { sendVerificationCode } = arrange(JSON.stringify({ userId: 'user-1' }));

      const res = await send();

      expect(res.status).toBe(401);
      expect(db.select).not.toHaveBeenCalled();
      expect(sendVerificationCode).not.toHaveBeenCalled();
    });

    it('rejects an SMS method the pending challenge did not authorize without consuming the challenge', async () => {
      const { redis, sendVerificationCode } = arrange(pending({
        allowedMethods: { totp: true, sms: false, passkey: false },
      }));

      const res = await send();

      expect(res.status).toBe(400);
      expect(redis.del).not.toHaveBeenCalled();
      expect(sendVerificationCode).not.toHaveBeenCalled();
    });

    it('consumes an epoch-drifted pending challenge before any SMS is sent', async () => {
      const { redis, sendVerificationCode } = arrange(pending());
      vi.mocked(getUserEpochs).mockResolvedValue({ authEpoch: 1, mfaEpoch: 2 });

      const res = await send();

      expect(res.status).toBe(401);
      expect(redis.del).toHaveBeenCalledWith('mfa:pending:temp-token');
      expect(sendVerificationCode).not.toHaveBeenCalled();
    });

    it('consumes the challenge when live policy no longer permits SMS', async () => {
      const { redis, sendVerificationCode } = arrange(pending());
      vi.mocked(getEffectiveMfaPolicy).mockResolvedValue({
        required: false,
        allowedMethods: { totp: true, sms: false, passkey: true },
        idpStepUpAllowed: false,
        pendingEnrollment: null,
        source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: false, graceWindow: 'none' as const },
      });

      const res = await send();

      expect(res.status).toBe(400);
      expect(redis.del).toHaveBeenCalledWith('mfa:pending:temp-token');
      expect(sendVerificationCode).not.toHaveBeenCalled();
    });
  });

  describe('POST /auth/phone/confirm', () => {
    // Task 7 regression guard (SR2-19): invalidation is REPLACEMENT-ONLY.
    // It must fire when the caller already has an ACTIVE SMS factor
    // (mfaEnabled && mfaMethod === 'sms'), and must NOT fire during initial
    // SMS enrollment (no active SMS factor yet) — firing there would sign
    // the user out mid-enrollment before they ever reach /mfa/sms/enable.
    function mockCurrentFactorRow(row: { mfaEnabled: boolean; mfaMethod: string | null }) {
      vi.mocked(db.select).mockReturnValue(selectChain([row]) as any);
    }

    function mockValidCode() {
      vi.mocked(getTwilioService).mockReturnValue({
        sendVerificationCode: vi.fn(),
        checkVerificationCode: vi.fn().mockResolvedValue({ valid: true, serviceError: false }),
      } as any);
    }

    function confirmRequest() {
      return app.request('/auth/phone/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phoneNumber: '+15555550100',
          code: '123456',
          currentPassword: 'correct-password',
        }),
      });
    }

    // #5198: replacing the number behind a LIVE SMS factor must still revoke
    // every OTHER session, but must REPLACE the caller's rather than evict it.
    it('replaces the caller session (rather than evicting it) when replacing an already-active SMS factor', async () => {
      mockCurrentFactorRow({ mfaEnabled: true, mfaMethod: 'sms' });
      mockValidCode();

      const res = await confirmRequest();

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.message).toBe('Phone number verified');
      // The caller gets a working session back in the same response — the whole
      // point of the fix. Before it, the response carried no tokens and the
      // caller's next request 401'd on a stale `mep`.
      expect(body.sessionReplaced).toBe(true);
      expect(body.tokens?.accessToken).toBe('replacement-access-token');
      // The replacement is bound before it is handed back; an unbound refresh
      // JTI would die at its first refresh.
      expect(bindIssuedUserSession).toHaveBeenCalledOnce();

      // Routes through the session-replacement primitive, NOT the bare
      // epoch-bumping invalidation it used to use.
      expect(completeMfaFactorReplacement).toHaveBeenCalledOnce();
      const input = vi.mocked(completeMfaFactorReplacement).mock.calls[0]?.[0] as any;
      // Every OTHER session still dies: the primitive is the one that advances
      // mfa_epoch and revokes the families, under the live-factor precondition.
      expect(input.revokeReason).toBe('phone-replacement');
      expect(input.expectedAuthEpoch).toBe(1);
      expect(input.expectedMfaEpoch).toBe(1);
      // Assurance is carried forward, never elevated: this caller's token
      // carried no `mfa` claim, so neither may the replacement.
      expect(input.identity.mfa).toBe(false);
      // Not assured ⇒ no assurance source either.
      expect(input.identity.mfaSrc).toBeUndefined();
      // SR-001: binding comes from the signed `mdid` claim (absent here), never
      // the request header.
      expect(input.identity.mobileDeviceId).toBeUndefined();
      // A replacement rotates NO recovery codes — the account's set stays valid.
      expect(input).not.toHaveProperty('recoveryCodes');

      expect(writeAuthAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'auth.phone.verify.confirmed',
          details: expect.objectContaining({ smsFactorReplacement: true, sessionInstalled: true }),
        })
      );
    });

    // SR-001: the header must not be able to re-bind a session on a re-mint.
    it('takes the replacement device binding from the signed mdid claim, not the request header', async () => {
      mockCurrentFactorRow({ mfaEnabled: true, mfaMethod: 'sms' });
      mockValidCode();
      vi.mocked(authMiddleware).mockImplementationOnce(((c: any, next: () => unknown) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: null,
          orgId: 'org-1',
          user: { id: 'user-1', email: 'user@example.test', name: 'Sample User' },
          token: { sid: 'family-1', aep: 1, mep: 1, mfa: true, mfa_src: 'idp', mdid: 'signed-device' },
        });
        return next();
      }) as never);

      const res = await app.request('/auth/phone/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-breeze-mobile-device-id': 'forged-device' },
        body: JSON.stringify({
          phoneNumber: '+15555550100',
          code: '123456',
          currentPassword: 'correct-password',
        }),
      });

      expect(res.status).toBe(200);
      const input = vi.mocked(completeMfaFactorReplacement).mock.calls[0]?.[0] as any;
      expect(input.identity.mobileDeviceId).toBe('signed-device');
      expect(input.identity.mfa).toBe(true);
      // The assurance SOURCE is carried forward from the signed claim just
      // like the binding — a replacement never recomputes or upgrades it.
      expect(input.identity.mfaSrc).toBe('idp');
    });

    // The write is already committed and every other session is already gone;
    // a failed post-commit install must not become a retryable error, and the
    // unusable tokens must be withheld.
    it('withholds tokens (but still reports success) when the post-commit session install fails', async () => {
      mockCurrentFactorRow({ mfaEnabled: true, mfaMethod: 'sms' });
      mockValidCode();
      vi.mocked(bindIssuedUserSession).mockRejectedValueOnce(new Error('redis down'));

      const res = await confirmRequest();

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      // The client is still told its old session is gone, so it can prompt a
      // re-login instead of discovering it as a stray 401 later.
      expect(body.sessionReplaced).toBe(true);
      expect(body.tokens).toBeUndefined();
      expect(writeAuthAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          details: expect.objectContaining({ sessionInstalled: false }),
        })
      );
    });

    // A refusal at the ADMISSION gate happens before any capability exists —
    // cancelling one we never obtained would be a bug of its own.
    it('answers 409 without cancelling a capability it never obtained', async () => {
      mockCurrentFactorRow({ mfaEnabled: true, mfaMethod: 'sms' });
      mockValidCode();
      const services = await import('../../services');
      vi.mocked(services.beginAuthIssuance).mockRejectedValueOnce(new (services as any).AuthIssuanceConflictError());

      const res = await confirmRequest();

      expect(res.status).toBe(409);
      expect(services.cancelAuthIssuance).not.toHaveBeenCalled();
      expect(completeMfaFactorReplacement).not.toHaveBeenCalled();
    });

    it.each([
      ['AuthIssuanceConflictError', 409],
      ['AuthBindingRotationRequiredError', 428],
    ] as const)('answers %s from the auth-issuance admission path with %i', async (errorName, status) => {
      mockCurrentFactorRow({ mfaEnabled: true, mfaMethod: 'sms' });
      mockValidCode();
      const services = await import('../../services');
      const ErrorClass = (services as any)[errorName];
      vi.mocked(completeMfaFactorReplacement).mockRejectedValueOnce(new ErrorClass({}));

      const res = await confirmRequest();

      expect(res.status).toBe(status);
      // The capability is released rather than leaked when the write is refused.
      expect(services.cancelAuthIssuance).toHaveBeenCalledOnce();
    });

    it('does NOT invalidate MFA assurance during initial SMS enrollment (no active SMS factor)', async () => {
      mockCurrentFactorRow({ mfaEnabled: false, mfaMethod: null });
      mockValidCode();

      const res = await confirmRequest();

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.message).toBe('Phone number verified');

      // Must NOT route through the session-replacement primitive — that would
      // sign the user out mid-enrollment before /mfa/sms/enable ever runs.
      expect(completeMfaFactorReplacement).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(db.update).toHaveBeenCalled();
      // Nothing was revoked, so there is no replacement to report or adopt.
      expect(body.sessionReplaced).toBeUndefined();
      expect(body.tokens).toBeUndefined();

      expect(writeAuthAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'auth.phone.verify.confirmed',
          details: expect.not.objectContaining({ smsFactorReplacement: true }),
        })
      );
    });

    // The initial-verification branch has its own epoch guard: the conditional
    // UPDATE matches nothing once the session's epochs move underneath it, and
    // that must surface as 409, not a silent success.
    it('answers 409 on the initial-verification branch when the epoch guard matches no row', async () => {
      mockCurrentFactorRow({ mfaEnabled: false, mfaMethod: null });
      mockValidCode();
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn(async () => []) })) })),
      } as any);

      const res = await confirmRequest();

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toBe('Authentication state changed. Please sign in again.');
      expect(completeMfaFactorReplacement).not.toHaveBeenCalled();
      expect(writeAuthAudit).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'auth.phone.verify.confirmed' }),
      );
    });

    // C1 (exploit-chain half 2 — the /phone/confirm step-up gate). Before this
    // fix, /phone/confirm swapped the phone behind a PASSWORD ONLY, letting a
    // stolen-token + phished-password attacker plant their own number (which
    // then satisfied the SMS step-up). It must now consume an existing-factor
    // grant for an already-protected account, and block the phone write when
    // no valid grant is presented.
    it('C1: rejects a phone swap on an already-protected account when no step-up grant is presented — phone never written', async () => {
      // Gate denies (no grant on a protected account).
      vi.mocked(enforceExistingFactorStepUp).mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'existing_factor_step_up_required', stepUpUrl: '/auth/mfa/step-up' }), {
          status: 403,
        }) as any
      );
      // Twilio would approve if ever reached — proving the block is the gate,
      // not a bad code.
      const checkVerificationCode = vi.fn().mockResolvedValue({ valid: true, serviceError: false });
      vi.mocked(getTwilioService).mockReturnValue({
        sendVerificationCode: vi.fn(),
        checkVerificationCode,
      } as any);

      const res = await app.request('/auth/phone/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phoneNumber: '+15555550999', // attacker's number
          code: '123456',
          currentPassword: 'correct-password',
        }),
      });

      expect(res.status).toBe(403);
      // The gate must run BEFORE the code check and BEFORE any write. It is
      // non-consuming here (PR3 carry-forward) — a denied request has no grant
      // to burn anyway, and the consume happens only at the factor write.
      expect(checkVerificationCode).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(completeMfaFactorReplacement).not.toHaveBeenCalled();
      expect(enforceExistingFactorStepUp).toHaveBeenCalledTimes(1);
      expect(enforceExistingFactorStepUp).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        undefined,
        { consume: false }
      );
    });

    it('C1: allows a phone change on an already-protected account when a valid step-up grant is presented', async () => {
      vi.mocked(enforceExistingFactorStepUp).mockResolvedValueOnce(null);
      mockCurrentFactorRow({ mfaEnabled: true, mfaMethod: 'sms' });
      mockValidCode();

      const res = await app.request('/auth/phone/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phoneNumber: '+15555550100',
          code: '123456',
          currentPassword: 'correct-password',
          stepUpGrantId: 'grant-1',
        }),
      });

      expect(res.status).toBe(200);
      // Two-phase: validate at the gate, consume at the terminal phone write.
      expect(enforceExistingFactorStepUp).toHaveBeenCalledTimes(2);
      expect(enforceExistingFactorStepUp).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.anything(),
        'grant-1',
        { consume: false }
      );
      expect(enforceExistingFactorStepUp).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.anything(),
        'grant-1',
        { consume: true }
      );
    });

    // PR3 carry-forward: a fat-fingered SMS code must not burn the grant.
    it('does NOT consume the step-up grant when the SMS code is wrong (grant survives for a retry)', async () => {
      mockCurrentFactorRow({ mfaEnabled: true, mfaMethod: 'sms' });
      vi.mocked(getTwilioService).mockReturnValue({
        sendVerificationCode: vi.fn(),
        checkVerificationCode: vi.fn().mockResolvedValue({ valid: false, serviceError: false }),
      } as any);

      const res = await app.request('/auth/phone/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phoneNumber: '+15555550100',
          code: '000000',
          currentPassword: 'correct-password',
          stepUpGrantId: 'grant-1',
        }),
      });

      expect(res.status).toBe(400);
      // Only the non-consuming validate ran — the grant is still spendable.
      expect(enforceExistingFactorStepUp).toHaveBeenCalledTimes(1);
      expect(enforceExistingFactorStepUp).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'grant-1',
        { consume: false }
      );
      expect(db.update).not.toHaveBeenCalled();
      expect(completeMfaFactorReplacement).not.toHaveBeenCalled();
    });
  });
});
