/**
 * What the Devices list says and covers when a link group is only partly in
 * the result (#14316), and how selection and "This page" export treat rows
 * the list folds out of view:
 * - a multi-boot pair is marked "all boot profiles offline" only when every
 *   profile of the machine is offline, read from the link group itself;
 * - a guest whose VM host is not in the result names its host;
 * - "select page" and "all matching" both cover the rows folded out of view
 *   (the fold is drawn in the browser, so the server's "all matching" cannot
 *   leave them out), and the bulk bar says how many of them are selected;
 * - Export "This page" says how many of its rows are folded out of view.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery, DeviceSummary, FilterConditionGroup } from '@breeze/shared';

import '../../../lib/i18n';
import { writeLinkedProfileCollapsePreference } from '../../../lib/appearance';
import { downloadBlob } from '../../../lib/downloadBlob';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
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
const VM = 'vm-group-1';
const EDGE = 'border-l-primary/40';
const ALL_OFFLINE = 'Linked multi-boot profile — all boot profiles of this machine are offline.';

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
  it('two offline profiles are not marked "all offline" when the machine\'s active profile is online but filtered out', async () => {
    const server = serve([plain(1), profile(6, 'offline'), profile(7, 'offline')], {
      members: { [MB]: [member(3, 'online'), member(6, 'offline'), member(7, 'offline')] },
    });
    renderView();
    await shown();
    await waitFor(() => expect(memberReads(server)).toEqual([`/devices/link-groups/${MB}`]));
    await waitFor(() => {
      expect(offlineMark(6)).toBeNull();
      expect(offlineMark(7)).toBeNull();
    });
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
    const server = serve([plain(1), profile(6, 'offline'), profile(7, 'offline')]);
    renderView();
    await shown();
    await waitFor(() => expect(memberReads(server)).toHaveLength(1));
    await waitFor(() => expect(offlineMark(6)).toBeNull());
    expect(offlineMark(7)).toBeNull();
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

describe('DeviceListView: rows folded out of view are part of the selection (#14316)', () => {
  it('"select page" covers the folded profiles and the bar says so; with the whole result on the page there is no "all matching"', async () => {
    const reboot = vi.fn();
    serve([profile(3, 'online'), profile(6, 'offline'), plain(4)]);
    renderView({ handlers: { reboot } });
    await shown();
    selectPage();
    expect(bulkCount()).toHaveTextContent('3 selected');
    expect(bulkNote()).toHaveTextContent('Includes 1 device folded out of view on this page');
    expect(screen.queryByTestId(`${LIST}-select-all-matching`)).toBeNull();

    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-reboot`));
    await waitFor(() => expect(reboot).toHaveBeenCalledTimes(1));
    expect(reboot.mock.calls[0]![0].map((r: DeviceSummary) => r.id).sort()).toEqual([uuid(3), uuid(4), uuid(6)].sort());
  });

  it('"all matching" counts what it targets, and the bar says the page\'s folded rows are in it', async () => {
    serve([profile(3, 'online'), profile(6, 'offline'), plain(4)], { total: 60 });
    renderView();
    await shown();
    selectPage();
    expect(screen.getByTestId(`${LIST}-page-selected`)).toHaveTextContent('All 3 on this page are selected.');
    fireEvent.click(screen.getByTestId(`${LIST}-select-all-matching`));
    expect(bulkCount()).toHaveTextContent('All 60 matching selected');
    expect(bulkNote()).toHaveTextContent('Includes 1 device folded out of view on this page');
  });

  it('collapsing a host keeps its ticked guests selected, and the bar says they are out of view', async () => {
    serve([host(3), guest(2), guest(5), plain(4)]);
    renderView();
    await shown();
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(2)}`));
    expect(bulkNote()).toBeNull();
    fireEvent.click(within(table()).getByTestId(`${LIST}-vm-toggle-${uuid(3)}`));
    expect(bulkCount()).toHaveTextContent('1 selected');
    expect(bulkNote()).toHaveTextContent('Includes 1 device folded out of view on this page');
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
