import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceBackupActivityBadge from './DeviceBackupActivityBadge';
import { fetchWithAuth } from '../../stores/auth';

const person = vi.hoisted(() => ({
  permissions: undefined as { resource: string; action: string }[] | undefined,
  scope: 'partner' as 'partner' | 'organization' | null,
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: person.permissions } }),
}));
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => (person.scope === null ? { status: 'unresolved' } : { status: 'resolved', claims: { scope: person.scope } }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

const URL = '/backup/jobs?deviceId=device-1&status=running';

describe('DeviceBackupActivityBadge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    person.permissions = undefined;
    person.scope = 'partner';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('pins the check to the device organization when one is given (#13852)', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [] }));

    render(<DeviceBackupActivityBadge deviceId="device-1" orgId="org-b" />);
    await act(async () => {
      await flush();
    });

    expect(fetchMock).toHaveBeenCalledWith(URL, { orgIdOverride: 'org-b' });
  });

  it('renders badge when a running job exists', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [{ id: 'job-1', status: 'running' }] }));

    render(<DeviceBackupActivityBadge deviceId="device-1" />);
    await act(async () => {
      await flush();
    });

    expect(fetchMock).toHaveBeenCalledWith(URL);
    const badge = screen.getByTestId('device-backup-running-badge');
    expect(badge.textContent).toContain('Backup running');
    expect(badge.getAttribute('href')).toBe('#backup');
  });

  it('renders nothing on 403', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'Forbidden' }, false, 403));

    const { container } = render(<DeviceBackupActivityBadge deviceId="device-1" />);
    await act(async () => {
      await flush();
    });

    expect(container.innerHTML).toBe('');
  });

  it('renders nothing on an empty result or a fetch error', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ data: [] }));
    const empty = render(<DeviceBackupActivityBadge deviceId="device-1" />);
    await act(async () => {
      await flush();
    });
    expect(empty.container.innerHTML).toBe('');
    empty.unmount();

    fetchMock.mockRejectedValueOnce(new Error('network down'));
    const failed = render(<DeviceBackupActivityBadge deviceId="device-1" />);
    await act(async () => {
      await flush();
    });
    expect(failed.container.innerHTML).toBe('');
  });

  it('re-polls every 30 s while running and stops once the backup ends', async () => {
    fetchMock
      .mockResolvedValueOnce(makeJsonResponse({ data: [{ id: 'job-1', status: 'running' }] }))
      .mockResolvedValueOnce(makeJsonResponse({ data: [] }));

    render(<DeviceBackupActivityBadge deviceId="device-1" />);
    await act(async () => {
      await flush();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('device-backup-running-badge')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
      await flush();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  describe('a job that the list still calls running', () => {
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const job = (signs: { lastKeepaliveAt?: string | null; lastProgressAt?: string | null }) => ({ id: 'job-1', status: 'running', lastKeepaliveAt: null, lastProgressAt: null, ...signs });
    const badge = () => screen.queryByTestId('device-backup-running-badge');
    const show = async (data: () => unknown[]) => {
      fetchMock.mockImplementation(async () => makeJsonResponse({ data: data() }));
      render(<DeviceBackupActivityBadge deviceId="device-1" />);
      await act(async () => { await flush(); });
    };
    const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(30_000); await flush(); });

    it('is not shown as running when its device has gone silent, and comes back with the next sign', async () => {
      let signs = { lastKeepaliveAt: ago(20_000) };
      await show(() => [job(signs)]);
      expect(badge()).not.toBeNull();
      // The agent is gone: nothing ends the job, and its last sign grows old.
      for (let i = 0; i < 4; i += 1) await poll();
      expect(badge()).toBeNull();
      const asked = fetchMock.mock.calls.length;
      signs = { lastKeepaliveAt: ago(0) };
      await poll();
      expect(fetchMock.mock.calls.length).toBe(asked + 1);
      expect(badge()).not.toBeNull();
    });

    it('is looked at again also when it was silent from the first read', async () => {
      let signs = { lastKeepaliveAt: ago(10 * 60_000) };
      await show(() => [job(signs)]);
      expect(badge()).toBeNull();
      signs = { lastKeepaliveAt: ago(-30_000) };
      await poll();
      expect(badge()).not.toBeNull();
    });

    it('is shown while its bytes stand still but its device is heard, and before the device answered at all', async () => {
      await show(() => [job({ lastKeepaliveAt: ago(5_000), lastProgressAt: ago(60 * 60_000) })]);
      expect(badge()).not.toBeNull();
      cleanup();
      await show(() => [job({})]);
      expect(badge()).not.toBeNull();
    });

    it('is shown when one of two jobs is still heard', async () => {
      await show(() => [job({ lastKeepaliveAt: ago(10 * 60_000) }), { ...job({ lastKeepaliveAt: ago(5_000) }), id: 'job-2' }]);
      expect(badge()).not.toBeNull();
    });
  });

  it('navigates to the Backup tab through a real hashchange, not a bare anchor (#4229)', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [{ id: 'job-1', status: 'running' }] }));
    window.location.hash = '';

    try {
      render(<DeviceBackupActivityBadge deviceId="device-1" />);
      await act(async () => {
        await flush();
      });

      // Astro's ClientRouter pushStates a bare fragment link, which fires no
      // hashchange. Only a handler that sets location.hash itself calls
      // preventDefault, so fireEvent.click returns false for HashLink.
      const notPrevented = fireEvent.click(screen.getByTestId('device-backup-running-badge'));
      expect(notPrevented).toBe(false);
      expect(window.location.hash).toBe('#backup');
    } finally {
      window.location.hash = '';
    }
  });

  it('keeps checking after a transient failure while running, and the badge returns', async () => {
    fetchMock
      .mockResolvedValueOnce(makeJsonResponse({ data: [{ id: 'job-1', status: 'running' }] }))
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(makeJsonResponse({ data: [{ id: 'job-1', status: 'running' }] }));

    render(<DeviceBackupActivityBadge deviceId="device-1" />);
    await act(async () => {
      await flush();
    });
    expect(screen.getByTestId('device-backup-running-badge')).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
    });
    expect(screen.queryByTestId('device-backup-running-badge')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('device-backup-running-badge')).toBeTruthy();
  });

  it('does not poll when the first request fails', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'Forbidden' }, false, 403));

    render(<DeviceBackupActivityBadge deviceId="device-1" />);
    await act(async () => {
      await flush();
      await vi.advanceTimersByTimeAsync(90_000);
      await flush();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not poll when nothing is running', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [] }));

    render(<DeviceBackupActivityBadge deviceId="device-1" />);
    await act(async () => {
      await flush();
      await vi.advanceTimersByTimeAsync(90_000);
      await flush();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // `GET /backup/jobs`: organizations:read, or backup:read for an organization user.
  it.each([
    ['partner', 'devices', false],
    ['partner', 'backup', false],
    ['partner', 'organizations', true],
    ['organization', 'devices', false],
    ['organization', 'backup', true],
    ['organization', 'organizations', true],
    // The token is not read yet: a later render asks.
    [null, 'backup', false],
  ] as const)('a %s user with only %s:read asks: %s', async (scope, resource, asks) => {
    person.scope = scope;
    person.permissions = [{ resource, action: 'read' }];
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    render(<DeviceBackupActivityBadge deviceId="device-1" />);
    await act(async () => { await flush(); });
    expect(fetchMock).toHaveBeenCalledTimes(asks ? 1 : 0);
  });
});
