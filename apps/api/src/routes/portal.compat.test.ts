import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { portalRoutes } from './portal';

// Portal registration W3 (#11380): portalAuthMiddleware re-checks the portal
// access policy on every request. Not under test here, so it resolves like an
// org with no policy rows: password allowed, today's behaviour (the gate itself
// is covered in authOrgStatusGate.test.ts and auth.logout.test.ts).
vi.mock('../services/portalAccessPolicy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/portalAccessPolicy')>();
  return {
    ...actual,
    resolvePortalAccessPolicy: async (orgId: string) => ({
      orgId, partnerId: 'partner-1', entraTenant: null,
      ...actual.pickEffectivePortalAccessPolicy(null, null, actual.getPortalSignInCapabilities(), { entraTenantProven: false, googleDomainVerified: false }),
    }),
  };
});
vi.mock('nanoid', () => ({
  nanoid: vi.fn(() => 'portal-session-token')
}));

vi.mock('../services/password', () => ({
  getDummyPasswordHash: vi.fn(async () => 'dummy-hash'),
  hashPassword: vi.fn().mockResolvedValue('hashed-password'),
  isPasswordStrong: vi.fn(() => ({ valid: true, errors: [] })),
  verifyPassword: vi.fn()
}));

// Logout's durable signed-out record is stubbed here (covered by
// routes/portal/auth.logout.test.ts and the portal logout integration test).
const revokePortalSessionDurably = vi.hoisted(() => vi.fn(async (_token: string, _userId: string) => undefined));
vi.mock('../services/portal/sessionRevocation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/portal/sessionRevocation')>()),
  revokePortalSessionDurably,
}));

vi.mock('../db', () => {
  const dbMock = {
    runOutsideDbContext: vi.fn((fn) => fn()),
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    db: {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(() => Promise.resolve([]))
          }))
        }))
      })),
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(() => Promise.resolve())
        }))
      }))
    }
  };
  return { ...dbMock, withRequestDbAccessContext: dbMock.withDbAccessContext };
});

// Org-status gate (org-lifecycle Wave 2): `portalAuthMiddleware` now refuses a
// session whose ORG is not usable — suspended, offboarded, archived, or fenced
// into `merging` for a merge. It delegates that question to
// `services/tenantStatus`, which opens its own system-scope DB read, so these
// suites' `../db` mock cannot satisfy it (the real module reaches for
// `getCurrentDbAccessContext`, which the mock does not export, and its query
// would return no rows anyway and 403 every request).
//
// Mock the tenant-status BOUNDARY, exactly as `middleware/clientAiAuth.test.ts`
// does for the sibling gate: default to "usable" so these tests keep asserting
// what they are about. Do NOT relax the gate itself — it is covered directly by
// `routes/portal/authOrgStatusGate.test.ts`.
vi.mock('../services/tenantStatus', () => ({
  getActiveOrgTenant: vi.fn(async (orgId: string) => ({ orgId, partnerId: 'partner-1' })),
}));

// portalAuthMiddleware resolves the org's timezone once during hydration
// (services/portal/timezone.ts) via a real DB left-join query this suite's
// generic `../db` mock cannot satisfy, and `../db/schema` here doesn't export
// `organizations`/`partners` at all. Mock the resolver BOUNDARY, same pattern
// as the tenantStatus mock immediately above — the resolver itself is covered
// directly by `services/portal/timezone.test.ts` and the hydration contract by
// `routes/portal/authOrgStatusGate.test.ts`.
vi.mock('../services/portal/timezone', () => ({
  resolveOrgTimezone: vi.fn(async () => 'UTC'),
}));

// The unified backup read model (#6012) builds SQL fragments from schema
// columns at module load, which this file's partial schema mock does not
// carry. No test here exercises a backup handler, so it is stubbed whole.
vi.mock('../services/backupHealthReadModel', () => ({
  listBackupHealthRows: vi.fn(async () => ({ rows: [], nextCursor: null })),
  getFirstPartyCoverageForDevices: vi.fn(async () => new Map()),
  getProviderCoverageForDevices: vi.fn(async () => new Map()),
}));

vi.mock('../db/schema', () => ({
  // services/patchSeverityOverlay.ts builds module-level SQL fragments from these at import time.
  patches: { severity: 'patches.severity', category: 'patches.category' },
  OUTSTANDING_DEVICE_PATCH_STATUSES: ['pending'],
  deviceVulnerabilities: {},
  vulnerabilities: { severity: 'vulnerabilities.severity' },
  devicePatches: { reportedSeverity: 'device_patches.reported_severity', reportedCategory: 'device_patches.reported_category' },
  // Software summary ordering is constructed when the portal routes load.
  softwareInventory: { name: 'softwareInventory.name', version: 'softwareInventory.version', vendor: 'softwareInventory.vendor' },
  assetCheckouts: {},
  backupConfigs: {},
  backupJobs: {},
  backupSlaEvents: {},
  backupVerifications: {},
  deviceDisks: {},
  deviceConnections: {},
  deviceHardware: {},
  deviceMemoryModules: {},
  deviceNetwork: {},
  deviceHardwareComponents: {},
  deviceHardwareEvents: {},
  deviceHardwareHealth: {},
  devices: {},
  discoveredAssets: {},
  // networkBaseline.ts (pulled in transitively by the portal route graph) reads
  // discoveredAssetTypeEnum.enumValues at module load — required for the mock.
  discoveredAssetTypeEnum: { enumValues: [] },
  portalBranding: {
    id: 'portalBranding.id',
    customDomain: 'portalBranding.customDomain',
    domainVerified: 'portalBranding.domainVerified'
  },
  portalUsers: {
    id: 'portalUsers.id',
    orgId: 'portalUsers.orgId',
    email: 'portalUsers.email',
    name: 'portalUsers.name',
    passwordHash: 'portalUsers.passwordHash',
    authMethod: 'portalUsers.authMethod',
    browserAccess: 'portalUsers.browserAccess',
    receiveNotifications: 'portalUsers.receiveNotifications',
    status: 'portalUsers.status',
    lastLoginAt: 'portalUsers.lastLoginAt',
    updatedAt: 'portalUsers.updatedAt'
  },
  recoveryReadiness: {},
  RESTORABLE_BACKUP_JOB_STATUSES: ['completed', 'completed_with_errors', 'partial'],
  DEGRADED_BACKUP_JOB_STATUSES: ['completed_with_errors', 'partial'],
  ticketComments: {},
  tickets: {}
}));

import { db } from '../db';
import { verifyPassword } from '../services/password';

const portalUser = {
  id: 'portal-user-1',
  orgId: 'f1b0c8a6-45d1-4f84-8b8b-0ad0ce620001',
  email: 'portal@example.com',
  name: 'Portal User',
  passwordHash: 'hash',
  authMethod: 'password',
  browserAccess: 'granted',
  receiveNotifications: true,
  status: 'active',
  authEpoch: 1,
};

function mockSelectLimit(result: unknown) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(result)
      })
    })
  } as never;
}

function mockUpdateWhere(result?: unknown) {
  return {
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(result)
    })
  } as never;
}

describe('portal compatibility routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/portal', portalRoutes);
  });

  it('extends cookie session expiry on authenticated activity', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    try {
      vi.mocked(verifyPassword).mockResolvedValue(true);
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSelectLimit([portalUser])) // login lookup
        .mockReturnValueOnce(mockSelectLimit([portalUser])) // auth middleware on first profile call
        .mockReturnValueOnce(mockSelectLimit([portalUser])); // auth middleware on second profile call
      vi.mocked(db.update).mockReturnValueOnce(mockUpdateWhere());

      const loginRes = await app.request('/portal/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'portal@example.com',
          password: 'password123'
        })
      });
      expect(loginRes.status).toBe(200);

      const cookie = loginRes.headers
        .get('set-cookie')
        ?.split(';')[0];
      expect(cookie).toBeTruthy();
      if (!cookie) {
        throw new Error('Expected portal session cookie');
      }

      // Touch the session near the original expiry to trigger sliding extension.
      vi.setSystemTime(new Date('2026-01-01T23:59:00.000Z'));
      const profileRes1 = await app.request('/portal/profile', {
        method: 'GET',
        headers: { Cookie: cookie }
      });
      expect(profileRes1.status).toBe(200);
      expect(profileRes1.headers.get('set-cookie')).toContain('breeze_portal_session=');

      // Past the original 24h expiry, the session should still be valid because it was active.
      vi.setSystemTime(new Date('2026-01-02T00:01:00.000Z'));
      const profileRes2 = await app.request('/portal/profile', {
        method: 'GET',
        headers: { Cookie: cookie }
      });
      expect(profileRes2.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('POST /portal/auth/login accepts optional orgId and returns compatibility tokens', async () => {
    vi.mocked(verifyPassword).mockResolvedValue(true);
    vi.mocked(db.select).mockReturnValueOnce(mockSelectLimit([portalUser]));
    vi.mocked(db.update).mockReturnValueOnce(mockUpdateWhere());

    const res = await app.request('/portal/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'portal@example.com',
        password: 'password123'
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.accessToken).toBe('portal-session-token');
    expect(body.tokens?.accessToken).toBe('portal-session-token');
    expect(body.user?.orgId).toBe(portalUser.orgId);
  });

  it('POST /portal/auth/logout invalidates session token', async () => {
    vi.mocked(verifyPassword).mockResolvedValue(true);
    vi.mocked(db.select)
      .mockReturnValueOnce(mockSelectLimit([portalUser])) // login user lookup
      .mockReturnValueOnce(mockSelectLimit([portalUser])); // auth middleware user lookup
    vi.mocked(db.update).mockReturnValueOnce(mockUpdateWhere());

    const loginRes = await app.request('/portal/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'portal@example.com',
        password: 'password123'
      })
    });
    const loginBody = await loginRes.json();
    const token = loginBody.accessToken as string;

    const logoutRes = await app.request('/portal/auth/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(logoutRes.status).toBe(200);
    expect(revokePortalSessionDurably).toHaveBeenCalledWith(token, portalUser.id);

    const profileRes = await app.request('/portal/profile', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(profileRes.status).toBe(401);
  });

  it('POST /portal/profile/password changes password and invalidates prior session', async () => {
    vi.mocked(verifyPassword).mockResolvedValue(true);
    vi.mocked(db.select)
      .mockReturnValueOnce(mockSelectLimit([portalUser])) // login
      .mockReturnValueOnce(mockSelectLimit([portalUser])) // auth middleware for password route
      .mockReturnValueOnce(mockSelectLimit([portalUser])); // password route user lookup
    vi.mocked(db.update)
      .mockReturnValueOnce(mockUpdateWhere()) // login lastLoginAt update
      .mockReturnValueOnce(mockUpdateWhere()); // password update

    const loginRes = await app.request('/portal/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'portal@example.com',
        password: 'password123'
      })
    });
    const loginBody = await loginRes.json();
    const token = loginBody.accessToken as string;

    const changeRes = await app.request('/portal/profile/password', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        currentPassword: 'password123',
        newPassword: 'NewStrongPass123'
      })
    });
    expect(changeRes.status).toBe(200);

    const profileRes = await app.request('/portal/profile', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(profileRes.status).toBe(401);
  });
});
