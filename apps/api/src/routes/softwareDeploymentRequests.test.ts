/**
 * #13183 — `/software/deployment-requests` routes: the caller class, the
 * strict body, MFA and permissions, and each C1 answer as the service hands it
 * back. The service is mocked here; its behaviour is in
 * services/fleetDeploymentRequests.test.ts and the integration suite.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  permissions: undefined as Record<string, unknown> | undefined,
  mfaDeny: false,
  missingPermissions: new Set<string>(),
  create: vi.fn(),
  preview: vi.fn(),
  list: vi.fn(),
  get: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', h.auth);
    if (h.permissions) c.set('permissions', h.permissions);
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (h.missingPermissions.has(`${resource}:${action}`)) return c.json({ error: 'Permission denied' }, 403);
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (h.mfaDeny) return c.json({ error: 'MFA required' }, 403);
    return next();
  }),
}));

vi.mock('../services/fleetDeploymentRequests', () => ({
  createFleetDeploymentRequest: h.create,
  previewFleetDeploymentRequest: h.preview,
  listFleetDeploymentRequests: h.list,
  getFleetDeploymentRequest: h.get,
}));

vi.mock('../services/auditEvents', () => ({ writeRouteAudit: h.audit }));

import { softwareDeploymentRequestRoutes } from './softwareDeploymentRequests';

const P1 = '99999999-9999-4999-8999-999999999999';
const OA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const C1 = '55555555-5555-4555-8555-555555555555';
const G1 = '11111111-1111-4111-8111-111111111111';
const REQ = '66666666-6666-4666-8666-666666666666';

const fullPartner = {
  user: { id: 'user-1', email: 'u@example.test' },
  scope: 'partner',
  partnerId: P1,
  orgId: null,
  partnerOrgAccess: 'all',
  accessibleOrgIds: [OA],
  canAccessOrg: () => true,
};

const body = {
  requestId: REQ,
  name: 'Chrome',
  catalogId: C1,
  deploymentType: 'install',
  partnerGroupIds: [G1],
  scheduleType: 'immediate',
};

let app: Hono;

function send(path: string, init: { method?: string; json?: unknown } = {}) {
  return app.request(`/software/deployment-requests${path}`, {
    method: init.method ?? (init.json === undefined ? 'GET' : 'POST'),
    headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
    ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.auth = { ...fullPartner };
  h.permissions = {};
  h.mfaDeny = false;
  h.missingPermissions = new Set();
  app = new Hono();
  app.route('/software/deployment-requests', softwareDeploymentRequestRoutes);
});

describe('POST /software/deployment-requests', () => {
  it('201: passes the service answer through, with the caller, its partner and the payload', async () => {
    const answer = { requestId: REQ, warnings: [], organizations: [{ orgId: OA, orgName: 'A', outcome: 'created', deploymentIds: ['d'], deviceCount: 1 }] };
    h.create.mockResolvedValue({ status: 201, body: answer });

    const res = await send('', { json: body });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual(answer);
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ partnerId: P1, createdBy: 'user-1', payload: body }));
  });

  it('200 success false FLEET_DEPLOYMENT_NOT_CREATED when every organization is not_created', async () => {
    h.create.mockResolvedValue({
      status: 200,
      body: { success: false, code: 'FLEET_DEPLOYMENT_NOT_CREATED', error: 'x', requestId: REQ, organizations: [] },
    });

    const res = await send('', { json: body });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: false, code: 'FLEET_DEPLOYMENT_NOT_CREATED' });
  });

  it.each([
    [409, 'DEPLOYMENT_REQUEST_IN_PROGRESS'],
    [409, 'DEPLOYMENT_REQUEST_ID_REUSED'],
    [404, 'DEVICE_GROUP_NOT_FOUND'],
    [400, 'NO_TARGETS'],
    [400, 'FLEET_DEPLOYMENT_TOO_MANY_DEVICES'],
    [400, 'FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED'],
  ] as const)('%i %s from the service', async (status, code) => {
    h.create.mockResolvedValue({ status, body: { error: 'x', code } });

    const res = await send('', { json: body });

    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
  });

  it.each([
    ['organization scope', { scope: 'organization', orgId: OA, partnerOrgAccess: null }, undefined, 'FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED'],
    ['system scope', { scope: 'system', partnerId: null, partnerOrgAccess: null }, undefined, 'FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED'],
    ['selected organization access', { partnerOrgAccess: 'selected' }, undefined, 'FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED'],
    ['a site list', {}, { allowedSiteIds: [OA] }, 'FLEET_DEPLOYMENT_SITE_RESTRICTED'],
  ] as const)('403 for %s, before the service runs', async (_label, auth, permissions, code) => {
    h.auth = { ...fullPartner, ...auth };
    h.permissions = permissions as Record<string, unknown> | undefined;

    const res = await send('', { json: body });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('strict body refuses an unknown key', async () => {
    const res = await send('', { json: { ...body, extra: true } });
    expect(res.status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('targetType or targetIds in the body → 400', async () => {
    for (const extra of [{ targetType: 'groups' }, { targetIds: [G1] }]) {
      const res = await send('', { json: { ...body, ...extra } });
      expect(res.status).toBe(400);
    }
    expect(h.create).not.toHaveBeenCalled();
  });

  it('scheduleType maintenance → 400 FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED', async () => {
    const res = await send('', { json: { ...body, scheduleType: 'maintenance' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('scheduleType policy_window reaches the service, for the create and the preview; with a start time → 400', async () => {
    const answer = { code: 'SERVERS_UPDATING', error: 'x' };
    h.create.mockResolvedValue({ status: 409, body: answer });
    h.preview.mockResolvedValue({ status: 200, body: {} });
    const waiting = { ...body, scheduleType: 'policy_window' };
    const { requestId: _drop, ...previewBody } = waiting;

    const res = await send('', { json: waiting });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(answer);
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ payload: waiting }));
    expect((await send('/preview', { json: previewBody })).status).toBe(200);
    expect(h.preview).toHaveBeenCalledWith(expect.objectContaining({ payload: previewBody }));

    vi.clearAllMocks();
    const scheduledAt = new Date(Date.now() + 3_600_000).toISOString();
    expect((await send('', { json: { ...waiting, scheduledAt } })).status).toBe(400);
    expect((await send('/preview', { json: { ...previewBody, scheduledAt } })).status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.preview).not.toHaveBeenCalled();
  });

  it('deploymentType uninstall → 400', async () => {
    const res = await send('', { json: { ...body, deploymentType: 'uninstall' } });
    expect(res.status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('MFA is required', async () => {
    h.mfaDeny = true;
    const res = await send('', { json: body });
    expect(res.status).toBe(403);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('the execute permission is required', async () => {
    h.missingPermissions.add('devices:execute');
    const res = await send('', { json: body });
    expect(res.status).toBe(403);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('the service audit callback writes through writeRouteAudit', async () => {
    h.create.mockImplementation(async ({ audit }: { audit: (event: unknown) => void }) => {
      audit({ orgId: OA, action: 'software.deployment_request.org_failed', resourceType: 'software_deployment_request' });
      return { status: 201, body: {} };
    });

    await send('', { json: body });

    expect(h.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'software.deployment_request.org_failed' }));
  });
});

describe('POST /software/deployment-requests/preview', () => {
  const { requestId: _drop, ...previewBody } = body;

  it('200 with the preview', async () => {
    h.preview.mockResolvedValue({ status: 200, body: { deviceCount: 2, warnings: [], organizations: [] } });

    const res = await send('/preview', { json: previewBody });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ deviceCount: 2 });
    expect(h.preview).toHaveBeenCalledWith(expect.objectContaining({ partnerId: P1, payload: previewBody }));
  });

  it('refuses a requestId (strict body) and a selected-access caller', async () => {
    expect((await send('/preview', { json: body })).status).toBe(400);
    h.auth = { ...fullPartner, partnerOrgAccess: 'selected' };
    expect((await send('/preview', { json: previewBody })).status).toBe(403);
    expect(h.preview).not.toHaveBeenCalled();
  });

  it('MFA and the execute permission are required', async () => {
    h.mfaDeny = true;
    expect((await send('/preview', { json: previewBody })).status).toBe(403);
    h.mfaDeny = false;
    h.missingPermissions.add('devices:execute');
    expect((await send('/preview', { json: previewBody })).status).toBe(403);
    expect(h.preview).not.toHaveBeenCalled();
  });
});

describe('GET /software/deployment-requests', () => {
  it('200 with the page, page and limit parsed', async () => {
    h.list.mockResolvedValue({ data: [], pagination: { page: 2, limit: 10, total: 0 } });

    const res = await send('?page=2&limit=10');

    expect(res.status).toBe(200);
    expect(h.list).toHaveBeenCalledWith(expect.objectContaining({ page: 2, limit: 10 }));
  });

  it('passes the filters on, and refuses an unknown value instead of ignoring it', async () => {
    h.list.mockResolvedValue({ data: [], pagination: { page: 1, limit: 25, total: 0 } });

    const res = await send('?status=failed&createdFrom=2026-03-01T05:00:00.000Z&createdBefore=2026-03-02T05:00:00.000Z');

    expect(res.status).toBe(200);
    expect(h.list).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      createdFrom: new Date('2026-03-01T05:00:00.000Z'),
      createdBefore: new Date('2026-03-02T05:00:00.000Z'),
    }));

    h.list.mockClear();
    for (const query of ['?status=done', '?createdFrom=2026-03-01', '?createdBefore=x']) {
      expect((await send(query)).status, query).toBe(400);
    }
    expect(h.list).not.toHaveBeenCalled();
  });

  it('403 for a selected-access caller; the read permission is required', async () => {
    h.auth = { ...fullPartner, partnerOrgAccess: 'selected' };
    expect((await send('')).status).toBe(403);
    h.auth = { ...fullPartner };
    h.missingPermissions.add('devices:read');
    expect((await send('')).status).toBe(403);
    expect(h.list).not.toHaveBeenCalled();
  });
});

describe('GET /software/deployment-requests/:requestId', () => {
  it('200 with the request', async () => {
    h.get.mockResolvedValue({ requestId: REQ, name: 'Chrome', organizations: [] });

    const res = await send(`/${REQ}`);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ requestId: REQ });
  });

  it('404 when the caller sees no row', async () => {
    h.get.mockResolvedValue(null);
    expect((await send(`/${REQ}`)).status).toBe(404);
  });

  it('400 for an id that is not a UUID, before any read', async () => {
    expect((await send('/not-a-uuid')).status).toBe(400);
    expect(h.get).not.toHaveBeenCalled();
  });
});
