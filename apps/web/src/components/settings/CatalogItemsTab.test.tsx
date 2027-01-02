import { render, screen, fireEvent, waitFor, within, cleanup, act } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import CatalogItemsTab from './CatalogItemsTab';
import { i18n } from '@/lib/i18n';
import { showToast } from '../shared/Toast';
import { fetchWithAuth } from '../../stores/auth';
import { resetPartnerCurrencyCache } from '../../lib/usePartnerCurrency';
import type { CatalogItem } from '../../lib/api/catalog';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // orgStore (pulled in transitively via the editor drawer's useOrgStore)
  // registers an org-id provider at module load.
  registerOrgIdProvider: vi.fn(),
  // usePermissions() (billing-RBAC UI gating) reads grants off the store; grant
  // the admin wildcard so every gated control renders and these tests exercise
  // full functionality.
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../../lib/authScope', () => ({
  getJwtClaims: () => ({ scope: 'partner' }),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner' } }),
  loginPathWithNext: () => '/login',
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

// Partner currency is EUR throughout: the deprecated `unitPrice` mirror is
// deliberately set to a DIFFERENT number than the EUR price-book row so any
// cell still reading the mirror fails loudly.
const PARTNER_CURRENCY = 'EUR';
const baseItem = {
  partnerId: 'p1', description: null, billingType: 'one_time' as const, billingFrequency: null, commitmentTermMonths: null,
  markupPercent: null, unitOfMeasure: 'each', taxable: true, taxCategory: null,
  isActive: true, createdAt: '2026-01-01', updatedAt: '2026-01-01', costCurrency: 'EUR',
};
const WIDGET = { ...baseItem, id: 'w1', itemType: 'service' as const, name: 'Widget Service', sku: 'WID-1', unitPrice: '999.00', costBasis: '60.00', isBundle: false, prices: [{ currencyCode: 'EUR', unitPrice: '100.00' }] };
const LAPTOP = { ...baseItem, id: 'l1', itemType: 'hardware' as const, name: 'Laptop', sku: 'LAP-9', unitPrice: '1200.00', costBasis: null, isBundle: false, prices: [{ currencyCode: 'CAD', unitPrice: '1600.00' }, { currencyCode: 'EUR', unitPrice: '1200.00' }] };
const BUNDLE = { ...baseItem, id: 'b1', itemType: 'service' as const, name: 'Starter Bundle', sku: null, unitPrice: '1500.00', costBasis: null, isBundle: true, prices: [{ currencyCode: 'EUR', unitPrice: '1500.00' }] };
// Cost in CAD under a EUR partner → margin cannot be computed.
const CAD_COST = { ...baseItem, id: 'c1', itemType: 'hardware' as const, name: 'Cad Cost Item', sku: 'CAD-1', unitPrice: '10.00', costBasis: '5.00', costCurrency: 'CAD', isBundle: false, prices: [{ currencyCode: 'EUR', unitPrice: '10.00' }] };

const ECONOMICS = {
  currencyCode: 'EUR', headlinePrice: '1500.00', priceBookComplete: true, marginAvailable: true,
  totalCost: '600.00', margin: '900.00', marginPct: 60, allocationTotal: '0.00', allocationMatchesHeadline: true,
  missingPriceComponentIds: [] as string[],
  missingCostComponentIds: [] as string[],
};

/** A small stand-in for the server: filter, order and page as asked. */
function catalogPage(url: string, all: CatalogItem[]): Response {
  const q = new URLSearchParams(url.split('?')[1]);
  const term = (q.get('search') ?? '').toLowerCase();
  const eur = (i: CatalogItem) => i.prices.find((p) => p.currencyCode === PARTNER_CURRENCY)?.unitPrice;
  const dir = q.get('dir') === 'desc' ? -1 : 1;
  const rows = all
    .filter((i) => !term || i.name.toLowerCase().includes(term) || (i.sku ?? '').toLowerCase().includes(term))
    .map((i) => ({ ...i, isActive: q.get('isActive') !== 'false' }))
    .filter((i) => !q.get('itemType') || i.itemType === q.get('itemType'))
    .filter((i) => q.get('isBundle') !== 'false' || !i.isBundle)
    .sort((a, b) => {
      const valueOf: Record<string, (i: CatalogItem) => string | number | null> = {
        type: (i) => i.itemType,
        sku: (i) => i.sku?.toLowerCase() ?? null,
        cost: (i) => (i.costBasis != null && i.costCurrency === PARTNER_CURRENCY ? Number(i.costBasis) : null),
        unitPrice: (i) => (eur(i) == null ? null : Number(eur(i))),
      };
      const value = valueOf[q.get('sort') ?? ''] ?? ((i: CatalogItem) => i.name);
      const [x, y] = [value(a), value(b)];
      if (x === y) return a.id < b.id ? -1 : 1;
      return x === null ? 1 : y === null ? -1 : (x < y ? -1 : 1) * dir;
    });
  if (!q.get('page')) return jsonResponse({ data: rows, nextCursor: null, partnerCurrencyCode: PARTNER_CURRENCY });
  const [page, limit] = [Number(q.get('page')), Number(q.get('limit'))];
  return jsonResponse({
    data: rows.slice((page - 1) * limit, page * limit),
    nextCursor: null,
    partnerCurrencyCode: PARTNER_CURRENCY,
    pagination: { page, limit, total: rows.length },
  });
}

/** In the table: the same item stands in the cards of a phone. */
const inRow = (id: string, testId: string) => within(screen.getByTestId(`catalog-table-row-${id}`)).getByTestId(testId);
const catalogCalls = () => fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/catalog?'));

function seed(active: CatalogItem[] = [WIDGET, LAPTOP, BUNDLE], economics: Record<string, unknown> = ECONOMICS) {
  fetchMock.mockImplementation(async (url, opts) => {
    const u = String(url);
    const method = (opts as RequestInit | undefined)?.method ?? 'GET';
    // The role Partner Billing may not read the partner; the catalog's own answer names the currency.
    if (u === '/orgs/partners/me') return jsonResponse({ error: 'Forbidden' }, 403);
    if (u.startsWith('/catalog?')) return catalogPage(u, active);
    if (u === '/catalog' && method === 'POST') return jsonResponse({ data: { ...baseItem, id: 'new-1', itemType: 'service', name: 'New', sku: null, unitPrice: '500.00', costBasis: null, isBundle: true, prices: [{ currencyCode: 'EUR', unitPrice: '500.00' }] } });
    if (/\/economics(\?|$)/.test(u)) return jsonResponse({ data: economics });
    if (u.endsWith('/components') && method === 'PUT') return jsonResponse({ data: {} });
    if (/^\/catalog\/[^/?]+$/.test(u)) {
      return jsonResponse({ data: { item: BUNDLE, prices: [{ id: 'pr1', itemId: 'b1', currencyCode: 'EUR', unitPrice: '1500.00' }], overrides: [], components: [{ id: 'bc1', partnerId: 'p1', bundleItemId: 'b1', componentItemId: 'w1', quantity: '3.00', showOnInvoice: true, revenueAllocation: null }] } });
    }
    return jsonResponse({});
  });
}

describe('CatalogItemsTab', () => {
  beforeEach(() => { vi.clearAllMocks(); window.location.hash = ''; resetPartnerCurrencyCache(); seed(); });

  it('renders translated (not raw) Archived and type filter labels (#9665)', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-w1');
    expect(screen.getByTestId('catalog-filter-quick-archived')).toHaveTextContent(/^Archived$/);
    expect(screen.getByTestId('catalog-filter-quick-hardware')).toHaveTextContent(/^Hardware$/);
    expect(screen.getByTestId('catalog-filter-quick-service')).toHaveTextContent(/^Service$/);
  });

  it('never asks for the partner record, which a billing role may not read', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-w1');
    expect(inRow('w1', 'catalog-price-w1')).toHaveTextContent('100');
    fireEvent.click(screen.getByTestId('catalog-add-item'));
    expect(await screen.findByTestId('catalog-form-price-row-EUR')).toBeInTheDocument();
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).not.toContain('/orgs/partners/me');
  });

  it('marks an item that is not taxable', async () => {
    seed([WIDGET, { ...LAPTOP, taxable: false }]);
    render(<CatalogItemsTab />);
    expect(within(await screen.findByTestId('catalog-table-row-l1')).getByTestId('catalog-not-taxable-l1')).toHaveTextContent('Not taxable');
    expect(screen.queryByTestId('catalog-not-taxable-w1')).not.toBeInTheDocument();
  });

  it('renders items with type chips and computed margin', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-w1');
    expect(screen.getByTestId('catalog-table-row-l1')).toBeInTheDocument();
    expect(screen.getByTestId('catalog-table-row-b1')).toBeInTheDocument();
    // Widget: EUR price-book row 100 (NOT the 999 unitPrice mirror), cost 60 → 40%
    await waitFor(() => expect(inRow('w1', 'catalog-margin-w1')).toHaveTextContent('40.0%'));
    expect(inRow('w1', 'catalog-price-w1')).toHaveTextContent('100');
    expect(inRow('w1', 'catalog-price-w1')).not.toHaveTextContent('999');
    // Laptop: no cost basis → a word, not a number
    expect(inRow('l1', 'catalog-margin-l1')).toHaveTextContent('Unknown');
    // Type chip in the Laptop row (the word also appears in the type filter).
    expect(within(screen.getByTestId('catalog-table-row-l1')).getByText('Hardware')).toBeInTheDocument();
  });

  it('filters rows by search across name and SKU', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-w1');
    fireEvent.change(screen.getByTestId('catalog-filter-search'), { target: { value: 'LAP-9' } });
    await waitFor(() => expect(screen.queryByTestId('catalog-table-row-w1')).not.toBeInTheDocument());
    expect(screen.getByTestId('catalog-table-row-l1')).toBeInTheDocument();
    expect(catalogCalls().at(-1)).toContain('search=LAP-9');
  });

  it('finds an item that is not on the page shown, and pages through the rest', async () => {
    const many = Array.from({ length: 230 }, (_, i) => ({ ...WIDGET, id: `m${i}`, name: `Item ${String(i).padStart(3, '0')}`, sku: `S-${i}` }));
    seed(many);
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-m0');
    expect(screen.queryByTestId('catalog-table-row-m229')).not.toBeInTheDocument();
    expect(screen.getByTestId('catalog-pager-range')).toHaveTextContent('230');

    fireEvent.click(screen.getByTestId('catalog-pager-next'));
    expect(await screen.findByTestId('catalog-table-row-m50')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('catalog-filter-search'), { target: { value: 'item 229' } });
    expect(await screen.findByTestId('catalog-table-row-m229')).toBeInTheDocument();
    // A new question starts on its first page.
    expect(catalogCalls().at(-1)).toContain('page=1');
  });

  it('shows the error with Retry in place of the rows', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-l1');
    const ok = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, opts) =>
      String(url).startsWith('/catalog?') ? jsonResponse({ error: 'down' }, 500) : ok(url, opts));
    fireEvent.click(screen.getByTestId('catalog-filter-quick-hardware'));
    expect(await screen.findByTestId('catalog-state-error')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-table-row-l1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('catalog-items-empty')).not.toBeInTheDocument();
    fetchMock.mockImplementation(ok);
    fireEvent.click(screen.getByTestId('catalog-state-retry'));
    expect(await screen.findByTestId('catalog-table-row-l1')).toBeInTheDocument();
  });

  it('a slow earlier answer does not replace the newer one', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-l1');
    const ok = fetchMock.getMockImplementation()!;
    let releaseSlow: () => void = () => {};
    fetchMock.mockImplementation(async (url, opts) => {
      if (String(url).includes('itemType=hardware')) await new Promise<void>((r) => { releaseSlow = r; });
      return ok(url, opts);
    });
    fireEvent.click(screen.getByTestId('catalog-filter-quick-hardware'));
    fireEvent.click(screen.getByTestId('catalog-filter-quick-service'));
    await waitFor(() => expect(screen.queryByTestId('catalog-table-row-l1')).not.toBeInTheDocument());
    await act(async () => { releaseSlow(); });
    expect(screen.queryByTestId('catalog-table-row-l1')).not.toBeInTheDocument();
    expect(screen.getByTestId('catalog-table-row-w1')).toBeInTheDocument();
  });

  it('asks the server once after a pause in typing, and Escape clears the search', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-w1');
    const before = catalogCalls().length;
    const box = screen.getByRole('textbox', { name: 'Search name or SKU' });
    vi.useFakeTimers();
    try {
      for (const value of ['L', 'LA', 'LAP']) fireEvent.change(box, { target: { value } });
      await act(async () => { await vi.advanceTimersByTimeAsync(299); });
      expect(catalogCalls()).toHaveLength(before);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(catalogCalls()).toHaveLength(before + 1);
      expect(catalogCalls().at(-1)).toContain('search=LAP');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(catalogCalls()).toHaveLength(before + 1);
    } finally {
      vi.useRealTimers();
    }
    expect(screen.queryByTestId('catalog-table-row-w1')).not.toBeInTheDocument();

    fireEvent.keyDown(box, { key: 'Escape' });
    expect(await screen.findByTestId('catalog-table-row-w1')).toBeInTheDocument();
    expect(box).toHaveValue('');
  });

  it('no match offers to clear the search and the filter', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-l1');
    fireEvent.change(screen.getByTestId('catalog-filter-search'), { target: { value: 'zzz' } });
    fireEvent.click(await screen.findByTestId('catalog-state-clear-filters'));
    expect(await screen.findByTestId('catalog-table-row-l1')).toBeInTheDocument();
    expect(screen.getByTestId('catalog-filter-search')).toHaveValue('');
  });

  it('expands a bundle to show its components and rolled-up economics', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-b1');
    fireEvent.click(inRow('b1', 'catalog-bundle-toggle-b1'));
    const detail = await waitFor(() => inRow('b1', 'catalog-bundle-detail-b1'));
    // component line: 3× Widget Service, plus the economics rollup
    await waitFor(() => expect(detail).toHaveTextContent('Widget Service'));
    expect(detail).toHaveTextContent('on invoice');
    await waitFor(() => expect(detail).toHaveTextContent('60.0%'));
    // Economics were requested in the partner currency.
    expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/catalog/b1/economics?currencyCode=EUR')).toBe(true);
  });

  it('price cell reads the partner-currency price-book row, badges extra currencies, and sorts nulls last', async () => {
    const NO_EUR = { ...LAPTOP, id: 'n1', name: 'No Euro Price', sku: null, prices: [{ currencyCode: 'CAD', unitPrice: '5.00' }] };
    seed([WIDGET, LAPTOP, NO_EUR]);
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-l1');
    await waitFor(() => expect(inRow('l1', 'catalog-price-l1')).toHaveTextContent('1,200'));
    // Laptop has CAD + EUR → "+1 currency" badge; Widget (EUR only) has none.
    expect(inRow('l1', 'catalog-price-more-l1')).toHaveTextContent('+1 currency');
    expect(screen.queryByTestId('catalog-price-more-w1')).not.toBeInTheDocument();
    // No EUR row → a word, not a number, and its only (CAD) row still counts as "+1".
    expect(inRow('n1', 'catalog-price-n1')).toHaveTextContent('None');

    // Sort by price ascending: Widget (100) < Laptop (1200) < No Euro Price (null, last).
    fireEvent.click(screen.getByTestId('catalog-table-sort-unitPrice'));
    await waitFor(() => expect(screen.getAllByTestId(/^catalog-table-row-/)[0]).toHaveTextContent('Widget Service'));
    expect(catalogCalls().at(-1)).toMatch(/sort=unitPrice&dir=asc/);
    const names = screen.getAllByTestId(/^catalog-table-row-/).map((r) => r.textContent ?? '');
    expect(names.findIndex((n) => n.includes('Widget Service'))).toBeLessThan(names.findIndex((n) => n.includes('Laptop')));
    expect(names.findIndex((n) => n.includes('Laptop'))).toBeLessThan(names.findIndex((n) => n.includes('No Euro Price')));
    // Descending still keeps the null last.
    fireEvent.click(screen.getByTestId('catalog-table-sort-unitPrice'));
    await waitFor(() => expect(screen.getAllByTestId(/^catalog-table-row-/)[0]).toHaveTextContent('Laptop'));
    const desc = screen.getAllByTestId(/^catalog-table-row-/).map((r) => r.textContent ?? '');
    expect(desc.findIndex((n) => n.includes('Laptop'))).toBeLessThan(desc.findIndex((n) => n.includes('Widget Service')));
    expect(desc[desc.length - 1]).toContain('No Euro Price');
  });

  it.each(['type', 'sku', 'cost'])('a press on the header %s orders the whole catalog on the server, in both directions', async (key) => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-l1');
    fireEvent.click(screen.getByTestId(`catalog-table-sort-${key}`));
    await waitFor(() => expect(catalogCalls().at(-1)).toContain(`sort=${key}&dir=asc`));
    fireEvent.click(screen.getByTestId(`catalog-table-sort-${key}`));
    await waitFor(() => expect(catalogCalls().at(-1)).toContain(`sort=${key}&dir=desc`));
  });

  // Item d4 has a cost in another currency only, and no SKU; d2 and d3 share a type.
  it.each([
    ['type', 'asc', ['Delta', 'Alpha', 'Bravo', 'Charlie']],
    ['type', 'desc', ['Bravo', 'Charlie', 'Alpha', 'Delta']],
    ['sku', 'asc', ['Charlie', 'Alpha', 'Bravo', 'Delta']],
    ['sku', 'desc', ['Bravo', 'Alpha', 'Charlie', 'Delta']],
    ['cost', 'asc', ['Bravo', 'Charlie', 'Alpha', 'Delta']],
    ['cost', 'desc', ['Alpha', 'Charlie', 'Bravo', 'Delta']],
  ])('by %s %s the rows on screen stand in the order the server answered', async (key, dir, names) => {
    const item = (id: string, name: string, itemType: 'hardware' | 'service' | 'software', sku: string | null, costBasis: string, costCurrency = 'EUR') =>
      ({ ...WIDGET, id, name, itemType, sku, costBasis, costCurrency });
    seed([
      item('d1', 'Alpha', 'service', 'm-5', '100.00'), item('d2', 'Bravo', 'software', 'z-9', '9.00'),
      item('d3', 'Charlie', 'software', 'a-1', '20.00'), item('d4', 'Delta', 'hardware', null, '1.00', 'CAD'),
    ]);
    render(<CatalogItemsTab />);
    const rows = () => screen.getAllByTestId(/^catalog-table-row-/).map((r) => /Alpha|Bravo|Charlie|Delta/.exec(r.textContent ?? '')?.[0]);
    await screen.findByTestId('catalog-table-row-d1');
    expect(rows()).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);
    fireEvent.click(screen.getByTestId(`catalog-table-sort-${key}`));
    if (dir === 'desc') {
      await waitFor(() => expect(catalogCalls().at(-1)).toContain(`sort=${key}&dir=asc`));
      fireEvent.click(screen.getByTestId(`catalog-table-sort-${key}`));
    }
    await waitFor(() => expect(rows()).toEqual(names));
    expect(screen.getByTestId(`catalog-table-sort-${key}`).closest('th')).toHaveAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending');
  });

  it('an older server that refuses the order by cost leaves the list by name, and the header stops offering it', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, opts) => (/sort=(type|sku|cost)&/.test(String(url))
      ? Promise.resolve(jsonResponse({ error: 'Invalid option' }, 400)) : answer(url, opts)));
    window.location.hash = '#sort=cost.desc';
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-l1');
    expect(catalogCalls().at(-1)).toContain('sort=name&dir=asc');
    expect(vi.mocked(showToast)).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
    for (const key of ['type', 'sku', 'cost']) expect(screen.queryByTestId(`catalog-table-sort-${key}`)).toBeNull();
    expect(screen.getByTestId('catalog-table-sort-unitPrice')).toBeInTheDocument();
  });

  it('margin is unknown with the "cost in X" title when the cost currency differs from the partner currency', async () => {
    seed([WIDGET, CAD_COST]);
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-c1');
    await waitFor(() => expect(inRow('w1', 'catalog-margin-w1')).toHaveTextContent('40.0%'));
    const cell = inRow('c1', 'catalog-margin-c1');
    expect(cell).toHaveTextContent('Unknown');
    expect(cell).toHaveAttribute('title', 'Cost in CAD — margin unavailable');
  });

  it('bundle economics report an incomplete price book / unavailable margin instead of partial totals', async () => {
    seed([WIDGET, BUNDLE], { ...ECONOMICS, priceBookComplete: false, totalCost: null, margin: null, marginPct: null, missingPriceComponentIds: ['w1'] });
    const { unmount } = render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-b1');
    fireEvent.click(inRow('b1', 'catalog-bundle-toggle-b1'));
    const econ = await screen.findByTestId('catalog-bundle-economics-b1');
    expect(econ).toHaveTextContent('Incomplete price book');
    expect(econ).not.toHaveTextContent('60.0%');
    unmount();

    seed([WIDGET, BUNDLE], { ...ECONOMICS, marginAvailable: false, totalCost: null, margin: null, marginPct: null });
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-b1');
    fireEvent.click(inRow('b1', 'catalog-bundle-toggle-b1'));
    const econ2 = await screen.findByTestId('catalog-bundle-economics-b1');
    expect(econ2).toHaveTextContent('Margin unavailable');
    expect(econ2).not.toHaveTextContent('60.0%');
  });

  it('bundle margin with an unknown (NULL) component cost reads as unknown, never a number (#9223)', async () => {
    seed([WIDGET, BUNDLE], { ...ECONOMICS, marginAvailable: false, totalCost: null, margin: null, marginPct: null, missingCostComponentIds: ['w1'] });
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-b1');
    fireEvent.click(inRow('b1', 'catalog-bundle-toggle-b1'));
    const econ = await screen.findByTestId('catalog-bundle-economics-b1');
    expect(econ).toHaveTextContent('Margin unknown — 1 component has no cost');
    expect(econ).not.toHaveTextContent('Margin unavailable');
    expect(econ).not.toHaveTextContent('%');
  });

  it('unknown-cost margin: plural count, incomplete price book wins, and an older API payload without the field degrades (#9223)', async () => {
    const open = async () => {
      render(<CatalogItemsTab />);
      await screen.findByTestId('catalog-table-row-b1');
      fireEvent.click(inRow('b1', 'catalog-bundle-toggle-b1'));
      return screen.findByTestId('catalog-bundle-economics-b1');
    };
    const unknown = { ...ECONOMICS, marginAvailable: false, totalCost: null, margin: null, marginPct: null };

    seed([WIDGET, BUNDLE], { ...unknown, missingCostComponentIds: ['w1', 'w2'] });
    expect(await open()).toHaveTextContent('Margin unknown — 2 components have no cost');
    cleanup();

    seed([WIDGET, BUNDLE], { ...unknown, priceBookComplete: false, missingPriceComponentIds: ['w1'], missingCostComponentIds: ['w2'] });
    const incomplete = await open();
    expect(incomplete).toHaveTextContent('Incomplete price book');
    expect(incomplete).not.toHaveTextContent('Margin unknown');
    cleanup();

    const { missingCostComponentIds: _omit, ...legacy } = unknown;
    seed([WIDGET, BUNDLE], legacy);
    expect(await open()).toHaveTextContent('Margin unavailable');
  });

  it('opens the item its name names, also from a link that names a search', async () => {
    window.location.hash = '#q=LAP-9&sort=unitPrice.desc';
    render(<CatalogItemsTab />);
    fireEvent.click(within(await screen.findByTestId('catalog-table-row-l1')).getByTestId('catalog-open-l1'));
    expect(within(await screen.findByTestId('catalog-item-editor')).getByTestId('catalog-form-name')).toHaveValue('Laptop');
    expect(catalogCalls()[0]).toContain('search=LAP-9');
    expect(catalogCalls()[0]).toMatch(/sort=unitPrice&dir=desc/);
    expect(screen.queryByTestId('catalog-table-row-w1')).toBeNull();
  });

  it('a catalog without an item says what to do, and offers it', async () => {
    seed([]);
    render(<CatalogItemsTab />);
    expect(await screen.findByTestId('catalog-items-empty')).toHaveTextContent('Build your catalog');
    fireEvent.click(screen.getByTestId('catalog-empty-add'));
    expect(await screen.findByTestId('catalog-item-editor')).toBeInTheDocument();
  });

  it('keeps an opened bundle open when the list is read again, with its contents read again', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-b1');
    fireEvent.click(inRow('b1', 'catalog-bundle-toggle-b1'));
    await waitFor(() => expect(inRow('b1', 'catalog-bundle-detail-b1')).toHaveTextContent('Widget Service'));
    const reads = () => fetchMock.mock.calls.filter((c) => String(c[0]) === '/catalog/b1').length;
    const before = reads();
    await askArchive();
    await waitFor(() => expect(reads()).toBe(before + 1));
    await waitFor(() => expect(inRow('b1', 'catalog-bundle-detail-b1')).toHaveTextContent('Widget Service'));
  });

  it('a bundle whose contents cannot be read says so and can be tried again', async () => {
    const ok = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, opts) => (String(url) === '/catalog/b1' ? jsonResponse({ error: 'down' }, 500) : ok(url, opts)));
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-b1');
    fireEvent.click(inRow('b1', 'catalog-bundle-toggle-b1'));
    const retry = await screen.findByTestId('catalog-bundle-retry-b1');
    expect(inRow('b1', 'catalog-bundle-detail-b1')).not.toHaveTextContent('no components');
    fetchMock.mockImplementation(ok);
    fireEvent.click(retry);
    await waitFor(() => expect(inRow('b1', 'catalog-bundle-detail-b1')).toHaveTextContent('Widget Service'));
  });

  it('archives an item from the row overflow (kebab) menu — after a confirm step (#1368)', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-l1');
    // Archive is hidden until the kebab is opened.
    expect(screen.queryByTestId('catalog-action-archive-l1')).not.toBeInTheDocument();
    fireEvent.click(inRow('l1', 'catalog-menu-l1'));
    fireEvent.click(await screen.findByTestId('catalog-action-archive-l1'));

    // Archive no longer fires on the menu click — a confirm dialog gates it.
    const confirm = await screen.findByTestId('catalog-archive-confirm');
    expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/catalog/l1/archive')).toBe(false);

    fireEvent.click(confirm);
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) => String(c[0]) === '/catalog/l1/archive' && (c[1] as RequestInit | undefined)?.method === 'POST',
      );
      expect(call).toBeTruthy();
    });
  });

  /** Holds the answer to one changing request until `release`. */
  const hold = (path: string) => {
    const ok = fetchMock.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    fetchMock.mockImplementation(async (url, opts) => {
      if (String(url) !== path) return ok(url, opts);
      await held;
      return jsonResponse({ data: {} });
    });
    return async () => {
      const before = catalogCalls().length;
      await act(async () => { release(); });
      await waitFor(() => expect(catalogCalls()).toHaveLength(before + 1));
      await act(async () => {});
    };
  };
  const askArchive = async () => {
    fireEvent.click(inRow('l1', 'catalog-menu-l1'));
    fireEvent.click(await screen.findByTestId('catalog-action-archive-l1'));
    fireEvent.click(await screen.findByTestId('catalog-archive-confirm'));
  };

  it('keeps the rows of a search that was typed while an item was being archived', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-l1');
    const answer = hold('/catalog/l1/archive');
    await askArchive();
    fireEvent.change(screen.getByTestId('catalog-filter-search'), { target: { value: 'WID-1' } });
    await waitFor(() => expect(screen.queryByTestId('catalog-table-row-l1')).not.toBeInTheDocument());

    await answer();
    expect(catalogCalls().at(-1)).toContain('search=WID-1');
    expect(screen.getByTestId('catalog-table-row-w1')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-table-row-l1')).not.toBeInTheDocument();
  });

  it('keeps the type chosen while an item was being archived', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-l1');
    const answer = hold('/catalog/l1/archive');
    await askArchive();
    fireEvent.click(screen.getByTestId('catalog-filter-quick-service'));
    await waitFor(() => expect(screen.queryByTestId('catalog-table-row-l1')).not.toBeInTheDocument());

    await answer();
    expect(catalogCalls().at(-1)).toContain('itemType=service');
    expect(screen.queryByTestId('catalog-table-row-l1')).not.toBeInTheDocument();
  });

  it('keeps the page chosen while an item was being archived', async () => {
    seed([LAPTOP, ...Array.from({ length: 60 }, (_, i) => ({ ...WIDGET, id: `m${i}`, name: `Widget ${String(i).padStart(3, '0')}` }))]);
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-l1');
    const answer = hold('/catalog/l1/archive');
    await askArchive();
    fireEvent.click(screen.getByTestId('catalog-pager-next'));
    expect(await screen.findByTestId('catalog-table-row-m59')).toBeInTheDocument();

    await answer();
    expect(catalogCalls().at(-1)).toContain('page=2');
    expect(screen.getByTestId('catalog-table-row-m59')).toBeInTheDocument();
  });

  it('keeps the view chosen while an item was being restored', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-l1');
    fireEvent.click(screen.getByTestId('catalog-filter-quick-archived'));
    await screen.findByTestId('catalog-table-row-l1');
    const answer = hold('/catalog/l1');
    fireEvent.click(inRow('l1', 'catalog-menu-l1'));
    fireEvent.click(await screen.findByTestId('catalog-action-restore-l1'));
    fireEvent.click(screen.getByTestId('catalog-filter-quick-archived'));
    await screen.findByTestId('catalog-table-row-l1');

    await answer();
    await waitFor(() => expect(catalogCalls().at(-1)).toContain('isActive=true'));
  });

  it('toasts archive failures in the CURRENT language after a locale switch (stale t / hard-coded copy)', async () => {
    i18n.addResourceBundle('xx', 'settings', {
      catalogItemsTab: { archiveFailedRetry: 'XX archive failed', itemArchived: 'XX archived' },
    }, true, true);
    try {
      render(<CatalogItemsTab />);
      await screen.findByTestId('catalog-table-row-l1');
      await act(async () => { await i18n.changeLanguage('xx'); });
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url, opts) => {
        if (String(url) === '/catalog/l1/archive') return jsonResponse({}, 500);
        return base(url, opts);
      });
      fireEvent.click(inRow('l1', 'catalog-menu-l1'));
      fireEvent.click(await screen.findByTestId('catalog-action-archive-l1'));
      fireEvent.click(await screen.findByTestId('catalog-archive-confirm'));
      await waitFor(() =>
        expect(vi.mocked(showToast)).toHaveBeenCalledWith(
          expect.objectContaining({ message: 'XX archive failed', type: 'error' }),
        ),
      );
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
      i18n.removeResourceBundle('xx', 'settings');
    }
  });

  it('creates a bundle and PUTs components including showOnInvoice', async () => {
    render(<CatalogItemsTab />);
    await screen.findByTestId('catalog-table-row-w1');

    fireEvent.click(screen.getByTestId('catalog-add-item'));
    const drawer = await screen.findByTestId('catalog-item-editor');
    fireEvent.change(within(drawer).getByTestId('catalog-form-name'), { target: { value: 'Bundle X' } });
    // The default price row is in the partner currency (EUR) from the catalog list.
    await within(drawer).findByTestId('catalog-form-price-row-EUR');
    fireEvent.change(within(drawer).getByTestId('catalog-form-price-0'), { target: { value: '500' } });
    fireEvent.click(within(drawer).getByTestId('catalog-form-bundle'));

    // Add one component → Widget, qty 2, show on invoice
    fireEvent.click(within(drawer).getByTestId('catalog-bundle-add'));
    await within(drawer).findByText('Widget Service');
    fireEvent.change(within(drawer).getByTestId('catalog-bundle-item-0'), { target: { value: 'w1' } });
    fireEvent.change(within(drawer).getByTestId('catalog-bundle-qty-0'), { target: { value: '2' } });
    fireEvent.click(within(drawer).getByTestId('catalog-bundle-showoninvoice-0'));

    fireEvent.click(within(drawer).getByTestId('catalog-form-save'));

    await waitFor(() => {
      const put = fetchMock.mock.calls.find(
        (c) => String(c[0]).endsWith('/components') && (c[1] as RequestInit | undefined)?.method === 'PUT',
      );
      expect(put).toBeTruthy();
      expect(String(put![0])).toBe('/catalog/new-1/components');
      expect(JSON.parse((put![1] as RequestInit).body as string)).toEqual({
        components: [{ componentItemId: 'w1', quantity: 2, showOnInvoice: true }],
      });
    });

    // item POST happened before the components PUT
    const post = fetchMock.mock.calls.find((c) => String(c[0]) === '/catalog' && (c[1] as RequestInit | undefined)?.method === 'POST');
    expect(post).toBeTruthy();
    const posted = JSON.parse((post![1] as RequestInit).body as string);
    expect(posted).toMatchObject({ name: 'Bundle X', prices: [{ currencyCode: 'EUR', unitPrice: 500 }], costCurrency: 'EUR', isBundle: true });
    expect(posted).not.toHaveProperty('unitPrice');
  });
});
