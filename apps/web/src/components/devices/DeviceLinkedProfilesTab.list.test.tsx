import '@/lib/i18n';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceLinkedProfilesTab from './DeviceLinkedProfilesTab';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { json } from './list/deviceListTestKit';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
// A person who may change the device; what a reader sees is in the *.readers.test.tsx files.
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('./deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'linked-profiles-list';

const member = (deviceId: string, role: string | null, extra: Record<string, unknown> = {}) => ({
  deviceId, hostname: `${deviceId}-host`, displayName: null, osType: 'windows', osVersion: '11',
  agentVersion: '1.2.3', status: 'online', lastSeenAt: '2026-06-01T00:00:00.000Z', role, ...extra,
});

function serveGroup(payload: unknown) {
  fetchMock.mockImplementation(async (url: string) => (url.endsWith('/link-group') ? json(payload) : json({ error: 'not found' }, 404)));
}

/** The table's body rows, in order (jsdom renders the phone cards too). */
function tableRowIds(): string[] {
  const table = screen.getByTestId(`${LIST}-table`);
  return within(table).getAllByTestId(new RegExp(`^${LIST}-table-row-`)).map((el) => el.getAttribute('data-testid')!.replace(`${LIST}-table-row-`, ''));
}

describe('DeviceLinkedProfilesTab on the shared device list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '#linked-profiles';
    window.localStorage.clear();
    useAuthStore.setState({
      user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
    } as never);
  });

  it('lists the group members from the group read alone, with a column for each field it has', async () => {
    serveGroup({ group: { id: 'g1', orgId: 'org-1', kind: 'multiboot', name: 'Lab machine' }, members: [member('dev-1', null), member('dev-2', null, { status: 'offline', osType: 'linux', osVersion: '22.04', agentVersion: '1.2.4' })] });
    render(<DeviceLinkedProfilesTab deviceId="dev-1" />);

    await screen.findByTestId(`${LIST}-table`);
    expect(tableRowIds()).toEqual(['agent:dev-1', 'agent:dev-2']);
    expect(screen.getAllByText('dev-2-host').length).toBeGreaterThan(0);
    expect(screen.getAllByText('1.2.4').length).toBeGreaterThan(0);
    expect(within(screen.getByTestId(`${LIST}-table`)).getByTestId('linked-profile-member-dev-1')).toHaveTextContent('(this device)');
    // Rows come from the group read alone: the list never asks the device query.
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.filter((url) => url.startsWith('/devices'))).toEqual(['/devices/dev-1/link-group']);
    // A static list has no server filter, export or class segment.
    expect(screen.queryByTestId(`${LIST}-filters`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-export`)).toBeNull();
    // The group's own actions stay.
    expect(screen.getByTestId('linked-profiles-unlink-self')).toBeInTheDocument();
    expect(screen.getByTestId('linked-profiles-dissolve')).toBeInTheDocument();
  });

  it('offers no row selection, so ticking can never open an empty bulk bar (#13852)', async () => {
    serveGroup({ group: { id: 'g1', orgId: 'org-1', kind: 'multiboot', name: 'Lab machine' }, members: [member('dev-1', null), member('dev-2', null)] });
    render(<DeviceLinkedProfilesTab deviceId="dev-1" />);

    await screen.findByTestId(`${LIST}-table`);
    expect(screen.queryByTestId(`${LIST}-table-select-page`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
  });

  it('vm_host: the host first, and a Role column that shows only a role the data carries', async () => {
    serveGroup({
      group: { id: 'g-vm', orgId: 'org-1', kind: 'vm_host', name: null },
      members: [member('dev-vm1', 'guest'), member('dev-odd', null), member('dev-host', 'host')],
    });
    render(<DeviceLinkedProfilesTab deviceId="dev-vm1" />);

    await screen.findByTestId(`${LIST}-table`);
    expect(tableRowIds()).toEqual(['agent:dev-host', 'agent:dev-vm1', 'agent:dev-odd']);
    const table = within(screen.getByTestId(`${LIST}-table`));
    expect(table.getByRole('columnheader', { name: /Role/ })).toBeInTheDocument();
    expect(table.getByTestId('linked-profile-member-dev-host')).toHaveTextContent('Host');
    expect(table.getByTestId('linked-profile-member-dev-vm1')).toHaveTextContent('Guest');
    expect(table.getByTestId('linked-profile-member-dev-odd')).toHaveTextContent('—');
    expect(screen.getByText('VM host + guests')).toBeInTheDocument();
  });

  it('the column chooser offers only the columns the group read fills', async () => {
    serveGroup({ group: { id: 'g1', orgId: 'org-1', kind: 'multiboot', name: null }, members: [member('dev-1', null), member('dev-2', null)] });
    render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
    await screen.findByTestId(`${LIST}-table`);

    fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
    const chooser = await screen.findByTestId(`${LIST}-columns`);
    const ids = within(chooser).getAllByTestId(new RegExp(`^${LIST}-columns-option-`))
      .map((el) => el.getAttribute('data-testid')!.replace(`${LIST}-columns-option-`, ''));
    expect([...new Set(ids)].sort()).toEqual(['agentVersion', 'hostname', 'lastSeen', 'linkGroup.member', 'os', 'osVersion', 'status']);
  });

  it('names each member by its display name with the hostname below, links it to its device, and says when it was last seen', async () => {
    const recent = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    serveGroup({
      group: { id: 'g1', orgId: 'org-1', kind: 'multiboot', name: null },
      members: [member('dev-1', null, { displayName: 'Front Desk', lastSeenAt: recent }), member('dev-2', null, { status: 'offline', lastSeenAt: null })],
    });
    render(<DeviceLinkedProfilesTab deviceId="dev-1" />);

    const first = await screen.findByTestId(`${LIST}-table-row-agent:dev-1`);
    expect(within(first).getByRole('link', { name: 'Front Desk' })).toHaveAttribute('href', '/devices/dev-1');
    expect(first).toHaveTextContent('dev-1-host');
    expect(first).toHaveTextContent('Online');
    expect(first).toHaveTextContent(/5 ?m/);
    const second = screen.getByTestId(`${LIST}-table-row-agent:dev-2`);
    expect(second).toHaveTextContent('Offline');
    expect(second).toHaveTextContent('Not reported');
    expect(second).not.toHaveTextContent('(this device)');
  });
});
