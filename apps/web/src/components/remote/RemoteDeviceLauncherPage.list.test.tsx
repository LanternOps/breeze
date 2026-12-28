import '@/lib/i18n';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import RemoteDeviceLauncherPage from './RemoteDeviceLauncherPage';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
// The real toolbar is covered by its own suites (it drops the standard chips whose
// field is hidden); this stand-in records what the list hands it.
const toolbarProps = vi.hoisted(() => ({
  current: null as null | { hiddenFields?: readonly string[]; quickFilters?: readonly { id: string; condition: { field: string } }[] },
}));
vi.mock('../devices/DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: (props: NonNullable<typeof toolbarProps.current>) => {
    toolbarProps.current = props;
    return <div data-testid="toolbar-stub" />;
  },
}));
vi.mock('../devices/deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../devices/deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));

const preview = vi.hoisted(() => ({ available: true, settled: true }));
vi.mock('../devices/list/useDeviceListPreview', () => ({
  useDeviceListPreview: () => preview,
}));

const fetchMock = vi.mocked(fetchWithAuth);
const navigateMock = vi.mocked(navigateTo);

describe('RemoteDeviceLauncherPage on the shared device list (device_list_v2 on)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolbarProps.current = null;
    window.location.hash = '';
    useAuthStore.setState({
      user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
    } as never);
    // The launcher lists the switcher's scope: All organizations here (scope tests: RemoteDeviceLauncherPage.scope.test.tsx).
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true } as never);
    preview.available = true;
    preview.settled = true;
  });

  it('lists online devices, those in maintenance included, through the device query', async () => {
    const server = serveDeviceList(fetchMock, () => ({ rows: [summary(1), summary(2)], total: 2 }));
    render(<RemoteDeviceLauncherPage mode="terminal" />);

    await waitFor(() => expect(screen.getAllByText('host-1').length).toBeGreaterThan(0));
    expect(server.queries[0]!.filter).toEqual({
      operator: 'AND',
      conditions: [{ field: 'status', operator: 'in', value: ['online', 'maintenance'] }],
    });
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/devices/options'))).toBe(false);
  });

  it('offers no Online, Offline or Not seen chip on a list of connected devices (#14316)', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1 }));
    render(<RemoteDeviceLauncherPage mode="terminal" />);

    await screen.findByTestId('toolbar-stub');
    const props = toolbarProps.current!;
    // The preset names two statuses, so Add filter offers Status to narrow them; no quick chip does.
    expect(props.hiddenFields ?? []).not.toContain('status');
    expect(props.quickFilters).toBeDefined();
    const ids = props.quickFilters!.map((chip) => chip.id);
    expect(ids).not.toContain('online');
    expect(ids).not.toContain('offline');
    expect(ids).not.toContain('notSeen7d');
    expect(props.quickFilters!.some((chip) => chip.condition.field === 'status')).toBe(false);
    expect(ids).toContain('servers');
  });

  it('the row action opens a terminal for that device', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1 }));
    render(<RemoteDeviceLauncherPage mode="terminal" />);

    // The table and the phone cards both render in jsdom: use the table's.
    fireEvent.click((await screen.findAllByTestId(`remote-launcher-list-inline-open-terminal-agent:${uuid(1)}`))[0]!);
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(`/remote/terminal/${uuid(1)}`));
  });

  it('a device in maintenance launches while it is connected, and says why when it is not', async () => {
    const maintenanceUntil = new Date(Date.now() + 3_600_000).toISOString();
    serveDeviceList(fetchMock, () => ({ rows: [summary(1, { maintenanceUntil }), summary(2, { status: 'offline', maintenanceUntil })], total: 2 }));
    render(<RemoteDeviceLauncherPage mode="terminal" />);

    const off = (await screen.findAllByTestId(`remote-launcher-list-inline-open-terminal-agent:${uuid(2)}`))[0]!;
    expect(off).toHaveAttribute('title', 'Device is offline');
    fireEvent.click(off);
    expect(navigateMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByTestId(`remote-launcher-list-inline-open-terminal-agent:${uuid(1)}`)[0]!);
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(`/remote/terminal/${uuid(1)}`));
  });

  it('the row action opens the file manager in files mode', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1 }));
    render(<RemoteDeviceLauncherPage mode="files" />);

    fireEvent.click((await screen.findAllByTestId(`remote-launcher-list-inline-open-files-agent:${uuid(1)}`))[0]!);
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(`/remote/files/${uuid(1)}`));
  });

  it.each(['terminal', 'files'] as const)('ticking a row offers the Devices list bulk actions, never an empty bar (%s, #13852)', async (mode) => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1 }));
    render(<RemoteDeviceLauncherPage mode={mode} />);

    fireEvent.click((await screen.findAllByTestId(`remote-launcher-list-table-select-agent:${uuid(1)}`))[0]!);
    const bar = await screen.findByTestId('remote-launcher-list-bulk');
    expect(within(bar).queryAllByTestId(/^remote-launcher-list-bulk-action-/).length).toBeGreaterThan(0);
  });

  it('a manual or network row has no launch action', async () => {
    serveDeviceList(fetchMock, () => ({
      rows: [summary(1), summary(2, { class: 'manual', rowId: `manual:${uuid(2)}` }), summary(3, { class: 'network', rowId: `network:${uuid(3)}` })],
      total: 3,
    }));
    render(<RemoteDeviceLauncherPage mode="terminal" />);

    await screen.findAllByTestId(`remote-launcher-list-inline-open-terminal-agent:${uuid(1)}`);
    expect(screen.queryAllByTestId(`remote-launcher-list-inline-open-terminal-manual:${uuid(2)}`)).toHaveLength(0);
    expect(screen.queryAllByTestId(`remote-launcher-list-inline-open-terminal-network:${uuid(3)}`)).toHaveLength(0);
  });

  it('with no online device it says so and links to the device list', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [], total: 0 }));
    render(<RemoteDeviceLauncherPage mode="terminal" />);

    expect(await screen.findByTestId('remote-launcher-empty')).toHaveTextContent('No online devices are available.');
    expect(screen.getByRole('link', { name: /device list/i })).toHaveAttribute('href', '/devices');
  });

  it('shows the load failure with a retry', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'boom' }), { status: 503 }));
    render(<RemoteDeviceLauncherPage mode="terminal" />);

    await waitFor(() => expect(screen.getAllByRole('button', { name: /retry/i }).length).toBeGreaterThan(0));
  });

  it('keeps the current table while the preview is off', async () => {
    preview.available = false;
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [{ id: uuid(9), hostname: 'legacy-host', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }],
        page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
      }),
    } as unknown as Response);
    render(<RemoteDeviceLauncherPage mode="terminal" />);

    expect((await screen.findAllByText('legacy-host')).length).toBeGreaterThan(0);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/devices/options?');
  });
});
