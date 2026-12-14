import '@/lib/i18n';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';

import DeviceList, { type Device } from './DeviceList';
import { groupReference } from './deviceGroupMenuData';

/**
 * The review list of a reviewed device group is the Devices list itself (#13824 A3b):
 * choosing the group adds an Admission column, the admission filter and the bulk
 * review actions. An ordinary group changes nothing.
 */
const h = vi.hoisted(() => ({ granted: new Set<string>(), fetchWithAuth: vi.fn() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => h.granted.has(`${r}:${a}`) }),
  hasPermission: (_p: unknown, r: string, a: string) => h.granted.has(`${r}:${a}`),
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => h.fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: { tokens: null; user: undefined }) => unknown) => sel({ tokens: null, user: undefined }),
}));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null; allOrgs: boolean }) => unknown) =>
    selector({ currentOrgId: null, allOrgs: true }),
}));
vi.mock('../remote/ConnectDesktopButton', () => ({ default: () => null }));
vi.mock('@/lib/formatTime', () => ({ formatLastSeen: () => 'seen just now' }));

const GROUP = '22222222-2222-4222-8222-222222222222';
const id = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const device = (n: number, hostname: string): Device => ({
  id: id(n), deviceClass: 'agent', hostname, os: 'windows', osVersion: '11', status: 'online',
  cpuPercent: 1, ramPercent: 1, lastSeen: new Date().toISOString(), orgId: 'org-1', orgName: 'Acme Corp',
  siteId: 'site-1', siteName: 'Head Office', agentVersion: '1.0.0', tags: [],
});
const devices = [device(1, 'admitted-box'), device(2, 'proposed-box'), device(3, 'leaving-box'), device(4, 'plain-box')];

const admission = (n: number, hostname: string, state: string, extra: Record<string, unknown> = {}) => ({
  id: id(n), orgId: 'org-1', orgName: 'Acme Corp', siteId: 'site-1', siteName: 'Head Office', hostname,
  displayName: null, status: 'online', os: 'windows', lastSeenAt: '2026-12-01T10:00:00Z',
  enrolledAt: '2026-11-20T09:30:00Z',
  admission: { state, decidedBy: null, decidedAt: null, ruleMatches: true, ...extra },
});
const REVIEW = {
  data: [
    admission(1, 'admitted-box', 'admitted'),
    admission(2, 'proposed-box', 'proposed'),
    admission(3, 'leaving-box', 'removal_proposed', { decidedBy: { id: 'u1', name: 'Dana Reyes' }, decidedAt: '2026-12-02T08:00:00Z', ruleMatches: false }),
  ],
  nextCursor: null,
  counts: { admitted: 1, proposed: 1, removalProposed: 1, dismissed: 0, pinnedUnmatched: 0 },
  groupRevision: 4,
};

const OTHER_GROUP = '33333333-3333-4333-8333-333333333333';
let source: 'admissions' | 'members' = 'admissions';
let admissionsAnswer: () => Promise<Response> = async () => json(200, REVIEW);
let groupAnswer: () => Promise<Response>;
function stubFetch() {
  h.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/groups/execution-verdicts') {
      const { groupIds } = JSON.parse(String(init?.body)) as { groupIds: string[] };
      return json(200, { data: groupIds.map((groupId) => ({ groupId, execution: groupId === GROUP && source === 'admissions'
        ? { source: 'admissions', fields: ['hostname'], memberCount: 1, admitted: 1, proposed: 1, removalProposed: 1 }
        : { source: 'members', memberCount: 1 } })) });
    }
    if (url === `/device-groups/${GROUP}`) return groupAnswer();
    if (url.startsWith(`/groups/${GROUP}/admissions`)) return admissionsAnswer();
    return json(404, {});
  });
}
const admissionCalls = () => h.fetchWithAuth.mock.calls.filter(([u]) => String(u).includes('/admissions'));

const listElement = (advancedFilter: FilterConditionGroup | null, scope: 'organization' | 'partner' | 'missing' = 'organization') => (
  <DeviceList
    devices={devices}
    pageSize={50}
    advancedFilter={advancedFilter}
    serverFilterIds={advancedFilter ? new Set([id(1)]) : null}
    groups={scope === 'missing' ? [] : [{
      id: GROUP, orgId: scope === 'partner' ? null : 'org-1', name: 'Finance laptops', type: 'dynamic', deviceCount: 1,
    }]}
  />
);
const renderList = (advancedFilter: FilterConditionGroup | null = groupReference(GROUP)) => render(listElement(advancedFilter));

const rowIds = () => screen.queryAllByTestId(/^admission-cell-/).map((el) => el.getAttribute('data-testid'));

beforeEach(() => {
  h.granted.clear();
  h.fetchWithAuth.mockReset();
  source = 'admissions';
  groupAnswer = async () => json(200, { data: { id: GROUP, orgId: null, ownerScope: 'partner' } });
  admissionsAnswer = async () => json(200, REVIEW);
  window.history.replaceState(null, '', '/devices');
  stubFetch();
});
afterEach(() => cleanup());

describe('DeviceList review list of a reviewed group', () => {
  it('adds the Admission column and the five-state filter with counts', async () => {
    renderList();
    await waitFor(() => expect(screen.getByTestId('admission-filter-proposed')).toHaveTextContent('Proposed 1'));
    expect(screen.getByRole('columnheader', { name: 'Admission' })).toBeTruthy();
    expect(screen.getByTestId('admission-filter-all')).toHaveTextContent('All members');
    for (const [state, label] of [
      ['admitted', 'Admitted 1'], ['removal_proposed', 'Proposed for removal 1'],
      ['dismissed', 'Dismissed 0'], ['pinned_unmatched', 'Pinned, not matched 0'],
    ]) expect(screen.getByTestId(`admission-filter-${state}`)).toHaveTextContent(label);
    expect(screen.getByTestId('admission-filter-all')).toHaveAttribute('aria-pressed', 'true');
  });

  it('opens a state set from its count, including a device that left the members', async () => {
    renderList();
    await screen.findByTestId('admission-filter-removal_proposed');
    expect(screen.queryByText('leaving-box')).toBeNull();
    fireEvent.click(screen.getByTestId('admission-filter-removal_proposed'));
    expect(await screen.findByText('leaving-box')).toBeTruthy();
    expect(screen.queryByText('admitted-box')).toBeNull();
    expect(screen.queryByText('proposed-box')).toBeNull();
    expect(window.location.hash).toContain('admission=removal_proposed');
    expect(screen.getByTestId('admission-filter-removal_proposed')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('admission-filter-all'));
    await waitFor(() => expect(screen.queryByText('leaving-box')).toBeNull());
    expect(window.location.hash).not.toContain('admission=');
  });

  it('opens with the admission filter named in the hash', async () => {
    window.history.replaceState(null, '', '/devices#admission=proposed');
    renderList();
    expect(await screen.findByText('proposed-box')).toBeTruthy();
    expect(screen.queryByText('admitted-box')).toBeNull();
    expect(screen.getByTestId('admission-filter-proposed')).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows the state, device id, organization, site, enrollment and last seen on the row', async () => {
    renderList();
    // The cell shows a dash until the review list has loaded.
    await waitFor(() => expect(screen.getByTestId(`admission-cell-${id(1)}`)).toHaveTextContent('Admitted'));
    const cell = screen.getByTestId(`admission-cell-${id(1)}`);
    expect(cell).toHaveTextContent(/Enrolled/);
    expect(within(cell).getByTitle(id(1))).toBeTruthy();
    const row = cell.closest('tr')!;
    expect(row).toHaveTextContent('Acme Corp');
    expect(row).toHaveTextContent('Head Office');
    expect(row).toHaveTextContent('seen just now');
    fireEvent.click(screen.getByTestId('admission-filter-removal_proposed'));
    const leaving = await screen.findByTestId(`admission-cell-${id(3)}`);
    expect(leaving).toHaveTextContent('Proposed for removal');
    expect(leaving).toHaveTextContent('Dana Reyes');
  });

  it('names the device-reported fields that make the group reviewed', async () => {
    renderList();
    const note = await screen.findByTestId('admission-reported-note');
    expect(note).toHaveTextContent(/Hostname.*reported by the device/);
  });

  it('offers Admit for a selected proposed device', async () => {
    h.granted.add('devices:write');
    h.granted.add('devices:execute');
    renderList();
    fireEvent.click(await screen.findByTestId('admission-filter-proposed'));
    const cell = await screen.findByTestId(`admission-cell-${id(2)}`);
    fireEvent.click(within(cell.closest('tr')!).getByRole('checkbox'));
    expect(await screen.findByRole('button', { name: 'Admit' })).toBeTruthy();
  });

  it('an ordinary group adds no column, no bar and no admissions request', async () => {
    source = 'members';
    renderList();
    await waitFor(() => expect(h.fetchWithAuth).toHaveBeenCalledWith('/groups/execution-verdicts', expect.anything()));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('columnheader', { name: 'Admission' })).toBeNull();
    expect(screen.queryByTestId('admission-filter-all')).toBeNull();
    expect(admissionCalls()).toHaveLength(0);
    expect(rowIds()).toHaveLength(0);
  });

  it('no group chosen: no request at all', async () => {
    renderList(null);
    await act(async () => { await Promise.resolve(); });
    expect(h.fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/groups'))).toHaveLength(0);
    expect(screen.queryByTestId('admission-filter-all')).toBeNull();
  });
  it('supports the read-only response from an older API', async () => {
    admissionsAnswer = async () => json(400, { error: 'read-only', code: 'PARTNER_GROUP_READ_ONLY' });
    renderList();
    await waitFor(() => expect(admissionCalls()).toHaveLength(1));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Admission' })).toBeNull();
    expect(screen.getByText('admitted-box')).toBeTruthy();
  });

  it.each(['partner', 'missing'] as const)('shows only members for a partner group (list owner: %s)', async scope => {
    h.granted.add('devices:write');
    h.granted.add('devices:execute');
    window.history.replaceState(null, '', '/devices#admission=proposed');
    render(listElement(groupReference(GROUP), scope));
    await waitFor(() => expect(window.location.hash).not.toContain('admission='));
    const details = h.fetchWithAuth.mock.calls.filter(([url]) => url === `/device-groups/${GROUP}`);
    expect(details).toHaveLength(scope === 'partner' ? 0 : 1);
    expect(admissionCalls()).toHaveLength(0);
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Admission' })).toBeNull();
    expect(screen.getByText('admitted-box')).toBeTruthy();
    expect(screen.queryByText('proposed-box')).toBeNull();
  });

  it('does not start a review if the selected group changes while its owner loads', async () => {
    let answer!: (response: Response) => void;
    groupAnswer = () => new Promise<Response>(resolve => { answer = resolve; });
    const view = render(listElement(groupReference(GROUP), 'missing'));
    await waitFor(() => expect(answer).toBeDefined());
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    view.rerender(listElement(groupReference(OTHER_GROUP)));
    await act(async () => { answer(json(200, { data: { id: GROUP, orgId: 'org-1' } })); });
    expect(admissionCalls()).toHaveLength(0);
  });

  it('keeps a deep-linked admission filter while the missing organization group loads', async () => {
    groupAnswer = async () => json(200, { data: { id: GROUP, orgId: 'org-1' } });
    let answer!: (response: Response) => void;
    admissionsAnswer = () => new Promise<Response>(resolve => { answer = resolve; });
    window.history.replaceState(null, '', '/devices#admission=proposed');
    render(listElement(groupReference(GROUP), 'missing'));
    expect(await screen.findByTestId('admission-review-pending')).toBeTruthy();
    await act(async () => { answer(json(200, REVIEW)); });
    expect(await screen.findByTestId(`admission-cell-${id(2)}`)).toBeTruthy();
    expect(window.location.hash).toContain('admission=proposed');
    expect(admissionCalls()).toHaveLength(1);
  });

  it('shows a permission error when the group detail request is denied', async () => {
    groupAnswer = async () => json(403, { error: 'Site access denied' });
    render(listElement(groupReference(GROUP), 'missing'));
    expect(await screen.findByTestId('admission-review-error')).toHaveTextContent('Site access denied');
    expect(admissionCalls()).toHaveLength(0);
  });

  it('does not infer an owner from a group detail with no orgId', async () => {
    groupAnswer = async () => json(200, { data: { id: GROUP } });
    render(listElement(groupReference(GROUP), 'missing'));
    expect(await screen.findByTestId('admission-review-error')).toBeTruthy();
    expect(admissionCalls()).toHaveLength(0);
  });

  it('shows a permission error from a known organization group’s admissions request', async () => {
    admissionsAnswer = async () => json(403, { error: 'Permission denied' });
    renderList();
    expect(await screen.findByTestId('admission-review-error')).toHaveTextContent('Permission denied');
    expect(h.fetchWithAuth.mock.calls.some(([url]) => url === `/device-groups/${GROUP}`)).toBe(false);
  });

  it('drops an admission filter in the hash when the chosen group is not reviewed', async () => {
    window.history.replaceState(null, '', '/devices#admission=proposed');
    source = 'members';
    renderList();
    await waitFor(() => expect(window.location.hash).not.toContain('admission='));
    expect(screen.getByText('admitted-box')).toBeTruthy();
    expect(admissionCalls()).toHaveLength(0);
  });

  it('starts the next reviewed group on all members after leaving a filtered one', async () => {
    const view = renderList();
    fireEvent.click(await screen.findByTestId('admission-filter-proposed'));
    expect(await screen.findByText('proposed-box')).toBeTruthy();
    view.rerender(listElement(groupReference(OTHER_GROUP)));
    await waitFor(() => expect(screen.queryByTestId('admission-review-bar')).toBeNull());
    view.rerender(listElement(groupReference(GROUP)));
    await waitFor(() => expect(screen.getByTestId('admission-filter-all')).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByText('admitted-box')).toBeTruthy();
    expect(screen.queryByText('proposed-box')).toBeNull();
  });

  it('says the review list is loading instead of showing no matches', async () => {
    window.history.replaceState(null, '', '/devices#admission=proposed');
    admissionsAnswer = () => new Promise<Response>(() => {});
    renderList();
    expect(await screen.findByTestId('admission-review-pending')).toBeTruthy();
    expect(screen.queryByTestId('device-list-no-matches')).toBeNull();
  });

  it('says the review list could not be loaded instead of showing no matches', async () => {
    window.history.replaceState(null, '', '/devices#admission=proposed');
    admissionsAnswer = async () => json(500, { error: 'boom' });
    renderList();
    await waitFor(() => expect(screen.getByTestId('admission-review-pending')).toHaveTextContent(/boom/));
    expect(screen.queryByTestId('device-list-no-matches')).toBeNull();
    expect(screen.getByTestId('admission-filter-proposed')).not.toHaveTextContent(/\d/);
  });

});
