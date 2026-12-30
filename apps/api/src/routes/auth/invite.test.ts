import { beforeEach, describe, expect, it, vi } from 'vitest';

const transitionState = vi.hoisted(() => {
  class AuthBindingRotationRequiredError extends Error {
    constructor(readonly replacement: { kind: 'browser'; value: string }) {
      super('rotation required');
    }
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
    events: [] as string[],
    beginCalls: 0,
    cancelCalls: 0,
    enforcement: false,
  };
});

const routeState = vi.hoisted(() => ({
  user: {
    id: '00000000-0000-4000-8000-000000000001',
    email: 'invitee@example.com',
    name: 'Invitee',
    status: 'invited',
    passwordHash: null as string | null,
    authEpoch: 3,
    mfaEpoch: 2,
    mfaEnabled: false,
  },
  // Effective MFA policy the route resolves for the invitee's session scope.
  policyRequired: false,
  // Simulates the effective-settings read throwing inside getEffectiveMfaPolicy.
  policySettingsReadFails: false,
  policyCalls: [] as unknown[],
  minted: [] as Array<{ mfa: boolean; mfaSrc?: string }>,
  redis: new Map<string, string>(),
  familyCount: 0,
  oldFamilyRevoked: false,
  cookieKind: null as 'guarded' | 'legacy' | null,
  replacement: null as string | null,
  legacyMetric: [] as string[],
}));

function userRows() {
  return routeState.user ? [{ ...routeState.user }] : [];
}

function selectChain(rows: () => unknown[]) {
  const terminal = Promise.resolve(rows()) as Promise<unknown[]> & {
    limit: () => unknown;
    for: () => Promise<unknown[]>;
  };
  terminal.for = vi.fn(async () => rows());
  terminal.limit = vi.fn(() => terminal);
  const chain = {
    from: vi.fn(() => chain),
    leftJoin: vi.fn(() => chain),
    where: vi.fn(() => terminal),
    limit: vi.fn(() => terminal),
  };
  return chain;
}

function updateChain() {
  let values: Record<string, unknown> = {};
  const returning = vi.fn(async () => {
    if (values.passwordHash !== undefined) {
      Object.assign(routeState.user, values);
    }
    return [{ id: routeState.user.id }];
  });
  const chain = {
    set: vi.fn((next: Record<string, unknown>) => {
      values = next;
      return chain;
    }),
    where: vi.fn(() => ({ returning })),
  };
  return chain;
}

const fakeTx = {
  select: vi.fn(() => selectChain(userRows)),
  update: vi.fn(() => updateChain()),
};

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => selectChain(userRows)),
    update: vi.fn(() => updateChain()),
    transaction: vi.fn(async (callback: (tx: typeof fakeTx) => unknown) => callback(fakeTx)),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => unknown) => fn()),
  runOutsideDbContext: vi.fn(async (fn: () => unknown) => fn()),
}));

vi.mock('../../db/schema', () => ({
  users: {
    id: 'users.id', email: 'users.email', name: 'users.name', status: 'users.status',
    authEpoch: 'users.authEpoch', mfaEpoch: 'users.mfaEpoch', mfaEnabled: 'users.mfaEnabled',
  },
  partners: { id: 'partners.id', name: 'partners.name' },
  organizations: { id: 'organizations.id', name: 'organizations.name' },
}));

const redis = {
  get: vi.fn(async (key: string) => routeState.redis.get(key) ?? null),
  ttl: vi.fn(async (key: string) => (routeState.redis.has(key) ? 604_800 : -2)),
  del: vi.fn(async (key: string) => {
    transitionState.events.push(`redis-del:${key}`);
    return routeState.redis.delete(key) ? 1 : 0;
  }),
  // Compare-and-delete: removes the key only while it still holds the expected value.
  eval: vi.fn(async (_script: string, _keys: number, key: string, expected: string) => {
    if (routeState.redis.get(key) !== expected) return 0;
    transitionState.events.push(`redis-del:${key}`);
    return routeState.redis.delete(key) ? 1 : 0;
  }),
};

vi.mock('../../services', async () => {
  const { combineMfaPolicyFacts } = await vi.importActual<typeof import('../../services/mfaPolicy')>('../../services/mfaPolicy');
  return {
  hashPassword: vi.fn(async () => 'new-password-hash'),
  isPasswordStrong: vi.fn(() => ({ valid: true, errors: [] })),
  getRedis: vi.fn(() => redis),
  rateLimiter: vi.fn(async () => ({ allowed: true })),
  createTokenPair: vi.fn(async () => ({
    accessToken: 'old-access', refreshToken: 'old-refresh', refreshJti: 'old-jti', expiresInSeconds: 900,
  })),
  mintRefreshTokenFamily: vi.fn(async () => {
    routeState.familyCount += 1;
    return 'old-family';
  }),
  bindRefreshJtiToFamily: vi.fn(async () => undefined),
  getUserEpochs: vi.fn(async () => ({ authEpoch: routeState.user.authEpoch, mfaEpoch: routeState.user.mfaEpoch })),
  getEffectiveMfaPolicy: vi.fn(async (input: unknown, opts?: { failClosed?: boolean; failClosedMethods?: boolean }) => {
    routeState.policyCalls.push({ input, opts });
    if (routeState.policySettingsReadFails) {
      // The verdict the real resolver reaches when its settings read fails,
      // honouring whatever failClosed option the route passed.
      return combineMfaPolicyFacts({
        roleForceMfa: false,
        security: undefined,
        settingsUnavailable: true,
        failClosed: opts?.failClosed === true,
        failClosedMethods: opts?.failClosedMethods === true,
      });
    }
    return {
      required: routeState.policyRequired,
      allowedMethods: { totp: true, sms: true, passkey: true },
      pendingEnrollment: null,
      source: { roleForceMfa: false, settingsRequireMfa: routeState.policyRequired, killSwitchOff: false, graceWindow: 'none' },
    };
  }),
  };
});

// No link of this version unless a test stores one, so a token is looked up in
// Redis, as an invitation of an earlier version.
vi.mock('../../services/mailLinks/store', async () => (await import('../../testUtils/fakeMailLinkStore')).fakeMailLinkStore);

vi.mock('../../services/authBrowserTransition', () => ({
  AuthBindingRotationRequiredError: transitionState.AuthBindingRotationRequiredError,
  AuthBindingUnavailableError: transitionState.AuthBindingUnavailableError,
  AuthIssuanceCapabilityError: transitionState.AuthIssuanceCapabilityError,
  AuthIssuanceConflictError: transitionState.AuthIssuanceConflictError,
  beginAuthIssuance: vi.fn(async () => {
    transitionState.beginCalls += 1;
    transitionState.events.push('admit');
    return { transitionId: 'transition-1', generation: 1, operationId: 'operation-1' };
  }),
  cancelAuthIssuance: vi.fn(async () => {
    transitionState.cancelCalls += 1;
  }),
  finishAuthIssuance: vi.fn(async (_capability: unknown, callback: (tx: typeof fakeTx) => Promise<unknown>) => {
    transitionState.events.push('finish-start');
    if (transitionState.finishError) throw transitionState.finishError;
    const result = await callback(fakeTx);
    transitionState.events.push('finish-commit');
    return result;
  }),
}));

vi.mock('../../services/userSession', () => ({
  authBrowserTransitionsEnforced: vi.fn(() => transitionState.enforcement),
  issueUserSession: vi.fn(async (identity: { mfa: boolean; mfaSrc?: string }, options: { expectedEpochs: { authEpoch: number; mfaEpoch: number } }) => {
    routeState.minted.push({ mfa: identity.mfa, mfaSrc: identity.mfaSrc });
    expect(options.expectedEpochs).toEqual({
      authEpoch: routeState.user.authEpoch,
      mfaEpoch: routeState.user.mfaEpoch,
    });
    transitionState.events.push('issue-guarded');
    routeState.familyCount += 1;
    return {
      accessToken: 'guarded-access', refreshToken: 'guarded-refresh', refreshJti: 'guarded-jti',
      expiresInSeconds: 900, familyId: 'guarded-family', transitionId: 'transition-1', generation: 1,
    };
  }),
  issueUserSessionLegacyDuringTransition: vi.fn(async () => {
    transitionState.events.push('issue-legacy');
    routeState.familyCount += 1;
    return {
      accessToken: 'legacy-access', refreshToken: 'legacy-refresh', refreshJti: 'legacy-jti',
      expiresInSeconds: 900, familyId: 'legacy-family',
    };
  }),
  bindIssuedUserSession: vi.fn(async () => undefined),
}));

vi.mock('../../services/authLifecycle', () => ({
  advanceUserEpochs: vi.fn(async () => {
    routeState.user.authEpoch += 1;
    return {
      authEpoch: routeState.user.authEpoch,
      mfaEpoch: routeState.user.mfaEpoch,
      emailEpoch: 1,
      passwordResetEpoch: 1,
    };
  }),
  lockActiveRefreshFamiliesForUsers: vi.fn(async () => {
    transitionState.events.push('lock:families');
  }),
  revokeAllRefreshFamilies: vi.fn(async () => {
    transitionState.events.push('revoke:families');
    routeState.oldFamilyRevoked = true;
  }),
}));

vi.mock('../../services/authTransitionMetrics', () => ({
  recordAuthTransitionLegacyIssuer: vi.fn((issuer: string) => routeState.legacyMetric.push(issuer)),
}));

vi.mock('./binding', () => ({
  requestAuthBinding: vi.fn(() => ({ kind: 'browser', value: 'a'.repeat(64) })),
  installAuthBindingReplacement: vi.fn((_c: unknown, replacement: { value: string }) => {
    routeState.replacement = replacement.value;
  }),
}));

// Whether unsealed invites are refused (the step finished or its time limit passed; read from the database).
// `readFails`: the database read fails. `onRead`: runs when the answer is read.
const inviteSealing = vi.hoisted(() => ({ complete: false, readFails: false, onRead: null as null | (() => void) }));
vi.mock('../../services/cachedInviteSealingState', () => ({
  unsealedInvitesRefused: vi.fn(async () => {
    inviteSealing.onRead?.();
    return inviteSealing.readFails || inviteSealing.complete;
  }),
  readUnsealedInvitesRefused: vi.fn(async () => {
    inviteSealing.onRead?.();
    if (inviteSealing.readFails) throw new Error('connection terminated unexpectedly');
    return inviteSealing.complete;
  }),
}));

vi.mock('./helpers', async () => {
  const actual = await vi.importActual<typeof import('./helpers')>('./helpers');
  return {
    ...actual,
    getClientRateLimitKey: vi.fn(() => 'client'),
    resolveCurrentUserTokenContext: vi.fn(async () => ({
      roleId: 'role-1', orgId: 'org-1', partnerId: 'partner-1', scope: 'organization' as const,
    })),
    resolveUserAuditOrgId: vi.fn(async () => 'org-1'),
    writeAuthAudit: vi.fn(),
    isAuthTransitionV1Request: vi.fn((c: { req: { header: (name: string) => string | undefined } }) =>
      c.req.header('x-breeze-auth-transition') === 'v1'),
    authClientUpgradeRequiredResponse: vi.fn((c: any) =>
      c.json({ error: 'Authentication client upgrade required', reason: 'auth_client_upgrade_required' }, 426)),
    installAuthorizedUserSessionCookies: vi.fn(() => { routeState.cookieKind = 'guarded'; }),
    installLegacyUserSessionCookiesDuringTransition: vi.fn(() => { routeState.cookieKind = 'legacy'; }),
  };
});

import { fakeMailLinks, fakeMailLinkStore, resetFakeMailLinks } from '../../testUtils/fakeMailLinkStore';
import { inviteRoutes } from './invite';
import { sealServerSealedGrant } from '../../services/serverSealedGrant';
import { advanceUserEpochs } from '../../services/authLifecycle';
import { hashInviteToken, inviteRedisKey, inviteUserRedisKey, resolveCurrentUserTokenContext, writeAuthAudit } from './helpers';

const token = 'invite-token';
const tokenKey = inviteRedisKey(hashInviteToken(token));
const userKey = inviteUserRedisKey(routeState.user.id);

async function accept(headers: Record<string, string> = {}) {
  return inviteRoutes.request('/accept-invite', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ token, password: 'StrongPassword123!' }),
  });
}

describe('POST /accept-invite guarded issuance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inviteSealing.complete = false;
    transitionState.finishError = null;
    transitionState.events = [];
    transitionState.beginCalls = 0;
    transitionState.cancelCalls = 0;
    transitionState.enforcement = false;
    Object.assign(routeState.user, {
      status: 'invited', passwordHash: null, authEpoch: 3, mfaEpoch: 2, mfaEnabled: false,
    });
    routeState.policyRequired = false;
    routeState.policySettingsReadFails = false;
    routeState.policyCalls = [];
    routeState.minted = [];
    routeState.redis = new Map([[tokenKey, routeState.user.id], [userKey, hashInviteToken(token)]]);
    routeState.familyCount = 0;
    routeState.oldFamilyRevoked = false;
    routeState.cookieKind = null;
    routeState.replacement = null;
    routeState.legacyMetric = [];
  });

  it('leaves password, status, epochs, families, audits, cookies, and Redis authority unchanged when logout wins', async () => {
    transitionState.finishError = new transitionState.AuthIssuanceCapabilityError();

    const response = await accept({ 'x-breeze-auth-transition': 'v1' });

    expect(response.status).toBe(409);
    expect(routeState.user).toMatchObject({ status: 'invited', passwordHash: null, authEpoch: 3, mfaEpoch: 2 });
    expect(routeState.familyCount).toBe(0);
    expect(routeState.oldFamilyRevoked).toBe(false);
    expect(routeState.cookieKind).toBeNull();
    expect(routeState.redis.get(tokenKey)).toBe(routeState.user.id);
    expect(routeState.redis.get(userKey)).toBe(hashInviteToken(token));
    expect(writeAuthAudit).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ result: 'success' }),
    );
  });

  it('commits activation, epoch advance, family replacement, then deletes Redis keys and installs guarded cookies', async () => {
    const response = await accept({ 'x-breeze-auth-transition': 'v1' });

    expect(response.status).toBe(200);
    expect(routeState.user).toMatchObject({ status: 'active', passwordHash: 'new-password-hash', authEpoch: 4 });
    // Accepting an invite sets a new password, so it is a credential change:
    // any API key the identity held from before must not survive it (#7489).
    expect(vi.mocked(advanceUserEpochs)).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.objectContaining({ auth: true, passwordReset: true, credential: true }),
    );
    expect(routeState.oldFamilyRevoked).toBe(true);
    expect(routeState.familyCount).toBe(1);
    expect(routeState.cookieKind).toBe('guarded');
    expect(routeState.redis.has(tokenKey)).toBe(false);
    expect(routeState.redis.has(userKey)).toBe(false);
    expect(transitionState.events).toEqual(expect.arrayContaining([
      'finish-start', 'lock:families', 'revoke:families', 'issue-guarded', 'finish-commit',
    ]));
    expect(transitionState.events.indexOf('lock:families')).toBeLessThan(
      transitionState.events.indexOf('revoke:families'),
    );
    expect(transitionState.events.indexOf('revoke:families')).toBeLessThan(
      transitionState.events.indexOf('issue-guarded'),
    );
    expect(transitionState.events.indexOf('finish-commit')).toBeLessThan(
      transitionState.events.findIndex((event) => event.startsWith('redis-del:')),
    );
  });

  it('records the sign-in that comes with accepting', async () => {
    Object.assign(routeState.user, { lastLoginAt: null });

    const response = await accept({ 'x-breeze-auth-transition': 'v1' });

    expect(response.status).toBe(200);
    expect(routeState.user).toMatchObject({ lastLoginAt: expect.any(Date) });
  });

  it('installs a replacement binding and returns the exact 428 mapping', async () => {
    transitionState.finishError = new transitionState.AuthBindingRotationRequiredError({
      kind: 'browser', value: 'b'.repeat(64),
    });

    const response = await accept({ 'x-breeze-auth-transition': 'v1' });

    expect(response.status).toBe(428);
    expect(await response.json()).toEqual({
      error: 'Authentication binding refresh required', reason: 'binding_refresh',
    });
    expect(routeState.replacement).toBe('b'.repeat(64));
  });

  it('uses guarded issuance for a headerless client', async () => {
    const response = await accept();

    expect(response.status).toBe(200);
    expect(transitionState.beginCalls).toBe(1);
    expect(routeState.cookieKind).toBe('guarded');
    expect(routeState.legacyMetric).toEqual([]);
  });

  it('cannot restore legacy issuance with the retired enforcement setting', async () => {
    transitionState.enforcement = true;

    const response = await accept();

    expect(response.status).toBe(200);
    expect(routeState.user.status).toBe('active');
    expect(routeState.familyCount).toBe(1);
    expect(routeState.cookieKind).toBe('guarded');
    expect(routeState.legacyMetric).toEqual([]);
  });
});

// #11854: the session minted by accept-invite must record the same MFA state
// a fresh /auth/login would for the same user under the same policy. The
// invitee has just set a password and proved no factor, so it is the login
// route's no-factor arm: policy-admitted when MFA is not required, locked to
// enrollment (mfa:false) when it is.
describe('POST /accept-invite session MFA claim (#11854)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transitionState.finishError = null;
    transitionState.events = [];
    Object.assign(routeState.user, {
      status: 'invited', passwordHash: null, authEpoch: 3, mfaEpoch: 2, mfaEnabled: false,
    });
    routeState.redis = new Map([[tokenKey, routeState.user.id], [userKey, hashInviteToken(token)]]);
    routeState.policyRequired = false;
    routeState.policySettingsReadFails = false;
    routeState.policyCalls = [];
    routeState.minted = [];
  });

  it('mints a policy-admitted session (mfa:true, mfaSrc:policy) when the effective policy does not require MFA', async () => {
    const response = await accept();

    expect(response.status).toBe(200);
    expect(routeState.minted).toEqual([{ mfa: true, mfaSrc: 'policy' }]);
    // Resolved against the invitee's own session scope, exactly like /login,
    // and fail-closed on a settings-read error (an unassured session at worst).
    expect(routeState.policyCalls).toEqual([{
      input: { scope: 'organization', userId: routeState.user.id, orgId: 'org-1', partnerId: 'partner-1' },
      opts: { failClosed: true },
    }]);
    const body = await response.json() as { mfaEnrollmentRequired?: boolean };
    expect(body.mfaEnrollmentRequired).toBe(false);
  });

  it('mints mfa:false with no source and flags enrollment when the effective policy requires MFA', async () => {
    routeState.policyRequired = true;

    const response = await accept();

    expect(response.status).toBe(200);
    expect(routeState.minted).toEqual([{ mfa: false, mfaSrc: undefined }]);
    const body = await response.json() as { mfaEnrollmentRequired?: boolean; enrollUrl?: string };
    expect(body.mfaEnrollmentRequired).toBe(true);
    expect(body.enrollUrl).toBe('/auth/mfa/setup');
  });

  it('mints mfa:false and flags enrollment when the MFA policy settings cannot be read', async () => {
    routeState.policySettingsReadFails = true;

    const response = await accept();

    expect(response.status).toBe(200);
    expect(routeState.minted).toEqual([{ mfa: false, mfaSrc: undefined }]);
    const body = await response.json() as { mfaEnrollmentRequired?: boolean; enrollUrl?: string };
    expect(body.mfaEnrollmentRequired).toBe(true);
    expect(body.enrollUrl).toBe('/auth/mfa/setup');
  });

  it('mints mfa:false for an account that already holds a factor it did not prove here', async () => {
    // A user can be returned to `invited` with factors still enrolled; setting
    // a password proves none of them, so the session is not assured.
    routeState.user.mfaEnabled = true;

    const response = await accept();

    expect(response.status).toBe(200);
    expect(routeState.minted).toEqual([{ mfa: false, mfaSrc: undefined }]);
    const body = await response.json() as { user: { mfaEnabled: boolean }; mfaEnrollmentRequired: boolean };
    expect(body.user.mfaEnabled).toBe(true);
    expect(body.mfaEnrollmentRequired).toBe(false);
  });

  it('resolves the policy on the partner axis for a partner-staff invitee', async () => {
    vi.mocked(resolveCurrentUserTokenContext).mockResolvedValueOnce({
      roleId: 'role-p', orgId: null, partnerId: 'partner-1', scope: 'partner',
    } as never);

    const response = await accept();

    expect(response.status).toBe(200);
    expect(routeState.policyCalls).toEqual([{
      input: { scope: 'partner', userId: routeState.user.id, orgId: null, partnerId: 'partner-1' },
      opts: { failClosed: true },
    }]);
    expect(routeState.minted).toEqual([{ mfa: true, mfaSrc: 'policy' }]);
  });
});

describe('sealed invite grants', () => {
  const sealedFor = (rawToken: string, userId = routeState.user.id) => {
    const key = inviteRedisKey(hashInviteToken(rawToken));
    return sealServerSealedGrant('staff-invite', key, { userId }, { ttlSeconds: 3600 });
  };
  const preview = () => inviteRoutes.request('/invite/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    inviteSealing.complete = true;
    inviteSealing.readFails = false;
    inviteSealing.onRead = null;
    transitionState.finishError = null;
    transitionState.events = [];
    Object.assign(routeState.user, {
      status: 'invited', passwordHash: null, authEpoch: 3, mfaEpoch: 2, mfaEnabled: false,
    });
    routeState.policyRequired = false;
    routeState.policySettingsReadFails = false;
    routeState.policyCalls = [];
    routeState.minted = [];
    routeState.familyCount = 0;
    routeState.oldFamilyRevoked = false;
    routeState.cookieKind = null;
  });

  it('accepts an invite the API sealed for this token', async () => {
    routeState.redis = new Map([[tokenKey, sealedFor(token)], [userKey, hashInviteToken(token)]]);

    const response = await accept();

    expect(response.status).toBe(200);
    expect(routeState.user).toMatchObject({ status: 'active' });
    expect(routeState.redis.has(tokenKey)).toBe(false);
  });

  it('after the sealing step, refuses an unsealed invite exactly like an unknown token, removes it, and audits the refusal', async () => {
    routeState.redis = new Map([[tokenKey, routeState.user.id], [userKey, hashInviteToken(token)]]);

    const response = await accept();

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid or expired invite token' });
    expect(routeState.user).toMatchObject({ status: 'invited', passwordHash: null });
    expect(routeState.minted).toEqual([]);
    expect(routeState.redis.has(tokenKey)).toBe(false);
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.invite.accepted', result: 'denied', reason: 'invite_grant_unverified', details: { refusal: 'unsealed' } }),
    );
    // The refused value names no account the audit row could trust.
    const denied = vi.mocked(writeAuthAudit).mock.calls.find(([, e]) => (e as { reason?: string }).reason === 'invite_grant_unverified');
    expect((denied?.[1] as { userId?: string }).userId).toBeUndefined();
  });

  it('answers a retryable error and keeps an unsealed invite when whether it is still honoured cannot be read', async () => {
    inviteSealing.complete = false;
    inviteSealing.readFails = true;
    routeState.redis = new Map([[tokenKey, routeState.user.id], [userKey, hashInviteToken(token)]]);

    const response = await accept();

    expect(response.status).toBe(503);
    expect(routeState.user).toMatchObject({ status: 'invited', passwordHash: null });
    expect(routeState.minted).toEqual([]);
    expect(routeState.redis.get(tokenKey)).toBe(routeState.user.id);
  });

  it('preview: answers a retryable error when whether an unsealed invite is still honoured cannot be read', async () => {
    inviteSealing.readFails = true;
    routeState.redis = new Map([[tokenKey, routeState.user.id]]);

    const response = await preview();

    expect(response.status).toBe(503);
    expect(routeState.redis.get(tokenKey)).toBe(routeState.user.id);
  });

  it('removes a refused value only while the key still holds the value that was judged', async () => {
    routeState.redis = new Map([[tokenKey, routeState.user.id], [userKey, hashInviteToken(token)]]);
    // The sealing step replaces the value after it was read and before it is removed.
    // Sealed once: the grant carries its time, so a second seal can differ by a second.
    const replacement = sealedFor(token);
    inviteSealing.onRead = () => { routeState.redis.set(tokenKey, replacement); };

    const response = await accept();

    expect(response.status).toBe(400);
    expect(routeState.redis.get(tokenKey)).toBe(replacement);
  });

  it('refuses an invite sealed for another token and moved under this one, even before the sealing step has finished', async () => {
    inviteSealing.complete = false;
    routeState.redis = new Map([[tokenKey, sealedFor('someone-elses-token')], [userKey, hashInviteToken(token)]]);

    const response = await accept();

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid or expired invite token' });
    expect(routeState.user).toMatchObject({ status: 'invited' });
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ result: 'denied', reason: 'invite_grant_unverified', details: { refusal: 'signature' } }),
    );
  });

  it('preview: after the sealing step, answers an unsealed invite like an unknown one and audits it', async () => {
    routeState.redis = new Map([[tokenKey, routeState.user.id]]);

    const response = await preview();

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'invalid_or_expired' });
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.invite.preview', result: 'denied', reason: 'invite_grant_unverified', details: { refusal: 'unsealed' } }),
    );
  });

  it('preview: shows a sealed invite', async () => {
    routeState.redis = new Map([[tokenKey, sealedFor(token)], [userKey, hashInviteToken(token)]]);

    const response = await preview();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ email: routeState.user.email });
  });
});

describe('invitations in mail_links', () => {
  const store = () => fakeMailLinkStore.createMailLink({
    subject: { purpose: 'staff_invite', userId: routeState.user.id }, claims: { userId: routeState.user.id }, token, delivery: 'mail',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetFakeMailLinks();
    transitionState.finishError = null;
    Object.assign(routeState.user, { status: 'invited', passwordHash: null, authEpoch: 3, mfaEpoch: 2, mfaEnabled: false });
    routeState.policyRequired = false;
    routeState.policySettingsReadFails = false;
    routeState.minted = [];
    routeState.redis = new Map();
  });

  it('activates the account and is used up with it', async () => {
    await store();
    expect((await accept()).status).toBe(200);
    expect(routeState.user.status).toBe('active');
    expect(fakeMailLinks[0]!.used).toBe(true);
  });

  // The store and the database are fakes here: that the activation is rolled back with
  // it, and that one of two accepts wins, is in mailLinkDurability.integration.test.ts.
  it('is refused, and signs nobody in, when it was used while the password was hashed', async () => {
    await store();
    vi.mocked(resolveCurrentUserTokenContext).mockImplementationOnce(async () => {
      fakeMailLinks[0]!.used = true;
      return { roleId: 'role-1', orgId: 'org-1', partnerId: 'partner-1', scope: 'organization' as const } as never;
    });
    expect((await accept()).status).toBe(409);
    expect(routeState.minted).toEqual([]);
  });

  it('is refused like an unknown token, and audited, when its content does not open', async () => {
    await store();
    fakeMailLinks[0]!.claims = null;
    const response = await accept();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid or expired invite token' });
    expect(writeAuthAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ result: 'denied', reason: 'invite_grant_unverified', details: { refusal: 'signature' } }),
    );
  });
});
