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

vi.mock('../services/siteSummary', () => ({ buildSiteSummary: vi.fn() }));

import { db } from '../db';
import { buildSiteSummary } from '../services/siteSummary';
import { DeviceListQueryError, listQueryTimeout } from '../services/deviceListQuery/errors';
import { siteSummaryRoutes } from './siteSummary';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_SITE_ID = '44444444-4444-4444-8444-444444444444';

type Grant = { resource: string; action: string };
const SITES_READ: Grant = { resource: 'sites', action: 'read' };

interface Caller {
  scope: 'organization' | 'partner' | 'system';
  orgId?: string | null;
  canAccessOrg?: (orgId: string) => boolean;
  grants?: Grant[];
  allowedSiteIds?: string[];
}

function appFor(caller: Caller) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      scope: caller.scope,
      orgId: caller.orgId ?? null,
      partnerId: caller.scope === 'system' ? null : 'partner-1',
      canAccessOrg: caller.canAccessOrg ?? ((id: string) => id === ORG_ID),
    } as never);
    c.set('permissions', {
      permissions: caller.grants ?? [SITES_READ],
      ...(caller.allowedSiteIds ? { allowedSiteIds: caller.allowedSiteIds } : {}),
    } as never);
    await next();
  });
  app.route('/orgs', siteSummaryRoutes);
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

describe('GET /orgs/sites/:id/summary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    siteRow({ id: SITE_ID, orgId: ORG_ID });
    vi.mocked(buildSiteSummary).mockResolvedValue({ siteId: SITE_ID, orgId: ORG_ID });
  });

  it('404 for a non-uuid id, before any read', async () => {
    const res = await appFor(orgUser).request('/orgs/sites/not-a-site/summary');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND });
    expect(db.select).not.toHaveBeenCalled();
    expect(buildSiteSummary).not.toHaveBeenCalled();
  });

  it('404 for a missing site (or one RLS hides)', async () => {
    siteRow(undefined);
    const res = await appFor(orgUser).request(`/orgs/sites/${SITE_ID}/summary`);
    expect(res.status).toBe(404);
    expect(buildSiteSummary).not.toHaveBeenCalled();
  });

  it("403 for another organization's site (organization scope)", async () => {
    siteRow({ id: SITE_ID, orgId: OTHER_ORG_ID });
    const res = await appFor(orgUser).request(`/orgs/sites/${SITE_ID}/summary`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED });
    expect(buildSiteSummary).not.toHaveBeenCalled();
  });

  it("403 for a site in an organization outside a partner caller's access (another partner's site)", async () => {
    siteRow({ id: SITE_ID, orgId: OTHER_ORG_ID });
    const res = await appFor({ scope: 'partner' }).request(`/orgs/sites/${SITE_ID}/summary`);
    expect(res.status).toBe(403);
    expect(buildSiteSummary).not.toHaveBeenCalled();
  });

  it('403 for a site outside the allowlist', async () => {
    const res = await appFor({ ...orgUser, allowedSiteIds: [OTHER_SITE_ID] }).request(`/orgs/sites/${SITE_ID}/summary`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED });
    expect(buildSiteSummary).not.toHaveBeenCalled();
  });

  it('403 for an empty allowlist', async () => {
    const res = await appFor({ ...orgUser, allowedSiteIds: [] }).request(`/orgs/sites/${SITE_ID}/summary`);
    expect(res.status).toBe(403);
    expect(buildSiteSummary).not.toHaveBeenCalled();
  });

  it('403 without sites:read', async () => {
    const res = await appFor({ ...orgUser, grants: [{ resource: 'devices', action: 'read' }] }).request(`/orgs/sites/${SITE_ID}/summary`);
    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('a site in the allowlist answers with the summary of the site read from the database', async () => {
    const summary = { siteId: SITE_ID, orgId: ORG_ID, alerts: { open: 2, critical: 1, high: 1 } };
    vi.mocked(buildSiteSummary).mockResolvedValue(summary);
    const res = await appFor({ ...orgUser, allowedSiteIds: [SITE_ID] }).request(`/orgs/sites/${SITE_ID}/summary`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(summary);
    expect(buildSiteSummary).toHaveBeenCalledTimes(1);
    const [site, , permissions] = vi.mocked(buildSiteSummary).mock.calls[0]!;
    expect(site).toEqual({ id: SITE_ID, orgId: ORG_ID });
    expect(permissions).toMatchObject({ allowedSiteIds: [SITE_ID] });
  });

  it('partner and system callers with organization access are answered', async () => {
    for (const caller of [{ scope: 'partner' } as Caller, { scope: 'system', canAccessOrg: () => true } as Caller]) {
      const res = await appFor(caller).request(`/orgs/sites/${SITE_ID}/summary`);
      expect(res.status, caller.scope).toBe(200);
    }
  });

  it('a device count over its time budget fails the whole read with 503, never a partial 200', async () => {
    vi.mocked(buildSiteSummary).mockRejectedValue(listQueryTimeout());
    const res = await appFor(orgUser).request(`/orgs/sites/${SITE_ID}/summary`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: ERROR_CODES.LIST_QUERY_TIMEOUT });
  });

  it('any other failure in a section fails the whole read (500), never a partial 200', async () => {
    vi.mocked(buildSiteSummary).mockRejectedValue(new Error('boom'));
    const res = await appFor(orgUser).request(`/orgs/sites/${SITE_ID}/summary`);
    expect(res.status).toBe(500);
    vi.mocked(buildSiteSummary).mockRejectedValue(
      new DeviceListQueryError(403, ERROR_CODES.ACCESS_DENIED, 'Access to this site denied'),
    );
    const denied = await appFor(orgUser).request(`/orgs/sites/${SITE_ID}/summary`);
    expect(denied.status).toBe(500);
  });
});
