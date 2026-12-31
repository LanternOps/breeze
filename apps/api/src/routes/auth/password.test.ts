import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';

const {
  sendPasswordResetMock,
  setexMock,
  getdelMock,
  getEligibilityMock,
  getEligibilityForUserMock,
  runPostCommitCleanupMock,
  recordFailedLoginMock,
  requestMailLinkMock,
  enqueueMailLinkMock,
  takeMailLinkMock,
  terminateUserRemoteSessionsMock,
} = vi.hoisted(() => ({
  sendPasswordResetMock: vi.fn(async () => undefined),
  setexMock: vi.fn(async (_key: string, _ttlSeconds: number, _value: string) => 'OK'),
  getdelMock: vi.fn(async (_key: string) => null as string | null),
  getEligibilityMock: vi.fn(),
  getEligibilityForUserMock: vi.fn(),
  runPostCommitCleanupMock: vi.fn(async () => ({
    redisOk: true,
    permissionCacheOk: true,
    oauthOk: true,
    oauthResult: { grantsRevoked: 0, refreshTokensRevoked: 0, jtisRevoked: 0 } as
      | { grantsRevoked: number; refreshTokensRevoked: number; jtisRevoked: number }
      | undefined,
  })),
  recordFailedLoginMock: vi.fn(),
  requestMailLinkMock: vi.fn(async (_input: { purpose: string; address: string; mail: Record<string, unknown> }) => 'row-1'),
  enqueueMailLinkMock: vi.fn(async (_id: string, _purpose: string) => true),
  takeMailLinkMock: vi.fn(async (_purpose: string, _tokenHash: string): Promise<unknown> => ({ status: 'missing' })),
  terminateUserRemoteSessionsMock: vi.fn(async () => 0),
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../db/schema', () => ({
  users: {
    id: 'users.id',
    email: 'users.email',
    passwordHash: 'users.passwordHash',
    passwordChangedAt: 'users.passwordChangedAt',
    updatedAt: 'users.updatedAt',
    authEpoch: 'users.authEpoch',
    mfaEpoch: 'users.mfaEpoch',
    emailEpoch: 'users.emailEpoch',
    passwordResetEpoch: 'users.passwordResetEpoch',
  },
}));

vi.mock('../../services', () => ({
  hashPassword: vi.fn(async () => 'hashed'),
  verifyPassword: vi.fn(async () => true),
  isPasswordStrong: vi.fn(() => ({ valid: true, errors: [] })),
  rateLimiter: vi.fn(async () => ({ allowed: true })),
  forgotPasswordLimiter: { limit: 3, windowSeconds: 3600 },
  getRedis: vi.fn(() => ({
    setex: setexMock,
    getdel: getdelMock,
  })),
  invalidateAllUserSessions: vi.fn(async () => undefined),
}));

vi.mock('../../services/email', () => ({
  getEmailService: vi.fn(() => ({
    sendPasswordReset: sendPasswordResetMock,
  })),
}));

vi.mock('../../services/passwordResetEligibility', () => ({
  getPasswordResetEligibility: getEligibilityMock,
  getPasswordResetEligibilityForUser: getEligibilityForUserMock,
}));

vi.mock('../../services/anomalyMetrics', () => ({
  recordFailedLogin: recordFailedLoginMock,
}));

// /forgot-password stores a request and enqueues its id instead of doing
// any existence-dependent work in-request.
vi.mock('../../services/mailLinks', () => ({
  requestMailLink: requestMailLinkMock,
  enqueueMailLink: enqueueMailLinkMock,
  mailLinkError: (what: string) => new Error(what),
}));
// No link of this version by default, so a token is looked up in Redis, as a
// link the previous version mailed.
vi.mock('../../services/mailLinks/store', () => ({ takeMailLink: takeMailLinkMock }));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: 'partner',
      partnerId: 'p-1',
      orgId: null,
      token: { aep: 1 },
      user: { id: 'u-1', email: 'user@example.test', name: 'Sample User' },
    });
    return next();
  }),
}));

vi.mock('./helpers', async (importOriginal) => {
  const actual = await vi.importActual<typeof import('./helpers')>('./helpers');
  return {
    ...actual,
    getClientRateLimitKey: vi.fn(() => 'test-client'),
    writeAuthAudit: vi.fn(),
    resolveUserAuditOrgId: vi.fn(async () => null),
    revokeCurrentRefreshTokenJti: vi.fn(async () => undefined),
  };
});

// advanceUserEpochs/revokeAllRefreshFamilies stay REAL so tests can assert on
// the tx-shaped `users`/`refresh_token_families` updates they issue (SR2-08).
// runPostCommitCleanup is mocked so tests control the post-commit outcome
// without exercising the real Redis/permission-cache/OAuth side effects it
// wraps (those are covered by authLifecycle.test.ts).
vi.mock('../../services/authLifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/authLifecycle')>();
  return {
    ...actual,
    runPostCommitCleanup: runPostCommitCleanupMock,
  };
});

vi.mock('../../services/remoteSessionTeardown', () => ({
  terminateUserRemoteSessions: terminateUserRemoteSessionsMock,
  TEARDOWN_FAILED: -1,
}));

vi.mock('./ssoPolicy', () => ({
  assertPasswordAuthAllowedBySso: vi.fn(async () => undefined),
  SsoPasswordAuthRequiredError: class SsoPasswordAuthRequiredError extends Error {
    constructor(message = 'SSO required') {
      super(message);
      this.name = 'SsoPasswordAuthRequiredError';
    }
  },
}));

import { passwordRoutes } from './password';
import { db, withSystemDbAccessContext } from '../../db';
import { invalidateAllUserSessions, rateLimiter, verifyPassword } from '../../services';
import { writeAuthAudit } from './helpers';
import { getPasswordResetEligibility } from '../../services/passwordResetEligibility';
import { sealServerSealedGrant } from '../../services/serverSealedGrant';
import { hashPasswordResetToken, passwordResetGrantKey } from '../../services/passwordResetGrant';

// A grant exactly as the API issues it for `token` (services/passwordResetGrant.ts).
function sealedGrant(
  claims: { userId: string; passwordResetEpoch: number; email: string },
  token = 'reset-token',
): string {
  return sealServerSealedGrant('password-reset', passwordResetGrantKey(hashPasswordResetToken(token)), claims, { ttlSeconds: 3600 });
}

function selectChain(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows),
      }),
    }),
  };
}

interface EpochRow {
  authEpoch: number;
  mfaEpoch: number;
  emailEpoch: number;
  passwordResetEpoch: number;
}

const DEFAULT_EPOCH_ROW: EpochRow = { authEpoch: 1, mfaEpoch: 1, emailEpoch: 1, passwordResetEpoch: 1 };

// Stub `db.transaction` so advanceUserEpochs/revokeAllRefreshFamilies (kept
// REAL, see authLifecycle mock above) run against a fake `tx` and return
// `epochRow` from their `.returning(...)` call. Every update issued inside
// the transaction (main password write, epoch advance, family revoke) is
// captured so tests can assert all three land in the SAME transaction.
function stubTransaction(epochRow: EpochRow | null = DEFAULT_EPOCH_ROW): Array<Record<string, unknown>> {
  const capturedUpdates: Array<Record<string, unknown>> = [];
  const txUpdate = vi.fn((_table: unknown) => ({
    set: (values: Record<string, unknown>) => {
      capturedUpdates.push(values);
      return {
        where: (..._args: unknown[]) => {
          const result = Promise.resolve(undefined) as Promise<undefined> & { returning?: (sel?: unknown) => Promise<EpochRow[]> };
          result.returning = (_sel?: unknown) => Promise.resolve(epochRow ? [epochRow] : []);
          return result;
        },
      };
    },
  }));
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({ update: txUpdate }));
  return capturedUpdates;
}

async function postJson(path: string, body: unknown) {
  return passwordRoutes.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('password reset eligibility (#719)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendPasswordResetMock.mockClear();
    setexMock.mockClear();
    getdelMock.mockReset();
    getEligibilityMock.mockReset();
    getEligibilityForUserMock.mockReset();
    runPostCommitCleanupMock.mockReset();
    runPostCommitCleanupMock.mockResolvedValue({
      redisOk: true,
      permissionCacheOk: true,
      oauthOk: true,
      oauthResult: { grantsRevoked: 0, refreshTokensRevoked: 0, jtisRevoked: 0 },
    });
    recordFailedLoginMock.mockReset();
    requestMailLinkMock.mockReset();
    requestMailLinkMock.mockResolvedValue('row-1');
    enqueueMailLinkMock.mockReset();
    enqueueMailLinkMock.mockResolvedValue(true);
    takeMailLinkMock.mockReset();
    takeMailLinkMock.mockResolvedValue({ status: 'missing' });
    terminateUserRemoteSessionsMock.mockReset();
    terminateUserRemoteSessionsMock.mockResolvedValue(0);
    vi.mocked(db.transaction).mockReset();
    stubTransaction();
  });

  it('GET /me returns NOT_FOUND when the authenticated user row is missing', async () => {
    vi.mocked(db.select).mockReturnValue(selectChain([]) as any);

    const res = await passwordRoutes.request('/me');

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'User not found',
      code: ERROR_CODES.NOT_FOUND,
    });
  });

  // SR2-22: /forgot-password does ZERO existence-dependent work in the request
  // path. It stores one request, enqueues its id and returns a fixed generic
  // body. All the conditional work (eligibility lookup, epoch advance, link,
  // mail send, audit, anomaly metric) is in services/mailLinks/
  // passwordResetMail.ts — see its test.
  describe('POST /forgot-password — SR2-22: the request does no conditional work', () => {
    async function postForgot(body: unknown) {
      return postJson('/forgot-password', body);
    }

    it('returns the identical body for a known and an unknown address', async () => {
      const known = await postForgot({ email: 'admin@msp.com' });
      const unknown = await postForgot({ email: 'nobody@nowhere.test' });
      expect(known.status).toBe(200);
      expect(unknown.status).toBe(200);
      const knownBody = await known.json();
      const unknownBody = await unknown.json();
      expect(knownBody).toEqual(unknownBody);
      expect(knownBody).toEqual({
        success: true,
        message: 'If this email exists, a reset link will be sent.',
      });
    });

    it('does NOT read the database, does NOT advance an epoch, and does NOT send mail', async () => {
      await postForgot({ email: 'admin@msp.com' });
      // The oracle was the latency of these. They must not run in-request.
      // NB: advanceUserEpochs (kept REAL for the SR2-08 tests) can only run
      // INSIDE db.transaction, so a not-called db.transaction is a stronger
      // proof that no epoch advance happened in-request than spying the fn.
      expect(vi.mocked(db.select)).not.toHaveBeenCalled();
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
      expect(vi.mocked(getPasswordResetEligibility)).not.toHaveBeenCalled();
      expect(setexMock).not.toHaveBeenCalled();
      expect(sendPasswordResetMock).not.toHaveBeenCalled();
      expect(writeAuthAudit).not.toHaveBeenCalled();
      expect(recordFailedLoginMock).not.toHaveBeenCalled();
    });

    it('stores exactly one request with the normalized address, and enqueues only its id', async () => {
      await postForgot({ email: '  ADMIN@MSP.com ' });
      expect(requestMailLinkMock.mock.calls).toEqual([[{ purpose: 'password_reset', address: 'admin@msp.com', mail: { email: 'admin@msp.com' } }]]);
      expect(enqueueMailLinkMock.mock.calls).toEqual([['row-1', 'password_reset']]);
    });

    it('stores a request for a known and an unknown address indistinguishably (structural + duration)', async () => {
      const ITER = 40;
      const KNOWN = 'admin@msp.com';
      const UNKNOWN = 'nobody@nowhere.test';

      // Untimed warm-up so neither timed batch pays JIT/module/mock start-up.
      // Without it the FIRST batch ran ~6x slower than the second on a loaded
      // CI runner and tripped the ratio bound below (merge-group run for
      // #5302), which is an oracle for warm-up, not for address existence.
      await postForgot({ email: KNOWN });
      await postForgot({ email: UNKNOWN });
      requestMailLinkMock.mockClear();
      enqueueMailLinkMock.mockClear();

      // Interleave the two addresses so any drift during the run (GC, runner
      // load) lands on both equally instead of on whichever batch went first.
      let knownMs = 0;
      let unknownMs = 0;
      for (let i = 0; i < ITER; i++) {
        let start = performance.now();
        // eslint-disable-next-line no-await-in-loop
        await postForgot({ email: KNOWN });
        knownMs += performance.now() - start;
        start = performance.now();
        // eslint-disable-next-line no-await-in-loop
        await postForgot({ email: UNKNOWN });
        unknownMs += performance.now() - start;
      }

      // Structural indistinguishability: identical counts, and NONE of the
      // existence-dependent calls fired for either address.
      expect(requestMailLinkMock).toHaveBeenCalledTimes(ITER * 2);
      expect(enqueueMailLinkMock).toHaveBeenCalledTimes(ITER * 2);
      expect(vi.mocked(getPasswordResetEligibility)).not.toHaveBeenCalled();
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
      expect(sendPasswordResetMock).not.toHaveBeenCalled();

      // Duration: no order-of-magnitude oracle. Both paths run the identical
      // branch-free code, so their aggregate wall-clock must stay within a
      // generous factor of each other (loose bound = flake-proof; the
      // structural assertions above are the real guard).
      const slower = Math.max(knownMs, unknownMs);
      const faster = Math.max(Math.min(knownMs, unknownMs), 0.001);
      expect(slower / faster).toBeLessThan(5);
    });

    it('returns the generic 200 (not a 4xx/5xx oracle) when the rate limit is exceeded', async () => {
      const { rateLimiter } = await import('../../services');
      vi.mocked(rateLimiter).mockResolvedValueOnce({ allowed: false } as never);

      const res = await postForgot({ email: 'admin@msp.com' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: true,
        message: 'If this email exists, a reset link will be sent.',
      });
      // Rate-limited requests must NOT be stored (that would be a work oracle).
      expect(requestMailLinkMock).not.toHaveBeenCalled();
      expect(enqueueMailLinkMock).not.toHaveBeenCalled();
    });

    it('returns 503 (service state, not account state) when Redis is down', async () => {
      const { getRedis } = await import('../../services');
      vi.mocked(getRedis).mockReturnValueOnce(null as never);

      const res = await postForgot({ email: 'admin@msp.com' });
      expect(res.status).toBe(503);
      expect(requestMailLinkMock).not.toHaveBeenCalled();
    });

    it('still returns the generic 200 when the job could not be queued: the request is stored', async () => {
      enqueueMailLinkMock.mockResolvedValueOnce(false);
      const res = await postForgot({ email: 'admin@msp.com' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: true,
        message: 'If this email exists, a reset link will be sent.',
      });
    });

    it('answers 503, for every address alike, when the request could not be stored', async () => {
      requestMailLinkMock.mockRejectedValue(new Error('insert failed for admin@msp.com'));
      const [known, unknown] = [await postForgot({ email: 'admin@msp.com' }), await postForgot({ email: 'nobody@nowhere.test' })];
      expect([known.status, unknown.status]).toEqual([503, 503]);
      expect(await known.json()).toEqual(await unknown.json());
      expect(enqueueMailLinkMock).not.toHaveBeenCalled();
    });
  });

  // SR2-08: sibling password-reset tokens are superseded by a newer request,
  // a completed reset, or a password change. Redemption re-reads the live
  // password_reset_epoch + email and requires BOTH to match the envelope
  // embedded at issuance — only the newest generation, bound to the address
  // it was issued for, can redeem.
  describe('password-reset generation binding (SR2-08)', () => {
    beforeEach(() => {
      getEligibilityMock.mockResolvedValue({
        allowed: true,
        userId: 'u-1',
        email: 'user@example.test',
      });
    });

    it('(a) rejects redemption via an older token once a newer reset token has been issued', async () => {
      // SR2-22: issuance moved to the worker (jobs/authEmailWorker.ts), which
      // advances password_reset_epoch and embeds it in the envelope — the same
      // envelope shape this route redeems. The worker's issuance is covered by
      // authEmailWorker.test.ts; here we build the FIRST (older, epoch-2)
      // envelope directly and prove the REDEMPTION side (unchanged, in-route)
      // fails closed once the live generation has moved past it.
      const firstEnvelope = sealedGrant({
        userId: 'u-1',
        passwordResetEpoch: 2,
        email: 'user@example.test',
      });

      // The live user row is now at epoch 3 (a second issuance already advanced
      // it) — redeeming the older epoch-2 token must fail closed even though
      // the token itself hasn't expired.
      getdelMock.mockResolvedValue(firstEnvelope);
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 3, email: 'user@example.test' }]) as any,
      );

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('Invalid or expired reset token');
      // The generation check fails BEFORE eligibility is even consulted.
      expect(getEligibilityForUserMock).not.toHaveBeenCalled();
    });

    it('(b) rejects redemption when the embedded email no longer matches the live email', async () => {
      const envelope = sealedGrant({ userId: 'u-1', passwordResetEpoch: 5, email: 'old@example.test' });
      getdelMock.mockResolvedValue(envelope);
      // Generation matches, but the account's email changed since issuance.
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 5, email: 'new@example.test' }]) as any,
      );

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('Invalid or expired reset token');
      expect(getEligibilityForUserMock).not.toHaveBeenCalled();
    });

    it('(c) advances both epochs and revokes all refresh families in one transaction on a successful reset', async () => {
      const envelope = sealedGrant({ userId: 'u-1', passwordResetEpoch: 5, email: 'user@example.test' });
      getdelMock.mockResolvedValue(envelope);
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 5, email: 'user@example.test' }]) as any,
      );
      getEligibilityForUserMock.mockResolvedValue({
        allowed: true,
        userId: 'u-1',
        email: 'user@example.test',
      });

      const capturedUpdates = stubTransaction({ authEpoch: 2, mfaEpoch: 1, emailEpoch: 1, passwordResetEpoch: 6 });

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(200);
      // Main password write.
      expect(capturedUpdates.some((v) => 'passwordHash' in v)).toBe(true);
      // A pending email-address change is cancelled in the same transaction;
      // email_epoch is left alone so an unfinished signup link keeps working.
      expect(capturedUpdates).toContainEqual(expect.objectContaining({ pendingEmail: null, pendingEmailRequestedAt: null }));
      expect(capturedUpdates.some((v) => 'emailEpoch' in v)).toBe(false);
      // advanceUserEpochs({ auth: true, passwordReset: true, credential: true })
      // — all bumped in the SAME update. credential_epoch is what kills the
      // user's human API keys (#7489).
      expect(capturedUpdates.some((v) => 'authEpoch' in v && 'passwordResetEpoch' in v && 'credentialEpoch' in v)).toBe(true);
      // revokeAllRefreshFamilies durable family revoke.
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(true);
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(runPostCommitCleanupMock).toHaveBeenCalledWith('u-1');
    });

    it('rejects a token whose stored value is not valid JSON (pre-SR2-08 / corrupted envelope)', async () => {
      getdelMock.mockResolvedValue('u-legacy-bare-userid');

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('Invalid or expired reset token');
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });

  describe('POST /reset-password', () => {
    it('rejects a reset whose generation changes while the replacement password is being hashed', async () => {
      const envelope = sealedGrant({ userId: 'u-1', passwordResetEpoch: 5, email: 'user@example.test' });
      getdelMock.mockResolvedValue(envelope);
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 5, email: 'user@example.test' }]) as any,
      );
      getEligibilityForUserMock.mockResolvedValue({
        allowed: true,
        userId: 'u-1',
        email: 'user@example.test',
      });
      stubTransaction(null);

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid or expired reset token', code: 'reset_link_invalid' });
      expect(invalidateAllUserSessions).not.toHaveBeenCalled();
      expect(runPostCommitCleanupMock).not.toHaveBeenCalled();
      expect(writeAuthAudit).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.password.reset', result: 'success' }),
      );
    });

    it('allows reset completion for users in pending partners (#719)', async () => {
      const envelope = sealedGrant({ userId: 'u-pending', passwordResetEpoch: 1, email: 'pending2@x.com' });
      getdelMock.mockResolvedValue(envelope);
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 1, email: 'pending2@x.com' }]) as any,
      );
      getEligibilityForUserMock.mockResolvedValue({
        allowed: true,
        userId: 'u-pending',
        email: 'pending2@x.com',
      });

      const capturedUpdates = stubTransaction();

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(200);
      const body = await res.json() as { success: boolean };
      expect(body.success).toBe(true);
      expect(capturedUpdates.some((v) => 'passwordHash' in v)).toBe(true);
      // Stolen MCP OAuth refresh tokens / stale JWTs must be revoked on reset
      // too — that now happens inside runPostCommitCleanup.
      expect(runPostCommitCleanupMock).toHaveBeenCalledWith('u-pending');
      expect(writeAuthAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'user.password.reset',
          result: 'success',
          userId: 'u-pending',
        }),
      );
    });

    it('invalidates all user sessions INSIDE a system DB-access context on a successful reset (BREEZE-T / #1375)', async () => {
      // The `sessions` table is user-scoped RLS (shape 6): the DELETE only
      // matches when a DB access context is active. Before the fix the
      // invalidateAllUserSessions() call ran contextless — RLS silently
      // matched 0 rows, leaving old sessions alive after a password reset.
      // This asserts the call now runs wrapped in withSystemDbAccessContext.
      const envelope = sealedGrant({ userId: 'u-1', passwordResetEpoch: 1, email: 'user@example.test' });
      getdelMock.mockResolvedValue(envelope);
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 1, email: 'user@example.test' }]) as any,
      );
      getEligibilityForUserMock.mockResolvedValue({
        allowed: true,
        userId: 'u-1',
        email: 'user@example.test',
      });
      stubTransaction();

      let systemContextDepth = 0;
      let invalidatedInsideContext: boolean | null = null;
      vi.mocked(withSystemDbAccessContext).mockImplementation(async (fn: any) => {
        systemContextDepth++;
        try {
          return await fn();
        } finally {
          systemContextDepth--;
        }
      });
      vi.mocked(invalidateAllUserSessions).mockImplementation(async () => {
        invalidatedInsideContext = systemContextDepth > 0;
      });

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(200);
      expect(vi.mocked(invalidateAllUserSessions)).toHaveBeenCalledWith('u-1');
      expect(invalidatedInsideContext).toBe(true);
    });

    it('terminates live remote-desktop/terminal/tunnel sessions for exactly the reset user, not any other account', async () => {
      const envelope = sealedGrant({ userId: 'u-1', passwordResetEpoch: 1, email: 'user@example.test' });
      getdelMock.mockResolvedValue(envelope);
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 1, email: 'user@example.test' }]) as any,
      );
      getEligibilityForUserMock.mockResolvedValue({
        allowed: true,
        userId: 'u-1',
        email: 'user@example.test',
      });
      stubTransaction();

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(200);
      // Same containment call already made on suspend/role-change/
      // membership-removal/MFA-change (routes/users.ts, mfaAssurance.ts) —
      // password reset was the asymmetric gap.
      expect(terminateUserRemoteSessionsMock).toHaveBeenCalledTimes(1);
      expect(terminateUserRemoteSessionsMock).toHaveBeenCalledWith('u-1');
      // Control: an unrelated user id never appears in this call.
      expect(terminateUserRemoteSessionsMock).not.toHaveBeenCalledWith('some-other-user');
    });

    it('surfaces a failed remote-session teardown in the audit details, without blocking the reset response (best-effort)', async () => {
      const envelope = sealedGrant({ userId: 'u-1', passwordResetEpoch: 1, email: 'user@example.test' });
      getdelMock.mockResolvedValue(envelope);
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 1, email: 'user@example.test' }]) as any,
      );
      getEligibilityForUserMock.mockResolvedValue({
        allowed: true,
        userId: 'u-1',
        email: 'user@example.test',
      });
      stubTransaction();
      // TEARDOWN_FAILED sentinel (-1) — the bulk disconnect itself failed.
      terminateUserRemoteSessionsMock.mockResolvedValueOnce(-1);

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      // The password write already committed durably above; a teardown
      // failure is reported, not blocking — same treatment as the admin
      // MFA-reset route's `teardownFailed` audit field (routes/users.ts).
      expect(res.status).toBe(200);
      expect(writeAuthAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'user.password.reset',
          result: 'success',
          details: expect.objectContaining({ teardownFailed: true }),
        }),
      );
    });

    it('still returns success when runPostCommitCleanup reports a partial failure (best-effort)', async () => {
      const envelope = sealedGrant({ userId: 'u-pending', passwordResetEpoch: 1, email: 'pending4@x.com' });
      getdelMock.mockResolvedValue(envelope);
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 1, email: 'pending4@x.com' }]) as any,
      );
      getEligibilityForUserMock.mockResolvedValue({
        allowed: true,
        userId: 'u-pending',
        email: 'pending4@x.com',
      });
      stubTransaction();
      // runPostCommitCleanup never throws by contract — it reports partial
      // failure instead. The durable revoke already committed above, so the
      // reset must still be reported as successful.
      runPostCommitCleanupMock.mockResolvedValue({ redisOk: false, permissionCacheOk: true, oauthOk: false, oauthResult: undefined });

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(200);
      const body = await res.json() as { success: boolean };
      expect(body.success).toBe(true);
      expect(runPostCommitCleanupMock).toHaveBeenCalledWith('u-pending');
    });

    it('does not run the password-write transaction when the reset is denied', async () => {
      const envelope = sealedGrant({ userId: 'u-suspended', passwordResetEpoch: 1, email: 'sus2@x.com' });
      getdelMock.mockResolvedValue(envelope);
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 1, email: 'sus2@x.com' }]) as any,
      );
      getEligibilityForUserMock.mockResolvedValue({
        allowed: false,
        reason: 'tenant_inactive',
        userId: 'u-suspended',
      });

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
      expect(runPostCommitCleanupMock).not.toHaveBeenCalled();
    });

    it('refuses reset completion if partner became suspended after token issue', async () => {
      const envelope = sealedGrant({ userId: 'u-suspended', passwordResetEpoch: 1, email: 'sus@x.com' });
      getdelMock.mockResolvedValue(envelope);
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 1, email: 'sus@x.com' }]) as any,
      );
      getEligibilityForUserMock.mockResolvedValue({
        allowed: false,
        reason: 'tenant_inactive',
        detail: 'partner:suspended',
        userId: 'u-suspended',
      });

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      const body = await res.json() as { error: string };
      // Generic message — never leaks partner-status.
      expect(body.error).toBe('Invalid or expired reset token');
      expect(JSON.stringify(body)).not.toContain('suspended');
      expect(db.transaction).not.toHaveBeenCalled();
      expect(writeAuthAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'user.password.reset',
          result: 'denied',
          reason: 'tenant_inactive',
          userId: 'u-suspended',
          details: { detail: 'partner:suspended' },
        }),
      );
      // #719 residual 2: a tenant flipping inactive mid-flow is exactly the
      // trap class we want alertable.
      expect(recordFailedLoginMock).toHaveBeenCalledWith('reset_tenant_inactive');
    });

    it('returns 403 when org enforces SSO', async () => {
      const envelope = sealedGrant({ userId: 'u-sso', passwordResetEpoch: 1, email: 'sso@x.com' });
      getdelMock.mockResolvedValue(envelope);
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 1, email: 'sso@x.com' }]) as any,
      );
      getEligibilityForUserMock.mockResolvedValue({
        allowed: false,
        reason: 'sso_required',
        userId: 'u-sso',
      });

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(403);
      expect(db.transaction).not.toHaveBeenCalled();
      expect(writeAuthAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'user.password.reset',
          result: 'denied',
          reason: 'sso_required',
          userId: 'u-sso',
        }),
      );
    });

    it('refuses a stored grant the API did not seal, even when its epoch and email match the live row, and audits the refusal', async () => {
      getdelMock.mockResolvedValue(JSON.stringify({ userId: 'u-1', passwordResetEpoch: 5, email: 'user@example.test' }));
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 5, email: 'user@example.test' }]) as any,
      );
      getEligibilityForUserMock.mockResolvedValue({ allowed: true, userId: 'u-1', email: 'user@example.test' });
      stubTransaction();

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid or expired reset token', code: 'reset_link_invalid' });
      expect(db.select).not.toHaveBeenCalled();
      expect(getEligibilityForUserMock).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(writeAuthAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.password.reset', result: 'denied', reason: 'reset_grant_unverified' }),
      );
      // The unverified value names no account, so the audit row must not carry one.
      const deniedCall = vi.mocked(writeAuthAudit).mock.calls.find(([, e]) => (e as any).reason === 'reset_grant_unverified');
      expect((deniedCall?.[1] as any).userId).toBeUndefined();
    });

    it('refuses a grant the API sealed for a different token, moved under this token\'s key, and audits the refusal', async () => {
      getdelMock.mockResolvedValue(sealedGrant({ userId: 'u-1', passwordResetEpoch: 5, email: 'user@example.test' }, 'someone-elses-token'));
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ passwordResetEpoch: 5, email: 'user@example.test' }]) as any,
      );
      stubTransaction();

      const res = await postJson('/reset-password', {
        token: 'reset-token',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid or expired reset token', code: 'reset_link_invalid' });
      expect(getdelMock).toHaveBeenCalledWith(`reset:${hashPasswordResetToken('reset-token')}`);
      expect(db.transaction).not.toHaveBeenCalled();
      expect(writeAuthAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ result: 'denied', reason: 'reset_grant_unverified', details: { refusal: 'signature' } }),
      );
    });

    it('rejects an invalid/expired token before any eligibility check', async () => {
      getdelMock.mockResolvedValue(null);

      const res = await postJson('/reset-password', {
        token: 'bogus',
        password: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      // Same body as a refused grant: the page keys its "request a new link" offer on the code.
      expect(await res.json()).toEqual({ error: 'Invalid or expired reset token', code: 'reset_link_invalid' });
      expect(getEligibilityForUserMock).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });

  describe('POST /change-password', () => {
    beforeEach(() => {
      vi.mocked(db.select).mockReturnValue(selectChain([{ passwordHash: 'existing-hash' }]) as any);
    });

    it('rejects a password change when a newer credential transition wins before commit', async () => {
      stubTransaction(null);

      const res = await postJson('/change-password', {
        currentPassword: 'old-strong-pw-1234',
        newPassword: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Current password is incorrect',
        message: 'Current password is incorrect',
        code: 'invalid_credentials',
      });
      expect(invalidateAllUserSessions).not.toHaveBeenCalled();
      expect(runPostCommitCleanupMock).not.toHaveBeenCalled();
      expect(writeAuthAudit).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'user.password.change', result: 'success' }),
      );
    });

    it('advances auth_epoch + password_reset_epoch and revokes refresh families in one transaction, then runs post-commit cleanup', async () => {
      const capturedUpdates = stubTransaction({ authEpoch: 4, mfaEpoch: 1, emailEpoch: 1, passwordResetEpoch: 4 });

      const res = await postJson('/change-password', {
        currentPassword: 'old-strong-pw-1234',
        newPassword: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(200);
      const body = await res.json() as { success: boolean };
      expect(body.success).toBe(true);
      expect(capturedUpdates.some((v) => 'passwordHash' in v)).toBe(true);
      // A pending email-address change is cancelled in the same transaction;
      // email_epoch is left alone so an unfinished signup link keeps working.
      expect(capturedUpdates).toContainEqual(expect.objectContaining({ pendingEmail: null, pendingEmailRequestedAt: null }));
      expect(capturedUpdates.some((v) => 'emailEpoch' in v)).toBe(false);
      // advanceUserEpochs({ auth: true, passwordReset: true }): SR2-08 closes
      // the same sibling-reset-token window from the authenticated path too —
      // a password change must also supersede any outstanding reset token —
      // and advance credential_epoch so the user's API keys die (#7489).
      expect(capturedUpdates.some((v) => 'authEpoch' in v && 'passwordResetEpoch' in v && 'credentialEpoch' in v)).toBe(true);
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(true);
      expect(db.transaction).toHaveBeenCalledTimes(1);
      // A previously authorized MCP OAuth refresh token must be revoked on a
      // password change too, not just first-party JWTs — now via
      // runPostCommitCleanup.
      expect(runPostCommitCleanupMock).toHaveBeenCalledWith('u-1');
    });

    it('terminates live remote-desktop/terminal/tunnel sessions for exactly the changing user, not any other account', async () => {
      stubTransaction();

      const res = await postJson('/change-password', {
        currentPassword: 'old-strong-pw-1234',
        newPassword: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(200);
      expect(terminateUserRemoteSessionsMock).toHaveBeenCalledTimes(1);
      expect(terminateUserRemoteSessionsMock).toHaveBeenCalledWith('u-1');
      // Control: an unrelated user id never appears in this call.
      expect(terminateUserRemoteSessionsMock).not.toHaveBeenCalledWith('some-other-user');
    });

    it('surfaces a failed remote-session teardown in the audit details, without blocking the change response (best-effort)', async () => {
      stubTransaction();
      terminateUserRemoteSessionsMock.mockResolvedValueOnce(-1);

      const res = await postJson('/change-password', {
        currentPassword: 'old-strong-pw-1234',
        newPassword: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(200);
      expect(writeAuthAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'user.password.change',
          result: 'success',
          details: expect.objectContaining({ teardownFailed: true }),
        }),
      );
    });

    it('still returns success when runPostCommitCleanup reports a partial failure (best-effort)', async () => {
      stubTransaction();
      runPostCommitCleanupMock.mockResolvedValue({ redisOk: false, permissionCacheOk: true, oauthOk: false, oauthResult: undefined });

      const res = await postJson('/change-password', {
        currentPassword: 'old-strong-pw-1234',
        newPassword: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(200);
      const body = await res.json() as { success: boolean };
      expect(body.success).toBe(true);
      expect(runPostCommitCleanupMock).toHaveBeenCalledWith('u-1');
    });

    // #4660 (follows #4470/#4651): the `currentPassword` the user typed into
    // the request BODY is request data, not the credential that authenticates
    // this request. Rejecting it must therefore never be a 401 — the web
    // client's `fetchWithAuth` (apps/web/src/stores/auth.ts) hands any 401 to
    // refresh-and-replay and then `handleSessionExpired`, so a single typo on
    // the profile page signed the user out mid-flow. 401 stays reserved for a
    // dead bearer. Clients branch on `code`, never on the message text.
    it('answers a wrong current password with 400 + code invalid_credentials, not 401 (#4660)', async () => {
      vi.mocked(verifyPassword).mockResolvedValueOnce(false);

      const res = await postJson('/change-password', {
        currentPassword: 'wrong-old-pw-1234',
        newPassword: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Current password is incorrect',
        message: 'Current password is incorrect',
        code: 'invalid_credentials',
      });
      // The rejection is terminal: nothing was rotated or revoked.
      expect(db.transaction).not.toHaveBeenCalled();
      expect(invalidateAllUserSessions).not.toHaveBeenCalled();
      expect(runPostCommitCleanupMock).not.toHaveBeenCalled();
    });

    // The other half of the #4660 contract: the SSO-only (no password hash)
    // branch was ALREADY 400 and keeps its own distinct message, so moving the
    // wrong-password branch to 400 does not create a new oracle here —
    // `GET /auth/me` already publishes `hasPassword` (#4018).
    it('still answers a passwordless account with its own 400 body (#4660)', async () => {
      vi.mocked(db.select).mockReturnValue(selectChain([{ passwordHash: null }]) as any);

      const res = await postJson('/change-password', {
        currentPassword: 'anything-1234',
        newPassword: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('Password authentication is not available for this account');
      expect(db.transaction).not.toHaveBeenCalled();
    });

    // #4746: every sibling that verifies a body-supplied password is throttled
    // (account deletion via its own `rateLimiter` call, the MFA/passkey/phone
    // factor routes via `requireCurrentPasswordStepUp`). This route was the
    // only one that ran a bare `verifyPassword`, so a stolen access token could
    // brute-force the current password one argon2 verify per request and, on a
    // hit, set a new one — takeover with no lockout. It now goes through the
    // same shared step-up helper.
    it('throttles current-password guessing and answers 429 BEFORE argon2 runs (#4746)', async () => {
      vi.mocked(rateLimiter).mockResolvedValueOnce({
        allowed: false,
        remaining: 0,
        resetAt: new Date(Date.now() + 5 * 60 * 1000),
      } as never);

      const res = await postJson('/change-password', {
        currentPassword: 'guess-number-six-1234',
        newPassword: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(429);
      const body = await res.json() as { error: string; message: string; retryAfter: number };
      expect(body.error).toBe('Too many attempts. Please try again later.');
      // `message` too: the profile form renders `data.message` and would
      // otherwise show its generic "Failed to change password" fallback, hiding
      // the throttle from the very user who needs to stop retrying.
      expect(body.message).toBe('Too many attempts. Please try again later.');
      expect(body.retryAfter).toBeGreaterThan(0);
      // The whole point of the fix: the expensive verify is never reached on a
      // throttled guess, so the limiter is a real cost ceiling rather than a
      // response-shaping afterthought. Nothing is rotated either.
      expect(verifyPassword).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(runPostCommitCleanupMock).not.toHaveBeenCalled();
    });

    it('meters guesses in its own per-user bucket, 5 per 5 minutes (#4746)', async () => {
      vi.mocked(verifyPassword).mockResolvedValueOnce(false);

      const res = await postJson('/change-password', {
        currentPassword: 'wrong-old-pw-1234',
        newPassword: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(400);
      // A dedicated `pwd:change` prefix, so change-password guesses neither
      // spend nor are shielded by the `mfa:pwd` budget the factor routes share.
      expect(vi.mocked(rateLimiter)).toHaveBeenCalledWith(
        expect.anything(),
        'pwd:change:u-1',
        5,
        5 * 60,
      );
    });

    // #4746: routing through the step-up helper gave this route a Redis
    // dependency it did not have before (the old inline `verifyPassword` needed
    // none), so it now fails CLOSED on an outage rather than verifying
    // unthrottled. That is the right posture — an unavailable limiter must not
    // silently become no limiter — but it is a new failure mode for this
    // endpoint and needs its own guard.
    it('fails closed with 503 when Redis is unavailable, without verifying the password (#4746)', async () => {
      const { getRedis } = await import('../../services');
      vi.mocked(getRedis).mockReturnValueOnce(null as never);

      const res = await postJson('/change-password', {
        currentPassword: 'old-strong-pw-1234',
        newPassword: 'new-strong-pw-1234',
      });

      expect(res.status).toBe(503);
      const body = await res.json() as { error: string; message: string };
      // Both keys: the profile form reads `data.message` and does NOT fall back
      // to `data.error` (unlike its siblings in that file), so an `error`-only
      // body would render as the generic "Failed to change password" — an
      // outage the user cannot tell apart from their own typo, and would retry
      // as though it were one.
      expect(body.error).toBe('Service temporarily unavailable');
      expect(body.message).toBe('Service temporarily unavailable');
      // Fail CLOSED: no verify, no rotation.
      expect(verifyPassword).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('still accepts the correct password after a few wrong guesses under the limit (#4746)', async () => {
      vi.mocked(verifyPassword).mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      const first = await postJson('/change-password', {
        currentPassword: 'wrong-1234',
        newPassword: 'new-strong-pw-1234',
      });
      const second = await postJson('/change-password', {
        currentPassword: 'wrong-again-1234',
        newPassword: 'new-strong-pw-1234',
      });
      const third = await postJson('/change-password', {
        currentPassword: 'old-strong-pw-1234',
        newPassword: 'new-strong-pw-1234',
      });

      expect(first.status).toBe(400);
      expect(second.status).toBe(400);
      // The limiter must not lock a legitimate user out of their own password
      // change for two typos — the throttle only bites past the 5th attempt.
      expect(third.status).toBe(200);
      expect(vi.mocked(rateLimiter)).toHaveBeenCalledTimes(3);
      expect(db.transaction).toHaveBeenCalledTimes(1);
    });
  });
});

// #4018: an SSO-provisioned account has no password, so the profile UI must be
// able to tell "password step-up is possible" from "offer the IdP road". The
// hash is selected only to derive the boolean and must never be serialized.
describe('GET /auth/me — hasPassword (#4018)', () => {
  const ME_ROW = {
    id: 'u-1',
    email: 'user@example.test',
    name: 'Sample User',
    avatarUrl: null,
    mfaEnabled: false,
    mfaMethod: null,
    phoneNumber: null,
    phoneVerified: false,
    status: 'active',
    lastLoginAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };

  function mockMe(passwordHash: string | null) {
    vi.mocked(db.select).mockReturnValue(
      selectChain([{ ...ME_ROW, passwordHash }]) as never,
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
  });

  it('reports hasPassword false for an SSO-provisioned user', async () => {
    mockMe(null);
    const res = await passwordRoutes.request('/me');
    expect(res.status).toBe(200);
    const body = await res.json() as { user: { hasPassword: boolean } };
    expect(body.user.hasPassword).toBe(false);
  });

  it('reports hasPassword true for a password user and never leaks the hash', async () => {
    mockMe('$argon2id$v=19$m=65536,t=3,p=4$abc');
    const res = await passwordRoutes.request('/me');
    expect(res.status).toBe(200);
    const body = await res.json() as { user: Record<string, unknown> };
    expect(body.user.hasPassword).toBe(true);
    expect(body.user).not.toHaveProperty('passwordHash');
    // The whole envelope, not just the user object: a future refactor that
    // spreads the row at any level would land the hash somewhere in here.
    expect(JSON.stringify(body)).not.toContain('argon2id');
  });

  it('404s when the user row is gone', async () => {
    vi.mocked(db.select).mockReturnValue(selectChain([]) as never);
    const res = await passwordRoutes.request('/me');
    expect(res.status).toBe(404);
  });
});
