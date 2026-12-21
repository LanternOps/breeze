/**
 * POST /software-inventory/keep-removing and /stop-removing (#8959 W4a):
 * the gates and the answers. The writes themselves are covered on real
 * Postgres in __tests__/integration/softwareKeepRemoving.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const POLICY = '55555555-5555-4555-8555-555555555555';

const mocks = vi.hoisted(() => ({
  keepRemovingTitles: vi.fn(),
  stopRemovingTitles: vi.fn(),
  managedOrgRefusal: vi.fn(async () => null),
  writeRouteAudit: vi.fn(),
  auth: { current: {} as Record<string, unknown> },
}));

vi.mock('../db', () => ({
  db: {},
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', mocks.auth.current);
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (c.req.header('x-deny') === `${resource}.${action}`) return c.json({ error: 'Permission denied' }, 403);
    c.set('permissions', { permissions: [{ resource, action }] });
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (c.req.header('x-no-mfa') === 'true') return c.json({ error: 'MFA required' }, 403);
    return next();
  }),
}));

vi.mock('../services/auditEvents', () => ({ writeRouteAudit: mocks.writeRouteAudit }));
vi.mock('../services/softwareRemoval/preview', () => ({ buildRemovalPreview: vi.fn() }));
vi.mock('../services/softwareRemoval/run', () => ({ createRemovalRuns: vi.fn() }));
vi.mock('../services/softwareRemoval/stop', () => ({ stopRemovalRuns: vi.fn(), listRemovalRuns: vi.fn() }));
vi.mock('../services/softwareKeepRemoving', () => ({
  keepRemovingTitles: mocks.keepRemovingTitles,
  stopRemovingTitles: mocks.stopRemovingTitles,
}));
vi.mock('../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: mocks.managedOrgRefusal }));

import { softwareInventoryRemovalRoutes } from './softwareInventoryRemoval';

function orgAuth(over: Record<string, unknown> = {}) {
  return {
    user: { id: 'user-1', email: 'tech@example.com', name: 'Tech' },
    scope: 'organization',
    orgId: ORG,
    partnerId: null,
    accessibleOrgIds: [ORG],
    canAccessOrg: (orgId: string) => orgId === ORG,
    orgCondition: () => undefined,
    token: { mfa: true },
    ...over,
  };
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const app = new Hono();
  app.route('/software-inventory', softwareInventoryRemovalRoutes);
  return app.request(`/software-inventory${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const RESULT = {
  policyId: POLICY,
  created: false,
  titles: [{ name: 'Example Toolbar', vendor: 'Example', outcome: 'changed' }],
  enforcementTurnedOn: true,
  autoUninstallAlreadyOn: false,
};

describe.each([
  ['/keep-removing', 'keepRemovingTitles'],
  ['/stop-removing', 'stopRemovingTitles'],
] as const)('POST %s', (path, service) => {
  const body = { orgId: ORG, titles: [{ name: 'Example Toolbar', vendor: 'Example' }] };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.current = orgAuth();
    mocks[service].mockResolvedValue({ ok: true, result: RESULT, extras: {} });
  });

  it.each(['devices.write', 'devices.execute'])('needs %s', async (perm) => {
    const res = await post(path, body, { 'x-deny': perm });
    expect(res.status).toBe(403);
    expect(mocks[service]).not.toHaveBeenCalled();
  });

  it('needs MFA', async () => {
    const res = await post(path, body, { 'x-no-mfa': 'true' });
    expect(res.status).toBe(403);
    expect(mocks[service]).not.toHaveBeenCalled();
  });

  it('refuses a site-restricted user', async () => {
    mocks.auth.current = orgAuth({ allowedSiteIds: ['site-1'] });
    const res = await post(path, body);
    expect(res.status).toBe(403);
    expect(mocks[service]).not.toHaveBeenCalled();
  });

  it('all organizations without orgId is 400', async () => {
    mocks.auth.current = orgAuth({
      scope: 'partner', orgId: null, partnerId: 'p-1', accessibleOrgIds: [ORG, OTHER_ORG],
      canAccessOrg: () => true,
    });
    const res = await post(path, { titles: body.titles });
    expect(res.status).toBe(400);
    expect(mocks[service]).not.toHaveBeenCalled();
  });

  it('an organization the caller cannot reach is 403', async () => {
    const res = await post(path, { ...body, orgId: OTHER_ORG });
    expect(res.status).toBe(403);
  });

  it('a Breeze-managed organization is refused', async () => {
    mocks.managedOrgRefusal.mockResolvedValueOnce({ error: 'managed', code: 'MANAGED_ORG' } as never);
    const res = await post(path, body);
    expect(res.status).toBe(409);
    expect(mocks[service]).not.toHaveBeenCalled();
  });

  it('passes the organization, titles and actor, and answers the result', async () => {
    const res = await post(path, body);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual(RESULT);
    expect(mocks[service]).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG,
      titles: [{ name: 'Example Toolbar', vendor: 'Example' }],
      actorUserId: 'user-1',
    }));
  });

  it('answers a service refusal with its status and body', async () => {
    mocks[service].mockResolvedValueOnce({ ok: false, status: 409, body: { error: 'x', code: 'KEEP_REMOVING_APPROVED' } });
    const res = await post(path, body);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('KEEP_REMOVING_APPROVED');
  });

  it('takes 1 to 100 titles', async () => {
    expect((await post(path, { orgId: ORG, titles: [] })).status).toBe(400);
    const many = Array.from({ length: 101 }, (_, i) => ({ name: `T${i}` }));
    expect((await post(path, { orgId: ORG, titles: many })).status).toBe(400);
    expect((await post(path, { orgId: ORG, titles: many.slice(1) })).status).toBe(200);
  });
});
