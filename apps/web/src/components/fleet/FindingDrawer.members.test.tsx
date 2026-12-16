import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListFleetFindingProjection, DeviceListQuery, DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { formatRelativeTime } from '@/lib/utils';
import type { FleetFindingDetail } from '@/services/fleetFindings';

// The finding drawer's members on the shared device list (#13868, W6b).

const { getFindingMock } = vi.hoisted(() => ({ getFindingMock: vi.fn() }));
vi.mock('@/services/fleetFindings', () => ({
  listFindings: vi.fn(),
  getFinding: getFindingMock,
  patchFinding: vi.fn(),
}));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import FindingDrawer from './FindingDrawer';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'finding-members-list';
const FINDING_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FINDING_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const SEEN = '2026-12-10T08:00:00.000Z';

const MEMBER_PRESET = {
  operator: 'AND',
  conditions: [{ field: 'fleetFinding.member', operator: 'equals', value: true }],
};

function detail(id: string, orgId: string, over: Partial<FleetFindingDetail> = {}): FleetFindingDetail {
  return {
    id,
    orgId,
    orgName: orgId === ORG_A ? 'Alpha Org' : 'Beta Org',
    kind: 'reliability_offenders',
    semanticKey: 'crash_loop',
    status: 'open',
    severity: 'error',
    title: `Finding ${id.slice(0, 4)}`,
    summary: null,
    evidence: {},
    deviceCount: 2,
    revision: 1,
    firstSeenAt: '2026-12-01T10:00:00.000Z',
    lastSeenAt: SEEN,
    acknowledgedAt: null,
    acknowledgedBy: null,
    dismissedAt: null,
    dismissedBy: null,
    dismissNotes: null,
    resolvedAt: null,
    resolutionReason: null,
    members: [],
    runs: [],
    ...over,
  } as FleetFindingDetail;
}

const member = (over: Partial<DeviceListFleetFindingProjection> = {}): DeviceListFleetFindingProjection => ({
  member: true, sourceKind: 'device_reliability', firstSeenAt: '2026-12-01T10:00:00.000Z', lastSeenAt: SEEN, ...over,
});

const rowsOf = (findingId: string): DeviceSummary[] =>
  findingId === FINDING_A
    ? [
        summary(1, { orgId: ORG_A, orgName: 'Alpha Org', projections: { fleetFinding: member() } }),
        summary(2, { orgId: ORG_A, orgName: 'Alpha Org', projections: { fleetFinding: member({ sourceKind: 'log_correlation' }) } }),
      ]
    : [summary(7, { orgId: ORG_A, orgName: 'Alpha Org', projections: { fleetFinding: member() } })];

const findingOf = (q: DeviceListQuery) =>
  (q.include?.find((p) => p.name === 'fleetFinding')?.args as { findingId?: string } | undefined)?.findingId;

function serve(page?: (q: DeviceListQuery) => DeviceSummary[] | Response) {
  return serveDeviceList(fetchMock, (q) => {
    const answer = page ? page(q) : rowsOf(findingOf(q) ?? '');
    if (answer instanceof Response) return answer;
    return { rows: answer, total: answer.length };
  }, () => json({ data: [] }));
}

const table = () => screen.findByTestId(`${LIST}-table`);
const lastQuery = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1]!;

beforeEach(() => {
  fetchMock.mockReset();
  getFindingMock.mockReset();
  getFindingMock.mockImplementation(async (id: string) => detail(id, id === FINDING_B ? ORG_B : ORG_A));
  window.history.replaceState(null, '', `/fleet#${FINDING_A}`);
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true,
    organizations: [{ id: ORG_A, name: 'Alpha Org' }, { id: ORG_B, name: 'Beta Org' }],
  } as never);
});

describe('FindingDrawer members on the shared device list', () => {
  it("reads the finding's members in the finding's organization, latest seen first", async () => {
    const server = serve();
    render(<FindingDrawer findingId={FINDING_A} onClose={vi.fn()} />);
    await table();
    expect(server.queries[0]).toMatchObject({
      scope: { orgIds: [ORG_A] },
      class: 'agent',
      include: [{ name: 'fleetFinding', args: { findingId: FINDING_A } }],
      filter: MEMBER_PRESET,
      sort: { key: 'fleetFinding.lastSeenAt', dir: 'desc' },
      page: 1,
    });
    expect(screen.getByTestId(`${LIST}-preset`)).toBeInTheDocument();
    // The Devices page cannot read the membership filter, so no link carries it there.
    expect(screen.getByTestId(`${LIST}-filters`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
    // The list keeps its keys beside the finding id in the hash.
    await waitFor(() => expect(window.location.hash).toContain('members.sort=fleetFinding.lastSeenAt.desc'));
    expect(window.location.hash.startsWith(`#${FINDING_A}&`)).toBe(true);
  });

  it('draws source and last seen in the finding, each sorting on the server, and the host opens the device', async () => {
    const server = serve();
    render(<FindingDrawer findingId={FINDING_A} onClose={vi.fn()} />);
    const t = await table();
    const one = within(within(t).getByText('host-1').closest('tr')!);
    expect(one.getByTestId(`finding-member-${uuid(1)}-source`)).toHaveTextContent('device_reliability');
    expect(one.getByTestId(`finding-member-${uuid(1)}-seen`)).toHaveTextContent(formatRelativeTime(new Date(SEEN)));
    const two = within(within(t).getByText('host-2').closest('tr')!);
    expect(two.getByTestId(`finding-member-${uuid(2)}-source`)).toHaveTextContent('log_correlation');
    expect(within(t).getByText('host-1').closest('a')).toHaveAttribute('href', `/devices/${uuid(1)}`);

    for (const [name, key] of [
      ['Source', 'fleetFinding.sourceKind'],
      ['Last seen in finding', 'fleetFinding.lastSeenAt'],
    ] as const) {
      const header = within(await table()).getByRole('columnheader', { name: new RegExp(`^${name}`) });
      fireEvent.click(within(header).getByRole('button'));
      await waitFor(() => expect(lastQuery(server).sort?.key).toBe(key));
    }
  });

  it('an unknown or out-of-scope finding reads as the empty list, not an error', async () => {
    serve(() => []);
    render(<FindingDrawer findingId={FINDING_A} onClose={vi.fn()} />);
    expect(await screen.findByText('No member devices are recorded for this finding.')).toBeInTheDocument();
    expect(screen.queryByTestId('finding-drawer-error')).toBeNull();
    expect(screen.queryByTestId(`${LIST}-state-retry`)).toBeNull();
  });

  it('a failed read says so with a retry that reads again', async () => {
    let fail = true;
    const server = serve((q) => (fail ? json({ error: 'boom' }, 500) : rowsOf(findingOf(q) ?? '')));
    render(<FindingDrawer findingId={FINDING_A} onClose={vi.fn()} />);
    const retry = await screen.findByTestId(`${LIST}-state-retry`);
    const before = server.queries.length;
    fail = false;
    fireEvent.click(retry);
    expect(within(await table()).getByText('host-1')).toBeInTheDocument();
    expect(server.queries.length).toBeGreaterThan(before);
  });

  it("another finding reads its own members from page one, and never shows the previous finding's rows", async () => {
    // The second finding's page answers only when released.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    getFindingMock.mockImplementation(async (id: string) => detail(id, ORG_A));
    const server = serveDeviceList(fetchMock, (q) => ({ rows: rowsOf(findingOf(q) ?? ''), total: 120 }), () => json({ data: [] }));
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const body = init?.body !== undefined ? JSON.parse(String(init.body)) : undefined;
      const response = answer(url, init);
      if (url === '/devices/query' && findingOf(body as DeviceListQuery) === FINDING_B) await held;
      return response;
    });
    const view = render(<FindingDrawer findingId={FINDING_A} onClose={vi.fn()} />);
    const t = await table();
    expect(within(t).getByText('host-1')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`${LIST}-pager-next`));
    await waitFor(() => expect(lastQuery(server).page).toBe(2));
    fireEvent.click(await screen.findByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    expect(await screen.findByTestId(`${LIST}-bulk`)).toBeInTheDocument();

    // The URL still carries the previous finding's list state beside the new id.
    window.history.replaceState(null, '', `/fleet#${FINDING_B}&members.page=2&members.sort=fleetFinding.sourceKind.asc`);
    view.rerender(<FindingDrawer findingId={FINDING_B} onClose={vi.fn()} />);
    await waitFor(() => expect(findingOf(lastQuery(server))).toBe(FINDING_B));
    expect(server.queries.filter((q) => findingOf(q) === FINDING_B).map((q) => [q.page, q.sort])).toEqual([
      [1, { key: 'fleetFinding.lastSeenAt', dir: 'desc' }],
    ]);
    expect(lastQuery(server).scope).toEqual({ orgIds: [ORG_A] });
    expect(window.location.hash).not.toMatch(/members\.(page|sort)=(2|fleetFinding\.sourceKind)/);
    // Waiting for the new finding's rows: none of the previous finding's.
    expect(screen.queryByText('host-1')).toBeNull();
    expect(screen.queryByText('host-2')).toBeNull();
    release();
    expect(within(await table()).getByText('host-7')).toBeInTheDocument();
    expect(screen.queryByText('host-1')).toBeNull();
    // The selection of the previous finding's rows is gone.
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
  });

  it("a finding in another organization reads that organization's devices", async () => {
    const server = serve();
    const view = render(<FindingDrawer findingId={FINDING_A} onClose={vi.fn()} />);
    await table();
    view.rerender(<FindingDrawer findingId={FINDING_B} onClose={vi.fn()} />);
    await waitFor(() => expect(findingOf(lastQuery(server))).toBe(FINDING_B));
    expect(lastQuery(server).scope).toEqual({ orgIds: [ORG_B] });
    // No query paired the new finding with the old organization.
    expect(server.queries.filter((q) => findingOf(q) === FINDING_B && q.scope.orgIds?.[0] !== ORG_B)).toEqual([]);
  });

  it('offers no bulk action and no member action of its own: the drawer acts on the finding', async () => {
    serve();
    render(<FindingDrawer findingId={FINDING_A} onClose={vi.fn()} onRemediate={vi.fn()} />);
    await table();
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    const bar = await screen.findByTestId(`${LIST}-bulk`);
    // Ticking feeds Export selection; the bar offers no action and does not blame the permissions.
    expect(within(bar).getAllByRole('button').map((b) => b.getAttribute('data-testid'))).toEqual([`${LIST}-bulk-clear`]);
    expect(screen.queryByTestId(`${LIST}-bulk-empty-hint`)).toBeNull();
    // The row menu holds only what every device list adds for a permitted user: Start chat.
    const rowId = `agent:${uuid(1)}`;
    fireEvent.click(within(await table()).getByTestId(`${LIST}-menu-${rowId}`));
    const items = (await screen.findAllByRole('menuitem')).map((item) => item.getAttribute('data-testid'));
    expect(items).toEqual([`${LIST}-action-start-chat-${rowId}`]);
    // The finding's own actions stay.
    expect(screen.getByTestId('finding-remediate')).toBeInTheDocument();
    expect(screen.getByTestId('finding-ack')).toBeInTheDocument();
  });
});

describe('FindingDrawer members inside the shared Drawer', () => {
  it('draws the list, its selection bar and the finding actions in the drawer, the list in the scrolling body', async () => {
    serve();
    render(<FindingDrawer findingId={FINDING_A} onClose={vi.fn()} onRemediate={vi.fn()} />);
    const t = await table();
    const body = screen.getByTestId('finding-drawer-body');
    const members = screen.getByTestId('finding-drawer-members');
    expect(body).toContainElement(members);
    expect(members).toContainElement(t);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    const bar = await screen.findByTestId(`${LIST}-bulk`);
    // The bar is the one the section's sticky rule names, inside the scrolling body.
    expect(members).toContainElement(bar);
    expect(members.className).toContain(`[&_[data-testid=${LIST}-bulk]]:sticky`);
    expect(within(bar).getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('1');
    fireEvent.click(within(bar).getByTestId(`${LIST}-bulk-clear`));
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull());
    // The finding's actions sit below the body, outside the scroll.
    expect(body).not.toContainElement(screen.getByTestId('finding-remediate'));
    expect(screen.getByTestId('finding-drawer')).toContainElement(screen.getByTestId('finding-remediate'));
  });

  it('a user without permissions gets no Start chat and so no row menu on a member row', async () => {
    useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [] } } as never);
    serve();
    render(<FindingDrawer findingId={FINDING_A} onClose={vi.fn()} />);
    const t = await table();
    const rowId = `agent:${uuid(1)}`;
    expect(within(t).queryByTestId(`${LIST}-action-start-chat-${rowId}`)).toBeNull();
    expect(within(t).queryByTestId(`${LIST}-menu-${rowId}`)).toBeNull();
  });
});
