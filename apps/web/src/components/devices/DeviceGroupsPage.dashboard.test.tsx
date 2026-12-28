import { i18n } from '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MAX_DASHBOARD_GROUPS } from '@breeze/shared';

import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useDashboardGroups, type DashboardGroupsState } from '../../lib/dashboardGroups';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../../hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: undefined, refresh: vi.fn() }),
}));
vi.mock('../../lib/dashboardGroups', () => ({ useDashboardGroups: vi.fn() }));

const mockFetch = vi.mocked(fetchWithAuth);
const mockHook = vi.mocked(useDashboardGroups);
const jsonResponse = (body: unknown) =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
const GROUP = { id: 'group-1', name: 'Domain Controllers', type: 'static', deviceIds: [], deviceCount: 0 };
const toggle = vi.fn(async () => {});

function state(over: Partial<DashboardGroupsState> = {}) {
  const groupIds = over.groupIds === undefined ? [] : over.groupIds;
  mockHook.mockReturnValue({
    groupIds, loading: false, unavailable: false, atLimit: false, pendingId: null,
    isShown: (id: string) => groupIds?.includes(id) ?? false, toggle, ...over,
  });
}
const toggleButton = () => waitFor(() => screen.getByTestId('group-dashboard-toggle-group-1'));

beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({
    currentOrgId: 'org-focused', allOrgs: false,
    organizations: [{ id: 'org-focused', partnerId: 'p-1', name: 'Focused Org', status: 'active', createdAt: '2026-01-01T00:00:00Z' }],
    organizationsLoaded: true, error: null,
  });
  mockFetch.mockImplementation(async (url: string) => {
    const path = String(url).split('?')[0];
    if (path === '/device-groups') return jsonResponse({ data: [GROUP], total: 1 });
    return jsonResponse({ data: [], total: 0 });
  });
  state();
});

describe('DeviceGroupsPage — dashboard toggle', () => {
  it('offers Show on dashboard when not shown and toggles', async () => {
    await i18n.changeLanguage('en');
    render(<DeviceGroupsPage />);
    const btn = await toggleButton();
    expect(btn).toHaveTextContent('Show on dashboard');
    fireEvent.click(btn);
    expect(toggle).toHaveBeenCalledWith('group-1');
  });

  it('offers Remove from dashboard when shown and toggles', async () => {
    await i18n.changeLanguage('en');
    state({ groupIds: ['group-1'] });
    render(<DeviceGroupsPage />);
    const btn = await toggleButton();
    expect(btn).toHaveTextContent('Remove from dashboard');
    fireEvent.click(btn);
    expect(toggle).toHaveBeenCalledWith('group-1');
  });

  it('disables the add at the limit but not the remove', async () => {
    await i18n.changeLanguage('en');
    state({ atLimit: true });
    const { unmount } = render(<DeviceGroupsPage />);
    const btn = await toggleButton();
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('title', `Your dashboard shows up to ${MAX_DASHBOARD_GROUPS} device groups. Remove one first.`);
    unmount();
    state({ atLimit: true, groupIds: ['group-1'] });
    render(<DeviceGroupsPage />);
    expect(await toggleButton()).toBeEnabled();
  });

  it('disables the toggle while its write is pending', async () => {
    await i18n.changeLanguage('en');
    state({ pendingId: 'group-1' });
    render(<DeviceGroupsPage />);
    expect(await toggleButton()).toBeDisabled();
  });

  it('hides the toggle when unavailable or unread', async () => {
    await i18n.changeLanguage('en');
    state({ unavailable: true, groupIds: null });
    render(<DeviceGroupsPage />);
    await waitFor(() => screen.getByTestId('group-view-devices-group-1'));
    expect(screen.queryByTestId('group-dashboard-toggle-group-1')).not.toBeInTheDocument();
  });
});
