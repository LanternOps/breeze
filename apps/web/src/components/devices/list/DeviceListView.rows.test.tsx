/**
 * A tick and a live event each draw one device row. The attention hook and the
 * permissions are the real ones: a value they make anew on every render would
 * draw every row again.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../../../lib/i18n';
import { shownDeviceStatus } from '../../../lib/maintenanceResource';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { DeviceListView, type DeviceLiveEvent, type DeviceLiveSource } from './DeviceListView';
import { json, serveDeviceList, summary, uuid } from './deviceListTestKit';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../DeviceFilterToolbar', () => ({ DeviceFilterToolbar: () => null }));
// The status cell asks it once for each row it draws.
vi.mock('../../../lib/maintenanceResource', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../lib/maintenanceResource')>();
  return { ...real, shownDeviceStatus: vi.fn(real.shownDeviceStatus) };
});

const LIST = 'devices-list-v2';
const statusCell = vi.mocked(shownDeviceStatus);
const drawn = () => statusCell.mock.calls.map(([row]) => (row as unknown as { id: string }).id);
const rowOf = (n: number) => screen.getByTestId(`${LIST}-table-row-agent:${uuid(n)}`);
const cardOf = (n: number) => screen.getByTestId(`${LIST}-cards-card-agent:${uuid(n)}`);
const box = (n: number) => screen.getByTestId(`${LIST}-table-select-agent:${uuid(n)}`);

async function renderView() {
  const listeners = new Set<(event: DeviceLiveEvent) => void>();
  const liveEvents: DeviceLiveSource = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const server = serveDeviceList(
    vi.mocked(fetchWithAuth),
    () => ({ rows: [1, 2, 3, 4].map((n) => summary(n)), total: 4 }),
    (url) => (url.includes('attention') ? json({ counts: {} }) : undefined),
  );
  render(<DeviceListView context={{ scope: 'all' }} handlers={{ reboot: vi.fn() }} messagingEnabled={false} liveEvents={liveEvents} />);
  await screen.findByTestId(`${LIST}-table`);
  // The badge counts are asked for after a short wait, and draw every row once.
  await waitFor(() => expect(server.calls.some((c) => c.url.includes('attention'))).toBe(true));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  statusCell.mockClear();
  return (event: DeviceLiveEvent) => act(() => listeners.forEach((listener) => listener(event)));
}

beforeEach(() => {
  // A new minute draws every row again, so the clock stands still.
  vi.useFakeTimers({ toFake: ['Date'] });
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('DeviceListView draws only the rows that changed', () => {
  it('a tick draws its own row, in the table and in the cards', async () => {
    await renderView();
    fireEvent.click(box(2));
    expect(box(2)).toBeChecked();
    expect(drawn()).toEqual([uuid(2), uuid(2)]);
  });

  it('a live status event draws its own row, and a second event leaves the first row alone', async () => {
    const emit = await renderView();
    emit({ type: 'device.offline', payload: { deviceId: uuid(3), status: 'offline' } });
    expect(rowOf(3)).toHaveTextContent('Offline');
    expect(cardOf(3)).toHaveTextContent('Offline');
    expect(drawn()).toEqual([uuid(3), uuid(3)]);
    statusCell.mockClear();
    emit({ type: 'device.offline', payload: { deviceId: uuid(1), status: 'offline' } });
    expect(rowOf(1)).toHaveTextContent('Offline');
    expect(rowOf(3)).toHaveTextContent('Offline');
    expect(drawn()).toEqual([uuid(1), uuid(1)]);
  });

  it('an event after a tick keeps the tick, and the row can still be ticked', async () => {
    const emit = await renderView();
    fireEvent.click(box(3));
    emit({ type: 'device.offline', payload: { deviceId: uuid(3), status: 'offline' } });
    expect(box(3)).toBeChecked();
    fireEvent.click(box(3));
    expect(box(3)).not.toBeChecked();
    expect(rowOf(3)).toHaveTextContent('Offline');
  });
});
