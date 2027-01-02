import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sendVerificationEmailMock = vi.fn(async () => undefined);
const sendEmailChangedMock = vi.fn(async () => undefined);
const { runPostCommitCleanupMock } = vi.hoisted(() => ({
  runPostCommitCleanupMock: vi.fn(async () => ({
    redisOk: true,
    permissionCacheOk: true,
    oauthOk: true,
  })),
}));

const transitionState = vi.hoisted(() => {
  class AuthBindingRotationRequiredError extends Error {
    constructor(readonly replacement: { kind: 'browser'; value: string }) { super('rotation'); }
  }
  class AuthBindingUnavailableError extends Error {}
  class AuthIssuanceCapabilityError extends Error {}
  class AuthIssuanceConflictError extends Error {}
  return {
    AuthBindingRotationRequiredError,
    AuthBindingUnavailableError,
    AuthIssuanceCapabilityError,
    AuthIssuanceConflictError,
    finishError: null as Error | null,
    enforcement: false,
    cookieKind: null as 'guarded' | 'legacy' | null,
    familyCount: 0,
    issuedFamilies: [] as string[],
    revokedFamilies: [] as string[],
    installedFamilyId: null as string | null,
    activationObservedFamilyCount: null as number | null,
    events: [] as string[],
  };
});

vi.mock('../../db', () => {
  const db = {
    select: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback(db)),
  };
  return {
    db,
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
    runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});

vi.mock('../../db/schema', () => ({
  users: {
    id: 'users.id',
    email: 'users.email',
    name: 'users.name',
    partnerId: 'users.partnerId',
    emailVerifiedAt: 'users.emailVerifiedAt',
    mfaEnabled: 'users.mfaEnabled',
  },
  partners: { id: 'partners.id', name: 'partners.name', slug: 'partners.slug', plan: 'partners.plan', status: 'partners.status', trustState: 'partners.trustState', settings: 'partners.settings' },
  roles: { id: 'roles.id', forceMfa: 'roles.forceMfa' },
}));

vi.mock('../../services', () => ({
  rateLimiter: vi.fn(async () => ({ allowed: true })),
  getRedis: vi.fn(() => ({})),
  createTokenPair: vi.fn(async () => ({ accessToken: 'a', refreshToken: 'r', refreshJti: 'jti', expiresInSeconds: 900 })),
  mintRefreshTokenFamily: vi.fn(async () => 'family-id'),
  bindRefreshJtiToFamily: vi.fn(async () => undefined),
  getUserEpochs: vi.fn(async () => ({ authEpoch: 1, mfaEpoch: 1 })),
  reserveAccountAttempt: vi.fn(async () => ({ allowed: true, count: 1, reachesLimit: false })),
  clearAccountFailures: vi.fn(async () => undefined),
}));

vi.mock('./login', () => ({
  notifyAccountLocked: vi.fn(async () => undefined),
}));

// Real attempt logic is opted into per test (see the signup password attempts
// block); elsewhere the password is treated as confirmed so the rest of the
// flow can be exercised with placeholder hashes.
vi.mock('../../services/signupPasswordConfirmation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/signupPasswordConfirmation')>();
  return { ...actual, checkSignupPassword: vi.fn(async () => ({ ok: true })) };
});

vi.mock('../../services/pendingRegistration', () => ({
  peekPendingRegistration: vi.fn(async () => null),
  consumePendingRegistration: vi.fn(async () => null),
}));

vi.mock('../../services/authBrowserTransition', () => ({
  AuthBindingRotationRequiredError: transitionState.AuthBindingRotationRequiredError,
  AuthBindingUnavailableError: transitionState.AuthBindingUnavailableError,
  AuthIssuanceCapabilityError: transitionState.AuthIssuanceCapabilityError,
  AuthIssuanceConflictError: transitionState.AuthIssuanceConflictError,
  beginAuthIssuance: vi.fn(async () => {
    transitionState.events.push('admit');
    return { transitionId: 'transition-1', generation: 1, operationId: 'operation-1' };
  }),
  cancelAuthIssuance: vi.fn(async () => undefined),
  finishAuthIssuance: vi.fn(async (_capability: unknown, callback: (tx: unknown) => Promise<unknown>) => {
    if (transitionState.finishError) throw transitionState.finishError;
    transitionState.events.push('finish-start');
    const { db } = await import('../../db');
    const result = await callback(db);
    transitionState.events.push('finish-commit');
    return result;
  }),
}));

vi.mock('../../services/userSession', () => ({
  authBrowserTransitionsEnforced: vi.fn(() => transitionState.enforcement),
  issueUserSession: vi.fn(async () => {
    transitionState.familyCount += 1;
    const familyId = `guarded-family-${transitionState.familyCount}`;
    transitionState.issuedFamilies.push(familyId);
    transitionState.events.push(`issue:${familyId}`);
    return {
      accessToken: 'guarded-access', refreshToken: 'guarded-refresh', refreshJti: 'guarded-jti',
      expiresInSeconds: 900, familyId, transitionId: 'transition-1', generation: 1,
    };
  }),
  issueUserSessionLegacyDuringTransition: vi.fn(async () => {
    transitionState.familyCount += 1;
    const familyId = `legacy-family-${transitionState.familyCount}`;
    transitionState.issuedFamilies.push(familyId);
    transitionState.events.push(`issue:${familyId}`);
    return {
      accessToken: 'legacy-access', refreshToken: 'legacy-refresh', refreshJti: 'legacy-jti',
      expiresInSeconds: 900, familyId,
    };
  }),
  bindIssuedUserSession: vi.fn(async () => undefined),
}));

vi.mock('../../services/authTransitionMetrics', () => ({
  recordAuthTransitionLegacyIssuer: vi.fn(),
}));

vi.mock('./binding', () => ({
  requestAuthBinding: vi.fn((c: { req: { header: (name: string) => string | undefined } }) => ({
    kind: 'browser',
    value: c.req.header('x-test-auth-binding') ?? 'a'.repeat(64),
  })),
  installAuthBindingReplacement: vi.fn(),
}));

vi.mock('../../services/partnerCreate', () => ({
  createPartner: vi.fn(async () => ({
    partnerId: 'p-1', orgId: 'o-1', adminUserId: 'u-1', adminRoleId: 'r-1', siteId: 's-1', mcpOrigin: false,
  })),
}));

vi.mock('../../services/mfaPolicy', () => ({
  combineMfaPolicyFacts: vi.fn(() => ({ required: false, allowedMethods: { totp: true, sms: true, passkey: true }, source: {} })),
}));

vi.mock('../../services/partnerHooks', () => ({
  dispatchHook: vi.fn(async () => null),
}));

vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
  ANONYMOUS_ACTOR_ID: '00000000-0000-0000-0000-000000000000',
}));

vi.mock('../../services/auditService', () => ({
  createAuditLog: vi.fn(async () => undefined),
}));

vi.mock('../../services/sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('../../services/clientIp', () => ({
  getTrustedClientIpOrUndefined: vi.fn(() => '127.0.0.1'),
  // requestTransport.ts's effectiveRequestScheme (used by isRequestConnectionSecure
  // when setting auth cookies) checks this unconditionally, unlike the pre-TRANSPORT-001
  // code which only called it when an X-Forwarded-Proto header was present.
  trustsForwardedHeadersFrom: vi.fn(() => false),
}));

vi.mock('../../config/env', () => ({
  isHosted: vi.fn(() => true),
}));

vi.mock('../../config/partnerTrustMode', () => ({
  partnerTrustMode: vi.fn(() => 'off'),
}));

vi.mock('../../services/ipClassify', () => ({
  enqueueIpClassify: vi.fn(async () => undefined),
}));

vi.mock('./schemas', async () => {
  const actual = await vi.importActual<typeof import('./schemas')>('./schemas');
  return { ...actual, ENABLE_REGISTRATION: true, ENABLE_2FA: false };
});

vi.mock('../../services/email', () => ({
  getEmailService: vi.fn(() => ({
    sendVerificationEmail: sendVerificationEmailMock,
    sendEmailChanged: sendEmailChangedMock,
  })),
}));

vi.mock('../../services/authLifecycle', () => ({
  runPostCommitCleanup: runPostCommitCleanupMock,
  advanceUserEpochs: vi.fn(async () => ({
    authEpoch: 1, mfaEpoch: 1, emailEpoch: 0, passwordResetEpoch: 0,
  })),
  lockActiveRefreshFamiliesForUsers: vi.fn(async () => {
    transitionState.events.push('lock:families');
  }),
  revokeAllRefreshFamilies: vi.fn(async () => {
    transitionState.events.push('revoke:families');
    transitionState.revokedFamilies.push(...transitionState.issuedFamilies);
  }),
}));

vi.mock('../../services/partnerActivation', () => ({
  activatePendingPartnerAndInvalidateSessions: vi.fn(async () => {
    transitionState.activationObservedFamilyCount = transitionState.familyCount;
    transitionState.events.push('activate:partner');
    transitionState.revokedFamilies.push(...transitionState.issuedFamilies);
    return {
      activated: true,
      epochs: [{ userId: 'u-1', authEpoch: 2, mfaEpoch: 1 }],
    };
  }),
}));

vi.mock('../../services/emailVerification', () => ({
  consumeVerificationToken: vi.fn(),
  generateVerificationToken: vi.fn(async () => 'fresh-token'),
  invalidateOpenTokens: vi.fn(async () => 0),
  peekSignupPasswordConfirmation: vi.fn(async () => null),
  retireVerificationToken: vi.fn(async () => undefined),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: 'partner',
      partnerId: 'p-1',
      orgId: null,
      user: { id: 'u-1', email: 'admin@acme.test', name: 'Admin' },
    });
    return next();
  }),
}));

vi.mock('./helpers', async () => {
  const actual = await vi.importActual<typeof import('./helpers')>('./helpers');
  return {
    ...actual,
    getClientRateLimitKey: vi.fn(() => 'test-client'),
    writeAuthAudit: vi.fn(),
    isAuthTransitionV1Request: vi.fn((c: { req: { header: (name: string) => string | undefined } }) =>
      c.req.header('x-breeze-auth-transition') === 'v1'),
    authClientUpgradeRequiredResponse: vi.fn((c: any) =>
      c.json({ error: 'Authentication client upgrade required', reason: 'auth_client_upgrade_required' }, 426)),
    installAuthorizedUserSessionCookies: vi.fn((_c: unknown, issued: { familyId: string }) => {
      transitionState.cookieKind = 'guarded';
      transitionState.installedFamilyId = issued.familyId;
    }),
    installLegacyUserSessionCookiesDuringTransition: vi.fn((_c: unknown, issued: { familyId: string }) => {
      transitionState.cookieKind = 'legacy';
      transitionState.installedFamilyId = issued.familyId;
    }),
  };
});

import { verifyEmailRoutes } from './verifyEmail';
import { db } from '../../db';
import { rateLimiter, getRedis, reserveAccountAttempt } from '../../services';
import { notifyAccountLocked } from './login';
import { checkSignupPassword, SIGNUP_PASSWORD_MAX_ATTEMPTS } from '../../services/signupPasswordConfirmation';
import {
  consumeVerificationToken,
  generateVerificationToken,
  invalidateOpenTokens,
  peekSignupPasswordConfirmation,
  retireVerificationToken,
} from '../../services/emailVerification';
import { consumePendingRegistration, peekPendingRegistration } from '../../services/pendingRegistration';
import { dispatchHook } from '../../services/partnerHooks';
import { createPartner } from '../../services/partnerCreate';
import { createAuditLog } from '../../services/auditService';
import { beginAuthIssuance } from '../../services/authBrowserTransition';
import { activatePendingPartnerAndInvalidateSessions } from '../../services/partnerActivation';
import { writeAuthAudit } from './helpers';
import { setAnomalyMetricsRecorder } from '../../services/anomalyMetrics';
import { getEmailService } from '../../services/email';
import { partnerTrustMode } from '../../config/partnerTrustMode';
import { enqueueIpClassify } from '../../services/ipClassify';

function updateChain() {
  const terminal = Promise.resolve(undefined) as Promise<undefined> & {
    returning: () => Promise<Array<{ id: string }>>;
  };
  terminal.returning = vi.fn(async () => [{ id: 'p-1' }]);
  return { set: vi.fn().mockReturnValue({ where: vi.fn(() => terminal) }) };
}

const PENDING_RECORD = {
  email: 'new@corp.com',
  companyName: 'Acme',
  name: 'A',
  passwordHash: 'hashed',
  acceptTerms: true,
  termsVersion: 'v1',
  hostedExpectation: true,
  createdAt: Date.now(),
  signupIp: '203.0.113.7',
  signupUserAgent: 'Mozilla/5.0 (signup)',
};

// db.select call order in the pending-registration finalizer: [0] uniqueness
// re-check, [1] partner row, [2] user row, [3] admin-role row.
function primeFinalizeSelects(existingUser: unknown[] = [], trustState: 'trusted' | 'probation' = 'trusted') {
  vi.mocked(db.select)
    .mockReturnValueOnce(selectChain(existingUser) as never)
    .mockReturnValueOnce(selectChain([{ id: 'p-1', name: 'Acme', slug: 'acme', plan: 'free', status: 'pending', trustState, settings: {} }]) as never)
    .mockReturnValueOnce(selectChain([{ id: 'u-1', email: 'new@corp.com', name: 'A', mfaEnabled: false }]) as never)
    .mockReturnValueOnce(selectChain([{ forceMfa: false }]) as never);
  vi.mocked(db.update).mockReturnValue(updateChain() as never);
}

/**
 * As `primeFinalizeSelects`, but returns the `set` spy so a test can inspect
 * what was written. NOTE: `db.update` is mocked with a single shared chain, so
 * every UPDATE in the finalizer funnels through ONE `set` mock — assert by
 * searching `set.mock.calls`, never by call index or count. The finalizer always
 * issues two email-verification stamps (users, then partners) before any
 * hook-driven write, so "no settings UPDATE" means "no call carrying settings",
 * not "no calls at all".
 */
function primeFinalizeSelectsWithSetSpy(existingUser: unknown[] = []) {
  vi.mocked(db.select)
    .mockReturnValueOnce(selectChain(existingUser) as never)
    .mockReturnValueOnce(selectChain([{ id: 'p-1', name: 'Acme', slug: 'acme', plan: 'free', status: 'pending', trustState: 'trusted', settings: {} }]) as never)
    .mockReturnValueOnce(selectChain([{ id: 'u-1', email: 'new@corp.com', name: 'A', mfaEnabled: false }]) as never)
    .mockReturnValueOnce(selectChain([{ forceMfa: false }]) as never);
  const set = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
  vi.mocked(db.update).mockReturnValue({ set } as never);
  return set;
}

/** The UPDATE carrying the inactive-screen banner, if one was issued. */
function findSettingsWrite(set: ReturnType<typeof vi.fn>) {
  return set.mock.calls.map((c) => c[0] as Record<string, unknown>).find((arg) => 'settings' in arg);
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

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  return verifyEmailRoutes.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body && typeof body === 'object' ? { password: 'signup-password', ...body } : body),
  });
}

describe('POST /verify-email', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(rateLimiter).mockResolvedValue({ allowed: true } as any);
    vi.mocked(getRedis).mockReturnValue({} as any);
    transitionState.finishError = null;
    transitionState.enforcement = false;
    transitionState.cookieKind = null;
    transitionState.familyCount = 0;
    transitionState.issuedFamilies = [];
    transitionState.revokedFamilies = [];
    transitionState.installedFamilyId = null;
    transitionState.activationObservedFamilyCount = null;
    transitionState.events = [];
    vi.mocked(partnerTrustMode).mockReturnValue('off');
  });

  it.each([undefined, 'wrong-password'])('creates no account until the signup password is confirmed (%s)', async (password) => {
    const actualPassword = await vi.importActual<typeof import('../../services/password')>('../../services/password');
    const actualCheck = await vi.importActual<typeof import('../../services/signupPasswordConfirmation')>(
      '../../services/signupPasswordConfirmation',
    );
    const passwordHash = await actualPassword.hashPassword('signup-password');
    vi.mocked(checkSignupPassword).mockImplementationOnce(actualCheck.checkSignupPassword);
    vi.mocked(getRedis).mockReturnValue({ eval: vi.fn(async () => 1), del: vi.fn(async () => 0) } as any);
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD, passwordHash });
    // Everything account creation would read, so only the password decides.
    primeFinalizeSelects([]);

    const res = await postJson('/verify-email', { token: 'credential-test', password });
    vi.mocked(db.select).mockReset();
    vi.mocked(db.update).mockReset();

    expect(createPartner).not.toHaveBeenCalled();
    expect(consumePendingRegistration).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Enter the password you chose when signing up.',
      status: 'password_required',
    });
  });

  it('creates no account authority, family, cookie, or success audit when logout wins after binding admission', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    transitionState.finishError = new transitionState.AuthIssuanceCapabilityError();

    const res = await postJson('/verify-email', { token: 'x' }, { 'x-breeze-auth-transition': 'v1' });

    expect(res.status).toBe(409);
    expect(createPartner).not.toHaveBeenCalled();
    expect(consumePendingRegistration).not.toHaveBeenCalled();
    expect(transitionState.familyCount).toBe(0);
    expect(transitionState.cookieKind).toBeNull();
    expect(writeAuthAudit).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ result: 'success' }),
    );
  });

  it('commits account and guarded family before consuming the pending Redis authority', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects([]);

    const res = await postJson('/verify-email', { token: 'x' }, { 'x-breeze-auth-transition': 'v1' });

    expect(res.status).toBe(200);
    expect(transitionState.familyCount).toBe(1);
    expect(transitionState.cookieKind).toBe('guarded');
    expect(transitionState.events).toContain('finish-commit');
    expect(consumePendingRegistration).toHaveBeenCalledOnce();
  });

  it('grants no duplicate authority when post-commit Redis deletion fails and the token is replayed', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(peekPendingRegistration)
      .mockResolvedValueOnce({ ...PENDING_RECORD })
      .mockResolvedValueOnce({ ...PENDING_RECORD });
    vi.mocked(consumePendingRegistration)
      .mockRejectedValueOnce(new Error('redis delete unavailable'))
      .mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects([]);

    const first = await postJson('/verify-email', { token: 'x' }, { 'x-breeze-auth-transition': 'v1' });
    expect(first.status).toBe(200);

    vi.mocked(db.select).mockReturnValueOnce(selectChain([{ id: 'u-1' }]) as never);
    const replay = await postJson('/verify-email', { token: 'x' }, { 'x-breeze-auth-transition': 'v1' });

    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ verified: false, status: 'sign_in' });
    expect(createPartner).toHaveBeenCalledOnce();
    expect(transitionState.familyCount).toBe(1);
    expect(consoleError).toHaveBeenCalledWith(
      '[verify-email] pending-registration delete failed after durable commit',
      expect.anything(),
    );
    consoleError.mockRestore();
  });

  it('uses guarded issuance for a headerless registration client regardless of the retired setting', async () => {
    transitionState.enforcement = true;
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects([]);

    const res = await postJson('/verify-email', { token: 'x' });

    expect(res.status).toBe(200);
    expect(createPartner).toHaveBeenCalledOnce();
    expect(transitionState.cookieKind).toBe('guarded');
    expect(transitionState.events).toContain('finish-commit');
    expect(transitionState.issuedFamilies).toEqual(['guarded-family-1']);
    expect(consumePendingRegistration).toHaveBeenCalledOnce();
  });

  it('returns 503 when redis is unavailable', async () => {
    vi.mocked(getRedis).mockReturnValueOnce(null as any);
    const res = await postJson('/verify-email', { token: 'x' });
    expect(res.status).toBe(503);
  });

  it('returns 429 when rate-limited, counting the refusal as a limited request (not a failed login) instead of writing an audit row', async () => {
    const onFailedLogin = vi.fn();
    const onAuthRateLimited = vi.fn();
    setAnomalyMetricsRecorder({ onFailedLogin, onAuthRateLimited });
    try {
      vi.mocked(rateLimiter).mockResolvedValueOnce({ allowed: false } as any);
      const res = await postJson('/verify-email', { token: 'x' });
      expect(res.status).toBe(429);
      expect(consumeVerificationToken).not.toHaveBeenCalled();
      expect(writeAuthAudit).not.toHaveBeenCalled();
      expect(onAuthRateLimited).toHaveBeenCalledWith('verify_email');
      expect(onFailedLogin).not.toHaveBeenCalled();
    } finally {
      setAnomalyMetricsRecorder(null);
    }
  });

  it('returns a GENERIC 400 that does not leak the reason when consume fails, but audits the real reason', async () => {
    vi.mocked(consumeVerificationToken).mockResolvedValueOnce({ ok: false, error: 'expired' });
    const res = await postJson('/verify-email', { token: 'x' });
    expect(res.status).toBe(400);
    const body = await res.json();
    // The public body is uniform — no 'expired' leak.
    expect(body).toEqual({ error: 'Invalid or expired verification link' });
    // ...but the audit still records the precise reason for forensics.
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'auth.email_verify_failed', reason: 'expired' })
    );
  });

  // Enumeration-oracle guard: 'address_changed' vs 'invalid' vs 'email_taken'
  // would tell the holder of a random token whether it existed and how it
  // failed. Every failure reason MUST produce one identical public body.
  it('every failure reason produces one identical public body', async () => {
    for (const reason of [
      'invalid',
      'expired',
      'consumed',
      'superseded',
      'address_changed',
      'no_pending_email',
      'email_taken',
    ] as const) {
      vi.mocked(consumeVerificationToken).mockResolvedValueOnce({ ok: false, error: reason });
      const res = await postJson('/verify-email', { token: 't' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid or expired verification link' });
    }
  });

  it('returns 200 with verified payload on signup success', async () => {
    vi.mocked(consumeVerificationToken).mockResolvedValueOnce({
      ok: true,
      purpose: 'signup',
      partnerId: 'p-1',
      userId: 'u-1',
      email: 'a@b.com',
      autoActivated: true,
    });

    const res = await postJson('/verify-email', { token: 'good' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      verified: true,
      partnerId: 'p-1',
      email: 'a@b.com',
      autoActivated: true,
    });
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'auth.email_verified', result: 'success', userId: 'u-1' })
    );
    // The signup path does NOT run the sign-out cleanup or completion notice.
    expect(runPostCommitCleanupMock).not.toHaveBeenCalled();
    expect(sendEmailChangedMock).not.toHaveBeenCalled();
  });

  it('email_change success: runs post-commit cleanup, sends completion notice to the OLD address, returns purpose', async () => {
    vi.mocked(consumeVerificationToken).mockResolvedValueOnce({
      ok: true,
      purpose: 'email_change',
      partnerId: 'p-1',
      userId: 'u-1',
      email: 'new@b.com',
      previousEmail: 'old@b.com',
      autoActivated: false,
    });

    const res = await postJson('/verify-email', { token: 'good' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ verified: true, purpose: 'email_change', email: 'new@b.com' });

    expect(runPostCommitCleanupMock).toHaveBeenCalledWith('u-1');
    // Completion notice goes to the OLD (abandoned) address, pending:false.
    expect(sendEmailChangedMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'old@b.com', newEmail: 'new@b.com', pending: false })
    );
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'auth.email.change.committed',
        result: 'success',
        userId: 'u-1',
      })
    );
  });

  it('rejects an empty token via Zod', async () => {
    const res = await postJson('/verify-email', { token: '' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe('POST /verify-email — signup password attempts', () => {
  let attemptStore: Map<string, string>;
  let signupHash: string;

  beforeAll(async () => {
    const actualPassword = await vi.importActual<typeof import('../../services/password')>('../../services/password');
    signupHash = await actualPassword.hashPassword('signup-password');
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    attemptStore = new Map();
    vi.mocked(getRedis).mockReturnValue({
      get: vi.fn(async (key: string) => attemptStore.get(key) ?? null),
      incr: vi.fn(async (key: string) => {
        const next = Number(attemptStore.get(key) ?? '0') + 1;
        attemptStore.set(key, String(next));
        return next;
      }),
      expire: vi.fn(async () => 1),
      del: vi.fn(async (key: string) => (attemptStore.delete(key) ? 1 : 0)),
      eval: vi.fn(async (script: string, _keys: number, key: string) => {
        const next = Number(attemptStore.get(key) ?? '0') + (script.includes("redis.call('DECR'") ? -1 : 1);
        if (next <= 0) attemptStore.delete(key); else attemptStore.set(key, String(next));
        return next;
      }),
    } as any);
    vi.mocked(rateLimiter).mockResolvedValue({ allowed: true } as any);
    vi.mocked(reserveAccountAttempt).mockResolvedValue({ allowed: true, count: 1, reachesLimit: false });
    const actual = await vi.importActual<typeof import('../../services/signupPasswordConfirmation')>(
      '../../services/signupPasswordConfirmation',
    );
    vi.mocked(checkSignupPassword).mockImplementation(actual.checkSignupPassword);
  });

  afterEach(() => {
    vi.mocked(checkSignupPassword).mockReset().mockResolvedValue({ ok: true });
    vi.mocked(peekPendingRegistration).mockReset().mockResolvedValue(null);
    vi.mocked(peekSignupPasswordConfirmation).mockReset().mockResolvedValue(null);
    vi.mocked(getRedis).mockReturnValue({} as any);
  });

  const PASSWORD_REQUIRED_BODY = {
    error: 'Enter the password you chose when signing up.',
    status: 'password_required',
  };
  const INVALID_LINK_BODY = { error: 'Invalid or expired verification link' };

  function existingAccount() {
    return { tokenHash: 'existing-token-hash', userId: 'u-9', email: 'owner@corp.com', name: 'Owner', passwordHash: signupHash };
  }

  it.each([
    [undefined, 'password_required'],
    ['wrong-password', 'password_mismatch'],
  ])('records a refused signup confirmation (%s) in the audit log as %s', async (password, reason) => {
    vi.mocked(peekPendingRegistration).mockResolvedValue({ ...PENDING_RECORD, passwordHash: signupHash });

    const res = await postJson('/verify-email', { token: 'p', password });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(PASSWORD_REQUIRED_BODY);
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'auth.email_verify_failed', result: 'failure', reason, email: 'new@corp.com' }),
    );
  });

  it(`retires a pending signup after ${SIGNUP_PASSWORD_MAX_ATTEMPTS} wrong passwords`, async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValue({ ...PENDING_RECORD, passwordHash: signupHash });

    const bodies: unknown[] = [];
    for (let i = 0; i < SIGNUP_PASSWORD_MAX_ATTEMPTS; i += 1) {
      const res = await postJson('/verify-email', { token: 'p', password: `wrong-${i}` });
      expect(res.status).toBe(400);
      bodies.push(await res.json());
    }

    expect(bodies.slice(0, -1)).toEqual(Array(SIGNUP_PASSWORD_MAX_ATTEMPTS - 1).fill(PASSWORD_REQUIRED_BODY));
    expect(bodies.at(-1)).toEqual(INVALID_LINK_BODY);
    expect(consumePendingRegistration).toHaveBeenCalledOnce();
    expect(createPartner).not.toHaveBeenCalled();
    expect(writeAuthAudit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'auth.email_verify_failed', reason: 'attempts_exhausted' }),
    );
  });

  it('counts a wrong password on an existing account toward its sign-in lockout', async () => {
    vi.mocked(peekSignupPasswordConfirmation).mockResolvedValue(existingAccount());

    const res = await postJson('/verify-email', { token: 'existing', password: 'wrong-password' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(PASSWORD_REQUIRED_BODY);
    expect(reserveAccountAttempt).toHaveBeenCalledWith(expect.anything(), 'owner@corp.com');
    expect(notifyAccountLocked).not.toHaveBeenCalled();
    expect(consumeVerificationToken).not.toHaveBeenCalled();
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'auth.email_verify_failed', reason: 'password_mismatch', userId: 'u-9' }),
    );
  });

  it('sends the lockout notice when a wrong password locks the existing account', async () => {
    vi.mocked(peekSignupPasswordConfirmation).mockResolvedValue(existingAccount());
    vi.mocked(reserveAccountAttempt).mockResolvedValue({ allowed: true, count: 5, reachesLimit: true });

    await postJson('/verify-email', { token: 'existing', password: 'wrong-password' });

    expect(notifyAccountLocked).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'u-9', email: 'owner@corp.com', name: 'Owner' },
      5,
    );
  });

  it('refuses a locked-out account even with the right password', async () => {
    vi.mocked(peekSignupPasswordConfirmation).mockResolvedValue(existingAccount());
    vi.mocked(reserveAccountAttempt).mockResolvedValue({ allowed: false, count: 6, reachesLimit: false });

    const res = await postJson('/verify-email', { token: 'existing', password: 'signup-password' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(PASSWORD_REQUIRED_BODY);
    expect(consumeVerificationToken).not.toHaveBeenCalled();
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'auth.email_verify_failed', reason: 'account_locked', userId: 'u-9' }),
    );
  });

  it('keeps the signup link usable while the existing account is locked out', async () => {
    vi.mocked(peekSignupPasswordConfirmation).mockResolvedValue(existingAccount());
    vi.mocked(reserveAccountAttempt).mockResolvedValue({ allowed: false, count: 6, reachesLimit: false });

    for (let i = 0; i < SIGNUP_PASSWORD_MAX_ATTEMPTS + 1; i += 1) {
      const res = await postJson('/verify-email', { token: 'existing', password: 'signup-password' });
      expect(await res.json()).toEqual(PASSWORD_REQUIRED_BODY);
    }

    expect(retireVerificationToken).not.toHaveBeenCalled();
    expect(consumeVerificationToken).not.toHaveBeenCalled();
  });

  it(`retires an existing account's signup link after ${SIGNUP_PASSWORD_MAX_ATTEMPTS} wrong passwords`, async () => {
    vi.mocked(peekSignupPasswordConfirmation).mockResolvedValue(existingAccount());

    let last: Response | undefined;
    for (let i = 0; i < SIGNUP_PASSWORD_MAX_ATTEMPTS; i += 1) {
      last = await postJson('/verify-email', { token: 'existing', password: `wrong-${i}` });
    }

    expect(await last!.json()).toEqual(INVALID_LINK_BODY);
    expect(retireVerificationToken).toHaveBeenCalledWith('existing');
    expect(consumeVerificationToken).not.toHaveBeenCalled();
  });

  it('answers 503 and keeps the link when the attempt counter is unreachable', async () => {
    vi.mocked(peekSignupPasswordConfirmation).mockResolvedValue(existingAccount());
    const redis = vi.mocked(getRedis)() as any;
    redis.eval.mockRejectedValueOnce(new Error('redis down'));

    const res = await postJson('/verify-email', { token: 'existing', password: 'signup-password' });

    expect(res.status).toBe(503);
    expect(retireVerificationToken).not.toHaveBeenCalled();
    expect(consumeVerificationToken).not.toHaveBeenCalled();
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'auth.email_verify_failed', reason: 'check_unavailable', userId: 'u-9' }),
    );
  });

  it('claims an existing account link with the hash the password was verified against', async () => {
    vi.mocked(peekSignupPasswordConfirmation).mockResolvedValue(existingAccount());
    vi.mocked(consumeVerificationToken).mockResolvedValueOnce({
      ok: true, purpose: 'signup', partnerId: 'p-1', userId: 'u-9', email: 'owner@corp.com', autoActivated: false,
    });

    const res = await postJson('/verify-email', { token: 'existing', password: 'signup-password' });

    expect(res.status).toBe(200);
    expect(consumeVerificationToken).toHaveBeenCalledWith('existing', { confirmedPasswordHash: signupHash });
  });
});

describe('POST /verify-email — SR2-21 pending-registration finalization (step 2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.update).mockReset();
    vi.mocked(rateLimiter).mockResolvedValue({ allowed: true } as never);
    vi.mocked(getRedis).mockReturnValue({} as never);
    vi.mocked(createPartner).mockResolvedValue({
      partnerId: 'p-1', orgId: 'o-1', adminUserId: 'u-1', adminRoleId: 'r-1', siteId: 's-1', mcpOrigin: false,
    } as never);
    transitionState.finishError = null;
    transitionState.enforcement = false;
    transitionState.cookieKind = null;
    transitionState.familyCount = 0;
    transitionState.issuedFamilies = [];
    transitionState.revokedFamilies = [];
    transitionState.installedFamilyId = null;
    transitionState.activationObservedFamilyCount = null;
    transitionState.events = [];
  });

  it('hands the stored time zone of the sign-up to the new account', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD, timezone: 'America/Denver' });
    primeFinalizeSelects();
    const res = await postJson('/verify-email', { token: 'with-zone' });
    expect(res.status).toBe(200);
    expect(vi.mocked(createPartner).mock.calls[0]![0].timezone).toBe('America/Denver');
  });

  it('creates the account without a time zone when the record has none', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects();
    const res = await postJson('/verify-email', { token: 'without-zone' });
    expect(res.status).toBe(200);
    expect(vi.mocked(createPartner).mock.calls[0]![0].timezone).toBeUndefined();
  });

  it('resolves a record with neither intent nor selection to the cloud intent only when creating a new account, including its billing hook', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects();
    vi.mocked(dispatchHook).mockResolvedValueOnce(null);
    const res = await postJson('/verify-email', { token: 'old-pending' });
    const purchaseSelection = { intent: 'cloud' };
    expect(res.status).toBe(200);
    expect(createPartner).toHaveBeenCalledWith(expect.objectContaining({ purchaseSelection, status: 'pending' }), expect.objectContaining({ tx: expect.anything() }));
    expect(dispatchHook).toHaveBeenCalledWith('registration', 'p-1', expect.objectContaining({ purchaseSelection }));
    expect((await res.json()).redirectUrl).toBe('/billing/plans');
  });

  it('maps an old record carrying the launch tuple to the cloud intent', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD, purchaseSelection: { catalogVersion: 'launch-2026-10', capacity: 500, billingPeriod: 'annual' } });
    primeFinalizeSelects();
    vi.mocked(dispatchHook).mockResolvedValueOnce(null);
    const res = await postJson('/verify-email', { token: 'old-tuple' });
    expect(res.status).toBe(200);
    expect(createPartner).toHaveBeenCalledWith(expect.objectContaining({ purchaseSelection: { intent: 'cloud' } }), expect.anything());
    expect(dispatchHook).toHaveBeenCalledWith('registration', 'p-1', expect.objectContaining({ purchaseSelection: { intent: 'cloud' } }));
  });

  it('does not infer launch intent for an old pending snapshot belonging to an existing user', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects([{ id: 'existing-user' }]);
    const res = await postJson('/verify-email', { token: 'existing-old-pending' });
    expect(await res.json()).toEqual({ verified: false, status: 'sign_in' });
    expect(createPartner).not.toHaveBeenCalled();
    expect(dispatchHook).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('commits selected intent with account authority and recovers the billing redirect when the hook is unavailable', async () => {
    const purchaseSelection = { intent: 'wisp' as const, offer: 'founding' };
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD, signupIntent: purchaseSelection });
    primeFinalizeSelects();
    vi.mocked(dispatchHook).mockResolvedValueOnce(null);
    const res = await postJson('/verify-email', { token: 'other-device' });
    expect(res.status).toBe(200);
    expect(createPartner).toHaveBeenCalledWith(expect.objectContaining({ purchaseSelection, status: 'pending' }), expect.objectContaining({ tx: expect.anything() }));
    expect(dispatchHook).toHaveBeenCalledWith('registration', 'p-1', expect.objectContaining({ purchaseSelection }));
    expect((await res.json()).redirectUrl).toBe('/billing/plans');
  });

  it('preserves an explicit pending review hold with no checkout action or redirect', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD, signupIntent: { intent: 'cloud', offer: 'founding' } });
    primeFinalizeSelects();
    vi.mocked(dispatchHook).mockResolvedValueOnce({ status: 'pending', message: 'Your account is under review.' });
    const res = await postJson('/verify-email', { token: 'review' });
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('redirectUrl');
  });

  it.each(['suspended', 'churned'])('does not bypass an explicit %s hook hold with a selected billing fallback', async (status) => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD, signupIntent: { intent: 'cloud' } });
    primeFinalizeSelects();
    vi.mocked(dispatchHook).mockResolvedValueOnce({ status });
    const res = await postJson('/verify-email', { token: 'hold' });
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('redirectUrl');
  });

  it('returns the normalized signupIntent, never a purchaseSelection, for a legacy launch-tuple record on the sign_in path', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD, purchaseSelection: { catalogVersion: 'launch-2026-10', capacity: 1000, billingPeriod: 'annual' } });
    primeFinalizeSelects([{ id: 'existing-user' }]);
    const res = await postJson('/verify-email', { token: 'existing-legacy' });
    const body = await res.json();
    expect(body).toEqual({ verified: false, status: 'sign_in', signupIntent: { intent: 'cloud' } });
    expect(Object.hasOwn(body, 'purchaseSelection')).toBe(false);
  });

  it('does not overwrite existing accounts with intent from a replay or concurrent signup', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD, signupIntent: { intent: 'wisp', offer: 'founding' } });
    primeFinalizeSelects([{ id: 'existing-user' }]);
    const res = await postJson('/verify-email', { token: 'existing' });
    expect(await res.json()).toEqual({ verified: false, status: 'sign_in', signupIntent: { intent: 'wisp', offer: 'founding' } });
    expect(createPartner).not.toHaveBeenCalled();
    expect(dispatchHook).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('audits signup probation once under enforce and not under shadow', async () => {
    const previousMode = process.env.PARTNER_TRUST_MODE;
    try {
      process.env.PARTNER_TRUST_MODE = 'enforce';
      vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
      primeFinalizeSelects([], 'probation');

      const enforceResponse = await postJson('/verify-email', { token: 'enforce' });

      expect(enforceResponse.status).toBe(200);
      expect(createAuditLog).toHaveBeenCalledOnce();
      expect(createAuditLog).toHaveBeenCalledWith({
        orgId: null,
        actorType: 'system',
        actorId: '00000000-0000-0000-0000-000000000000',
        action: 'partner.trust.probation',
        resourceType: 'partner',
        resourceId: 'p-1',
        result: 'success',
        details: { reason: 'signup', from: null, to: 'probation' },
      });

      vi.mocked(createAuditLog).mockClear();
      process.env.PARTNER_TRUST_MODE = 'shadow';
      vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
      primeFinalizeSelects([]);

      const shadowResponse = await postJson('/verify-email', { token: 'shadow' });

      expect(shadowResponse.status).toBe(200);
      expect(createAuditLog).not.toHaveBeenCalled();
    } finally {
      if (previousMode === undefined) delete process.env.PARTNER_TRUST_MODE;
      else process.env.PARTNER_TRUST_MODE = previousMode;
    }
  });

  it('returns 200 with successful response and cookies when probation audit log write fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const previousMode = process.env.PARTNER_TRUST_MODE;
    try {
      process.env.PARTNER_TRUST_MODE = 'enforce';
      vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
      primeFinalizeSelects([], 'probation');
      vi.mocked(createAuditLog).mockRejectedValueOnce(new Error('audit service down'));

      const res = await postJson('/verify-email', { token: 'raw' }, { 'x-breeze-auth-transition': 'v1' });

      expect(res.status).toBe(200);
      expect(transitionState.cookieKind).toBe('guarded');
      expect(transitionState.installedFamilyId).toBe('guarded-family-1');
      const body = await res.json();
      expect(body.verified).toBe(true);
      expect(body.user.id).toBe('u-1');
      expect(consoleError).toHaveBeenCalledWith(
        '[VerifyEmail] trust probation audit write failed',
        expect.anything(),
      );
    } finally {
      if (previousMode === undefined) delete process.env.PARTNER_TRUST_MODE;
      else process.env.PARTNER_TRUST_MODE = previousMode;
      consoleError.mockRestore();
    }
  });

  it('a pending-registration token creates the partner with the STEP-1 attribution, not the click IP', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects([]);

    const res = await postJson('/verify-email', { token: 'raw' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.verified).toBe(true);
    // createPartner receives the STEP-1 IP/UA parked in Redis — never the
    // verification click's IP (a mail scanner would poison the abuse corpus).
    expect(vi.mocked(createPartner)).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: { mcp: false, ip: '203.0.113.7', userAgent: 'Mozilla/5.0 (signup)' },
      }),
      expect.objectContaining({ tx: expect.anything() }),
    );
  });

  it('fire-and-forgets signup IP classification after the partner commit', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('shadow');
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects([]);

    const res = await postJson('/verify-email', { token: 'raw' });
    expect(res.status).toBe(200);
    expect(enqueueIpClassify).toHaveBeenCalledWith({
      kind: 'partner', partnerId: 'p-1', ip: '203.0.113.7',
    });
  });

  it('a second click on the same token is a no-op (single-winner GETDEL falls through to generic 400)', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce(null);
    vi.mocked(consumeVerificationToken).mockResolvedValueOnce({ ok: false, error: 'invalid' });

    const res = await postJson('/verify-email', { token: 'raw' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid or expired verification link' });
    expect(vi.mocked(createPartner)).not.toHaveBeenCalled();
  });

  it('the address was registered while the link sat in the mailbox: directs the owner to sign in, creates nothing', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    // Uniqueness re-check finds a now-existing user.
    vi.mocked(db.select).mockReturnValueOnce(selectChain([{ id: 'existing-u' }]) as never);

    const res = await postJson('/verify-email', { token: 'raw' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ verified: false, status: 'sign_in' });
    expect(vi.mocked(createPartner)).not.toHaveBeenCalled();
  });

  it('maps a cross-binding loser with a postgres.js slug constraint_name to sign_in without second authority', async () => {
    vi.mocked(peekPendingRegistration)
      .mockResolvedValueOnce({ ...PENDING_RECORD })
      .mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects([]);
    const winnerResponse = await postJson('/verify-email', { token: 'raw' }, {
      'x-breeze-auth-transition': 'v1',
      'x-test-auth-binding': 'a'.repeat(64),
    });
    expect(winnerResponse.status).toBe(200);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectChain([]) as never)
      .mockReturnValueOnce(selectChain([{ id: 'u-1' }]) as never);
    vi.mocked(createPartner).mockRejectedValueOnce({
      cause: {
        code: '23505',
        constraint_name: 'partners_slug_unique',
      },
    });
    const loserResponse = await postJson('/verify-email', { token: 'raw' }, {
      'x-breeze-auth-transition': 'v1',
      'x-test-auth-binding': 'b'.repeat(64),
    });

    expect(loserResponse.status).toBe(200);
    expect(await loserResponse.json()).toEqual({ verified: false, status: 'sign_in' });
    expect(transitionState.familyCount).toBe(1);
    expect(transitionState.issuedFamilies).toEqual(['guarded-family-1']);
    expect(beginAuthIssuance).toHaveBeenCalledWith({ kind: 'browser', value: 'a'.repeat(64) });
    expect(beginAuthIssuance).toHaveBeenCalledWith({ kind: 'browser', value: 'b'.repeat(64) });
  });

  it('echoes the recorded signupIntent when a cross-binding loser maps to sign_in', async () => {
    vi.mocked(peekPendingRegistration)
      .mockResolvedValueOnce({ ...PENDING_RECORD })
      .mockResolvedValueOnce({ ...PENDING_RECORD, signupIntent: { intent: 'wisp', offer: 'founding' } });
    primeFinalizeSelects([]);
    const winnerResponse = await postJson('/verify-email', { token: 'raw' }, {
      'x-breeze-auth-transition': 'v1',
      'x-test-auth-binding': 'a'.repeat(64),
    });
    expect(winnerResponse.status).toBe(200);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectChain([]) as never)
      .mockReturnValueOnce(selectChain([{ id: 'u-1' }]) as never);
    vi.mocked(createPartner).mockRejectedValueOnce({
      cause: {
        code: '23505',
        constraint_name: 'partners_slug_unique',
      },
    });
    const loserResponse = await postJson('/verify-email', { token: 'raw' }, {
      'x-breeze-auth-transition': 'v1',
      'x-test-auth-binding': 'b'.repeat(64),
    });

    expect(loserResponse.status).toBe(200);
    expect(await loserResponse.json()).toEqual({ verified: false, status: 'sign_in', signupIntent: { intent: 'wisp', offer: 'founding' } });
  });

  it('maps a 23505 with no durable email winner to a retryable conflict and leaves Redis untouched', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    vi.mocked(db.select)
      .mockReturnValueOnce(selectChain([]) as never)
      .mockReturnValueOnce(selectChain([]) as never);
    vi.mocked(createPartner).mockRejectedValueOnce({
      code: '23505',
      constraint_name: 'partners_slug_unique',
    });

    const response = await postJson('/verify-email', { token: 'raw' }, {
      'x-breeze-auth-transition': 'v1',
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Authentication temporarily unavailable' });
    expect(consumePendingRegistration).not.toHaveBeenCalled();
    expect(transitionState.familyCount).toBe(0);
  });

  it('revokes and replaces the initial guarded family after headerless hook activation', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects([]);
    vi.mocked(dispatchHook).mockResolvedValueOnce({ status: 'active' } as never);

    const response = await postJson('/verify-email', { token: 'raw' });

    expect(response.status).toBe(200);
    expect(transitionState.activationObservedFamilyCount).toBe(1);
    expect(transitionState.issuedFamilies).toEqual(['guarded-family-1', 'guarded-family-2']);
    expect(transitionState.revokedFamilies).toContain('guarded-family-1');
    expect(transitionState.revokedFamilies).not.toContain('guarded-family-2');
    expect(transitionState.installedFamilyId).toBe('guarded-family-2');
    expect(transitionState.cookieKind).toBe('guarded');
  });

  it('revokes the initial guarded family and installs only its replacement after hook activation', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects([]);
    vi.mocked(dispatchHook).mockResolvedValueOnce({ status: 'active' } as never);

    const response = await postJson('/verify-email', { token: 'raw' }, {
      'x-breeze-auth-transition': 'v1',
    });

    expect(response.status).toBe(200);
    expect(transitionState.activationObservedFamilyCount).toBe(1);
    expect(transitionState.issuedFamilies).toEqual(['guarded-family-1', 'guarded-family-2']);
    expect(transitionState.revokedFamilies).toContain('guarded-family-1');
    expect(transitionState.revokedFamilies).not.toContain('guarded-family-2');
    expect(transitionState.installedFamilyId).toBe('guarded-family-2');
    expect(transitionState.cookieKind).toBe('guarded');
  });

  it('locks active families in sorted order before non-activation guarded revocation', async () => {
    vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
    primeFinalizeSelects([]);
    vi.mocked(dispatchHook).mockResolvedValueOnce({ status: 'suspended' } as never);

    const response = await postJson('/verify-email', { token: 'raw' }, {
      'x-breeze-auth-transition': 'v1',
    });

    expect(response.status).toBe(200);
    expect(transitionState.events.indexOf('lock:families')).toBeGreaterThan(-1);
    expect(transitionState.events.indexOf('lock:families')).toBeLessThan(
      transitionState.events.indexOf('revoke:families'),
    );
  });

  // Regression cover for the #542 (2026-05-01) fallout: the banner write used to
  // be nested inside `hookStatus !== rowStatus`, so once hosted partners were
  // created `pending` — matching what breeze-billing's hook returns — the
  // "Choose a Plan" CTA stopped being persisted. The inactive screen then fell
  // back to "Your account is being set up. Please check back shortly." with no
  // way to pay, for 144 partners across both regions.
  describe('registration hook banner', () => {
    const HOSTED_HOOK = {
      status: 'pending',
      message: 'Welcome! Choose a plan to get started with Breeze.',
      actionUrl: 'https://us.2breeze.app/billing/plans',
      actionLabel: 'Choose a Plan',
      redirectUrl: '/billing/plans',
    };

    it('persists the banner when the hook AGREES with the status already created', async () => {
      vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
      const set = primeFinalizeSelectsWithSetSpy([]);
      vi.mocked(dispatchHook).mockResolvedValueOnce(HOSTED_HOOK as never);

      const res = await postJson('/verify-email', { token: 'raw' });
      expect(res.status).toBe(200);

      const settingsWrite = findSettingsWrite(set);
      expect(settingsWrite).toBeDefined();
      // Status matched, so the UPDATE must NOT try to change it.
      expect(settingsWrite).not.toHaveProperty('status');
      expect((await res.json()).partner.status).toBe('pending');
    });

    it('activates transactionally and persists the banner separately when the hook overrides status', async () => {
      vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
      const set = primeFinalizeSelectsWithSetSpy([]);
      vi.mocked(dispatchHook).mockResolvedValueOnce({ ...HOSTED_HOOK, status: 'active' } as never);

      const res = await postJson('/verify-email', { token: 'raw' });
      expect(res.status).toBe(200);

      const settingsWrite = findSettingsWrite(set);
      expect(settingsWrite).toBeDefined();
      expect(settingsWrite).not.toHaveProperty('status');
      expect(activatePendingPartnerAndInvalidateSessions).toHaveBeenCalledOnce();
      // effectiveStatus must reach the client, not the pre-hook row status.
      expect((await res.json()).partner.status).toBe('active');
    });

    it('keeps the banner but ignores an invalid status', async () => {
      vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
      const set = primeFinalizeSelectsWithSetSpy([]);
      vi.mocked(dispatchHook).mockResolvedValueOnce({ ...HOSTED_HOOK, status: 'bogus' } as never);

      const res = await postJson('/verify-email', { token: 'raw' });
      expect(res.status).toBe(200);

      const settingsWrite = findSettingsWrite(set);
      expect(settingsWrite).toBeDefined();
      expect(settingsWrite).not.toHaveProperty('status');
      expect((await res.json()).partner.status).toBe('pending');
    });

    it('drops a javascript: actionUrl but keeps the rest of the banner', async () => {
      vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
      const set = primeFinalizeSelectsWithSetSpy([]);
      vi.mocked(dispatchHook).mockResolvedValueOnce({
        ...HOSTED_HOOK,
        actionUrl: 'javascript:alert(1)',
      } as never);

      const res = await postJson('/verify-email', { token: 'raw' });
      expect(res.status).toBe(200);

      const settingsWrite = findSettingsWrite(set);
      expect(settingsWrite).toBeDefined();
      const payload = JSON.stringify(settingsWrite!.settings);
      expect(payload).not.toContain('javascript:');
      expect(payload).toContain('statusMessage');
    });

    it.each([
      ['//evil.com', 'protocol-relative'],
      ['/\\evil.com', 'backslash normalized to protocol-relative'],
      ['https://evil.com/x', 'absolute'],
      ['/billing /plans', 'embedded control character'],
    ])('drops an unsafe redirectUrl (%s — %s)', async (redirectUrl) => {
      vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
      primeFinalizeSelectsWithSetSpy([]);
      vi.mocked(dispatchHook).mockResolvedValueOnce({ ...HOSTED_HOOK, redirectUrl } as never);

      const res = await postJson('/verify-email', { token: 'raw' });
      expect(res.status).toBe(200);
      expect(await res.json()).not.toHaveProperty('redirectUrl');
    });

    it('passes through a safe single-slash redirectUrl', async () => {
      vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
      primeFinalizeSelectsWithSetSpy([]);
      vi.mocked(dispatchHook).mockResolvedValueOnce(HOSTED_HOOK as never);

      const res = await postJson('/verify-email', { token: 'raw' });
      expect((await res.json()).redirectUrl).toBe('/billing/plans');
    });

    it('issues no settings write when the hook returns nothing', async () => {
      vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
      const set = primeFinalizeSelectsWithSetSpy([]);
      vi.mocked(dispatchHook).mockResolvedValueOnce(null as never);

      const res = await postJson('/verify-email', { token: 'raw' });
      expect(res.status).toBe(200);

      // The two email-verification stamps still happen; nothing carries settings.
      expect(findSettingsWrite(set)).toBeUndefined();
      expect(set.mock.calls.length).toBeGreaterThan(0);
    });

    it('still returns 200 with the committed activation when the later banner UPDATE throws', async () => {
      vi.mocked(peekPendingRegistration).mockResolvedValueOnce({ ...PENDING_RECORD });
      vi.mocked(db.select)
        .mockReturnValueOnce(selectChain([]) as never)
        .mockReturnValueOnce(selectChain([{ id: 'p-1', name: 'Acme', slug: 'acme', plan: 'free', status: 'pending', settings: {} }]) as never)
        .mockReturnValueOnce(selectChain([{ id: 'u-1', email: 'new@corp.com', name: 'A', mfaEnabled: false }]) as never)
        .mockReturnValueOnce(selectChain([{ forceMfa: false }]) as never);
      // First two updates (the email stamps) succeed; the hook write rejects.
      let call = 0;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation(() => ({
          where: vi.fn().mockImplementation(() => {
            call += 1;
            return call > 2 ? Promise.reject(new Error('boom')) : Promise.resolve(undefined);
          }),
        })),
      } as never);
      vi.mocked(dispatchHook).mockResolvedValueOnce({ ...HOSTED_HOOK, status: 'active' } as never);

      const res = await postJson('/verify-email', { token: 'raw' });
      expect(res.status).toBe(200);
      // Activation committed in its own transaction before the best-effort
      // banner write, so a banner failure cannot roll status back to pending.
      expect((await res.json()).partner.status).toBe('active');
    });
  });
});

describe('POST /resend-verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(rateLimiter).mockResolvedValue({ allowed: true } as any);
    vi.mocked(getRedis).mockReturnValue({} as any);
    sendVerificationEmailMock.mockClear();
  });

  it('returns 400 already_verified when emailVerifiedAt is already set', async () => {
    vi.mocked(db.select).mockReturnValueOnce(
      selectChain([
        {
          id: 'u-1',
          email: 'a@b.com',
          name: 'Admin',
          partnerId: 'p-1',
          emailVerifiedAt: new Date(),
        },
      ]) as any
    );

    const res = await postJson('/resend-verification', {});
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toEqual({ error: 'already_verified' });
    expect(generateVerificationToken).not.toHaveBeenCalled();
    expect(sendVerificationEmailMock).not.toHaveBeenCalled();
  });

  it('returns 429 with retryAfterSeconds when the per-minute limit is hit', async () => {
    const resetAt = new Date(Date.now() + 30_000);
    vi.mocked(rateLimiter).mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetAt,
    } as any);
    const res = await postJson('/resend-verification', {});
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBeTruthy();
    const body = await res.json();
    expect(body.window).toBe('minute');
    expect(typeof body.retryAfterSeconds).toBe('number');
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(generateVerificationToken).not.toHaveBeenCalled();
  });

  it('returns 429 with hour-window retryAfter when the per-hour limit is hit', async () => {
    const minuteResetAt = new Date(Date.now() + 30_000);
    const hourResetAt = new Date(Date.now() + 30 * 60_000);
    vi.mocked(rateLimiter)
      .mockResolvedValueOnce({ allowed: true, remaining: 0, resetAt: minuteResetAt } as any)
      .mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: hourResetAt } as any);
    const res = await postJson('/resend-verification', {});
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.window).toBe('hour');
    expect(body.retryAfterSeconds).toBeGreaterThan(60);
    expect(generateVerificationToken).not.toHaveBeenCalled();
  });

  it('returns 404 when the user row is missing', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectChain([]) as any);
    const res = await postJson('/resend-verification', {});
    expect(res.status).toBe(404);
  });

  it('invalidates open tokens, issues a new one, sends the email, and audits success', async () => {
    vi.mocked(db.select).mockReturnValueOnce(
      selectChain([
        {
          id: 'u-1',
          email: 'a@b.com',
          name: 'Admin',
          partnerId: 'p-1',
          emailVerifiedAt: null,
        },
      ]) as any
    );

    const res = await postJson('/resend-verification', {});
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ sent: true });

    expect(invalidateOpenTokens).toHaveBeenCalledWith('u-1');
    expect(generateVerificationToken).toHaveBeenCalledWith({
      partnerId: 'p-1',
      userId: 'u-1',
      email: 'a@b.com',
    });
    expect(sendVerificationEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'a@b.com',
        name: 'Admin',
        verificationUrl: expect.stringContaining('/auth/verify-email?token=fresh-token'),
      })
    );
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'auth.verification_resent', result: 'success' })
    );
  });

  it('returns 503 when the email service is unconfigured', async () => {
    vi.mocked(db.select).mockReturnValueOnce(
      selectChain([
        {
          id: 'u-1',
          email: 'a@b.com',
          name: 'Admin',
          partnerId: 'p-1',
          emailVerifiedAt: null,
        },
      ]) as any
    );
    vi.mocked(getEmailService).mockReturnValueOnce(null as any);

    const res = await postJson('/resend-verification', {});
    expect(res.status).toBe(503);
  });

  it('returns 500 when sendVerificationEmail throws', async () => {
    vi.mocked(db.select).mockReturnValueOnce(
      selectChain([
        {
          id: 'u-1',
          email: 'a@b.com',
          name: 'Admin',
          partnerId: 'p-1',
          emailVerifiedAt: null,
        },
      ]) as any
    );
    sendVerificationEmailMock.mockRejectedValueOnce(new Error('Resend down'));

    const res = await postJson('/resend-verification', {});
    expect(res.status).toBe(500);
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'auth.verification_resent', result: 'failure' })
    );
  });
});
