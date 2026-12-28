import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
  },
}));

vi.mock('../../db/schema', () => ({
  deviceCommands: { id: 'id', deviceId: 'deviceId', type: 'type', status: 'status' },
  devices: { id: 'id' },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: 'org-123',
      partnerId: null,
      accessibleOrgIds: ['org-123'],
      canAccessOrg: (orgId: string) => orgId === 'org-123',
      token: { mfa: true },
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(
    (resource: string, action: string) => async (c: any, next: any) => {
      if (c.req.header('x-deny-devices-execute') === 'true' && resource === 'devices' && action === 'execute') {
        return c.json({ error: 'Permission denied' }, 403);
      }
      // Production `requirePermission` ALWAYS populates `permissions`; the
      // canAccessDeviceSite helper fails closed when it is absent (T10), so the
      // mock must mirror that — set an unrestricted context by default, and add
      // a site restriction only when the test asks for one.
      c.set('permissions', {
        permissions: [{ resource, action }],
        partnerId: null,
        orgId: 'org-123',
        roleId: 'role-123',
        scope: 'organization',
        ...(c.req.header('x-site-restricted') === 'true'
          ? { allowedSiteIds: ['site-allowed'] }
          : {}),
      });
      return next();
    }
  ),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (c.req.header('x-deny-mfa') === 'true') {
      return c.json({ error: 'MFA required' }, 403);
    }
    return next();
  }),
}));

vi.mock('./helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers')>()),
  getDeviceWithOrgCheck: vi.fn(),
}));

const queueCommandForExecutionMock = vi.fn();
const perUserOnlyMock = vi.fn();

vi.mock('../../services/softwareInventoryScope', () => ({
  isPerUserSoftwareOnly: (...args: unknown[]) => perUserOnlyMock(...args),
  PER_USER_SOFTWARE_CODE: 'SOFTWARE_PER_USER_INSTALL',
  PER_USER_SOFTWARE_MESSAGE: 'per-user',
}));

vi.mock('../../services/commandQueue', () => ({
  CommandTypes: {
    SOFTWARE_UPDATE: 'software_update',
    SOFTWARE_UNINSTALL: 'software_uninstall',
  },
  queueCommandForExecution: (...args: unknown[]) => queueCommandForExecutionMock(...args),
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../../services/commandAudit', () => ({
  commandAuditDetails: vi.fn((id: string, type: string) => ({ commandId: id, commandType: type })),
}));

const { loadHeldMock } = vi.hoisted(() => ({ loadHeldMock: vi.fn() }));
vi.mock('../../services/patchHolds/resolver', async () => {
  const match = await vi.importActual<typeof import('../../services/patchHolds/match')>('../../services/patchHolds/match');
  return { ...match, loadHeldVersions: (...a: unknown[]) => loadHeldMock(...a) };
});

import { softwareActionsRoutes } from './softwareActions';
import { PROTECTED_SOFTWARE_TITLE_SAMPLES } from '../../__tests__/protectedSoftwareTitles.fixture';
import { getDeviceWithOrgCheck } from './helpers';
import { writeRouteAudit } from '../../services/auditEvents';
import { TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } from '../../services/tenantWorkEligibility';

describe('device software actions routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    loadHeldMock.mockResolvedValue(new Map());
    queueCommandForExecutionMock.mockReset();
    perUserOnlyMock.mockReset().mockResolvedValue(false);
    app = new Hono();
    app.route('/devices', softwareActionsRoutes);
  });

  describe('POST /devices/:id/software/update: version holds (#14133)', () => {
    const windowsDevice = { id: 'device-1', orgId: 'org-123', siteId: null, hostname: 'host-1', status: 'online', osType: 'windows' };
    function firefoxHeld(...versions: string[]) {
      loadHeldMock.mockResolvedValue(new Map([['winget:mozilla.firefox', versions.map((version) => ({
        provider: 'winget', packageId: 'Mozilla.Firefox', version, origin: 'partner_manual', reasonCode: 'manual', expiresAt: null,
      }))]]));
    }
    function update(body: Record<string, unknown>) {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue(windowsDevice);
      queueCommandForExecutionMock.mockResolvedValue({ command: { id: 'cmd-h', status: 'pending' } });
      return app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('a held pinned version is 409 held_version and nothing is queued', async () => {
      firefoxHeld('125.0');
      const res = await update({ name: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', version: '125.0' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'held_version',
        held: [{ packageId: 'Mozilla.Firefox', version: '125.0', reasonCode: 'manual', expiresAt: null }],
      });
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
      expect(loadHeldMock).toHaveBeenCalledWith('org-123', [{ provider: 'winget', packageId: 'Mozilla.Firefox' }]);
    });

    it('an unpinned update of a package with any held version is 409 (the server cannot pin it)', async () => {
      firefoxHeld('125.0');
      const res = await update({ name: 'Mozilla Firefox', packageId: 'Mozilla.Firefox' });
      expect(res.status).toBe(409);
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    // Security review on #14602: the agent's Windows chain retries an unpinned `winget upgrade --id`
    // after a pinned attempt fails (agent/internal/remote/tools/software_update.go), so a pin to an
    // unheld version can still end on the held one. Any held version refuses the update.
    it('a pin to a version that is not held is still 409 while another version is held', async () => {
      firefoxHeld('125.0');
      const res = await update({ name: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', version: '126.0' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'held_version',
        held: [{ packageId: 'Mozilla.Firefox', version: '125.0' }],
      });
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('a pin to an unheld version with every held version confirmed is queued and audited', async () => {
      firefoxHeld('125.0');
      const res = await update({
        name: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', version: '126.0', confirmHeld: [{ version: '125.0' }],
      });
      expect(res.status).toBe(200);
      expect(queueCommandForExecutionMock).toHaveBeenCalledTimes(1);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'device.software.update.held_override',
        details: expect.objectContaining({ packageId: 'Mozilla.Firefox', versions: ['125.0'] }),
      }));
    });

    it('confirming only some held versions is still 409', async () => {
      firefoxHeld('125.0', '127.0');
      const res = await update({
        name: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', version: '125.0', confirmHeld: [{ version: '125.0' }],
      });
      expect(res.status).toBe(409);
      expect((await res.json()).held).toEqual([expect.objectContaining({ version: '127.0' })]);
    });

    it('a package with no held version is queued unchanged, pinned or not', async () => {
      const res = await update({ name: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', version: '126.0' });
      expect(res.status).toBe(200);
      expect(writeRouteAudit).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'device.software.update.held_override',
      }));
    });

    it('with confirmHeld the update is queued and the override audited', async () => {
      firefoxHeld('125.0');
      const res = await update({
        name: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', version: '125.0', confirmHeld: [{ version: '125.0' }],
      });
      expect(res.status).toBe(200);
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        'device-1', 'software_update',
        { name: 'Mozilla Firefox', version: '125.0', packageId: 'Mozilla.Firefox', source: 'device_software_tab' },
        expect.anything(),
      );
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'device.software.update.held_override',
        details: expect.objectContaining({ commandId: 'cmd-h', packageId: 'Mozilla.Firefox', versions: ['125.0'] }),
      }));
    });

    it('an update without a package id reads no holds', async () => {
      const res = await update({ name: 'Mozilla Firefox' });
      expect(res.status).toBe(200);
      expect(loadHeldMock).not.toHaveBeenCalled();
    });

    it('a malformed confirmHeld version is 400', async () => {
      const res = await update({ name: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', confirmHeld: [{ version: '-x' }] });
      expect(res.status).toBe(400);
    });

    it('the uninstall route does not accept confirmHeld', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue(windowsDevice);
      const res = await app.request('/devices/device-1/software/uninstall', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Mozilla Firefox', confirmHeld: [{ version: '125.0' }] }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe('POST /devices/:id/software/update', () => {
    it('queues a software_update command for a valid device + payload', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'online',
      });
      queueCommandForExecutionMock.mockResolvedValue({
        command: { id: 'cmd-1', status: 'sent' },
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Google Chrome' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        success: true,
        commandId: 'cmd-1',
        commandStatus: 'sent',
        action: 'update',
        name: 'Google Chrome',
      });
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        'device-1',
        'software_update',
        { name: 'Google Chrome', source: 'device_software_tab' },
        expect.objectContaining({ userId: 'user-123' })
      );
    });

    it('passes version through to the agent payload on a Windows device', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'online',
        osType: 'windows',
      });
      queueCommandForExecutionMock.mockResolvedValue({
        command: { id: 'cmd-2', status: 'pending' },
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Google Chrome', version: '125.0.6422.142' }),
      });

      expect(res.status).toBe(200);
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        'device-1',
        'software_update',
        { name: 'Google Chrome', version: '125.0.6422.142', source: 'device_software_tab' },
        expect.objectContaining({ userId: 'user-123' })
      );
    });

    it('passes a winget packageId through to the agent payload on Windows', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'online',
        osType: 'windows',
      });
      queueCommandForExecutionMock.mockResolvedValue({
        command: { id: 'cmd-pkg', status: 'pending' },
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Mozilla Firefox', packageId: 'Mozilla.Firefox' }),
      });

      expect(res.status).toBe(200);
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        'device-1',
        'software_update',
        { name: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', source: 'device_software_tab' },
        expect.objectContaining({ userId: 'user-123' })
      );
    });

    it('does not forward packageId on a non-Windows device', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'online',
        osType: 'macos',
      });
      queueCommandForExecutionMock.mockResolvedValue({
        command: { id: 'cmd-pkg2', status: 'sent' },
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Mozilla Firefox', packageId: 'Mozilla.Firefox' }),
      });

      expect(res.status).toBe(200);
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        'device-1',
        'software_update',
        { name: 'Mozilla Firefox', source: 'device_software_tab' },
        expect.objectContaining({ userId: 'user-123' })
      );
    });

    it('rejects a malformed packageId before queueing', async () => {
      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Firefox', packageId: 'Mozilla.Firefox;rm -rf /' }),
      });

      expect(res.status).toBe(400);
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it.each(['macos', 'linux'])(
      'rejects a version pin with 422 on a %s device (agent ignores it)',
      async (osType) => {
        (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
          id: 'device-1',
          orgId: 'org-123',
          siteId: null,
          hostname: 'host-1',
          status: 'online',
          osType,
        });

        const res = await app.request('/devices/device-1/software/update', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Google Chrome', version: '125.0.6422.142' }),
        });

        expect(res.status).toBe(422);
        const body = await res.json();
        expect(body.error).toContain(osType);
        expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
      }
    );

    it('allows a version-less update on a non-Windows device', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'online',
        osType: 'macos',
      });
      queueCommandForExecutionMock.mockResolvedValue({
        command: { id: 'cmd-3', status: 'sent' },
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Google Chrome' }),
      });

      expect(res.status).toBe(200);
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        'device-1',
        'software_update',
        { name: 'Google Chrome', source: 'device_software_tab' },
        expect.objectContaining({ userId: 'user-123' })
      );
    });

    it('returns 404 when the device cannot be found by org', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      const res = await app.request('/devices/missing/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Slack' }),
      });

      expect(res.status).toBe(404);
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('returns 400 for decommissioned devices', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'decommissioned',
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Slack' }),
      });

      expect(res.status).toBe(400);
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('rejects payload with shell metacharacters in name', async () => {
      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Chrome;rm -rf /' }),
      });

      expect(res.status).toBe(400);
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('rejects payload with leading dash in name', async () => {
      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '-rf /' }),
      });

      expect(res.status).toBe(400);
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('returns 403 when MFA gate denies the request', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'online',
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-deny-mfa': 'true' },
        body: JSON.stringify({ name: 'Chrome' }),
      });

      expect(res.status).toBe(403);
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('returns 503 when the command could not be queued', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'online',
      });
      queueCommandForExecutionMock.mockResolvedValue({
        error: 'Device is offline, cannot execute command',
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Chrome' }),
      });

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toContain('offline');
    });

    it('returns 403 when permission check denies devices.execute', async () => {
      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-deny-devices-execute': 'true' },
        body: JSON.stringify({ name: 'Chrome' }),
      });

      expect(res.status).toBe(403);
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it("answers 409 TENANT_INACTIVE when the device's organization or partner is not active", async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'online',
      });
      queueCommandForExecutionMock.mockResolvedValue({
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        refusal: 'tenant_inactive',
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Chrome' }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('keeps answering 503 with the refusal text for a device waiting to be assigned', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'online',
      });
      queueCommandForExecutionMock.mockResolvedValue({
        error: 'This device is waiting to be assigned to an organization and can only receive removal commands',
        refusal: 'device_pending_assignment',
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Chrome' }),
      });

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: 'This device is waiting to be assigned to an organization and can only receive removal commands',
      });
    });

    it('keeps answering 403 for a caller without devices.execute when the tenant is not active', async () => {
      queueCommandForExecutionMock.mockResolvedValue({
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        refusal: 'tenant_inactive',
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-deny-devices-execute': 'true' },
        body: JSON.stringify({ name: 'Chrome' }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Permission denied' });
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('keeps answering 404 for a device outside the caller\'s organizations when the tenant is not active', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue(null);
      queueCommandForExecutionMock.mockResolvedValue({
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        refusal: 'tenant_inactive',
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Chrome' }),
      });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Device not found' });
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('keeps answering 403 for a device on a site the caller cannot access when the tenant is not active', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: 'site-other',
        hostname: 'host-1',
        status: 'online',
      });
      queueCommandForExecutionMock.mockResolvedValue({
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        refusal: 'tenant_inactive',
      });

      const res = await app.request('/devices/device-1/software/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-site-restricted': 'true' },
        body: JSON.stringify({ name: 'Chrome' }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Access to this site denied' });
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });
  });

  // #15396: the version of an update is the target, not the installed one.
  it.each([
    ['update', undefined],
    ['uninstall', '6.1'],
  ])('%s of a program installed for one user only is 409 and queues nothing', async (action, judgedVersion) => {
    (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'device-1', orgId: 'org-123', siteId: null, hostname: 'host-1', status: 'online', osType: 'windows',
    });
    perUserOnlyMock.mockResolvedValue(true);
    const res = await app.request(`/devices/device-1/software/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Zoom', version: '6.1' }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'SOFTWARE_PER_USER_INSTALL' });
    expect(perUserOnlyMock.mock.calls[0]!.slice(0, 3)).toEqual(['device-1', 'Zoom', ...(judgedVersion ? [judgedVersion] : [])]);
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  describe('POST /devices/:id/software/uninstall', () => {
    it('the one-device uninstall of Breeze Agent is 400 SOFTWARE_REMOVAL_PROTECTED_TITLE', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1', orgId: 'org-123', siteId: null, hostname: 'host-1', status: 'online',
      });

      for (const name of PROTECTED_SOFTWARE_TITLE_SAMPLES) {
        const res = await app.request('/devices/device-1/software/uninstall', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name }),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'SOFTWARE_REMOVAL_PROTECTED_TITLE' });
      }
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('queues a software_uninstall command for a valid device + payload', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'online',
      });
      queueCommandForExecutionMock.mockResolvedValue({
        command: { id: 'cmd-3', status: 'sent' },
      });

      const res = await app.request('/devices/device-1/software/uninstall', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Slack' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        success: true,
        commandId: 'cmd-3',
        action: 'uninstall',
        name: 'Slack',
      });
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        'device-1',
        'software_uninstall',
        { name: 'Slack', source: 'device_software_tab' },
        expect.objectContaining({ userId: 'user-123' })
      );
    });

    it('returns 403 when site permission denies the device', async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: 'site-other',
        hostname: 'host-1',
        status: 'online',
      });

      const res = await app.request('/devices/device-1/software/uninstall', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-site-restricted': 'true' },
        body: JSON.stringify({ name: 'Slack' }),
      });

      expect(res.status).toBe(403);
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it("answers 409 TENANT_INACTIVE when the device's organization or partner is not active", async () => {
      (getDeviceWithOrgCheck as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'device-1',
        orgId: 'org-123',
        siteId: null,
        hostname: 'host-1',
        status: 'online',
      });
      queueCommandForExecutionMock.mockResolvedValue({
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        refusal: 'tenant_inactive',
      });

      const res = await app.request('/devices/device-1/software/uninstall', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Slack' }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });
  });
});
