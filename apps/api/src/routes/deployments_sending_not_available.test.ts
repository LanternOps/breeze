/** Initialize, start, resume and retry refuse honestly: a 501, after every access check, and nothing written. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ORG_ID = '11111111-1111-1111-1111-111111111111';
const FOREIGN_ORG_ID = '22222222-2222-2222-2222-222222222222';

const { gate, engine, audit } = vi.hoisted(() => ({
  gate: {
    signedIn: true, permission: true, mfa: true,
    ceiling: {} as Record<string, unknown>, siteIds: undefined as string[] | undefined,
  },
  engine: {
    initializeDeployment: vi.fn(), getDeploymentProgress: vi.fn(), pauseDeployment: vi.fn(),
    resumeDeployment: vi.fn(), cancelDeployment: vi.fn(), incrementRetryCount: vi.fn(),
  },
  audit: vi.fn(),
}));

vi.mock('../services', () => ({}));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: audit }));
vi.mock('../services/deploymentEngine', () => engine);
vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    if (!gate.signedIn) return c.json({ error: 'Unauthorized' }, 401);
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111', partnerId: null,
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111',
      ...gate.ceiling,
    });
    c.set('permissions', { allowedSiteIds: gate.siteIds });
    return next();
  },
  requireScope: () => async (_c: any, next: any) => next(),
  requirePermission: () => async (c: any, next: any) => (gate.permission ? next() : c.json({ error: 'Permission denied' }, 403)),
  requireMfa: () => async (c: any, next: any) => (gate.mfa ? next() : c.json({ error: 'MFA required' }, 403)),
}));

import { db } from '../db';
import { deploymentRoutes } from './deployments';
import { DEPLOYMENT_SENDING_NOT_AVAILABLE_CODE, DEPLOYMENT_SENDING_NOT_AVAILABLE_MESSAGE } from '../services/deploymentSending';

const app = new Hono();
app.route('/deployments', deploymentRoutes);

/** Each `select` answers with the next row set, whatever the query shape. */
function reads(...rowSets: unknown[][]) {
  const mock = vi.mocked(db.select);
  mock.mockReset();
  for (const rows of rowSets) {
    mock.mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => rows }) }) } as any);
  }
}
const deployment = (over: Record<string, unknown> = {}) => ({
  id: ID, orgId: ORG_ID, name: 'Rollout', status: 'draft', createdAt: new Date('2026-01-01'), ...over,
});
const member = (over: Record<string, unknown> = {}) => ({
  id: 'dd-1', deploymentId: ID, deviceId: DEVICE_ID, status: 'failed', retryCount: 0, maxRetries: 3, ...over,
});

const LIFECYCLE = ['initialize', 'start', 'resume'];
const RETRY = `devices/${DEVICE_ID}/retry`;
const ALL = [...LIFECYCLE, RETRY];
const call = (path: string) => app.request(`/deployments/${ID}/${path}`, { method: 'POST' });

function expectNothingChanged() {
  expect(db.insert).not.toHaveBeenCalled();
  expect(db.update).not.toHaveBeenCalled();
  expect(db.delete).not.toHaveBeenCalled();
  for (const fn of Object.values(engine)) expect(fn).not.toHaveBeenCalled();
  expect(audit).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(gate, { signedIn: true, permission: true, mfa: true, ceiling: {}, siteIds: undefined });
});

describe('deployment calls that would send work to devices', () => {
  // Every stored status gets the same answer: no earlier step would make the call work.
  it.each(LIFECYCLE.flatMap((path) => ['draft', 'pending', 'paused', 'completed'].map((status) => [path, status])))(
    'POST /:id/%s on a %s deployment answers 501 with the code and changes nothing', async (path, status) => {
      reads([deployment({ status })]);
      const res = await call(path);
      expect(res.status).toBe(501);
      expect(await res.json()).toEqual({
        error: DEPLOYMENT_SENDING_NOT_AVAILABLE_MESSAGE, code: DEPLOYMENT_SENDING_NOT_AVAILABLE_CODE,
      });
      expectNothingChanged();
    });

  it.each(['failed', 'pending', 'completed'])('retry of a %s device answers 501 with the code and changes nothing', async (status) => {
    reads([deployment({ status: 'installing' })], [member({ status })]);
    const res = await call(RETRY);
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({
      error: DEPLOYMENT_SENDING_NOT_AVAILABLE_MESSAGE, code: DEPLOYMENT_SENDING_NOT_AVAILABLE_CODE,
    });
    expectNothingChanged();
  });
});

describe('the access checks still answer first', () => {
  it.each(ALL)('%s: 401 without a session', async (path) => {
    gate.signedIn = false;
    expect((await call(path)).status).toBe(401);
    expect(db.select).not.toHaveBeenCalled();
  });

  it.each(ALL)('%s: 403 without the permission', async (path) => {
    gate.permission = false;
    const res = await call(path);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Permission denied' });
    expect(db.select).not.toHaveBeenCalled();
  });

  it.each(ALL)('%s: 403 without MFA', async (path) => {
    gate.mfa = false;
    const res = await call(path);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'MFA required' });
    expect(db.select).not.toHaveBeenCalled();
  });

  it.each(LIFECYCLE)('%s: 403 for a site-restricted user, before the deployment is read', async (path) => {
    gate.ceiling = { allowedSiteIds: ['site-a'] };
    const res = await call(path);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/cannot modify organization-wide settings/);
    expect(db.select).not.toHaveBeenCalled();
  });

  it.each(ALL)('%s: 404 for an unknown deployment', async (path) => {
    reads([]);
    const res = await call(path);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Deployment not found' });
  });

  it.each(ALL)('%s: the same 404 for a deployment of another organization', async (path) => {
    reads([deployment({ orgId: FOREIGN_ORG_ID })]);
    const res = await call(path);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Deployment not found' });
  });

  it('retry: 404 for a device that is not in the deployment', async () => {
    reads([deployment()], []);
    const res = await call(RETRY);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Device not found in this deployment' });
  });

  it.each([['another site', [{ siteId: 'site-b' }], 403], ['their own site', [{ siteId: 'site-a' }], 501]])(
    'retry by a site-restricted user of a device in %s', async (_name, device, status) => {
      gate.siteIds = ['site-a'];
      reads([deployment()], [member()], device);
      expect((await call(RETRY)).status).toBe(status);
      expectNothingChanged();
    });
});
