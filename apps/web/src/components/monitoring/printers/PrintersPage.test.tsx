import '@/lib/i18n';

import { fireEvent, act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterConditionGroup, PrinterFleetResponse, PrinterFleetRow, PrinterUsageResponse } from '@breeze/shared';

import PrintersPage from './PrintersPage';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { downloadBlob } from '@/lib/downloadBlob';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '@/components/shared/Toast';
import { giveTabsRoom } from '@/testUtils/tabWidths';
import { parseListHash } from '@/components/shared/list/useListHashState';
import { encodeListFilter } from '@/components/shared/list/listFilterCodec';
import { PRINTERS_TABS } from './printersHash';
import { row, supply, usageRow } from './printerTestFixtures';

vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
// The order and the columns a person chose are saved; the page must not depend on the answer.
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: (sel: (s: unknown) => unknown) => sel({
    currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Org One' }], organizationsLoaded: true, error: null, fetchOrganizations: vi.fn(),
  }),
}));

const scopeState: { scope: 'all' | 'org'; orgId: string | null } = { scope: 'org', orgId: 'org-1' };
vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => (scopeState.scope === 'all'
    ? { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null }
    : { ready: true, status: 'resolved', scope: 'org', orgId: scopeState.orgId, org: null, error: null }),
}));

giveTabsRoom();

const fetchMock = vi.mocked(fetchWithAuth);
const downloadMock = vi.mocked(downloadBlob);
const toastMock = vi.mocked(showToast);
const res = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const SITE_HQ = '7f0c5d0e-3a1b-4c2d-9e8f-1a2b3c4d5e6f';
const SITE_WH = '0b9a8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';
const NOT_MONITORED_ID = 'p-notmon';
const TWO_SERIALS_ID = 'p-two';
const ZERO = { monitored: 0, low: 0, critical: 0, runsOutSoon: 0, notReporting: 0, notMonitored: 0 };

const PRINTERS: PrinterFleetRow[] = [
  row({ assetId: 'p-ok', name: 'Front Desk HP', orgName: 'Acme', siteId: SITE_HQ, siteName: 'HQ', state: 'ok',
    supplies: [supply({ label: 'Black Toner', percent: 60 })] }),
  row({ assetId: 'p-crit', name: 'Lab Xerox', orgName: 'Birch', siteId: SITE_WH, siteName: 'Warehouse', state: 'critical',
    supplies: [supply({ label: 'Cyan Toner', colorant: 'cyan', percent: 8, runsOutInDays: 5,
      estimateBasis: { fromPercent: 30, toPercent: 8, spanDays: 20 } })] }),
  row({ assetId: 'p-low', name: 'Office Brother', orgName: 'Birch', siteId: SITE_HQ, siteName: 'HQ', state: 'low',
    supplies: [supply({ percent: 18, runsOutInDays: 12 })] }),
  row({ assetId: 'p-notrep', name: 'Lexmark Office', orgName: 'Birch', siteId: SITE_HQ, siteName: 'HQ', state: 'not_reporting',
    stateReason: 'failing', lastPolledAt: '2026-11-28T10:00:00Z' }),
  row({ assetId: 'p-nodata', name: 'Canon iR', orgName: 'Birch', siteId: SITE_HQ, siteName: 'HQ', state: 'no_supply_data', supplies: [] }),
  row({ assetId: NOT_MONITORED_ID, name: 'Epson WF', orgName: 'Birch', siteId: SITE_HQ, siteName: 'HQ', state: 'not_monitored',
    supplies: [], lastPolledAt: null, pages30d: null, lifeCount: null }),
];

const FLEET: PrinterFleetResponse = {
  generatedAt: '2026-12-03T15:00:00Z',
  truncated: false,
  supplyHistoryTruncated: false,
  summary: { monitored: 5, low: 1, critical: 1, runsOutSoon: 2, notReporting: 1, notMonitored: 1 },
  printers: PRINTERS,
};

function withRow(overrides: Partial<PrinterFleetRow>): PrinterFleetResponse {
  return { ...FLEET, printers: [row({ assetId: 'p-only', name: 'Only Printer', orgName: 'Acme', ...overrides })] };
}

const USAGE: PrinterUsageResponse = {
  range: { from: '2026-11-04', to: '2026-12-03', days: 30 },
  truncated: false,
  orgs: [{
    orgId: 'org-1', orgName: 'Acme', totalPages: 4682, printerCount: 2, replacements: 1,
    printers: [
      usageRow({ assetId: 'p-partial', name: 'Lexmark MS621', partial: true, firstReadingOn: '2026-11-22',
        breaks: [{ kind: 'reset', on: '2026-11-25' }] }),
      usageRow({ assetId: TWO_SERIALS_ID, name: 'HP M479', serialNumber: 'AAA111', partial: false }),
      usageRow({ assetId: TWO_SERIALS_ID, name: 'HP M479', serialNumber: 'BBB222', partial: false,
        replaced: [{ label: 'Cyan', on: '2026-11-12' }] }),
    ],
  }],
};

type RenderOptions = {
  fleet?: PrinterFleetResponse;
  usage?: PrinterUsageResponse;
  fleetStatus?: number;
  usageStatus?: number;
  scope?: 'all' | 'org';
};

function renderPage({ fleet = FLEET, usage = USAGE, fleetStatus = 200, usageStatus = 200, scope = 'org' }: RenderOptions = {}) {
  scopeState.scope = scope;
  fetchMock.mockImplementation((url: string) => {
    if (url.startsWith('/orgs/sites/')) return Promise.resolve(res({ id: url.split('/').pop(), name: 'Site', orgId: 'org-1' }));
    if (url.startsWith('/monitoring/printers/usage')) {
      return Promise.resolve(usageStatus >= 400 ? res({ error: 'boom' }, usageStatus) : res(usage));
    }
    if (url.startsWith('/monitoring/printers')) {
      return Promise.resolve(fleetStatus >= 400 ? res({ error: 'boom' }, fleetStatus) : res(fleet));
    }
    return Promise.resolve(res({}));
  });
  return render(<PrintersPage />);
}

const where = (field: string, operator: FilterCondition['operator'], value: FilterCondition['value']): FilterCondition => ({ field, operator, value });
const all = (...conditions: FilterCondition[]): FilterConditionGroup => ({ operator: 'AND', conditions });
const filterLink = (...conditions: FilterCondition[]) => `filters=${encodeListFilter(all(...conditions))}`;
/** The filter and the search that the address holds now. */
const linked = () => parseListHash(window.location.hash, { knownTabs: PRINTERS_TABS });
const openAt = (hash: string) => window.history.replaceState(window.history.state, '', `/monitoring/printers${hash}`);
const ROW = 'network-assets-table-row-';
const shownIds = () => screen.queryAllByTestId(/^network-assets-table-row-/).map((el) => el.dataset.testid!.replace(ROW, ''));
/** The supplies as the shared list draws them, once they are read. */
const table = async () => within(await screen.findByTestId('network-assets-table'));
const sortBy = async (column: string) => userEvent.click(await screen.findByTestId(`network-assets-table-sort-${column}`));
const exported = async (n = 0) => (await (downloadMock.mock.calls[n]![0] as Blob).text()).split('\n').slice(1);

/** The usage report, which has a table of its own. */
const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

beforeEach(() => {
  fetchMock.mockReset();
  downloadMock.mockReset();
  toastMock.mockReset();
  window.localStorage.clear();
  scopeState.scope = 'org';
  scopeState.orgId = 'org-1';
  useAuthStore.setState({ user: null, preferencesUnread: false });
  window.history.replaceState(window.history.state, '', '/monitoring/printers');
});

describe('PrintersPage — supplies', () => {
  it('fetches the fleet without adding an orgId itself', async () => {
    renderPage();
    await screen.findByTestId('printers-card-monitored');
    expect(fetchMock).toHaveBeenCalledWith('/monitoring/printers');
  });

  it('shows the five cards, with low and critical added together', async () => {
    renderPage({ fleet: { ...FLEET, summary: { monitored: 5, low: 2, critical: 1, runsOutSoon: 3, notReporting: 1, notMonitored: 4 } } });
    expect(await screen.findByTestId('printers-card-low')).toHaveTextContent('3');
    expect(screen.getByTestId('printers-card-notMonitored')).toHaveTextContent('4');
    expect(screen.getByTestId('printers-card-monitored')).toHaveTextContent('5');
    expect(screen.getByTestId('printers-card-runsOutSoon')).toHaveTextContent('3');
    expect(screen.getByTestId('printers-card-notReporting')).toHaveTextContent('1');
  });

  it('a card filters the table and writes the hash; clicking it again clears it', async () => {
    renderPage({ fleet: FLEET });
    await userEvent.click(await screen.findByTestId('printers-card-notMonitored'));
    expect(shownIds()).toHaveLength(1);
    expect(linked().filter).toEqual(all(where('printerState', 'equals', 'not_monitored')));
    expect(screen.getByTestId('printers-card-notMonitored')).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByTestId('printers-card-notMonitored'));
    expect(shownIds()).toHaveLength(FLEET.printers.length);
  });

  it('a card takes the search off, so that it opens as many rows as it counts', async () => {
    window.history.replaceState(window.history.state, '', '/monitoring/printers#supplies&q=nothing-like-it');
    renderPage({ fleet: FLEET });
    await userEvent.click(await screen.findByTestId('printers-card-low'));
    expect(shownIds()).toHaveLength(2);
    expect(screen.getByTestId('printers-search')).toHaveValue('');
  });

  it('the low supplies card shows low and critical rows, critical first', async () => {
    renderPage({ fleet: FLEET });
    await userEvent.click(await screen.findByTestId('printers-card-low'));
    expect(shownIds()).toEqual(['p-crit', 'p-low']);
  });

  it('reads the filters from the hash on load', async () => {
    window.history.replaceState(window.history.state, '', '/monitoring/printers#supplies&state=not_monitored');
    renderPage({ fleet: FLEET });
    await screen.findByTestId('printers-card-monitored');
    expect(shownIds()).toHaveLength(1);
    expect(screen.getByTestId('printers-filter-active')).toHaveTextContent('Not monitored');
  });

  it('search and the filters narrow the rows, without a request of their own', async () => {
    renderPage({ fleet: FLEET });
    await userEvent.type(await screen.findByTestId('printers-search'), 'xerox');
    expect(shownIds()).toEqual(['p-crit']);
    expect(window.location.hash).toContain('q=xerox');
    await userEvent.clear(screen.getByTestId('printers-search'));
    expect(shownIds()).toHaveLength(PRINTERS.length);
    await userEvent.click(screen.getByTestId('printers-filter-add'));
    await userEvent.click(screen.getByTestId('printers-filter-field-site'));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Warehouse' }));
    await userEvent.click(screen.getByTestId('printers-filter-chip-site-apply'));
    expect(shownIds()).toEqual(['p-crit']);
    expect(linked().filter).toEqual(all(where('site', 'in', [SITE_WH])));
    // The site of the page's own scope is another thing: it comes with a link.
    expect(window.location.hash).not.toContain('site=');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/monitoring/printers']);
  });

  it('works with all orgs selected and shows the Organization column only then', async () => {
    renderPage({ fleet: FLEET, scope: 'all' });
    expect((await table()).getByRole('columnheader', { name: /Organization/ })).toBeInTheDocument();
    expect(within(screen.getByTestId(`${ROW}p-ok`)).getAllByRole('cell')[1]).toHaveTextContent('Acme');
    expect(screen.queryByTestId('org-required-state')).not.toBeInTheDocument();
    cleanup();
    renderPage({ fleet: FLEET, scope: 'org' });
    await screen.findByTestId('printers-card-monitored');
    expect((await table()).queryByText('Acme')).not.toBeInTheDocument();
    expect((await table()).queryByRole('columnheader', { name: /Organization/ })).toBeNull();
  });

  it('a not_monitored row links to the device monitoring settings', async () => {
    renderPage({ fleet: FLEET });
    expect((await table()).getByTestId(`printer-setup-${NOT_MONITORED_ID}`))
      .toHaveAttribute('href', expect.stringContaining(`/devices/network/${NOT_MONITORED_ID}#overview/settings/monitoring`));
  });

  it('marks a partial 30-day page count as a floor and leaves a full count plain', async () => {
    renderPage({ fleet: { ...FLEET, printers: [
      row({ assetId: 'p-part', name: 'Partial One', pages30d: 1200, pages30dPartial: true }),
      row({ assetId: 'p-full', name: 'Full One', pages30d: 3214, pages30dPartial: false }),
    ] } });
    const partial = await screen.findByTestId('network-assets-table-row-p-part');
    const floor = within(partial).getByTitle('Readings do not cover the full 30 days');
    expect(floor).toHaveTextContent('≥ Readings do not cover the full 30 days: 1,200');
    const full = screen.getByTestId('network-assets-table-row-p-full');
    expect(within(full).getByText('3,214')).toBeInTheDocument();
    expect(within(full).queryByTitle('Readings do not cover the full 30 days')).toBeNull();
    expect(within(full).queryByText(/≥/)).toBeNull();
  });

  it('a row links to the network device page', async () => {
    renderPage({ fleet: FLEET });
    const r = await screen.findByTestId('network-assets-table-row-p-ok');
    expect(within(r).getByRole('link', { name: 'Front Desk HP' })).toHaveAttribute('href', '/devices/network/p-ok');
  });

  it('draws a bar for a numeric supply and text for a sentinel', async () => {
    renderPage({ fleet: withRow({ state: 'low', supplies: [
      supply({ instance: '1', label: 'Black Toner', colorant: 'black', percent: 12 }),
      supply({ instance: '2', label: 'Cyan Toner', colorant: 'cyan', percent: null, levelState: 'ok' }),
      supply({ instance: '3', label: 'Magenta Toner', colorant: 'magenta', percent: null, levelState: 'unknown' }),
    ] }) });
    const r = await screen.findByTestId('network-assets-table-row-p-only');
    const bars = within(r).getAllByTestId('mini-supply-bar');
    expect(bars).toHaveLength(1);
    expect(bars[0]).toHaveAttribute('aria-label', expect.stringContaining('Black Toner'));
    const fill = within(bars[0]!).getByTestId('mini-supply-fill');
    expect(fill.style.width).toBe('12%');
    expect(fill.className).toContain('bg-warning');
    expect(within(r).getByText('Some remaining')).toBeInTheDocument();
    expect(within(r).getByText('Level unknown')).toBeInTheDocument();
    expect(within(r).getByText('K')).toBeInTheDocument();
  });

  it('uses the primary colour above 20 % and the printer flag when no level is numeric', async () => {
    renderPage({ fleet: withRow({ state: 'low', errors: ['lowToner'], supplies: [
      supply({ instance: '1', label: 'Black Toner', percent: null, levelState: 'ok' }),
    ] }) });
    const r = await screen.findByTestId('network-assets-table-row-p-only');
    expect(within(r).getByText('Low toner')).toBeInTheDocument();
    cleanup();
    renderPage({ fleet: withRow({ supplies: [supply({ percent: 45 })] }) });
    const fill = within(await screen.findByTestId('network-assets-table-row-p-only')).getByTestId('mini-supply-fill');
    expect(fill.className).toContain('bg-primary');
  });

  it('shows the run-out estimate with its basis, and a dash while learning', async () => {
    renderPage({ fleet: FLEET });
    const crit = await screen.findByTestId('network-assets-table-row-p-crit');
    const estimate = within(crit).getByText('~5 days');
    expect(estimate).toHaveAttribute('title', '30 % to 8 % over 20 days');
    const ok = screen.getByTestId('network-assets-table-row-p-ok');
    expect(within(ok).getByTitle('Needs at least 7 days of readings')).toHaveTextContent('—');
  });

  it('names a known reason and the paused state', async () => {
    renderPage({ fleet: FLEET });
    const r = await screen.findByTestId('network-assets-table-row-p-notrep');
    expect(within(r).getByText(/Not reporting since/)).toBeInTheDocument();
    expect(within(r).getByText('Polling is failing')).toBeInTheDocument();
    cleanup();
    renderPage({ fleet: withRow({ state: 'not_reporting', stateReason: 'paused' }) });
    expect((await table()).getByText('Monitoring paused')).toBeInTheDocument();
  });

  it('falls back to a generic label for an unknown reason', async () => {
    renderPage({ fleet: withRow({ state: 'not_reporting', stateReason: 'quantum_flux' }) });
    expect((await table()).getByText(/Not reporting/)).toBeInTheDocument();
    expect(screen.queryByText(/quantum_flux|reason\./)).not.toBeInTheDocument();
  });

  it('shows the discovery empty state when there are no printers', async () => {
    renderPage({ fleet: { ...FLEET, printers: [], summary: ZERO } });
    expect(await screen.findByTestId('printers-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('responsive-table-desktop')).not.toBeInTheDocument();
  });

  it('keeps the cards and offers to clear when a filter matches nothing', async () => {
    window.location.hash = '#supplies&q=zzzz';
    renderPage({ fleet: FLEET });
    expect(await screen.findByTestId('printers-no-match')).toBeInTheDocument();
    expect(screen.getByTestId('printers-card-monitored')).toBeInTheDocument();
    await userEvent.click(within(screen.getByTestId('printers-no-match')).getByRole('button', { name: 'Clear filters' }));
    expect(shownIds()).toHaveLength(FLEET.printers.length);
  });

  it('shows an error with retry and no zero cards when the request fails', async () => {
    renderPage({ fleetStatus: 500 });
    expect(await screen.findByTestId('printers-error')).toBeInTheDocument();
    expect(screen.queryByTestId('printers-card-monitored')).not.toBeInTheDocument();
    fetchMock.mockImplementation(() => Promise.resolve(res(FLEET)));
    await userEvent.click(within(screen.getByTestId('printers-error')).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('printers-card-monitored')).toBeInTheDocument();
  });

  it('shows the truncated notice', async () => {
    renderPage({ fleet: { ...FLEET, truncated: true } });
    expect(await screen.findByTestId('printers-truncated')).toHaveTextContent(`Showing the first ${FLEET.printers.length} printers`);
    cleanup();
    renderPage({ fleet: FLEET });
    await screen.findByTestId('printers-card-monitored');
    expect(screen.queryByTestId('printers-truncated')).not.toBeInTheDocument();
  });

  it('an older response cannot replace a newer one', async () => {
    const resolvers: Array<(r: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { resolvers.push(resolve); }));
    const view = render(<PrintersPage />);
    await waitFor(() => expect(resolvers).toHaveLength(1));
    scopeState.orgId = 'org-2';
    view.rerender(<PrintersPage />);
    await waitFor(() => expect(resolvers).toHaveLength(2));

    await act(async () => { resolvers[1]!(res(withRow({ assetId: 'p-new', name: 'Newer' }))); });
    await act(async () => { resolvers[0]!(res(withRow({ assetId: 'p-old', name: 'Older' }))); });

    expect(screen.getByTestId('network-assets-table-row-p-new')).toBeInTheDocument();
    expect(screen.queryByTestId('network-assets-table-row-p-old')).not.toBeInTheDocument();
  });

  it('exports the filtered rows as CSV', async () => {
    renderPage({ fleet: FLEET });
    await userEvent.click(await screen.findByTestId('printers-card-notMonitored'));
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    expect(downloadMock).toHaveBeenCalledTimes(1);
    const [blob, filename] = downloadMock.mock.calls[0]!;
    const text = await (blob as Blob).text();
    expect(text.split('\n')).toHaveLength(2);
    expect(text).toContain('Epson WF');
    expect(text.split('\n')[0]).toContain('Organization');
    expect(filename).toMatch(/\.csv$/);
  });
});

describe('PrintersPage — usage', () => {
  it('the usage tab marks partial rows and counter breaks and keeps two serials apart', async () => {
    window.location.hash = '#usage';
    renderPage({ fleet: FLEET, usage: USAGE });
    expect(await desktop().findByText(/Readings begin/)).toBeInTheDocument();
    expect(desktop().getByText(/Counter reset on/)).toBeInTheDocument();
    expect(desktop().getAllByTestId(new RegExp(`^printer-usage-row-${TWO_SERIALS_ID}-`))).toHaveLength(2);
    expect(desktop().getByTestId(`printer-usage-row-${TWO_SERIALS_ID}-AAA111`)).toBeInTheDocument();
  });

  it('requests the resolved range and shows the org total', async () => {
    window.location.hash = '#usage&period=custom&from=2026-11-01&to=2026-11-30';
    renderPage({ fleet: FLEET, usage: USAGE });
    expect(await desktop().findByText(/replaced/)).toHaveTextContent('4,682 pages, 2 printers, 1 supply replaced');
    expect(fetchMock).toHaveBeenCalledWith('/monitoring/printers/usage?from=2026-11-01&to=2026-11-30');
  });

  it('a cut report does not say that nothing was replaced, and gives no sum of replacements', async () => {
    window.location.hash = '#usage';
    renderPage({ fleet: FLEET, usage: { ...USAGE, truncated: true } });
    await screen.findByTestId('printers-usage-truncated');
    const replacedOf = (serial: string) =>
      desktop().getByTestId(`printer-usage-row-${TWO_SERIALS_ID}-${serial}`).querySelectorAll('td')[7]!.textContent;
    expect(replacedOf('AAA111')).toBe('Unknown');
    expect(replacedOf('BBB222')).toMatch(/^Cyan \(/);
    expect(desktop().getByText(/2 printers/).textContent).toBe('4,682 pages, 2 printers');
    expect(within(screen.getByTestId('printers-usage-org-org-1')).queryByText(/supply replaced|supplies replaced/)).toBeNull();
  });

  it('a whole report keeps None, also when the supply history of the other tab was cut', async () => {
    window.location.hash = '#usage';
    renderPage({ fleet: { ...FLEET, supplyHistoryTruncated: true }, usage: USAGE });
    const line = await desktop().findByTestId(`printer-usage-row-${TWO_SERIALS_ID}-AAA111`);
    expect(line.querySelectorAll('td')[7]!.textContent).toBe('None');
    expect(desktop().getByText(/2 printers/)).toHaveTextContent('1 supply replaced');
  });

  it('uses singular forms in the org total when a count is one', async () => {
    window.location.hash = '#usage';
    const org = { ...USAGE.orgs[0]!, totalPages: 1, printerCount: 1, replacements: 1 };
    renderPage({ fleet: FLEET, usage: { ...USAGE, orgs: [org] } });
    expect(await desktop().findByText(/supply replaced/)).toHaveTextContent('1 page, 1 printer, 1 supply replaced');
  });

  it('switches tab through the hash and changes the period', async () => {
    renderPage({ fleet: FLEET, usage: USAGE });
    await userEvent.click(await screen.findByTestId('printers-tab-usage'));
    expect(window.location.hash).toMatch(/^#usage/);
    await desktop().findByText(/Readings begin/);
    await userEvent.selectOptions(screen.getByTestId('printers-usage-period'), 'lastMonth');
    expect(window.location.hash).toContain('period=lastMonth');
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/monitoring/printers/usage'))).toHaveLength(2));
  });

  describe('with more rows than fit on a page', () => {
    // 30 + 40 + 1 rows; the second organization goes on over the end of the first page.
    const LONG: PrinterUsageResponse = { ...USAGE, orgs: [['a', 30], ['b', 40], ['c', 1]].map(([id, count]) => ({
      orgId: `org-${id}`, orgName: `Customer ${id}`, totalPages: Number(count) * 10, printerCount: Number(count), replacements: 0,
      printers: Array.from({ length: Number(count) }, (_, i) => usageRow({ assetId: `${id}-${i}`, name: `${id === 'b' ? 'Ricoh' : 'Canon'} ${id}${i}`, pages: 10, replaced: [] })),
    })) };
    const rows = () => desktop().queryAllByTestId(/^printer-usage-row-/).length;
    const total = () => screen.getByTestId('printers-usage-total').textContent;
    const range = () => screen.getByTestId('printers-usage-pager-range').textContent;
    const open = async (hash: string) => { openAt(hash); renderPage({ fleet: FLEET, usage: LONG }); await screen.findByTestId('printers-usage-total'); };

    it('shows fifty at a time, with the sum of all above and the page in the address', async () => {
      await open('#usage');
      expect(rows()).toBe(50);
      expect(range()).toBe('1–50 of 71');
      expect(total()).toBe('In total: 710 pages, 71 printers, 0 supplies replaced');
      await userEvent.click(screen.getByTestId('printers-usage-pager-next'));
      expect(rows()).toBe(21);
      expect(window.location.hash).toBe('#usage&usage.page=2');
      expect(total()).toBe('In total: 710 pages, 71 printers, 0 supplies replaced');
      // An organization that goes on here is named again, with the sum of all its rows.
      expect(within(desktop().getByTestId('printers-usage-org-org-b')).getByText('400 pages, 40 printers, 0 supplies replaced')).toBeInTheDocument();
      expect(desktop().queryByTestId('printers-usage-org-org-a')).toBeNull();
    });

    it('opens the page of the address, and a search, or another period starts at the first', async () => {
      await open('#usage&usage.page=2');
      expect(rows()).toBe(21);
      await userEvent.type(screen.getByTestId('printers-search'), 'canon');
      expect(rows()).toBe(31);
      expect(window.location.hash).toBe('#usage&q=canon');
      expect(total()).toContain('310 pages, 31 printers');
      await userEvent.clear(screen.getByTestId('printers-search'));
      await userEvent.click(screen.getByTestId('printers-usage-pager-next'));
      await userEvent.selectOptions(screen.getByTestId('printers-usage-period'), 'lastMonth');
      await waitFor(() => expect(rows()).toBe(50));
      await userEvent.click(screen.getByTestId('printers-usage-pager-next'));
      // The other tab has its own page, and a visit there keeps this one.
      await userEvent.click(screen.getByTestId('printers-tab-supplies'));
      await userEvent.click(screen.getByTestId('printers-tab-usage'));
      await waitFor(() => expect(rows()).toBe(21));
      expect(window.location.hash).toBe('#usage&period=lastMonth&usage.page=2');
    });

    it('draws every row on paper', async () => {
      await open('#usage&usage.page=2');
      fireEvent(window, new Event('beforeprint'));
      expect(rows()).toBe(71);
      expect(screen.queryByTestId('printers-usage-pager-range')).toBeNull();
      fireEvent(window, new Event('afterprint'));
      expect(rows()).toBe(21);
    });
  });

  it('shows neither pages nor a second sum for the few printers of one organization', async () => {
    window.location.hash = '#usage';
    renderPage({ fleet: FLEET, usage: USAGE });
    await desktop().findByText(/Readings begin/);
    expect(screen.queryByTestId('printers-usage-total')).toBeNull();
    expect(screen.queryByTestId('printers-usage-pager-range')).toBeNull();
  });

  it('shows the empty usage state', async () => {
    window.location.hash = '#usage';
    renderPage({ fleet: FLEET, usage: { ...USAGE, orgs: [] } });
    expect(await screen.findByText('No readings in this period')).toBeInTheDocument();
  });

  it('exports the loaded usage as CSV', async () => {
    window.location.hash = '#usage';
    renderPage({ fleet: FLEET, usage: USAGE });
    await desktop().findByText(/Readings begin/);
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    const text = await (downloadMock.mock.calls[0]![0] as Blob).text();
    expect(text.split('\n')).toHaveLength(4);
    expect(text).toContain('reset:2026-11-25');
  });
});

describe('PrintersPage — access errors', () => {
  it('a 403 on the fleet shows the access message and no retry', async () => {
    renderPage({ fleetStatus: 403 });
    const box = await screen.findByTestId('printers-error');
    expect(box).toHaveTextContent("You don't have access to printers in this scope.");
    expect(within(box).queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('printers-card-monitored')).not.toBeInTheDocument();
  });

  it('any other fleet failure keeps the generic message and retry', async () => {
    renderPage({ fleetStatus: 500 });
    const box = await screen.findByTestId('printers-error');
    expect(box).toHaveTextContent('Could not load printers');
    expect(within(box).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('a thrown network error keeps the generic message and retry', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    render(<PrintersPage />);
    const box = await screen.findByTestId('printers-error');
    expect(box).toHaveTextContent('Could not load printers');
    expect(within(box).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('a 403 on the usage report shows the access message and no retry', async () => {
    window.location.hash = '#usage';
    renderPage({ usageStatus: 403 });
    const box = await screen.findByTestId('printers-usage-error');
    expect(box).toHaveTextContent("You don't have access to printers in this scope.");
    expect(within(box).queryByRole('button')).toBeNull();
  });

  it('any other usage failure keeps the generic message and retry', async () => {
    window.location.hash = '#usage';
    renderPage({ usageStatus: 502 });
    const box = await screen.findByTestId('printers-usage-error');
    expect(box).toHaveTextContent('Could not load the usage report');
    expect(within(box).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('PrintersPage — truncated export', () => {
  it('marks a truncated supplies export in the file name and warns', async () => {
    renderPage({ fleet: { ...FLEET, truncated: true } });
    await userEvent.click(await screen.findByTestId('printers-export-csv'));
    const [, filename] = downloadMock.mock.calls[0]!;
    expect(filename).toMatch(/^printers-supplies-\d{4}-\d{2}-\d{2}-truncated\.csv$/);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning',
      message: `This export holds the first ${FLEET.printers.length} printers only. Narrow the organization or site to export the rest.`,
    }));
  });

  it('counts the rows in the file, not the whole fleet, when a filter is active', async () => {
    renderPage({ fleet: { ...FLEET, truncated: true } });
    await userEvent.click(await screen.findByTestId('printers-card-notMonitored'));
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('first 1 printers') }));
  });

  it('does not swallow Alt+Arrow browser shortcuts on a tab', async () => {
    renderPage({ fleet: FLEET });
    await screen.findByTestId('printers-card-monitored');
    screen.getByTestId('printers-tab-supplies').focus();
    await userEvent.keyboard('{Alt>}{ArrowLeft}{/Alt}');
    expect(screen.getByTestId('printers-tab-supplies')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('printers-tab-supplies')).toHaveFocus();
  });

  it('leaves a complete supplies export unmarked and silent', async () => {
    renderPage({ fleet: FLEET });
    await userEvent.click(await screen.findByTestId('printers-export-csv'));
    const [blob, filename] = downloadMock.mock.calls[0]!;
    expect(filename).toMatch(/^printers-supplies-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(await (blob as Blob).text()).not.toMatch(/truncat/i);
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('marks a truncated usage export and counts the printers it holds', async () => {
    window.location.hash = '#usage';
    renderPage({ fleet: FLEET, usage: { ...USAGE, truncated: true } });
    await desktop().findByText(/Readings begin/);
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    const [, filename] = downloadMock.mock.calls[0]!;
    expect(filename).toBe(`printers-usage-${USAGE.range.from}-to-${USAGE.range.to}-truncated.csv`);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('first 3 printers') }));
  });

  it('leaves a complete usage export unmarked', async () => {
    window.location.hash = '#usage';
    renderPage({ fleet: FLEET, usage: USAGE });
    await desktop().findByText(/Readings begin/);
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    expect(downloadMock.mock.calls[0]![1]).toBe(`printers-usage-${USAGE.range.from}-to-${USAGE.range.to}.csv`);
    expect(toastMock).not.toHaveBeenCalled();
  });
});

describe('PrintersPage — a printer that stopped reporting', () => {
  const stopped = withRow({ state: 'not_reporting', stateReason: 'failing', lastPolledAt: '2026-11-28T10:00:00Z',
    supplies: [supply({ percent: 8, runsOutInDays: 5 })] });
  const cell = (r: HTMLElement, text: string) => within(r).getByText(text).closest('td')!;

  it('dates its lowest level and its run-out estimate', async () => {
    renderPage({ fleet: stopped });
    const r = await screen.findByTestId('network-assets-table-row-p-only');
    expect(cell(r, 'Black Toner: 8 % left')).toHaveTextContent(/as of .*28/i);
    expect(cell(r, '~5 days')).toHaveTextContent(/as of .*28/i);
  });

  it('names the year of a value that is not from this year', async () => {
    const lastYear = new Date().getFullYear() - 1;
    renderPage({ fleet: withRow({ state: 'not_reporting', stateReason: 'failing', lastPolledAt: `${lastYear}-06-15T10:00:00Z`, supplies: [supply({ percent: 8, runsOutInDays: 5 })] }) });
    const r = await screen.findByTestId('network-assets-table-row-p-only');
    expect(within(r).getByText(/Not reporting since/)).toHaveTextContent(String(lastYear));
    expect(cell(r, 'Black Toner: 8 % left')).toHaveTextContent(String(lastYear));
  });

  it('leaves the year out for a value from this year', async () => {
    const year = new Date().getFullYear();
    renderPage({ fleet: withRow({ state: 'not_reporting', stateReason: 'failing', lastPolledAt: new Date().toISOString() }) });
    const r = await screen.findByTestId('network-assets-table-row-p-only');
    expect(within(r).getByText(/Not reporting since/)).not.toHaveTextContent(String(year));
  });

  it('leaves the values of a reporting printer undated', async () => {
    renderPage({ fleet: withRow({ supplies: [supply({ percent: 8, runsOutInDays: 5 })] }) });
    (await table()).getByText('~5 days');
    expect(screen.queryByText(/as of/i)).toBeNull();
  });
});

describe('PrintersPage — records it names', () => {
  it('links the organization and the site of a printer', async () => {
    renderPage({ scope: 'all' });
    const r = await screen.findByTestId('network-assets-table-row-p-crit');
    // The cell of the site names the organization too, for a card.
    expect(within(within(r).getAllByRole('cell')[1]!).getByRole('link', { name: 'Birch' })).toHaveAttribute('href', '/organizations/org-1');
    expect(within(within(r).getAllByRole('cell')[2]!).getByRole('link', { name: 'Warehouse' })).toHaveAttribute('href', `/sites/${SITE_WH}`);
  });

  it('links the organization and the site in the usage report', async () => {
    window.location.hash = '#usage';
    renderPage({ scope: 'all', usage: { ...USAGE, orgs: [{ ...USAGE.orgs[0]!, printers: [usageRow({ assetId: 'p-ok' })] }] } });
    const org = await desktop().findByTestId('printers-usage-org-org-1');
    expect(within(org).getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-1');
    expect(within(org).getByRole('link', { name: 'HQ' })).toHaveAttribute('href', `/sites/${SITE_HQ}`);
  });
});

describe('PrintersPage — a list that was cut', () => {
  const cut = { ...FLEET, truncated: true };

  it('says that the figures count only the printers that were loaded', async () => {
    renderPage({ fleet: cut, scope: 'all' });
    expect(await screen.findByTestId('printers-truncated')).toHaveTextContent(/figures above count only these/i);
  });

  it('names what can still be narrowed: an organization, then a site, then nothing', async () => {
    window.location.hash = '#usage';
    renderPage({ fleet: cut, usage: { ...USAGE, truncated: true }, scope: 'all' });
    expect(await screen.findByTestId('printers-usage-truncated')).toHaveTextContent('Pick an organization or a site');
    expect(screen.getByTestId('printers-truncated')).toHaveTextContent('Pick an organization or a site');
    cleanup();
    renderPage({ fleet: { ...cut, supplyHistoryTruncated: true }, usage: { ...USAGE, truncated: true }, scope: 'org' });
    await screen.findByTestId('printers-usage-truncated');
    for (const id of ['printers-truncated', 'printers-usage-truncated', 'printers-estimates-missing']) {
      expect(screen.getByTestId(id)).toHaveTextContent('Pick a site');
      expect(screen.getByTestId(id)).not.toHaveTextContent(/organization/i);
    }
  });
});

describe('PrintersPage — the usage report under the filters', () => {
  const usage: PrinterUsageResponse = { ...USAGE, orgs: [
    { orgId: 'org-a', orgName: 'Acme', totalPages: 100, printerCount: 1, replacements: 0,
      printers: [usageRow({ assetId: 'p-ok', name: 'Front Desk HP', serialNumber: 'AAA111', pages: 100 })] },
    { orgId: 'org-b', orgName: 'Birch', totalPages: 70, printerCount: 3, replacements: 1,
      printers: [
        usageRow({ assetId: 'p-crit', name: 'Lab Xerox', serialNumber: 'BBB222', pages: 20 }),
        usageRow({ assetId: 'p-low', name: 'Office Brother', serialNumber: 'CCC333', pages: 20, replaced: [{ label: 'Cyan', on: '2026-11-12' }] }),
        usageRow({ assetId: 'p-notrep', name: 'Lexmark Office', serialNumber: 'DDD444', pages: 30 }),
      ] },
  ] };
  const rows = () => desktop().queryAllByTestId(/^printer-usage-row-/).map((el) => el.dataset.testid);

  it('a pressed card narrows the report, its totals and its export', async () => {
    window.location.hash = '#usage';
    renderPage({ usage });
    await desktop().findByText('Lab Xerox');
    await userEvent.click(screen.getByTestId('printers-card-low'));
    expect(rows()).toEqual(['printer-usage-row-p-crit-BBB222', 'printer-usage-row-p-low-CCC333']);
    expect(desktop().getByTestId('printers-usage-org-org-b')).toHaveTextContent('40 pages, 2 printers, 1 supply replaced');
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    expect((await (downloadMock.mock.calls[0]![0] as Blob).text()).split('\n')).toHaveLength(3);
  });

  it('is searched by name and by serial number', async () => {
    window.location.hash = '#usage';
    renderPage({ usage });
    await userEvent.type(await screen.findByTestId('printers-search'), 'ddd4');
    await waitFor(() => expect(rows()).toEqual(['printer-usage-row-p-notrep-DDD444']));
    await userEvent.type(screen.getByTestId('printers-search'), 'x');
    const none = screen.getByTestId('printers-usage-no-match');
    await userEvent.click(within(none).getByRole('button', { name: 'Clear filters' }));
    expect(rows()).toHaveLength(4);
  });

  it('says how many printers of the filter have no readings in the period', async () => {
    window.location.hash = '#usage&state=monitored';
    renderPage({ usage });
    // Five monitored printers, four of them in the report.
    expect(await screen.findByTestId('printers-usage-without-readings')).toHaveTextContent('1 printer has no readings in this period');
  });
});

describe('PrintersPage — the cards', () => {
  it.each([
    ['monitored', 5], ['low', 2], ['runsOutSoon', 2], ['notReporting', 1], ['notMonitored', 1],
  ] as const)('%s opens as many rows as it counts, and is pressed only then', async (id, count) => {
    openAt(`#supplies&q=front&${filterLink(where('model', 'contains', 'no such model'))}`);
    renderPage();
    const card = await screen.findByTestId(`printers-card-${id}`);
    expect(card).toHaveTextContent(String(count));
    expect(card).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(card);
    expect(shownIds()).toHaveLength(count);
    expect(card).toHaveAttribute('aria-pressed', 'true');
    await userEvent.type(screen.getByTestId('printers-search'), 'o');
    expect(card).toHaveAttribute('aria-pressed', 'false');
  });

  it('is not pressed beside a second condition', async () => {
    openAt(`#supplies&${filterLink(where('printerState', 'equals', 'not_monitored'), where('model', 'contains', 'a'))}`);
    renderPage();
    expect(await screen.findByTestId('printers-card-notMonitored')).toHaveAttribute('aria-pressed', 'false');
  });

  it('a press writes to the address once', async () => {
    openAt('#supplies&q=front&sort=printer');
    renderPage();
    const card = await screen.findByTestId('printers-card-low');
    await table();
    const write = vi.spyOn(window.history, 'replaceState');
    await userEvent.click(card);
    expect(write).toHaveBeenCalledTimes(1);
    write.mockRestore();
    expect(window.location.hash).toMatch(/^#supplies&/);
    expect(linked()).toMatchObject({ filter: all(where('printerState', 'in', ['critical', 'low'])), search: '', sort: { key: 'name', dir: 'asc' }, page: 1 });
  });
});

describe('PrintersPage — the filter in the address', () => {
  const ATTENTION = where('printerState', 'in', ['critical', 'low']);

  it('an old link to Supplies means what it meant, and is rewritten in place', async () => {
    openAt(`#supplies&state=attention&site=${SITE_HQ}&q=brother&sort=-pages`);
    const push = vi.spyOn(window.history, 'pushState');
    renderPage();
    await waitFor(() => expect(shownIds()).toEqual(['p-low']));
    expect(push).not.toHaveBeenCalled();
    push.mockRestore();
    expect(window.location.hash).toMatch(new RegExp(`^#supplies&site=${SITE_HQ}&`));
    expect(window.location.hash).not.toMatch(/state=|sort=-/);
    expect(linked()).toMatchObject({ filter: all(ATTENTION), search: 'brother', sort: { key: 'pages', dir: 'desc' }, page: 1 });
    expect(screen.getByTestId('printers-search')).toHaveValue('brother');
    expect(fetchMock.mock.calls.map(([url]) => url)).toContain(`/monitoring/printers?siteId=${SITE_HQ}`);
  });

  it('an old link to Usage too, with its period', async () => {
    openAt(`#usage&period=custom&from=2026-11-01&to=2026-11-30&state=attention&site=${SITE_HQ}&q=xerox`);
    const write = vi.spyOn(window.history, 'replaceState');
    renderPage({ usage: { ...USAGE, orgs: [{ ...USAGE.orgs[0]!, printers: [
      usageRow({ assetId: 'p-crit', name: 'Lab Xerox', serialNumber: 'B' }),
      usageRow({ assetId: 'p-low', name: 'Office Brother', serialNumber: 'C' }),
      usageRow({ assetId: 'p-ok', name: 'Old Xerox', serialNumber: 'A' }),
    ] }] } });
    await waitFor(() => expect(desktop().getByTestId('printer-usage-row-p-crit-B')).toBeInTheDocument());
    expect(desktop().getAllByTestId(/^printer-usage-row-/)).toHaveLength(1);
    expect(write).toHaveBeenCalledTimes(1);
    write.mockRestore();
    expect(window.location.hash).toBe(`#usage&period=custom&from=2026-11-01&to=2026-11-30&site=${SITE_HQ}&q=xerox&${filterLink(ATTENTION)}`);
    expect(fetchMock.mock.calls.map(([url]) => url)).toContain(`/monitoring/printers/usage?from=2026-11-01&to=2026-11-30&siteId=${SITE_HQ}`);
  });

  it.each([
    ['an old state that never was', 'state=bogus'],
    ['a value nobody can read', 'filters=nonsense'],
    ['a field of another list', filterLink(where('approval', 'equals', 'pending'))],
  ])('%s: no rows and no export on both tabs, until Clear', async (_name, key) => {
    openAt(`#supplies&${key}`);
    renderPage();
    expect(await screen.findByTestId('network-assets-state-unreadable')).toHaveTextContent('filter cannot be applied here');
    expect(shownIds()).toEqual([]);
    expect(screen.getByTestId('printers-export-csv')).toBeDisabled();
    // The numbers are not of the filter; none of them is the list's.
    expect(screen.getByTestId('printers-card-monitored')).toHaveTextContent('5');
    expect(screen.getByTestId('printers-card-monitored')).toHaveAttribute('aria-pressed', 'false');

    await userEvent.click(screen.getByTestId('printers-tab-usage'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/usage'))).toBe(true));
    await act(async () => {});
    expect(screen.getByTestId('printers-unreadable')).toBeInTheDocument();
    expect(screen.queryByTestId('responsive-table-desktop')).toBeNull();
    expect(screen.queryByTestId('printers-usage-without-readings')).toBeNull();
    expect(screen.getByTestId('printers-export-csv')).toBeDisabled();

    await userEvent.click(screen.getByTestId('printers-unreadable-clear'));
    expect(screen.queryByTestId('printers-unreadable')).toBeNull();
    expect(await desktop().findByText(/Readings begin/)).toBeInTheDocument();
    expect(screen.getByTestId('printers-export-csv')).toBeEnabled();
    await userEvent.click(screen.getByTestId('printers-tab-supplies'));
    await table();
    expect(shownIds()).toHaveLength(PRINTERS.length);
    expect(linked()).toMatchObject({ filter: null, search: '' });
  });

  it('a filter set on Supplies holds on Usage, and after leaving the page and coming back', async () => {
    renderPage();
    await userEvent.click(await screen.findByTestId('printers-card-low'));
    const filter = linked().filter;
    await userEvent.click(screen.getByTestId('printers-tab-usage'));
    expect(window.location.hash).toMatch(/^#usage/);
    expect(linked().filter).toEqual(filter);
    expect(screen.getByTestId('printers-card-low')).toHaveAttribute('aria-pressed', 'true');
    cleanup();
    renderPage();
    expect(await screen.findByTestId('printers-card-low')).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByTestId('printers-tab-supplies'));
    expect(shownIds()).toEqual(['p-crit', 'p-low']);
  });

  it('Back to another filter shows that one', async () => {
    openAt(`#supplies&${filterLink(ATTENTION)}`);
    renderPage();
    await waitFor(() => expect(shownIds()).toEqual(['p-crit', 'p-low']));
    await act(async () => {
      openAt(`#supplies&${filterLink(where('printerState', 'equals', 'not_reporting'))}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(shownIds()).toEqual(['p-notrep']);
  });

  it('clearing the filters leaves the site, the period and the order', async () => {
    openAt(`#supplies&site=${SITE_HQ}&period=last90&sort=printer&q=zzzz`);
    renderPage();
    await userEvent.click(within(await screen.findByTestId('printers-no-match')).getByRole('button', { name: 'Clear filters' }));
    expect(window.location.hash).toMatch(new RegExp(`^#supplies&site=${SITE_HQ}&period=last90&`));
    expect(linked()).toMatchObject({ filter: null, search: '', sort: { key: 'name', dir: 'asc' } });
  });
});

describe('PrintersPage — what can be filtered by', () => {
  const ORG_ACME = '1a2b3c4d-1111-4222-8333-444455556666';
  const ORG_BIRCH = '2a2b3c4d-1111-4222-8333-444455556666';
  const offered = async () => {
    await screen.findByTestId('printers-card-monitored');
    await userEvent.click(screen.getByTestId('printers-filter-add'));
    return screen.getAllByTestId(/^printers-filter-field-/).map((el) => el.dataset.testid!.replace('printers-filter-field-', ''));
  };

  it('one organization: no organization', async () => {
    renderPage();
    expect(await offered()).toEqual(['printerState', 'runsOutWithinDays', 'site', 'model']);
  });

  it('All organizations: the organization, and each site with its own', async () => {
    renderPage({ scope: 'all', fleet: { ...FLEET, printers: PRINTERS.map((p) => ({ ...p, orgId: p.orgName === 'Birch' ? ORG_BIRCH : ORG_ACME })) } });
    expect(await offered()).toEqual(['printerState', 'runsOutWithinDays', 'organization', 'site', 'model']);
    await userEvent.click(screen.getByTestId('printers-filter-field-organization'));
    expect(screen.getAllByRole('checkbox').map((el) => el.closest('label')?.textContent)).toEqual(['Acme', 'Birch']);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Acme' }));
    await userEvent.click(screen.getByTestId('printers-filter-chip-organization-apply'));
    expect(shownIds()).toEqual(['p-ok']);
  });

  it('a page that is of one site already: no site', async () => {
    openAt(`#supplies&site=${SITE_HQ}`);
    renderPage();
    expect(await offered()).toEqual(['printerState', 'runsOutWithinDays', 'model']);
  });

  it('a site of a link that no printer has can be taken out', async () => {
    openAt(`#supplies&${filterLink(where('site', 'in', ['11111111-2222-4333-8444-555555555555']))}`);
    renderPage();
    await screen.findByTestId('printers-no-match');
    expect(screen.getByTestId('printers-filter-active')).toHaveTextContent('Unknown site');
  });
});

describe('PrintersPage — a site to read again, when an answer was cut', () => {
  const readsSite = (path: string) => waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith(path) && String(url).includes(`siteId=${SITE_WH}`))).toBe(true));

  it.each([
    ['the printers', { fleet: { ...FLEET, truncated: true } }, '#supplies'],
    ['the supply history', { fleet: { ...FLEET, supplyHistoryTruncated: true } }, '#supplies'],
    ['the usage report', { usage: { ...USAGE, truncated: true } }, '#usage'],
    ['a report refused as too large', { usageStatus: 400 }, '#usage'],
  ])('%s: a chosen site is asked of the API, and the bar offers none of its own', async (_name, options, hash) => {
    openAt(hash);
    renderPage(options);
    const site = await screen.findByTestId('printers-filter-site');
    await userEvent.click(screen.getByTestId('printers-filter-add'));
    expect(screen.queryByTestId('printers-filter-field-site')).toBeNull();
    await userEvent.keyboard('{Escape}');
    await userEvent.selectOptions(site, SITE_WH);
    await readsSite(hash === '#usage' ? '/monitoring/printers/usage' : '/monitoring/printers');
    expect(window.location.hash.split('&')).toEqual(expect.arrayContaining([hash, `site=${SITE_WH}`]));
    expect(await screen.findByTestId('site-scope-chip')).toBeInTheDocument();
    expect(screen.queryByTestId('printers-filter-site')).toBeNull();
  });

  it('whole answers: the site is a filter of the bar only', async () => {
    renderPage();
    await screen.findByTestId('printers-card-monitored');
    expect(screen.queryByTestId('printers-filter-site')).toBeNull();
  });
});

describe('PrintersPage — Clear filters and the keyboard', () => {
  it('stays in the list when no printer matched', async () => {
    openAt('#supplies&q=zzzz');
    renderPage();
    await userEvent.click(within(await screen.findByTestId('printers-no-match')).getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(screen.getByRole('tabpanel')).toContainElement(document.activeElement as HTMLElement));
  });
});

describe('PrintersPage — the exports under a filter', () => {
  it('Supplies: the printers that match, under the same columns and name', async () => {
    renderPage();
    await userEvent.click(await screen.findByTestId('printers-export-csv'));
    openAt(`#supplies&${filterLink(where('runsOutWithinDays', 'lessThanOrEquals', 5))}`);
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    const [whole, some] = await Promise.all(downloadMock.mock.calls.map(([blob]) => (blob as Blob).text()));
    expect(some!.split('\n')[0]).toBe(whole!.split('\n')[0]);
    expect(some!.split('\n').slice(1)).toEqual(whole!.split('\n').filter((line) => line.includes('Lab Xerox')));
    expect(downloadMock.mock.calls[1]![1]).toBe(downloadMock.mock.calls[0]![1]);
  });

  it.each([
    ['a filter', `&${filterLink(where('model', 'contains', 'laser'))}`, true],
    ['a search', '&q=lexmark', true],
    ['neither', '', false],
  ])('Usage beside a list of printers that was cut, with %s: marked %s', async (_name, keys, marked) => {
    openAt(`#usage${keys}`);
    renderPage({ fleet: { ...FLEET, truncated: true, printers: [...PRINTERS, row({ assetId: 'p-partial' })] } });
    await waitFor(() => expect(desktop().getByTestId('printer-usage-row-p-partial-VNB3K12345')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    expect(String(downloadMock.mock.calls[0]![1]).endsWith('-truncated.csv')).toBe(marked);
    expect(toastMock).toHaveBeenCalledTimes(marked ? 1 : 0);
  });
});

describe('PrintersPage — a usage report that is too large', () => {
  it('says what to narrow, and offers no retry that cannot help', async () => {
    window.location.hash = '#usage&period=custom&from=2025-01-01&to=2026-11-30';
    renderPage({ usageStatus: 400 });
    const box = await screen.findByTestId('printers-usage-error');
    expect(box).toHaveTextContent('This report is too large');
    expect(box).toHaveTextContent('366 days');
    expect(within(box).queryByRole('button')).toBeNull();
  });
});

describe('PrintersPage — tabs', () => {
  const tabs = () => [screen.getByTestId('printers-tab-supplies'), screen.getByTestId('printers-tab-usage')];

  it('wires tab, panel, selection and the roving tab stop', async () => {
    renderPage({ fleet: FLEET });
    await screen.findByTestId('printers-card-monitored');
    const [supplies, usage] = tabs();
    expect(supplies).toHaveAttribute('aria-selected', 'true');
    expect(supplies).toHaveAttribute('tabindex', '0');
    expect(usage).toHaveAttribute('aria-selected', 'false');
    expect(usage).toHaveAttribute('tabindex', '-1');
    const panel = screen.getByRole('tabpanel');
    expect(panel).toHaveAttribute('id', supplies!.getAttribute('aria-controls'));
    expect(panel).toHaveAttribute('aria-labelledby', supplies!.id);
  });

  it('ArrowRight and ArrowLeft move focus and selection, wrapping at the ends', async () => {
    renderPage({ fleet: FLEET, usage: USAGE });
    await screen.findByTestId('printers-card-monitored');
    const [supplies, usage] = tabs();
    supplies!.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(usage).toHaveFocus();
    expect(usage).toHaveAttribute('aria-selected', 'true');
    expect(window.location.hash).toMatch(/^#usage/);
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', usage!.id);
    await userEvent.keyboard('{ArrowRight}');
    expect(supplies).toHaveFocus();
    expect(window.location.hash).toMatch(/^#supplies/);
    await userEvent.keyboard('{ArrowLeft}');
    expect(usage).toHaveFocus();
  });

  it('Home and End jump to the first and last tab', async () => {
    renderPage({ fleet: FLEET, usage: USAGE });
    await screen.findByTestId('printers-card-monitored');
    const [supplies, usage] = tabs();
    supplies!.focus();
    await userEvent.keyboard('{End}');
    expect(usage).toHaveFocus();
    expect(usage).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Home}');
    expect(supplies).toHaveFocus();
    expect(supplies).toHaveAttribute('aria-selected', 'true');
  });
});

describe('PrintersPage — UTC hint', () => {
  it('says days are counted in UTC on the usage tab only', async () => {
    renderPage({ fleet: FLEET, usage: USAGE });
    await screen.findByTestId('printers-card-monitored');
    expect(screen.queryByText('Days are counted in UTC.')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('printers-tab-usage'));
    expect(await screen.findByText('Days are counted in UTC.')).toBeInTheDocument();
  });
});

describe('PrintersPage — a site in the hash (#14522)', () => {
  const siteBody = { id: SITE_HQ, name: 'HQ', orgId: 'org-1' };
  const urls = () => fetchMock.mock.calls.map(([url]) => String(url));

  function renderSite(site: Response | null, hash = `#supplies&site=${SITE_HQ}`) {
    window.history.replaceState(window.history.state, '', `/monitoring/printers${hash}`);
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/orgs/sites/')) return Promise.resolve(site ?? res(siteBody));
      if (url.startsWith('/monitoring/printers/usage')) return Promise.resolve(res(USAGE));
      if (url.startsWith('/monitoring/printers')) return Promise.resolve(res(FLEET));
      return Promise.resolve(res({}));
    });
    return render(<PrintersPage />);
  }

  it('asks the API for the site, after the site resolves, and shows the chip', async () => {
    renderSite(null);
    await screen.findByTestId('printers-card-monitored');
    expect(urls()).toEqual([`/orgs/sites/${SITE_HQ}`, `/monitoring/printers?siteId=${SITE_HQ}`]);
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: HQ');
  });

  it('the usage request carries the site too', async () => {
    renderSite(null, `#usage&site=${SITE_HQ}`);
    await waitFor(() => expect(urls().some((u) => u.startsWith('/monitoring/printers/usage'))).toBe(true));
    const usageUrl = urls().find((u) => u.startsWith('/monitoring/printers/usage'))!;
    expect(new URLSearchParams(usageUrl.split('?')[1]).get('siteId')).toBe(SITE_HQ);
  });

  it.each([
    [403, 'forbidden'],
    [404, 'notFound'],
    [500, 'error'],
  ] as const)('an unreadable site (HTTP %i) shows the chip state, makes no list request, keeps the key', async (status, state) => {
    renderSite(res({ error: 'x' }, status));
    const chip = await screen.findByTestId('site-scope-chip');
    await waitFor(() => expect(chip).toHaveAttribute('data-status', state));
    await act(async () => {});
    expect(urls()).toEqual([`/orgs/sites/${SITE_HQ}`]);
    expect(screen.queryByTestId('printers-card-monitored')).toBeNull();
    expect(screen.queryByTestId('printers-tab-supplies')).toBeNull();
    expect(window.location.hash).toBe(`#supplies&site=${SITE_HQ}`);
  });

  it('a malformed site key is not found, with no request at all', async () => {
    renderSite(null, '#supplies&site=not-a-uuid');
    expect(await screen.findByTestId('site-scope-chip')).toHaveAttribute('data-status', 'notFound');
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('printers-card-monitored')).toBeNull();
  });

  it('without a site the list is requested unfiltered and no site lookup is made', async () => {
    renderPage();
    await screen.findByTestId('printers-card-monitored');
    expect(urls()).toEqual(['/monitoring/printers']);
  });

  it('removing the chip pushes the hash without the site and reads the unfiltered list', async () => {
    vi.mocked(navigateTo).mockImplementation(async (path: string) => {
      window.location.hash = path.slice(path.indexOf('#'));
      return 'soft';
    });
    renderSite(null);
    await screen.findByTestId('printers-card-monitored');
    await userEvent.click(screen.getByTestId('site-scope-chip-remove'));
    await waitFor(() => expect(window.location.hash).not.toContain('site='));
    expect(window.location.hash).toMatch(/^#supplies/);
    await waitFor(() => expect(urls()).toContain('/monitoring/printers'));
  });
});

// Past the history cap the API sends no estimate at all: the 0 in its summary is not a count.
describe('PrintersPage — supply history too long to read', () => {
  const NO_ESTIMATES: PrinterFleetResponse = {
    ...FLEET,
    supplyHistoryTruncated: true,
    summary: { ...FLEET.summary, runsOutSoon: 0 },
    printers: PRINTERS.map((p) => ({ ...p, supplies: p.supplies.map((s) => ({ ...s, runsOutInDays: null, estimateBasis: null })) })),
  };

  it('says that the estimates are missing, not that the list is cut', async () => {
    renderPage({ fleet: NO_ESTIMATES });
    expect(await screen.findByTestId('printers-estimates-missing')).toHaveTextContent('supply history is too long to read');
    expect(screen.queryByTestId('printers-truncated')).not.toBeInTheDocument();
    cleanup();
    renderPage({ fleet: { ...FLEET, truncated: true } });
    await screen.findByTestId('printers-truncated');
    expect(screen.queryByTestId('printers-estimates-missing')).not.toBeInTheDocument();
  });

  it('shows "Runs out in 14 days" as not known, and not as a filter', async () => {
    renderPage({ fleet: NO_ESTIMATES });
    const card = await screen.findByTestId('printers-card-runsOutSoon');
    expect(card).toHaveTextContent('Unknown');
    expect(card).not.toHaveTextContent('0');
    expect(card.tagName).not.toBe('BUTTON');
    await userEvent.click(screen.getByTestId('printers-filter-add'));
    expect(screen.getByTestId('printers-filter-field-printerState')).toBeInTheDocument();
    expect(screen.queryByTestId('printers-filter-field-runsOutWithinDays')).toBeNull();
  });

  it('still shows a real 0', async () => {
    renderPage({ fleet: { ...FLEET, summary: { ...FLEET.summary, runsOutSoon: 0 } } });
    expect(await screen.findByTestId('printers-card-runsOutSoon')).toHaveTextContent('0');
  });

  it('does not blame too few readings in the cell', async () => {
    renderPage({ fleet: NO_ESTIMATES });
    const cell = await screen.findByTestId('network-assets-table-row-p-ok');
    expect(within(cell).queryByTitle('Needs at least 7 days of readings')).toBeNull();
    expect(cell).toHaveTextContent('Unknown');
  });

  it('a link with that filter says why no printer is listed', async () => {
    window.history.replaceState(window.history.state, '', '/monitoring/printers#supplies&state=runs_out_soon');
    renderPage({ fleet: NO_ESTIMATES });
    expect(await screen.findByTestId('printers-no-match')).toHaveTextContent('not known which printers run out');
    expect(screen.getByTestId('printers-filter-active')).toHaveTextContent('Runs out within (days)');
  });

  it('says so of any number of days, on both tabs', async () => {
    openAt(`#supplies&${filterLink(where('runsOutWithinDays', 'lessThanOrEquals', 30))}`);
    renderPage({ fleet: NO_ESTIMATES });
    expect(await screen.findByTestId('printers-no-match')).toHaveTextContent('supply history is too long to read');
    expect(screen.getByTestId('printers-no-match')).not.toHaveTextContent('14 days');
    await userEvent.click(screen.getByTestId('printers-tab-usage'));
    expect(await screen.findByTestId('printers-usage-no-match')).toHaveTextContent('supply history is too long to read');
  });

  it('exports the whole list under its usual name, and warns about the estimates', async () => {
    renderPage({ fleet: NO_ESTIMATES });
    await userEvent.click(await screen.findByTestId('printers-export-csv'));
    expect(downloadMock.mock.calls[0]![1]).toMatch(/^printers-supplies-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('without run-out estimates') }));
  });
});

describe('PrintersPage — Open Web UI', () => {
  const ASSET = { id: 'p-ok', orgId: 'org-1', siteId: SITE_HQ, assetType: 'printer', ipAddress: '10.0.0.10', openPorts: [{ port: 80, service: 'http' }, { port: 9100, service: '' }], suggestedBridgeDeviceId: 'dev-2' };
  const DEVICES = [{ id: 'dev-1', hostname: 'pc-1', status: 'online' }, { id: 'dev-2', hostname: 'pc-2', status: 'online' }];
  const wire = (asset: () => Promise<Response>) => {
    renderPage();
    const page = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/discovery/assets/p-ok') return asset();
      if (url.startsWith('/devices?')) return Promise.resolve(res({ data: DEVICES }));
      if (url === '/tunnels/proxy-connect') return Promise.resolve(res({ tunnel: { id: 'tun-1' } }));
      return page(url, init);
    });
  };
  const openButton = async () => within(await screen.findByTestId('network-assets-table-row-p-ok')).getByRole('button', { name: 'Open Web UI' });

  it('has the row menu of a network asset, with what the row knows of its polling', async () => {
    renderPage({ fleet: { ...FLEET, printers: [
      row({ assetId: 'p-on', name: 'On' }),
      row({ assetId: 'p-paused', name: 'Paused', state: 'not_reporting', stateReason: 'paused' }),
      row({ assetId: 'p-new', name: 'New', state: 'not_monitored', supplies: [] }),
    ] } });
    const items = async (id: string) => {
      await userEvent.click((await table()).getByTestId(`network-row-menu-${id}`));
      const ids = screen.getAllByRole('menuitem').map((i) => i.getAttribute('data-testid'));
      await userEvent.keyboard('{Escape}');
      return ids.map((i) => i!.replace('network-row-', '').replace(`-${id}`, ''));
    };
    expect(await items('p-on')).toEqual(['open', 'web-ui', 'settings', 'pause']);
    expect(await items('p-paused')).toEqual(['open', 'web-ui', 'settings', 'resume']);
    expect(await items('p-new')).toEqual(['open', 'web-ui', 'settings']);
    expect(vi.mocked(navigateTo)).not.toHaveBeenCalled();
  });

  it('reads the printers again after a change from the menu and keeps the rows meanwhile', async () => {
    renderPage();
    const page = fetchMock.getMockImplementation()!;
    let reads = 0;
    let answer!: (r: Response) => void;
    await userEvent.click((await table()).getByTestId('network-row-menu-p-ok'));
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method) return Promise.resolve(res({ success: true }));
      if (url.startsWith('/monitoring/printers') && !url.includes('usage')) { reads += 1; return new Promise((resolve) => { answer = resolve; }); }
      return page(url, init);
    });
    await userEvent.click(screen.getByTestId('network-row-pause-p-ok'));
    await waitFor(() => expect(reads).toBe(1));
    expect(screen.getByTestId('network-assets-table-row-p-ok')).toBeInTheDocument();
    await act(async () => answer(res(withRow({ assetId: 'p-ok', name: 'Front Desk HP', state: 'not_reporting', stateReason: 'paused' }))));
    await waitFor(() => expect(screen.queryByTestId('network-assets-table-row-p-low')).toBeNull());
  });

  it('keeps the rows and says so when the read after a change fails', async () => {
    renderPage();
    await userEvent.click((await table()).getByTestId('network-row-menu-p-ok'));
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => Promise.resolve(init?.method ? res({ success: true }) : res({ error: 'boom' }, 500)));
    await userEvent.click(screen.getByTestId('network-row-pause-p-ok'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId('network-assets-table-row-p-ok')).toBeInTheDocument();
  });

  it('offers it on every row without reading any asset first', async () => {
    renderPage();
    await openButton();
    expect((await table()).getAllByRole('button', { name: 'Open Web UI' })).toHaveLength(PRINTERS.length);
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/discovery/assets/'))).toBe(false);
  });

  it('opens the panel of the asset record, with its port and its suggested agent, and connects', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    wire(() => Promise.resolve(res({ data: ASSET })));
    await userEvent.click(await openButton());
    expect(await screen.findByTestId('network-detail-proxy-popover')).toBeInTheDocument();
    expect(screen.getByTestId('proxy-popover-page')).toHaveTextContent('80 · HTTP');
    expect(screen.getByTestId('proxy-popover-bridge-select')).toHaveValue('dev-2');
    expect(fetchMock.mock.calls.map(([url]) => url)).toContain(`/devices?siteId=${SITE_HQ}&status=online&includeTotal=true`);
    await userEvent.click(screen.getByTestId('proxy-popover-connect'));
    await waitFor(() => expect(open).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([url]) => url === '/tunnels/proxy-connect')!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toMatchObject({ deviceId: 'dev-2', discoveredAssetId: 'p-ok', port: 80, scheme: 'http' });
    expect(vi.mocked(navigateTo)).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it('says so when the asset could not be read, and can be pressed again', async () => {
    let fail = true;
    wire(() => Promise.resolve(fail ? res({ error: 'boom' }, 500) : res({ data: ASSET })));
    await userEvent.click(await openButton());
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
    fail = false;
    await userEvent.click(await openButton());
    expect(await screen.findByTestId('network-detail-proxy-popover')).toBeInTheDocument();
  });

  it('puts the keyboard in the panel, and back on the button on Escape', async () => {
    wire(() => Promise.resolve(res({ data: ASSET })));
    await userEvent.click(await openButton());
    await waitFor(() => expect(screen.getByTestId('proxy-popover-bridge-select')).toHaveFocus());
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
    expect(await openButton()).toHaveFocus();
  });

  it('does not take the keyboard from a user who moved on while the asset was read', async () => {
    let answer!: (r: Response) => void;
    wire(() => new Promise((resolve) => { answer = resolve; }));
    await userEvent.click(await openButton());
    screen.getByTestId('printers-search').focus();
    await act(async () => answer(res({ data: ASSET })));
    await waitFor(() => expect(within(screen.getByTestId('network-assets-table-row-p-ok')).getByRole('button', { name: 'Open Web UI' })).toHaveAttribute('aria-busy', 'false'));
    await waitFor(() => expect(screen.getByTestId('printers-search')).toHaveFocus());
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
  });
});

describe('PrintersPage — the order of the supplies', () => {
  const ATTENTION_FIRST = ['p-crit', 'p-low', 'p-notrep', 'p-nodata', 'p-ok', NOT_MONITORED_ID];

  it('starts with what needs attention, turns the pressed column round, and Supplies brings the start back', async () => {
    // The address takes the order of the start once it is known whose list it is.
    useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
    renderPage();
    await table();
    expect(shownIds()).toEqual(ATTENTION_FIRST);
    expect(linked().sort).toEqual({ key: 'supplies', dir: 'asc' });
    await sortBy('runsOut');
    expect(shownIds().slice(0, 2)).toEqual(['p-crit', 'p-low']);
    await sortBy('runsOut');
    expect(shownIds().slice(0, 2)).toEqual(['p-low', 'p-crit']);
    expect(linked().sort).toEqual({ key: 'runsOut', dir: 'desc' });
    await sortBy('supplies');
    expect(shownIds()).toEqual(ATTENTION_FIRST);
  });

  it('exports the rows in the order on the screen', async () => {
    renderPage();
    await sortBy('name');
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    const order = ['Canon iR', 'Epson WF', 'Front Desk HP', 'Lab Xerox', 'Lexmark Office', 'Office Brother'];
    expect((await exported()).map((line) => order.find((name) => line.includes(name)))).toEqual(order);
  });

  // In no column the same order as in another, nor as by attention.
  const ROWS = [
    row({ assetId: 'a', name: 'a', orgName: 'Birch', siteName: 'West', supplies: [supply({ percent: 40, runsOutInDays: 9 })], pages30d: 900, lastPolledAt: '2026-12-03T00:00:00Z' }),
    row({ assetId: 'b', name: 'b', orgName: 'Cedar', siteName: 'East', supplies: [supply({ percent: 9, runsOutInDays: 30 })], pages30d: 1000, lastPolledAt: '2026-12-01T00:00:00Z' }),
    row({ assetId: 'c', name: 'c', orgName: 'Acme', siteName: 'North', supplies: [supply({ percent: 70, runsOutInDays: 20 })], pages30d: 80, lastPolledAt: '2026-12-02T00:00:00Z' }),
  ];
  it.each([
    ['printer', 'name', 'abc'], ['org', 'organization', 'cab'], ['site', 'site', 'bca'], ['lowest', 'lowest', 'bac'],
    ['runsOut', 'runsOut', 'acb'], ['pages', 'pages', 'cab'], ['lastReading', 'lastReading', 'bca'],
  ])('an old link with sort=%s, both ways: the column %s', async (old, key, order) => {
    for (const [sort, dir, ids] of [[old, 'asc', order], [`-${old}`, 'desc', [...order].reverse().join('')]] as const) {
      openAt(`#supplies&sort=${sort}`);
      renderPage({ scope: 'all', fleet: { ...FLEET, printers: ROWS } });
      const list = await table();
      expect(shownIds().join('')).toBe(ids);
      expect(linked().sort).toEqual({ key, dir });
      expect(list.getByTestId(`network-assets-table-sort-${key}`).closest('th')).toHaveAttribute('aria-sort', `${dir}ending`);
      cleanup();
    }
  });

  it('an order nobody knows: what needs attention first', async () => {
    openAt('#supplies&sort=bogus');
    renderPage();
    await table();
    expect(shownIds()).toEqual(ATTENTION_FIRST);
  });
});

describe('PrintersPage — pages of the supplies', () => {
  // Every second one is low, so a filter leaves 60: more than one page of 50 as well.
  const MANY: PrinterFleetResponse = { ...FLEET, printers: Array.from({ length: 120 }, (_, i) => {
    const n = String(i + 1).padStart(3, '0');
    return row({ assetId: `p-${n}`, name: `Printer ${n}`, state: i % 2 ? 'low' : 'ok', pages30d: 1000 - i });
  }) };
  const pageTwo = async () => userEvent.click(await screen.findByTestId('network-assets-pager-page-2'));

  it('exports every printer that matches after a filter, a sort and a turn to page 2, in the order shown', async () => {
    renderPage({ fleet: MANY });
    await userEvent.click(await screen.findByTestId('printers-card-low'));
    await sortBy('pages');
    await pageTwo();
    expect(shownIds()).toHaveLength(10);
    expect(shownIds()[0]).toBe('p-020');
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    const names = (await exported()).map((line) => /Printer (\d+)/.exec(line)![1]);
    expect(names).toEqual(Array.from({ length: 60 }, (_, i) => String(120 - i * 2).padStart(3, '0')));
    expect(downloadMock.mock.calls[0]![1]).toMatch(/^printers-supplies-\d{4}-\d{2}-\d{2}\.csv$/);
  });

  it('a link opens on its page, and a visit to Usage keeps page and order', async () => {
    openAt('#supplies&sort=pages.asc&page=2');
    renderPage({ fleet: MANY });
    await table();
    expect(shownIds()[0]).toBe('p-070');
    await userEvent.click(screen.getByTestId('printers-tab-usage'));
    expect(screen.queryByTestId('network-assets')).toBeNull();
    await userEvent.click(screen.getByTestId('printers-tab-supplies'));
    await table();
    expect(shownIds()[0]).toBe('p-070');
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    expect(await exported()).toHaveLength(120);
  });

  it('a filter, another organization and another site each start at page 1', async () => {
    const view = renderPage({ fleet: MANY });
    await pageTwo();
    await userEvent.click(screen.getByTestId('printers-card-low'));
    expect(linked().page).toBe(1);
    await pageTwo();
    scopeState.orgId = 'org-2';
    view.rerender(<PrintersPage />);
    await waitFor(() => expect(linked().page).toBe(1));
    cleanup();
    openAt('#usage&usage.page=2');
    renderPage({ fleet: { ...MANY, truncated: true, printers: [...MANY.printers, ...PRINTERS] } });
    await userEvent.selectOptions(await screen.findByTestId('printers-filter-site'), SITE_WH);
    expect(window.location.hash).toBe(`#usage&site=${SITE_WH}`);
  });
});

describe('PrintersPage — Back from a chosen site', () => {
  it('returns to the page of the list it left', async () => {
    const many = Array.from({ length: 120 }, (_, i) => row({ assetId: `p-${String(i + 1).padStart(3, '0')}`, name: `Printer ${String(i + 1).padStart(3, '0')}`, pages30d: i }));
    fetchMock.mockImplementation((url: string) => Promise.resolve(res(
      url.startsWith('/orgs/sites/') ? { id: SITE_WH, name: 'Site', orgId: 'org-1' }
        : url.includes(`siteId=${SITE_WH}`) ? withRow({ assetId: 'p-site', siteId: SITE_WH })
          : { ...FLEET, truncated: true, printers: [...many, ...PRINTERS.filter((p) => p.siteId === SITE_WH)] },
    )));
    openAt('#supplies&sort=pages.asc&page=2');
    render(<PrintersPage />);
    await table();
    const first = shownIds()[0];
    expect(linked().page).toBe(2);
    await userEvent.selectOptions(screen.getByTestId('printers-filter-site'), SITE_WH);
    await screen.findByTestId(`${ROW}p-site`);
    expect(linked().page).toBe(1);
    act(() => { window.history.back(); });
    await waitFor(() => expect(shownIds()).toHaveLength(50));
    expect(linked().page).toBe(2);
    expect(shownIds()[0]).toBe(first);
  });
});

describe('PrintersPage — rows of an earlier scope', () => {
  /** The first answer at once, the next one never: what stays on screen is the earlier scope's. */
  const answerOnce = () => {
    let answered = false;
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/orgs/sites/')) return Promise.resolve(res({ id: SITE_WH, name: 'Site', orgId: 'org-1' }));
      if (answered) return new Promise<Response>(() => undefined);
      answered = true;
      return Promise.resolve(res({ ...FLEET, truncated: true }));
    });
  };
  const nothingLeft = async (reads: number) => {
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/monitoring/printers'))).toHaveLength(reads));
    expect(shownIds()).toEqual([]);
    expect(screen.queryByTestId('printers-card-monitored')).toBeNull();
    expect(screen.queryByTestId('printers-export-csv')).toBeNull();
    expect(await screen.findByTestId('network-assets-state-loading')).toBeInTheDocument();
  };

  it('are gone while another organization is read', async () => {
    answerOnce();
    const view = render(<PrintersPage />);
    await table();
    scopeState.orgId = 'org-2';
    view.rerender(<PrintersPage />);
    await nothingLeft(2);
  });

  it('are gone while a site is read', async () => {
    answerOnce();
    render(<PrintersPage />);
    await table();
    await userEvent.selectOptions(screen.getByTestId('printers-filter-site'), SITE_WH);
    await nothingLeft(2);
  });

  it('are gone while the list without the site is read', async () => {
    answerOnce();
    openAt(`#supplies&site=${SITE_WH}`);
    render(<PrintersPage />);
    await table();
    openAt('#supplies');
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await nothingLeft(2);
  });
});

describe('PrintersPage — the list as the shared one', () => {
  it('has the columns of today to start with, and the others to choose', async () => {
    renderPage({ scope: 'all' });
    const seen = (await table()).getAllByRole('columnheader').map((th) => th.textContent);
    ['Name', 'Organization', 'Site', 'Supplies', 'Lowest supply', 'Runs out', 'Pages in 30 days', 'Last reading']
      .forEach((label, i) => expect(seen[i]).toContain(label));
    await userEvent.click(screen.getByTestId('network-assets-columns-trigger'));
    expect(screen.getAllByRole('checkbox').map((el) => (el as HTMLInputElement).checked)).toContain(false);
  });

  it('takes no ticks: nothing here acts on several printers', async () => {
    renderPage();
    expect((await table()).queryAllByRole('checkbox')).toEqual([]);
  });

  it('says how the printers are read until they are here, with no table and no export', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined));
    render(<PrintersPage />);
    expect(await screen.findByTestId('network-assets-state-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('printers-no-match')).toBeNull();
    expect(screen.queryByTestId('printers-export-csv')).toBeNull();
  });

  it('exports nothing of an earlier list: not of another organization, not of a filter that leaves none', async () => {
    const view = renderPage();
    await table();
    await userEvent.click(screen.getByTestId('printers-tab-usage'));
    fetchMock.mockImplementation((url: string) => Promise.resolve(res(url.includes('usage') ? USAGE : withRow({ assetId: 'p-other', name: 'Other' }))));
    scopeState.orgId = 'org-2';
    view.rerender(<PrintersPage />);
    await userEvent.click(await screen.findByTestId('printers-tab-supplies'));
    await screen.findByTestId(`${ROW}p-other`);
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    expect(await exported()).toEqual([expect.stringContaining('Other')]);
    await userEvent.type(screen.getByTestId('printers-search'), 'zzzz');
    expect(await screen.findByTestId('printers-no-match')).toBeInTheDocument();
    expect(screen.getByTestId('printers-export-csv')).toBeDisabled();
  });
});

describe('PrintersPage — only one answer cut', () => {
  it.each([
    ['the printers', { fleet: { ...FLEET, truncated: true } }, 'supplies'],
    ['the usage report', { usage: { ...USAGE, truncated: true } }, 'usage'],
  ] as const)('%s: its export alone is marked, with the notice', async (_name, options, marked) => {
    openAt('#supplies');
    renderPage(options);
    await table();
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    await userEvent.click(screen.getByTestId('printers-tab-usage'));
    await desktop().findByText(/Readings begin/);
    await userEvent.click(screen.getByTestId('printers-export-csv'));
    const names = downloadMock.mock.calls.map(([, name]) => String(name));
    expect(names.map((name) => name.endsWith('-truncated.csv'))).toEqual([marked === 'supplies', marked === 'usage']);
    expect(toastMock).toHaveBeenCalledTimes(1);
  });
});
