import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../services/jwt', () => ({
  verifyToken: vi.fn()
}));

vi.mock('../services/permissions', () => ({
  getUserPermissions: vi.fn(),
  hasPermission: vi.fn(),
  canAccessOrg: vi.fn(),
  canAccessSite: vi.fn(),
  clearPermissionCache: vi.fn(),
  PERMISSIONS: {
    DEVICES_READ: { resource: 'devices', action: 'read' },
    DEVICES_WRITE: { resource: 'devices', action: 'write' },
    SCRIPTS_READ: { resource: 'scripts', action: 'read' },
    SCRIPTS_WRITE: { resource: 'scripts', action: 'write' }
  }
}));

vi.mock('../services/tokenRevocation', () => ({
  isUserTokenRevoked: vi.fn().mockResolvedValue(false),
  isTokenIssuedBeforePasswordChange: vi.fn(() => false)
}));

vi.mock('../services/tenantStatus', () => ({
  TenantInactiveError: class TenantInactiveError extends Error {},
  assertActiveTenantContext: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../services/auditEvents', () => ({
  writeAuditEvent: vi.fn()
}));

// Default: policy never requires MFA. Individual gate tests below override
// this per-call via mockResolvedValue/mockResolvedValueOnce.
vi.mock('../services/mfaPolicy', () => ({
  getEffectiveMfaPolicy: vi.fn(async () => ({
    required: false,
    allowedMethods: { totp: true, sms: true, passkey: true },
    idpStepUpAllowed: false,
    pendingEnrollment: null,
    source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: false, graceWindow: 'none' as const }
  }))
}));

// Default to pass-through; the propagation test below overrides it to
// return a deny Response the way the real guard does.
const ipGuardMocks = vi.hoisted(() => ({
  ipAllowlistGuard: vi.fn(async (_c: unknown, next: () => Promise<void>) => {
    await next();
  })
}));

vi.mock('./ipAllowlistGuard', () => ({
  ipAllowlistGuard: ipGuardMocks.ipAllowlistGuard
}));

const mobileBlockMocks = vi.hoisted(() => ({
  getBoundMobileDeviceBlock: vi.fn(async (): Promise<{ reason: string | null } | null> => null)
}));

vi.mock('./mobileDeviceBlocked', () => ({
  getBoundMobileDeviceBlock: mobileBlockMocks.getBoundMobileDeviceBlock,
  mobileDeviceBlockedResponse: (c: any, block: { reason: string | null }) => c.json({
    error: 'This device has been deactivated. Please re-pair to continue.',
    code: 'device_blocked',
    reason: block.reason
  }, 403)
}));

const rateLimitMocks = vi.hoisted(() => ({ rateLimiter: vi.fn() }));
vi.mock('../services/rate-limit', () => ({ rateLimiter: rateLimitMocks.rateLimiter }));
vi.mock('../services/redis', () => ({ getRedis: () => ({}) }));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  db: {
    select: vi.fn()
  },
  withRequestDbAccessContext: vi.fn(async (_context, fn) => fn()),
  withDbAccessContext: vi.fn(async (_context, fn) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn())
}));

// partnerGuard (composed with authMiddleware in the #6627 interplay tests)
// imports the activation reconciler; its DB-writing internals are irrelevant
// here — a pending partner with no payment method never reconciles.
vi.mock('../services/partnerActivation', () => ({
  shouldActivatePendingPartner: vi.fn(() => false),
  activatePartnerRow: vi.fn()
}));

vi.mock('../db/schema', () => ({
  partners: {
    id: 'partners.id',
    status: 'partners.status',
    trustState: 'partners.trustState',
    settings: 'partners.settings',
    emailVerifiedAt: 'partners.emailVerifiedAt',
    paymentMethodAttachedAt: 'partners.paymentMethodAttachedAt',
    billingSubscriptionStatus: 'partners.billingSubscriptionStatus',
    deletedAt: 'partners.deletedAt'
  },
  users: {
    id: 'id',
    email: 'email',
    name: 'name',
    status: 'status',
    passwordChangedAt: 'passwordChangedAt',
    mfaEnabled: 'mfaEnabled',
    partnerId: 'partnerId',
    isPlatformAdmin: 'isPlatformAdmin',
    authEpoch: 'authEpoch',
    mfaEpoch: 'mfaEpoch'
  },
  partnerUsers: {
    userId: 'partnerUsers.userId',
    partnerId: 'partnerUsers.partnerId',
    roleId: 'partnerUsers.roleId',
    orgAccess: 'partnerUsers.orgAccess',
    orgIds: 'partnerUsers.orgIds'
  },
  organizationUsers: {
    userId: 'organizationUsers.userId',
    orgId: 'organizationUsers.orgId',
    roleId: 'organizationUsers.roleId'
  },
  organizations: {
    id: 'organizations.id',
    partnerId: 'organizations.partnerId'
  },
  roles: {
    id: 'roles.id',
    forceMfa: 'roles.forceMfa'
  }
}));

import { Hono } from 'hono';
import type { HTTPException } from 'hono/http-exception';
import { httpExceptionResponse } from './httpExceptionResponse';
import { authMiddleware, computeAccessibleOrgIds, requireScope, requirePermission, requireMfa, requireInteractiveSession, requireOrg, requirePartner, requireOrgAccess, requireSiteAccess, resolveOrgAccess, isMfaEnrollmentExemptPath, AuthContext, hasSatisfiedMfa } from './auth';
import { verifyToken } from '../services/jwt';
import { isTokenIssuedBeforePasswordChange, isUserTokenRevoked } from '../services/tokenRevocation';
import { db, withDbAccessContext, withRequestDbAccessContext } from '../db';
import { getRequestStatementBudgetMs } from '../db/requestStatementBudget';
import { userRateLimit } from './userRateLimit';
import { getUserPermissions, hasPermission, canAccessOrg, canAccessSite } from '../services/permissions';
import { assertActiveTenantContext, TenantInactiveError } from '../services/tenantStatus';
import { getEffectiveMfaPolicy } from '../services/mfaPolicy';
import { partnerGuard, isPartnerGuardExemptPath } from './partnerGuard';

const basePayload = {
  sub: 'user-123',
  email: 'test@example.com',
  roleId: 'role-123',
  orgId: 'org-123',
  partnerId: 'partner-123',
  scope: 'organization' as const,
  type: 'access' as const,
  mfa: false,
  iat: 1_700_000_000,
  // Epoch/session claims (core-auth hardening PR 1, Task 8). Default to a
  // valid, matching epoch so pre-existing tests below don't trip the new
  // epoch gate; auth.epoch.test.ts covers the gate's rejection branches.
  aep: 1,
  mep: 1,
  sid: 'sess-123'
};

const activeUser = {
  id: 'user-123',
  email: 'test@example.com',
  name: 'Test User',
  status: 'active',
  passwordChangedAt: null as Date | null,
  // Default to enrolled so existing tests don't pick up the new role-MFA
  // gate; the gate-specific tests below override this explicitly.
  mfaEnabled: true,
  partnerId: 'partner-123',
  isPlatformAdmin: false,
  // Matches basePayload's aep/mep so the new epoch gate (Task 8) doesn't
  // reject these pre-existing tests.
  authEpoch: 1,
  mfaEpoch: 1
};

// User who hasn't enrolled MFA yet — used by force_mfa gate tests.
const unenrolledUser = {
  ...activeUser,
  mfaEnabled: false
};

const baseAuth = {
  principal: { kind: 'user_session' } as const,
  user: {
    id: 'user-123',
    email: 'test@example.com',
    name: 'Test User',
    isPlatformAdmin: false
  },
  token: basePayload,
  partnerId: basePayload.partnerId,
  orgId: basePayload.orgId,
  scope: basePayload.scope,
  accessibleOrgIds: [basePayload.orgId],
  orgCondition: vi.fn(),
  canAccessOrg: (orgId: string) => orgId === basePayload.orgId
};

function mockUserSelect(rows: Array<typeof activeUser>) {
  vi.mocked(db.select).mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows)
      })
    })
  } as any);
}

function selectWithLimit(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows)
      })
    })
  };
}

function selectWithWhere(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(rows)
    })
  };
}

function buildAuthApp() {
  const app = new Hono();
  app.use(authMiddleware);
  app.get('/test', (c) => c.json({ auth: c.get('auth') }));
  return app;
}

describe('authMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(verifyToken).mockReset();
    vi.mocked(isUserTokenRevoked).mockResolvedValue(false);
    vi.mocked(isTokenIssuedBeforePasswordChange).mockReturnValue(false);
    vi.mocked(assertActiveTenantContext).mockResolvedValue(undefined);
  });

  it('rejects missing authorization header', async () => {
    const app = buildAuthApp();

    const res = await app.request('/test');

    expect(res.status).toBe(401);
    expect(vi.mocked(verifyToken)).not.toHaveBeenCalled();
  });

  it('rejects invalid token', async () => {
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue(null);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer invalid' }
    });

    expect(res.status).toBe(401);
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });

  it('rejects non-access token', async () => {
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue({ ...basePayload, type: 'refresh' });

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(401);
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });

  it('rejects when user is missing', async () => {
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue(basePayload);
    mockUserSelect([]);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(401);
  });

  it('rejects when user is inactive', async () => {
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue(basePayload);
    mockUserSelect([{ ...activeUser, status: 'suspended' }]);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(403);
  });

  it('rejects when the token predates the current password change', async () => {
    const app = buildAuthApp();
    const passwordChangedAt = new Date('2026-06-19T10:00:00Z');
    vi.mocked(verifyToken).mockResolvedValue(basePayload);
    vi.mocked(isTokenIssuedBeforePasswordChange).mockReturnValue(true);
    mockUserSelect([{ ...activeUser, passwordChangedAt }]);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(401);
    expect(isTokenIssuedBeforePasswordChange).toHaveBeenCalledWith(
      basePayload.iat,
      passwordChangedAt
    );
  });

  it('sets auth context for valid token', async () => {
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue(basePayload);
    mockUserSelect([activeUser]);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(verifyToken)).toHaveBeenCalledWith('token');
    const body = await res.json();
    expect(body.auth).toMatchObject({
      user: {
        id: activeUser.id,
        email: activeUser.email,
        name: activeUser.name
      },
      token: basePayload,
      partnerId: basePayload.partnerId,
      orgId: basePayload.orgId,
      scope: basePayload.scope
    });
    expect(vi.mocked(withRequestDbAccessContext)).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: basePayload.scope,
        orgId: basePayload.orgId,
        accessibleOrgIds: [basePayload.orgId]
      }),
      expect.any(Function)
    );
  });

  it('checks the IP allowlist before entering the request database context', async () => {
    let requestContextActive = false;
    let handlerSawRequestContext = false;
    const app = new Hono();
    app.use(authMiddleware);
    app.get('/test', (c) => {
      handlerSawRequestContext = requestContextActive;
      return c.json({ ok: true });
    });

    vi.mocked(verifyToken).mockResolvedValue(basePayload);
    mockUserSelect([activeUser]);
    vi.mocked(withRequestDbAccessContext).mockImplementationOnce(async (_context, fn) => {
      requestContextActive = true;
      try {
        return await fn();
      } finally {
        requestContextActive = false;
      }
    });
    ipGuardMocks.ipAllowlistGuard.mockImplementationOnce(async (_c, next) => {
      expect(requestContextActive).toBe(false);
      await next();
    });

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(handlerSawRequestContext).toBe(true);
    expect(ipGuardMocks.ipAllowlistGuard.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(withRequestDbAccessContext).mock.invocationCallOrder[0]!,
    );
  });

  // #8334 / #1105 — a per-user Redis limiter registered as route middleware must
  // be evaluated BEFORE authMiddleware takes a pooled connection (opens the
  // request transaction). `runOutsideDbContext` could not do this: it leaves the
  // outer transaction held. These assert on the real transaction opener.
  describe('pre-context rate limiters (#8334)', () => {
    function limitedApp() {
      let handlerRuns = 0;
      const app = new Hono();
      app.use(authMiddleware);
      app.post('/limited', userRateLimit('enroll-write', 10, 60), (c) => {
        handlerRuns++;
        return c.json({ ok: true });
      });
      return { app, runs: () => handlerRuns };
    }

    it('runs the limiter before the request transaction is opened, and only once', async () => {
      const { app, runs } = limitedApp();
      vi.mocked(verifyToken).mockResolvedValue(basePayload);
      mockUserSelect([activeUser]);
      let contextOpenAtLimiter: boolean | undefined;
      let contextOpen = false;
      vi.mocked(withRequestDbAccessContext).mockImplementationOnce(async (_context, fn) => {
        contextOpen = true;
        try {
          return await fn();
        } finally {
          contextOpen = false;
        }
      });
      rateLimitMocks.rateLimiter.mockImplementation(async () => {
        contextOpenAtLimiter = contextOpen;
        return { allowed: true, remaining: 9, resetAt: new Date() };
      });

      const res = await app.request('/limited', { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect(runs()).toBe(1);
      expect(contextOpenAtLimiter).toBe(false);
      expect(rateLimitMocks.rateLimiter).toHaveBeenCalledTimes(1);
      expect(rateLimitMocks.rateLimiter).toHaveBeenCalledWith(expect.anything(), `rl:enroll-write:${activeUser.id}`, 10, 60);
      expect(rateLimitMocks.rateLimiter.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(withRequestDbAccessContext).mock.invocationCallOrder[0]!,
      );
    });

    it('a denied limiter answers 429 without ever opening the request transaction', async () => {
      const { app, runs } = limitedApp();
      vi.mocked(verifyToken).mockResolvedValue(basePayload);
      mockUserSelect([activeUser]);
      vi.mocked(withRequestDbAccessContext).mockClear();
      vi.mocked(withDbAccessContext).mockClear();
      rateLimitMocks.rateLimiter.mockResolvedValue({ allowed: false, remaining: 0, resetAt: new Date() });

      const res = await app.request('/limited', { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(429);
      expect(runs()).toBe(0);
      expect(vi.mocked(withRequestDbAccessContext)).not.toHaveBeenCalled();
      // Neither request-transaction opener ran.
      expect(vi.mocked(withDbAccessContext)).not.toHaveBeenCalled();
    });
  });

  it('rejects a blocked signed mobile binding on an ordinary authenticated API path', async () => {
    const app = buildAuthApp();
    const boundPayload = { ...basePayload, mdid: 'blocked-installation-id' };
    vi.mocked(verifyToken).mockResolvedValue(boundPayload);
    mobileBlockMocks.getBoundMobileDeviceBlock.mockResolvedValueOnce({
      reason: 'lost phone'
    });
    mockUserSelect([activeUser]);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer blocked-bound-token' }
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'device_blocked',
      reason: 'lost phone'
    });
    expect(mobileBlockMocks.getBoundMobileDeviceBlock).toHaveBeenCalledWith(
      boundPayload.sub,
      boundPayload.mdid
    );
  });

  it('propagates the ipAllowlistGuard deny Response instead of swallowing it', async () => {
    // Regression: the guard returns its 403 as a value (it does not throw).
    // authMiddleware must return the withRequestDbAccessContext result, otherwise
    // the Response is dropped, the Hono context is never finalized, and the
    // request 500s with "Context is not finalized" instead of the 403.
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue(basePayload);
    mockUserSelect([activeUser]);
    ipGuardMocks.ipAllowlistGuard.mockImplementationOnce(async (c: any) =>
      c.json({ code: 'ip_not_allowed', error: 'Access denied from this IP address' }, 403)
    );

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('ip_not_allowed');
    expect(vi.mocked(withRequestDbAccessContext)).not.toHaveBeenCalled();
    // Neither request-transaction opener ran.
    expect(vi.mocked(withDbAccessContext)).not.toHaveBeenCalled();
  });

  it('keeps self-managed handlers outside the request database context', async () => {
    let handlerCalled = false;
    const app = new Hono();
    app.use(authMiddleware);
    app.post('/api/v1/invoices/:id/pay-link', (c) => {
      handlerCalled = true;
      return c.json({ ok: true });
    });

    vi.mocked(verifyToken).mockResolvedValue(basePayload);
    mockUserSelect([activeUser]);

    const res = await app.request('/api/v1/invoices/invoice-1/pay-link', {
      method: 'POST',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(handlerCalled).toBe(true);
    expect(ipGuardMocks.ipAllowlistGuard).toHaveBeenCalledOnce();
    expect(vi.mocked(withRequestDbAccessContext)).not.toHaveBeenCalled();
    // Neither request-transaction opener ran.
    expect(vi.mocked(withDbAccessContext)).not.toHaveBeenCalled();
  });

  describe('request statement budget', () => {
    const KNOB = 'DB_REQUEST_STATEMENT_TIMEOUT_MS';
    const original = process.env[KNOB];
    const restore = () => {
      if (original === undefined) delete process.env[KNOB];
      else process.env[KNOB] = original;
    };

    it('the handler runs with DB_REQUEST_STATEMENT_TIMEOUT_MS as the budget inside the request-long wrap', async () => {
      process.env[KNOB] = '4321';
      try {
        let seen: number | undefined;
        const app = new Hono();
        app.use(authMiddleware);
        app.get('/budget', (c) => {
          seen = getRequestStatementBudgetMs();
          return c.json({ ok: true });
        });
        vi.mocked(verifyToken).mockResolvedValue(basePayload);
        mockUserSelect([activeUser]);

        const res = await app.request('/budget', { headers: { Authorization: 'Bearer token' } });

        expect(res.status).toBe(200);
        expect(vi.mocked(withRequestDbAccessContext)).toHaveBeenCalledOnce();
        expect(seen).toBe(4321);
      } finally {
        restore();
      }
    });

    it('a self-managed handler (no request-long wrap) runs with the same budget', async () => {
      process.env[KNOB] = '4321';
      try {
        let seen: number | undefined;
        const app = new Hono();
        app.use(authMiddleware);
        app.post('/api/v1/invoices/:id/pay-link', (c) => {
          seen = getRequestStatementBudgetMs();
          return c.json({ ok: true });
        });
        vi.mocked(verifyToken).mockResolvedValue(basePayload);
        mockUserSelect([activeUser]);

        const res = await app.request('/api/v1/invoices/invoice-1/pay-link', {
          method: 'POST',
          headers: { Authorization: 'Bearer token' },
        });

        expect(res.status).toBe(200);
        expect(vi.mocked(withRequestDbAccessContext)).not.toHaveBeenCalled();
        expect(seen).toBe(4321);
      } finally {
        restore();
      }
    });
  });

  it('uses the live owning partner for an organization token whose authorization partnerId is null', async () => {
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue({ ...basePayload, partnerId: null });
    mockUserSelect([{ ...activeUser, partnerId: 'partner-current' }]);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(ipGuardMocks.ipAllowlistGuard).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Function),
      {
        partnerId: 'partner-current',
        isPlatformAdmin: false,
        actorId: activeUser.id,
        actorEmail: activeUser.email,
      },
    );
    expect((await res.json()).auth.partnerId).toBeNull();
  });

  it('rejects active users when their tenant context is inactive or deleted', async () => {
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue(basePayload);
    vi.mocked(assertActiveTenantContext).mockRejectedValue(new TenantInactiveError('Organization is not active'));
    mockUserSelect([activeUser]);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(403);
  });

  it('rejects revoked access tokens', async () => {
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue(basePayload);
    vi.mocked(isUserTokenRevoked).mockResolvedValue(true);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(401);
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });

  it('restricts partner scope to selected orgIds from partner membership', async () => {
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue({
      ...basePayload,
      scope: 'partner',
      orgId: null
    });

    vi.mocked(db.select)
      .mockReturnValueOnce(selectWithLimit([activeUser]) as any)
      .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'selected', orgIds: ['org-a', 'org-b'] }]) as any)
      .mockReturnValueOnce(selectWithWhere([{ id: 'org-a' }]) as any);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.auth.scope).toBe('partner');
    expect(body.auth.accessibleOrgIds).toEqual(['org-a']);
  });

  // Quick Support: the hidden 'quick_support' org can never be in the curated
  // orgIds list (it is absent from every org picker), so a 'selected' partner
  // user with an empty list must still hit the database to pick it up. Before
  // this, the empty list short-circuited to [] and the technician's own
  // support sessions came back as a silent zero-row read.
  //
  // This pins that the query HAPPENS; that it resolves the right org through
  // real RLS is covered by supportSessionsRls.integration.test.ts.
  it('still resolves orgs for partner orgAccess=selected with an empty list', async () => {
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue({
      ...basePayload,
      scope: 'partner',
      orgId: null
    });

    vi.mocked(db.select)
      .mockReturnValueOnce(selectWithLimit([activeUser]) as any)
      .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'selected', orgIds: [] }]) as any)
      .mockReturnValueOnce(selectWithWhere([{ id: 'hidden-quick-support-org' }]) as any);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.auth.accessibleOrgIds).toEqual(['hidden-quick-support-org']);
    // user lookup + membership lookup + the org query that used to be skipped
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(3);
  });

  it('enforces partner orgAccess=none as no accessible organizations', async () => {
    const app = buildAuthApp();
    vi.mocked(verifyToken).mockResolvedValue({
      ...basePayload,
      scope: 'partner',
      orgId: null
    });

    vi.mocked(db.select)
      .mockReturnValueOnce(selectWithLimit([activeUser]) as any)
      .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'none', orgIds: null }]) as any);

    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.auth.scope).toBe('partner');
    expect(body.auth.accessibleOrgIds).toEqual([]);
  });

  // ---- Role-level force_mfa gate (Task 8) ----
  //
  const requirePolicy = {
    required: true,
    allowedMethods: { totp: true, sms: true, passkey: true },
    idpStepUpAllowed: false,
    pendingEnrollment: null,
    source: { roleForceMfa: true, settingsRequireMfa: false, killSwitchOff: false, graceWindow: 'none' as const }
  };
  const noRequirePolicy = {
    required: false,
    allowedMethods: { totp: true, sms: true, passkey: true },
    idpStepUpAllowed: false,
    pendingEnrollment: null,
    source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: false, graceWindow: 'none' as const }
  };

  it('returns 428 mfa_enrollment_required when the effective policy requires MFA and the user has none enabled', async () => {
    const app = new Hono();
    app.use(authMiddleware);
    app.get('/test', (c) => c.json({ ok: true }));
    app.post('/api/v1/partner/me', (c) => c.json({ ok: true }));

    vi.mocked(verifyToken).mockResolvedValue({
      ...basePayload,
      scope: 'partner',
      orgId: null
    });

    vi.mocked(db.select)
      // 1) user lookup only — the enrollment gate now delegates the
      // required/allowed decision entirely to the mocked resolver below,
      // so no second db.select for a role-join is issued here.
      .mockReturnValueOnce(selectWithLimit([unenrolledUser]) as any);
    vi.mocked(getEffectiveMfaPolicy).mockResolvedValue(requirePolicy);

    const res = await app.request('/api/v1/partner/me', {
      method: 'POST',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(428);
    const body = await res.json();
    expect(body).toEqual({
      error: 'mfa_enrollment_required',
      enrollUrl: '/auth/mfa/setup'
    });
    expect(vi.mocked(getEffectiveMfaPolicy)).toHaveBeenCalledWith({
      scope: 'partner',
      userId: unenrolledUser.id,
      orgId: null,
      partnerId: basePayload.partnerId
    });
  });

  it('allows an unenrolled user to reach /auth/mfa/setup-totp WITHOUT calling the resolver (exempt path checked first)', async () => {
    const app = new Hono();
    app.use(authMiddleware);
    app.post('/api/v1/auth/mfa/setup-totp', (c) => c.json({ secret: 'abc' }));

    vi.mocked(verifyToken).mockResolvedValue({
      ...basePayload,
      scope: 'partner',
      orgId: null
    });

    vi.mocked(db.select)
      // 1) user lookup
      .mockReturnValueOnce(selectWithLimit([unenrolledUser]) as any)
      // 2) exempt path skips the resolver entirely, so the next select is
      // computeAccessibleOrgIds → partnerUsers (orgAccess only)
      .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'none', orgIds: null }]) as any);

    const res = await app.request('/api/v1/auth/mfa/setup-totp', {
      method: 'POST',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).not.toBe(428);
    expect(res.status).toBe(200);
    // I4: exempt paths must not pay the resolver's extra DB cost.
    expect(vi.mocked(getEffectiveMfaPolicy)).not.toHaveBeenCalled();
  });

  it('allows an unenrolled user to load /auth/mfa/enrollment-options through the 428 gate', async () => {
    const app = new Hono();
    app.use(authMiddleware);
    app.get('/api/v1/auth/mfa/enrollment-options', (c) => c.json({ allowedMethods: {} }));

    vi.mocked(verifyToken).mockResolvedValue({
      ...basePayload,
      scope: 'partner',
      orgId: null,
    });
    vi.mocked(db.select)
      .mockReturnValueOnce(selectWithLimit([unenrolledUser]) as any)
      .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'none', orgIds: null }]) as any);

    const res = await app.request('/api/v1/auth/mfa/enrollment-options', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(getEffectiveMfaPolicy)).not.toHaveBeenCalled();
  });

  // I6: passkey registration is an enrollment action (passkey is the always-
  // allowed, phishing-resistant factor). A policy-required-but-unenrolled user
  // MUST be able to reach /auth/passkeys/register/* — otherwise the broadened
  // 428 gate locks them out of the one factor the resolver always permits.
  it('I6: allows an unenrolled user to reach /auth/passkeys/register/options (exempt from the 428 gate)', async () => {
    const app = new Hono();
    app.use(authMiddleware);
    app.post('/api/v1/auth/passkeys/register/options', (c) => c.json({ challenge: 'abc' }));

    vi.mocked(verifyToken).mockResolvedValue({
      ...basePayload,
      scope: 'partner',
      orgId: null
    });

    vi.mocked(db.select)
      .mockReturnValueOnce(selectWithLimit([unenrolledUser]) as any)
      .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'none', orgIds: null }]) as any);

    const res = await app.request('/api/v1/auth/passkeys/register/options', {
      method: 'POST',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).not.toBe(428);
    expect(res.status).toBe(200);
    expect(vi.mocked(getEffectiveMfaPolicy)).not.toHaveBeenCalled();
  });

  it('exempts /sso/reauth/* from forced MFA enrollment', () => {
    // A policy-required, unenrolled, passwordless SSO user is the entire target
    // population. Without this exemption authMiddleware 428s them before the
    // handler runs and the enrollment flow can never start.
    expect(isMfaEnrollmentExemptPath('/api/v1/sso/reauth/start')).toBe(true);
    expect(isMfaEnrollmentExemptPath('/sso/reauth/start')).toBe(true);
  });

  it('does not exempt other /sso paths', () => {
    expect(isMfaEnrollmentExemptPath('/api/v1/sso/providers')).toBe(false);
    expect(isMfaEnrollmentExemptPath('/api/v1/sso/link/start/abc')).toBe(false);
  });

  it('exempts /auth/cf-access-logout/prepare (a logout action) from forced MFA enrollment (RMM-QA-164)', () => {
    // The route durably revokes refresh authority and mints a one-time
    // navigation ticket to the Cloudflare Access logout hops — pure
    // teardown, the CF-fronted twin of /auth/logout. A policy-required,
    // unenrolled Partner Admin (every fresh-install bootstrap admin since
    // RMM-QA-164) must still be able to sign out; without this the gate
    // 428s the prepare call and the CF session can never be terminated.
    expect(isMfaEnrollmentExemptPath('/api/v1/auth/cf-access-logout/prepare')).toBe(true);
    expect(isMfaEnrollmentExemptPath('/auth/cf-access-logout/prepare')).toBe(true);
  });

  it('does not widen the logout exemption beyond the prepare route', () => {
    expect(isMfaEnrollmentExemptPath('/api/v1/auth/cf-access-logout')).toBe(false);
    expect(isMfaEnrollmentExemptPath('/api/v1/auth/cf-access-logout/complete')).toBe(false);
    expect(isMfaEnrollmentExemptPath('/api/v1/auth/cf-access-logout/prepare/extra')).toBe(false);
  });

  // #6627: a pending hosted partner whose role requires MFA looped between
  // /account/inactive and the dashboard. The inactive screen's only call,
  // GET /partner/me, is exempt from partnerGuard but was NOT exempt from the
  // forced-MFA gate, so it 428'd and the screen had no status to render.
  // The exemption is method-scoped: only the read-only status lookup.
  it('#6627: exempts only a READ of /partner/me from forced MFA enrollment', () => {
    expect(isMfaEnrollmentExemptPath('/api/v1/partner/me', 'GET')).toBe(true);
    expect(isMfaEnrollmentExemptPath('/partner/me', 'GET')).toBe(true);
    expect(isMfaEnrollmentExemptPath('/api/v1/partner/me', 'HEAD')).toBe(true);
    // Any write, sub-path, sibling route, or unknown method stays gated.
    expect(isMfaEnrollmentExemptPath('/api/v1/partner/me', 'POST')).toBe(false);
    expect(isMfaEnrollmentExemptPath('/api/v1/partner/me', 'PATCH')).toBe(false);
    expect(isMfaEnrollmentExemptPath('/api/v1/partner/me')).toBe(false);
    expect(isMfaEnrollmentExemptPath('/api/v1/partner/me/', 'GET')).toBe(false);
    expect(isMfaEnrollmentExemptPath('/api/v1/partner/me/settings', 'GET')).toBe(false);
    expect(isMfaEnrollmentExemptPath('/api/v1/partner/dashboard', 'GET')).toBe(false);
  });

  describe('#6627: pending partner + MFA-required role (partnerGuard → authMiddleware)', () => {
    const pendingPartnerRow = {
      status: 'pending',
      trustState: 'unverified',
      settings: { statusActionUrl: 'https://billing.example.com/plans' },
      emailVerifiedAt: new Date(),
      paymentMethodAttachedAt: null,
      billingSubscriptionStatus: null,
      deletedAt: null
    };

    // Mirrors the production chain in index.ts: the global partner-status
    // guard (with its skip list) runs before the route-level authMiddleware.
    function buildPendingPartnerApp() {
      const app = new Hono();
      app.use('*', async (c, next) => {
        if (isPartnerGuardExemptPath(c.req.path)) return next();
        return partnerGuard(c, next);
      });
      app.use('*', authMiddleware);
      app.get('/api/v1/partner/me', (c) => c.json({ status: 'pending' }));
      app.post('/api/v1/partner/me', (c) => c.json({ ok: true }));
      app.get('/api/v1/devices', (c) => c.json({ data: [] }));
      app.get('/api/v1/auth/mfa/enrollment-options', (c) => c.json({ allowedMethods: {} }));
      return app;
    }

    beforeEach(() => {
      vi.mocked(verifyToken).mockResolvedValue({ ...basePayload, scope: 'partner', orgId: null });
      vi.mocked(getEffectiveMfaPolicy).mockResolvedValue(requirePolicy);
    });

    it('GET /partner/me reaches the handler (no 428, no 403) so the inactive screen can load status', async () => {
      vi.mocked(db.select)
        // partnerGuard is skipped for this path → first select is the user lookup
        .mockReturnValueOnce(selectWithLimit([unenrolledUser]) as any)
        .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'none', orgIds: null }]) as any);

      const res = await buildPendingPartnerApp().request('/api/v1/partner/me', {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'pending' });
      expect(vi.mocked(getEffectiveMfaPolicy)).not.toHaveBeenCalled();
    });

    it('a write to /partner/me is still 428 mfa_enrollment_required', async () => {
      vi.mocked(db.select).mockReturnValueOnce(selectWithLimit([unenrolledUser]) as any);

      const res = await buildPendingPartnerApp().request('/api/v1/partner/me', {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(428);
      expect((await res.json()).error).toBe('mfa_enrollment_required');
    });

    it('a protected route answers 403 PARTNER_INACTIVE before the MFA gate runs', async () => {
      vi.mocked(db.select).mockReturnValueOnce(selectWithLimit([pendingPartnerRow]) as any);

      const res = await buildPendingPartnerApp().request('/api/v1/devices', {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('PARTNER_INACTIVE');
      expect(body.status).toBe('pending');
      expect(vi.mocked(getEffectiveMfaPolicy)).not.toHaveBeenCalled();
    });

    it('the MFA enrollment endpoints pass both guards', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(selectWithLimit([unenrolledUser]) as any)
        .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'none', orgIds: null }]) as any);

      const res = await buildPendingPartnerApp().request('/api/v1/auth/mfa/enrollment-options', {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
    });
  });

  it('permits an enrolled user without consulting the resolver at all', async () => {
    const app = new Hono();
    app.use(authMiddleware);
    app.post('/api/v1/partner/me', (c) => c.json({ ok: true }));

    vi.mocked(verifyToken).mockResolvedValue({
      ...basePayload,
      scope: 'partner',
      orgId: null,
      mfa: true
    });

    vi.mocked(db.select)
      // 1) user lookup — mfaEnabled=true (default activeUser)
      .mockReturnValueOnce(selectWithLimit([activeUser]) as any)
      // 2) Gate is skipped (user.mfaEnabled=true), so the next select is
      // computeAccessibleOrgIds
      .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'none', orgIds: null }]) as any);

    const res = await app.request('/api/v1/partner/me', {
      method: 'POST',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(getEffectiveMfaPolicy)).not.toHaveBeenCalled();
  });

  it('does not gate an unenrolled user when the effective policy does not require MFA', async () => {
    const app = new Hono();
    app.use(authMiddleware);
    app.post('/api/v1/partner/me', (c) => c.json({ ok: true }));

    vi.mocked(verifyToken).mockResolvedValue({
      ...basePayload,
      scope: 'partner',
      orgId: null
    });

    vi.mocked(db.select)
      .mockReturnValueOnce(selectWithLimit([unenrolledUser]) as any)
      // computeAccessibleOrgIds
      .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'none', orgIds: null }]) as any);
    vi.mocked(getEffectiveMfaPolicy).mockResolvedValue(noRequirePolicy);

    const res = await app.request('/api/v1/partner/me', {
      method: 'POST',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
  });

  it('does not gate an unenrolled system-scope user (resolver returns required=false for system scope — see mfaPolicy.test.ts)', async () => {
    const app = new Hono();
    app.use(authMiddleware);
    app.post('/api/v1/partner/me', (c) => c.json({ ok: true }));

    vi.mocked(verifyToken).mockResolvedValue({
      ...basePayload,
      scope: 'system',
      partnerId: null,
      orgId: null
    });

    vi.mocked(db.select)
      // Just the user lookup — computeAccessibleOrgIds returns null for
      // system scope without a query.
      .mockReturnValueOnce(selectWithLimit([{ ...unenrolledUser, isPlatformAdmin: true }]) as any);
    vi.mocked(getEffectiveMfaPolicy).mockResolvedValue(noRequirePolicy);

    const res = await app.request('/api/v1/partner/me', {
      method: 'POST',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
  });
});

describe('requireScope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects when auth context is missing', async () => {
    const app = new Hono();
    app.use(requireScope('organization'));
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(401);
  });

  it('rejects when scope is insufficient', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', { ...baseAuth, scope: 'partner' });
      await next();
    });
    app.use(requireScope('organization'));
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(403);
  });

  it('allows when scope matches', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requireScope('organization', 'partner'));
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
  });
});

describe('resolveOrgAccess', () => {
  describe('organization scope', () => {
    it('returns single org for org user without requested org', async () => {
      const auth: AuthContext = {
        ...baseAuth,
        scope: 'organization',
        orgId: 'org-123',
        accessibleOrgIds: ['org-123'],
        canAccessOrg: (id) => id === 'org-123',
      } as AuthContext;

      const result = await resolveOrgAccess(auth);

      expect(result).toEqual({ type: 'single', orgId: 'org-123' });
    });

    it('returns single org when requestedOrgId matches the user org', async () => {
      const auth: AuthContext = {
        ...baseAuth,
        scope: 'organization',
        orgId: 'org-123',
        accessibleOrgIds: ['org-123'],
        canAccessOrg: (id) => id === 'org-123',
      } as AuthContext;

      const result = await resolveOrgAccess(auth, 'org-123');

      expect(result).toEqual({ type: 'single', orgId: 'org-123' });
    });

    it('returns 403 error when requestedOrgId is a different org', async () => {
      const auth: AuthContext = {
        ...baseAuth,
        scope: 'organization',
        orgId: 'org-123',
        accessibleOrgIds: ['org-123'],
        canAccessOrg: (id) => id === 'org-123',
      } as AuthContext;

      const result = await resolveOrgAccess(auth, 'org-other');

      expect(result).toEqual({
        type: 'error',
        error: 'Access to this organization denied',
        status: 403
      });
    });

    it('returns 403 error when org user has null orgId', async () => {
      const auth: AuthContext = {
        ...baseAuth,
        scope: 'organization',
        orgId: null,
        accessibleOrgIds: [],
        canAccessOrg: () => false,
      } as AuthContext;

      const result = await resolveOrgAccess(auth);

      expect(result).toEqual({
        type: 'error',
        error: 'Organization context required',
        status: 403
      });
    });
  });

  describe('partner scope', () => {
    it('returns single org when partner user requests an org they can access', async () => {
      const auth: AuthContext = {
        ...baseAuth,
        scope: 'partner',
        orgId: null,
        partnerId: 'partner-123',
        accessibleOrgIds: ['org-123', 'org-456'],
        canAccessOrg: (id) => ['org-123', 'org-456'].includes(id),
      } as AuthContext;

      const result = await resolveOrgAccess(auth, 'org-456');

      expect(result).toEqual({ type: 'single', orgId: 'org-456' });
    });

    it('returns 403 error when partner user requests an org they cannot access', async () => {
      const auth: AuthContext = {
        ...baseAuth,
        scope: 'partner',
        orgId: null,
        partnerId: 'partner-123',
        accessibleOrgIds: ['org-123'],
        canAccessOrg: (id) => id === 'org-123',
      } as AuthContext;

      const result = await resolveOrgAccess(auth, 'org-not-allowed');

      expect(result).toEqual({
        type: 'error',
        error: 'Access to this organization denied',
        status: 403
      });
    });

    it('returns multiple orgs when partner user provides no requestedOrgId', async () => {
      const auth: AuthContext = {
        ...baseAuth,
        scope: 'partner',
        orgId: null,
        partnerId: 'partner-123',
        accessibleOrgIds: ['org-123', 'org-456'],
        canAccessOrg: (id) => ['org-123', 'org-456'].includes(id),
      } as AuthContext;

      const result = await resolveOrgAccess(auth);

      expect(result).toEqual({ type: 'multiple', orgIds: ['org-123', 'org-456'] });
    });

    it('returns empty array when partner user has null accessibleOrgIds', async () => {
      const auth: AuthContext = {
        ...baseAuth,
        scope: 'partner',
        orgId: null,
        partnerId: 'partner-123',
        accessibleOrgIds: null,
        canAccessOrg: () => false,
      } as AuthContext;

      const result = await resolveOrgAccess(auth);

      expect(result).toEqual({ type: 'multiple', orgIds: [] });
    });

    it('returns 403 error when partner user has null partnerId', async () => {
      const auth: AuthContext = {
        ...baseAuth,
        scope: 'partner',
        orgId: null,
        partnerId: null,
        accessibleOrgIds: null,
        canAccessOrg: () => false,
      } as AuthContext;

      const result = await resolveOrgAccess(auth);

      expect(result).toEqual({
        type: 'error',
        error: 'Partner context required',
        status: 403
      });
    });
  });

  describe('system scope', () => {
    it('returns single org when system user requests a specific org', async () => {
      const auth: AuthContext = {
        ...baseAuth,
        scope: 'system',
        orgId: null,
        partnerId: null,
        accessibleOrgIds: null,
        canAccessOrg: () => true,
      } as AuthContext;

      const result = await resolveOrgAccess(auth, 'org-any');

      expect(result).toEqual({ type: 'single', orgId: 'org-any' });
    });

    it('returns all when system user provides no requestedOrgId', async () => {
      const auth: AuthContext = {
        ...baseAuth,
        scope: 'system',
        orgId: null,
        partnerId: null,
        accessibleOrgIds: null,
        canAccessOrg: () => true,
      } as AuthContext;

      const result = await resolveOrgAccess(auth);

      expect(result).toEqual({ type: 'all' });
    });
  });
});

describe('requirePermission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const mockPerms = {
    permissions: [{ resource: 'devices', action: 'read' }],
    partnerId: null,
    orgId: 'org-123',
    roleId: 'role-1',
    scope: 'organization' as const
  };

  it('rejects unauthenticated request (no auth context)', async () => {
    const app = new Hono();
    app.use(requirePermission('devices', 'read'));
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(401);
  });

  it('rejects when getUserPermissions returns null', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requirePermission('devices', 'read'));
    app.get('/test', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(null);

    const res = await app.request('/test');

    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toBe('No permissions found');
  });

  it('rejects when user lacks the required permission', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requirePermission('devices', 'write'));
    app.get('/test', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(mockPerms);
    vi.mocked(hasPermission).mockReturnValue(false);

    const res = await app.request('/test');

    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toBe('Permission denied');
  });

  it('names the missing permission in the JSON answer of the API (#14340)', async () => {
    const app = new Hono();
    app.onError((err, c) => httpExceptionResponse(err as HTTPException, c));
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requirePermission('devices', 'write'));
    app.get('/test', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(mockPerms);
    vi.mocked(hasPermission).mockReturnValue(false);

    const res = await app.request('/test');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'Permission denied',
      message: 'Permission denied',
      missingPermission: 'devices:write',
    });
  });

  // #11621: an opted-in denial names the grant and carries a code, on the
  // default Hono error path too (no app.onError): PermissionDeniedError.getResponse.
  it('answers an opted-in coded denial with { error, message, code } and a fresh body per request', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requirePermission('remote', 'access', { denial: { code: 'X_REQUIRED', message: 'needs remote:access' } }));
    app.get('/test', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(mockPerms);
    vi.mocked(hasPermission).mockReturnValue(false);

    for (let i = 0; i < 2; i++) {
      const res = await app.request('/test');
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'needs remote:access', message: 'needs remote:access', code: 'X_REQUIRED' });
    }
  });

  it('keeps the plain "No permissions found" for an unresolvable role even with a denial set', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requirePermission('remote', 'access', { denial: { code: 'X_REQUIRED', message: 'needs remote:access' } }));
    app.get('/test', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(null);

    const res = await app.request('/test');
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('No permissions found');
  });

  it('allows when user has the exact required permission', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requirePermission('devices', 'read'));
    app.get('/test', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(mockPerms);
    vi.mocked(hasPermission).mockReturnValue(true);

    const res = await app.request('/test');

    expect(res.status).toBe(200);
    expect(vi.mocked(hasPermission)).toHaveBeenCalledWith(mockPerms, 'devices', 'read');
  });

  it('allows when user has wildcard permission', async () => {
    const wildcardPerms = {
      ...mockPerms,
      permissions: [{ resource: '*', action: '*' }]
    };
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requirePermission('devices', 'write'));
    app.get('/test', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(wildcardPerms);
    vi.mocked(hasPermission).mockReturnValue(true);

    const res = await app.request('/test');

    expect(res.status).toBe(200);
  });

  // #5733 — requirePermission must hand the TOKEN SCOPE to getUserPermissions.
  // Without it the resolver only knows about partnerId/orgId, both null on a
  // system token, so it fell through to "no membership" → 403 on every
  // requirePermission route that also admits requireScope(... 'system').
  it('forwards scope=system so getUserPermissions can resolve a platform admin (#5733)', async () => {
    const systemAuth = {
      ...baseAuth,
      user: { ...baseAuth.user, isPlatformAdmin: true },
      partnerId: null,
      orgId: null,
      scope: 'system' as const,
    };
    const systemPerms = {
      permissions: [{ resource: '*', action: '*' }],
      partnerId: null,
      orgId: null,
      roleId: 'platform-admin',
      scope: 'system' as const,
    };
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', systemAuth);
      await next();
    });
    app.use(requirePermission('organizations', 'read'));
    app.get('/test', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(systemPerms);
    vi.mocked(hasPermission).mockReturnValue(true);

    const res = await app.request('/test');

    expect(res.status).toBe(200);
    expect(vi.mocked(getUserPermissions)).toHaveBeenCalledWith('user-123', {
      partnerId: undefined,
      orgId: undefined,
      scope: 'system',
    });
  });

  it('still answers 403 for a system token the resolver refuses (non-platform-admin)', async () => {
    const systemAuth = { ...baseAuth, partnerId: null, orgId: null, scope: 'system' as const };
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', systemAuth);
      await next();
    });
    app.use(requirePermission('organizations', 'read'));
    app.get('/test', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(null);

    const res = await app.request('/test');

    expect(res.status).toBe(403);
    expect(await res.text()).toBe('No permissions found');
  });

  it('stores permissions in context after successful check', async () => {
    let capturedPerms: any;
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requirePermission('devices', 'read'));
    app.get('/test', (c: any) => {
      capturedPerms = c.get('permissions');
      return c.json({ ok: true });
    });

    vi.mocked(getUserPermissions).mockResolvedValue(mockPerms);
    vi.mocked(hasPermission).mockReturnValue(true);

    const res = await app.request('/test');

    expect(res.status).toBe(200);
    expect(capturedPerms).toEqual(mockPerms);
  });
});

describe('requireMfa', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects when there is no auth context', async () => {
    const app = new Hono();
    app.use(requireMfa());
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(401);
  });

  it('rejects when token.mfa is false', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', { ...baseAuth, token: { ...basePayload, mfa: false } });
      await next();
    });
    app.use(requireMfa());
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
  });

  it('allows when token.mfa is true', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', { ...baseAuth, token: { ...basePayload, mfa: true } });
      await next();
    });
    app.use(requireMfa());
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
  });

  // Contract: the `mfa` claim means "this session satisfies the EFFECTIVE MFA
  // policy" (login/SSO/CF-Access mint it from getEffectiveMfaPolicy). It is
  // NOT proof that a factor was presented — a tenant that does not require
  // MFA admits password-only sessions here by design. Anything that needs a
  // proven fresh factor uses the step-up grant primitive instead
  // (services/mfaStepUpGrant.ts). These pin the gate's only input.
  it('rejects when the auth context carries no token at all (claim absent ≠ satisfied)', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', { ...baseAuth, token: undefined });
      await next();
    });
    app.use(requireMfa());
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
  });

  it('hasSatisfiedMfa reads only the mfa claim: true only for mfa === true', () => {
    expect(hasSatisfiedMfa({ token: { ...basePayload, mfa: true } } as any)).toBe(true);
    expect(hasSatisfiedMfa({ token: { ...basePayload, mfa: false } } as any)).toBe(false);
    expect(hasSatisfiedMfa({ token: { ...basePayload, mfa: undefined } } as any)).toBe(false);
    expect(hasSatisfiedMfa({ token: { ...basePayload, mfa: 'true' } } as any)).toBe(false);
    expect(hasSatisfiedMfa({ token: undefined } as any)).toBe(false);
  });
});

describe('requireInteractiveSession', () => {
  function appWith(auth: unknown) {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      if (auth !== undefined) c.set('auth', auth);
      await next();
    });
    app.use(requireInteractiveSession());
    app.get('/test', (c) => c.json({ ok: true }));
    return app;
  }

  it('admits a user_session principal', async () => {
    const res = await appWith({ ...baseAuth, principal: { kind: 'user_session' } }).request('/test');
    expect(res.status).toBe(200);
  });

  it.each(['api_key', 'oauth_grant', 'ai_agent', 'system', 'unknown'])('denies a %s principal with a written 403', async (kind) => {
    const res = await appWith({ ...baseAuth, principal: { kind } }).request('/test');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Interactive user session required' });
  });

  it('denies when there is no auth context at all', async () => {
    const res = await appWith(undefined).request('/test');
    expect(res.status).toBe(403);
  });
});

describe('requireOrg', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects when there is no auth context', async () => {
    const app = new Hono();
    app.use(requireOrg);
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(403);
  });

  it('rejects when orgId is null', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', { ...baseAuth, orgId: null });
      await next();
    });
    app.use(requireOrg);
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toBe('Organization context required');
  });

  it('allows when auth has an orgId', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requireOrg);
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
  });
});

describe('requirePartner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects when there is no auth context', async () => {
    const app = new Hono();
    app.use(requirePartner);
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(403);
  });

  it('rejects when partnerId is null', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', { ...baseAuth, partnerId: null });
      await next();
    });
    app.use(requirePartner);
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toBe('Partner context required');
  });

  it('allows when auth has a partnerId', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requirePartner);
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
  });
});

// #5733 — requireOrgAccess and requireSiteAccess each fall back to resolving
// permissions themselves when an earlier requirePermission did not publish them.
// That fallback must forward the token scope for exactly the same reason
// requirePermission does: a system token carries no partnerId/orgId, so without
// the scope the resolver has no axis to look up and denies a platform admin.
// Asserting the CALL ARGUMENTS (not just the resulting status) is the point —
// a status-only assertion passes whether or not the field is forwarded.
describe('scope forwarding to getUserPermissions (#5733)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const systemAuth = {
    ...baseAuth,
    user: { ...baseAuth.user, isPlatformAdmin: true },
    partnerId: null,
    orgId: null,
    scope: 'system' as const,
    canAccessOrg: () => true,
  };
  const systemPerms = {
    permissions: [{ resource: '*', action: '*' }],
    partnerId: null,
    orgId: null,
    roleId: 'platform-admin',
    scope: 'system' as const,
  };

  it('requireOrgAccess forwards the scope on its self-resolve fallback', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', systemAuth); // no `permissions` published — forces the fallback
      await next();
    });
    app.use('/orgs/:orgId', requireOrgAccess());
    app.get('/orgs/:orgId', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(systemPerms);
    vi.mocked(canAccessOrg).mockReturnValue(true);

    const res = await app.request('/orgs/org-abc');

    expect(res.status).toBe(200);
    expect(vi.mocked(getUserPermissions)).toHaveBeenCalledWith('user-123', {
      partnerId: undefined,
      orgId: undefined,
      scope: 'system',
    });
  });

  it('requireSiteAccess forwards the scope on its self-resolve fallback', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', systemAuth);
      await next();
    });
    app.use('/sites/:siteId', requireSiteAccess());
    app.get('/sites/:siteId', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(systemPerms);
    vi.mocked(canAccessSite).mockReturnValue(true);

    const res = await app.request('/sites/site-abc');

    expect(res.status).toBe(200);
    expect(vi.mocked(getUserPermissions)).toHaveBeenCalledWith('user-123', {
      partnerId: undefined,
      orgId: undefined,
      scope: 'system',
    });
  });

  it('does NOT invent a scope for an ordinary org token (the membership path is unchanged)', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requirePermission('devices', 'read'));
    app.get('/test', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'read' }],
      partnerId: null,
      orgId: 'org-123',
      roleId: 'role-1',
      scope: 'organization' as const,
    });
    vi.mocked(hasPermission).mockReturnValue(true);

    await app.request('/test');

    expect(vi.mocked(getUserPermissions)).toHaveBeenCalledWith('user-123', {
      partnerId: baseAuth.partnerId || undefined,
      orgId: baseAuth.orgId || undefined,
      scope: baseAuth.scope,
    });
  });
});

describe('requireOrgAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const mockPermsForOrg = {
    permissions: [{ resource: 'devices', action: 'read' }],
    partnerId: null,
    orgId: 'org-123',
    roleId: 'role-1',
    scope: 'organization' as const
  };

  it('rejects when there is no auth context', async () => {
    const app = new Hono();
    app.use(requireOrgAccess());
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(401);
  });

  it('rejects when orgId param is missing', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use(requireOrgAccess('orgId'));
    app.get('/test', (c) => c.json({ ok: true }));

    const res = await app.request('/test');

    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toBe('Organization ID required');
  });

  it('rejects when user cannot access the requested org', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use('/test/:orgId', requireOrgAccess());
    app.get('/test/:orgId', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(mockPermsForOrg);
    vi.mocked(canAccessOrg).mockReturnValue(false);

    const res = await app.request('/test/other-org-456');

    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toBe('Access to this organization denied');
  });

  it('allows when user can access the requested org', async () => {
    const app = new Hono();
    app.use(async (c: any, next: any) => {
      c.set('auth', baseAuth);
      await next();
    });
    app.use('/test/:orgId', requireOrgAccess());
    app.get('/test/:orgId', (c) => c.json({ ok: true }));

    vi.mocked(getUserPermissions).mockResolvedValue(mockPermsForOrg);
    vi.mocked(canAccessOrg).mockReturnValue(true);

    const res = await app.request('/test/org-123');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
  });
});

// #9529: `accessibleOrgIds[0]` is the last-resort org for an AI session (and
// the default of every `getOrgId` tool helper). The org query has no ORDER BY,
// so that element used to be whatever the planner returned first.
describe('computeAccessibleOrgIds ordering (#9529)', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
  });

  const ROWS = [
    { id: 'org-zulu', slug: 'zulu', type: 'customer' },
    { id: 'org-qs', slug: 'quick-support-partner-123', type: 'quick_support' },
    { id: 'org-acme', slug: 'Acme', type: 'customer' },
    { id: 'org-beta', slug: 'beta', type: 'internal' },
  ];

  it('returns an orgAccess=all list in slug order, the hidden Quick Support org last', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'all', orgIds: null }]) as any)
      .mockReturnValueOnce(selectWithWhere(ROWS) as any);

    const reach = await computeAccessibleOrgIds('partner', 'partner-123', null, 'user-123');

    expect(reach).toEqual({ orgIds: ['org-acme', 'org-beta', 'org-zulu', 'org-qs'], partnerOrgAccess: 'all' });
  });

  it('orders an orgAccess=selected list the same way, regardless of row order', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectWithLimit([{ orgAccess: 'selected', orgIds: ['org-zulu', 'org-acme'] }]) as any)
      .mockReturnValueOnce(selectWithWhere([...ROWS].reverse()) as any);

    const reach = await computeAccessibleOrgIds('partner', 'partner-123', null, 'user-123');

    expect(reach.orgIds).toEqual(['org-acme', 'org-beta', 'org-zulu', 'org-qs']);
  });
});
