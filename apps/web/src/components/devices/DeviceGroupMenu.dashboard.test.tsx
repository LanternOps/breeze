import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_DASHBOARD_GROUPS, type FilterConditionGroup } from '@breeze/shared';
import { DeviceGroupMenu } from './DeviceGroupMenu';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useDashboardGroups, type DashboardGroupsState } from '@/lib/dashboardGroups';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/dashboardGroups', () => ({ useDashboardGroups: vi.fn() }));

const mockFetch = vi.mocked(fetchWithAuth);
const mockHook = vi.mocked(useDashboardGroups);
const response = (body: unknown) => ({ ok: true, status: 200, statusText: '200', json: async () => body }) as Response;
const group = { id: 'g-org', orgId: 'org-1', ownerScope: 'organization', name: 'Windows desktops', type: 'dynamic',
  filterConditions: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] },
  evaluation: { state: 'current', evaluatedAt: '2026-12-01T10:00:00Z', failedOrgs: 0 }, createdByMe: true };
const ref: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'g-org' }] };
const toggle = vi.fn(async () => {});

function state(over: Partial<DashboardGroupsState> = {}) {
  const groupIds = over.groupIds === undefined ? [] : over.groupIds;
  mockHook.mockReturnValue({
    groupIds, loading: false, unavailable: false, atLimit: false, pendingId: null,
    isShown: (id: string) => groupIds?.includes(id) ?? false, toggle, ...over,
  });
}
async function open() {
  render(<DeviceGroupMenu value={ref} onApply={vi.fn()} />);
  fireEvent.click(screen.getByTestId('device-group-menu-button'));
  await screen.findByTestId('device-group-menu-active');
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'One' } as never] });
  mockFetch.mockImplementation(async (url) =>
    String(url).startsWith('/device-groups') ? response({ data: [group], total: 1 }) : response({ data: [] }));
  state();
});

describe('DeviceGroupMenu — dashboard toggle', () => {
  it('offers Show on dashboard when not shown and toggles', async () => {
    await open();
    const btn = screen.getByTestId('group-menu-dashboard-toggle');
    expect(btn).toHaveTextContent('Show on dashboard');
    fireEvent.click(btn);
    expect(toggle).toHaveBeenCalledWith('g-org');
  });

  it('offers Remove from dashboard when shown and toggles', async () => {
    state({ groupIds: ['g-org'] });
    await open();
    const btn = screen.getByTestId('group-menu-dashboard-toggle');
    expect(btn).toHaveTextContent('Remove from dashboard');
    fireEvent.click(btn);
    expect(toggle).toHaveBeenCalledWith('g-org');
  });

  it('disables the add at the limit but not the remove', async () => {
    state({ atLimit: true });
    await open();
    const btn = screen.getByTestId('group-menu-dashboard-toggle');
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('title', `Your dashboard shows up to ${MAX_DASHBOARD_GROUPS} device groups. Remove one first.`);
  });

  it('keeps the remove enabled at the limit', async () => {
    state({ atLimit: true, groupIds: ['g-org'] });
    await open();
    expect(screen.getByTestId('group-menu-dashboard-toggle')).toBeEnabled();
  });

  it('disables the toggle while its write is pending', async () => {
    state({ pendingId: 'g-org' });
    await open();
    expect(screen.getByTestId('group-menu-dashboard-toggle')).toBeDisabled();
  });

  it('hides the toggle when unavailable or unread', async () => {
    state({ unavailable: true, groupIds: null });
    await open();
    expect(screen.queryByTestId('group-menu-dashboard-toggle')).not.toBeInTheDocument();
  });
});
