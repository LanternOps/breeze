import '@/lib/i18n';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import DeviceList from './DeviceList';
import { type Device } from './deviceTypes';
import { groupReference } from './deviceGroupMenuData';

/**
 * A partner-wide reviewed group holds devices of several organizations (#13824
 * A4b). The server answers who may read its review list and who may decide;
 * the Devices list shows what it answered.
 */
const h = vi.hoisted(() => ({
  granted: new Set<string>(),
  fetchWithAuth: vi.fn(),
  org: { currentOrgId: null as string | null, allOrgs: true },
}));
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
  useOrgStore: (selector: (s: typeof h.org) => unknown) => selector(h.org),
}));
vi.mock('../remote/ConnectDesktopButton', () => ({ default: () => null }));
vi.mock('@/lib/formatTime', () => ({ formatLastSeen: () => 'seen just now' }));

const GROUP = '22222222-2222-4222-8222-222222222222';
const id = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const orgName = (orgId: string) => (orgId === ORG_A ? 'Org A' : 'Org B');
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const FLEET: Array<[number, string, string, string]> = [
  [1, 'a-admitted', ORG_A, 'admitted'],
  [2, 'a-proposed', ORG_A, 'proposed'],
  [3, 'b-proposed', ORG_B, 'proposed'],
];
const devices: Device[] = FLEET.map(([n, hostname, orgId]) => ({
  id: id(n), deviceClass: 'agent', hostname, os: 'windows', osVersion: '11', status: 'online',
  cpuPercent: 1, ramPercent: 1, lastSeen: new Date().toISOString(), orgId, orgName: orgName(orgId),
  siteId: 'site-1', siteName: 'Head Office', agentVersion: '1.0.0', tags: [],
}));
const review = (rows = FLEET) => ({
  data: rows.map(([n, hostname, orgId, state]) => ({
    id: id(n), orgId, orgName: orgName(orgId), siteId: 'site-1', siteName: 'Head Office', hostname,
    displayName: null, status: 'online', os: 'windows', lastSeenAt: null, enrolledAt: null,
    admission: { state, decidedBy: null, decidedAt: null, ruleMatches: true },
  })),
  nextCursor: null,
  counts: { admitted: 1, proposed: 2, removalProposed: 0, dismissed: 0, pinnedUnmatched: 0 },
  groupRevision: 4,
});

const DENIED = 'A partner-wide group\'s members are reviewed by the partner\'s operators';
let listAnswer: () => Response;
let decisionAnswer: () => Response;

const listElement = (known = true) => (
  <DeviceList
    devices={devices}
    pageSize={50}
    advancedFilter={groupReference(GROUP)}
    serverFilterIds={new Set([id(1), id(2), id(3)])}
    groups={known ? [{ id: GROUP, orgId: null, name: 'All laptops', type: 'dynamic', deviceCount: 3 }] : []}
  />
);
const admissionCalls = () => h.fetchWithAuth.mock.calls.filter(([u]) => String(u).includes('/admissions'));
const selectRow = async (n: number) => {
  const cell = await screen.findByTestId(`admission-cell-${id(n)}`);
  fireEvent.click(within(cell.closest('tr')!).getByRole('checkbox'));
};

beforeEach(() => {
  h.granted.clear();
  h.granted.add('devices:write');
  h.granted.add('devices:execute');
  h.org.currentOrgId = null;
  h.org.allOrgs = true;
  h.fetchWithAuth.mockReset();
  listAnswer = () => json(200, review());
  decisionAnswer = () => json(200, { results: [{ deviceId: id(3), outcome: 'ok' }], groupRevision: 4 });
  window.history.replaceState(null, '', '/devices');
  h.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/groups/execution-verdicts') {
      return json(200, { data: [{ groupId: GROUP, execution: { source: 'admissions', fields: ['hostname'], memberCount: 3, admitted: 1, proposed: 2, removalProposed: 0 } }] });
    }
    if (url === `/device-groups/${GROUP}`) return json(200, { data: { id: GROUP, orgId: null } });
    if (url.startsWith(`/groups/${GROUP}/admissions`)) return init?.method === 'POST' ? decisionAnswer() : listAnswer();
    return json(404, {});
  });
});
afterEach(() => cleanup());

describe('DeviceList review list of a partner-wide reviewed group', () => {
  it.each([true, false])('adds the column and bulk actions when the server answers the list (group listed: %s)', async (known) => {
    render(listElement(known));
    await waitFor(() => expect(screen.getByTestId('admission-filter-proposed')).toHaveTextContent('Proposed 2'));
    expect(screen.getByRole('columnheader', { name: 'Admission' })).toBeTruthy();
    await selectRow(3);
    fireEvent.click(await screen.findByTestId('admission-bulk-admit'));
    fireEvent.click(await screen.findByTestId('admission-bulk-confirm'));
    await waitFor(() => expect(admissionCalls().some(([, init]) => (init as RequestInit)?.method === 'POST')).toBe(true));
  });

  it('shows no column, bar, actions or error to a caller the list refuses', async () => {
    listAnswer = () => json(403, { error: DENIED });
    window.history.replaceState(null, '', '/devices#admission=proposed');
    render(listElement());
    await waitFor(() => expect(window.location.hash).not.toContain('admission='));
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Admission' })).toBeNull();
    fireEvent.click(within(screen.getByText('a-admitted').closest('tr')!).getByRole('checkbox'));
    expect(screen.queryByTestId('admission-bulk-admit')).toBeNull();
    expect(screen.queryByTestId('admission-review-error')).toBeNull();
  });

  it('shows the server\'s reason under disabled actions when the caller may read but not decide', async () => {
    decisionAnswer = () => json(403, { error: 'Requires access to every organization' });
    render(listElement());
    await screen.findByTestId('admission-filter-proposed');
    await selectRow(3);
    fireEvent.click(await screen.findByTestId('admission-bulk-admit'));
    fireEvent.click(await screen.findByTestId('admission-bulk-confirm'));
    expect(await screen.findByTestId('admission-bulk-blocked-reason')).toHaveTextContent('Requires access to every organization');
    expect(screen.getByTestId('admission-bulk-admit')).toBeDisabled();
  });

  it('counts per organization, and each count opens that organization\'s set', async () => {
    render(listElement());
    const summary = await screen.findByTestId('admission-org-counts');
    expect(within(summary).getByTestId(`admission-org-${ORG_A}`)).toHaveTextContent(/Org A.*Admitted 1.*Proposed 1/);
    expect(within(summary).getByTestId(`admission-org-${ORG_B}`)).toHaveTextContent(/Org B.*Proposed 1/);
    fireEvent.click(within(summary).getByTestId(`admission-org-${ORG_B}-proposed`));
    await waitFor(() => expect(screen.queryByText('a-proposed')).toBeNull());
    expect(screen.getByText('b-proposed')).toBeTruthy();
    expect(window.location.hash).toContain('admission=proposed');
    expect(window.location.hash).toContain(`admissionOrg=${ORG_B}`);
    // The group-wide count drops the organization narrowing.
    fireEvent.click(screen.getByTestId('admission-filter-proposed'));
    expect(await screen.findByText('a-proposed')).toBeTruthy();
    expect(window.location.hash).not.toContain('admissionOrg=');
  });

  it('opens with the organization named in the hash', async () => {
    window.history.replaceState(null, '', `/devices#admission=proposed&admissionOrg=${ORG_B}`);
    render(listElement());
    // Until the server answers, the list shows the group's members.
    await screen.findByTestId('admission-org-counts');
    expect(screen.getByText('b-proposed')).toBeTruthy();
    expect(screen.queryByText('a-proposed')).toBeNull();
  });

  it('ignores a named organization the list has no counts for', async () => {
    window.history.replaceState(null, '', '/devices#admission=proposed&admissionOrg=cccccccc-cccc-4ccc-8ccc-cccccccccccc');
    render(listElement());
    await screen.findByTestId('admission-org-counts');
    expect(screen.getByText('a-proposed')).toBeTruthy();
    expect(screen.getByText('b-proposed')).toBeTruthy();
    expect(screen.getByTestId('admission-filter-proposed')).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows an error for a 403 that is not the API\'s answer', async () => {
    listAnswer = () => new Response('<html>blocked</html>', { status: 403 });
    render(listElement());
    expect(await screen.findByTestId('admission-review-error')).toHaveTextContent('403');
  });

  it('keeps a zero count visible while its organization is the one shown', async () => {
    window.history.replaceState(null, '', `/devices#admission=admitted&admissionOrg=${ORG_B}`);
    render(listElement());
    const chip = await screen.findByTestId(`admission-org-${ORG_B}-admitted`);
    expect(chip).toHaveTextContent('Admitted 0');
    expect(chip).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps the group and admission filter for a switch to all organizations', async () => {
    h.org.currentOrgId = ORG_A;
    h.org.allOrgs = false;
    const hash = `filter=${encodeURIComponent(GROUP)}&admission=proposed`;
    window.history.replaceState(null, '', `/devices#${hash}`);
    const view = render(listElement());
    await screen.findByTestId('admission-select-all-orgs');
    await waitFor(() => expect(orgSwitchKeptHash()).toBe(hash));
    view.unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('keeps the review list out of a single-organization view when the check fails', async () => {
    h.org.currentOrgId = ORG_A;
    h.org.allOrgs = false;
    listAnswer = () => json(500, { error: 'boom' });
    window.history.replaceState(null, '', '/devices#admission=proposed');
    render(listElement());
    expect(await screen.findByTestId('admission-check-error')).toHaveTextContent('boom');
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Admission' })).toBeNull();
    expect(window.location.hash).toContain('admission=proposed');
    listAnswer = () => json(200, review());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('admission-select-all-orgs')).toBeTruthy();
  });

  it('omits per-organization counts when only part of the list was read', async () => {
    listAnswer = () => {
      const page = review();
      const many = Array.from({ length: 10_001 }, (_, i) => ({ ...page.data[0]!, id: id(1000 + i) }));
      return json(200, { ...page, data: many });
    };
    render(listElement());
    expect(await screen.findByTestId('admission-truncated-note')).toBeTruthy();
    expect(screen.queryByTestId('admission-org-counts')).toBeNull();
  });

  it('asks for all organizations before reviewing when one organization is selected', async () => {
    h.org.currentOrgId = ORG_A;
    h.org.allOrgs = false;
    render(listElement());
    expect(await screen.findByTestId('admission-select-all-orgs')).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: 'Admission' })).toBeNull();
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    expect(admissionCalls()).toHaveLength(1);
    expect(admissionCalls()[0]![0]).toContain('limit=1');
  });

  it('says nothing to a refused caller with one organization selected', async () => {
    h.org.currentOrgId = ORG_A;
    h.org.allOrgs = false;
    listAnswer = () => json(403, { error: DENIED });
    render(listElement());
    await waitFor(() => expect(admissionCalls()).toHaveLength(1));
    expect(screen.queryByTestId('admission-select-all-orgs')).toBeNull();
    expect(screen.getByText('a-admitted')).toBeTruthy();
  });

  it('shows nothing of the list until the server has answered', async () => {
    let answer!: (response: Response) => void;
    listAnswer = () => new Promise<Response>((resolve) => { answer = resolve; }) as never;
    render(listElement());
    await waitFor(() => expect(admissionCalls()).toHaveLength(1));
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Admission' })).toBeNull();
    await act(async () => { answer(json(403, { error: DENIED })); });
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
  });

  it.each([
    ['refused', true, () => json(403, { error: DENIED })],
    ['one organization selected', false, () => json(200, review())],
  ] as const)('treats a group that is not listed as partner-wide once its owner is read (%s)', async (_name, fleet, answer) => {
    if (!fleet) Object.assign(h.org, { currentOrgId: ORG_A, allOrgs: false });
    listAnswer = answer;
    render(listElement(false));
    await waitFor(() => expect(admissionCalls()).toHaveLength(1));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('admission-review-error')).toBeNull();
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    if (!fleet) expect(admissionCalls()[0]![0]).toContain('limit=1');
  });
});
