import { i18n, loadLocale } from '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));

import AlertsFeed from './AlertsFeed';
import DashboardGroupsCard from './DashboardGroupsCard';
import FleetStatusCard from './FleetStatusCard';
import RecentActivity from './RecentActivity';
import RecentlyViewedCard from './RecentlyViewedCard';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { selectRecentEntries } from '../../stores/recentsStore';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AlertRow, AlertsFeedData, AlertsSummary, AuditLogEntry, DeviceStats, OfflineDevice } from './types';

const ORG = '11111111-1111-4111-8111-111111111111';
const DEVICE = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const now = new Date().toISOString();

function signIn(grants: string[], scope: 'partner' | 'organization' = 'partner') {
  useAuthStore.setState({
    user: {
      id: 'u1', email: 'u@example.test', name: 'U',
      permissions: grants.map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] })),
    } as never,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope }))}.x` } as never,
  });
}
function loaded<T>(data: T, more: Partial<DashboardQueryState<T>> = {}): DashboardQueryState<T> {
  return { data, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false, ...more };
}
const none = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
const summary: AlertsSummary = {
  bySeverity: none, openBySeverity: none, total: 1,
  byStatus: { active: 1, acknowledged: 0, resolved: 0, suppressed: 0, dismissed: 0 },
};
const stats: DeviceStats = {
  total: 2, online: 1, offline: 1, byStatus: { online: 1, offline: 1 }, migrationRequiredCount: 0, logShippingFailingCount: 0,
};

beforeEach(() => {
  navigateTo.mockReset();
  signIn(['*:*']);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG, name: 'First Org' }] as never });
});
afterEach(() => {
  useAuthStore.setState({ user: null, tokens: null });
});

describe('recent activity', () => {
  const entry: AuditLogEntry = {
    id: 'e1', action: 'device.update', timestamp: now,
    user: { id: USER, name: 'Ada Admin', email: 'ada@example.test', role: 'user' },
    resource: { type: 'device', id: DEVICE, name: 'LAPTOP-01' },
    details: {},
  };
  /** The cards of a phone say the same. */
  const table = () => within(screen.getByTestId('responsive-table-desktop'));
  const show = (more: Partial<AuditLogEntry> = {}) =>
    render(<RecentActivity activity={loaded([{ ...entry, ...more }])} onRetry={() => {}} />);

  it('leads from the person to their row in Users, and from the device to its page', () => {
    show();
    expect(table().getByRole('link', { name: 'Ada Admin' })).toHaveAttribute('href', `/settings/users#${USER}`);
    expect(table().getByRole('link', { name: 'LAPTOP-01' })).toHaveAttribute('href', `/devices/${DEVICE}`);
  });

  it('names an agent that did something without a link to Users', () => {
    show({ user: { id: USER, name: 'LAPTOP-02', email: '', role: 'agent' } });
    expect(table().getByText('LAPTOP-02')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'LAPTOP-02' })).toBeNull();
  });

  it('has no link to a device that the entry says was deleted', () => {
    show({ action: 'device.delete' });
    expect(table().getByText('LAPTOP-01')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'LAPTOP-01' })).toBeNull();
  });

  it('has no link to one ticket for a change of several', () => {
    const ticket = { action: 'ticket.bulk_assign', resource: { type: 'ticket', id: DEVICE, name: 'T-1' } };
    const { unmount } = show({ ...ticket, details: { ticketIds: [DEVICE, ORG] } });
    expect(screen.queryByRole('link', { name: 'T-1' })).toBeNull();
    unmount();
    show({ ...ticket, details: { ticketIds: [DEVICE] } });
    expect(table().getByRole('link', { name: 'T-1' })).toHaveAttribute('href', `/tickets/${DEVICE}`);
  });

  it('cuts a long name short and keeps the whole of it in the title, so that the other columns stay in view', () => {
    const long = 'The backup of the file server has failed for the third time in a row';
    show({ resource: { type: 'alert', id: DEVICE, name: long } });
    const cell = table().getByRole('link', { name: long }).closest('[title]')!;
    expect(cell).toHaveAttribute('title', long);
    expect(cell.className).toMatch(/max-w-/);
  });

  it('names an organization as text to a person who signed in to one organization', () => {
    signIn(['*:*'], 'organization');
    show({ resource: { type: 'organization', id: ORG, name: 'First Org' } });
    expect(table().getByText('First Org')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'First Org' })).toBeNull();
  });

  it('shows plain names to a person who may open neither', () => {
    signIn(['audit:read']);
    show();
    expect(table().getByText('Ada Admin')).toBeInTheDocument();
    expect(table().getByText('LAPTOP-01')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Ada Admin|LAPTOP-01/ })).toBeNull();
  });
});

describe('the name of an organization on the dashboard', () => {
  const alert: AlertRow = {
    id: 'a1', title: 'Disk full', severity: 'high', status: 'active', deviceId: DEVICE, deviceHostname: 'ws-1',
    orgId: ORG, orgName: 'First Org', createdAt: now,
  };
  const offline: OfflineDevice[] = [{ id: DEVICE, hostname: 'ws-1', displayName: null, lastSeenAt: now, orgId: ORG }];
  const cards: Array<[string, () => ReactElement]> = [
    ['an alert', () => (
      <AlertsFeed alerts={loaded<AlertsFeedData>({ rows: [alert], total: 1 })} summary={loaded(summary)} devices={loaded(stats)} showOrg onRetry={() => {}} />
    )],
    ['an offline device', () => (
      <FleetStatusCard devices={loaded(stats)} offline={loaded(offline)} alerts={loaded(summary)} showOrg onChanged={() => {}} />
    )],
    ['a device group', () => (
      <DashboardGroupsCard
        groups={loaded([{ id: 'g1', name: 'Servers', ownerScope: 'organization' as const, orgId: ORG, siteId: null, type: 'dynamic' as const, evaluation: null }])}
        counts={loaded({ g1: 1 })}
        currentOrgId={null}
        onGroupsChanged={() => {}}
        onRetry={() => {}}
      />
    )],
    ['a device that was opened', () => (
      <RecentlyViewedCard entries={[{ kind: 'device', href: `/devices/${DEVICE}`, label: 'ws-1', at: Date.now(), orgId: ORG }]} />
    )],
  ];

  it.each(cards)('at %s opens its page', (_what, card) => {
    render(card());
    fireEvent.click(screen.getByRole('link', { name: 'First Org' }));
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith(`/organizations/${ORG}`);
  });

  it.each(cards)('at %s is text for a person without the permission to open it', (_what, card) => {
    signIn(['devices:read', 'alerts:read']);
    render(card());
    expect(screen.getByText('First Org')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'First Org' })).toBeNull();
  });

  it.each(cards)('at %s is text for a person who signed in to one organization', (_what, card) => {
    signIn(['*:*'], 'organization');
    render(card());
    expect(screen.getByText('First Org')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'First Org' })).toBeNull();
  });
});

describe('a device in an alert', () => {
  it('is text for a person who may read alerts and not devices', () => {
    signIn(['alerts:read']);
    const row: AlertRow = { id: 'a1', title: 'Disk full', severity: 'high', status: 'active', deviceId: DEVICE, deviceHostname: 'ws-1', createdAt: now };
    render(<AlertsFeed alerts={loaded<AlertsFeedData>({ rows: [row], total: 1 })} summary={loaded(summary)} devices={loaded(stats)} showOrg onRetry={() => {}} />);
    expect(screen.getByText('ws-1')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'ws-1' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Disk full' })).toBeInTheDocument();
  });
});

describe('pick up where you left off', () => {
  const entries = () => selectRecentEntries({
    devices: [{ id: DEVICE, name: 'ws-1', orgId: ORG, openedAt: 2 }],
    pages: [{ path: '/tickets/t1', title: 'Ticket', name: 'T-0042', visitedAt: 1 }],
  }, '/');

  it('says whose device it is while all organizations are in view, beside the link to the device', () => {
    render(<RecentlyViewedCard entries={entries()} />);
    const [device, ticket] = screen.getAllByRole('listitem');
    expect(within(device!).getByRole('link', { name: /ws-1/ })).toHaveAttribute('href', `/devices/${DEVICE}`);
    const org = within(device!).getByRole('link', { name: 'First Org' });
    expect(org.parentElement!.closest('a')).toBeNull();
    expect(ticket).not.toHaveTextContent('First Org');
  });

  it('does not repeat the organization that the header names', () => {
    useOrgStore.setState({ currentOrgId: ORG, allOrgs: false });
    render(<RecentlyViewedCard entries={entries()} />);
    expect(screen.getByText('ws-1')).toBeInTheDocument();
    expect(screen.queryByText('First Org')).toBeNull();
  });
});

describe('a card that could not be loaded', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('says why in the language of the page', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    const failed = { ...loaded<AuditLogEntry[]>([]), data: null, error: Object.assign(new Error('x'), { status: 503 }) };
    render(<RecentActivity activity={failed} onRetry={() => {}} />);
    expect(screen.getByText('Serverfehler')).toBeInTheDocument();
    expect(screen.getByText('Bei uns ist etwas schiefgelaufen. Wir kümmern uns darum.')).toBeInTheDocument();
    expect(screen.queryByText(/Server error|went wrong/)).toBeNull();
  });
});
