import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DashboardGroup } from '@breeze/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts
        ? `${key} ${Object.entries(opts)
            .filter(([k]) => k !== 'defaultValue')
            .map(([, v]) => String(v))
            .join(' ')}`
        : key,
  }),
}));
vi.mock('@/lib/dateTimeFormat', async (orig) => ({
  ...(await orig<typeof import('@/lib/dateTimeFormat')>()),
  formatRelativeTime: () => 'ago',
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const viewerRef = vi.hoisted(() => ({
  current: {
    isPlatformAdmin: false,
    permissions: [{ resource: '*', action: '*' }],
    getScope: () => 'partner',
    toolSourcesEnabled: false,
    aiForOfficeEnabled: false,
    serviceManagementMode: 'native',
  } as unknown as import('../../lib/navVisibility').NavViewer,
}));
vi.mock('../../lib/navVisibility', async (orig) => ({
  ...(await orig<typeof import('../../lib/navVisibility')>()),
  useNavViewer: () => viewerRef.current,
}));

const orgState = vi.hoisted(() => ({
  organizations: [
    { id: 'org-1', name: 'Org One' },
    { id: 'org-2', name: 'Org Two' },
  ],
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (fn: (s: typeof orgState) => unknown) => fn(orgState),
}));

const removeFromDashboard = vi.hoisted(() => vi.fn());
vi.mock('../../lib/dashboardGroups', () => ({ removeFromDashboard }));

import DashboardGroupsCard from './DashboardGroupsCard';
import { useAuthStore } from '../../stores/auth';
import { getErrorMessage } from '@/lib/errorMessages';
import { deviceGroupDevicesHref } from '../devices/list/devicesHref';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';

const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';
const G3 = '33333333-3333-4333-8333-333333333333';
const G4 = '44444444-4444-4444-8444-444444444444';

function group(id: string, over: Partial<DashboardGroup> = {}): DashboardGroup {
  return {
    id,
    name: `Group ${id.slice(0, 1)}`,
    ownerScope: 'organization',
    orgId: 'org-1',
    siteId: null,
    type: 'dynamic',
    evaluation: null,
    ...over,
  };
}

function slot<T>(over: Partial<DashboardQueryState<T>> = {}): DashboardQueryState<T> {
  return { data: null, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false, ...over };
}

const noop = () => {};

function renderCard(props: {
  groups: DashboardQueryState<DashboardGroup[]>;
  counts?: DashboardQueryState<Record<string, number>>;
  currentOrgId?: string | null;
  onGroupsChanged?: () => void;
  onRetry?: () => void;
}) {
  return render(
    <DashboardGroupsCard
      groups={props.groups}
      counts={props.counts ?? slot()}
      currentOrgId={props.currentOrgId === undefined ? 'org-1' : props.currentOrgId}
      onGroupsChanged={props.onGroupsChanged ?? noop}
      onRetry={props.onRetry ?? noop}
    />,
  );
}

beforeEach(() => {
  removeFromDashboard.mockReset();
  useAuthStore.setState({
    user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` } as never,
  });
});

describe('DashboardGroupsCard states', () => {
  it('loading: the frame with skeleton rows', () => {
    renderCard({ groups: slot({ isLoading: true, isFetching: true }) });
    expect(screen.getByTestId('dashboard-groups-card')).toBeTruthy();
    expect(screen.getByTestId('dashboard-groups-skeleton')).toBeTruthy();
  });

  it('empty: the shared empty state links to Device groups', () => {
    renderCard({ groups: slot({ data: [] }) });
    expect(screen.getByText('dashboard.groups.empty')).toBeTruthy();
    const action = screen.getByTestId('dashboard-groups-open-groups') as HTMLAnchorElement;
    expect(action.getAttribute('href')).toBe('/devices/groups');
    expect(action.textContent).toBe('dashboard.groups.emptyAction');
  });

  it('error: the message and a Retry that calls the page refresh', () => {
    const onRetry = vi.fn();
    const error = new Error('boom');
    renderCard({ groups: slot({ error }), onRetry });
    expect(screen.getByText(getErrorMessage(error))).toBeTruthy();
    fireEvent.click(screen.getByTestId('dashboard-groups-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('no permission: the card is hidden', () => {
    const { container } = renderCard({ groups: slot({ unavailable: true }) });
    expect(container.innerHTML).toBe('');
  });

  it('a row is one link, name and count, to the group devices', () => {
    renderCard({ groups: slot({ data: [group(G1, { name: 'Alpha' })] }), counts: slot({ data: { [G1]: 12 } }) });
    const link = screen.getByTestId(`dashboard-group-count-${G1}`) as HTMLAnchorElement;
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe(deviceGroupDevicesHref(G1));
    expect(link.textContent).toBe('Alpha 12');
  });

  it('a group no longer readable is not in the read, so it is not drawn', () => {
    renderCard({ groups: slot({ data: [group(G1)] }), counts: slot({ data: { [G1]: 3, [G2]: 5 } }) });
    expect(screen.queryByTestId(`dashboard-group-row-${G2}`)).toBeNull();
    expect(screen.getByTestId(`dashboard-group-row-${G1}`)).toBeTruthy();
  });

  it('counts from the previous organization scope are not drawn', () => {
    renderCard({
      groups: slot({ data: [group(G1, { name: 'Alpha' })] }),
      counts: slot({ data: { [G1]: 12 }, staleScope: true, isFetching: true }),
    });
    expect(screen.getByTestId(`dashboard-group-count-${G1}`).textContent).not.toContain('12');
  });

  it('a counts read that fails with nothing to show is an error with Retry', () => {
    const onRetry = vi.fn();
    const error = new Response(null, { status: 500 });
    renderCard({ groups: slot({ data: [group(G1)] }), counts: slot({ error }), onRetry });
    expect(screen.getByText(getErrorMessage(error))).toBeTruthy();
    fireEvent.click(screen.getByTestId('dashboard-groups-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('a refused counts read re-reads the groups once, then shows the error', () => {
    const onGroupsChanged = vi.fn();
    const groups = slot({ data: [group(G1)] });
    const { rerender } = renderCard({ groups, counts: slot({ unavailable: true, refusedStatus: 404 }), onGroupsChanged });
    expect(onGroupsChanged).toHaveBeenCalledTimes(1);

    rerender(
      <DashboardGroupsCard
        groups={{ ...groups }}
        counts={slot({ unavailable: true, refusedStatus: 404 })}
        currentOrgId="org-1"
        onGroupsChanged={onGroupsChanged}
        onRetry={noop}
      />,
    );
    expect(onGroupsChanged).toHaveBeenCalledTimes(1);
    expect(screen.getByText('dashboard.groups.loadFailed')).toBeTruthy();
  });

  it('a counts read that fails after an organization switch is an error, not endless skeletons', () => {
    renderCard({
      groups: slot({ data: [group(G1)] }),
      counts: slot({ data: { [G1]: 4 }, staleScope: true, error: new Response(null, { status: 500 }) }),
    });
    expect(screen.getByTestId('dashboard-groups-retry')).toBeTruthy();
  });

  it('a counts read that fails with no count for a new group is an error', () => {
    renderCard({
      groups: slot({ data: [group(G1), group(G2)] }),
      counts: slot({ data: { [G1]: 4 }, error: new Response(null, { status: 500 }) }),
    });
    expect(screen.getByTestId('dashboard-groups-retry')).toBeTruthy();
  });

  it('a failed poll with every count still known keeps the rows', () => {
    renderCard({
      groups: slot({ data: [group(G1, { name: 'Alpha' })] }),
      counts: slot({ data: { [G1]: 4 }, error: new Response(null, { status: 500 }) }),
    });
    expect(screen.getByTestId(`dashboard-group-count-${G1}`).textContent).toBe('Alpha 4');
  });

  it('a count of zero is drawn as 0', () => {
    renderCard({ groups: slot({ data: [group(G1, { name: 'Alpha' })] }), counts: slot({ data: { [G1]: 0 } }) });
    expect(screen.getByTestId(`dashboard-group-count-${G1}`).textContent).toBe('Alpha 0');
  });

  it('a counts slot that is merely switched off asks for nothing', () => {
    const onGroupsChanged = vi.fn();
    renderCard({ groups: slot({ data: [group(G1)] }), counts: slot({ unavailable: true }), onGroupsChanged });
    expect(onGroupsChanged).not.toHaveBeenCalled();
    expect(screen.queryByText('dashboard.groups.loadFailed')).toBeNull();
  });
});

describe('DashboardGroupsCard organization scope', () => {
  const groups = [
    group(G1, { orgId: 'org-1' }),
    group(G2, { ownerScope: 'partner', orgId: null }),
    group(G3, { orgId: 'org-2' }),
    group(G4, { orgId: 'org-2' }),
  ];

  it('one organization: its groups and partner-wide groups; the rest are counted below', () => {
    renderCard({ groups: slot({ data: groups }), currentOrgId: 'org-1' });
    expect(screen.getByTestId(`dashboard-group-row-${G1}`)).toBeTruthy();
    expect(screen.getByTestId(`dashboard-group-row-${G2}`)).toBeTruthy();
    expect(screen.queryByTestId(`dashboard-group-row-${G3}`)).toBeNull();
    const hidden = screen.getByTestId('dashboard-groups-other-orgs');
    expect(hidden.textContent).toBe('dashboard.groups.otherOrgs 2');
    expect(hidden.closest('[data-metric]')?.getAttribute('data-metric')).toBe('dashboardGroups.otherOrgs');
  });

  it('only groups of other organizations: the empty frame with the line below', () => {
    renderCard({ groups: slot({ data: [groups[2]] }), currentOrgId: 'org-1' });
    expect(screen.getByText('dashboard.groups.empty')).toBeTruthy();
    expect(screen.getByTestId('dashboard-groups-other-orgs').textContent).toBe('dashboard.groups.otherOrgs 1');
  });

  it('all organizations: every group, with its organization as a link and the partner badge', () => {
    renderCard({ groups: slot({ data: groups }), currentOrgId: null });
    for (const id of [G1, G2, G3, G4]) expect(screen.getByTestId(`dashboard-group-row-${id}`)).toBeTruthy();
    expect(screen.queryByTestId('dashboard-groups-other-orgs')).toBeNull();
    const row3 = screen.getByTestId(`dashboard-group-row-${G3}`);
    const orgLink = row3.querySelector('a[href="/organizations/org-2"]');
    expect(orgLink?.textContent).toBe('Org Two');
    expect(screen.getByTestId(`group-owner-badge-${G2}`)).toBeTruthy();
  });

  it('one organization: no organization link on the rows', () => {
    renderCard({ groups: slot({ data: groups }), currentOrgId: 'org-1' });
    expect(screen.getByTestId(`dashboard-group-row-${G1}`).querySelector('a[href^="/organizations/"]')).toBeNull();
  });

  it('shows the evaluated time when the group has one', () => {
    renderCard({
      groups: slot({
        data: [group(G1, { evaluation: { state: 'current', evaluatedAt: '2026-12-01T00:00:00Z', failedOrgs: 0, failedAt: null } })],
      }),
    });
    expect(screen.getByTestId(`dashboard-group-row-${G1}`).textContent).toContain('dashboard.groups.evaluated ago');
  });
});

describe('DashboardGroupsCard remove', () => {
  it('removes through the client, then re-reads the groups', async () => {
    removeFromDashboard.mockResolvedValue([]);
    const onGroupsChanged = vi.fn();
    renderCard({ groups: slot({ data: [group(G1)] }), counts: slot({ data: { [G1]: 1 } }), onGroupsChanged });
    await act(async () => {
      fireEvent.click(screen.getByTestId(`dashboard-group-remove-${G1}`));
    });
    expect(removeFromDashboard).toHaveBeenCalledWith(G1);
    await waitFor(() => expect(onGroupsChanged).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId(`dashboard-group-row-${G1}`)).toBeNull();
  });

  it('a failed remove keeps the row', async () => {
    const { ActionError } = await import('../../lib/runAction');
    removeFromDashboard.mockRejectedValue(new ActionError('no', 500));
    const onGroupsChanged = vi.fn();
    renderCard({ groups: slot({ data: [group(G1)] }), counts: slot({ data: { [G1]: 1 } }), onGroupsChanged });
    await act(async () => {
      fireEvent.click(screen.getByTestId(`dashboard-group-remove-${G1}`));
    });
    expect(onGroupsChanged).not.toHaveBeenCalled();
    expect(screen.getByTestId(`dashboard-group-row-${G1}`)).toBeTruthy();
  });
});
