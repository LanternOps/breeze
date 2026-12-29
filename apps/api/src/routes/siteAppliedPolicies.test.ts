import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { ERROR_CODES } from '@breeze/shared';

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((_c: any, next: any) => next()),
  requireScope: vi.fn((...scopes: string[]) => (c: any, next: any) => {
    if (!scopes.includes(c.get('auth')?.scope)) return c.json({ error: 'Forbidden' }, 403);
    return next();
  }),
  requirePermission: vi.fn((resource: string, action: string) => (c: any, next: any) => {
    const perms = c.get('permissions');
    const granted = Array.isArray(perms?.permissions)
      && perms.permissions.some((p: { resource: string; action: string }) => p.resource === resource && p.action === action);
    if (!granted) return c.json({ error: 'Permission denied' }, 403);
    return next();
  }),
}));

vi.mock('../db', () => ({ db: { select: vi.fn() } }));

vi.mock('../services/siteAppliedPolicies', () => ({
  listSiteAppliedPolicies: vi.fn(),
  SiteAppliedPoliciesTimeoutError: class SiteAppliedPoliciesTimeoutError extends Error {},
}));

import { db } from '../db';
import { listSiteAppliedPolicies, SiteAppliedPoliciesTimeoutError } from '../services/siteAppliedPolicies';
import { siteAppliedPoliciesRoutes } from './siteAppliedPolicies';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_SITE_ID = '44444444-4444-4444-8444-444444444444';

type Grant = { resource: string; action: string };
const SITES_READ: Grant = { resource: 'sites', action: 'read' };
const DEVICES_READ: Grant = { resource: 'devices', action: 'read' };

interface Caller {
  scope: 'organization' | 'partner' | 'system';
  orgId?: string | null;
  canAccessOrg?: (orgId: string) => boolean;
  grants?: Grant[];
  allowedSiteIds?: string[];
  allowedDeviceIds?: string[];
}

function appFor(caller: Caller) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      scope: caller.scope,
      orgId: caller.orgId ?? null,
      partnerId: caller.scope === 'system' ? null : 'partner-1',
      canAccessOrg: caller.canAccessOrg ?? ((id: string) => id === ORG_ID),
      ...(caller.allowedDeviceIds ? { allowedDeviceIds: caller.allowedDeviceIds } : {}),
    } as never);
    c.set('permissions', {
      permissions: caller.grants ?? [SITES_READ, DEVICES_READ],
      ...(caller.allowedSiteIds ? { allowedSiteIds: caller.allowedSiteIds } : {}),
    } as never);
    await next();
  });
  app.route('/orgs', siteAppliedPoliciesRoutes);
  app.onError((error, c) => c.json({ error: error.message }, 500));
  return app;
}

/** The site row the route reads (`select … from sites where id … limit 1`). */
function siteRow(row: { id: string; orgId: string } | undefined) {
  vi.mocked(db.select).mockImplementation(() => ({
    from: () => ({ where: () => ({ limit: () => Promise.resolve(row ? [row] : []) }) }),
  }) as never);
}

const orgUser: Caller = { scope: 'organization', orgId: ORG_ID };

const listed = { siteId: SITE_ID, deviceCount: 0, rows: [] };
const get = (caller: Caller, id = SITE_ID) => appFor(caller).request(`/orgs/sites/${id}/applied-policies`);

describe('GET /orgs/sites/:id/applied-policies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    siteRow({ id: SITE_ID, orgId: ORG_ID });
    vi.mocked(listSiteAppliedPolicies).mockResolvedValue(listed);
  });

  it('404 for a non-uuid id, before any read', async () => {
    const res = await get(orgUser, 'not-a-site');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('404 for a site the read does not return (unknown, hidden by RLS, or of a hidden organization)', async () => {
    siteRow(undefined);
    expect((await get(orgUser)).status).toBe(404);
    expect(listSiteAppliedPolicies).not.toHaveBeenCalled();
  });

  const refused: Array<[string, Caller, string]> = [
    ["another organization's site (organization scope)", orgUser, OTHER_ORG_ID],
    ["a site in an organization outside a partner caller's access", { scope: 'partner' }, OTHER_ORG_ID],
    ['a site outside the allowlist', { ...orgUser, allowedSiteIds: [OTHER_SITE_ID] }, ORG_ID],
    ['an empty allowlist', { ...orgUser, allowedSiteIds: [] }, ORG_ID],
    ['a credential pinned to exact devices', { ...orgUser, allowedDeviceIds: ['device-1'] }, ORG_ID],
    ['a credential pinned to no device', { ...orgUser, allowedDeviceIds: [] }, ORG_ID],
  ];
  it.each(refused)('403 for %s, before the policies are read', async (_name, caller, orgId) => {
    siteRow({ id: SITE_ID, orgId });
    const res = await get(caller);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED });
    expect(listSiteAppliedPolicies).not.toHaveBeenCalled();
  });

  it.each([['sites:read', DEVICES_READ], ['devices:read', SITES_READ]])('403 without %s, before any read', async (_missing, grant) => {
    expect((await get({ ...orgUser, grants: [grant] })).status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('answers with the list of the site read from the database, for each scope with access', async () => {
    for (const caller of [
      { ...orgUser, allowedSiteIds: [SITE_ID] },
      { scope: 'partner' } as Caller,
      { scope: 'system', canAccessOrg: () => true } as Caller,
    ]) {
      const res = await get(caller);
      expect(res.status, caller.scope).toBe(200);
      expect(await res.json()).toEqual(listed);
      expect(vi.mocked(listSiteAppliedPolicies).mock.lastCall?.[0]).toEqual({ id: SITE_ID, orgId: ORG_ID });
    }
  });

  it('a count over its time limit is 503; any other failure is 500', async () => {
    vi.mocked(listSiteAppliedPolicies).mockRejectedValue(new SiteAppliedPoliciesTimeoutError());
    const timeout = await get(orgUser);
    expect(timeout.status).toBe(503);
    expect(await timeout.json()).toMatchObject({ code: ERROR_CODES.LIST_QUERY_TIMEOUT });
    vi.mocked(listSiteAppliedPolicies).mockRejectedValue(new Error('boom'));
    expect((await get(orgUser)).status).toBe(500);
  });
});
