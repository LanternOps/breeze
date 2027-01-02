/**
 * A reviewed device group's review list in the shared device list (#14079):
 * the Admission column, the state filter with its counts, and the review
 * decisions on a row, on ticked rows and on "all matching". Ported from
 * `DeviceList.admission.test.tsx` and `DeviceList.admission.partner.test.tsx`
 * (the old list), each behaviour by the same name where it has one.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery, DeviceSummary, FilterCondition, FilterConditionGroup, GroupAdmissionState } from '@breeze/shared';

import '../../../lib/i18n';
import { navigateTo } from '../../../lib/navigation';
import { orgSwitchKeptHash } from '../../../lib/orgSwitch';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { EMPTY_LIST_HASH_STATE, parseListHash, writeListHash } from '../../shared/list/useListHashState';
import { showToast } from '../../shared/Toast';
import { reviewListHref } from '../admissions/admissionHash';
import { groupReference } from '../deviceGroupMenuData';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
import { json, serveDeviceList, summary, uuid } from './deviceListTestKit';

const h = vi.hoisted(() => ({ granted: new Set<string>() }));
vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => h.granted.has(`${r}:${a}`) }),
  hasPermission: (_p: unknown, r: string, a: string) => h.granted.has(`${r}:${a}`),
}));
const GROUP = '22222222-2222-4222-8222-222222222222';
const OTHER_GROUP = '33333333-3333-4333-8333-333333333333';
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({ value, onChange }: { value: FilterConditionGroup | null; onChange(next: FilterConditionGroup | null): void }) => (
    <div data-testid="toolbar-stub" data-filter={JSON.stringify(value)}>
      <button type="button" data-testid="toolbar-clear" onClick={() => onChange(null)} />
      {['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'].map((id, i) => (
        <button key={id} type="button" data-testid={`toolbar-group-${i + 1}`}
          onClick={() => onChange({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: id }] })} />
      ))}
    </div>
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'devices-list-v2';
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

interface Row { n: number; host: string; org: string; state: GroupAdmissionState | null; member: boolean; decidedBy?: string }
const ORG_FLEET: Row[] = [
  { n: 1, host: 'admitted-box', org: ORG_A, state: 'admitted', member: true },
  { n: 2, host: 'proposed-box', org: ORG_A, state: 'proposed', member: true },
  { n: 3, host: 'leaving-box', org: ORG_A, state: 'removal_proposed', member: false, decidedBy: 'Dana Reyes' },
  { n: 4, host: 'plain-box', org: ORG_A, state: null, member: false },
];
const PARTNER_FLEET: Row[] = [
  { n: 1, host: 'a-admitted', org: ORG_A, state: 'admitted', member: true },
  { n: 2, host: 'a-proposed', org: ORG_A, state: 'proposed', member: true },
  { n: 3, host: 'b-proposed', org: ORG_B, state: 'proposed', member: true },
];
const orgName = (id: string) => (id === ORG_A ? 'Org A' : 'Org B');

let fleet: Row[];
let revision: number;
/** The revision of a row, when it is not the list's. */
let rowRevision: (row: Row) => number;
let source: 'admissions' | 'members';
let reviewAnswer: () => Response | Promise<Response>;
let groupAnswer: () => Response | Promise<Response>;
let decisionAnswer: (body: { action: string; deviceIds: string[]; groupRevision: number }) => Response;
let resolutionAnswer: (body: { action: string; query: DeviceListQuery; excluded: string[] }) => Response;
let total: number | null;
let preflightOverCap: boolean;
/** Every group is reviewed, each with a review list of its own. */
let everyGroupReviewed: boolean;

const COUNT_KEY = { admitted: 'admitted', proposed: 'proposed', removal_proposed: 'removalProposed', dismissed: 'dismissed', pinned_unmatched: 'pinnedUnmatched' } as const;
function countsOf(rows: Row[]) {
  const counts = { admitted: 0, proposed: 0, removalProposed: 0, dismissed: 0, pinnedUnmatched: 0 };
  for (const row of rows) if (row.state) counts[COUNT_KEY[row.state]] += 1;
  return counts;
}
const reviewPage = (partnerWide = false) => json({
  data: [], nextCursor: null, counts: countsOf(fleet), groupRevision: revision,
  ...(partnerWide ? { orgCounts: [ORG_A, ORG_B].map((id) => ({ orgId: id, orgName: orgName(id), counts: countsOf(fleet.filter((r) => r.org === id)) })) } : {}),
});

const conditions = (q: DeviceListQuery) => (q.filter?.conditions ?? []) as FilterCondition[];
const admissionOf = (q: DeviceListQuery) => q.include?.find((p) => p.name === 'admission');

function serve() {
  return serveDeviceList(
    fetchMock,
    (q) => {
      const state = conditions(q).find((c) => c.field === 'admission.state')?.value;
      const group = conditions(q).find((c) => c.field === 'groupId')?.value ?? q.scope.groupIds?.[0];
      if (state && !admissionOf(q)) return json({ error: 'Unknown filter field: admission.state', code: 'INVALID_LIST_QUERY' }, 400);
      const rows = fleet
        .filter((r) => (state ? r.state === state : group ? r.member : true))
        .filter((r) => !q.scope.orgIds || q.scope.orgIds.includes(r.org))
        .map((r): DeviceSummary => summary(r.n, {
          hostname: r.host, orgId: r.org, orgName: orgName(r.org), siteName: 'Head Office', enrolledAt: '2026-11-20T09:30:00Z', lastSeenAt: '2026-12-01T10:00:00Z',
          ...(admissionOf(q) ? { projections: { admission: {
            state: r.state, ruleMatches: r.member, groupRevision: r.state ? rowRevision(r) : null,
            decidedBy: r.decidedBy ? { id: 'u9', name: r.decidedBy } : null, decidedAt: r.decidedBy ? '2026-12-02T08:00:00.000Z' : null,
          } } } : {}),
        }));
      return { rows, total: total ?? rows.length };
    },
    (url, body) => {
      if (url === '/groups/execution-verdicts') {
        return json({ data: (body as { groupIds: string[] }).groupIds.map((groupId) => ({ groupId, execution: (groupId === GROUP || everyGroupReviewed) && source === 'admissions'
          ? { source: 'admissions', fields: ['hostname'], memberCount: 1, admitted: 1, proposed: 1, removalProposed: 1 }
          : { source: 'members', memberCount: 1 } })) });
      }
      if (url === `/device-groups/${GROUP}`) return groupAnswer();
      if (url.startsWith(`/groups/${GROUP}/admissions`) || (everyGroupReviewed && url.startsWith(`/groups/${OTHER_GROUP}/admissions`))) return body ? decisionAnswer(body as never) : reviewAnswer();
      if (url === '/devices/query/targets') {
        const b = body as { countOnly?: true; actions?: string[]; action: string; query: DeviceListQuery; excluded: string[] };
        if (!b.countOnly) return resolutionAnswer(b);
        return json({ counts: Object.fromEntries((b.actions ?? []).map((id) => [id, { eligible: preflightOverCap ? 1001 : 2, overCap: preflightOverCap, blockReason: null }])) });
      }
      return undefined;
    },
  );
}
type Server = ReturnType<typeof serve>;

const ORG_GROUP = { id: GROUP, orgId: ORG_A, name: 'Finance laptops', type: 'dynamic', deviceCount: 2 };
const PARTNER_GROUP = { id: GROUP, orgId: null, name: 'All laptops', type: 'dynamic', deviceCount: 3 };
const ALL = { scope: 'all' } as const;
const ONE_ORG = { scope: 'org', orgId: ORG_A } as const;

function view(groups: unknown[], overrides: Partial<DeviceListViewProps> = {}) {
  return (
    <DeviceListView context={ALL} handlers={{ reboot: vi.fn() }} onMatchingTargets={onMatchingTargets} messagingEnabled={false}
      groupReview toolbarOptions={{ groups } as never} {...overrides} />
  );
}
const onMatchingTargets = vi.fn();
const renderView = (groups: unknown[] = [ORG_GROUP], overrides: Partial<DeviceListViewProps> = {}) => render(view(groups, overrides));

const openGroup = (extra = '', groupId = GROUP) => {
  const hash = writeListHash('', { ...EMPTY_LIST_HASH_STATE, filter: groupReference(groupId) });
  window.history.replaceState(null, '', `/devices${hash}${extra}`);
};
const agent = (n: number) => `agent:${uuid(n)}`;
/** The table's cell: each row is also drawn as a phone card. */
const cell = (n: number) => document.querySelector<HTMLElement>(`tbody [data-testid="admission-cell-${uuid(n)}"]`);
/** The row is shown with its review state (the rows before it carry none, and no decision applies to them). */
const reviewed = (n: number) => waitFor(() => {
  expect(cell(n)).not.toBeNull();
  expect(cell(n)!.textContent).not.toContain('—');
});
const inTable = (testId: string) => within(screen.getByTestId(`${LIST}-table`).querySelector('tbody')!).getByTestId(testId);
const openMenu = (n: number) => fireEvent.click(inTable(`${LIST}-menu-${agent(n)}`));
const reviewReads = (server: Server) => server.calls.filter((c) => c.url.includes('/admissions') && !c.body);
const decisions = (server: Server) => server.calls.filter((c) => c.url.includes('/admissions') && c.body).map((c) => c.body as { action: string; deviceIds: string[]; groupRevision: number });
const lastQuery = (server: Server) => server.queries.at(-1)!;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const tick = (n: number) => fireEvent.click(screen.getByTestId(`${LIST}-table-select-${agent(n)}`));
const bulk = (id: string) => screen.findByTestId(`${LIST}-bulk-action-${id}`);

beforeEach(() => {
  h.granted = new Set(['devices:read', 'devices:write', 'devices:execute']);
  fleet = ORG_FLEET;
  revision = 4;
  rowRevision = () => revision;
  source = 'admissions';
  total = null;
  preflightOverCap = false;
  everyGroupReviewed = false;
  reviewAnswer = () => reviewPage();
  groupAnswer = () => json({ data: { id: GROUP, orgId: null, ownerScope: 'partner' } });
  decisionAnswer = (b) => json({ results: b.deviceIds.map((deviceId) => ({ deviceId, outcome: 'ok' })), groupRevision: revision });
  resolutionAnswer = () => json({}, 500);
  fetchMock.mockReset();
  onMatchingTargets.mockReset();
  vi.mocked(showToast).mockReset();
  window.localStorage.clear();
  openGroup();
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});
afterEach(() => cleanup());

describe('DeviceListView: review list of a reviewed group', () => {
  it('adds the Admission column and the five-state filter with counts', async () => {
    const server = serve();
    renderView();
    await waitFor(() => expect(screen.getByTestId('admission-filter-proposed')).toHaveTextContent('Proposal 1'));
    expect(await screen.findByRole('columnheader', { name: 'Admission' })).toBeTruthy();
    expect(screen.getByTestId('admission-filter-all')).toHaveTextContent('All members');
    for (const [state, label] of [
      ['admitted', 'Admitted 1'], ['removal_proposed', 'Proposed for removal 1'],
      ['dismissed', 'Dismissed 0'], ['pinned_unmatched', 'Pinned, not matched 0'],
    ]) expect(screen.getByTestId(`admission-filter-${state}`)).toHaveTextContent(label!);
    expect(screen.getByTestId('admission-filter-all')).toHaveAttribute('aria-pressed', 'true');
    // The counts are one read, not the whole list.
    expect(reviewReads(server).map((c) => c.url)).toEqual([`/groups/${GROUP}/admissions?limit=1`]);
    await waitFor(() => expect(admissionOf(lastQuery(server))).toEqual({ name: 'admission', args: { groupId: GROUP } }));
    expect(lastQuery(server).filter).toEqual(groupReference(GROUP));
  });

  it('opens a state set from its count, including a device that left the members', async () => {
    const server = serve();
    renderView();
    await waitFor(() => expect(cell(1)).toHaveTextContent('Admitted'));
    expect(screen.queryByText('leaving-box')).toBeNull();
    fireEvent.click(screen.getByTestId('admission-filter-removal_proposed'));
    await waitFor(() => expect(cell(3)).toHaveTextContent('Proposed for removal'));
    expect(cell(1)).toBeNull();
    expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [{ field: 'admission.state', operator: 'equals', value: 'removal_proposed' }] });
    expect(window.location.hash).toContain('admission=removal_proposed');
    expect(screen.getByTestId('admission-filter-removal_proposed')).toHaveAttribute('aria-pressed', 'true');
    // The group stays the list's filter: the toolbar and a copied link still name it.
    expect(parseListHash(window.location.hash).filter).toEqual(groupReference(GROUP));
    fireEvent.click(screen.getByTestId('admission-filter-all'));
    await waitFor(() => expect(cell(3)).toBeNull());
    await reviewed(1);
    expect(window.location.hash).not.toContain('admission=');
  });

  it('a state filter keeps a preset\'s conditions', async () => {
    const server = serve();
    openGroup('&admission=proposed');
    renderView([ORG_GROUP], { preset: { label: 'Windows', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } } });
    await reviewed(2);
    expect(lastQuery(server).filter?.conditions).toEqual([
      { field: 'osType', operator: 'equals', value: 'windows' }, { field: 'admission.state', operator: 'equals', value: 'proposed' },
    ]);
  });

  it('opens the link of a count (the old hash keys) on that state', async () => {
    serve();
    window.history.replaceState(null, '', reviewListHref(GROUP, 'proposed'));
    renderView();
    await waitFor(() => expect(cell(2)).toHaveTextContent('Proposal'));
    expect(cell(1)).toBeNull();
    expect(screen.getByTestId('admission-filter-proposed')).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.hash).toContain('admission=proposed');
  });

  it('a state filter starts on page one and clears the selection; a linked page is kept', async () => {
    const server = serve();
    total = 120;
    openGroup('&admission=proposed&page=2');
    renderView();
    await waitFor(() => expect(admissionOf(lastQuery(server))).toBeTruthy());
    expect(lastQuery(server).page).toBe(2);
    await reviewed(2);
    tick(2);
    expect(await screen.findByTestId(`${LIST}-bulk`)).toBeTruthy();
    fireEvent.click(screen.getByTestId('admission-filter-admitted'));
    await reviewed(1);
    expect(lastQuery(server).page).toBe(1);
    expect(window.location.hash).not.toContain('page=');
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
  });

  it('shows the state, device id, enrollment and who decided in the cell', async () => {
    serve();
    renderView();
    await waitFor(() => expect(cell(1)).toHaveTextContent('Admitted'));
    expect(cell(1)).toHaveTextContent(/Enrolled/);
    expect(within(cell(1)!).getByTitle(uuid(1))).toBeTruthy();
    const row = cell(1)!.closest('tr')!;
    expect(row).toHaveTextContent('Org A');
    expect(row).toHaveTextContent('Head Office');
    fireEvent.click(screen.getByTestId('admission-filter-removal_proposed'));
    await waitFor(() => expect(cell(3)).toHaveTextContent('Dana Reyes'));
  });

  it('names the device-reported fields that make the group reviewed', async () => {
    serve();
    renderView();
    expect(await screen.findByTestId('admission-reported-note')).toHaveTextContent(/Hostname.*reported by the device/);
  });

  it('an ordinary group adds no column, no bar and no admissions request', async () => {
    source = 'members';
    const server = serve();
    renderView();
    await waitFor(() => expect(server.calls.some((c) => c.url === '/groups/execution-verdicts')).toBe(true));
    await settle();
    expect(screen.queryByRole('columnheader', { name: 'Admission' })).toBeNull();
    expect(screen.queryByTestId('admission-filter-all')).toBeNull();
    expect(reviewReads(server)).toHaveLength(0);
    expect(server.queries.some(admissionOf)).toBe(false);
  });

  it('no group chosen, or a list without group review: no request at all', async () => {
    const server = serve();
    window.history.replaceState(null, '', '/devices');
    const first = renderView();
    await screen.findByTestId(`${LIST}-table`);
    await settle();
    first.unmount();
    openGroup();
    renderView([ORG_GROUP], { groupReview: false });
    await screen.findByTestId(`${LIST}-table`);
    await settle();
    expect(server.calls.filter((c) => c.url.startsWith('/groups'))).toHaveLength(0);
    expect(screen.queryByTestId('admission-filter-all')).toBeNull();
  });

  it('does not start a review if the selected group changes while its owner loads', async () => {
    let answer!: (response: Response) => void;
    groupAnswer = () => new Promise<Response>((resolve) => { answer = resolve; });
    const server = serve();
    renderView([]);
    await waitFor(() => expect(answer).toBeDefined());
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    fireEvent.click(screen.getByTestId('toolbar-group-2'));
    await act(async () => { answer(json({ data: { id: GROUP, orgId: ORG_A } })); });
    await settle();
    expect(reviewReads(server)).toHaveLength(0);
  });

  it('keeps a deep-linked state filter while the missing organization group loads', async () => {
    groupAnswer = () => json({ data: { id: GROUP, orgId: ORG_A } });
    openGroup('&admission=proposed');
    const server = serve();
    renderView([]);
    await reviewed(2);
    expect(window.location.hash).toContain('admission=proposed');
    expect(reviewReads(server)).toHaveLength(1);
  });

  it('shows the reason when the group or its review list cannot be read', async () => {
    groupAnswer = () => json({ error: 'Site access denied' }, 403);
    serve();
    const first = renderView([]);
    expect(await screen.findByTestId('admission-review-error')).toHaveTextContent('Site access denied');
    first.unmount();
    reviewAnswer = () => json({ error: 'boom' }, 500);
    renderView();
    expect(await screen.findByTestId('admission-review-error')).toHaveTextContent('boom');
    expect(screen.getByTestId('admission-filter-proposed')).not.toHaveTextContent(/\d/);
    reviewAnswer = () => reviewPage();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('admission-filter-proposed')).toHaveTextContent('Proposal 1'));
  });

  it('does not infer an owner from a group detail with no orgId', async () => {
    groupAnswer = () => json({ data: { id: GROUP } });
    const server = serve();
    renderView([]);
    expect(await screen.findByTestId('admission-review-error')).toBeTruthy();
    expect(reviewReads(server)).toHaveLength(0);
  });

  it('drops a state filter in the hash when the chosen group is not reviewed', async () => {
    openGroup('&admission=proposed');
    source = 'members';
    const server = serve();
    renderView();
    await waitFor(() => expect(window.location.hash).not.toContain('admission='));
    expect(screen.getAllByText('admitted-box').length).toBeGreaterThan(0);
    expect(server.queries.some(admissionOf)).toBe(false);
  });

  it('starts the next reviewed group on all members after leaving a filtered one', async () => {
    serve();
    renderView();
    fireEvent.click(await screen.findByTestId('admission-filter-proposed'));
    await waitFor(() => expect(cell(1)).toBeNull());
    fireEvent.click(screen.getByTestId('toolbar-group-2'));
    await waitFor(() => expect(screen.queryByTestId('admission-review-bar')).toBeNull());
    fireEvent.click(screen.getByTestId('toolbar-group-1'));
    await waitFor(() => expect(screen.getByTestId('admission-filter-all')).toHaveAttribute('aria-pressed', 'true'));
    await reviewed(1);
  });
});

describe('DeviceListView: review decisions', () => {
  it('admits from a row after a confirm naming the count and the group, then reads the list and the counts again', async () => {
    const server = serve();
    renderView();
    await reviewed(2);
    openMenu(2);
    fireEvent.click(await screen.findByTestId(`${LIST}-action-group-admit-${agent(2)}`));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Admit 1 device to Finance laptops?');
    expect(decisions(server)).toHaveLength(0);
    const queries = server.queries.length;
    fireEvent.click(screen.getByTestId('admission-bulk-confirm'));
    await waitFor(() => expect(decisions(server)).toEqual([{ action: 'admit', deviceIds: [uuid(2)], groupRevision: 4 }]));
    await waitFor(() => expect(reviewReads(server)).toHaveLength(2));
    await waitFor(() => expect(server.queries.length).toBeGreaterThan(queries));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '1 admitted' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a row menu offers the decisions its state allows and no other', async () => {
    serve();
    renderView();
    await reviewed(1);
    openMenu(1);
    expect(await screen.findByTestId(`${LIST}-action-group-remove-${agent(1)}`)).toBeTruthy();
    for (const id of ['admit', 'dismiss', 'keep', 'undismiss']) expect(screen.queryByTestId(`${LIST}-action-group-${id}-${agent(1)}`)).toBeNull();
  });

  it('sends only the ticked devices in a state the decision applies to', async () => {
    const server = serve();
    renderView();
    await reviewed(2);
    tick(1);
    tick(2);
    const dismiss = await bulk('group-dismiss');
    expect(dismiss).toHaveAttribute('title', expect.stringMatching(/1.*2/));
    fireEvent.click(dismiss);
    await waitFor(() => expect(decisions(server)).toEqual([{ action: 'dismiss', deviceIds: [uuid(2)], groupRevision: 4 }]));
    // A decision clears the selection.
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull());
  });

  it('the bulk bar shows all five decisions inline, in their order, with the rest under More (#14316)', async () => {
    serve();
    renderView();
    await reviewed(2);
    tick(2);
    const bar = await screen.findByTestId(`${LIST}-bulk`);
    await bulk('group-admit');
    const inline = Array.from(bar.querySelectorAll<HTMLElement>(`:scope > [data-testid^="${LIST}-bulk-action-"]`)).map((el) => el.dataset.testid);
    expect(inline).toEqual(['admit', 'dismiss', 'remove', 'keep', 'undismiss'].map((id) => `${LIST}-bulk-action-group-${id}`));
    // A decision the ticked rows do not take stays disabled with its reason.
    expect(screen.getByTestId(`${LIST}-bulk-action-group-undismiss`)).toHaveAttribute('aria-disabled', 'true');
    // The page's own actions follow under More.
    expect(within(bar).getByTestId(`${LIST}-bulk-more`)).toBeInTheDocument();
  });

  it('outside a review the bulk bar keeps three actions inline (#14316)', async () => {
    source = 'members';
    serve();
    renderView([ORG_GROUP], {
      handlers: { reboot: vi.fn(), wake: vi.fn(), 'maintenance-on': vi.fn(), 'maintenance-off': vi.fn(), 'move-site': vi.fn() },
    });
    await screen.findByTestId(`${LIST}-table-select-${agent(1)}`);
    tick(1);
    const bar = await screen.findByTestId(`${LIST}-bulk`);
    await waitFor(() => expect(within(bar).getByTestId(`${LIST}-bulk-more`)).toBeInTheDocument());
    expect(bar.querySelectorAll(`:scope > [data-testid^="${LIST}-bulk-action-"]`)).toHaveLength(3);
  });

  it('remove asks first; keep and undo dismissal do not', async () => {
    fleet = [...ORG_FLEET, { n: 5, host: 'dismissed-box', org: ORG_A, state: 'dismissed', member: true }];
    const server = serve();
    renderView();
    fireEvent.click(await screen.findByTestId('admission-filter-removal_proposed'));
    await reviewed(3);
    openMenu(3);
    fireEvent.click(await screen.findByTestId(`${LIST}-action-group-keep-${agent(3)}`));
    await waitFor(() => expect(decisions(server).map((d) => d.action)).toEqual(['keep']));
    await reviewed(3);
    tick(3);
    fireEvent.click(await bulk('group-remove'));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Remove 1 device from Finance laptops?');
    fireEvent.click(screen.getByTestId('admission-bulk-confirm'));
    await waitFor(() => expect(decisions(server).map((d) => d.action)).toEqual(['keep', 'remove']));
    fireEvent.click(screen.getByTestId('admission-filter-dismissed'));
    await reviewed(5);
    openMenu(5);
    fireEvent.click(await screen.findByTestId(`${LIST}-action-group-undismiss-${agent(5)}`));
    await waitFor(() => expect(decisions(server).at(-1)).toEqual({ action: 'undismiss', deviceIds: [uuid(5)], groupRevision: 4 }));
  });

  it.each([['devices:execute'], ['devices:write']])('offers no decision without %s', async (missing) => {
    h.granted.delete(missing);
    serve();
    renderView();
    await reviewed(2);
    tick(2);
    await screen.findByTestId(`${LIST}-bulk`);
    expect(screen.queryByTestId(`${LIST}-bulk-action-group-admit`)).toBeNull();
    // A user who may run no row action has no row menu at all.
    const menu = screen.queryAllByTestId(`${LIST}-menu-${agent(2)}`)[0];
    if (menu) fireEvent.click(menu);
    await settle();
    expect(document.querySelector(`[data-testid^="${LIST}-action-group-"]`)).toBeNull();
    expect(screen.getByTestId('admission-filter-proposed')).toBeTruthy();
  });

  it('ticked rows read under two revisions of the rule are not decided: the list is read again', async () => {
    fleet = [ORG_FLEET[1]!, { ...ORG_FLEET[1]!, n: 6, host: 'newer-box' }];
    rowRevision = (row) => (row.n === 6 ? 5 : 4);
    const server = serve();
    renderView();
    await reviewed(6);
    tick(2);
    tick(6);
    fireEvent.click(await bulk('group-admit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(decisions(server)).toHaveLength(0);
    await waitFor(() => expect(reviewReads(server)).toHaveLength(2));
  });

  it('a stale revision answered by the server reads the list again', async () => {
    decisionAnswer = () => json({ error: 'changed', code: 'GROUP_REVISION_CHANGED', currentRevision: 5 }, 409);
    const server = serve();
    renderView();
    await reviewed(2);
    tick(2);
    fireEvent.click(await bulk('group-dismiss'));
    await waitFor(() => expect(reviewReads(server)).toHaveLength(2));
  });

  it('shows the server\'s reason on disabled actions when the caller may read but not decide', async () => {
    decisionAnswer = () => json({ error: 'Requires access to every organization' }, 403);
    const server = serve();
    renderView();
    await reviewed(2);
    tick(2);
    fireEvent.click(await bulk('group-dismiss'));
    await waitFor(async () => expect(await bulk('group-admit')).toHaveAttribute('title', 'Requires access to every organization'));
    expect(await bulk('group-admit')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(await bulk('group-admit'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(decisions(server)).toHaveLength(1);
  });
});

describe('DeviceListView: review decisions on all matching', () => {
  const target = (n: number, name: string, orgId: string) => ({ id: uuid(n), name, orgName: orgName(orgId), siteName: 'Head Office', enrolledAt: '2026-11-20T09:30:00Z', state: 'proposed' });
  const resolved = (overrides: Record<string, unknown> = {}) => json({
    eligibleIds: [uuid(2), uuid(50)], eligibleCount: 2, maxTargets: 1000, overCap: false, blockReason: null,
    skipped: { admissionState: 3 }, deviceReportedFields: ['hostname'], groupRevision: 4,
    reviewDevices: [target(2, 'proposed-box', ORG_A), target(50, 'unseen-box', ORG_B)], ...overrides,
  });
  const selectAllMatching = async () => {
    await reviewed(2);
    fireEvent.click(await screen.findByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
  };
  beforeEach(() => { total = 90; openGroup('&admission=proposed'); });

  it('lists the exact devices the server resolved, says what chose them, and decides on those', async () => {
    resolutionAnswer = () => resolved();
    const server = serve();
    renderView();
    await selectAllMatching();
    const admit = await bulk('group-admit');
    await waitFor(() => expect(admit).not.toHaveAttribute('aria-disabled', 'true'));
    // Decisions on ticked rows only are not offered for everything matching.
    for (const id of ['remove', 'keep', 'undismiss']) expect(screen.queryByTestId(`${LIST}-bulk-action-group-${id}`)).toBeNull();
    fireEvent.click(admit);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Admit 2 devices to Finance laptops?');
    expect(dialog).toHaveTextContent('Jobs on this group will run on them.');
    const list = within(dialog).getByTestId(`${LIST}-matching-devices`);
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(list).toHaveTextContent(/unseen-box.*Org B.*Head Office.*Enrolled/);
    // Two devices with the same name, site and enrollment time are told apart by their id.
    expect(within(list).getByTitle(uuid(50))).toHaveTextContent(uuid(50).slice(0, 8));
    expect(screen.getByTestId(`${LIST}-matching-device-reported`)).toHaveTextContent(/Hostname/);
    expect(screen.getByTestId(`${LIST}-matching-skipped-admissionState`)).toHaveTextContent('3');
    const counted = server.calls.find((c) => c.url === '/devices/query/targets' && (c.body as { countOnly?: true }).countOnly)!.body as { actions: string[]; query: DeviceListQuery };
    expect(counted.actions).toEqual(expect.arrayContaining(['group-admit', 'group-dismiss']));
    expect(admissionOf(counted.query)).toEqual({ name: 'admission', args: { groupId: GROUP } });
    const request = server.calls.find((c) => c.url === '/devices/query/targets' && !(c.body as { countOnly?: true }).countOnly)!.body as { action: string; query: DeviceListQuery };
    expect(request.action).toBe('group-admit');
    expect(admissionOf(request.query)).toEqual({ name: 'admission', args: { groupId: GROUP } });
    expect(request.query.filter).toEqual({ operator: 'AND', conditions: [{ field: 'admission.state', operator: 'equals', value: 'proposed' }] });
    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(decisions(server)).toEqual([{ action: 'admit', deviceIds: [uuid(2), uuid(50)], groupRevision: 4 }]));
    expect(onMatchingTargets).not.toHaveBeenCalled();
    await waitFor(() => expect(reviewReads(server)).toHaveLength(2));
  });

  it('over the cap: disabled before the click, and nothing to confirm when it is crossed by then', async () => {
    resolutionAnswer = () => resolved({ overCap: true, eligibleIds: [], reviewDevices: [], eligibleCount: 1001 });
    const server = serve();
    const first = renderView();
    await selectAllMatching();
    await waitFor(async () => expect(await bulk('group-admit')).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(await bulk('group-admit'));
    expect(await screen.findByTestId(`${LIST}-matching-blocked`)).toHaveTextContent('1,000');
    const confirm = screen.getByTestId(`${LIST}-matching-confirm-button`);
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirm);
    await settle();
    expect(decisions(server)).toHaveLength(0);
    first.unmount();
    preflightOverCap = true;
    renderView();
    await selectAllMatching();
    await waitFor(async () => expect((await bulk('group-admit')).getAttribute('title')).toMatch(/1,000.*1,001/));
    expect(await bulk('group-admit')).toHaveAttribute('aria-disabled', 'true');
  });

  it('a set that arrives after the list moved to another reviewed group is never decided there', async () => {
    everyGroupReviewed = true;
    let answer!: (response: Response) => void;
    resolutionAnswer = (() => new Promise<Response>((resolve) => { answer = resolve; })) as never;
    const server = serve();
    renderView([ORG_GROUP, { ...ORG_GROUP, id: OTHER_GROUP, name: 'Other laptops' }]);
    await selectAllMatching();
    await waitFor(async () => expect(await bulk('group-admit')).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(await bulk('group-admit'));
    await waitFor(() => expect(answer).toBeDefined());
    fireEvent.click(screen.getByTestId('toolbar-group-2'));
    await waitFor(() => expect(admissionOf(lastQuery(server))).toEqual({ name: 'admission', args: { groupId: OTHER_GROUP } }));
    // Same revision number as the other group's rows: only the group tells them apart.
    await act(async () => { answer(resolved()); });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(decisions(server)).toHaveLength(0);
  });

  it('a question about one state closes when another state is chosen', async () => {
    everyGroupReviewed = true;
    resolutionAnswer = () => resolved();
    const server = serve();
    renderView();
    await selectAllMatching();
    const dismiss = await bulk('group-dismiss');
    await waitFor(() => expect(dismiss).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(dismiss);
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByTestId('admission-filter-removal_proposed'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(decisions(server)).toHaveLength(0);
  });

  it('a question about one group closes when the list moves to another, and does not come back with the group', async () => {
    everyGroupReviewed = true;
    resolutionAnswer = () => resolved();
    const server = serve();
    renderView([ORG_GROUP, { ...ORG_GROUP, id: OTHER_GROUP, name: 'Other laptops' }]);
    const moveTo = async (groupId: string) => {
      fireEvent.click(screen.getByTestId(`toolbar-group-${groupId === GROUP ? 1 : 2}`));
      await waitFor(() => expect(admissionOf(lastQuery(server))).toEqual({ name: 'admission', args: { groupId } }));
      await settle();
    };
    await selectAllMatching();
    const dismiss = await bulk('group-dismiss');
    await waitFor(() => expect(dismiss).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(dismiss);
    await screen.findByRole('dialog');
    await moveTo(OTHER_GROUP);
    expect(screen.queryByRole('dialog')).toBeNull();

    await moveTo(GROUP);
    await reviewed(2);
    openMenu(2);
    fireEvent.click(await screen.findByTestId(`${LIST}-action-group-admit-${agent(2)}`));
    await screen.findByRole('dialog');
    await moveTo(OTHER_GROUP);
    await moveTo(GROUP);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(decisions(server)).toHaveLength(0);
  });

  it('a decision confirmed while another one is being saved is not sent', async () => {
    resolutionAnswer = () => resolved();
    let save!: () => void;
    const answer = decisionAnswer;
    decisionAnswer = ((b: never) => new Promise<Response>((resolve) => { save = () => resolve(answer(b)); })) as never;
    const server = serve();
    renderView();
    await selectAllMatching();
    const dismiss = await bulk('group-dismiss');
    await waitFor(() => expect(dismiss).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(dismiss);
    await screen.findByRole('dialog');
    openMenu(2);
    fireEvent.click(await screen.findByTestId(`${LIST}-action-group-dismiss-${agent(2)}`));
    await waitFor(() => expect(decisions(server)).toHaveLength(1));
    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
    expect(decisions(server)).toHaveLength(1);
    await act(async () => { save(); });
  });

  it('a set resolved under another revision than the rows shown is not offered: the list is read again', async () => {
    resolutionAnswer = () => resolved({ groupRevision: 5 });
    const server = serve();
    renderView();
    await selectAllMatching();
    const dismiss = await bulk('group-dismiss');
    await waitFor(() => expect(dismiss).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(dismiss);
    await waitFor(() => expect(reviewReads(server)).toHaveLength(2));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
    expect(decisions(server)).toHaveLength(0);
  });
});

describe('DeviceListView: review list of a partner-wide group', () => {
  const DENIED = 'A partner-wide group\'s members are reviewed by the partner\'s operators';
  beforeEach(() => {
    fleet = PARTNER_FLEET;
    reviewAnswer = () => reviewPage(true);
  });

  it.each([true, false])('adds the column when the server answers the list (group listed: %s)', async (known) => {
    serve();
    renderView(known ? [PARTNER_GROUP] : []);
    await waitFor(() => expect(screen.getByTestId('admission-filter-proposed')).toHaveTextContent('Proposal 2'));
    expect(await screen.findByRole('columnheader', { name: 'Admission' })).toBeTruthy();
  });

  it('shows no column, bar, actions or error to a caller the list refuses', async () => {
    reviewAnswer = () => json({ error: DENIED }, 403);
    openGroup('&admission=proposed');
    const server = serve();
    renderView([PARTNER_GROUP]);
    await waitFor(() => expect(window.location.hash).not.toContain('admission='));
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Admission' })).toBeNull();
    tick(1);
    await screen.findByTestId(`${LIST}-bulk`);
    expect(screen.queryByTestId(`${LIST}-bulk-action-group-admit`)).toBeNull();
    expect(screen.queryByTestId('admission-review-error')).toBeNull();
    expect(server.queries.some(admissionOf)).toBe(false);
  });

  it.each([
    ['refused', ALL, () => json({ error: DENIED }, 403)],
    ['one organization selected', ONE_ORG, () => reviewPage(true)],
  ] as const)('treats a group that is not listed as partner-wide once its owner is read (%s)', async (_name, context, answer) => {
    reviewAnswer = answer;
    const server = serve();
    renderView([], { context });
    await waitFor(() => expect(reviewReads(server)).toHaveLength(1));
    await settle();
    expect(screen.queryByTestId('admission-review-error')).toBeNull();
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
  });

  it('keeps a zero count visible while its organization is the one shown', async () => {
    openGroup(`&admission=admitted&admissionOrg=${ORG_B}`);
    serve();
    renderView([PARTNER_GROUP]);
    const chip = await screen.findByTestId(`admission-org-${ORG_B}-admitted`);
    expect(chip).toHaveTextContent('Admitted 0');
    expect(chip).toHaveAttribute('aria-pressed', 'true');
  });

  it('counts per organization, and each count opens that organization\'s set', async () => {
    const server = serve();
    renderView([PARTNER_GROUP]);
    const counts = await screen.findByTestId('admission-org-counts');
    expect(within(counts).getByTestId(`admission-org-${ORG_A}`)).toHaveTextContent(/Org A.*Admitted 1.*Proposal 1/);
    expect(within(counts).getByTestId(`admission-org-${ORG_B}`)).toHaveTextContent(/Org B.*Proposal 1/);
    fireEvent.click(within(counts).getByTestId(`admission-org-${ORG_B}-proposed`));
    await reviewed(3);
    await waitFor(() => expect(cell(2)).toBeNull());
    expect(lastQuery(server).scope.orgIds).toEqual([ORG_B]);
    expect(window.location.hash).toContain('admission=proposed');
    expect(window.location.hash).toContain(`admissionOrg=${ORG_B}`);
    fireEvent.click(screen.getByTestId('admission-filter-proposed'));
    await reviewed(2);
    expect(window.location.hash).not.toContain('admissionOrg=');
  });

  it('opens with the organization named in the hash, and ignores one the list has no counts for', async () => {
    openGroup(`&admission=proposed&admissionOrg=${ORG_B}`);
    const server = serve();
    const first = renderView([PARTNER_GROUP]);
    await waitFor(() => expect(lastQuery(server).scope.orgIds).toEqual([ORG_B]));
    first.unmount();
    openGroup('&admission=proposed&admissionOrg=cccccccc-cccc-4ccc-8ccc-cccccccccccc');
    renderView([PARTNER_GROUP]);
    await reviewed(2);
    expect(lastQuery(server).scope.orgIds).toBeUndefined();
    expect(screen.getByTestId('admission-filter-proposed')).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows an error for a 403 that is not the API\'s answer', async () => {
    reviewAnswer = () => new Response('<html>blocked</html>', { status: 403 });
    serve();
    renderView([PARTNER_GROUP]);
    expect(await screen.findByTestId('admission-review-error')).toHaveTextContent('403');
  });

  it('asks for all organizations before reviewing when one organization is selected, and keeps the link for the switch', async () => {
    openGroup('&admission=proposed');
    const server = serve();
    const mounted = renderView([PARTNER_GROUP], { context: ONE_ORG });
    expect(await screen.findByTestId('admission-select-all-orgs')).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: 'Admission' })).toBeNull();
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    expect(server.queries.some(admissionOf)).toBe(false);
    await waitFor(() => expect(orgSwitchKeptHash()).toContain('admission=proposed'));
    mounted.unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('the note switches to all organizations and stays on the group and its filter (#14154)', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    function Page() {
      const orgId = useOrgStore((s) => s.currentOrgId);
      return view([PARTNER_GROUP], { context: orgId ? { scope: 'org', orgId } : ALL });
    }
    openGroup('&admission=proposed');
    serve();
    const group = parseListHash(window.location.hash).filter;
    // As the router does: the page swaps in under its bare address.
    vi.mocked(navigateTo).mockImplementationOnce(async (url) => {
      window.history.replaceState(null, '', url);
      document.dispatchEvent(new Event('astro:after-swap'));
      return 'soft';
    });
    render(<Page />);
    fireEvent.click(await screen.findByTestId('admission-select-all-orgs-switch'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/devices', { replace: true }));
    expect(useOrgStore.getState().allOrgs).toBe(true);
    await waitFor(() => expect(window.location.hash).toContain('admission=proposed'));
    expect(parseListHash(window.location.hash).filter).toEqual(group);
    expect(await screen.findByTestId('admission-filter-proposed')).toHaveAttribute('aria-pressed', 'true');
  });

  it('a switch to one organization keeps a partner-wide group, not a group of an organization', async () => {
    serve();
    openGroup(`&admission=proposed&admissionOrg=${ORG_B}`);
    const partner = renderView([PARTNER_GROUP]);
    await waitFor(() => expect(orgSwitchKeptHash()).toContain('admission=proposed'));
    expect(parseListHash(`#${orgSwitchKeptHash()}`).filter).toEqual(groupReference(GROUP));
    expect(orgSwitchKeptHash()).not.toContain('admissionOrg');
    partner.unmount();
    openGroup('&admission=proposed');
    renderView([ORG_GROUP]);
    await reviewed(2);
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it.each([['all organizations', ALL], ['one organization', ONE_ORG]] as const)(
    'a switch from %s keeps a partner-wide group that is not reviewed (#16142)', async (_from, context) => {
      source = 'members';
      openGroup();
      const server = serve();
      const mounted = renderView([PARTNER_GROUP], { context });
      await waitFor(() => expect(server.queries.length).toBeGreaterThan(0));
      await waitFor(() => expect(orgSwitchKeptHash()).not.toBeNull());
      expect(parseListHash(`#${orgSwitchKeptHash()}`).filter).toEqual(groupReference(GROUP));
      mounted.unmount();
      expect(orgSwitchKeptHash()).toBeNull();
    });

  // The Devices page lists organization groups only: it does not name a partner-wide one.
  it.each([['all organizations', ALL], ['one organization', ONE_ORG]] as const)(
    'a switch from %s keeps a partner-wide group that the page does not list (#16142)', async (_from, context) => {
      source = 'members';
      groupAnswer = () => json({ data: { id: GROUP, orgId: null } });
      openGroup();
      const server = serve();
      renderView([], { context });
      await waitFor(() => expect(orgSwitchKeptHash()).not.toBeNull());
      expect(parseListHash(`#${orgSwitchKeptHash()}`).filter).toEqual(groupReference(GROUP));
      expect(server.calls.filter((c) => c.url === `/device-groups/${GROUP}`)).toHaveLength(1);
    });

  it.each([
    ['belongs to an organization', () => json({ data: { id: GROUP, orgId: ORG_A } })],
    ['cannot be read', () => json({ error: 'boom' }, 500)],
  ])('a switch drops a group that the page does not list and that %s', async (_what, answer) => {
    source = 'members';
    groupAnswer = answer;
    openGroup();
    const server = serve();
    renderView([]);
    await waitFor(() => expect(server.calls.some((c) => c.url === `/device-groups/${GROUP}`)).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('a switch drops a group of an organization that is not reviewed, and a filter with more than the group', async () => {
    source = 'members';
    openGroup();
    const server = serve();
    const mounted = renderView([ORG_GROUP]);
    await waitFor(() => expect(server.calls.some((c) => c.url === '/groups/execution-verdicts')).toBe(true));
    expect(orgSwitchKeptHash()).toBeNull();
    mounted.unmount();
    window.history.replaceState(null, '', `/devices${writeListHash('', { ...EMPTY_LIST_HASH_STATE, filter: { operator: 'AND', conditions: [
      ...groupReference(GROUP).conditions, { field: 'siteId', operator: 'equals', value: ORG_A },
    ] } })}`);
    const before = server.queries.length;
    renderView([PARTNER_GROUP]);
    await waitFor(() => expect(server.queries.length).toBeGreaterThan(before));
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('keeps the review list out of a single-organization view when the check fails', async () => {
    reviewAnswer = () => json({ error: 'boom' }, 500);
    openGroup('&admission=proposed');
    serve();
    renderView([PARTNER_GROUP], { context: ONE_ORG });
    expect(await screen.findByTestId('admission-check-error')).toHaveTextContent('boom');
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    expect(window.location.hash).toContain('admission=proposed');
    reviewAnswer = () => reviewPage(true);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('admission-select-all-orgs')).toBeTruthy();
  });

  it('says nothing to a refused caller with one organization selected', async () => {
    reviewAnswer = () => json({ error: DENIED }, 403);
    const server = serve();
    renderView([PARTNER_GROUP], { context: ONE_ORG });
    await waitFor(() => expect(reviewReads(server)).toHaveLength(1));
    await settle();
    expect(screen.queryByTestId('admission-select-all-orgs')).toBeNull();
    expect(screen.getAllByText('a-admitted').length).toBeGreaterThan(0);
  });

  it('shows nothing of the list until the server has answered', async () => {
    let answer!: (response: Response) => void;
    reviewAnswer = () => new Promise<Response>((resolve) => { answer = resolve; });
    const server = serve();
    renderView([PARTNER_GROUP]);
    await waitFor(() => expect(answer).toBeDefined());
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    expect(server.queries.some(admissionOf)).toBe(false);
    await act(async () => { answer(json({ error: DENIED }, 403)); });
    await settle();
    expect(screen.queryByTestId('admission-review-bar')).toBeNull();
    expect(server.queries.some(admissionOf)).toBe(false);
  });
});
