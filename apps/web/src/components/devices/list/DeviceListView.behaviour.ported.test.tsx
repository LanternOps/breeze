/**
 * Cases of the old list's `DeviceList.{networkRows,unified,exportCsv,moveSite}`
 * suites, written against `DeviceListView` (feature #13852, wave #13860).
 * The new list is server-sorted, server-filtered and server-exported: a case
 * that used to sort, filter or write CSV in the browser now asserts what the
 * list ASKS the server for, or that it draws the server's order untouched.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_LIST_COLUMN_IDS, type DeviceListQuery, type FilterConditionGroup } from '@breeze/shared';

import '../../../lib/i18n';
import { downloadBlob } from '../../../lib/downloadBlob';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../../shared/Toast';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { BULK_SITE_MOVE_CAP } from '../bulkActionGating';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
import { serveDeviceList, summary, uuid } from './deviceListTestKit';

const granted = vi.hoisted(() => new Set<string>());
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
  usePermissions: () => ({
    permissions: [],
    can: (resource: string, action: string) => granted.has('*') || granted.has(`${resource}:${action}`),
  }),
}));
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: ({ value }: { value: FilterConditionGroup | null }) => (
    <div data-testid="toolbar-stub" data-filter={JSON.stringify(value)} />
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'devices-list-v2';
const COUNTS = { agent: 3, network: 2, manual: 0 };

const nid = (n: number) => `network:${uuid(n)}`;
const aid = (n: number) => `agent:${uuid(n)}`;
const net = (n: number, hostname: string, over: Parameters<typeof summary>[1] = {}) =>
  summary(n, { class: 'network', rowId: nid(n), hostname, assetType: 'switch', lanIp: '10.20.0.2', os: null, osVersion: null, deviceRole: null, agentId: null, ...over });

function renderView(overrides: Partial<DeviceListViewProps> = {}) {
  const props: DeviceListViewProps = { context: { scope: 'all' }, handlers: { reboot: vi.fn() }, messagingEnabled: false, ...overrides };
  return render(<DeviceListView {...props} />);
}
const table = () => screen.getByTestId(`${LIST}-table`);
const inTable = () => within(table());
const ready = async (hostname: string) => {
  await screen.findByTestId(`${LIST}-table`);
  await inTable().findByText(hostname);
};
const isDisabled = (el: HTMLElement) => el.getAttribute('aria-disabled') === 'true';
const tickRow = (rowId: string) => fireEvent.click(inTable().getByTestId(`${LIST}-table-select-${rowId}`));
const tickPage = () => fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
const openRowMenu = (rowId: string) => fireEvent.click(inTable().getByTestId(`${LIST}-menu-${rowId}`));
function bulkControl(id: string): HTMLElement | null {
  const testId = `${LIST}-bulk-action-${id}`;
  const direct = screen.queryByTestId(testId);
  if (direct) return direct;
  if (!screen.queryByRole('menu')) {
    const more = screen.queryByTestId(`${LIST}-bulk-more`);
    if (more) fireEvent.click(more);
  }
  return screen.queryByTestId(testId);
}
/** Stores this account's list settings: hostname plus `extra` shown. */
function seedColumns(extra: string[], pageSize = 50, only = false) {
  const shown = ['hostname', ...extra];
  const columns = shown.map((id) => ({ id, visible: true }));
  // `only`: every other column is hidden (the rest otherwise keep their defaults).
  if (only) for (const id of DEVICE_LIST_COLUMN_IDS) if (!shown.includes(id)) columns.push({ id, visible: false });
  window.localStorage.setItem('breeze.list.u1.devices', JSON.stringify({ v: 1, columns, pageSize }));
}
/** Row text of the primary name cell, in DOM order. */
const rowOrder = () =>
  Array.from(table().querySelectorAll('tbody tr td:nth-child(2) span.font-medium')).map((el) => el.textContent);

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(downloadBlob).mockReset();
  vi.mocked(showToast).mockReset();
  granted.clear();
  granted.add('*');
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

describe('ported: unified agent + network rows (old DeviceList.unified, #1322)', () => {
  const mixed = () => [summary(1, { hostname: 'agent-box' }), net(2, 'Lobby Printer', { assetType: 'printer' })];

  it('draws a class badge on agent and network rows, each saying its own class', async () => {
    seedColumns(['class']);
    serveDeviceList(fetchMock, () => ({ rows: mixed(), total: 2, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=all');
    renderView();
    await ready('agent-box');
    expect(inTable().getByTestId(`device-${uuid(1)}-class-badge`)).toHaveTextContent(/Agent/i);
    expect(inTable().getByTestId(`device-${uuid(2)}-class-badge`)).toHaveTextContent(/Network/i);
  });

  it('links a network row hostname to its network page, not /devices/:id (#14531)', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [net(2, 'Lobby Printer')], total: 1, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=network');
    renderView();
    await ready('Lobby Printer');
    expect(inTable().getByText('Lobby Printer').closest('a')).toHaveAttribute('href', `/devices/network/${uuid(2)}`);
  });

  it('the View button of a network row hands the page that row', async () => {
    const view = vi.fn();
    const row = net(2, 'Lobby Printer');
    serveDeviceList(fetchMock, () => ({ rows: [row], total: 1, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=network');
    renderView({ handlers: { view } });
    await ready('Lobby Printer');
    fireEvent.click(inTable().getByTestId(`${LIST}-inline-view-${nid(2)}`));
    await waitFor(() => expect(view).toHaveBeenCalledTimes(1));
    expect(view.mock.calls[0]![0]).toEqual([expect.objectContaining({ rowId: nid(2), class: 'network' })]);
  });

  it('draws agent-only columns blank for a network row (no 0% metric)', async () => {
    seedColumns(['cpu', 'ram', 'os']);
    serveDeviceList(fetchMock, () => ({
      rows: [net(2, 'Lobby Printer', { cpuPercent: 0, ramPercent: 0 })],
      total: 1,
      classCounts: COUNTS,
    }));
    window.history.replaceState(null, '', '/devices#class=network');
    renderView();
    await ready('Lobby Printer');
    const row = inTable().getByText('Lobby Printer').closest('tr')!;
    expect(within(row).queryByText('0%')).toBeNull();
  });

  it('Role shows the function on an agent row and a dash on a network row (#1386)', async () => {
    seedColumns(['role']);
    serveDeviceList(fetchMock, () => ({ rows: [summary(1, { deviceRole: 'workstation' }), net(2, 'Lobby Printer')], total: 2, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=all');
    renderView();
    await ready('Lobby Printer');
    const agentRole = inTable().getByTestId(`device-${uuid(1)}-role`);
    expect(within(agentRole).getByLabelText('Workstation')).toBeInTheDocument();
    const netRole = inTable().getByTestId(`device-${uuid(2)}-role`);
    expect(netRole).toHaveTextContent('—');
    expect(within(netRole).queryByLabelText(/workstation|server|printer/i)).toBeNull();
  });

  it('draws the rows in the order the server returned them, never re-sorted in the browser', async () => {
    // The old list re-sorted the merged union by name; the server owns order now.
    // The first two would swap under a numeric-name sort; the blank name would sink.
    const rows = [
      summary(1, { hostname: 'node-10' }),
      net(2, 'bravo-switch'),
      summary(3, { hostname: '   ' }),
      summary(4, { hostname: 'alpha-pc' }),
    ];
    serveDeviceList(fetchMock, () => ({ rows, total: 4, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=all');
    renderView();
    await ready('alpha-pc');
    expect(rowOrder()).toEqual(['node-10', 'bravo-switch', '   ', 'alpha-pc']);
  });
});

describe('ported: network rows and keyboard access (old DeviceList.networkRows)', () => {
  it('offers View once per network row, wired to that row, and no Connect on them', async () => {
    const view = vi.fn();
    serveDeviceList(fetchMock, () => ({ rows: [net(2, 'core-sw'), net(3, 'fw-edge')], total: 2, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=network');
    renderView({ handlers: { view, connect: vi.fn() } });
    await ready('core-sw');
    fireEvent.click(inTable().getByTestId(`${LIST}-inline-view-${nid(3)}`));
    await waitFor(() => expect(view).toHaveBeenCalledTimes(1));
    expect(view.mock.calls[0]![0]).toEqual([expect.objectContaining({ id: uuid(3) })]);
    expect(inTable().queryByTestId(`${LIST}-inline-connect-${nid(2)}`)).toBeNull();
  });

  it('uses the same status word as the card view (Online, not Up)', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: COUNTS }));
    renderView();
    await ready('host-1');
    expect(inTable().getByText('Online')).toBeInTheDocument();
    expect(screen.queryByText('Up')).toBeNull();
  });

  it('draws one class segment on the page and no second facet inside the list', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: COUNTS }));
    renderView();
    await ready('host-1');
    expect(screen.getAllByTestId('device-class-segment')).toHaveLength(1);
    expect(screen.queryByTestId('device-class-filter-all')).toBeNull();
    expect(screen.getAllByRole('group', { name: /device class/i })).toHaveLength(1);
  });

  it('on the network class the agent-only telemetry columns are not drawn or sortable, on agents they are', async () => {
    seedColumns(['os', 'cpu']);
    const server = serveDeviceList(fetchMock, (q) => ({
      rows: q.class === 'network' ? [net(2, 'core-sw')] : [summary(1)],
      total: 1,
      classCounts: COUNTS,
    }));
    window.history.replaceState(null, '', '/devices#class=network');
    renderView();
    await ready('core-sw');
    expect(screen.queryByTestId(`${LIST}-table-sort-os`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-table-sort-cpu`)).toBeNull();
    fireEvent.click(screen.getByTestId('device-class-segment-agent'));
    await ready('host-1');
    expect(server.queries.at(-1)!.class).toBe('agent');
    expect(screen.getByTestId(`${LIST}-table-sort-os`)).toBeInTheDocument();
    expect(screen.getByTestId(`${LIST}-table-sort-cpu`)).toBeInTheDocument();
  });

  it('sends the quick search (an IP matches a network device there) to the server, not a browser filter', async () => {
    // The toolbar stand-in above does not drive search; the hash carries it.
    const server = serveDeviceList(fetchMock, () => ({ rows: [net(2, 'fw-edge', { lanIp: '10.20.0.1' })], total: 1, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=all&q=10.20.0.1');
    renderView();
    await ready('fw-edge');
    expect(JSON.stringify(server.queries[0])).toContain('10.20.0.1');
  });
});

describe('ported: a mixed selection tells the truth (old DeviceList.networkRows)', () => {
  const handlers = () => ({ reboot: vi.fn(), compare: vi.fn() });

  it('with no agent selected, agent-only actions are disabled and say they are agent-only', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [net(2, 'core-sw'), net(3, 'fw-edge')], total: 2, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=network');
    const h = handlers();
    renderView({ handlers: h });
    await ready('core-sw');
    tickPage();
    const reboot = bulkControl('reboot')!;
    expect(isDisabled(reboot)).toBe(true);
    expect(`${reboot.getAttribute('title') ?? ''}${reboot.textContent}`).toMatch(/does not apply to any selected/i);
    fireEvent.click(reboot);
    expect(h.reboot).not.toHaveBeenCalled();
  });

  it('on a mixed selection the agent-only action stays enabled and names how many rows it will reach', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1), summary(2), net(3, 'core-sw')], total: 3, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=all');
    const h = handlers();
    renderView({ handlers: h });
    await ready('core-sw');
    tickPage();
    const reboot = bulkControl('reboot')!;
    expect(isDisabled(reboot)).toBe(false);
    expect(reboot.getAttribute('title')).toMatch(/1 of 3 selected will be skipped/);
  });

  it('a filter change clears the ticked rows, so the bar never counts devices that left the list', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1), net(3, 'core-sw')], total: 2, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=all');
    renderView({ handlers: handlers() });
    await ready('core-sw');
    tickPage();
    expect(screen.getByTestId(`${LIST}-bulk`)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('device-class-segment-agent'));
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull());
  });
});

describe('ported: Move to site (old DeviceList.moveSite, #9796)', () => {
  const agentIn = (n: number, orgId: string, over: Parameters<typeof summary>[1] = {}) => summary(n, { orgId, orgName: orgId, ...over });

  it('an agent row offers Move to site, which hands the page that device', async () => {
    const move = vi.fn();
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: COUNTS }));
    renderView({ handlers: { 'move-site': move } });
    await ready('host-1');
    openRowMenu(aid(1));
    fireEvent.click(screen.getByTestId(`${LIST}-action-move-site-${aid(1)}`));
    await waitFor(() => expect(move).toHaveBeenCalledTimes(1));
    expect(move.mock.calls[0]![0]).toEqual([expect.objectContaining({ id: uuid(1) })]);
  });

  it('is left out of the row menu without devices:write', async () => {
    granted.clear();
    granted.add('devices:read');
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: COUNTS }));
    renderView({ handlers: { 'move-site': vi.fn(), reboot: vi.fn() } });
    await ready('host-1');
    expect(screen.queryByTestId(`${LIST}-menu-${aid(1)}`) === null || (openRowMenu(aid(1)), true)).toBe(true);
    expect(screen.queryByTestId(`${LIST}-action-move-site-${aid(1)}`)).toBeNull();
  });

  it('is enabled when every ticked agent shares one org, and hands the page the ticked rows', async () => {
    const move = vi.fn();
    serveDeviceList(fetchMock, () => ({ rows: [agentIn(1, 'org-1'), agentIn(2, 'org-1', { siteId: 'site-2', siteName: 'Lab' })], total: 2, classCounts: COUNTS }));
    renderView({ handlers: { 'move-site': move } });
    await ready('host-1');
    tickPage();
    const item = bulkControl('move-site')!;
    expect(isDisabled(item)).toBe(false);
    fireEvent.click(item);
    await waitFor(() => expect(move).toHaveBeenCalledTimes(1));
    expect(move.mock.calls[0]![0].map((r: { id: string }) => r.id)).toEqual([uuid(1), uuid(2)]);
  });

  it('is disabled with the mixed-organization reason when the ticked agents span two orgs', async () => {
    const move = vi.fn();
    serveDeviceList(fetchMock, () => ({ rows: [agentIn(1, 'org-1'), agentIn(2, 'org-2')], total: 2, classCounts: COUNTS }));
    renderView({ handlers: { 'move-site': move } });
    await ready('host-1');
    tickPage();
    const item = bulkControl('move-site')!;
    expect(isDisabled(item)).toBe(true);
    expect(`${item.getAttribute('title') ?? ''}${item.textContent}${document.body.textContent}`).toMatch(/more than one organization/i);
    fireEvent.click(item);
    expect(move).not.toHaveBeenCalled();
  });

  it('ignores a network row in another org (only agents move)', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [agentIn(1, 'org-1'), net(2, 'sw', { orgId: 'org-2', orgName: 'org-2' })], total: 2, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=all');
    renderView({ handlers: { 'move-site': vi.fn() } });
    await ready('sw');
    tickPage();
    expect(isDisabled(bulkControl('move-site')!)).toBe(false);
  });

  it(`is disabled with the cap reason above ${BULK_SITE_MOVE_CAP} ticked agents, never chunked`, async () => {
    const move = vi.fn();
    const rows = Array.from({ length: BULK_SITE_MOVE_CAP + 1 }, (_, i) => summary(i + 1));
    serveDeviceList(fetchMock, () => ({ rows, total: rows.length, classCounts: COUNTS }));
    seedColumns([], 200);
    renderView({ handlers: { 'move-site': move } });
    await ready('host-1');
    tickPage();
    const item = bulkControl('move-site')!;
    expect(isDisabled(item)).toBe(true);
    expect(`${item.getAttribute('title') ?? ''}${document.body.textContent}`).toContain(String(BULK_SITE_MOVE_CAP));
    fireEvent.click(item);
    expect(move).not.toHaveBeenCalled();
  }, 30_000);

  it('is left out of the bulk bar without devices:write', async () => {
    granted.clear();
    granted.add('devices:read');
    serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1, classCounts: COUNTS }));
    renderView({ handlers: { 'move-site': vi.fn(), reboot: vi.fn() } });
    await ready('host-1');
    tickPage();
    expect(bulkControl('move-site')).toBeNull();
  });
});

describe('ported: Export CSV (old DeviceList.exportCsv, #9726) through the server export', () => {
  type ExportBody = { query: DeviceListQuery; columns: string[]; rowIds?: string[] };
  const csv = () =>
    new Response('Device\r\nhost-1\r\n', {
      status: 200,
      headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="devices-2026-12-13.csv"' },
    });
  const serve = (rows = [summary(1), summary(2), summary(3)], total = rows.length, exportResponse: () => Response | Promise<Response> = csv) =>
    serveDeviceList(fetchMock, () => ({ rows, total }), (url) => (url === '/devices/query/export' ? exportResponse() : undefined));
  const bodies = (s: ReturnType<typeof serve>) =>
    s.calls.filter((c) => c.url === '/devices/query/export').map((c) => c.body as ExportBody);
  const openExport = async () => {
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
  };

  it('exports the visible columns in their current order, hostname first', async () => {
    seedColumns(['status', 'site', 'agentVersion'], 50, true);
    const s = serve();
    renderView();
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-matching`));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(bodies(s)[0]!.columns).toEqual(['hostname', 'status', 'site', 'agentVersion']);
  });

  it('exports the active filter: the export carries the same query as the list read', async () => {
    const s = serve();
    window.history.replaceState(null, '', '/devices#q=host-2');
    renderView();
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-matching`));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(bodies(s)[0]!.query)).toContain('host-2');
    expect(bodies(s)[0]!.query).toEqual(s.queries.at(-1));
  });

  it('does not ask for decommissioned devices unless the page includes them', async () => {
    const s = serve();
    renderView();
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-matching`));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    const withRemoved = JSON.stringify(bodies(s)[0]!.query);
    expect(withRemoved).not.toMatch(/decommissioned/);
  });

  it('the this-page export is disabled and does nothing when no device matches', async () => {
    const s = serve([], 0);
    renderView();
    await screen.findByTestId(`${LIST}-export`);
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    const item = await screen.findByTestId(`${LIST}-export-page`);
    expect(isDisabled(item)).toBe(true);
    fireEvent.click(item);
    expect(bodies(s)).toHaveLength(0);
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('a download that throws shows an error toast and saves nothing', async () => {
    const s = serve([summary(1)], 1, () => { throw new Error('boom'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    renderView();
    await openExport();
    fireEvent.click(await screen.findByTestId(`${LIST}-export-page`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/\S/) })));
    expect(bodies(s)).toHaveLength(1);
    expect(downloadBlob).not.toHaveBeenCalled();
  });
});

describe('ported: Enter opens the device (old DeviceList.polish, #13863)', () => {
  beforeEach(() => vi.mocked(navigateTo).mockReset());

  it('Enter on a device row opens the device, as clicking its name does', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1, { hostname: 'agent-box' })], total: 1, classCounts: COUNTS }));
    renderView();
    await ready('agent-box');
    const box = inTable().getByTestId(`${LIST}-table-select-${aid(1)}`);
    box.focus();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(navigateTo).toHaveBeenCalledWith(`/devices/${uuid(1)}`);
    expect(box).not.toBeChecked();
  });

  it('Space on the row checkbox selects the row and opens nothing', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [summary(1, { hostname: 'agent-box' })], total: 1, classCounts: COUNTS }));
    renderView();
    await ready('agent-box');
    const box = inTable().getByTestId(`${LIST}-table-select-${aid(1)}`);
    box.focus();
    fireEvent.keyDown(box, { key: ' ' });
    fireEvent.click(box);
    expect(box).toBeChecked();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('Enter on a network row opens its network page, as clicking its name does (#14531)', async () => {
    serveDeviceList(fetchMock, () => ({ rows: [net(2, 'Lobby Printer')], total: 1, classCounts: COUNTS }));
    window.history.replaceState(null, '', '/devices#class=network');
    renderView();
    await ready('Lobby Printer');
    fireEvent.keyDown(inTable().getByTestId(`${LIST}-table-select-${nid(2)}`), { key: 'Enter' });
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(navigateTo).toHaveBeenCalledWith(`/devices/network/${uuid(2)}`);
  });
});

describe('ported: row badges in the default columns (old DeviceList.statusHealthBadges, #13863)', () => {
  it('the default Status column of the list draws a row badge from the list query', async () => {
    serveDeviceList(fetchMock, () => ({
      rows: [summary(1, { hostname: 'agent-box', helperInstallIssue: 'awaiting_server_offer' })],
      total: 1,
      classCounts: COUNTS,
    }));
    renderView();
    await ready('agent-box');
    expect(inTable().getByTestId(`device-${uuid(1)}-status-helper-install-issue`)).toHaveTextContent('Not installed');
  });
});
