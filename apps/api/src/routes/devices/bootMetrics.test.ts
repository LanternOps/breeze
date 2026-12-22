import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
  },
}));

vi.mock('../../db/schema', () => ({
  deviceBootMetrics: {
    deviceId: 'device_id',
    bootTimestamp: 'boot_timestamp',
  },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123' },
      scope: 'organization',
      orgId: 'org-123',
      canAccessOrg: () => true,
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (c.req.header('x-deny-devices-execute') === 'true' && resource === 'devices' && action === 'execute') {
      return c.json({ error: 'Permission denied' }, 403);
    }
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('./helpers', () => ({
  getDeviceWithOrgAndSiteCheck: vi.fn(),
  SITE_ACCESS_DENIED: Symbol('SITE_ACCESS_DENIED'),
}));

vi.mock('../../services/commandQueue', () => ({
  executeCommand: vi.fn(),
}));

vi.mock('../../services/aiRemoteToolsPolicy', () => ({
  REMOTE_TOOLS_DISABLED_BY_POLICY: 'REMOTE_TOOLS_DISABLED_BY_POLICY',
  checkDeviceRemoteToolsPolicy: vi.fn(async () => ({ allowed: true })),
}));

import { db } from '../../db';
import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from './helpers';
import { bootMetricsRoutes } from './bootMetrics';
import { executeCommand } from '../../services/commandQueue';
import { checkDeviceRemoteToolsPolicy } from '../../services/aiRemoteToolsPolicy';
import { TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } from '../../services/tenantWorkEligibility';

describe('boot metrics routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/devices', bootMetricsRoutes);
  });

  it('returns startup items with normalized itemId values', async () => {
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue({
      id: 'device-1',
      status: 'online',
      orgId: 'org-123',
    } as never);

    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              bootTimestamp: new Date('2026-02-21T10:00:00.000Z'),
              startupItems: [{
                name: 'Updater',
                type: 'service',
                path: '/usr/bin/updater',
                enabled: true,
                cpuTimeMs: 0,
                diskIoBytes: 0,
                impactScore: 0,
              }],
              startupItemCount: 1,
            }]),
          }),
        }),
      }),
    } as never);

    const res = await app.request('/devices/device-1/startup-items', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.totalItems).toBe(1);
    expect(body.items[0].itemId).toBe('service|/usr/bin/updater');
  });

  it('returns 409 when startup-item selector is ambiguous', async () => {
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue({
      id: 'device-1',
      status: 'online',
      orgId: 'org-123',
    } as never);

    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              bootTimestamp: new Date('2026-02-21T10:00:00.000Z'),
              startupItems: [
                {
                  name: 'Updater',
                  type: 'service',
                  path: '/usr/bin/updater',
                  enabled: true,
                  cpuTimeMs: 0,
                  diskIoBytes: 0,
                  impactScore: 0,
                },
                {
                  name: 'Updater',
                  type: 'run_key',
                  path: 'HKCU:Updater',
                  enabled: true,
                  cpuTimeMs: 0,
                  diskIoBytes: 0,
                  impactScore: 0,
                },
              ],
              startupItemCount: 2,
            }]),
          }),
        }),
      }),
    } as never);

    const res = await app.request('/devices/device-1/startup-items/Updater/disable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'test' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('ambiguous');
    expect(body.candidates).toHaveLength(2);
  });

  it('denies startup-item reads when site scope excludes the device', async () => {
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SITE_ACCESS_DENIED as never);

    const res = await app.request('/devices/device-1/startup-items', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  // Startup-item actions are the same class as /system-tools and
  // honour the per-device remote-tools policy like it does.
  it.each(['disable', 'enable'])('refuses startup-item %s when the remote-tools policy is off, before any dispatch', async (action) => {
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue({ id: 'device-1', status: 'online', orgId: 'org-123' } as never);
    vi.mocked(checkDeviceRemoteToolsPolicy).mockResolvedValueOnce({ allowed: false, reason: 'Remote tools is disabled by policy "Locked"' });

    const res = await app.request(`/devices/device-1/startup-items/Updater/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'test' }),
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('REMOTE_TOOLS_DISABLED_BY_POLICY');
    expect(body.error).toContain('Locked');
    expect(checkDeviceRemoteToolsPolicy).toHaveBeenCalledWith('device-1');
    expect(db.select).not.toHaveBeenCalled();
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('does not consult the policy before the tenant check (another tenant\'s device reads as not found)', async () => {
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(null as never);
    const res = await app.request('/devices/device-1/startup-items/Updater/disable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'test' }),
    });
    expect(res.status).toBe(404);
    expect(checkDeviceRemoteToolsPolicy).not.toHaveBeenCalled();
  });

  const tenantInactiveResult = {
    status: 'failed',
    error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
    refusal: 'tenant_inactive',
    provenance: 'no_row',
  };

  const mockLatestBootWithUpdater = () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              bootTimestamp: new Date('2026-02-21T10:00:00.000Z'),
              startupItems: [{
                name: 'Updater',
                type: 'service',
                path: '/usr/bin/updater',
                enabled: true,
                cpuTimeMs: 0,
                diskIoBytes: 0,
                impactScore: 0,
              }],
              startupItemCount: 1,
            }]),
          }),
        }),
      }),
    } as never);
  };

  describe('POST /devices/:id/collect-boot-metrics', () => {
    const post = (headers: Record<string, string> = {}) =>
      app.request('/devices/device-1/collect-boot-metrics', {
        method: 'POST',
        headers: { Authorization: 'Bearer token', ...headers },
      });

    it("answers 409 TENANT_INACTIVE when the device's organization or partner is not active", async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue({ id: 'device-1', status: 'online', orgId: 'org-123' } as never);
      vi.mocked(executeCommand).mockResolvedValue(tenantInactiveResult as never);

      const res = await post();

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
    });

    it('keeps answering 200 with the failed result for a device waiting to be assigned', async () => {
      const parked = {
        status: 'failed',
        error: 'This device is waiting to be assigned to an organization and can only receive removal commands',
        provenance: 'no_row',
      };
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue({ id: 'device-1', status: 'online', orgId: 'org-123' } as never);
      vi.mocked(executeCommand).mockResolvedValue(parked as never);

      const res = await post();

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(parked);
    });

    it('keeps answering 403 for a caller without devices.execute when the tenant is not active', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue({ id: 'device-1', status: 'online', orgId: 'org-123' } as never);
      vi.mocked(executeCommand).mockResolvedValue(tenantInactiveResult as never);

      const res = await post({ 'x-deny-devices-execute': 'true' });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Permission denied' });
      expect(executeCommand).not.toHaveBeenCalled();
    });

    it('keeps answering 404 for a device outside the caller\'s organizations when the tenant is not active', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(null as never);
      vi.mocked(executeCommand).mockResolvedValue(tenantInactiveResult as never);

      const res = await post();

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Device not found' });
      expect(executeCommand).not.toHaveBeenCalled();
    });

    it('keeps answering 403 for a device on a site the caller cannot access when the tenant is not active', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SITE_ACCESS_DENIED as never);
      vi.mocked(executeCommand).mockResolvedValue(tenantInactiveResult as never);

      const res = await post();

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Access to this site denied' });
      expect(executeCommand).not.toHaveBeenCalled();
    });
  });

  it.each(['disable', 'enable'])(
    "answers 409 TENANT_INACTIVE for startup-item %s when the device's organization or partner is not active",
    async (action) => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue({ id: 'device-1', status: 'online', orgId: 'org-123' } as never);
      mockLatestBootWithUpdater();
      vi.mocked(executeCommand).mockResolvedValue(tenantInactiveResult as never);

      const res = await app.request(`/devices/device-1/startup-items/Updater/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ reason: 'test' }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(executeCommand).toHaveBeenCalledWith(
        'device-1',
        'manage_startup_item',
        expect.objectContaining({ action }),
        expect.anything(),
      );
    },
  );
});
