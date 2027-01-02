import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PamPage from './PamPage';
import { fetchWithAuth } from '../../stores/auth';
import { useEventStream } from '../../hooks/useEventStream';
import { giveTabsRoom } from '../../testUtils/tabWidths';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  // usePermissions() (PAM RBAC UI gating, PR review fix) is read by the tab
  // components PamPage renders (PamRulesTab, PamSignerGroupsTab,
  // PamRequestsTab) — grant the admin wildcard so this file's tab-switching
  // tests keep exercising full functionality regardless of gating.
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

const subscribeMock = vi.fn();
const unsubscribeMock = vi.fn();
const streamState = vi.hoisted(() => ({ connected: true }));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: vi.fn(() => ({
    connected: streamState.connected,
    subscribe: subscribeMock,
    unsubscribe: unsubscribeMock,
  })),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function makeJsonResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

function emptyListResponse(): Response {
  return makeJsonResponse({
    success: true,
    requests: [],
    active: [],
    rules: [],
    pagination: { page: 1, limit: 50, total: 0 },
  });
}

/** One refresh of the overview: active, pending, and one for each of the seven decided statuses. */
const OVERVIEW_READS = 9;

giveTabsRoom();

describe('PamPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    streamState.connected = true;
    fetchWithAuthMock.mockImplementation(async () => emptyListResponse());
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('renders the heading, live indicator, and overview tab by default', async () => {
    render(<PamPage />);
    expect(screen.getByTestId('pam-heading')).toBeInTheDocument();
    expect(screen.getByTestId('pam-live-indicator')).toHaveTextContent('Live');
    await waitFor(() => {
      expect(screen.getByTestId('pam-stat-active')).toBeInTheDocument();
    });
  });

  it('labels the heading Beta', () => {
    render(<PamPage />);
    expect(within(screen.getByTestId('pam-heading')).getByTestId('maturity-badge-pam')).toBeInTheDocument();
  });

  it('subscribes to elevation events on mount', () => {
    render(<PamPage />);
    expect(subscribeMock).toHaveBeenCalledWith(
      // #8971: a device-side withdraw must live-refresh the lists too.
      expect.arrayContaining(['elevation.requested', 'elevation.approved', 'elevation.revoked', 'elevation.withdrawn']),
    );
  });

  it('switches tabs via the tab bar and updates the hash', async () => {
    render(<PamPage />);
    fireEvent.click(screen.getByTestId('pam-tab-rules'));
    expect(window.location.hash).toBe('#rules');
    await waitFor(() => {
      expect(screen.getByTestId('pam-add-rule-btn')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('pam-tab-requests'));
    expect(window.location.hash).toBe('#requests');
    await waitFor(() => {
      expect(screen.getByTestId('pam-filter-status')).toBeInTheDocument();
    });
  });

  it('moves between the tabs with the keyboard, and the panel carries the name of its tab', async () => {
    render(<PamPage />);
    expect(screen.getByRole('tablist', { name: 'Privileged Access' })).toBeInTheDocument();
    expect(screen.getByRole('tabpanel', { name: 'Overview' })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('pam-tab-overview'), { key: 'ArrowLeft' });
    expect(screen.getByTestId('pam-tab-audit')).toHaveFocus();
    expect(window.location.hash).toBe('#audit');
    expect(screen.getByRole('tabpanel', { name: 'Audit' })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('pam-tab-audit'), { key: 'Home' });
    expect(screen.getByTestId('pam-tab-overview')).toHaveFocus();
    expect(window.location.hash).toBe('#overview');
    await waitFor(() => expect(screen.getByTestId('pam-stat-active')).toBeInTheDocument());
  });

  it('opened on the requests, reads the requests and nothing of the overview', async () => {
    window.location.hash = '#requests';
    render(<PamPage />);
    expect(await screen.findByTestId('pam-filter-status')).toBeInTheDocument();
    await act(() => new Promise<void>((done) => { setTimeout(done, 20); }));
    const asked = fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/pam/elevation-requests') || url === '/pam/active');
    expect(asked).toEqual(['/pam/elevation-requests?status=pending&page=1&limit=50']);
  });

  it.each(['', '#no-such-tab'])('opened as "/pam%s", reads the overview once, and again when it is opened again', async (hash) => {
    window.location.hash = hash;
    render(<PamPage />);
    expect(await screen.findByTestId('pam-stat-active')).toBeInTheDocument();
    const overviewReads = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url) === '/pam/active').length;
    expect(overviewReads()).toBe(1);
    fireEvent.click(screen.getByTestId('pam-tab-rules'));
    fireEvent.click(screen.getByTestId('pam-tab-overview'));
    await waitFor(() => expect(overviewReads()).toBe(2));
  });

  it('honors a deep-link hash on first render', async () => {
    window.location.hash = '#audit';
    render(<PamPage />);
    await waitFor(() => {
      expect(screen.getByTestId('pam-audit-export-btn')).toBeInTheDocument();
    });
  });

  it.each([
    { connected: false, interval: 10_000 },
    { connected: true, interval: 30_000 },
  ])('refreshes visible data with connected=$connected even when no event arrives', async ({ connected, interval }) => {
    vi.useFakeTimers();
    streamState.connected = connected;
    let pendingTotal = 0;
    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({
      requests: [], active: [], pagination: { page: 1, limit: 50, total: pendingTotal },
    }));
    await act(async () => { render(<PamPage />); });
    expect(screen.getByTestId('pam-stat-pending')).toHaveTextContent('0');
    pendingTotal = 1;
    await act(async () => { await vi.advanceTimersByTimeAsync(interval); });
    expect(screen.getByTestId('pam-stat-pending')).toHaveTextContent('1');
  });

  it('refreshes on reconnect and coalesces elevation bursts without delaying the first refresh', async () => {
    vi.useFakeTimers();
    await act(async () => { render(<PamPage />); });
    fetchWithAuthMock.mockClear();
    await act(async () => { vi.mocked(useEventStream).mock.calls.at(-1)![0].onConnected?.(); });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(OVERVIEW_READS);
    fetchWithAuthMock.mockClear();
    const event = { type: 'elevation.requested', orgId: 'org-a', payload: {}, metadata: {} };
    act(() => vi.mocked(useEventStream).mock.calls.at(-1)![0].onEvent(event));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    act(() => vi.mocked(useEventStream).mock.calls.at(-1)![0].onEvent(event));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(OVERVIEW_READS);
  });

  it('refreshes the overview at most once in 3 s for events, and never loses the last one', async () => {
    vi.useFakeTimers();
    let pendingTotal = 0;
    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({
      requests: [], active: [], pagination: { page: 1, limit: 50, total: pendingTotal },
    }));
    await act(async () => { render(<PamPage />); });
    fetchWithAuthMock.mockClear();
    const send = () => act(() => vi.mocked(useEventStream).mock.calls.at(-1)![0].onEvent(
      { type: 'elevation.requested', orgId: 'org-a', payload: {}, metadata: {} },
    ));
    // An event every 200 ms for 9 s.
    for (let i = 0; i < 45; i += 1) {
      send();
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    }
    const refreshes = fetchWithAuthMock.mock.calls.length / OVERVIEW_READS;
    expect(refreshes).toBeGreaterThanOrEqual(2);
    expect(refreshes).toBeLessThanOrEqual(3);
    pendingTotal = 7;
    send();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByTestId('pam-stat-pending')).toHaveTextContent('7');
  });

  it('refreshes the other tabs as soon as before', async () => {
    vi.useFakeTimers();
    window.location.hash = '#requests';
    await act(async () => { render(<PamPage />); });
    const send = async () => {
      fetchWithAuthMock.mockClear();
      act(() => vi.mocked(useEventStream).mock.calls.at(-1)![0].onEvent(
        { type: 'elevation.requested', orgId: 'org-a', payload: {}, metadata: {} },
      ));
      await act(async () => { await vi.advanceTimersByTimeAsync(750); });
      expect(fetchWithAuthMock).toHaveBeenCalled();
    };
    await send();
    await send();
  });

  it('pauses background refresh and catches up when the page becomes visible or focused', async () => {
    vi.useFakeTimers();
    streamState.connected = false;
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('visible');
    await act(async () => { render(<PamPage />); });
    fetchWithAuthMock.mockClear();
    visibility.mockReturnValue('hidden');
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    await act(async () => { fireEvent(document, new Event('visibilitychange')); });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(OVERVIEW_READS);
    fetchWithAuthMock.mockClear();
    await act(async () => { fireEvent(window, new Event('focus')); });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(OVERVIEW_READS);
  });

  it('clears refresh timers and listeners on unmount', async () => {
    vi.useFakeTimers();
    let unmount!: () => void;
    await act(async () => { ({ unmount } = render(<PamPage />)); });
    act(() => vi.mocked(useEventStream).mock.calls.at(-1)![0].onEvent({
      type: 'elevation.requested', orgId: 'org-a', payload: {}, metadata: {},
    }));
    unmount();
    fetchWithAuthMock.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      fireEvent(window, new Event('focus'));
      fireEvent(document, new Event('visibilitychange'));
    });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(unsubscribeMock).toHaveBeenCalled();
  });
});
