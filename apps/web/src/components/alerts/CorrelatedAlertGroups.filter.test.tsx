// The filter, the search and the tiles of /alerts/correlations.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import CorrelatedAlertGroups from './CorrelatedAlertGroups';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: { canManagePartnerWide: boolean } }) => unknown) => select({ user: { canManagePartnerWide: true } }),
}));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown) => ({ ok: true, status: 200, statusText: '', json: () => Promise.resolve(payload) }) as unknown as Response;

const ACME = '11111111-1111-4111-8111-111111111111';
const GLOBEX = '22222222-2222-4222-8222-222222222222';
const member = (title: string, device: string, severity = 'high') => ({
  id: `id-${title}`, title, severity, status: 'active', device, deviceId: `dev-${device}`, ownerKind: 'device', triggeredAt: '2026-06-18T12:00:00.000Z',
});
const makeGroup = (id: string, orgId: string, status: string, alerts: ReturnType<typeof member>[]) => ({
  id, orgId, rootCause: alerts[0], relatedCount: alerts.length - 1, memberCount: alerts.length, alerts,
  correlationScore: 0.9, noiseReductionPercent: 50, status, firstSeenAt: '2026-06-18T12:00:00.000Z', lastSeenAt: '2026-06-18T12:10:00.000Z',
});
const DISK = makeGroup('g1', ACME, 'open', [member('Disk full', 'FILE-01', 'critical'), member('Backup failed', 'NAS-07')]);
const CPU = makeGroup('g2', GLOBEX, 'resolved', [member('High CPU', 'WEB-02'), member('Slow answers', 'WEB-03')]);
const OLD = makeGroup('g9', ACME, 'open', [member('Old outage', 'OLD-01'), member('Old echo', 'OLD-02')]);
const RCA = {
  groupId: 'g1', scope: { orgId: ACME, deviceIds: [], alertIds: [], windowStart: '', windowEnd: '' },
  rootCauseCandidates: [{ summary: 'A restart', confidence: 0.5, supportingEvidenceIds: ['e1'] }],
  timeline: [{ id: 'e1', source: 'alert', type: 'x', timestamp: '2026-06-18T12:00:00.000Z', title: 'Restarted', summary: 's' }], gaps: [],
};

const open = (hash = '') => {
  window.history.replaceState(null, '', `/alerts/correlations${hash}`);
  render(<CorrelatedAlertGroups />);
};
const filterHash = (field: string, value: unknown, operator = 'equals') =>
  `filters=${encodeURIComponent(encodeListFilter({ operator: 'AND', conditions: [{ field, operator: operator as never, value: value as never }] })!)}`;
const groupTitles = () => screen.getAllByRole('button').filter((b) => b.closest('section') && b.hasAttribute('aria-expanded') && b.querySelector('p.text-sm'))
  .map((b) => b.querySelector('p')!.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true, organizationsLoaded: true, error: null, serviceManagementMode: 'native',
    organizations: [{ id: ACME, name: 'Acme' }, { id: GLOBEX, name: 'Globex' }] as never,
  });
  fetchMock.mockImplementation((input) => {
    const url = String(input);
    if (url === '/alerts/correlations') return Promise.resolve(json({ groups: [DISK, CPU] }));
    if (url === '/alerts/correlations/g9') return Promise.resolve(json({ group: OLD }));
    if (url.endsWith('/explain')) return Promise.resolve(json({ rca: RCA }));
    return Promise.resolve(json({ data: [] }));
  });
});

describe('search and filter of the alert groups', () => {
  it('finds a group by its title, by an alert in it and by a device in it', async () => {
    open();
    await screen.findByTestId('alert-groups-filter-search');
    const input = screen.getByTestId('alert-groups-filter-search');
    fireEvent.change(input, { target: { value: 'high cpu' } });
    await waitFor(() => expect(groupTitles()).toEqual(['High CPU']));
    expect(window.location.hash).toContain('q=');
    fireEvent.change(input, { target: { value: 'backup' } });
    await waitFor(() => expect(groupTitles()).toEqual(['Disk full']));
    fireEvent.change(input, { target: { value: 'web-03' } });
    await waitFor(() => expect(groupTitles()).toEqual(['High CPU']));
    expect(screen.getByTestId('alert-groups-count')).toHaveTextContent('1 of 2 groups');
  });

  it.each([
    ['status', 'resolved', 'equals', ['High CPU']],
    ['severity', ['critical', 'low'], 'in', ['Disk full']],
    ['severity', 'critical', 'notEquals', ['High CPU']],
    ['orgId', GLOBEX, 'equals', ['High CPU']],
  ])('a link with a filter on %s %j shows only those groups', async (field, value, operator, titles) => {
    open(`#${filterHash(field, value, operator)}`);
    await screen.findAllByText(titles[0]!);
    expect(groupTitles()).toEqual(titles);
  });

  it('names the organization on the active filter', async () => {
    open(`#${filterHash('orgId', GLOBEX)}`);
    expect(await screen.findByTestId('alert-groups-filter-active')).toHaveTextContent('Globex');
  });

  it('says that nothing matches and offers to clear the filter, not that there are no groups', async () => {
    open('#q=printer');
    fireEvent.click(await screen.findByTestId('alert-groups-no-match-clear-filters'));
    await waitFor(() => expect(groupTitles()).toEqual(['Disk full', 'High CPU']));
    expect(screen.queryByTestId('alert-groups-empty')).toBeNull();
  });

  it('shows no groups for a filter it cannot apply, until it is cleared', async () => {
    open(`#${filterHash('hostname', 'x')}`);
    fireEvent.click(await screen.findByTestId('alert-groups-held-clear'));
    await waitFor(() => expect(groupTitles()).toEqual(['Disk full', 'High CPU']));
  });

  it('keeps the filter when a group is opened, and when its evidence is followed', async () => {
    open('#q=disk');
    await screen.findAllByText('Disk full');
    fireEvent.click(screen.getAllByRole('button', { name: 'Explain group' })[0]!);
    fireEvent.click(await screen.findByRole('link', { name: 'Open evidence Restarted' }));
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(window.location.hash).toBe('#q=disk');
    expect(groupTitles()).toEqual(['Disk full']);
  });
});

describe('a group the address opens', () => {
  it('says that the filter hides it, and shows it when the filter is cleared', async () => {
    open('#q=cpu&group=g1');
    const notice = await screen.findByTestId('group-link-hidden');
    expect(notice).toHaveTextContent('The filter hides the group that this address opens.');
    expect(groupTitles()).toEqual(['High CPU']);
    fireEvent.click(within(notice).getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(groupTitles()).toEqual(['Disk full', 'High CPU']));
    expect(window.location.hash).toContain('group=g1');
    expect(screen.queryByTestId('group-link-hidden')).toBeNull();
  });

  it('says nothing for a group that is shown, and follows the address', async () => {
    open('#q=cpu&group=g2');
    await screen.findAllByText('High CPU');
    expect(screen.queryByTestId('group-link-hidden')).toBeNull();
    act(() => {
      window.history.replaceState(null, '', '#q=cpu&group=g1');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('group-link-hidden')).toBeInTheDocument();
  });

  it('is an entry that Back can open again', async () => {
    open();
    await screen.findAllByText('Disk full');
    act(() => {
      window.history.pushState(null, '', '#group=g2');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    // Without a state the router ignores the entry, and Back leaves the wrong page on screen.
    expect(window.history.state).not.toBeNull();
  });
});

describe('the tiles', () => {
  it('"Groups" shows as many groups as it says, also under a filter and beside an older group', async () => {
    open('#q=old&group=g9');
    await screen.findAllByText('Old outage');
    const tile = screen.getByRole('button', { name: /Show all groups/ });
    expect(tile).toHaveTextContent('2');
    fireEvent.click(tile);
    await waitFor(() => expect(groupTitles()).toEqual(['Disk full', 'High CPU']));
    expect(window.location.hash).toBe('');
  });

  it('"Grouped alerts" opens every group, so that as many alerts are listed as it says', async () => {
    open('#q=disk');
    await screen.findAllByText('Disk full');
    const tile = screen.getByRole('button', { name: /Show all grouped alerts/ });
    expect(tile).toHaveTextContent('4');
    fireEvent.click(tile);
    await waitFor(() => expect(document.querySelectorAll('section a[href^="/alerts/id-"]')).toHaveLength(4));
  });

  it('takes a group without a recorded status for an open one, and offers only the states a group can have', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ groups: [{ ...DISK, status: undefined }] })));
    render(<CorrelatedAlertGroups />);
    await screen.findByTestId('alert-groups-count');
    fireEvent.click(screen.getByTestId('alert-groups-filter-quick-open'));
    expect(screen.queryByTestId('alert-groups-no-match')).toBeNull();
    fireEvent.click(screen.getByTestId('alert-groups-filter-chip-status'));
    const editor = await screen.findByTestId('alert-groups-filter-chip-status-editor');
    expect(editor).toHaveTextContent('Acknowledged');
    for (const never of ['Suppressed', 'Dismissed']) expect(editor).not.toHaveTextContent(never);
  });

  it.each([
    [['resolved', 'dismissed'], 'Resolved'],
    [['acknowledged', 'resolved'], 'Acknowledged'],
    [['acknowledged', 'active'], 'Open'],
  ])('a group without a recorded status whose alerts are %j is shown and found as %s', async (statuses, shown) => {
    const alerts = DISK.alerts.map((alert, i) => ({ ...alert, status: statuses[i]! }));
    fetchMock.mockImplementation(() => Promise.resolve(json({ groups: [{ ...DISK, status: undefined, alerts }] })));
    open(`#${filterHash('status', shown.toLowerCase())}`);
    expect(await screen.findByTestId('alert-groups-count')).toHaveTextContent('1 of 1 group');
    expect(screen.getByTestId('alert-groups-count')).not.toHaveTextContent('groups');
    expect(groupTitles()).toEqual(['Disk full']);
    expect(within(document.querySelector('section')!).getAllByText(shown).length).toBeGreaterThan(0);
  });

  it('counts the alerts that are listed, not those the group says it has', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ groups: [{ ...DISK, memberCount: 9 }] })));
    open();
    await screen.findAllByText('Disk full');
    expect(within(screen.getByRole('button', { name: /Show all grouped alerts/ })).getByText('2')).toBeInTheDocument();
  });
});
