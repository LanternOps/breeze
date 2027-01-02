/** The device page shows what its own read returned, on the shared record states. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetailPage from './DeviceDetailPage';
import { fetchWithAuth } from '../../stores/auth';
import { useRecentsStore } from '../../stores/recentsStore';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));
const events = vi.hoisted(() => ({ send: (_e: { type: string; payload: Record<string, unknown> }) => {} }));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: ({ onEvent }: { onEvent: typeof events.send }) => {
    events.send = onEvent;
    return { subscribe: vi.fn() };
  },
}));
vi.mock('@/stores/aiStore', () => ({ useAiStore: () => vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../remote/ActiveSessionsBanner', () => ({ default: () => null }));
vi.mock('./ChangeSiteModal', () => ({ default: () => null }));
vi.mock('./MoveDeviceOrgDialog', () => ({ default: () => null }));
vi.mock('./ScriptPickerModal', () => ({ default: () => null }));
const shown = vi.hoisted(() => ({ refresh: () => {} }));
vi.mock('./DeviceDetails', () => ({
  default: ({ device, onDeviceUpdated }: { device: { hostname: string; status: string }; onDeviceUpdated(): void }) => {
    shown.refresh = onDeviceUpdated;
    return (
      <div data-testid="record">
        <h1>{device.hostname}</h1>
        <span data-testid="live-status">{device.status}</span>
        <button type="button" data-testid="saved" onClick={onDeviceUpdated}>Saved</button>
      </div>
    );
  },
}));

const ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const answer = (status: number, body: unknown = {}) =>
  vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify(body), { status }));
const ok = () => answer(200, { id: ID, hostname: 'alpha-01', status: 'online', orgId: 'org-1' });
const recentIds = () => useRecentsStore.getState().devices.map((d) => d.id);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useRecentsStore.getState().hydrate(null);
  useRecentsStore.getState().hydrate('u1');
  useRecentsStore.getState().recordDevice({ id: ID, name: 'alpha-01' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('DeviceDetailPage: the first read', () => {
  it('403 shows access denied, with a Retry that reads again, and forgets nothing', async () => {
    answer(403, { error: 'Forbidden' });
    render(<DeviceDetailPage deviceId={ID} />);
    expect(await screen.findByTestId('device-record-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('record')).toBeNull();
    expect(screen.getByRole('link', { name: 'Back to devices' })).toHaveAttribute('href', '/devices');
    expect(recentIds()).toEqual([ID]);
    answer(404);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('device-record-not-found')).toBeInTheDocument();
  });

  it('404 shows not found and drops the device from recents', async () => {
    answer(404);
    render(<DeviceDetailPage deviceId={ID} />);
    expect(await screen.findByTestId('device-record-not-found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(recentIds()).toEqual([]);
  });

  it.each([
    [403, 'device-record-forbidden'],
    [404, 'device-record-not-found'],
    [500, 'device-record-error'],
  ])('a %i has exactly one first-level heading, and so has the loading state before it', async (status, testId) => {
    answer(status);
    render(<DeviceDetailPage deviceId={ID} />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    await screen.findByTestId(testId);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Device');
  });

  it('a 200 without a device is not found', async () => {
    answer(200, { data: [{ id: 'asset-1' }], pagination: {} });
    render(<DeviceDetailPage deviceId="network" />);
    expect(await screen.findByTestId('device-record-not-found')).toBeInTheDocument();
  });

  it('5xx shows the server message and Retry, which loads the device and keeps focus on the page', async () => {
    answer(500, { error: 'The database is restarting' });
    render(<DeviceDetailPage deviceId={ID} />);
    expect(await screen.findByTestId('device-record-error')).toHaveTextContent('The database is restarting');
    expect(recentIds()).toEqual([ID]);
    ok();
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    expect(await screen.findByTestId('record')).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 })));
  });

  it('a read that times out says so and offers Retry', async () => {
    vi.mocked(fetchWithAuth).mockRejectedValue(new DOMException('Request timed out after 30s', 'TimeoutError'));
    render(<DeviceDetailPage deviceId={ID} />);
    expect(await screen.findByTestId('device-record-error')).toHaveTextContent('This took too long to load');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('is busy while it loads, and no error for an ended session', async () => {
    answer(401);
    render(<DeviceDetailPage deviceId={ID} />);
    expect(screen.getByTestId('device-record-loading')).toHaveAttribute('aria-busy', 'true');
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(recentIds()).toEqual([ID]);
  });
});

describe('DeviceDetailPage: a silent refresh', () => {
  const open = async () => {
    ok();
    render(<DeviceDetailPage deviceId={ID} />);
    return screen.findByTestId('saved');
  };

  it('that fails keeps the device', async () => {
    const saved = await open();
    answer(503);
    fireEvent.click(saved);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
    expect(screen.getByTestId('saved')).toBe(saved);
    // And the page still follows the device.
    act(() => events.send({ type: 'device.offline', payload: { deviceId: ID } }));
    expect(screen.getByTestId('live-status')).toHaveTextContent('offline');
  });

  it('that is refused shows the refusal: it is the answer about this device', async () => {
    const saved = await open();
    answer(403);
    fireEvent.click(saved);
    expect(await screen.findByTestId('device-record-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('record')).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('that finds nothing shows not found and forgets the device', async () => {
    const saved = await open();
    answer(404);
    fireEvent.click(saved);
    expect(await screen.findByTestId('device-record-not-found')).toBeInTheDocument();
    expect(recentIds()).toEqual([]);
  });

  const OTHER = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const opened = async () => {
    ok();
    const page = render(<DeviceDetailPage deviceId={ID} />);
    await screen.findByTestId('saved');
    return { page, refresh: shown.refresh };
  };

  it('that fails in the place of a load still under way ends that load', async () => {
    const { page, refresh } = await opened();
    vi.mocked(fetchWithAuth).mockImplementation(() => new Promise(() => {}));
    page.rerender(<DeviceDetailPage deviceId={OTHER} />);
    page.rerender(<DeviceDetailPage deviceId={ID} />);
    expect(screen.getByTestId('device-record-loading')).toBeInTheDocument();
    answer(503);
    act(() => refresh());
    expect(await screen.findByTestId('device-record-error')).toBeInTheDocument();
  });

  it('of the device shown before leaves the one that is loading alone', async () => {
    const { page, refresh } = await opened();
    let arrive!: (response: Response) => void;
    vi.mocked(fetchWithAuth).mockImplementation(() => new Promise((resolve) => { arrive = resolve; }));
    page.rerender(<DeviceDetailPage deviceId={OTHER} />);
    ok();
    await act(async () => refresh());
    expect(screen.getByTestId('device-record-loading')).toBeInTheDocument();
    await act(async () => arrive(new Response(JSON.stringify({ id: OTHER, hostname: 'beta-02', status: 'online', orgId: 'org-1' }))));
    expect(await screen.findByRole('heading', { name: 'beta-02' })).toBeInTheDocument();
  });
});
