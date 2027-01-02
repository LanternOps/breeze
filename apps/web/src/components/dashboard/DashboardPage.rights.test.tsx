import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (orig) => ({
  ...(await orig<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  fetchAndApplyPreferences: vi.fn(),
}));

import DashboardPage from './DashboardPage';
import { fetchAndApplyPreferences, fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';
import { useRecentsStore } from '../../stores/recentsStore';

const fetchMock = vi.mocked(fetchWithAuth);
const readAccount = vi.mocked(fetchAndApplyPreferences);
const answer = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const grant = (...permissions: string[]) =>
  permissions.map((p) => { const [resource, action] = p.split(':'); return { resource: resource!, action: action! }; });
const signIn = (...permissions: string[]) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'Test User', permissions: grant(...permissions) } as never });
/** What the account holds now; the stored list may be older. */
const accountHolds = (...permissions: string[]) =>
  readAccount.mockImplementation(async () => useAuthStore.getState().updateUser({ permissions: grant(...permissions) } as never));

const GATED = ['/alerts/summary', '/alerts?', '/tickets/stats'];
const asked = () => GATED.filter((path) => fetchMock.mock.calls.some(([url]) => String(url).startsWith(path)));
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const DEVICES = { total: 4, online: 4, byStatus: { online: 4 } };

beforeEach(() => {
  localStorage.clear();
  fetchMock.mockReset();
  readAccount.mockReset();
  readAccount.mockResolvedValue(undefined);
  useRecentsStore.getState().hydrate(null);
  useOrgStore.setState({ currentOrgId: null, serviceManagementMode: 'native' });
  useFeaturesStore.setState({ loaded: true, configOk: true });
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/devices/stats')) return answer({ data: DEVICES });
    if (url.startsWith('/alerts/summary')) return answer({ openBySeverity: { critical: 3, high: 0, medium: 0 }, byStatus: { active: 3 } });
    if (url.startsWith('/alerts?')) return answer({ data: [], pagination: { total: 0 } });
    if (url.startsWith('/tickets/stats')) return answer({ data: { open: 7, unassigned: 0, mine: 0, breached: 0, atRisk: 0 } });
    return answer({}, 403);
  });
});

describe('the dashboard asks for alerts and tickets only with the right to read them', () => {
  it('Fleet status takes the whole row when there is no card of alerts beside it', async () => {
    signIn('devices:read');
    accountHolds('devices:read');
    render(<DashboardPage />);
    await settle();
    const row = screen.getByTestId('dashboard-fleet-status').parentElement!;
    expect(row.children).toHaveLength(1);
    expect(row).not.toHaveClass('lg:grid-cols-3');
  });

  it('and leaves it a third beside the alerts', async () => {
    signIn('devices:read', 'alerts:read');
    accountHolds('devices:read', 'alerts:read');
    render(<DashboardPage />);
    await settle();
    const row = screen.getByTestId('dashboard-fleet-status').parentElement!;
    expect(row.children).toHaveLength(2);
    expect(row).toHaveClass('lg:grid-cols-3');
  });

  it('without the rights it asks for neither, and leaves their cards out', async () => {
    signIn('devices:read');
    accountHolds('devices:read');
    render(<DashboardPage />);
    await settle();
    expect(asked()).toEqual([]);
    expect(screen.getByTestId('dashboard-total-devices-card')).toHaveTextContent('4');
    for (const id of ['dashboard-critical-card', 'dashboard-high-card', 'dashboard-medium-card', 'dashboard-tickets-card']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    expect(screen.queryByTestId('dashboard-recent-alerts-heading')).toBeNull();
    // Every device is online, but nobody read whether an alert is open.
    expect(screen.getByTestId('dashboard-fleet-status')).toBeInTheDocument();
    expect(screen.queryByTestId('dashboard-fleet-healthy')).toBeNull();
    // Nor does a later refresh ask.
    await act(async () => screen.getByRole('button', { name: 'Refresh dashboard' }).click());
    await settle();
    expect(asked()).toEqual([]);
  });

  it.each([
    ['alerts:read', ['/alerts/summary', '/alerts?']],
    ['tickets:read', ['/tickets/stats']],
  ])('with %s alone it asks for that', async (right, paths) => {
    signIn('devices:read', right);
    accountHolds('devices:read', right);
    render(<DashboardPage />);
    await settle();
    expect(asked()).toEqual(paths);
  });

  it('asks at once with both rights, and reads no account for it', async () => {
    signIn('*:*');
    render(<DashboardPage />);
    expect(asked()).toEqual(GATED);
    await settle();
    expect(readAccount).not.toHaveBeenCalled();
    expect(screen.getByTestId('dashboard-critical-card')).toHaveTextContent('3');
    expect(screen.getByTestId('dashboard-recent-alerts-heading')).toBeInTheDocument();
  });

  it('a right given after the sign-in counts: the account is read before anything is left out', async () => {
    signIn('devices:read');
    let arrive: () => void = () => {};
    readAccount.mockImplementation(() => new Promise<void>((resolve) => {
      arrive = () => { useAuthStore.getState().updateUser({ permissions: grant('devices:read', 'alerts:read', 'tickets:read') } as never); resolve(); };
    }));
    render(<DashboardPage />);
    await settle();
    expect(asked()).toEqual([]);
    // Not known yet: the strip loads, as it does until the first answers.
    expect(screen.getByTestId('dashboard-stats')).not.toHaveTextContent('Total');
    await act(async () => arrive());
    await settle();
    expect(screen.getByTestId('dashboard-critical-card')).toHaveTextContent('3');
    expect(screen.getByTestId('dashboard-tickets-card')).toHaveTextContent('7');
  });

  it('when the account cannot be read, the server decides, and no card loads for ever', async () => {
    useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'Test User' } as never });
    render(<DashboardPage />);
    await settle();
    expect(asked()).toEqual(GATED);
    expect(screen.getByTestId('dashboard-critical-card')).toHaveTextContent('3');
  });

  it('a right lost while the page is open takes its cards away', async () => {
    signIn('*:*');
    render(<DashboardPage />);
    await settle();
    await act(async () => signIn('devices:read'));
    await settle();
    expect(screen.queryByTestId('dashboard-critical-card')).toBeNull();
    expect(screen.getByTestId('dashboard-total-devices-card')).toBeInTheDocument();
  });

  describe('a right that was taken away since the sign-in', () => {
    const refuse = (...paths: string[]) => {
      const usual = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (paths.some((path) => String(input).startsWith(path)) ? answer({}, 403) : usual(input, init)));
    };

    it('a refused tile reads the account again, and goes', async () => {
      signIn('devices:read', 'alerts:read', 'tickets:read');
      accountHolds('devices:read', 'tickets:read');
      refuse('/alerts');
      render(<DashboardPage />);
      await settle();
      expect(readAccount).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('dashboard-critical-card')).toBeNull();
      expect(screen.getByTestId('dashboard-tickets-card')).toHaveTextContent('7');
      // And is not asked for again.
      fetchMock.mockClear();
      await act(async () => screen.getByRole('button', { name: 'Refresh dashboard' }).click());
      await settle();
      expect(asked()).toEqual(['/tickets/stats']);
    });

    it('goes also when an earlier read of the account had failed', async () => {
      signIn('devices:read', 'alerts:read');
      readAccount.mockImplementationOnce(async () => {});
      readAccount.mockImplementationOnce(async () => { useAuthStore.getState().updateUser({ permissions: grant('devices:read') } as never); });
      refuse('/alerts', '/tickets/stats');
      render(<DashboardPage />);
      await settle();
      expect(readAccount).toHaveBeenCalledTimes(2);
      fetchMock.mockClear();
      await act(async () => screen.getByRole('button', { name: 'Refresh dashboard' }).click());
      await settle();
      expect(asked()).toEqual([]);
    });

    it('reads it once for a page, also when the refusal has another cause and comes again', async () => {
      signIn('devices:read', 'alerts:read', 'tickets:read');
      refuse('/alerts', '/tickets/stats');
      render(<DashboardPage />);
      await settle();
      await act(async () => screen.getByRole('button', { name: 'Refresh dashboard' }).click());
      await settle();
      expect(readAccount).toHaveBeenCalledTimes(1);
    });

    it('a failed read or one that is not there is no reason to read the account', async () => {
      signIn('*:*');
      const usual = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('/alerts') ? answer({}, 500)
        : String(input).startsWith('/tickets') ? answer({}, 404) : usual(input, init)));
      render(<DashboardPage />);
      await settle();
      expect(readAccount).not.toHaveBeenCalled();
    });
  });
});
