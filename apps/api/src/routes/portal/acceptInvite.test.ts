import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const { userRow, userRows, selectWhereSpy, selectLimitSpy, updateSpy, updateWhereSpy, updateRows } = vi.hoisted(() => ({
  userRow: { current: null as any },
  // #11541: when set, a select returns ALL these rows (case-variant duplicates).
  userRows: { current: null as any[] | null },
  selectWhereSpy: vi.fn(),
  selectLimitSpy: vi.fn(),
  updateSpy: vi.fn(),
  updateWhereSpy: vi.fn(),
  updateRows: { current: null as Array<{ authEpoch: number; id?: string }> | null },
}));
const { auditSpy, activeOrgMock } = vi.hoisted(() => ({ auditSpy: vi.fn().mockResolvedValue(undefined), activeOrgMock: vi.fn() }));
// Accept-invite and reset re-check the org at consume (W2).
vi.mock('../../services/tenantStatus', () => ({ getActiveOrgTenant: activeOrgMock }));
// Whether unsealed invites are refused (the step finished or its time limit passed; read from the database).
const inviteSealing = vi.hoisted(() => ({ complete: false }));
vi.mock('../../services/cachedInviteSealingState', () => ({
  unsealedInvitesRefused: vi.fn(async () => inviteSealing.complete),
}));
const refusalAuditSpy = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../services/auditService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/auditService')>()),
  createAuditLogAsync: refusalAuditSpy,
}));
vi.mock('../../services/auditEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/auditEvents')>()),
  writeAuditEventAsync: auditSpy,
}));

vi.mock('../../db', () => ({
  db: {
    select: () => { const chain: any = { innerJoin: () => chain, leftJoin: () => chain, where: (w: unknown) => { selectWhereSpy(w); return chain; }, limit: (n: number) => { selectLimitSpy(n); return Promise.resolve(userRows.current ?? (userRow.current ? [userRow.current] : [])); } }; return { from: () => chain }; },
    update: () => ({ set: (v: any) => ({ where: (w: unknown) => {
      updateSpy(v);
      updateWhereSpy(w);
      return { returning: () => Promise.resolve(updateRows.current ?? [{ id: '11111111-2222-4333-8444-555566667777', authEpoch: (userRow.current?.authEpoch ?? 1) + 1 }]) };
    } }) })
  },
  withDbAccessContext: (_ctx: any, fn: any) => fn(),
  withSystemDbAccessContext: (fn: any) => fn(),
  // helpers.ts now imports auth/helpers, which transitively pulls in the
  // services barrel; something there reads runOutsideDbContext at module load,
  // so the full-module mock must provide it (synchronous passthrough, matching
  // the real signature <T>(fn: () => T): T).
  runOutsideDbContext: <T>(fn: () => T) => fn()
}));
// discoveredAssetTypeEnum: networkBaseline.ts (transitive import of the portal
// route graph) reads its .enumValues at module load, so the full-module mock
// must provide it or the suite fails to load.
vi.mock('../../db/schema', () => ({ discoveredAssetTypeEnum: { enumValues: [] }, organizations: { id: 'id', partnerId: 'partnerId' }, partners: { id: 'id', name: 'name' }, portalUsers: { id: 'id', orgId: 'orgId', email: 'email', name: 'name', passwordHash: 'passwordHash', authMethod: 'authMethod', authEpoch: 'authEpoch', receiveNotifications: 'receiveNotifications', status: 'status', browserAccess: 'browserAccess' }, portalBranding: { orgId: 'orgId', enablePasswordReset: 'enablePasswordReset' } }));
vi.mock('../../services/mailLinks/store', async () => (await import('../../testUtils/fakeMailLinkStore')).fakeMailLinkStore);
const enqueueSpy = vi.hoisted(() => vi.fn(async (_id: string, _purpose: string) => true));
vi.mock('../../services/mailLinks/queue', () => ({ enqueueMailLink: enqueueSpy, isMailLinkJob: () => false }));
// Tokens of earlier versions are looked up in Redis; the rate limits stay in memory here.
const { redisStore, fakeRedis } = vi.hoisted(() => {
  const redisStore = new Map<string, string>();
  return {
    redisStore,
    fakeRedis: {
      eval: async (_script: string, _n: number, key: string) => {
        const value = redisStore.get(key) ?? null;
        redisStore.delete(key);
        return value;
      },
      // The session of an accepted invite.
      smembers: async () => [],
      del: async () => 0,
      multi: () => {
        const chain: Record<string, unknown> = { exec: async () => [] };
        for (const command of ['setex', 'sadd', 'expire', 'del', 'srem', 'zadd']) chain[command] = () => chain;
        return chain;
      },
    },
  };
});
const portalRedis = vi.hoisted(() => ({ on: false }));
vi.mock('./schemas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./schemas')>();
  return { ...actual, get PORTAL_USE_REDIS() { return portalRedis.on; } };
});
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  getRedis: () => (portalRedis.on ? fakeRedis : null),
}));
// The shared response floor, held open by a test to see what waits on it.
const floorGate = vi.hoisted(() => ({ current: null as Promise<void> | null }));
vi.mock('../auth/helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/helpers')>()),
  authResponseFloorPromise: vi.fn(() => floorGate.current ?? Promise.resolve()),
}));
// The source address the portal helpers report for a request.
const clientIp = vi.hoisted(() => ({ current: '203.0.113.10' }));
vi.mock('./helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers')>()),
  getClientIp: vi.fn(() => clientIp.current),
}));
// W3: the access-policy resolver is mocked at its boundary (the pick stays real).
const resolvePolicy = vi.hoisted(() => vi.fn());
vi.mock('../../services/portalAccessPolicy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/portalAccessPolicy')>()),
  resolvePortalAccessPolicy: resolvePolicy,
}));

import { createHash } from 'crypto';
import { authRoutes } from './auth';
import { issuePortalCapabilityToken } from './capabilityTokens';
import { PORTAL_LOGIN_CANDIDATE_CAP } from './loginCandidates';
import { FORGOT_PASSWORD_RATE_LIMIT } from './schemas';
import { portalRateLimitBuckets } from './helpers';
import { fakeMailLinkFailure, fakeMailLinks, resetFakeMailLinks } from '../../testUtils/fakeMailLinkStore';
import { pickEffectivePortalAccessPolicy } from '../../services/portalAccessPolicy';

const NO_ROW = { entraEnabled: null, googleEnabled: null, passwordMode: null, selfRegistrationMode: null, ssoNewPersonMode: null, ssoSessionMaxHours: null };
/** Built by the real pick with entra runnable: 'sso_only' is effective (entra on), 'allowed' is today's default. */
function policyFor(orgId: string, mode: 'allowed' | 'sso_only') {
  const org = mode === 'sso_only' ? { ...NO_ROW, entraEnabled: true, passwordMode: 'sso_only' as const } : null;
  // W4: Microsoft is effective only for an org with a proven tenant (plan D2).
  const proven = mode === 'sso_only';
  return {
    orgId, partnerId: 'p-1', entraTenant: proven ? { tenantId: PROVEN_TENANT_ID, provenAt: '2026-11-01T00:00:00.000Z' } : null,
    ...pickEffectivePortalAccessPolicy(org, null, { entra: true, google: false, selfRegistration: false }, { entraTenantProven: proven, googleDomainVerified: false }),
  };
}
const PROVEN_TENANT_ID = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const ssoOnly = () => resolvePolicy.mockImplementation(async (orgId: string) => policyFor(orgId, 'sso_only'));

const ORG_ID = '7c0a1f7e-1111-4222-8333-444455556666';
const USER_ID = '11111111-2222-4333-8444-555566667777';
const makeApp = () => { const app = new Hono(); app.route('/', authRoutes); return app; };
const post = (body: unknown) => makeApp().request('/auth/accept-invite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const forgot = (body: unknown) => makeApp().request('/auth/forgot-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const reset = (body: unknown) => makeApp().request('/auth/reset-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** A purpose-bound v2 invite for the current `userRow` (as the MSP invite route mints it). */
const mintInvite = (over: Partial<{ authEpoch: number; orgId: string; email: string }> = {}) => issuePortalCapabilityToken({
  purpose: 'invite',
  portalUserId: USER_ID,
  orgId: over.orgId ?? ORG_ID,
  email: over.email ?? userRow.current.email,
  authEpoch: over.authEpoch ?? userRow.current.authEpoch,
});
const mintReset = (over: Partial<{ authEpoch: number }> = {}) => issuePortalCapabilityToken({
  purpose: 'reset', portalUserId: USER_ID, orgId: ORG_ID, email: userRow.current.email, authEpoch: over.authEpoch ?? userRow.current.authEpoch,
});
const sha = (raw: string) => createHash('sha256').update(raw).digest('hex');
/** The reset requests stored in this test whose mail will be sent. Every request of the route leaves one row. */
const resetMails = () => fakeMailLinks.filter((link) => link.purpose === 'portal_password_reset' && link.mail.send === 1);
const invited = (over: Record<string, unknown> = {}) => ({
  id: USER_ID, orgId: ORG_ID, email: 'cust@acme.example', name: null, passwordHash: null, authMethod: 'password',
  receiveNotifications: true, status: 'invited', authEpoch: 4, browserAccess: 'granted', hasExternalIdentity: false, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  auditSpy.mockResolvedValue(undefined);
  activeOrgMock.mockResolvedValue({ orgId: ORG_ID, partnerId: 'p-1' });
  updateRows.current = null;
  userRow.current = null;
  userRows.current = null;
  redisStore.clear();
  portalRedis.on = false;
  resetFakeMailLinks();
  portalRateLimitBuckets.clear();
  floorGate.current = null;
  clientIp.current = '203.0.113.10';
  resolvePolicy.mockImplementation(async (orgId: string) => policyFor(orgId, 'allowed'));
});

describe('portal authentication lifecycle audit', () => {
  it.each([
    ['/auth/login', 'portal.auth.login'],
    ['/auth/forgot-password', 'portal.auth.password_reset.request'],
    ['/auth/reset-password', 'portal.auth.password_reset.complete'],
    ['/auth/accept-invite', 'portal.auth.invite.accept'],
    ['/auth/logout', 'portal.auth.logout'],
  ])('audits denied POST %s without copying credential input', async (path, action) => {
    const secret = `must-not-persist-${path}`;
    const res = await makeApp().request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: secret, token: secret }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const event = auditSpy.mock.calls[0]![1];
    expect(event).toMatchObject({ action, resourceType: 'portal_auth', result: 'denied' });
    expect(JSON.stringify(event)).not.toContain(secret);
  });

  it('attributes a recovery request only after a current portal user resolves', async () => {
    userRow.current = { id: USER_ID, orgId: ORG_ID, email: 'cust@acme.example', authMethod: 'password', authEpoch: 1 };
    const res = await makeApp().request('/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'cust@acme.example', orgId: ORG_ID }),
    });
    expect(res.status).toBe(200);
    expect(auditSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG_ID,
      actorId: USER_ID,
      action: 'portal.auth.password_reset.request',
      result: 'success',
    }));
  });

  it('records an attributable handler exception as failure and rethrows it', async () => {
    userRow.current = { id: USER_ID, orgId: ORG_ID, email: 'cust@acme.example', name: null, passwordHash: null, authMethod: 'password', authEpoch: 1, receiveNotifications: true, status: 'invited', browserAccess: 'granted', hasExternalIdentity: false };
    const token = await mintInvite();
    updateSpy.mockImplementationOnce(() => { throw new Error('synthetic update failure'); });
    expect((await post({ token, password: 'Str0ngPass!' })).status).toBe(500);
    expect(auditSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG_ID,
      actorId: USER_ID,
      action: 'portal.auth.invite.accept',
      result: 'failure',
      details: { httpStatus: 500 },
    }));
  });
});

describe('POST /auth/accept-invite', () => {
  it('activates an invited user and issues a session', async () => {
    userRow.current = { id: USER_ID, orgId: ORG_ID, email: 'cust@acme.example', name: null, passwordHash: null, authMethod: 'password', receiveNotifications: true, status: 'invited', authEpoch: 4, browserAccess: 'granted', hasExternalIdentity: false };
    const token = await mintInvite();
    const res = await post({ token, password: 'Str0ngPass!', name: 'Cust Omer' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.user.id).toBe(USER_ID);
    expect(body.accessToken).toBeTruthy();
    expect(updateSpy).toHaveBeenCalledWith(expect.objectContaining({ status: 'active', name: 'Cust Omer' }));
    expect(updateSpy).toHaveBeenCalledWith(expect.objectContaining({ authEpoch: expect.anything() }));
    expect(auditSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG_ID,
      actorId: USER_ID,
      actorEmail: 'cust@acme.example',
      action: 'portal.auth.invite.accept',
      result: 'success',
    }));
  });

  it('rejects an invalid/expired token', async () => {
    const res = await post({ token: 'nope', password: 'Str0ngPass!' });
    expect(res.status).toBe(400);
  });

  it('fails closed when a concurrent status transition advances the checked generation', async () => {
    userRow.current = { id: USER_ID, orgId: ORG_ID, email: 'cust@acme.example', name: null, passwordHash: null, authMethod: 'password', receiveNotifications: true, status: 'invited', authEpoch: 4, browserAccess: 'granted', hasExternalIdentity: false };
    updateRows.current = [];
    const token = await mintInvite();

    const res = await post({ token, password: 'Str0ngPass!', name: 'Cust Omer' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid or expired invite' });
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects a disabled account, even with a token bound to its current epoch (generic invite 400)', async () => {
    userRow.current = invited({ status: 'disabled' });
    const token = await mintInvite();
    const res = await post({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid or expired invite' });
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('rejects an Entra identity even when staff minted it an invite token', async () => {
    userRow.current = invited({ email: 'entra@acme.example', authMethod: 'entra', status: 'active', browserAccess: 'none', hasExternalIdentity: true });
    const token = await mintInvite();
    const res = await post({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(400);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('rejects when the account is already active with a password', async () => {
    userRow.current = invited({ name: 'X', passwordHash: 'existing-hash', status: 'active' });
    const token = await mintInvite();
    const res = await post({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(400);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('rejects a weak password', async () => {
    userRow.current = invited({ email: 'c@a.example' });
    const token = await mintInvite();
    const res = await post({ token, password: 'short' });
    expect(res.status).toBe(400);
  });

  // ---- W2: purpose-bound, atomically consumed, re-validated at consume ----

  it('accept-invite: a v2 token whose epoch moved (re-invite/disable since issue) → 400 Invalid or expired invite, no update', async () => {
    userRow.current = invited({ authEpoch: 5 });
    const token = await mintInvite({ authEpoch: 4 });
    const res = await post({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid or expired invite' });
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('accept-invite: a token bound to another org or another address → 400, no update', async () => {
    userRow.current = invited();
    const otherOrg = await mintInvite({ orgId: '7c0a1f7e-9999-4222-8333-444455556666' });
    expect((await post({ token: otherOrg, password: 'Str0ngPass!' })).status).toBe(400);
    const otherEmail = await mintInvite({ email: 'someone-else@acme.example' });
    expect((await post({ token: otherEmail, password: 'Str0ngPass!' })).status).toBe(400);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  // Review Focus 4: the invite link double-clicked / opened in two tabs.
  it('accept-invite: second use of the same token → 400 and only one session minted', async () => {
    userRow.current = invited();
    const token = await mintInvite();
    const first = await post({ token, password: 'Str0ngPass!' });
    expect(first.status).toBe(200);
    const second = await post({ token, password: 'Str0ngPass!' });
    expect(second.status).toBe(400);
    expect(await second.json()).toEqual({ error: 'Invalid or expired invite' });
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });

  it('accept-invite: org suspended between invite and accept → 403 PORTAL_ORG_UNAVAILABLE, no activation', async () => {
    userRow.current = invited();
    const token = await mintInvite();
    activeOrgMock.mockResolvedValue(null);
    const res = await post({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'PORTAL_ORG_UNAVAILABLE' });
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('accept-invite: weak password does not consume the token', async () => {
    userRow.current = invited();
    const token = await mintInvite();
    expect((await post({ token, password: 'short' })).status).toBe(400);
    expect((await post({ token, password: 'Str0ngPass!' })).status).toBe(200);
  });

  it('accept-invite: refuses a reset token presented as an invite', async () => {
    userRow.current = invited({ status: 'active', passwordHash: 'h' });
    const token = await mintReset();
    expect((await post({ token, password: 'Str0ngPass!' })).status).toBe(400);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  // Review Focus 2: invite emailed the day before deploy, clicked after.
  it('accept-invite: a legacy {portalUserId} invite still activates an invited row once', async () => {
    userRow.current = invited();
    portalRedis.on = true;
    redisStore.set(`portal:invite:${sha('legacy-invite')}`, JSON.stringify({ portalUserId: USER_ID }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await post({ token: 'legacy-invite', password: 'Str0ngPass!' })).status).toBe(200);
      expect((await post({ token: 'legacy-invite', password: 'Str0ngPass!' })).status).toBe(400);
    } finally {
      warn.mockRestore();
    }
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith(expect.objectContaining({ status: 'active' }));
  });

  it('accept-invite: once invite sealing has finished, an unsealed legacy invite is refused like an unknown token', async () => {
    inviteSealing.complete = true;
    try {
      userRow.current = invited();
      portalRedis.on = true;
    redisStore.set(`portal:invite:${sha('legacy-invite')}`, JSON.stringify({ portalUserId: USER_ID }));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let unsealed: Response;
      try {
        unsealed = await makeApp().request('/auth/accept-invite', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'portal-refusal-ua/1.0' },
          body: JSON.stringify({ token: 'legacy-invite', password: 'Str0ngPass!' }),
        });
      } finally {
        warn.mockRestore();
      }
      expect(unsealed.status).toBe(400);
      expect(refusalAuditSpy).toHaveBeenCalledWith(expect.objectContaining({
        action: 'portal.auth.capability.refused',
        // The request's metadata reaches the row (no trusted client IP in this harness).
        userAgent: 'portal-refusal-ua/1.0',
        details: { purpose: 'invite', refusal: 'unsealed', door: 'consume' },
      }));
      const unknown = await post({ token: 'never-issued', password: 'Str0ngPass!' });
      expect(await unsealed.json()).toEqual(await unknown.json());
      expect(updateSpy).not.toHaveBeenCalled();
    } finally {
      inviteSealing.complete = false;
    }
  });
});

describe('POST /auth/reset-password (W2)', () => {
  it('resets the password for a token bound to the current epoch', async () => {
    userRow.current = invited({ status: 'active', passwordHash: 'old-hash' });
    const token = await mintReset();
    const res = await reset({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(200);
    expect(updateSpy).toHaveBeenCalledWith(expect.objectContaining({ passwordHash: expect.any(String) }));
  });

  it('reset-password: token issued, then password changed via profile (epoch +1) → 400, hash unchanged', async () => {
    userRow.current = invited({ status: 'active', passwordHash: 'old-hash', authEpoch: 5 });
    const token = await mintReset({ authEpoch: 4 });
    const res = await reset({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid or expired reset token', code: 'reset_link_invalid' });
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('reset-password: legacy {userId} token → 400 Invalid or expired reset token', async () => {
    userRow.current = invited({ status: 'active', passwordHash: 'old-hash' });
    portalRedis.on = true;
    redisStore.set(`portal:reset:${sha('legacy-reset')}`, JSON.stringify({ userId: USER_ID }));
    const res = await reset({ token: 'legacy-reset', password: 'Str0ngPass!' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid or expired reset token', code: 'reset_link_invalid' });
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('reset-password: refuses a disabled account', async () => {
    userRow.current = invited({ status: 'disabled', passwordHash: 'old-hash' });
    const token = await mintReset();
    expect((await reset({ token, password: 'Str0ngPass!' })).status).toBe(400);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('reset-password: a concurrent change after validation (epoch-guarded update matches nothing) → 400, no session purge', async () => {
    userRow.current = invited({ status: 'active', passwordHash: 'old-hash', authEpoch: 7 });
    updateRows.current = [];
    const token = await mintReset();
    const res = await reset({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid or expired reset token', code: 'reset_link_invalid' });
    // The UPDATE is guarded by id, auth_method AND the validated epoch.
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const where = new PgDialect().sqlToQuery(updateWhereSpy.mock.calls[0]![0] as never);
    expect(where.params).toEqual(expect.arrayContaining([USER_ID, 'authMethod', 'password', 'authEpoch', 7]));
  });

  it('reset-password: the token is single-use', async () => {
    userRow.current = invited({ status: 'active', passwordHash: 'old-hash' });
    const token = await mintReset();
    expect((await reset({ token, password: 'Str0ngPass!' })).status).toBe(200);
    expect((await reset({ token, password: 'Str0ngPass!' })).status).toBe(400);
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });
});

describe('POST /auth/forgot-password', () => {
  const OTHER_ORG = '7c0a1f7e-2222-4222-8333-444455556666';
  const activeRow = (over: Record<string, unknown> = {}) => invited({ status: 'active', passwordHash: 'old-hash', ...over });

  // #11541: a login stored with mixed case must be able to reset.
  it('matches the stored address case-insensitively and mails the stored address (#11541)', async () => {
    userRow.current = activeRow({ email: 'Mixed.Case@Acme.Example' });
    const res = await forgot({ email: 'mixed.case@acme.example', orgId: ORG_ID });
    expect(res.status).toBe(200);
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const q = new PgDialect().sqlToQuery(selectWhereSpy.mock.calls[0]![0] as never);
    const i = q.params.indexOf('email');
    expect(q.sql).toContain(`lower($${i + 1}) = $${i + 2}`);
    expect(q.params[i + 1]).toBe('mixed.case@acme.example');
    // Only browser-granted password logins are candidates, so a stale row
    // without access can neither take the token nor block it.
    expect(q.params).toEqual(expect.arrayContaining(['authMethod', 'password', 'browserAccess', 'granted']));
    expect(resetMails()).toEqual([expect.objectContaining({ mail: expect.objectContaining({ email: 'Mixed.Case@Acme.Example', portalUserId: USER_ID, orgId: ORG_ID }) })]);
    expect(enqueueSpy.mock.calls).toEqual([[fakeMailLinks[0]!.id, 'portal_password_reset']]);
  });

  // Two password logins in ONE org that differ only by case: no principled
  // pick, so no token. The response is the uniform 200 an unknown address gets.
  it('case-only duplicates in one org fail closed with the uniform response (#11541)', async () => {
    const control = await (await forgot({ email: 'nobody@acme.example', orgId: ORG_ID })).text();
    portalRateLimitBuckets.clear();
    userRows.current = [
      activeRow({ id: USER_ID, email: 'Cust@Acme.Example' }),
      activeRow({ id: '11111111-2222-4333-8444-000000000002', email: 'cust@acme.example' }),
    ];
    const res = await forgot({ email: 'cust@acme.example' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(control);
    expect(resetMails()).toEqual([]);
  });

  it('case-only duplicates fail closed on the orgId-scoped lookup too (#11541)', async () => {
    const control = await (await forgot({ email: 'nobody@acme.example', orgId: ORG_ID })).text();
    portalRateLimitBuckets.clear();
    userRows.current = [
      activeRow({ id: USER_ID, email: 'Cust@Acme.Example' }),
      activeRow({ id: '11111111-2222-4333-8444-000000000002', email: 'cust@acme.example' }),
    ];
    const res = await forgot({ email: 'cust@acme.example', orgId: ORG_ID });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(control);
    expect(resetMails()).toEqual([]);
  });

  it('more candidates than the cap (all in distinct orgs) fail closed with the uniform response', async () => {
    const control = await (await forgot({ email: 'nobody@acme.example' })).text();
    portalRateLimitBuckets.clear();
    userRows.current = Array.from({ length: PORTAL_LOGIN_CANDIDATE_CAP + 1 }, (_, n) => activeRow({
      id: `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`,
      orgId: `7c0a1f7e-3333-4222-8333-${String(n).padStart(12, '0')}`,
    }));
    const res = await forgot({ email: 'cust@acme.example' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(control);
    expect(resetMails()).toEqual([]);
    expect(selectLimitSpy).toHaveBeenCalledWith(PORTAL_LOGIN_CANDIDATE_CAP + 1);
  });

  it('one address in two different orgs still resets one of them (unchanged)', async () => {
    userRows.current = [
      activeRow({ id: USER_ID, email: 'cust@acme.example' }),
      activeRow({ id: '11111111-2222-4333-8444-000000000002', orgId: OTHER_ORG, email: 'Cust@Acme.Example' }),
    ];
    const res = await forgot({ email: 'cust@acme.example' });
    expect(res.status).toBe(200);
    expect(resetMails()).toHaveLength(1);
  });

  it('does not mint or email a reset for an Entra identity', async () => {
    userRow.current = { id: USER_ID, orgId: ORG_ID, email: 'entra@acme.example', authMethod: 'entra' };
    const res = await forgot({ email: 'entra@acme.example', orgId: ORG_ID });
    expect(res.status).toBe(200);
    expect(resetMails()).toEqual([]);
  });
});

describe('POST /auth/forgot-password — limits', () => {
  const activeRow = () => invited({ status: 'active', passwordHash: 'old-hash' });

  it('a source repeating requests for one address is refused, another source is not', async () => {
    for (let i = 0; i < FORGOT_PASSWORD_RATE_LIMIT.maxAttempts; i++) {
      clientIp.current = '203.0.113.50';
      expect((await forgot({ email: 'cust@acme.example' })).status).toBe(200);
    }
    clientIp.current = '203.0.113.50';
    expect((await forgot({ email: 'cust@acme.example' })).status).toBe(429);
    clientIp.current = '203.0.113.51';
    expect((await forgot({ email: 'cust@acme.example' })).status).toBe(200);
  });

  it('requests for one address from many sources are answered, and the mails stay capped per address', async () => {
    userRow.current = activeRow();
    const total = FORGOT_PASSWORD_RATE_LIMIT.maxAttempts + 3;
    const statuses: number[] = [];
    for (let i = 0; i < total; i++) {
      clientIp.current = `198.51.100.${i + 1}`;
      statuses.push((await forgot({ email: 'cust@acme.example' })).status);
    }
    expect(statuses).toEqual(Array(total).fill(200));
    expect(resetMails()).toHaveLength(FORGOT_PASSWORD_RATE_LIMIT.maxAttempts);
  });

  it('requests for an unknown address use none of the address mail budget', async () => {
    for (let i = 0; i < FORGOT_PASSWORD_RATE_LIMIT.maxAttempts + 2; i++) {
      clientIp.current = `198.51.100.${i + 1}`;
      expect((await forgot({ email: 'cust@acme.example' })).status).toBe(200);
    }
    userRow.current = activeRow();
    clientIp.current = '203.0.113.77';
    expect((await forgot({ email: 'cust@acme.example' })).status).toBe(200);
    expect(resetMails()).toHaveLength(1);
  });
});

describe('POST /auth/forgot-password — response time', () => {
  const activeRow = () => invited({ status: 'active', passwordHash: 'old-hash' });
  const PENDING = Symbol('pending');
  const settleWithin = <T,>(p: T | Promise<T>, ms: number) =>
    Promise.race([Promise.resolve(p), new Promise<typeof PENDING>((r) => setTimeout(() => r(PENDING), ms))]);

  it.each([
    ['an eligible address', true],
    ['an unknown address', false],
  ])('answers %s only after the shared minimum time; the mail is made elsewhere', async (_label, eligible) => {
    userRow.current = eligible ? activeRow() : null;
    let releaseFloor!: () => void;
    floorGate.current = new Promise<void>((r) => { releaseFloor = r; });

    const pending = forgot({ email: 'cust@acme.example' });
    expect(await settleWithin(pending, 50)).toBe(PENDING);
    releaseFloor();
    const res = await settleWithin(pending, 1000);
    expect(res).not.toBe(PENDING);
    expect((res as Response).status).toBe(200);
    expect(resetMails()).toHaveLength(eligible ? 1 : 0);
  });

  it('a refused request also answers only after the shared minimum time', async () => {
    clientIp.current = '203.0.113.60';
    for (let i = 0; i < FORGOT_PASSWORD_RATE_LIMIT.maxAttempts; i++) await forgot({ email: 'nobody@acme.example' });
    let releaseFloor!: () => void;
    floorGate.current = new Promise<void>((r) => { releaseFloor = r; });
    const pending = forgot({ email: 'nobody@acme.example' });
    expect(await settleWithin(pending, 50)).toBe(PENDING);
    releaseFloor();
    const res = await settleWithin(pending, 1000);
    expect((res as Response).status).toBe(429);
  });

  it('eligible and unknown addresses leave a request of the same form and one job each', async () => {
    userRow.current = activeRow();
    await forgot({ email: 'cust@acme.example' });
    userRow.current = null;
    await forgot({ email: 'nobody@acme.example' });
    const form = (link: (typeof fakeMailLinks)[number]) => Object.entries(link.mail).map(([key, value]) => [key, typeof value]);
    expect(fakeMailLinks).toHaveLength(2);
    expect(form(fakeMailLinks[1]!)).toEqual(form(fakeMailLinks[0]!));
    expect(enqueueSpy).toHaveBeenCalledTimes(2);
  });

  it('a request that could not be stored is answered 503 for both, a job that could not be queued is not', async () => {
    fakeMailLinkFailure.error = new Error('postgres down for cust@acme.example');
    userRow.current = activeRow();
    const eligible = await forgot({ email: 'cust@acme.example' });
    userRow.current = null;
    const unknown = await forgot({ email: 'nobody@acme.example' });
    expect([eligible.status, unknown.status]).toEqual([503, 503]);
    expect(await eligible.text()).toBe(await unknown.text());
    fakeMailLinkFailure.error = null;
    enqueueSpy.mockResolvedValueOnce(false);
    expect((await forgot({ email: 'nobody@acme.example' })).status).toBe(200);
  });

  it('eligible and unknown addresses get the same body', async () => {
    userRow.current = activeRow();
    const sent = await (await forgot({ email: 'cust@acme.example' })).text();
    userRow.current = null;
    const unknown = await (await forgot({ email: 'nobody@acme.example' })).text();
    expect(sent).toBe(unknown);
  });
});

// ---------------------------------------------------------------------------
// Portal registration W3 (#11380): the access policy on every password path
// (inv. 7 / 8 / 11, Review Focus 1). Each refusal is today's failure exactly.
// ---------------------------------------------------------------------------

describe('access policy on forgot-password, reset and accept-invite (W3)', () => {
  const activeRow = (over: Record<string, unknown> = {}) => invited({ status: 'active', passwordHash: 'old-hash', ...over });

  it('forgot-password, policy allowed: a password row with browser access gets a token and an email (control)', async () => {
    userRow.current = activeRow();
    const res = await forgot({ email: 'cust@acme.example', orgId: ORG_ID });
    expect(res.status).toBe(200);
    expect(resetMails()).toHaveLength(1);
    expect(resolvePolicy).toHaveBeenCalledWith(ORG_ID);
  });

  it('forgot-password under sso_only returns the uniform 200 and issues no token', async () => {
    userRow.current = null; // an unknown address: the uniform answer to compare against
    const control = await (await forgot({ email: 'nobody@acme.example', orgId: ORG_ID })).text();
    portalRateLimitBuckets.clear();
    userRow.current = activeRow();
    ssoOnly();
    const res = await forgot({ email: 'cust@acme.example', orgId: ORG_ID });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(control);
    expect(resetMails()).toEqual([]);
  });

  it('forgot-password issues no token for a password row without browser access', async () => {
    userRow.current = activeRow({ browserAccess: 'none' });
    const res = await forgot({ email: 'cust@acme.example', orgId: ORG_ID });
    expect(res.status).toBe(200);
    expect(resetMails()).toEqual([]);
  });

  it('reset token consumed under sso_only → 400 Invalid or expired reset token, hash unchanged', async () => {
    userRow.current = activeRow();
    const token = await mintReset();
    ssoOnly();
    const res = await reset({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid or expired reset token', code: 'reset_link_invalid' });
    expect(updateSpy).not.toHaveBeenCalled();
    // The token was burned: a later retry is the same 400, even once password is allowed again.
    resolvePolicy.mockImplementation(async (orgId: string) => policyFor(orgId, 'allowed'));
    expect((await reset({ token, password: 'Str0ngPass!' })).status).toBe(400);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('invite consumed under sso_only → generic 400, account stays invited', async () => {
    userRow.current = invited();
    const token = await mintInvite();
    ssoOnly();
    const res = await post({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid or expired invite' });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(userRow.current.status).toBe('invited');
  });

  it('the policy refusal hides org state: sso_only plus an unavailable org is still the generic invite 400', async () => {
    userRow.current = invited();
    const token = await mintInvite();
    ssoOnly();
    activeOrgMock.mockResolvedValue(null);
    const res = await post({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid or expired invite' });
  });

  it('an accepted invite mints a password session', async () => {
    userRow.current = invited();
    const token = await mintInvite();
    const res = await post({ token, password: 'Str0ngPass!' });
    expect(res.status).toBe(200);
    const { portalSessions } = await import('./helpers');
    const { accessToken } = await res.json();
    expect(portalSessions.get(accessToken)).toMatchObject({ portalUserId: USER_ID, orgId: ORG_ID, method: 'password' });
  });
});
