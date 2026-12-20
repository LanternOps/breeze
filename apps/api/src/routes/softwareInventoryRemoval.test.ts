import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const DEVICE_1 = '33333333-3333-4333-8333-333333333331';

const mocks = vi.hoisted(() => ({
  buildRemovalPreview: vi.fn(),
  writeRouteAudit: vi.fn(),
}));

vi.mock('../db', () => ({
  db: {},
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-1', email: 'tech@example.com', name: 'Tech' },
      scope: 'organization',
      orgId: ORG,
      partnerId: null,
      accessibleOrgIds: [ORG],
      canAccessOrg: (orgId: string) => orgId === ORG,
      orgCondition: () => undefined,
      token: { mfa: true },
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (c.req.header('x-deny') === `${resource}.${action}`) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    c.set('permissions', {
      permissions: [{ resource, action }],
      ...(c.req.header('x-sites') !== undefined
        ? { allowedSiteIds: c.req.header('x-sites') ? c.req.header('x-sites')!.split(',') : [] }
        : {}),
    });
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (c.req.header('x-no-mfa') === 'true') return c.json({ error: 'MFA required' }, 403);
    return next();
  }),
}));

vi.mock('../services/auditEvents', () => ({ writeRouteAudit: mocks.writeRouteAudit }));
vi.mock('../services/softwareRemoval/preview', () => ({ buildRemovalPreview: mocks.buildRemovalPreview }));
import { softwareInventoryRemovalRoutes } from './softwareInventoryRemoval';

function post(app: Hono, path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(`/software-inventory${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('software inventory removal routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/software-inventory', softwareInventoryRemovalRoutes);
  });

  describe('POST /remove/preview', () => {
    it('a caller without devices.execute is 403', async () => {
      const res = await post(app, '/remove/preview', { name: 'Example App' }, { 'x-deny': 'devices.execute' });
      expect(res.status).toBe(403);
      expect(mocks.buildRemovalPreview).not.toHaveBeenCalled();
    });

    it('needs no MFA (read-only)', async () => {
      mocks.buildRemovalPreview.mockResolvedValue({ orgs: [], totalDevices: 0, capped: false });
      const res = await post(app, '/remove/preview', { name: 'Example App' }, { 'x-no-mfa': 'true' });
      expect(res.status).toBe(200);
    });

    it('passes the title, the requested organization and the site ceiling to the preview', async () => {
      const preview = { orgs: [], totalDevices: 0, capped: false };
      mocks.buildRemovalPreview.mockResolvedValue(preview);
      const res = await post(app, '/remove/preview', { orgId: ORG, name: 'Example App', vendor: 'Example' }, { 'x-sites': 'site-1' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(preview);
      expect(mocks.buildRemovalPreview).toHaveBeenCalledWith(expect.objectContaining({
        title: { name: 'Example App', vendor: 'Example' },
        orgId: ORG,
        scope: expect.objectContaining({ allowedSiteIds: ['site-1'] }),
      }));
    });

    it('an organization the caller cannot reach is 403', async () => {
      const res = await post(app, '/remove/preview', { orgId: OTHER_ORG, name: 'Example App' });
      expect(res.status).toBe(403);
      expect(mocks.buildRemovalPreview).not.toHaveBeenCalled();
    });

    it('rejects unknown keys', async () => {
      const res = await post(app, '/remove/preview', { name: 'Example App', deviceIds: [DEVICE_1] });
      expect(res.status).toBe(400);
    });
  });

});
