import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn().mockResolvedValue('tok'),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('@sentry/react-native', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock('./serverConfig', () => ({ getServerUrl: vi.fn().mockResolvedValue('https://example.test') }));
vi.mock('./installationId', () => ({ getOrCreateInstallationId: vi.fn().mockResolvedValue('inst-1') }));

const fetchWithTimeout = vi.fn();
vi.mock('./fetchWithTimeout', () => ({
  fetchWithTimeout: (...a: unknown[]) => fetchWithTimeout(...a),
}));

import * as api from './api';

function answer(body: unknown, status = 200) {
  fetchWithTimeout.mockImplementationOnce(() =>
    Promise.resolve(new Response(JSON.stringify(body), { status }))
  );
}
const urlOf = (call: number) => new URL(String(fetchWithTimeout.mock.calls[call][0]));

const alertRow = (over: Record<string, unknown> = {}) => ({
  id: 'a1', title: 't', message: 'm', severity: 'high', status: 'active', orgId: 'org-1',
  triggeredAt: '2026-08-18T00:00:00Z', ...over,
});

beforeEach(() => fetchWithTimeout.mockReset());

describe('the state of an alert', () => {
  it('a resolved alert is resolved, not acknowledged', async () => {
    answer(alertRow({ status: 'resolved', acknowledgedAt: '2026-08-18T01:00:00Z', resolvedAt: '2026-08-18T02:00:00Z' }));
    const alert = await api.getAlert('a1');
    expect(alert.acknowledged).toBe(false);
    expect(alert.status).toBe('resolved');
    expect(alert.resolvedAt).toBe('2026-08-18T02:00:00Z');
  });

  it('follows the status where an open alert was acknowledged once before', async () => {
    answer(alertRow({ status: 'active', acknowledgedAt: '2026-08-18T01:00:00Z' }));
    expect((await api.getAlert('a1')).acknowledged).toBe(false);
    answer(alertRow({ status: 'acknowledged' }));
    expect((await api.getAlert('a1')).acknowledged).toBe(true);
  });

  it('carries who handled it, the note and whose alert it is', async () => {
    answer(alertRow({
      status: 'resolved', acknowledgedByName: 'Tech One', resolvedByName: 'Tech Two',
      resolutionNote: 'Disk cleaned', orgName: 'Example Org',
    }));
    expect(await api.getAlert('a1')).toMatchObject({
      acknowledgedByName: 'Tech One', resolvedByName: 'Tech Two', resolutionNote: 'Disk cleaned',
      organizationId: 'org-1', organizationName: 'Example Org',
    });
  });

  it('carries who dismissed it', async () => {
    const dismissed = { dismissedAt: '2026-08-18T02:00:00Z', dismissedBy: 'u2', dismissedByName: 'Tech Two' };
    answer(alertRow({ status: 'dismissed', ...dismissed }));
    expect(await api.getAlert('a1')).toMatchObject(dismissed);
  });

  it('keeps the severity word the web shows', async () => {
    answer(alertRow({ severity: 'info' }));
    expect((await api.getAlert('a1')).severity).toBe('info');
  });

  it('prefers the name the device list shows over the hostname', async () => {
    answer(alertRow({ deviceName: 'Front desk', device: { id: 'd1', hostname: 'pc-1' } }));
    expect((await api.getAlert('a1')).deviceName).toBe('Front desk');
    answer({ data: [alertRow({ device: { id: 'd1', hostname: 'pc-1', displayName: 'Front desk' } })] });
    expect((await api.getAlerts())[0].deviceName).toBe('Front desk');
    answer({ data: [alertRow({ device: { id: 'd1', hostname: 'pc-1', displayName: '  ' } })] });
    expect((await api.getAlerts())[0].deviceName).toBe('pc-1');
  });
});

describe('resolveAlert', () => {
  it('sends the note to the resolve route', async () => {
    answer(alertRow({ status: 'resolved' }));
    const alert = await api.resolveAlert('a1', '  Disk cleaned ');
    expect(urlOf(0).pathname).toBe('/api/v1/mobile/alerts/a1/resolve');
    const init = fetchWithTimeout.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ note: 'Disk cleaned' });
    expect(alert.status).toBe('resolved');
  });

  it('sends no note where none was written', async () => {
    answer(alertRow({ status: 'resolved' }));
    await api.resolveAlert('a1', '   ');
    expect(JSON.parse(String((fetchWithTimeout.mock.calls[0][1] as RequestInit).body))).toEqual({});
  });
});

describe('the status of a device', () => {
  it.each(['online', 'offline', 'maintenance', 'quarantined', 'updating', 'pending', 'decommissioned'])(
    'keeps %s', async (status) => {
      answer({ id: 'd1', hostname: 'pc-1', status });
      expect((await api.getDevice('d1')).status).toBe(status);
    });

  it('is unknown, never offline or warning, for a word it does not know', () => {
    expect(api.mapStatus('warning')).toBe('unknown');
    expect(api.mapStatus(undefined)).toBe('unknown');
    expect(api.mapStatus(null)).toBe('unknown');
  });
});

describe('the single device read', () => {
  const nic = (over: Record<string, unknown>) => ({
    interfaceName: 'eth0', ipAddress: '192.0.2.10', ipType: 'ipv4', isPrimary: false, ...over,
  });

  it('takes the addresses and the agent version from the fields this route sends', async () => {
    answer({
      id: 'd1', hostname: 'pc-1', status: 'online', lastSeenIp: '203.0.113.9', agentVersion: '1.2.3',
      networkInterfaces: [nic({ ipAddress: '169.254.3.3' }), nic({ interfaceName: 'eth1' })],
    });
    expect(await api.getDevice('d1')).toMatchObject({
      lanIp: '192.0.2.10', publicIp: '203.0.113.9', agentVersion: '1.2.3',
    });
  });

  it('ranks the addresses as the list does: primary, IPv4, routable', async () => {
    answer({
      id: 'd1', hostname: 'pc-1', status: 'online',
      networkInterfaces: [
        nic({ ipAddress: '192.0.2.10' }),
        nic({ ipAddress: 'FE80::1', ipType: 'ipv6', isPrimary: true }),
        nic({ ipAddress: '192.0.2.77', isPrimary: true }),
        nic({ ipAddress: null, isPrimary: true }),
      ],
    });
    expect((await api.getDevice('d1')).lanIp).toBe('192.0.2.77');
  });
});

describe('the open counts of one device', () => {
  const device = { id: 'd1', hostname: 'PC-1', organizationId: 'org-1' };

  it('come from the list, which is the only answer that has them', async () => {
    answer({ data: [{ id: 'd0', hostname: 'PC-10', openAlertCount: 9 }, { id: 'd1', hostname: 'PC-1', openAlertCount: 3, openTicketCount: 0 }] });
    expect(await api.getDeviceOpenCounts(device)).toEqual({ openAlertCount: 3, openTicketCount: 0 });
    expect(urlOf(0).pathname).toBe('/api/v1/mobile/devices');
    expect(urlOf(0).searchParams.get('search')).toBe('PC-1');
    expect(urlOf(0).searchParams.get('orgId')).toBe('org-1');
  });

  it('are absent, never zero, where the list does not have the device', async () => {
    answer({ data: [{ id: 'd0', hostname: 'PC-10', openAlertCount: 9 }] });
    expect(await api.getDeviceOpenCounts(device)).toEqual({});
  });
});

describe('getDevices, one page of the device list', () => {
  const list = (total: number | undefined, nextCursor: string | null) => ({
    data: [{ id: 'd1', hostname: 'pc-1', status: 'online', orgId: 'org-1' }],
    pagination: { page: 1, limit: 100, total, nextCursor },
  });

  it('says how many there are and how to go on', async () => {
    answer(list(250, 'next'));
    const page = await api.getDevices({ orgId: 'org-1', status: 'offline' });
    expect(page).toMatchObject({ total: 250, nextCursor: 'next' });
    expect(page.items).toHaveLength(1);
    expect(urlOf(0).pathname).toBe('/api/v1/mobile/devices');
    expect(urlOf(0).searchParams.get('status')).toBe('offline');
    expect(urlOf(0).searchParams.get('orgId')).toBe('org-1');
    expect(urlOf(0).searchParams.get('limit')).toBe('100');
  });

  it('does not give the total of a later page, which counts only what is left', async () => {
    answer(list(150, null));
    const page = await api.getDevices({ cursor: 'next' });
    expect(urlOf(0).searchParams.get('cursor')).toBe('next');
    expect(page.total).toBeNull();
  });

  it('searches where the display name and any letter case match', async () => {
    answer(list(1, null));
    const page = await api.getDevices({ search: ' front ', status: 'online', orgId: 'org-1' });
    expect(urlOf(0).pathname).toBe('/api/v1/devices');
    expect(urlOf(0).searchParams.get('search')).toBe('front');
    expect(urlOf(0).searchParams.get('includeTotal')).toBe('true');
    expect(urlOf(0).searchParams.get('status')).toBe('online');
    expect(urlOf(0).searchParams.get('orgId')).toBe('org-1');
    expect(page.total).toBe(1);
  });
});

describe('sendDeviceAction', () => {
  it('gives back what became of the command', async () => {
    const sent = { delivery: 'queued_offline', deliverBy: '2026-08-25T00:00:00Z' };
    answer({ id: 'c1', ...sent }, 201);
    expect(await api.sendDeviceAction('d1', 'shutdown')).toMatchObject({ id: 'c1', type: 'shutdown', ...sent });
    answer({ id: 'c2', delivery: 'cancelled', cancelReason: 'requester_access' }, 201);
    expect(await api.sendDeviceAction('d1', 'reboot')).toMatchObject({ delivery: 'cancelled', cancelReason: 'requester_access' });
  });
});

describe('the end of maintenance', () => {
  it('comes with the single read, and an ended one replaces what was known', async () => {
    answer({ id: 'd1', hostname: 'pc-1', status: 'online', maintenanceUntil: '2026-08-25T00:00:00Z' });
    expect((await api.getDevice('d1')).maintenanceUntil).toBe('2026-08-25T00:00:00Z');
    answer({ id: 'd1', hostname: 'pc-1', status: 'online', maintenanceUntil: null });
    expect((await api.getDevice('d1')).maintenanceUntil).toBeNull();
  });
});
