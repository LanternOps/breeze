/** The admin audit rows name a device by its display name too (#14760). */
import { expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', async () => {
  const actual = await vi.importActual<any>('../../db');
  return { ...actual, db: { select: vi.fn() } };
});

vi.mock('../../middleware/auth', async () => {
  const actual = await vi.importActual<any>('../../middleware/auth');
  const pass = () => async (_c: any, next: any) => next();
  return { ...actual, requireScope: pass, requirePermission: pass };
});

vi.mock('./readAuthorization', () => ({ requireSecurityReadAccess: async (_c: any, next: any) => next() }));

vi.mock('../../services/securityPosture', () => ({
  listLatestSecurityPosture: vi.fn(async () => []),
  getSecurityPostureTrend: vi.fn(async () => []),
}));

vi.mock('./passwordPolicyShare', async () => ({
  ...(await vi.importActual<any>('./passwordPolicyShare')),
  listUnlistedDeviceIds: vi.fn(async () => new Set()),
}));

vi.mock('./helpers', async () => {
  const actual = await vi.importActual<any>('./helpers');
  const statusRow = (deviceId: string, deviceName: string, deviceDisplayName: string | null) => ({
    deviceId, orgId: 'org-1', deviceName, deviceDisplayName, os: 'windows', deviceState: 'online',
    provider: 'windows_defender', providerVersion: null, definitionsVersion: null,
    definitionsDate: null, realTimeProtection: true, threatCount: 0,
    firewallEnabled: true, encryptionStatus: 'encrypted', encryptionDetails: null,
    localAdminSummary: { accounts: [{ username: 'admin', isBuiltIn: true }] }, passwordPolicySummary: null,
    gatekeeperEnabled: null, lastScan: null, lastScanType: null, hasStatusRow: true,
  });
  return {
    ...actual,
    listStatusRows: vi.fn(async () => [statusRow('d1', 'pc-01', 'Front desk'), statusRow('d2', 'pc-02', null)]),
    listThreatRows: vi.fn(async () => []),
    buildBe9Recommendations: vi.fn(async () => ({ recommendations: [] })),
  };
});

import { dashboardRoutes } from './dashboard';

it('GET /dashboard keeps the hostname as name and adds the display name', async () => {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      scope: 'organization', orgId: 'org-1', partnerId: null, accessibleOrgIds: ['org-1'],
      user: { id: 'u' }, orgCondition: () => undefined, canAccessOrg: () => true,
    } as any);
    await next();
  });
  app.route('/', dashboardRoutes);
  const res = await app.request('/dashboard');
  expect(res.status).toBe(200);
  const { data } = await res.json();
  expect(data.adminAudit.devices).toEqual([
    { id: 'd1', name: 'pc-01', displayName: 'Front desk', issue: 'default_account' },
    { id: 'd2', name: 'pc-02', displayName: null, issue: 'default_account' },
  ]);
});
