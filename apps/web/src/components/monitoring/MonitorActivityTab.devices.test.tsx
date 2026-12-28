import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: h.fetch,
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import MonitorActivityTab from './MonitorActivityTab';

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const [A, B, C] = [id(1), id(2), id(3)];
const covered = (deviceId: string, deviceName: string, extra: Record<string, unknown> = {}) => ({
  deviceId, deviceName, enabled: true, sourcePolicyId: null, lastState: 'ok', openSince: null, episodesInWindow: 0,
  escalatedAt: null, escalationAlertId: null, responsesPaused: false, ...extra,
});
const DEVICES = [
  covered(A, 'alpha'),
  covered(B, 'bravo', { lastState: 'breach', escalatedAt: '2026-09-13T09:00:00Z', responsesPaused: true, episodesInWindow: 3, sourcePolicyId: 'cp-1' }),
  covered(C, 'charlie', { lastState: 'unknown', enabled: false }),
];
const option = (deviceId: string, hostname: string, osType: string, status: string, siteName: string) => ({
  id: deviceId, hostname, displayName: null, osType, status, maintenanceUntil: null, siteId: `s-${siteName}`, siteName,
});
const OPTIONS = [
  option(A, 'alpha', 'windows', 'online', 'Main office'),
  option(B, 'bravo', 'linux', 'offline', 'Warehouse'),
  option(C, 'charlie', 'windows', 'online', 'Warehouse'),
];
const grant = (...permissions: string[]) => useAuthStore.setState({
  user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: permissions.map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })) },
} as never);
const ALL = ['alerts:read', 'alerts:write', 'devices:read', 'devices:execute', 'scripts:execute', 'scripts:read'];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let options: () => Promise<Response>;

beforeEach(() => {
  window.history.replaceState(null, '', '/alerts/monitors/m1#activity');
  window.localStorage.clear();
  grant(...ALL);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
  options = async () => json({ data: OPTIONS, page: { nextCursor: null, returned: 3, total: 3, hasMore: false, observedAt: '' } });
  h.fetch.mockReset();
  h.fetch.mockImplementation(async (url: string) => {
    if (url === '/monitor-definitions/m1/devices') return json({ data: DEVICES });
    if (url.startsWith('/devices/options')) return options();
    return json({ data: [] });
  });
});

const open = async () => {
  render(<MonitorActivityTab monitorId="m1" />);
  return screen.findByTestId('monitor-devices-list-table');
};
const names = () => ['alpha', 'bravo', 'charlie'].filter((name) => within(screen.getByTestId('monitor-devices-list')).queryAllByRole('link', { name }).length > 0);

describe('the devices of a monitor are the shared device list (#14958)', () => {
  it('each device opens its record and carries the state of the monitor, its own status and its site', async () => {
    const table = within(await open());
    expect(table.getByRole('link', { name: 'bravo' })).toHaveAttribute('href', `/devices/${B}`);
    expect(table.getByTestId(`monitor-activity-state-${B}`)).toHaveTextContent('Breach');
    expect(table.getByTestId(`monitor-activity-state-${C}`)).toHaveTextContent('Disabled');
    expect(table.getByText('Offline')).toBeInTheDocument();
    expect(table.getAllByText('Warehouse')).toHaveLength(2);
    expect(table.getByRole('link', { name: 'Open policy' })).toHaveAttribute('href', '/configuration-policies/cp-1');
  });

  it('devices in breach come first', async () => {
    const table = within(await open());
    const links = table.getAllByRole('link').map((el) => el.textContent).filter((name) => ['alpha', 'bravo', 'charlie'].includes(name!));
    expect(links).toEqual(['bravo', 'alpha', 'charlie']);
  });

  it('a one-click filter leaves the devices in breach, and the link keeps it', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Breach' }));
    await waitFor(() => expect(names()).toEqual(['bravo']));
    expect(window.location.hash).toMatch(/^#activity&/);
    expect(window.location.hash).toContain('filters');
  });

  it('the search finds a device by its name or its site', async () => {
    await open();
    const box = screen.getByRole('textbox', { name: 'Search devices by name or site' });
    fireEvent.change(box, { target: { value: 'ware' } });
    await waitFor(() => expect(names()).toEqual(['bravo', 'charlie']));
    fireEvent.change(box, { target: { value: 'nothing-like-it' } });
    await waitFor(() => expect(names()).toEqual([]));
    expect(screen.getAllByRole('button', { name: /clear/i }).length).toBeGreaterThan(0);
    expect(screen.queryByText('No devices are covered by this monitor yet.')).toBeNull();
  });

  it('a filter set on a later page shows what matches, from the first page on', async () => {
    window.history.replaceState(null, '', '/alerts/monitors/m1#activity&devices-list.page=2');
    const many = Array.from({ length: 60 }, (_, i) => covered(`00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`, `host-${String(i).padStart(2, '0')}`));
    grant('alerts:read');
    h.fetch.mockImplementation(async () => json({ data: [...many, DEVICES[1]] }));
    const table = within(await open());
    expect(table.getByRole('link', { name: 'host-59' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Breach' }));
    await waitFor(() => expect(names()).toEqual(['bravo']));
    expect(window.location.hash).not.toContain('page');
  });

  it('devices can be ticked and handed to Run script', async () => {
    const table = within(await open());
    fireEvent.click(table.getByTestId(`monitor-devices-list-table-select-agent:${A}`));
    expect(await screen.findByRole('button', { name: /run script/i })).toBeInTheDocument();
  });

  it('without alerts:write no row offers to reset the escalation', async () => {
    grant(...ALL.filter((p) => p !== 'alerts:write'));
    const table = within(await open());
    fireEvent.click(table.getByTestId(`monitor-devices-list-menu-agent:${B}`));
    expect(await screen.findByRole('menu')).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /reset escalation/i })).toBeNull();
    expect(table.getByTestId(`monitor-activity-escalated-${B}`)).toBeInTheDocument();
  });

  it('without devices:read the monitor state is still listed, and no device is asked for', async () => {
    grant(...ALL.filter((p) => p !== 'devices:read'));
    const table = within(await open());
    expect(table.getByTestId(`monitor-activity-state-${B}`)).toHaveTextContent('Breach');
    expect(table.queryByRole('columnheader', { name: /^Status/ })).toBeNull();
    expect(h.fetch.mock.calls.some(([url]) => String(url).startsWith('/devices/options'))).toBe(false);
  });

  it('a failed read of the device facts is said, keeps the list, and Retry brings them', async () => {
    options = async () => json({}, 500);
    const table = within(await open());
    expect(table.getByTestId(`monitor-activity-state-${B}`)).toBeInTheDocument();
    options = async () => json({ data: OPTIONS, page: { nextCursor: null, returned: 3, total: 3, hasMore: false, observedAt: '' } });
    fireEvent.click(screen.getByTestId('monitor-devices-facts-retry'));
    expect(await screen.findAllByText('Offline')).not.toHaveLength(0);
    expect(screen.queryByTestId('monitor-devices-facts-failed')).toBeNull();
  });
});
