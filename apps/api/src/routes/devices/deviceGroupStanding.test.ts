import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { requirePermissionMock, requireScopeMock, standingsMock, siteDenied, context } = vi.hoisted(() => ({
  requirePermissionMock: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (!context.grants.includes(`${resource}:${action}`)) return c.json({ error: 'Permission denied' }, 403);
    c.set('permissions', { allowedSiteIds: context.allowedSiteIds });
    return next();
  }),
  requireScopeMock: vi.fn((..._scopes: string[]) => async (_c: any, next: any) => next()),
  standingsMock: vi.fn(),
  siteDenied: Symbol('SITE_ACCESS_DENIED'),
  context: { grants: ['devices:read'], allowedSiteIds: undefined as string[] | undefined },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', { user: { id: 'user-1' }, scope: 'organization', orgId: 'org-1' });
    return next();
  }),
  requireScope: requireScopeMock,
  requirePermission: requirePermissionMock,
}));
vi.mock('./helpers', () => ({ getDeviceWithOrgAndSiteCheck: vi.fn(), SITE_ACCESS_DENIED: siteDenied }));
vi.mock('../../services/deviceGroupStanding', () => ({ listDeviceGroupStandings: standingsMock }));

import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from './helpers';
import { deviceGroupStandingRoutes } from './deviceGroupStanding';

const registeredPermissions = [...requirePermissionMock.mock.calls];
const registeredScopes = [...requireScopeMock.mock.calls];

const DEVICE = { id: 'device-1', orgId: 'org-1', siteId: 'site-1', status: 'online' };
const ROW = { id: 'g-1', name: 'Kiosks', type: 'dynamic', ownerScope: 'organization', jobs: 'not_admitted', admissionState: 'proposed' };

describe('GET /devices/:id/groups', () => {
  const app = new Hono().route('/devices', deviceGroupStandingRoutes);
  const get = () => app.request('/devices/device-1/groups');

  beforeEach(() => {
    vi.clearAllMocks();
    context.grants = ['devices:read'];
    context.allowedSiteIds = undefined;
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(DEVICE as never);
    standingsMock.mockResolvedValue([ROW]);
  });

  it('is gated on devices:read in every scope', async () => {
    expect(registeredPermissions).toEqual([['devices', 'read']]);
    expect(registeredScopes).toEqual([['organization', 'partner', 'system']]);
    context.grants = [];
    expect((await get()).status).toBe(403);
    expect(getDeviceWithOrgAndSiteCheck).not.toHaveBeenCalled();
    expect(standingsMock).not.toHaveBeenCalled();
  });

  it('404 for a device the caller cannot find and 403 for one outside its sites, before any group read', async () => {
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(null);
    const missing = await get();
    expect([missing.status, await missing.json()]).toEqual([404, { error: 'Device not found' }]);
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SITE_ACCESS_DENIED as never);
    const denied = await get();
    expect([denied.status, await denied.json()]).toEqual([403, { error: 'Access to this site denied' }]);
    expect(standingsMock).not.toHaveBeenCalled();
  });

  it('answers { data, siteLimited }', async () => {
    const res = await get();
    expect([res.status, await res.json()]).toEqual([200, { data: [ROW], siteLimited: false }]);
    expect(standingsMock).toHaveBeenCalledWith(DEVICE, expect.objectContaining({ scope: 'organization' }), { allowedSiteIds: undefined });
  });

  it('siteLimited describes the viewer, also with no group to show', async () => {
    standingsMock.mockResolvedValue([]);
    for (const allowedSiteIds of [['site-1'], []]) {
      context.allowedSiteIds = allowedSiteIds;
      expect(await (await get()).json()).toEqual({ data: [], siteLimited: true });
    }
  });
});
