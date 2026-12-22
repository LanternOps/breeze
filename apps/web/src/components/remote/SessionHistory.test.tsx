import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SessionHistory, { normalizeRemoteSession } from './SessionHistory';
import { fetchWithAuth } from '@/stores/auth';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

describe('SessionHistory filter selects accessible name (#7156)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gives the type/user/date filter selects a real accessible name', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [], pagination: { page: 1, limit: 100, total: 0 } }));
    render(<SessionHistory />);

    expect(await screen.findByRole('combobox', { name: 'Session type' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'User' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Date range' })).toBeInTheDocument();
  });
});

describe('SessionHistory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('loads session history with fetchWithAuth and renders rows', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: [
          {
            id: 'session-1',
            deviceId: 'device-1',
            userId: 'user-1',
            type: 'terminal',
            status: 'disconnected',
            startedAt: '2026-02-08T10:00:00.000Z',
            endedAt: '2026-02-08T10:05:00.000Z',
            durationSeconds: 300,
            bytesTransferred: 2048,
            createdAt: '2026-02-08T10:00:00.000Z',
            device: { hostname: 'host-1', osType: 'linux' },
            user: { name: 'Alex', email: 'alex@example.com' }
          }
        ],
        pagination: { page: 1, limit: 100, total: 1 }
      })
    );

    render(<SessionHistory />);

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/remote/sessions/history?limit=100');
    });

    expect(await screen.findByText('host-1')).toBeTruthy();
    expect(await screen.findByText('alex@example.com')).toBeTruthy();
  });

  // #5537 — a session whose terminal decision committed but whose
  // stop the agent has not yet acknowledged (terminationPhase = 'pending') is
  // labelled distinctly from a confirmed end.
  it('labels a pending teardown distinctly from a confirmed end', async () => {
    const base = {
      deviceId: 'device-1',
      userId: 'user-1',
      type: 'desktop',
      status: 'disconnected',
      startedAt: '2026-02-08T10:00:00.000Z',
      endedAt: '2026-02-08T10:05:00.000Z',
      durationSeconds: 300,
      bytesTransferred: 2048,
      createdAt: '2026-02-08T10:00:00.000Z',
      user: { name: 'Alex', email: 'alex@example.com' }
    };
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: [
          { ...base, id: 'session-pending', terminationPhase: 'pending', device: { hostname: 'host-pending', osType: 'linux' } },
          { ...base, id: 'session-confirmed', terminationPhase: 'confirmed', device: { hostname: 'host-confirmed', osType: 'linux' } },
          { ...base, id: 'session-legacy', device: { hostname: 'host-legacy', osType: 'linux' } }
        ],
        pagination: { page: 1, limit: 100, total: 3 }
      })
    );

    render(<SessionHistory />);

    expect(await screen.findByText('host-pending')).toBeTruthy();
    const pendingRow = screen.getByText('host-pending').closest('tr')!;
    const confirmedRow = screen.getByText('host-confirmed').closest('tr')!;
    const legacyRow = screen.getByText('host-legacy').closest('tr')!;

    expect(pendingRow.textContent).toMatch(/Ending/);
    expect(pendingRow.textContent).not.toMatch(/Disconnected/);
    expect(confirmedRow.textContent).toMatch(/Disconnected/);
    expect(confirmedRow.textContent).not.toMatch(/Ending/);
    expect(legacyRow.textContent).toMatch(/Disconnected/);
    expect(legacyRow.textContent).not.toMatch(/Ending/);
  });
});

describe('SessionHistory end reason (#10190)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const base = {
    deviceId: 'device-1',
    userId: 'user-1',
    type: 'desktop',
    status: 'disconnected',
    startedAt: '2026-02-08T10:00:00.000Z',
    endedAt: '2026-02-08T10:05:00.000Z',
    durationSeconds: 300,
    bytesTransferred: 2048,
    createdAt: '2026-02-08T10:00:00.000Z',
    user: { name: 'Alex', email: 'alex@example.com' }
  };

  it('shows Ended by the user only on rows whose endReason is ended_by_user', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: [
          { ...base, id: 's-user', endReason: 'ended_by_user', device: { hostname: 'host-user', osType: 'linux' } },
          { ...base, id: 's-null', endReason: null, device: { hostname: 'host-null', osType: 'linux' } },
          { ...base, id: 's-legacy', device: { hostname: 'host-legacy', osType: 'linux' } }
        ],
        pagination: { page: 1, limit: 100, total: 3 }
      })
    );
    render(<SessionHistory />);

    expect(await screen.findByText('host-user')).toBeTruthy();
    expect(screen.getByText('host-user').closest('tr')!.textContent).toMatch(/Ended by the user/);
    expect(screen.getByText('host-null').closest('tr')!.textContent).not.toMatch(/Ended by the user/);
    expect(screen.getByText('host-legacy').closest('tr')!.textContent).not.toMatch(/Ended by the user/);
  });

  // #11839 — every recorded reason is shown, so a session that never
  // connected or lost its access no longer reads as a plain hang-up.
  it('shows the end reason for each recorded reason and nothing for an unknown one', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: [
          { ...base, id: 's-never', endReason: 'never_connected', device: { hostname: 'host-never', osType: 'linux' } },
          { ...base, id: 's-revoked', endReason: 'access_revoked', device: { hostname: 'host-revoked', osType: 'linux' } },
          { ...base, id: 's-capture', endReason: 'capture_failed', device: { hostname: 'host-capture', osType: 'linux' } },
          { ...base, id: 's-future', endReason: 'some_future_reason', device: { hostname: 'host-future', osType: 'linux' } }
        ],
        pagination: { page: 1, limit: 100, total: 4 }
      })
    );
    render(<SessionHistory />);

    expect(await screen.findByText('host-never')).toBeTruthy();
    expect(screen.getByText('host-never').closest('tr')!.textContent).toMatch(/Never connected/);
    expect(screen.getByText('host-revoked').closest('tr')!.textContent).toMatch(/Access revoked/);
    expect(screen.getByText('host-capture').closest('tr')!.textContent).toMatch(/Screen capture stopped/);
    // An API newer than this bundle: no raw key, no crash.
    expect(screen.getByText('host-future').closest('tr')!.textContent).not.toMatch(/endReasons|some_future_reason/);
  });

  // #11839 review: peer_disconnected also covers a viewer that closed without
  // sending End (app quit or crash, an older viewer; #11931) and the device's
  // own idle/lifetime/lease stops. Its label must not blame the device.
  it('labels peer_disconnected neutrally, not as a device drop', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: [
          { ...base, id: 's-peer', endReason: 'peer_disconnected', device: { hostname: 'host-peer', osType: 'windows' } }
        ],
        pagination: { page: 1, limit: 100, total: 1 }
      })
    );
    render(<SessionHistory />);

    expect(await screen.findByText('host-peer')).toBeTruthy();
    const row = screen.getByText('host-peer').closest('tr')!.textContent;
    expect(row).toMatch(/Connection closed/);
    expect(row).not.toMatch(/Device|dropped/i);
  });

  it('links the device of a session to its record without opening the session details', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: [{ ...base, id: 's-link', device: { hostname: 'host-link', osType: 'linux' } }],
        pagination: { page: 1, limit: 100, total: 1 }
      })
    );
    const onViewDetails = vi.fn();
    render(<SessionHistory onViewDetails={onViewDetails} />);

    const link = await screen.findByRole('link', { name: 'host-link' });
    expect(link).toHaveAttribute('href', `/devices/${base.deviceId}`);
    expect(screen.getByText('linux')).toBeInTheDocument();
    fireEvent.click(link);
    expect(onViewDetails).not.toHaveBeenCalled();
  });

  it('shows the device display name, and the search matches it as well as the hostname (#14589)', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: [
          { ...base, id: 's-named', device: { hostname: 'host-named', displayName: 'Front Desk PC', osType: 'linux' } },
          { ...base, id: 's-plain', deviceId: 'device-2', device: { hostname: 'host-plain', displayName: null, osType: 'linux' } }
        ],
        pagination: { page: 1, limit: 100, total: 2 }
      })
    );
    render(<SessionHistory />);

    expect(await screen.findByRole('link', { name: 'Front Desk PC' })).toHaveAttribute('href', `/devices/${base.deviceId}`);
    expect(screen.getByRole('link', { name: 'host-plain' })).toBeInTheDocument();
    expect(screen.getByText('host-named')).toHaveAttribute('title', 'host-named');

    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'front desk' } });
    expect(screen.getByRole('link', { name: 'Front Desk PC' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'host-plain' })).toBeNull();

    fireEvent.change(search, { target: { value: 'host-named' } });
    expect(screen.getByRole('link', { name: 'Front Desk PC' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'host-plain' })).toBeNull();
  });

  it('normalizeRemoteSession maps errorMessage, defaulting to null', () => {
    const api = { ...base, id: 'x', type: 'desktop' as const, status: 'disconnected' as const };
    expect(normalizeRemoteSession({ ...api, errorMessage: 'revoked:user_inactive' }).errorMessage).toBe('revoked:user_inactive');
    expect(normalizeRemoteSession(api).errorMessage).toBeNull();
  });

  it('normalizeRemoteSession maps endReason, defaulting to null', () => {
    const api = { ...base, id: 'x', type: 'desktop' as const, status: 'disconnected' as const };
    expect(normalizeRemoteSession({ ...api, endReason: 'ended_by_user' }).endReason).toBe('ended_by_user');
    expect(normalizeRemoteSession({ ...api, endReason: null }).endReason).toBeNull();
    expect(normalizeRemoteSession(api).endReason).toBeNull();
  });
});
