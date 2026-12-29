/**
 * What the Devices list says and covers when a link group is only partly in
 * the result (#14316), and how selection and "This page" export treat rows
 * the list folds out of view:
 * - an all-offline multi-boot group is drawn together at once, and marked
 *   offline only when no profile the link group's read returns is online;
 * - a guest whose VM host is not in the result names its host;
 * - "select page" covers only the rows drawn, and a ticked row that is folded
 *   away leaves the selection;
 * - "all matching" is the server's set and includes the folded rows (the fold
 *   is drawn in the browser): the offer and the bulk bar say how many of them
 *   are on the page;
 * - Export "This page" says how many of its rows are folded out of view.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery, DeviceSummary, FilterConditionGroup } from '@breeze/shared';

import '../../../lib/i18n';
import { writeLinkedProfileCollapsePreference } from '../../../lib/appearance';
import { downloadBlob } from '../../../lib/downloadBlob';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { DeviceListView, type DeviceListViewProps, type DeviceLiveEvent } from './DeviceListView';
import { json, serveDeviceList, summary, uuid } from './deviceListTestKit';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({ value }: { value: FilterConditionGroup | null }) => (
    <div data-testid="toolbar-stub" data-filter={JSON.stringify(value)} />
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'devices-list-v2';
const MB = 'multiboot-group-1';
const MB2 = 'multiboot-group-2';
const VM = 'vm-group-1';
const EDGE = 'border-l-primary/40';
const ALL_OFFLINE = 'Linked multi-boot profile — all boot profiles you can see for this machine are offline.';

const plain = (n: number) => summary(n, { hostname: `pc-${n}` });
const profile = (n: number, status: string) => summary(n, { hostname: `mb-${n}`, linkGroupId: MB, status });
const host = (n: number) => summary(n, { hostname: `hv-${n}`, linkGroupId: VM, linkGroupRole: 'host' });
const guest = (n: number, status = 'online') =>
  summary(n, { hostname: `vm-${n}`, linkGroupId: VM, linkGroupRole: 'guest', status });

/** A member of `GET /devices/link-groups/:groupId`. */
const member = (n: number, status: string, over: { role?: string | null; hostname?: string; displayName?: string | null } = {}) => ({
  deviceId: uuid(n),
  hostname: over.hostname ?? `dev-${n}`,
  displayName: over.displayName ?? null,
  osType: 'windows',
  osVersion: '11',
  agentVersion: '1.0.0',
  status,
  lastSeenAt: null,
  role: over.role ?? null,
});

type Members = Record<string, ReturnType<typeof member>[]>;

function renderView(overrides: Partial<DeviceListViewProps> = {}) {
  const props: DeviceListViewProps = {
    context: { scope: 'all' },
    handlers: { reboot: vi.fn() },
    messagingEnabled: false,
    multibootGroups: true,
    ...overrides,
  };
  return render(<DeviceListView {...props} />);
}

/** Serves the page, the link groups' members (a 404 for a group not in `members`) and the export. */
function serve(rows: DeviceSummary[], { total = rows.length, members = {} as Members } = {}) {
  return serveDeviceList(fetchMock, () => ({ rows, total }), (url) => {
    const match = /^\/devices\/link-groups\/([^/?]+)$/.exec(url);
    if (match) {
      const list = members[decodeURIComponent(match[1]!)];
      return list ? json({ id: match[1], orgId: 'org-1', kind: 'multiboot', name: null, members: list }) : undefined;
    }
    if (url === '/devices/query/export') {
      return new Response('Device\r\n', {
        status: 200,
        headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="devices.csv"' },
      });
    }
    return undefined;
  });
}

const table = () => screen.getByTestId(`${LIST}-table`);
const rowOf = (n: number) => screen.getByTestId(`${LIST}-table-row-agent:${uuid(n)}`);
const offlineMark = (n: number) => within(table()).queryByTestId(`${LIST}-multiboot-offline-${uuid(n)}`);
const bulkCount = () => screen.getByTestId(`${LIST}-bulk-count`);
const bulkNote = () => screen.queryByTestId(`${LIST}-bulk-note`);
const selectPage = () => fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
const memberReads = (server: ReturnType<typeof serve>) =>
  server.calls.filter((c) => c.url.startsWith('/devices/link-groups/')).map((c) => c.url);

async function shown() {
  await screen.findByTestId(`${LIST}-table`);
  await within(table()).findAllByRole('row');
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(downloadBlob).mockReset();
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  writeLinkedProfileCollapsePreference('on');
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

describe('DeviceListView: multi-boot profiles whose active profile is not in the result (#14316)', () => {
  /** A second machine, all offline: once it is marked, the group reads of the page have been applied. */
  const allOffline = [8, 9].map((n) => summary(n, { hostname: `mb-${n}`, linkGroupId: MB2, status: 'offline' }));
  const allOfflineMembers = { [MB2]: [member(8, 'offline'), member(9, 'offline')] };
  const readsApplied = () => waitFor(() => expect(offlineMark(8)).not.toBeNull());

  it('two offline profiles are not marked "all offline" when the machine\'s active profile is online but filtered out', async () => {
    const server = serve([plain(1), profile(6, 'offline'), profile(7, 'offline'), ...allOffline], {
      members: { [MB]: [member(3, 'online'), member(6, 'offline'), member(7, 'offline')], ...allOfflineMembers },
    });
    renderView();
    await shown();
    await readsApplied();
    expect(memberReads(server).sort()).toEqual([`/devices/link-groups/${MB}`, `/devices/link-groups/${MB2}`]);
    expect(offlineMark(6)).toBeNull();
    expect(offlineMark(7)).toBeNull();
    for (const n of [6, 7]) expect(rowOf(n).className).not.toContain(EDGE);
  });

  it('the mark stays when every profile of the machine is offline, also one on another page', async () => {
    serve([plain(1), profile(6, 'offline'), plain(4), profile(7, 'offline')], {
      total: 40,
      members: { [MB]: [member(6, 'offline'), member(7, 'offline'), member(8, 'offline')] },
    });
    renderView();
    await shown();
    expect(await within(rowOf(6)).findByTestId(`${LIST}-multiboot-offline-${uuid(6)}`)).toHaveAttribute('title', ALL_OFFLINE);
    expect(offlineMark(7)).toHaveAttribute('title', ALL_OFFLINE);
    for (const n of [6, 7]) expect(rowOf(n).className).toContain(EDGE);
  });

  it('says nothing when the link group cannot be read', async () => {
    const server = serve([plain(1), profile(6, 'offline'), profile(7, 'offline'), ...allOffline], { members: allOfflineMembers });
    renderView();
    await shown();
    await readsApplied();
    expect(memberReads(server)).toContain(`/devices/link-groups/${MB}`);
    expect(offlineMark(6)).toBeNull();
    expect(offlineMark(7)).toBeNull();
  });
});

describe('DeviceListView: the link group reads never move a row (#14316)', () => {
  const groupUrl = (id: string) => `/devices/link-groups/${id}`;
  const answer = (members: unknown) => json({ kind: 'multiboot', members });
  const drawnIds = () =>
    Array.from(table().querySelectorAll('tbody tr[data-row-index]')).map((tr) =>
      Number(tr.getAttribute('data-testid')!.slice(-12)),
    );

  /** The list with each group read held until the test answers it: `reads[n]` in the order sent. */
  function serveHeld(pageFor: (q: DeviceListQuery) => { rows: DeviceSummary[]; total: number }) {
    const reads: Array<{ url: string; signal: AbortSignal | undefined; land: (res: Response) => Promise<void> }> = [];
    const server = serveDeviceList(fetchMock, pageFor);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (!url.startsWith('/devices/link-groups/')) return base(url, init);
      return new Promise<Response>((resolve) => {
        reads.push({ url, signal: init?.signal ?? undefined, land: (res) => act(async () => { resolve(res); }) });
      });
    });
    return { server, reads };
  }

  function liveSource() {
    const listeners = new Set<(event: DeviceLiveEvent) => void>();
    return {
      source: { subscribe: (l: (event: DeviceLiveEvent) => void) => { listeners.add(l); return () => listeners.delete(l); } },
      status: (n: number, status: 'online' | 'offline') =>
        act(async () => listeners.forEach((l) => l({ type: `device.${status}`, payload: { deviceId: uuid(n), status } }))),
    };
  }

  const page = () => [plain(1), profile(6, 'offline'), plain(4), profile(7, 'offline'), plain(5)];

  it.each([
    ['the read lands', () => answer([member(6, 'offline'), member(7, 'offline')]), true],
    ['the read says a profile off the page is online', () => answer([member(3, 'online'), member(6, 'offline'), member(7, 'offline')]), false],
    ['the read fails', () => json({ error: 'no' }, 500), false],
  ])('the group is drawn together at once, unmarked, and the order is the same after %s', async (_name, res, marked) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { reads } = serveHeld(() => ({ rows: page(), total: 5 }));
    renderView();
    await shown();
    expect(drawnIds()).toEqual([1, 6, 7, 4, 5]);
    expect(offlineMark(6)).toBeNull();
    for (const n of [6, 7]) expect(rowOf(n).className).not.toContain(EDGE);
    expect(reads.map((r) => r.url)).toEqual([groupUrl(MB)]);

    await reads[0]!.land(res());
    expect(drawnIds()).toEqual([1, 6, 7, 4, 5]);
    for (const n of [6, 7]) {
      expect(offlineMark(n) !== null).toBe(marked);
      expect(rowOf(n).className.includes(EDGE)).toBe(marked);
    }
  });

  it('a read that hangs holds back only its own group', async () => {
    const other = [8, 9].map((n) => summary(n, { hostname: `mb-${n}`, linkGroupId: MB2, status: 'offline' }));
    const { reads } = serveHeld(() => ({ rows: [...page(), ...other], total: 7 }));
    renderView();
    await shown();
    expect(reads.map((r) => r.url)).toEqual([groupUrl(MB), groupUrl(MB2)]);
    await reads[1]!.land(answer([member(8, 'offline'), member(9, 'offline')]));
    expect(offlineMark(8)).not.toBeNull();
    expect(offlineMark(6)).toBeNull();
  });

  it('the last online profile going offline live reads that group only; the mark appears when the read lands', async () => {
    const other = [8, 9].map((n) => summary(n, { hostname: `mb-${n}`, linkGroupId: MB2, status: 'offline' }));
    const live = liveSource();
    const { server, reads } = serveHeld(() => ({ rows: [plain(1), profile(3, 'online'), plain(4), profile(6, 'offline'), ...other], total: 6 }));
    renderView({ liveEvents: live.source });
    await shown();
    expect(reads.map((r) => r.url)).toEqual([groupUrl(MB2)]);
    await reads[0]!.land(answer([member(8, 'offline'), member(9, 'offline')]));
    expect(offlineMark(8)).not.toBeNull();

    await live.status(3, 'offline');
    expect(drawnIds()).toEqual([1, 3, 6, 4, 8, 9]);
    expect(reads.map((r) => r.url)).toEqual([groupUrl(MB2), groupUrl(MB)]);
    expect(offlineMark(3)).toBeNull();
    expect(offlineMark(8)).not.toBeNull();
    // The read may still have the old status of the profile on the page: the event is newer.
    await reads[1]!.land(answer([member(3, 'online'), member(6, 'offline')]));
    for (const n of [3, 6]) expect(offlineMark(n)).toHaveAttribute('title', ALL_OFFLINE);
    expect(drawnIds()).toEqual([1, 3, 6, 4, 8, 9]);
    expect(server.queries).toHaveLength(1);

    // An answer from before the machine was online again is not used after it: the group is read anew.
    await live.status(3, 'online');
    await live.status(3, 'offline');
    expect(offlineMark(3)).toBeNull();
    expect(reads.map((r) => r.url)).toEqual([groupUrl(MB2), groupUrl(MB), groupUrl(MB)]);
  });

  it('no mark after a live offline event when a profile off the page is online', async () => {
    const live = liveSource();
    const { reads } = serveHeld(() => ({ rows: [profile(3, 'online'), profile(6, 'offline'), plain(4)], total: 60 }));
    renderView({ liveEvents: live.source });
    await shown();
    await live.status(3, 'offline');
    await reads[0]!.land(answer([member(3, 'offline'), member(6, 'offline'), member(7, 'online')]));
    expect(offlineMark(3)).toBeNull();
    expect(offlineMark(6)).toBeNull();
    expect(drawnIds()).toEqual([3, 6, 4]);
  });

  it('a profile off the page coming online live takes the mark away, also when it does so while the read is in flight', async () => {
    const live = liveSource();
    const { reads } = serveHeld(() => ({ rows: page(), total: 60 }));
    renderView({ liveEvents: live.source });
    await shown();
    // Before the read's answer, which may still have the old status.
    await live.status(3, 'online');
    await reads[0]!.land(answer([member(3, 'offline'), member(6, 'offline'), member(7, 'offline')]));
    expect(offlineMark(6)).toBeNull();
    await live.status(3, 'offline');
    expect(offlineMark(6)).not.toBeNull();
    await live.status(3, 'online');
    expect(offlineMark(6)).toBeNull();
    expect(rowOf(6).className).not.toContain(EDGE);
    expect(drawnIds()).toEqual([1, 6, 7, 4, 5]);
    expect(reads).toHaveLength(1);
  });

  it('a read that lands keeps the name links, and the keyboard on them', async () => {
    const { reads } = serveHeld(() => ({ rows: [...page(), guest(2)], total: 6 }));
    renderView();
    await shown();
    const link = (n: number) => within(rowOf(n).querySelector('[data-name-cell]') as HTMLElement).getByRole('link');
    const [profileLink, guestLink] = [link(6), link(2)];
    act(() => profileLink.focus());
    await reads.find((r) => r.url === groupUrl(MB))!.land(answer([member(6, 'offline'), member(7, 'offline')]));
    await reads.find((r) => r.url === groupUrl(VM))!.land(answer([member(3, 'online', { role: 'host' }), member(2, 'online', { role: 'guest' })]));
    expect(offlineMark(6)).not.toBeNull();
    expect(within(rowOf(2)).getByTestId(`${LIST}-vm-guest-of-${uuid(2)}`)).toBeInTheDocument();
    expect(link(6)).toBe(profileLink);
    expect(profileLink).toHaveFocus();
    expect(link(2)).toBe(guestLink);
  });

  it('a page turn while reads are in flight drops them: a late answer changes nothing on the new page', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { reads } = serveHeld((q) => q.page === 1
      ? { rows: page(), total: 60 }
      : { rows: [plain(21), summary(8, { hostname: 'mb-8', linkGroupId: MB2, status: 'offline' }), plain(22), summary(9, { hostname: 'mb-9', linkGroupId: MB2, status: 'offline' })], total: 60 });
    renderView();
    await shown();
    fireEvent.click(screen.getByTestId(`${LIST}-pager-next`));
    await waitFor(() => expect(drawnIds()).toEqual([21, 8, 9, 22]));
    expect(reads.map((r) => r.url)).toEqual([groupUrl(MB), groupUrl(MB2)]);
    expect(reads[0]!.signal!.aborted).toBe(true);
    await reads[0]!.land(answer([member(6, 'offline'), member(7, 'offline')]));
    expect(drawnIds()).toEqual([21, 8, 9, 22]);
    expect(offlineMark(8)).toBeNull();
    await reads[1]!.land(answer([member(8, 'offline'), member(9, 'offline')]));
    expect(offlineMark(8)).not.toBeNull();
    expect(drawnIds()).toEqual([21, 8, 9, 22]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['no member list', undefined],
    ['an empty member list', []],
    ['a malformed member', [member(6, 'offline'), { deviceId: uuid(7) }]],
  ])('an answer with %s claims nothing and is logged once', async (_name, members) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { reads } = serveHeld(() => ({ rows: page(), total: 5 }));
    renderView();
    await shown();
    await reads[0]!.land(answer(members));
    for (const n of [6, 7]) {
      expect(offlineMark(n)).toBeNull();
      expect(rowOf(n).className).not.toContain(EDGE);
    }
    expect(drawnIds()).toEqual([1, 6, 7, 4, 5]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('in the grid, the captions keep their line while the reads are in flight', async () => {
    const { reads } = serveHeld(() => ({ rows: [...page(), guest(2)], total: 6 }));
    renderView({ gridCard: (row) => <div key={row.id} data-testid={`card-${row.id}`} /> });
    const card = await screen.findByTestId(`card-${uuid(2)}`);
    const linesAbove = () => card.closest('[data-focus-row]')!.children.length;
    expect(screen.getByTestId(`${LIST}-grid-multiboot-member-${uuid(7)}`)).toHaveTextContent('Linked boot profile of mb-6');
    expect(linesAbove()).toBe(2);
    // The grid draws no offline mark, so it reads no multi-boot group.
    await waitFor(() => expect(reads.map((r) => r.url)).toEqual([groupUrl(VM)]));
    await reads[0]!.land(answer([member(3, 'online', { role: 'host', hostname: 'hv-3' }), member(2, 'online', { role: 'guest' })]));
    const caption = screen.getByTestId(`${LIST}-grid-vm-guest-${uuid(2)}`);
    expect(caption).toHaveTextContent('Guest VM of hv-3');
    // One line whatever the name's length; the title has it whole.
    expect(caption).toHaveAttribute('title', 'Guest VM of hv-3');
    expect(within(caption).getByText('Guest VM of hv-3').className).toContain('line-clamp-1');
    // The same card, not one drawn anew in another wrapper.
    expect(screen.getByTestId(`card-${uuid(2)}`)).toBe(card);
    expect(linesAbove()).toBe(2);
  });
});

describe('DeviceListView: a guest whose VM host is not in the result (#14316)', () => {
  it('names its host, without drawing the host row', async () => {
    serve([guest(2, 'offline'), plain(1)], {
      members: {
        [VM]: [member(3, 'online', { role: 'host', hostname: 'hv-3', displayName: 'HV Host 01' }), member(2, 'offline', { role: 'guest' })],
      },
    });
    renderView();
    await shown();
    const mark = await within(rowOf(2)).findByTestId(`${LIST}-vm-guest-of-${uuid(2)}`);
    expect(mark).toHaveTextContent('HV Host 01');
    expect(mark).toHaveAttribute('title', 'Guest VM of HV Host 01');
    expect(screen.queryByTestId(`${LIST}-table-row-agent:${uuid(3)}`)).toBeNull();
    expect(rowOf(2).className).not.toContain(EDGE);
  });

  it('a guest drawn under its host reads no members', async () => {
    const server = serve([host(3), guest(2)]);
    renderView();
    await shown();
    expect(within(rowOf(2)).getByTestId(`${LIST}-vm-guest-${uuid(2)}`)).toBeInTheDocument();
    expect(memberReads(server)).toEqual([]);
  });
});

describe('DeviceListView: a page selection covers only the rows drawn (#14316)', () => {
  const FOLDED_1 = 'Includes 1 device folded out of view on this page';
  const FOLDED_2 = 'Includes 2 devices folded out of view on this page';
  const tick = (n: number) => fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(n)}`));
  const toggleHost = (n: number) => fireEvent.click(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(n)}`));
  const matchingNote = () => screen.queryByTestId(`${LIST}-matching-note`);
  const idsGiven = (handler: ReturnType<typeof vi.fn>) => handler.mock.calls[0]![0].map((r: DeviceSummary) => r.id).sort();

  /** A page with one folded profile (mb-6) and, once hv-10 is collapsed, two folded guests. */
  const foldedPage = () => [profile(3, 'online'), profile(6, 'offline'), plain(4), host(10), guest(11), guest(12)];

  it.each(['reboot', 'run-script'] as const)('"select page" hands %s exactly the drawn rows the bar counts', async (id) => {
    const handler = vi.fn();
    serve(foldedPage());
    renderView({ handlers: { [id]: handler } });
    await shown();
    toggleHost(10);
    selectPage();
    expect(bulkCount()).toHaveTextContent('3 selected');
    expect(bulkNote()).toBeNull();
    expect(screen.getByTestId(`${LIST}-table-select-page`)).toBeChecked();

    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-${id}`));
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(idsGiven(handler)).toEqual([uuid(3), uuid(4), uuid(10)].sort());
  });

  it.each(['reboot', 'run-script'] as const)('collapsing a host unticks its guests at once, and %s does not get them', async (id) => {
    const handler = vi.fn();
    serve([host(3), guest(2), guest(5), plain(4)]);
    renderView({ handlers: { [id]: handler } });
    await shown();
    selectPage();
    expect(bulkCount()).toHaveTextContent('4 selected');
    toggleHost(3);
    expect(bulkCount()).toHaveTextContent('2 selected');
    expect(bulkNote()).toBeNull();

    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-${id}`));
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(idsGiven(handler)).toEqual([uuid(3), uuid(4)].sort());
  });

  it('collapsing a host whose guest is the only ticked row leaves nothing selected', async () => {
    serve([host(3), guest(2), plain(4)]);
    renderView();
    await shown();
    tick(2);
    expect(bulkCount()).toHaveTextContent('1 selected');
    toggleHost(3);
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
    toggleHost(3);
    expect(screen.getByTestId(`${LIST}-table-select-agent:${uuid(2)}`)).not.toBeChecked();
  });

  it('the "all matching" offer, and the bar once chosen, say how many of its rows are folded on this page', async () => {
    serve([profile(3, 'online'), profile(6, 'offline'), plain(4)], { total: 60 });
    renderView();
    await shown();
    selectPage();
    expect(screen.getByTestId(`${LIST}-page-selected`)).toHaveTextContent('All 2 on this page are selected.');
    expect(screen.getByTestId(`${LIST}-select-all-matching`)).toHaveTextContent('Select all 60 matching');
    expect(matchingNote()).toHaveTextContent(FOLDED_1);
    expect(bulkNote()).toBeNull();

    fireEvent.click(screen.getByTestId(`${LIST}-select-all-matching`));
    expect(bulkCount()).toHaveTextContent('All 60 matching selected');
    expect(bulkNote()).toHaveTextContent(FOLDED_1);
  });

  it('with the whole result on the page, folded rows are still offered as "all matching", not taken by the page', async () => {
    serve([host(3), guest(2), guest(5), plain(4)]);
    renderView();
    await shown();
    toggleHost(3);
    selectPage();
    expect(bulkCount()).toHaveTextContent('2 selected');
    expect(screen.getByTestId(`${LIST}-select-all-matching`)).toHaveTextContent('Select all 4 matching');
    expect(matchingNote()).toHaveTextContent(FOLDED_2);
  });

  it('"all matching" keeps the rows a collapse folds away; a row unticked before is not counted as included', async () => {
    serve([host(3), guest(2), guest(5), plain(4)], { total: 60 });
    renderView();
    await shown();
    selectPage();
    expect(matchingNote()).toBeNull();
    fireEvent.click(screen.getByTestId(`${LIST}-select-all-matching`));
    expect(bulkNote()).toBeNull();
    tick(2);
    toggleHost(3);
    expect(bulkCount()).toHaveTextContent('All 59 matching selected');
    expect(bulkNote()).toHaveTextContent(FOLDED_1);
  });

  it('"all matching" sends the query with no exclusion for a folded row, and the page gets every device the server resolved', async () => {
    const onMatchingTargets = vi.fn();
    const eligibleIds = [uuid(3), uuid(6), uuid(4)];
    const targets: Array<{ countOnly?: boolean; excluded?: string[] }> = [];
    serveDeviceList(fetchMock, () => ({ rows: [profile(3, 'online'), profile(6, 'offline'), plain(4)], total: 3 }), (url, body) => {
      if (url !== '/devices/query/targets') return undefined;
      targets.push(body as (typeof targets)[number]);
      return (body as { countOnly?: boolean }).countOnly
        ? json({ counts: { reboot: { eligible: 3, overCap: false, blockReason: null } } })
        : json({ eligibleIds, eligibleCount: 3, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
    });
    renderView({ onMatchingTargets });
    await shown();
    selectPage();
    fireEvent.click(screen.getByTestId(`${LIST}-select-all-matching`));
    expect(bulkCount()).toHaveTextContent('All 3 matching selected');
    const reboot = screen.getByTestId(`${LIST}-bulk-action-reboot`);
    await waitFor(() => expect(reboot).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(reboot);
    fireEvent.click(await screen.findByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(onMatchingTargets).toHaveBeenCalledTimes(1));
    expect(targets.find((b) => !b.countOnly)!.excluded ?? []).toEqual([]);
    expect(onMatchingTargets.mock.calls[0]![1].deviceIds).toEqual(eligibleIds);
  });
});

describe('DeviceListView: Export "This page" with rows folded out of view (#14316)', () => {
  it('states how many of the page\'s rows are folded out of view, and exports them', async () => {
    const server = serve([host(3), guest(2), guest(5), plain(4)]);
    renderView();
    await shown();
    fireEvent.click(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`));
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    const item = await screen.findByTestId(`${LIST}-export-page`);
    expect(item).toHaveTextContent('Includes 2 devices folded out of view on this page');
    fireEvent.click(item);
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    const body = server.calls.find((c) => c.url === '/devices/query/export')!.body as { query: DeviceListQuery; rowIds: string[] };
    expect(body.rowIds).toHaveLength(4);
  });

  it('says nothing extra when every row of the page is drawn', async () => {
    serve([host(3), guest(2), plain(4)]);
    renderView();
    await shown();
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    const item = await screen.findByTestId(`${LIST}-export-page`);
    expect(item).not.toHaveTextContent('folded out of view');
  });
});
