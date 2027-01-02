import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DashboardGroup } from '@breeze/shared';
import DashboardPage from './DashboardPage';
import { dashboardGroupCountsRequest } from './dashboardGroupCounts';
import { DASHBOARD_GROUPS_PATH } from '../../lib/dashboardGroups';

// #13139 W2b: the Device groups card reads its groups and their counts as two
// dashboard slots, and sits in the right column of the bottom row.

const state = vi.hoisted(() => ({
  currentOrgId: 'org-1' as string | null,
  groups: null as DashboardGroup[] | null,
  groupsUnavailable: false,
  countsRefused: false,
  calls: [] as Array<{ path: string; tick: number; options?: { enabled?: boolean; init?: { method: string; body: string; skipOrgIdInjection?: boolean } } }>,
}));

vi.mock('../../stores/auth', () => ({ useAuthStore: Object.assign((select = (s: any) => s) => select({ user: { name: 'Test' } }), { getState: () => ({}), subscribe: () => () => {} }), fetchAndApplyPreferences: async () => {} }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (fn: any) => fn({ currentOrgId: state.currentOrgId, organizations: [] }),
}));
vi.mock('@/stores/aiStore', () => ({ useAiStore: { getState: () => ({ setPageContext: vi.fn() }) } }));
vi.mock('../../hooks/useDashboardQuery', () => ({
  useDashboardQuery: (path: string, tick: number, _select: unknown, options?: any) => {
    state.calls.push({ path, tick, options });
    if (path === '/devices/query/counts' && state.countsRefused && options?.enabled) {
      return { data: null, unavailable: true, refusedStatus: 404, isLoading: false, isFetching: false, error: null, staleScope: false };
    }
    if (path === DASHBOARD_GROUPS_PATH) {
      return { data: state.groups, unavailable: state.groupsUnavailable, isLoading: false, isFetching: false, error: null, staleScope: false };
    }
    return { data: null, unavailable: true, isLoading: false, isFetching: false, error: null, staleScope: false };
  },
}));
vi.mock('../../lib/navVisibility', async (orig) => ({
  ...(await orig<typeof import('../../lib/navVisibility')>()),
  useNavViewer: () => ({
    isPlatformAdmin: false,
    permissions: [{ resource: '*', action: '*' }],
    getScope: () => 'organization',
    toolSourcesEnabled: false,
    aiForOfficeEnabled: false,
    serviceManagementMode: 'native',
  }),
}));
vi.mock('./KpiStrip', () => ({ default: () => null }));
vi.mock('./AlertsFeed', () => ({ default: () => null }));
vi.mock('./FleetStatusCard', () => ({ default: () => <div data-testid="fleet-status-stub" /> }));
vi.mock('./SecurityPostureCard', () => ({ default: () => null }));
vi.mock('./PatchComplianceCard', () => ({ default: () => null }));
vi.mock('./VulnerabilitiesCard', () => ({ default: () => null }));
vi.mock('./RecentActivity', () => ({ default: () => <div data-testid="recent-activity-stub" /> }));

const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';
const group = (id: string, orgId: string | null): DashboardGroup => ({
  id,
  name: id,
  ownerScope: orgId ? 'organization' : 'partner',
  orgId,
  siteId: null,
  type: 'static',
  evaluation: null,
});

const countsCall = () => [...state.calls].reverse().find((c) => c.path === '/devices/query/counts');

beforeEach(() => {
  state.currentOrgId = 'org-1';
  state.groups = [];
  state.groupsUnavailable = false;
  state.calls = [];
  state.countsRefused = false;
});

describe('DashboardPage on a narrow screen', () => {
  it.each(['fleet-status-stub', 'recent-activity-stub'])('the grid of %s has one column no wider than the page', (testId) => {
    render(<DashboardPage />);
    expect(screen.getByTestId(testId).closest('.grid')).toHaveClass('grid-cols-1');
  });
});

describe('DashboardPage — device groups card', () => {
  it('sits in the right column beside Recent activity', () => {
    render(<DashboardPage />);
    const card = screen.getByTestId('dashboard-groups-card');
    const row = screen.getByTestId('recent-activity-stub').parentElement!.parentElement!;
    expect(card.parentElement!.parentElement).toBe(row);
    expect(row.className).toContain('lg:grid-cols-3');
  });

  it('is hidden, and Recent activity full width, without permission to read groups', () => {
    state.groupsUnavailable = true;
    state.groups = null;
    render(<DashboardPage />);
    expect(screen.queryByTestId('dashboard-groups-card')).toBeNull();
    expect(screen.getByTestId('recent-activity-stub').parentElement!.className).not.toContain('lg:col-span-2');
  });

  it('sends no counts request when no group is shown', () => {
    render(<DashboardPage />);
    expect(countsCall()?.options?.enabled).toBe(false);
  });

  it('counts the groups in scope with the request built for the switcher scope', () => {
    state.groups = [group(G1, 'org-1'), group(G2, 'org-2')];
    render(<DashboardPage />);
    const call = countsCall()!;
    expect(call.options?.enabled).toBe(true);
    expect(call.options?.init).toEqual({
      method: 'POST',
      body: JSON.stringify(dashboardGroupCountsRequest({ scope: 'org', orgId: 'org-1' }, [G1])),
      skipOrgIdInjection: true,
    });
  });

  it('with all organizations selected, counts every group across them', () => {
    state.currentOrgId = null;
    state.groups = [group(G1, 'org-1'), group(G2, null)];
    render(<DashboardPage />);
    expect(countsCall()!.options?.init?.body).toBe(JSON.stringify(dashboardGroupCountsRequest({ scope: 'all' }, [G1, G2])));
  });

  it('a refused counts read re-reads the groups once (the groups slot refresh token moves once)', () => {
    state.groups = [group(G1, 'org-1')];
    state.countsRefused = true;
    render(<DashboardPage />);
    const ticks = state.calls.filter((c) => c.path === DASHBOARD_GROUPS_PATH).map((c) => c.tick);
    expect(new Set(ticks).size).toBe(2);
    expect(Math.max(...ticks) - Math.min(...ticks)).toBe(1);
  });
});
