import '@/lib/i18n';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { deviceListQuerySchema, shownDeviceStatus } from '@breeze/shared';
import type { DeviceListQuery, DeviceSummary, FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import ScriptExecutionModal, { type Device } from './ScriptExecutionModal';
import type { Script } from './ScriptList';
import { json, serveDeviceList, summary as row, uuid } from '../devices/list/deviceListTestKit';
import { fetchWithAuth } from '../../stores/auth';

const ambient = vi.hoisted(() => ({ orgId: null as string | null }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  getAmbientOrgId: () => ambient.orgId,
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = fetchWithAuth as unknown as Mock;

const SITE_1 = uuid(801);
const SITE_2 = uuid(802);
const summary = (n: number, over: Partial<DeviceSummary> = {}) => row(n, { siteId: SITE_1, ...over });

const script: Script = {
  id: 'sc-1',
  name: 'Flush DNS Cache',
  language: 'powershell',
  category: 'Network',
  osTypes: ['windows'],
  createdAt: '2026-08-13T00:00:00.000Z',
  updatedAt: '2026-08-13T00:00:00.000Z',
};

/** Reads the few conditions these tests send, as the server would. */
function matches(device: DeviceSummary, node: FilterCondition | FilterConditionGroup): boolean {
  if ('conditions' in node) {
    const results = node.conditions.map((child) => matches(device, child));
    return node.operator === 'AND' ? results.every(Boolean) : results.some(Boolean);
  }
  const held = node.field === 'osType' ? device.os : node.field === 'status' ? shownDeviceStatus(device) : (device as unknown as Record<string, unknown>)[node.field];
  if (node.operator === 'contains') return String(held ?? '').toLowerCase().includes(String(node.value).toLowerCase());
  if (node.operator === 'equals') return held === node.value;
  if (node.operator === 'in') return (node.value as string[]).includes(String(held));
  throw new Error(`Unexpected operator ${node.operator}`);
}

const asOption = (d: DeviceSummary) => ({
  id: d.id, hostname: d.hostname, displayName: d.displayName, osType: d.os, status: d.status, siteId: d.siteId, siteName: d.siteName,
});

/** One fleet behind every read the dialog can make. `refuse` answers a filtered read in place of the fleet. */
function serveFleet(fleet: DeviceSummary[], refuse: (q: DeviceListQuery, n: number) => Response | null = () => null) {
  let reads = 0;
  const server = serveDeviceList(
    fetchMock,
    (q) => {
      deviceListQuerySchema.parse(q);
      const refused = refuse(q, ++reads);
      if (refused) return refused;
      const all = fleet
        .filter((d) => !q.scope.siteIds || q.scope.siteIds.includes(d.siteId ?? ''))
        .filter((d) => !q.filter || matches(d, q.filter));
      return { rows: all.slice((q.page - 1) * q.pageSize, q.page * q.pageSize), total: all.length };
    },
    (url, body) => {
      if (url.startsWith('/devices/options')) {
        const params = new URL(url, 'http://x').searchParams;
        const search = params.get('search')?.toLowerCase();
        const all = fleet
          .filter((d) => !params.get('siteId') || d.siteId === params.get('siteId'))
          .filter((d) => !params.get('status') || d.status === params.get('status'))
          .filter((d) => !params.get('osType') || d.os === params.get('osType'))
          .filter((d) => !search || d.hostname.includes(search));
        const limit = Number(params.get('limit'));
        const included = (params.get('includeIds') ?? '').split(',');
        const data = [...new Set([...all.slice(0, limit), ...fleet.filter((d) => included.includes(d.id))])];
        return json({
          data: data.map(asOption),
          page: { nextCursor: all.length > limit ? 'next' : null, returned: data.length, total: all.length, hasMore: all.length > limit, observedAt: '' },
        });
      }
      if (url.startsWith('/filters/preview')) {
        const all = fleet.filter((d) => matches(d, (body as { conditions: FilterConditionGroup }).conditions));
        return json({ data: { totalCount: all.length, devices: all.slice(0, 10).map(asOption), evaluatedAt: '' } });
      }
      return undefined;
    },
  );
  return server;
}

function openDialog(props: Partial<Parameters<typeof ScriptExecutionModal>[0]> = {}) {
  const onExecute = vi.fn().mockResolvedValue({ requestId: 'r', status: 'queued', targets: [] });
  render(<ScriptExecutionModal script={script} isOpen onClose={vi.fn()} onExecute={onExecute} {...props} />);
  return onExecute;
}

const toggleFilter = () => fireEvent.click(screen.getByRole('button', { name: /Advanced Filters/ }));
/** The value box of the builder's only condition (hostname contains …). */
const conditionInput = () => screen.getByTestId('script-advanced-filter').querySelector('input') as HTMLInputElement;
const filterBy = (value: string) => fireEvent.change(conditionInput(), { target: { value } });
const box = (hostname: string) => (screen.queryByText(hostname)?.closest('label')?.querySelector('input') ?? null) as HTMLInputElement | null;
const selectAll = () => screen.queryByRole('button', { name: 'Select all' });

async function run() {
  await waitFor(() => expect(screen.getByRole('button', { name: 'Execute' })).not.toHaveAttribute('aria-disabled'));
  fireEvent.click(screen.getByRole('button', { name: 'Execute' }));
  const text = (await screen.findByTestId('device-confirm-text')).textContent;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Execute' })); });
  return text;
}

const fleet = [
  summary(1, { hostname: 'alpha-1' }),
  summary(2, { hostname: 'alpha-2', siteId: SITE_2 }),
  summary(3, { hostname: 'beta-1' }),
  summary(4, { hostname: 'alpha-off', status: 'offline' }),
  summary(5, { hostname: 'alpha-mac', os: 'macos' }),
];

describe('ScriptExecutionModal advanced filter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ambient.orgId = null;
  });

  it('offers and selects only the matching devices, and runs on exactly those', async () => {
    serveFleet(fleet);
    const onExecute = openDialog();
    await waitFor(() => expect(box('beta-1')).toBeInTheDocument());
    toggleFilter();
    filterBy('alpha');

    await waitFor(() => expect(selectAll()).toBeInTheDocument());
    expect(box('alpha-1')).toBeInTheDocument();
    expect(box('beta-1')).toBeNull();
    expect(box('alpha-off')).toBeNull();
    expect(box('alpha-mac')).toBeNull();
    expect(screen.getByText('2 matches')).toBeInTheDocument();
    fireEvent.click(selectAll()!);
    expect(await run()).toContain('2');
    expect(onExecute.mock.calls[0][1]).toEqual([uuid(1), uuid(2)]);
  });

  it('offers no device for a number nobody typed, and asks with the typed 0 (#13119)', async () => {
    const queries: DeviceListQuery[] = [];
    serveFleet(fleet, (q) => { queries.push(q); return json({ data: [], pagination: { page: 1, limit: 1, total: 0 } }); });
    openDialog();
    await waitFor(() => expect(box('alpha-1')).toBeInTheDocument());
    toggleFilter();
    fireEvent.click(screen.getByTestId('condition-field-button'));
    fireEvent.click(screen.getByTestId('condition-field-hardware.cpuCores'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
    expect(queries).toEqual([]);
    expect(box('alpha-1')).toBeNull();
    fireEvent.change(screen.getByTestId('value-number-input'), { target: { value: '0' } });
    await waitFor(() => expect(queries.length).toBeGreaterThan(0));
    expect(JSON.stringify(queries[0]!.filter)).toContain('{"field":"hardware.cpuCores","operator":"equals","value":0}');
  });

  it('keeps offering a connected device in maintenance, as it does without a filter', async () => {
    const leased = summary(6, { hostname: 'alpha-leased', maintenanceUntil: new Date(Date.now() + 3_600_000).toISOString() });
    serveFleet([...fleet, leased]);
    openDialog();
    await waitFor(() => expect(box('alpha-leased')).toBeInTheDocument());
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(box('beta-1')).toBeNull());
    await waitFor(() => expect(box('alpha-leased')).toBeInTheDocument());
    expect(box('alpha-off')).toBeNull();
  });

  it('applies search, status and site together with an any-of filter', async () => {
    const server = serveFleet(fleet);
    openDialog({ sites: [{ id: SITE_1, name: 'Main' }, { id: SITE_2, name: 'Branch' }] });
    await waitFor(() => expect(box('alpha-1')).toBeInTheDocument());
    toggleFilter();
    fireEvent.change(screen.getByDisplayValue('All conditions (AND)'), { target: { value: 'OR' } });
    filterBy('a');
    await waitFor(() => expect(box('beta-1')).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Search devices'), { target: { value: 'alpha' } });
    await waitFor(() => expect(box('beta-1')).toBeNull());
    fireEvent.change(screen.getByDisplayValue('All Sites'), { target: { value: SITE_1 } });
    await waitFor(() => expect(screen.getByText('1 match')).toBeInTheDocument());
    expect(box('alpha-1')).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('Online'), { target: { value: 'offline' } });
    await waitFor(() => expect(box('alpha-off')).toBeInTheDocument());
    expect(box('alpha-1')).toBeNull();
    expect(server.queries.at(-1)?.scope).toEqual({ siteIds: [SITE_1] });
  });

  it('counts every match and offers Select all only once every page is loaded', async () => {
    const many = Array.from({ length: 230 }, (_, i) => summary(i + 1, { hostname: `alpha-${i + 1}` }));
    serveFleet([...many, summary(500, { hostname: 'beta-1' })]);
    const onExecute = openDialog();
    await waitFor(() => expect(box('alpha-1')).toBeInTheDocument());
    toggleFilter();
    filterBy('alpha');

    await waitFor(() => expect(screen.getByText('230 matches')).toBeInTheDocument());
    expect(selectAll()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(selectAll()).toBeInTheDocument());
    fireEvent.click(selectAll()!);
    expect(await run()).toContain('230');
    expect(onExecute.mock.calls[0][1]).toHaveLength(230);
    expect(onExecute.mock.calls[0][1]).not.toContain(uuid(500));
  });

  it('reads the list again when it moved between two pages, so no match is left out', async () => {
    const many = Array.from({ length: 230 }, (_, i) => summary(i + 1, { hostname: `alpha-${i + 1}` }));
    serveFleet(many);
    const onExecute = openDialog();
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(screen.getByText('230 matches')).toBeInTheDocument());
    many.shift(); // alpha-201 is now the last row of page 1
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(selectAll()).toBeInTheDocument());
    fireEvent.click(selectAll()!);
    await run();
    expect([...onExecute.mock.calls[0][1]].sort()).toEqual(many.map((d) => d.id).sort());
  });

  it('reads a page again when its rows and total disagree, and asks to retry only when they keep doing so', async () => {
    let wrong = 1;
    serveFleet(fleet, () => (wrong-- > 0
      ? json({ data: [fleet[0]], pagination: { page: 1, pageSize: 200, total: 2 }, appliedSort: null, evaluatedAt: '' })
      : null));
    openDialog();
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(selectAll()).toBeInTheDocument());
    expect(box('alpha-2')).toBeInTheDocument();
    wrong = 2;
    filterBy('alph');
    expect(await screen.findByText(/changed while they were loading/)).toBeInTheDocument();
    expect(selectAll()).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('offers nothing to select while the filter is applied or when it fails, and Retry applies it', async () => {
    serveFleet(fleet, (_q, n) => (n === 1 ? json({ error: 'The list query exceeded its time budget.' }, 503) : null));
    openDialog();
    await waitFor(() => expect(box('beta-1')).toBeInTheDocument());
    toggleFilter();
    filterBy('alpha');
    // At once, before any answer.
    expect(selectAll()).toBeNull();
    expect(screen.queryAllByRole('checkbox').filter((el) => !(el as HTMLInputElement).disabled)).toHaveLength(0);

    expect(await screen.findByText('The list query exceeded its time budget.')).toBeInTheDocument();
    expect(selectAll()).toBeNull();
    expect(box('beta-1')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(selectAll()).toBeInTheDocument());
    expect(box('beta-1')).toBeNull();
  });

  it('says an incomplete condition is not applied and offers no device meanwhile', async () => {
    const server = serveFleet(fleet);
    openDialog();
    await waitFor(() => expect(box('beta-1')).toBeInTheDocument());
    fireEvent.click(box('beta-1')!);
    toggleFilter();
    expect(screen.getByTestId('script-advanced-filter-incomplete')).toHaveTextContent(/Finish every condition/);
    expect(selectAll()).toBeNull();
    expect(box('alpha-1')).toBeNull();
    expect(box('beta-1')).toBeChecked();
    expect(screen.getByRole('button', { name: 'Execute' })).toHaveAttribute('aria-disabled', 'true');
    expect(server.queries).toHaveLength(0);

    toggleFilter();
    await waitFor(() => expect(selectAll()).toBeInTheDocument());
    expect(box('alpha-1')).toBeEnabled();
    expect(box('beta-1')).toBeChecked();
  });

  it('keeps a device ticked before the filter changed, marked as outside it, and counts it in the run', async () => {
    serveFleet(fleet);
    const onExecute = openDialog();
    toggleFilter();
    filterBy('beta');
    await waitFor(() => expect(box('beta-1')).toBeEnabled());
    fireEvent.click(box('beta-1')!);
    filterBy('alpha');
    await waitFor(() => expect(box('alpha-1')).toBeInTheDocument());
    const row = box('beta-1')!.closest('label')!;
    expect(box('beta-1')).toBeChecked();
    expect(within(row).getByText('Outside the filters')).toBeInTheDocument();
    expect(screen.getByTestId('script-selection-outside-filter')).toHaveTextContent('1 selected device');
    expect(screen.getByText('2 matches')).toBeInTheDocument();

    fireEvent.click(box('alpha-1')!);
    expect(screen.getByText('2 devices selected')).toBeInTheDocument();
    expect(await run()).toContain('2');
    expect(onExecute.mock.calls[0][1]).toEqual([uuid(3), uuid(1)]);
  });

  it('Select all replaces a selection outside the filter with exactly the matching devices', async () => {
    serveFleet(fleet);
    const onExecute = openDialog();
    await waitFor(() => expect(box('beta-1')).toBeInTheDocument());
    fireEvent.click(box('beta-1')!);
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(selectAll()).toBeInTheDocument());
    expect(screen.queryByTestId('script-selection-removed')).toBeNull();
    fireEvent.click(selectAll()!);
    expect(box('beta-1')).toBeNull();
    expect(screen.getByTestId('script-selection-removed')).toHaveTextContent('1 selected device outside the filters was removed');
    await run();
    expect(onExecute.mock.calls[0][1]).toEqual([uuid(1), uuid(2)]);
  });

  it('does not call a selected device outside the filters while matches are still to load', async () => {
    const many = Array.from({ length: 230 }, (_, i) => summary(i + 1, { hostname: `alpha-${i + 1}` }));
    serveFleet(many);
    openDialog({ initialDeviceIds: [uuid(220)] });
    await waitFor(() => expect(box('alpha-220')).toBeInTheDocument());
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(screen.getByText('230 matches')).toBeInTheDocument());
    const row = box('alpha-220')!.closest('label')!;
    expect(within(row).queryByText('Outside the filters')).toBeNull();
    expect(within(row).getByText('Not in the devices loaded so far')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.queryByText('Not in the devices loaded so far')).toBeNull());
    expect(box('alpha-220')).toBeChecked();
  });

  it('closes the confirmation when the filter changes', async () => {
    serveFleet(fleet);
    openDialog();
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(selectAll()).toBeInTheDocument());
    fireEvent.click(selectAll()!);
    fireEvent.click(screen.getByRole('button', { name: 'Execute' }));
    expect(screen.getByTestId('device-confirm-text')).toBeInTheDocument();
    filterBy('beta');
    expect(screen.queryByTestId('device-confirm-text')).toBeNull();
  });

  it('reads the pinned organization, or the one the console is on', async () => {
    ambient.orgId = uuid(900);
    const server = serveFleet(fleet);
    openDialog();
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(server.queries).toHaveLength(1));
    expect(server.queries[0].scope).toEqual({ orgIds: [uuid(900)] });
  });

  it('pins a filtered read to the organization that owns the script', async () => {
    ambient.orgId = uuid(900);
    const server = serveFleet(fleet);
    openDialog({ script: { ...script, orgId: uuid(901) } });
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(server.queries).toHaveLength(1));
    expect(server.queries[0].scope).toEqual({ orgIds: [uuid(901)] });
  });

  it('narrows a list the caller passes to its devices that match', async () => {
    serveFleet(fleet);
    const devices: Device[] = [1, 3].map((n) => ({
      id: uuid(n), hostname: fleet[n - 1].hostname, os: 'windows', status: 'online', siteId: SITE_1, siteName: 'Main',
    }));
    const onExecute = openDialog({ devices });
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(selectAll()).toBeInTheDocument());
    expect(screen.getByText('1 match')).toBeInTheDocument();
    fireEvent.click(selectAll()!);
    await run();
    expect(onExecute.mock.calls[0][1]).toEqual([uuid(1)]);
  });

  it('disables the previous matches in the moment the filter changes', async () => {
    serveFleet(fleet);
    openDialog();
    toggleFilter();
    filterBy('beta');
    await waitFor(() => expect(box('beta-1')).toBeEnabled());
    filterBy('alpha');
    expect(box('beta-1')).toBeDisabled();
    expect(selectAll()).toBeNull();
    await waitFor(() => expect(box('alpha-1')).toBeEnabled());
    expect(box('beta-1')).toBeNull();
  });

  it('drops a page that answers after the filter changed', async () => {
    const many = Array.from({ length: 230 }, (_, i) => summary(i + 1, { hostname: `alpha-${i + 1}` }));
    serveFleet([...many, summary(500, { hostname: 'beta-1' })]);
    openDialog();
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(screen.getByText('230 matches')).toBeInTheDocument());
    const answer = fetchMock.getMockImplementation()!;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/devices/query' && JSON.parse(String(init?.body)).page === 2) await held;
      return answer(url, init);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    filterBy('beta');
    await waitFor(() => expect(box('beta-1')).toBeEnabled());
    await act(async () => { release(); await held; });
    expect(box('alpha-201')).toBeNull();
    expect(screen.getByText('1 match')).toBeInTheDocument();
  });

  it('offers no Select all when a later page fails, and Retry reads the list again', async () => {
    const many = Array.from({ length: 230 }, (_, i) => summary(i + 1, { hostname: `alpha-${i + 1}` }));
    let failed = false;
    serveFleet(many, (q) => {
      if (q.page !== 2 || failed) return null;
      failed = true;
      return json({ error: 'Page 2 failed' }, 500);
    });
    openDialog();
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(screen.getByText('230 matches')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Page 2 failed')).toBeInTheDocument();
    expect(selectAll()).toBeNull();
    expect(box('alpha-1')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(box('alpha-1')).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(selectAll()).toBeInTheDocument());
  });

  it('says a filter over the list limits cannot be applied, and sends nothing', async () => {
    const server = serveFleet(fleet);
    openDialog();
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(selectAll()).toBeInTheDocument());
    const sent = server.queries.length;
    for (let i = 0; i < 20; i++) fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }));
    const inputs = [...screen.getByTestId('script-advanced-filter').querySelectorAll('input')];
    expect(inputs).toHaveLength(21);
    for (const input of inputs) fireEvent.change(input, { target: { value: 'a' } });
    // Status and operating system take 2 of the 20.
    expect(await screen.findByText(/at most 18 conditions here/)).toBeInTheDocument();
    expect(selectAll()).toBeNull();
    expect(server.queries).toHaveLength(sent);

    // The search takes 2 more; without a status one is free again.
    fireEvent.change(screen.getByLabelText('Search devices'), { target: { value: 'alpha' } });
    expect(await screen.findByText(/at most 16 conditions here/)).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('Online'), { target: { value: 'all' } });
    expect(await screen.findByText(/at most 17 conditions here/)).toBeInTheDocument();
    expect(server.queries).toHaveLength(sent);
  });

  it('keeps the match count and the marks when a selected device no longer exists', async () => {
    serveFleet(fleet);
    openDialog({ initialDeviceIds: [uuid(3), uuid(777)] });
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(screen.getByText('2 matches')).toBeInTheDocument());
    expect(within(box('beta-1')!.closest('label')!).getByText('Outside the filters')).toBeInTheDocument();
    expect(screen.getByText(/could not be resolved/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Execute' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('reads every operating system the script runs on', async () => {
    serveFleet([...fleet, summary(6, { hostname: 'alpha-linux', os: 'linux' })]);
    openDialog({ script: { ...script, osTypes: ['windows', 'macos'] } });
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(screen.getByText('3 matches')).toBeInTheDocument());
    expect(box('alpha-mac')).toBeInTheDocument();
    expect(box('alpha-linux')).toBeNull();
  });

  it('offers no device outside the search in the moments after the filter closes', async () => {
    serveFleet(fleet);
    openDialog();
    toggleFilter();
    filterBy('a');
    await waitFor(() => expect(box('beta-1')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Search devices'), { target: { value: 'alpha-2' } });
    toggleFilter();
    for (let i = 0; i < 40; i++) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      expect(box('beta-1')?.disabled ?? true).toBe(true);
    }
    await waitFor(() => expect(box('alpha-2')).toBeEnabled());
    expect(box('beta-1')).toBeNull();
  });

  it('says how many devices Select all removed until the selection or the filters change', async () => {
    serveFleet(fleet);
    openDialog({ initialDeviceIds: [uuid(3), uuid(4)] });
    toggleFilter();
    filterBy('alpha');
    await waitFor(() => expect(selectAll()).toBeInTheDocument());
    // Unticking one on purpose is not a removal to report.
    fireEvent.click(box('beta-1')!);
    expect(screen.queryByTestId('script-selection-removed')).toBeNull();
    fireEvent.click(selectAll()!);
    expect(screen.getByTestId('script-selection-removed')).toHaveTextContent(/^1 selected device/);
    fireEvent.click(box('alpha-1')!);
    expect(screen.queryByTestId('script-selection-removed')).toBeNull();
    // Nothing outside is left, so another Select all removes nothing.
    fireEvent.click(selectAll()!);
    expect(screen.queryByTestId('script-selection-removed')).toBeNull();
  });
});
