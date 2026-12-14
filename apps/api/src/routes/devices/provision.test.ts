import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The holding-org refusal reads the org; the db mocks below do not model it.
vi.mock('../../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
import { Hono } from 'hono';

// ---------- hoisted mocks (vi.mock factories run BEFORE imports) ----------
// The scope and permission gates are modelled, not passed through: each
// returned middleware refuses with 403 when the request's auth falls outside
// the scopes it was registered with, or when a test denies its permission.
// The MFA gate refuses a session whose MFA claim is not satisfied (modelled
// as `auth.mfa === false`) with the real gate's 403 MFA_REQUIRED body.
const gateState = vi.hoisted(() => ({ deniedPermissions: new Set<string>() }));
const { authMiddlewareMock, requireScopeMock, requirePermissionMock, requireMfaMock } = vi.hoisted(() => ({
  authMiddlewareMock: vi.fn(),
  requireScopeMock: vi.fn((...scopes: string[]) => async (c: any, next: any) => {
    const scope = c.get('auth')?.scope ?? 'organization';
    if (!scopes.flat().includes(scope)) return c.json({ error: 'Insufficient scope' }, 403);
    return next();
  }),
  requirePermissionMock: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (gateState.deniedPermissions.has(`${resource}:${action}`)) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    return next();
  }),
  requireMfaMock: vi.fn(() => async (c: any, next: any) => {
    if (c.get('auth')?.mfa === false) return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    return next();
  }),
}));
const { admitAgentEnrollTrustMock } = vi.hoisted(() => ({
  admitAgentEnrollTrustMock: vi.fn(),
}));

// Console provisioning admits the device through the same partner trust rule
// as agent enrollment; the rule itself is tested in services/partnerTrust.test.ts.
vi.mock('../../services/partnerTrust', () => ({
  admitAgentEnrollTrust: admitAgentEnrollTrustMock,
  trustDenyBody: (d: any, reviewRequested: boolean) => ({
    error: d.code,
    capability: d.capability,
    reason: d.reason,
    reviewRequested,
    meetingUrl: null,
  }),
}));
const { admitPartnerDeviceCapacityMock } = vi.hoisted(() => ({
  admitPartnerDeviceCapacityMock: vi.fn(),
}));

vi.mock('../../services/partnerDeviceCapacity', () => ({
  admitPartnerDeviceCapacity: admitPartnerDeviceCapacityMock,
  PartnerDeviceCapacityError: class PartnerDeviceCapacityError extends Error {},
}));

// Device-cap admission leaves the request context and opens a short system
// transaction, so both context helpers are part of the route contract.
vi.mock('../../db', () => ({
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  db: {
    select: vi.fn(),
    transaction: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  getCurrentDbAccessContext: vi.fn(() => ({
    scope: 'organization',
    orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    accessibleOrgIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
  })),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: authMiddlewareMock,
  requireScope: requireScopeMock,
  requirePermission: requirePermissionMock,
  requireMfa: requireMfaMock,
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../../services/permissions', () => ({
  PERMISSIONS: { DEVICES_WRITE: { resource: 'devices', action: 'write' } },
  // Faithful re-implementation: unrestricted (no allowedSiteIds) always passes;
  // otherwise the siteId must be in the allowlist.
  canAccessSite: (perms: any, siteId: string) =>
    !perms?.allowedSiteIds || perms.allowedSiteIds.includes(siteId),
}));

vi.mock('../agents/helpers', () => ({
  generateAgentId: vi.fn(() => 'agent-prov-1'),
  generateApiKey: vi.fn(() => 'brz_prov_token'),
  issueMtlsCertForDevice: vi.fn(async () => null),
}));

vi.mock('../../services/manifestSigning', () => ({
  getActiveTrustKeyset: vi.fn(async () => []),
}));

vi.mock('../../db/schema', () => ({
  devices: {
    id: 'id', hostname: 'hostname', orgId: 'orgId', siteId: 'siteId', status: 'status', agentId: 'agentId',
  },
  organizations: { id: 'id', partnerId: 'partnerId' },
  sites: { id: 'id', orgId: 'orgId' },
  partners: { id: 'id', maxDevices: 'maxDevices' },
  provisionCredentialHandles: {
    id: 'id', token: 'token', orgId: 'orgId', deviceId: 'deviceId',
    credentials: 'credentials', consumedAt: 'consumedAt', expiresAt: 'expiresAt',
  },
}));

const { retireProvisionCredentialHandleMock } = vi.hoisted(() => ({
  retireProvisionCredentialHandleMock: vi.fn(async () => undefined),
}));
vi.mock('../../services/provisionCredentialHandle', () => ({
  retireProvisionCredentialHandle: retireProvisionCredentialHandleMock,
  PROVISION_HANDLE_TOKEN_PATTERN: /^[a-f0-9]{64}$/,
  generateProvisionHandleToken: vi.fn(() => 'a'.repeat(64)),
  provisionHandleExpiresAt: vi.fn(() => new Date('2030-01-01T00:00:00.000Z')),
}));

// #4630 — dynamic device group re-evaluation ENQUEUE on provisioning.
const requestDeviceGroupReevaluationMock = vi.hoisted(() => vi.fn().mockResolvedValue('job-1'));
vi.mock('../../jobs/deviceGroupJobs', () => ({
  requestDeviceGroupReevaluation: requestDeviceGroupReevaluationMock,
}));

import { db } from '../../db';
import { writeRouteAudit } from '../../services/auditEvents';
import { issueMtlsCertForDevice } from '../agents/helpers';
import { provisionRoutes } from './provision';

// Snapshot middleware registration calls before clearAllMocks wipes them
const registeredScopeCalls: string[][] = (requireScopeMock.mock.calls as unknown as unknown[][]).map(
  (c) => c.flat().map((v) => String(v)),
);
const registeredPermResources: string[] = (requirePermissionMock.mock.calls as unknown as unknown[][]).map(
  (c) => c.map((v) => String(v)).join(':'),
);
const registeredMfaCallCount = requireMfaMock.mock.calls.length;

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PARTNER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const BASE_BODY = {
  orgId: ORG_ID,
  siteId: SITE_ID,
  hostname: 'provisioned-host-1',
  osType: 'windows',
};

function setAuth(
  overrides: Partial<{
    canAccessOrg: (id: string) => boolean;
    allowedSiteIds: string[];
    scope: string;
    userId: string;
    mfa: boolean;
  }> = {},
) {
  authMiddlewareMock.mockImplementation((c: any, next: any) => {
    c.set('auth', {
      user: { id: overrides.userId ?? 'user-1', email: 'a@example.com' },
      mfa: overrides.mfa ?? true,
      scope: overrides.scope ?? 'organization',
      canAccessOrg: overrides.canAccessOrg ?? ((id: string) => id === ORG_ID),
    });
    // Mirror authMiddleware: populate the per-request permissions object. A
    // site-restricted user has `allowedSiteIds`; unrestricted users do not.
    c.set(
      'permissions',
      overrides.allowedSiteIds !== undefined
        ? { allowedSiteIds: overrides.allowedSiteIds }
        : {},
    );
    return next();
  });
}

function mockSelectRows(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn().mockResolvedValue(rows),
      })),
    })),
  } as any);
}

function mockTransactionSuccess(insertedRow: any) {
  const txInsert = vi.fn().mockReturnValue({
    values: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([insertedRow]),
    }),
  });
  vi.mocked(db.transaction).mockImplementation(async (cb: any) => cb({ insert: txInsert }));
  return { txInsert };
}

/** Stages the target-org lookup that precedes the device-limit check. */
function mockTargetOrg(partnerId: string) {
  mockSelectRows([{ id: ORG_ID, partnerId }]);
}

/** Stages the result of the independently tested shared admission primitive. */
function mockPartnerCap(opts: { maxDevices: number | null; activeCount?: number }) {
  const activeCount = opts.maxDevices == null ? null : (opts.activeCount ?? 0);
  admitPartnerDeviceCapacityMock.mockResolvedValueOnce({
    allowed: opts.maxDevices == null || activeCount! < opts.maxDevices,
    partnerId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    maxDevices: opts.maxDevices,
    activeCount,
  });
}

/** Mocks `db.insert(...).values(...)` resolving successfully (handle persist). */
function mockInsertSuccess() {
  vi.mocked(db.insert).mockReturnValue({
    values: vi.fn().mockResolvedValue(undefined),
  } as any);
}

/** Mocks the fetch-endpoint's `db.select(...).from().where().limit()` lookup. */
function mockHandleSelect(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn().mockResolvedValue(rows),
      })),
    })),
  } as any);
}

/** Mocks the atomic `db.update(...).set().where().returning()` consume. */
function mockHandleConsume(rows: any[]) {
  vi.mocked(db.update).mockReturnValue({
    set: vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue(rows),
      })),
    })),
  } as any);
}

/** Mocks `db.delete(...).where()` (chainable, catch-able). */
function mockHandleDelete() {
  const chain: any = {
    where: vi.fn(() => chain),
    catch: vi.fn((cb: any) => Promise.resolve().catch(cb)),
    then: (resolve: any) => Promise.resolve().then(resolve),
  };
  vi.mocked(db.delete).mockReturnValue(chain);
}

describe('POST /devices/provision', () => {
  let app: Hono;

  beforeAll(() => {
    process.env.PUBLIC_API_URL = 'https://breeze.example.com';
  });

  beforeEach(() => {
    vi.clearAllMocks();
    gateState.deniedPermissions.clear();
    admitAgentEnrollTrustMock.mockResolvedValue({ allow: true });
    admitPartnerDeviceCapacityMock.mockResolvedValue({
      allowed: true,
      partnerId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      maxDevices: null,
      activeCount: null,
    });
    setAuth();
    app = new Hono();
    app.route('/devices', provisionRoutes);
  });

  describe('route registration', () => {
    it('mounts with the expected middleware gates (scope/perm/MFA)', () => {
      expect(
        registeredScopeCalls.some((a) => a.includes('organization') && a.includes('partner') && a.includes('system')),
      ).toBe(true);
      expect(registeredPermResources).toContain('devices:write');
      expect(registeredMfaCallCount).toBeGreaterThan(0);
    });
  });

  // BEHAVIOUR CHANGE (#2822). The partner `max_devices` cap used to be INERT for
  // org-scoped callers: `partners` is partner-axis, an org-scoped caller has
  // accessiblePartnerIds = [], the read returned zero rows, `maxDevices`
  // collapsed to null and the whole block was skipped. So the same action was
  // capped for a partner admin and uncapped for an org admin — a silent,
  // scope-dependent bypass of a billing/entitlement control. These tests pin the
  // enforcement that now actually happens.
  describe('partner device limit', () => {
    it('rejects with 403 DEVICE_LIMIT_REACHED when the partner fleet is at the cap', async () => {
      mockSelectRows([{ id: SITE_ID }]);   // site-in-org check
      mockSelectRows([]);                   // hostname collision (none)
      mockTargetOrg(PARTNER_ID);
      mockPartnerCap({ maxDevices: 5, activeCount: 5 });
      const { txInsert } = mockTransactionSuccess({ id: 'should-not-be-created' });

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        code: 'DEVICE_LIMIT_REACHED',
        currentDevices: 5,
        maxDevices: 5,
      });
      // Admission and insertion share one system transaction; denial occurs
      // under the partner lock before the device INSERT.
      expect(txInsert).not.toHaveBeenCalled();
      expect(db.transaction).toHaveBeenCalledOnce();
      expect(admitPartnerDeviceCapacityMock).toHaveBeenCalledWith(
        expect.anything(),
        { orgId: ORG_ID, expectedPartnerId: PARTNER_ID },
      );
      expect(issueMtlsCertForDevice).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(requestDeviceGroupReevaluationMock).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('allows provisioning while the partner fleet is below the cap', async () => {
      mockSelectRows([{ id: SITE_ID }]);
      mockSelectRows([]);
      mockTargetOrg(PARTNER_ID);
      mockPartnerCap({ maxDevices: 5, activeCount: 4 });
      mockTransactionSuccess({
        id: 'device-under-cap',
        orgId: ORG_ID,
        siteId: SITE_ID,
        hostname: BASE_BODY.hostname,
        agentId: 'agent-prov-1',
        status: 'pending',
      });
      mockInsertSuccess();

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(201);
    });

    it('skips the fleet count entirely when the partner has no cap set', async () => {
      mockSelectRows([{ id: SITE_ID }]);
      mockSelectRows([]);
      mockTargetOrg(PARTNER_ID);
      // maxDevices null → mockPartnerCap stages ONLY the partners lookup. If the
      // resolver did not short-circuit it would consume the credential-handle
      // insert mock next and the request would not reach 201 — so this asserts
      // the early return, not just the status code.
      mockPartnerCap({ maxDevices: null });
      mockTransactionSuccess({
        id: 'device-uncapped',
        orgId: ORG_ID,
        siteId: SITE_ID,
        hostname: BASE_BODY.hostname,
        agentId: 'agent-prov-1',
        status: 'pending',
      });
      mockInsertSuccess();

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(201);
    });

    it('404s when the target org row does not resolve', async () => {
      mockSelectRows([{ id: SITE_ID }]);
      mockSelectRows([]);
      mockSelectRows([]); // target org lookup finds nothing

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(404);
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });

  describe('partner trust admission (same rule as agent enrollment)', () => {
    it("refuses a restricted partner's console provision with 403 and creates no device or credentials", async () => {
      mockSelectRows([{ id: SITE_ID }]);
      mockSelectRows([]);
      mockTargetOrg(PARTNER_ID);
      admitAgentEnrollTrustMock.mockResolvedValueOnce({
        allow: false,
        code: 'TRUST_RESTRICTED',
        capability: 'agent_enroll',
        reason: 'restricted',
      });
      const { txInsert } = mockTransactionSuccess({ id: 'should-not-be-created' });
      mockInsertSuccess();

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: 'TRUST_RESTRICTED',
        capability: 'agent_enroll',
        reason: 'restricted',
      });
      expect(admitAgentEnrollTrustMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ partnerId: PARTNER_ID, orgId: ORG_ID, userId: 'user-1' }),
      );
      expect(txInsert).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(issueMtlsCertForDevice).not.toHaveBeenCalled();
      expect(requestDeviceGroupReevaluationMock).not.toHaveBeenCalled();
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'device.provision',
          result: 'denied',
          details: expect.objectContaining({ reason: 'restricted' }),
        }),
      );
    });

    it('admits a trusted or under-cap partner inside the same transaction that inserts the device', async () => {
      mockSelectRows([{ id: SITE_ID }]);
      mockSelectRows([]);
      mockTargetOrg(PARTNER_ID);
      const { txInsert } = mockTransactionSuccess({
        id: 'device-admitted',
        orgId: ORG_ID,
        siteId: SITE_ID,
        hostname: BASE_BODY.hostname,
        agentId: 'agent-prov-1',
        status: 'pending',
      });
      mockInsertSuccess();

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(201);
      expect(admitAgentEnrollTrustMock).toHaveBeenCalledTimes(1);
      // The trust admission receives the device transaction, so a probation
      // count it records commits or rolls back with the device row.
      const [txArg] = admitAgentEnrollTrustMock.mock.calls[0]!;
      expect(txArg).toMatchObject({ insert: txInsert });
      expect(txInsert).toHaveBeenCalled();
    });

    it('does not evaluate trust (or spend a probation enrollment) when the device limit already refuses', async () => {
      mockSelectRows([{ id: SITE_ID }]);
      mockSelectRows([]);
      mockTargetOrg(PARTNER_ID);
      mockPartnerCap({ maxDevices: 1, activeCount: 1 });
      mockTransactionSuccess({ id: 'should-not-be-created' });

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(403);
      expect(admitAgentEnrollTrustMock).not.toHaveBeenCalled();
    });
  });

  describe('happy path', () => {
    it('creates a device and returns a one-time fetch URL (no inline secrets)', async () => {
      mockSelectRows([{ id: SITE_ID }]);     // site-in-org check
      mockSelectRows([]);                     // hostname collision check (none)
      mockTargetOrg(PARTNER_ID);
      mockTransactionSuccess({
        id: 'device-prov-id',
        orgId: ORG_ID,
        siteId: SITE_ID,
        hostname: BASE_BODY.hostname,
        agentId: 'agent-prov-1',
        status: 'pending',
      });
      mockInsertSuccess();                    // credential-handle persist

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.device.id).toBe('device-prov-id');

      // SECURITY (#917 L-3): secrets must NOT be inline in the provision body.
      expect(body.config).toBeUndefined();
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain('brz_prov_token');     // auth/watchdog/helper tokens
      expect(serialized).not.toContain('private_key');

      // Instead, a short-TTL single-use fetch handle is returned.
      expect(body.credentials).toMatchObject({
        fetch_url: '/api/v1/devices/provision/fetch/' + 'a'.repeat(64),
        fetch_token: 'a'.repeat(64),
        single_use: true,
      });
      expect(body.credentials.expires_at).toBe('2030-01-01T00:00:00.000Z');

      // The blob WAS persisted server-side (keyed by the handle).
      expect(db.insert).toHaveBeenCalled();

      // Audit was written on success
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'device.provision',
          resourceId: 'device-prov-id',
          orgId: ORG_ID,
        }),
      );

      // #4630 — the new device is queued for evaluation against every dynamic
      // group in its org immediately, not just on its next heartbeat. The
      // evaluation itself runs off the request's transaction.
      expect(requestDeviceGroupReevaluationMock).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'device.created',
          deviceId: 'device-prov-id',
          orgId: ORG_ID,
        }),
      );
    });

    it('passes through all 3 supported osType values', async () => {
      for (const os of ['windows', 'macos', 'linux'] as const) {
        vi.clearAllMocks();
        setAuth();
        mockSelectRows([{ id: SITE_ID }]);
        mockSelectRows([]);
        mockTargetOrg(PARTNER_ID);
        mockTransactionSuccess({
          id: `device-${os}`,
          orgId: ORG_ID,
          siteId: SITE_ID,
          hostname: `host-${os}`,
          agentId: 'agent-prov-1',
          status: 'pending',
        });
        mockInsertSuccess();

        const res = await app.request('/devices/provision', {
          method: 'POST',
          headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...BASE_BODY, osType: os, hostname: `host-${os}` }),
        });
        expect(res.status).toBe(201);
      }
    });
  });

  describe('rejection paths', () => {
    it('returns 403 when caller cannot access the target org', async () => {
      setAuth({ canAccessOrg: () => false });
      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });
      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('returns 400 when the target site does not belong to the target org', async () => {
      mockSelectRows([]); // site-in-org check fails

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('site');
    });

    it('returns 500 when PUBLIC_API_URL and API_URL are both unset', async () => {
      const originalPublic = process.env.PUBLIC_API_URL;
      const originalApi = process.env.API_URL;
      delete process.env.PUBLIC_API_URL;
      delete process.env.API_URL;
      try {
        mockSelectRows([{ id: SITE_ID }]);
        const res = await app.request('/devices/provision', {
          method: 'POST',
          headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
          body: JSON.stringify(BASE_BODY),
        });
        expect(res.status).toBe(500);
        const body = await res.json();
        expect(body.error).toContain('Server URL not configured');
      } finally {
        process.env.PUBLIC_API_URL = originalPublic;
        if (originalApi) process.env.API_URL = originalApi;
      }
    });

    it('returns 409 on hostname collision (hard-fail, no auto-allow on decommissioned)', async () => {
      mockSelectRows([{ id: SITE_ID }]);
      // Existing decommissioned device with the same hostname
      mockSelectRows([{ id: 'existing-device', status: 'decommissioned' }]);

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.reason).toBe('hostname_collision');

      // Audit fired with 'denied' for the hostname collision
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'device.provision',
          result: 'denied',
          details: expect.objectContaining({ reason: 'hostname_collision' }),
        }),
      );
      // Transaction never started
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('returns 400 on Zod validation failure (missing required field)', async () => {
      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: ORG_ID }),
      });
      expect(res.status).toBe(400);
    });

    it('returns 400 on invalid osType', async () => {
      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...BASE_BODY, osType: 'bsd' }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe('site-scope authorization (app-layer only; RLS does not defend it)', () => {
    it('returns 403 when a site-restricted caller provisions into an out-of-scope site', async () => {
      // Caller is restricted to a DIFFERENT site than the target.
      setAuth({ allowedSiteIds: ['some-other-site-id'] });
      mockSelectRows([{ id: SITE_ID }]); // site-in-org check passes (site does belong to org)

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('site');
      // Must reject BEFORE inserting the device.
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('succeeds when a site-restricted caller provisions into an in-scope site', async () => {
      setAuth({ allowedSiteIds: [SITE_ID] });
      mockSelectRows([{ id: SITE_ID }]); // site-in-org check
      mockSelectRows([]);                 // hostname collision (none)
      mockTargetOrg(PARTNER_ID);
      mockTransactionSuccess({
        id: 'device-in-scope',
        orgId: ORG_ID,
        siteId: SITE_ID,
        hostname: BASE_BODY.hostname,
        agentId: 'agent-prov-1',
        status: 'pending',
      });
      mockInsertSuccess();

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.device.id).toBe('device-in-scope');
    });

    it('is unchanged for unrestricted callers (no allowedSiteIds)', async () => {
      setAuth(); // no allowedSiteIds → unrestricted
      mockSelectRows([{ id: SITE_ID }]);
      mockSelectRows([]);
      mockTargetOrg(PARTNER_ID);
      mockTransactionSuccess({
        id: 'device-unrestricted',
        orgId: ORG_ID,
        siteId: SITE_ID,
        hostname: BASE_BODY.hostname,
        agentId: 'agent-prov-1',
        status: 'pending',
      });
      mockInsertSuccess();

      const res = await app.request('/devices/provision', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(BASE_BODY),
      });

      expect(res.status).toBe(201);
      expect(db.transaction).toHaveBeenCalled();
    });
  });

  describe('GET /devices/provision/fetch/:token (one-time credential fetch)', () => {
    const TOKEN = 'a'.repeat(64);
    const CONFIG = {
      agent_id: 'agent-prov-1',
      auth_token: 'brz_prov_token',
      mtls: { private_key: 'SECRET-KEY' },
    };

    function fetchReq(token = TOKEN) {
      return app.request(`/devices/provision/fetch/${token}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer t' },
      });
    }

    it('returns the credential blob exactly once, then deletes the handle', async () => {
      mockHandleSelect([
        {
          id: 'handle-1',
          orgId: ORG_ID,
          deviceId: 'device-prov-id',
          createdBy: 'user-1',
          credentials: CONFIG,
          expiresAt: new Date(Date.now() + 60_000),
          consumedAt: null,
        },
      ]);
      mockHandleConsume([{ id: 'handle-1' }]); // atomic consume wins
      mockHandleDelete();

      const res = await fetchReq();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.config).toEqual(CONFIG);

      // Handle was consumed AND hard-deleted (secrets don't linger at rest).
      expect(db.update).toHaveBeenCalled();
      expect(db.delete).toHaveBeenCalled();

      // Fetch is audited.
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'device.provision.fetch' }),
      );
    });

    it('fails closed when the delete of the consumed handle fails: no 200, no credentials returned', async () => {
      mockHandleSelect([
        {
          id: 'handle-1',
          orgId: ORG_ID,
          deviceId: 'device-prov-id',
          createdBy: 'user-1',
          credentials: CONFIG,
          expiresAt: new Date(Date.now() + 60_000),
          consumedAt: null,
        },
      ]);
      mockHandleConsume([{ id: 'handle-1' }]);
      // The delete rejects. The error must reach the request transaction so the
      // consume rolls back, rather than being swallowed into a 200 that leaves
      // the plaintext at rest.
      const failing: any = {
        where: vi.fn(() => failing),
        catch: vi.fn((cb: any) => Promise.reject(new Error('delete failed')).catch(cb)),
        then: (_res: any, rej: any) => Promise.reject(new Error('delete failed')).then(_res, rej),
      };
      vi.mocked(db.delete).mockReturnValue(failing);
      vi.mocked(writeRouteAudit).mockClear();

      const res = await fetchReq();
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain('SECRET-KEY');
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('404s a second fetch of an already-consumed handle', async () => {
      // Row exists but consume UPDATE returns empty (lost the single-use race).
      mockHandleSelect([
        {
          id: 'handle-1',
          orgId: ORG_ID,
          deviceId: 'device-prov-id',
          createdBy: 'user-1',
          credentials: CONFIG,
          expiresAt: new Date(Date.now() + 60_000),
          consumedAt: null,
        },
      ]);
      mockHandleConsume([]); // already consumed by a prior fetch

      const res = await fetchReq();
      expect(res.status).toBe(404);
    });

    it('404s an unknown / nonexistent token', async () => {
      mockHandleSelect([]); // no row

      const res = await fetchReq();
      expect(res.status).toBe(404);
      // Never attempts a consume on a missing handle.
      expect(db.update).not.toHaveBeenCalled();
    });

    it('410s an expired handle and never returns the blob', async () => {
      mockHandleSelect([
        {
          id: 'handle-1',
          orgId: ORG_ID,
          deviceId: 'device-prov-id',
          createdBy: 'user-1',
          credentials: CONFIG,
          expiresAt: new Date(Date.now() - 60_000), // already expired
          consumedAt: null,
        },
      ]);
      mockHandleDelete(); // best-effort cleanup of expired row

      const res = await fetchReq();
      expect(res.status).toBe(410);
      const body = await res.json();
      expect(body.config).toBeUndefined();
      // Expired handles are never consumed.
      expect(db.update).not.toHaveBeenCalled();
    });

    it('404s when the caller cannot access the handle owning org', async () => {
      setAuth({ canAccessOrg: () => false });
      mockHandleSelect([
        {
          id: 'handle-1',
          orgId: OTHER_ORG_ID,
          deviceId: 'device-prov-id',
          createdBy: 'user-1',
          credentials: CONFIG,
          expiresAt: new Date(Date.now() + 60_000),
          consumedAt: null,
        },
      ]);

      const res = await fetchReq();
      expect(res.status).toBe(404);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('refuses a caller without devices:write with 403 before reading the handle', async () => {
      gateState.deniedPermissions.add('devices:write');

      const res = await fetchReq();
      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('registers the same scope and devices:write gates as the provision POST', () => {
      expect(registeredPermResources.filter((p) => p === 'devices:write')).toHaveLength(2);
      const provisionScopes = registeredScopeCalls.filter(
        (a) => a.includes('organization') && a.includes('partner') && a.includes('system'),
      );
      expect(provisionScopes).toHaveLength(2);
    });

    it('retires an expired handle together with the pending device credentials minted with it', async () => {
      const expiredRow = {
        id: 'handle-1',
        orgId: ORG_ID,
        deviceId: 'device-prov-id',
        createdBy: 'user-1',
        credentials: CONFIG,
        expiresAt: new Date(Date.now() - 60_000),
        consumedAt: null,
      };
      mockHandleSelect([expiredRow]);
      mockHandleDelete();

      const res = await fetchReq();
      expect(res.status).toBe(410);
      expect(retireProvisionCredentialHandleMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'handle-1', deviceId: 'device-prov-id', credentials: CONFIG }),
        { userId: 'user-1' },
      );
    });

    it('refuses a session without the MFA claim with 403 MFA_REQUIRED before reading the handle', async () => {
      setAuth({ mfa: false });

      const res = await fetchReq();
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_REQUIRED');
      expect(db.select).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(retireProvisionCredentialHandleMock).not.toHaveBeenCalled();
    });

    it('registers the MFA gate on the fetch as on the provision POST', () => {
      expect(registeredMfaCallCount).toBe(2);
    });

    describe('bound to the user who provisioned the device', () => {
      const liveRow = (createdBy: string | null) => ({
        id: 'handle-1',
        orgId: ORG_ID,
        deviceId: 'device-prov-id',
        createdBy,
        credentials: CONFIG,
        expiresAt: new Date(Date.now() + 60_000),
        consumedAt: null,
      });

      it('refuses another user of the same organization with the unknown-handle answer', async () => {
        setAuth({ userId: 'user-2' });
        mockHandleSelect([liveRow('user-1')]);

        const res = await fetchReq();
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'handle invalid, expired, or already used' });
        expect(db.update).not.toHaveBeenCalled();
        expect(db.delete).not.toHaveBeenCalled();
        expect(writeRouteAudit).not.toHaveBeenCalled();
      });

      it('refuses a handle with no recorded creator', async () => {
        mockHandleSelect([liveRow(null)]);

        const res = await fetchReq();
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'handle invalid, expired, or already used' });
        expect(db.update).not.toHaveBeenCalled();
      });

      it('does not retire an expired handle for another user', async () => {
        setAuth({ userId: 'user-2' });
        mockHandleSelect([{ ...liveRow('user-1'), expiresAt: new Date(Date.now() - 60_000) }]);

        const res = await fetchReq();
        expect(res.status).toBe(404);
        expect(retireProvisionCredentialHandleMock).not.toHaveBeenCalled();
      });

      it('a site-restricted user cannot fetch a handle minted for a site outside their list: the org check passes, the creator check refuses', async () => {
        const canAccessOrg = vi.fn((id: string) => id === ORG_ID);
        setAuth({ userId: 'user-2', allowedSiteIds: ['dddddddd-dddd-4ddd-8ddd-dddddddddddd'], canAccessOrg });
        // Minted by an unrestricted user for SITE_ID, outside user-2's list.
        mockHandleSelect([liveRow('user-1')]);

        const res = await fetchReq();
        expect(canAccessOrg).toHaveBeenCalledWith(ORG_ID);
        expect(canAccessOrg.mock.results.every((r) => r.value === true)).toBe(true);
        expect(res.status).toBe(404);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('still serves the creator', async () => {
        mockHandleSelect([liveRow('user-1')]);
        mockHandleConsume([{ id: 'handle-1' }]);
        mockHandleDelete();

        const res = await fetchReq();
        expect(res.status).toBe(200);
        expect((await res.json()).config).toEqual(CONFIG);
      });
    });

    it('400s a malformed token (fails pattern, no DB lookup)', async () => {
      const res = await fetchReq('not-a-valid-token');
      expect(res.status).toBe(400);
      expect(db.select).not.toHaveBeenCalled();
    });

    describe('trusted client IP (SR2-16)', () => {
      const origTrust = process.env.TRUST_PROXY_HEADERS;
      const origCidrs = process.env.TRUSTED_PROXY_CIDRS;

      afterEach(() => {
        if (origTrust === undefined) delete process.env.TRUST_PROXY_HEADERS;
        else process.env.TRUST_PROXY_HEADERS = origTrust;
        if (origCidrs === undefined) delete process.env.TRUSTED_PROXY_CIDRS;
        else process.env.TRUSTED_PROXY_CIDRS = origCidrs;
        delete process.env.TRUST_CF_CONNECTING_IP;
      });

      function fetchReqWithPeer(headers: Record<string, string>, remoteAddress?: string) {
        return app.request(
          `/devices/provision/fetch/${TOKEN}`,
          { method: 'GET', headers: { Authorization: 'Bearer t', ...headers } },
          remoteAddress ? { incoming: { socket: { remoteAddress } } } : undefined,
        );
      }

      it('records the socket peer, not a spoofed cf-connecting-ip, in direct mode (SR2-16)', async () => {
        process.env.TRUST_PROXY_HEADERS = 'false';
        delete process.env.TRUSTED_PROXY_CIDRS;

        mockHandleSelect([
          {
            id: 'handle-ip1',
            orgId: ORG_ID,
            deviceId: 'device-prov-id',
            createdBy: 'user-1',
            credentials: CONFIG,
            expiresAt: new Date(Date.now() + 60_000),
            consumedAt: null,
          },
        ]);

        let capturedSet: Record<string, unknown> | null = null;
        vi.mocked(db.update).mockReturnValue({
          set: (vals: Record<string, unknown>) => {
            capturedSet = vals;
            return { where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'handle-ip1' }]) })) };
          },
        } as any);

        const res = await fetchReqWithPeer({ 'cf-connecting-ip': '203.0.113.5' }, '198.51.100.77');
        expect(res.status).toBe(200);
        expect(capturedSet).not.toBeNull();
        // Forwarded headers remain untrusted, while the transport peer is
        // authentic request metadata and must remain available to the audit.
        expect((capturedSet as any).consumedFromIp).not.toBe('203.0.113.5');
        expect((capturedSet as any).consumedFromIp).toBe('198.51.100.77');
      });

      it('records the real cf-connecting-ip when the peer is a trusted proxy (SR2-16)', async () => {
        process.env.TRUST_PROXY_HEADERS = 'true';
        process.env.TRUSTED_PROXY_CIDRS = '198.51.100.77/32';
        process.env.TRUST_CF_CONNECTING_IP = 'true';

        mockHandleSelect([
          {
            id: 'handle-ip2',
            orgId: ORG_ID,
            deviceId: 'device-prov-id',
            createdBy: 'user-1',
            credentials: CONFIG,
            expiresAt: new Date(Date.now() + 60_000),
            consumedAt: null,
          },
        ]);

        let capturedSet: Record<string, unknown> | null = null;
        vi.mocked(db.update).mockReturnValue({
          set: (vals: Record<string, unknown>) => {
            capturedSet = vals;
            return { where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'handle-ip2' }]) })) };
          },
        } as any);

        const res = await fetchReqWithPeer({ 'cf-connecting-ip': '203.0.113.5' }, '198.51.100.77');
        expect(res.status).toBe(200);
        expect((capturedSet as any).consumedFromIp).toBe('203.0.113.5');
      });
    });
  });
});
