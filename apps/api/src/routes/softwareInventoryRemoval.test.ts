import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const DEVICE_1 = '33333333-3333-4333-8333-333333333331';
const DEVICE_2 = '33333333-3333-4333-8333-333333333332';
const RUN_1 = '44444444-4444-4444-8444-444444444441';
const RUN_2 = '44444444-4444-4444-8444-444444444442';

const mocks = vi.hoisted(() => ({
  buildRemovalPreview: vi.fn(),
  createRemovalRuns: vi.fn(),
  stopRemovalRuns: vi.fn(),
  listRemovalRuns: vi.fn(),
  writeRouteAudit: vi.fn(),
  summarizeRemovals: vi.fn(),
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
      ...(c.req.header('x-auth-sites') !== undefined ? { allowedSiteIds: c.req.header('x-auth-sites')!.split(',') } : {}),
      ...(c.req.header('x-auth-devices') !== undefined ? { allowedDeviceIds: c.req.header('x-auth-devices')!.split(',') } : {}),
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
vi.mock('../services/softwareRemoval/run', () => ({ createRemovalRuns: mocks.createRemovalRuns }));
vi.mock('../services/softwareRemoval/stop', () => ({
  stopRemovalRuns: mocks.stopRemovalRuns,
  listRemovalRuns: mocks.listRemovalRuns,
}));

vi.mock('../services/softwareRemoval/summary', () => ({ summarizeRemovals: mocks.summarizeRemovals }));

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
      const res = await post(app, '/remove/preview', { name: 'Example App', extra: 1 });
      expect(res.status).toBe(400);
    });

    it('hands a device selection to the preview (#14757)', async () => {
      mocks.buildRemovalPreview.mockResolvedValue({ orgs: [], totalDevices: 0, capped: false, selection: { skipped: {}, dropped: 1 } });
      const res = await post(app, '/remove/preview', { name: 'Example App', deviceIds: [DEVICE_1] });
      expect(res.status).toBe(200);
      expect(mocks.buildRemovalPreview).toHaveBeenCalledWith(expect.objectContaining({ deviceIds: [DEVICE_1] }));
    });
  });


  describe('POST /remove', () => {
    const body = { orgId: ORG, name: 'Example App', vendor: 'Example', deviceIds: [DEVICE_1, DEVICE_2] };
    const created = {
      ok: true as const,
      dropped: 0,
      runs: [{
        runId: RUN_1, orgId: ORG, queued: 1, skipped: 1, failed: 0, requested: 2,
        skippedByReason: { ambiguous: 1 },
        commands: [{
          deviceId: DEVICE_1, hostname: 'host-1', commandId: 'cmd-1', version: '1.0',
          payload: { name: 'Example App', version: '1.0', source: 'software_inventory', removalRunId: RUN_1 },
        }],
      }],
    };

    it('requires MFA', async () => {
      const res = await post(app, '/remove', body, { 'x-no-mfa': 'true' });
      expect(res.status).toBe(403);
      expect(mocks.createRemovalRuns).not.toHaveBeenCalled();
    });

    it('requires devices.execute', async () => {
      const res = await post(app, '/remove', body, { 'x-deny': 'devices.execute' });
      expect(res.status).toBe(403);
      expect(mocks.createRemovalRuns).not.toHaveBeenCalled();
    });

    it('a protected title is 400 before any write', async () => {
      const res = await post(app, '/remove', { ...body, name: 'Breeze Agent' });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'SOFTWARE_REMOVAL_PROTECTED_TITLE' });
      expect(mocks.createRemovalRuns).not.toHaveBeenCalled();
      expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
    });

    it('rejects more than 500 devices and duplicate ids', async () => {
      const many = Array.from({ length: 501 }, (_, i) => `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`);
      expect((await post(app, '/remove', { ...body, deviceIds: many })).status).toBe(400);
      expect((await post(app, '/remove', { ...body, deviceIds: [DEVICE_1, DEVICE_1] })).status).toBe(400);
      expect(mocks.createRemovalRuns).not.toHaveBeenCalled();
    });

    it('a posted id outside the caller\'s sites is 403 SOFTWARE_REMOVAL_OUTSIDE_SITES', async () => {
      mocks.createRemovalRuns.mockResolvedValue({ ok: false, reason: 'outside_sites' });
      const res = await post(app, '/remove', body, { 'x-sites': 'site-1' });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'SOFTWARE_REMOVAL_OUTSIDE_SITES' });
      expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
    });

    it('none of the posted devices still has the title is 409 SOFTWARE_REMOVAL_NOTHING_TO_REMOVE', async () => {
      mocks.createRemovalRuns.mockResolvedValue({ ok: false, reason: 'nothing_to_remove' });
      const res = await post(app, '/remove', body);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'SOFTWARE_REMOVAL_NOTHING_TO_REMOVE' });
    });

    it('writes software_inventory.remove and one device.software.uninstall.queue per command with the run id', async () => {
      mocks.createRemovalRuns.mockResolvedValue(created);
      const res = await post(app, '/remove', body);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toEqual({ runs: [{ runId: RUN_1, orgId: ORG, queued: 1, skipped: 1, failed: 0 }], dropped: 0 });
      expect(mocks.createRemovalRuns).toHaveBeenCalledWith(expect.objectContaining({
        title: { name: 'Example App', vendor: 'Example' },
        deviceIds: [DEVICE_1, DEVICE_2],
        userId: 'user-1',
      }));
      const actions = mocks.writeRouteAudit.mock.calls.map((call) => call[1]);
      expect(actions).toEqual([
        expect.objectContaining({
          orgId: ORG, action: 'software_inventory.remove', resourceType: 'software_removal_run', resourceId: RUN_1,
          details: expect.objectContaining({
            softwareName: 'Example App', vendor: 'Example', requested: 2, queued: 1, skipped: { ambiguous: 1 },
            keepRemoving: false, runId: RUN_1,
          }),
        }),
        expect.objectContaining({
          orgId: ORG, action: 'device.software.uninstall.queue', resourceType: 'device', resourceId: DEVICE_1,
          details: expect.objectContaining({ commandId: 'cmd-1', removalRunId: RUN_1, softwareName: 'Example App', softwareVersion: '1.0' }),
        }),
      ]);
    });
  });

  describe('POST /removals/stop and GET /removals', () => {
    it('requires MFA to stop', async () => {
      const res = await post(app, '/removals/stop', { runIds: [RUN_1] }, { 'x-no-mfa': 'true' });
      expect(res.status).toBe(403);
      expect(mocks.stopRemovalRuns).not.toHaveBeenCalled();
    });

    it('rejects 101 runIds', async () => {
      const ids = Array.from({ length: 101 }, (_, i) => `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`);
      expect((await post(app, '/removals/stop', { runIds: ids })).status).toBe(400);
    });

    it('a run of another organization is 404 SOFTWARE_REMOVAL_RUN_NOT_FOUND', async () => {
      mocks.stopRemovalRuns.mockResolvedValue({ ok: false, reason: 'not_found' });
      const res = await post(app, '/removals/stop', { runIds: [RUN_1] });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'SOFTWARE_REMOVAL_RUN_NOT_FOUND' });
      expect(mocks.writeRouteAudit).not.toHaveBeenCalled();
    });

    it('writes software_inventory.remove.stop per run', async () => {
      mocks.stopRemovalRuns.mockResolvedValue({
        ok: true,
        runs: [
          { runId: RUN_1, orgId: ORG, softwareName: 'Example App', cancelled: 3, stopped: true },
          { runId: RUN_2, orgId: ORG, softwareName: 'Example App', cancelled: 0, stopped: false },
        ],
      });
      const res = await post(app, '/removals/stop', { runIds: [RUN_1, RUN_2] });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ runs: [
        { runId: RUN_1, cancelled: 3, stopped: true },
        { runId: RUN_2, cancelled: 0, stopped: false },
      ] });
      expect(mocks.writeRouteAudit.mock.calls.map((call) => [call[1].action, call[1].resourceId, call[1].details])).toEqual([
        ['software_inventory.remove.stop', RUN_1, { runId: RUN_1, softwareName: 'Example App', cancelled: 3, stopped: true }],
        ['software_inventory.remove.stop', RUN_2, { runId: RUN_2, softwareName: 'Example App', cancelled: 0, stopped: false }],
      ]);
    });

    it('GET /removals takes devices.read and returns the runs for the title', async () => {
      mocks.listRemovalRuns.mockResolvedValue([{ id: RUN_1 }]);
      const ok = await app.request(`/software-inventory/removals?orgId=${ORG}&name=Example%20App&vendor=Example`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ data: [{ id: RUN_1 }] });
      expect(mocks.listRemovalRuns).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, title: { name: 'Example App', vendor: 'Example' } }));
      const denied = await app.request(`/software-inventory/removals?name=x`, { headers: { 'x-deny': 'devices.read' } });
      expect(denied.status).toBe(403);
    });
  });
});

describe('POST /removals/summary (#8959 W3b)', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/software-inventory', softwareInventoryRemovalRoutes);
  });

  it('takes devices.read, no MFA, and returns the summary per title for the caller\'s sites', async () => {
    const summary = { key: { activeRunIds: [RUN_1], counts: { queued: 2 }, keepRemoving: false, recentFailures: 0 } };
    mocks.summarizeRemovals.mockResolvedValue(summary);
    const titles = [{ name: 'Example App', vendor: 'Example' }, { name: 'Other App' }];
    const res = await post(app, '/removals/summary', { orgId: ORG, titles }, { 'x-no-mfa': 'true', 'x-sites': 'site-1' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: summary, keepRemovingAllowed: true });
    expect(mocks.summarizeRemovals).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG, titles, allowedSiteIds: ['site-1'],
    }));
    const denied = await post(app, '/removals/summary', { titles }, { 'x-deny': 'devices.read' });
    expect(denied.status).toBe(403);
  });

  it('says whether the caller may change keep removing: not when limited to sites or to exact devices', async () => {
    mocks.summarizeRemovals.mockResolvedValue({});
    const titles = [{ name: 'Example App' }];
    const open = await post(app, '/removals/summary', { orgId: ORG, titles });
    expect(await open.json()).toMatchObject({ keepRemovingAllowed: true });
    const sites = await post(app, '/removals/summary', { orgId: ORG, titles }, { 'x-auth-sites': 'site-1', 'x-sites': 'site-1' });
    expect(await sites.json()).toMatchObject({ keepRemovingAllowed: false });
    const devices = await post(app, '/removals/summary', { orgId: ORG, titles }, { 'x-auth-devices': DEVICE_1 });
    expect(await devices.json()).toMatchObject({ keepRemovingAllowed: false });
  });

  it('an organization the caller cannot reach is 403', async () => {
    const res = await post(app, '/removals/summary', { orgId: OTHER_ORG, titles: [{ name: 'Example App' }] });
    expect(res.status).toBe(403);
    expect(mocks.summarizeRemovals).not.toHaveBeenCalled();
  });

  it('takes 1 to 200 titles', async () => {
    mocks.summarizeRemovals.mockResolvedValue({});
    const many = Array.from({ length: 201 }, (_, i) => ({ name: `App ${i}` }));
    expect((await post(app, '/removals/summary', { titles: many })).status).toBe(400);
    expect((await post(app, '/removals/summary', { titles: [] })).status).toBe(400);
    expect((await post(app, '/removals/summary', { titles: many.slice(0, 200) })).status).toBe(200);
  });
});

describe('mount order', () => {
  it('index.ts mounts the removal routes before softwareInventoryRoutes under /software-inventory', () => {
    const index = readFileSync(resolve(import.meta.dirname, '../index.ts'), 'utf8');
    const removal = index.indexOf("api.route('/software-inventory', softwareInventoryRemovalRoutes);");
    const inventory = index.indexOf("api.route('/software-inventory', softwareInventoryRoutes);");
    expect(removal).toBeGreaterThan(-1);
    expect(inventory).toBeGreaterThan(removal);
  });
});
