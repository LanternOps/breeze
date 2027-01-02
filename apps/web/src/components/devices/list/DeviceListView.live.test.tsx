import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';

import '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { DeviceListView, type DeviceListViewProps, type DeviceLiveEvent, type DeviceLiveSource } from './DeviceListView';
import { serveDeviceList, summary, uuid } from './deviceListTestKit';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({ value }: { value: FilterConditionGroup | null }) => (
    <div data-testid="toolbar-stub" data-filter={JSON.stringify(value)} />
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'devices-list-v2';

function liveSource() {
  const listeners = new Set<(event: DeviceLiveEvent) => void>();
  const source: DeviceLiveSource = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const emit = (event: DeviceLiveEvent) => act(() => listeners.forEach((listener) => listener(event)));
  return { source, emit, listeners };
}

function serve() {
  return serveDeviceList(fetchMock, () => ({
    rows: [summary(1, { status: 'online' }), summary(2, { status: 'online' }), summary(3, { status: 'offline' })],
    total: 3,
  }));
}

function renderView(overrides: Partial<DeviceListViewProps> = {}) {
  const props: DeviceListViewProps = { context: { scope: 'all' }, handlers: {}, messagingEnabled: false, ...overrides };
  return render(<DeviceListView {...props} />);
}

const rowOf = (n: number) => screen.getByTestId(`${LIST}-table-row-agent:${uuid(n)}`);
const rowOrder = () =>
  within(screen.getByTestId(`${LIST}-table`))
    .getAllByRole('row')
    .map((row) => row.getAttribute('data-testid'))
    .filter(Boolean);

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

describe('DeviceListView: live updates', () => {
  it('a status event for a visible row patches it in place, without reading the list again', async () => {
    const server = serve();
    const live = liveSource();
    renderView({ liveEvents: live.source });
    await screen.findByTestId(`${LIST}-table`);
    expect(rowOf(1)).toHaveTextContent('Online');
    const reads = server.queries.length;
    live.emit({ type: 'device.offline', payload: { deviceId: uuid(1), status: 'offline' } });
    await waitFor(() => expect(rowOf(1)).toHaveTextContent('Offline'));
    expect(server.queries).toHaveLength(reads);
    expect(screen.queryByTestId(`${LIST}-changed`)).toBeNull();
  });

  it('an offline event keeps the last heartbeat as Last Seen; an online event moves it to now (#14049)', async () => {
    const lastHeartbeat = '2026-12-01T10:00:00.000Z';
    serveDeviceList(fetchMock, () => ({
      rows: [summary(1, { status: 'online', lastSeenAt: lastHeartbeat }), summary(2, { status: 'offline', lastSeenAt: lastHeartbeat })],
      total: 2,
    }));
    const live = liveSource();
    renderView({
      liveEvents: live.source,
      gridCard: (row) => (
        <div key={row.id} data-testid={`card-${row.id}`} data-status={row.status} data-last-seen={row.lastSeenAt ?? ''} />
      ),
    });
    const card = async (n: number) => screen.findByTestId(`card-${uuid(n)}`);
    await card(1);
    live.emit({ type: 'device.offline', payload: { deviceId: uuid(1), status: 'offline' } });
    await waitFor(async () => expect(await card(1)).toHaveAttribute('data-status', 'offline'));
    expect(await card(1)).toHaveAttribute('data-last-seen', lastHeartbeat);
    live.emit({ type: 'device.online', payload: { deviceId: uuid(2), status: 'online' } });
    await waitFor(async () => expect(await card(2)).toHaveAttribute('data-status', 'online'));
    expect(Date.parse((await card(2)).getAttribute('data-last-seen')!)).toBeGreaterThan(Date.parse(lastHeartbeat));
  });

  it('an agent version event patches the row in place', async () => {
    serve();
    const live = liveSource();
    renderView({ liveEvents: live.source });
    await screen.findByTestId(`${LIST}-table`);
    // Agent Version is not a default column: turn it on.
    fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
    fireEvent.click(within(screen.getByTestId(`${LIST}-columns-option-agentVersion`)).getByRole('checkbox'));
    live.emit({ type: 'device.updated', payload: { deviceId: uuid(2), fields: ['agentVersion'], agentVersion: '9.9.9' } });
    await waitFor(() => expect(rowOf(2)).toHaveTextContent('9.9.9'));
  });

  it('a new device shows "The list has changed. Refresh" and keeps the rows where they are', async () => {
    const server = serve();
    const live = liveSource();
    renderView({ liveEvents: live.source });
    await screen.findByTestId(`${LIST}-table`);
    const before = rowOrder();
    const reads = server.queries.length;
    live.emit({ type: 'device.enrolled', payload: { deviceId: uuid(99) } });
    const banner = await screen.findByTestId(`${LIST}-changed`);
    expect(banner).toHaveTextContent('The list has changed.');
    expect(rowOrder()).toEqual(before);
    expect(server.queries).toHaveLength(reads);

    fireEvent.click(screen.getByTestId(`${LIST}-changed-refresh`));
    await waitFor(() => expect(server.queries.length).toBeGreaterThan(reads));
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-changed`)).toBeNull());
  });

  it('on a phone "The list has changed" stands above the bar of a selection', async () => {
    serve();
    const live = liveSource();
    renderView({ liveEvents: live.source, handlers: { reboot: async () => undefined } as never });
    await screen.findByTestId(`${LIST}-table`);
    live.emit({ type: 'device.enrolled', payload: { deviceId: uuid(99) } });
    const place = (await screen.findByTestId(`${LIST}-changed`)).parentElement!;
    expect(place).not.toHaveClass('max-sm:bottom-40');
    fireEvent.click(within(rowOf(1)).getByRole('checkbox'));
    expect(await screen.findByTestId(`${LIST}-bulk`)).toBeInTheDocument();
    expect(place).toHaveClass('max-sm:bottom-40');
    fireEvent.click(within(rowOf(1)).getByRole('checkbox'));
    await waitFor(() => expect(place).not.toHaveClass('max-sm:bottom-40'));
  });

  it('a status event while the list is sorted by status patches in place and offers the refresh, with no reflow', async () => {
    serve();
    const live = liveSource();
    window.history.replaceState(null, '', '/devices#sort=status.asc');
    renderView({ liveEvents: live.source });
    await screen.findByTestId(`${LIST}-table`);
    const before = rowOrder();
    live.emit({ type: 'device.offline', payload: { deviceId: uuid(1), status: 'offline' } });
    await waitFor(() => expect(rowOf(1)).toHaveTextContent('Offline'));
    expect(rowOrder()).toEqual(before);
    expect(screen.getByTestId(`${LIST}-changed`)).toBeInTheDocument();
  });

  it('an event for a device not on the page changes nothing on an unsorted, unfiltered list', async () => {
    const server = serve();
    const live = liveSource();
    renderView({ liveEvents: live.source });
    await screen.findByTestId(`${LIST}-table`);
    const reads = server.queries.length;
    live.emit({ type: 'device.online', payload: { deviceId: uuid(77), status: 'online' } });
    expect(screen.queryByTestId(`${LIST}-changed`)).toBeNull();
    expect(server.queries).toHaveLength(reads);
  });

  it('stops listening when unmounted', async () => {
    serve();
    const live = liveSource();
    const { unmount } = renderView({ liveEvents: live.source });
    await screen.findByTestId(`${LIST}-table`);
    expect(live.listeners.size).toBe(1);
    unmount();
    expect(live.listeners.size).toBe(0);
  });
});
