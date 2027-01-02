import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RECORD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', { user: { id: USER_ID, email: 't@example.com' }, scope: 'organization', orgId: ORG_ID, partnerId: null });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    const granted = (c.req.header('x-test-perms') ?? 'devices:read,devices:execute').split(',');
    if (!granted.includes(`${resource}:${action}`)) return c.json({ error: 'Forbidden' }, 403);
    return next();
  }),
  // Without the header the caller has not satisfied MFA.
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (c.req.header('x-test-mfa') !== 'ok') return c.json({ error: 'MFA required' }, 403);
    return next();
  }),
}));

vi.mock('./helpers', () => ({
  SITE_ACCESS_DENIED: Symbol.for('site-access-denied'),
  getDeviceWithOrgAndSiteCheck: vi.fn(),
}));

vi.mock('../../services/patchOutcomes/brokenInstalls', () => ({
  listBrokenInstallsForDevice: vi.fn(),
  loadBrokenInstallForDevice: vi.fn(),
  dismissBrokenInstall: vi.fn(),
  findUnfinishedAppCommand: vi.fn(),
}));

vi.mock('../../services/patchOutcomes/alerts', () => ({
  resolveAppMissingAlert: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../db', () => ({
  runAfterDbContextCommit: vi.fn(),
}));

vi.mock('../../services/commandQueue', () => ({
  queueCommandForExecution: vi.fn(),
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

const { loadHeldMock } = vi.hoisted(() => ({ loadHeldMock: vi.fn() }));
vi.mock('../../services/patchHolds/resolver', async () => {
  const match = await vi.importActual<typeof import('../../services/patchHolds/match')>('../../services/patchHolds/match');
  return { ...match, loadHeldVersions: (...a: unknown[]) => loadHeldMock(...a) };
});

vi.mock('@breeze/shared', async (importOriginal) => {
  const original = await importOriginal<typeof import('@breeze/shared')>();
  return { ...original, agentSupportsPatchOutcomes: (v: string | null | undefined) => v === '9.9.9' };
});

import { brokenInstallsRoutes } from './brokenInstalls';
import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from './helpers';
import {
  dismissBrokenInstall,
  findUnfinishedAppCommand,
  listBrokenInstallsForDevice,
  loadBrokenInstallForDevice,
} from '../../services/patchOutcomes/brokenInstalls';
import { resolveAppMissingAlert } from '../../services/patchOutcomes/alerts';
import { queueCommandForExecution } from '../../services/commandQueue';
import { writeRouteAudit } from '../../services/auditEvents';
import { runAfterDbContextCommit } from '../../db';

const device = { id: DEVICE_ID, orgId: ORG_ID, siteId: 'site-1', hostname: 'pc-1', agentVersion: '9.9.9', status: 'online' };
const record = {
  id: RECORD_ID, orgId: ORG_ID, deviceId: DEVICE_ID, source: 'winget', packageId: 'Zoom.Zoom', status: 'open',
  fromVersion: '6.3.9', failedVersion: '6.4.1',
};

const app = new Hono().route('/devices', brokenInstallsRoutes);

function post(path: string, body?: unknown, headers: Record<string, string> = { 'x-test-mfa': 'ok' }) {
  return app.request(`/devices/${DEVICE_ID}/broken-installs/${RECORD_ID}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('broken-install routes (#14129 W2a Task 9)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadHeldMock.mockResolvedValue(new Map());
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(device as never);
    vi.mocked(loadBrokenInstallForDevice).mockResolvedValue(record as never);
    vi.mocked(listBrokenInstallsForDevice).mockResolvedValue([record] as never);
    vi.mocked(dismissBrokenInstall).mockResolvedValue(true);
    vi.mocked(findUnfinishedAppCommand).mockResolvedValue(null);
    vi.mocked(queueCommandForExecution).mockResolvedValue({ command: { id: 'cmd-1', status: 'pending' } } as never);
  });

  it.each([
    ['repair', { target: 'latest' }, { error: 'Device is decommissioned, cannot execute command', refusal: 'device_decommissioned' }, 'device_decommissioned'],
    ['recheck', undefined, { error: 'Device not found', refusal: 'device_not_found' }, 'device_not_found'],
    ['repair', { target: 'latest' }, { error: 'refused' }, 'not_queued'],
    ['recheck', undefined, {}, 'not_queued'],
    // Written, but cancelled before delivery: the row exists and never runs.
    ['repair', { target: 'latest' }, { command: { id: 'cmd-1', status: 'cancelled' }, error: 'Command was cancelled', refusal: 'cancelled' }, 'cancelled'],
    ['recheck', undefined, { command: { id: 'cmd-1', status: 'cancelled' }, error: 'Command was cancelled', refusal: 'cancelled' }, 'cancelled'],
  ] as const)('a %s that was not queued says so with a code, so it is not read as "may have run"', async (action, body, queued, code) => {
    vi.mocked(queueCommandForExecution).mockResolvedValue(queued as never);
    const res = await post(action, body);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: expect.any(String), code });
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it.each([
    ['repair', { target: 'previous' }],
    ['recheck', undefined],
  ] as const)('a %s is refused while an earlier one of the app has not finished on the device', async (action, body) => {
    vi.mocked(findUnfinishedAppCommand).mockResolvedValue('cmd-0');
    const res = await post(action, body);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'already_queued', commandId: 'cmd-0', error: expect.any(String) });
    expect(findUnfinishedAppCommand).toHaveBeenCalledWith(DEVICE_ID, { provider: 'winget', packageId: 'Zoom.Zoom' }, action);
    expect(queueCommandForExecution).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('dismiss is not refused by a command under way', async () => {
    vi.mocked(findUnfinishedAppCommand).mockResolvedValue('cmd-0');
    expect((await post('dismiss')).status).toBe(200);
  });

  it('lists the device\'s records under devices:read', async () => {
    const res = await app.request(`/devices/${DEVICE_ID}/broken-installs`, { headers: { 'x-test-perms': 'devices:read' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: [{ id: RECORD_ID, packageId: 'Zoom.Zoom' }] });
    expect(listBrokenInstallsForDevice).toHaveBeenCalledWith(DEVICE_ID);
  });

  // #14618 item 3: the banner names the app, not only its package id.
  it('returns the name the record kept from when it opened, and null when it has none', async () => {
    vi.mocked(listBrokenInstallsForDevice).mockResolvedValue([
      { ...record, displayName: 'Zoom' },
      { ...record, id: 'r2', packageId: 'Acme.Tool', displayName: null },
    ] as never);
    const res = await app.request(`/devices/${DEVICE_ID}/broken-installs`, { headers: { 'x-test-perms': 'devices:read' } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<Record<string, unknown>> };
    expect(body.data.map((r) => [r.packageId, r.displayName])).toEqual([['Zoom.Zoom', 'Zoom'], ['Acme.Tool', null]]);
  });

  it.each(['repair', 'recheck', 'dismiss'])('%s needs devices:execute', async (action) => {
    const res = await post(action, action === 'repair' ? { target: 'latest' } : undefined, {
      'x-test-mfa': 'ok', 'x-test-perms': 'devices:read',
    });
    expect(res.status).toBe(403);
    expect(queueCommandForExecution).not.toHaveBeenCalled();
    expect(dismissBrokenInstall).not.toHaveBeenCalled();
  });

  it.each(['repair', 'recheck'])('%s refuses without MFA and queues nothing', async (action) => {
    const res = await post(action, action === 'repair' ? { target: 'latest' } : undefined, {});
    expect(res.status).toBe(403);
    expect(queueCommandForExecution).not.toHaveBeenCalled();
  });

  it('repair previous queues repair_package for the authorized device with the version it had', async () => {
    const res = await post('repair', { target: 'previous' });
    expect(res.status).toBe(200);
    expect(queueCommandForExecution).toHaveBeenCalledWith(DEVICE_ID, 'repair_package', {
      outcomeVerification: 1, provider: 'winget', packageId: 'Zoom.Zoom', version: '6.3.9',
    }, expect.objectContaining({ userId: USER_ID }));
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'device.patch.repair.queue', orgId: ORG_ID, resourceId: DEVICE_ID,
      details: expect.objectContaining({ brokenInstallId: RECORD_ID, target: 'previous', commandId: 'cmd-1' }),
    }));
  });

  it('repair latest omits the version', async () => {
    const res = await post('repair', { target: 'latest' });
    expect(res.status).toBe(200);
    expect(vi.mocked(queueCommandForExecution).mock.calls[0]![2]).toEqual({
      outcomeVerification: 1, provider: 'winget', packageId: 'Zoom.Zoom',
    });
  });

  // #14133 (security review on #14602): the repair carries the package's held versions, which the
  // agent's RepairPackage checks before it installs; "latest" would otherwise install a held release.
  it('repair carries every held version of the package so the agent skips a held one', async () => {
    loadHeldMock.mockResolvedValue(new Map([['winget:zoom.zoom', [
      { provider: 'winget', packageId: 'Zoom.Zoom', version: '6.4.1', origin: 'partner_auto', reasonCode: 'removes_app', expiresAt: null },
    ]]]));
    const res = await post('repair', { target: 'latest' });
    expect(res.status).toBe(200);
    expect(vi.mocked(queueCommandForExecution).mock.calls[0]![2]).toEqual({
      outcomeVerification: 1, provider: 'winget', packageId: 'Zoom.Zoom', heldVersions: ['6.4.1'],
    });
    expect(loadHeldMock).toHaveBeenCalledWith(ORG_ID, [{ provider: 'winget', packageId: 'Zoom.Zoom' }]);
  });

  it('repair previous is 409 when the version before the update is unknown', async () => {
    vi.mocked(loadBrokenInstallForDevice).mockResolvedValue({ ...record, fromVersion: null } as never);
    const res = await post('repair', { target: 'previous' });
    expect(res.status).toBe(409);
    expect(queueCommandForExecution).not.toHaveBeenCalled();
  });

  it('repair and re-check refuse a record that is no longer open', async () => {
    vi.mocked(loadBrokenInstallForDevice).mockResolvedValue({ ...record, status: 'recovered' } as never);
    expect((await post('repair', { target: 'latest' })).status).toBe(409);
    expect((await post('recheck')).status).toBe(409);
    expect(queueCommandForExecution).not.toHaveBeenCalled();
  });

  it('recheck queues verify_packages for that package on the authorized device, audited', async () => {
    const res = await post('recheck');
    expect(res.status).toBe(200);
    expect(queueCommandForExecution).toHaveBeenCalledWith(DEVICE_ID, 'verify_packages', {
      outcomeVerification: 1, packages: [{ provider: 'winget', packageId: 'Zoom.Zoom' }],
    }, expect.objectContaining({ userId: USER_ID }));
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'device.patch.recheck.queue', details: expect.objectContaining({ brokenInstallId: RECORD_ID }),
    }));
  });

  it.each(['repair', 'recheck'])('%s is 409 agent_too_old on an agent that cannot verify', async (action) => {
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue({ ...device, agentVersion: '0.1.0' } as never);
    const res = await post(action, action === 'repair' ? { target: 'latest' } : undefined);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'agent_too_old' });
    expect(queueCommandForExecution).not.toHaveBeenCalled();
  });

  it('dismiss closes the record for the authorized device, resolves its alert and audits; no MFA needed', async () => {
    const res = await post('dismiss', undefined, {});
    expect(res.status).toBe(200);
    expect(dismissBrokenInstall).toHaveBeenCalledWith(RECORD_ID, DEVICE_ID, USER_ID);
    // Resolved only once the dismiss has committed: a rolled-back dismiss keeps its alert.
    expect(resolveAppMissingAlert).not.toHaveBeenCalled();
    const [, work] = vi.mocked(runAfterDbContextCommit).mock.calls[0]!;
    await work();
    expect(resolveAppMissingAlert).toHaveBeenCalledWith({ recordId: RECORD_ID, note: expect.any(String) });
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'device.patch.broken_install.dismiss',
    }));
  });

  it('dismiss of a record already closed is 409 and resolves nothing', async () => {
    vi.mocked(dismissBrokenInstall).mockResolvedValue(false);
    const res = await post('dismiss');
    expect(res.status).toBe(409);
    expect(runAfterDbContextCommit).not.toHaveBeenCalled();
  });

  it.each(['repair', 'recheck', 'dismiss'])('%s of a record on another device is 404 and does nothing', async (action) => {
    vi.mocked(loadBrokenInstallForDevice).mockResolvedValue(null);
    const res = await post(action, action === 'repair' ? { target: 'latest' } : undefined);
    expect(res.status).toBe(404);
    expect(loadBrokenInstallForDevice).toHaveBeenCalledWith(RECORD_ID, DEVICE_ID);
    expect(queueCommandForExecution).not.toHaveBeenCalled();
    expect(dismissBrokenInstall).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it.each(['repair', 'recheck', 'dismiss'])('%s on a device in another org is 404 and never loads the record', async (action) => {
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(null);
    const res = await post(action, action === 'repair' ? { target: 'latest' } : undefined);
    expect(res.status).toBe(404);
    expect(loadBrokenInstallForDevice).not.toHaveBeenCalled();
  });

  it('a device on a site the caller cannot reach is 403', async () => {
    vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SITE_ACCESS_DENIED as never);
    expect((await post('recheck')).status).toBe(403);
    const list = await app.request(`/devices/${DEVICE_ID}/broken-installs`);
    expect(list.status).toBe(403);
    expect(listBrokenInstallsForDevice).not.toHaveBeenCalled();
  });

  it('rejects a record id that is not a uuid before any lookup', async () => {
    const res = await app.request(`/devices/${DEVICE_ID}/broken-installs/not-a-uuid/dismiss`, { method: 'POST' });
    expect(res.status).toBe(400);
    expect(getDeviceWithOrgAndSiteCheck).not.toHaveBeenCalled();
  });
});
