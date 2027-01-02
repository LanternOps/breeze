// apps/web/src/components/billing/quotes/DistributorLookup.test.tsx
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectReady, expectWaiting, held } from '@/testUtils/waitingButton';

const ecExpressLookup = vi.fn();
const tdSynnexSftpProducts = vi.fn();
vi.mock('../../../lib/api/distributors', async (orig) => ({
  ...(await orig<typeof import('../../../lib/api/distributors')>()),
  ecExpressLookup: (...a: unknown[]) => ecExpressLookup(...a),
  tdSynnexSftpProducts: (...a: unknown[]) => tdSynnexSftpProducts(...a),
}));


import DistributorLookup from './DistributorLookup';
import type { EcProduct, SftpProduct } from '../../../lib/api/distributors';

const product: EcProduct = {
  source: 'td_synnex_ec_express', synnexSku: 'ABC123', mfgPartNo: 'MFG-1', manufacturer: 'HPE Aruba', status: 'Active',
  name: 'Widget', description: 'A widget', currency: 'USD', cost: 80, msrp: 100, discount: null,
  totalQty: 5, warehouses: [], weight: null, parcelShippable: null, raw: {},
};

// Drizzle numerics arrive as strings — the fixtures mirror that on purpose.
const nightlyRow = (over: Partial<SftpProduct> = {}): SftpProduct => ({
  synnexSku: 'NF001', mfgPartNo: 'LEN-DOCK-1', tdPartNo: 'TD-1', name: 'Lenovo ThinkPad Dock',
  description: null, manufacturer: 'LENOVO', status: 'C', abcCode: 'A', currency: 'USD',
  cost: '210.5000', costWithoutPromo: '225.0000', msrp: '299.9900', mapPrice: null,
  totalQty: 12, warehouses: [{ code: 'DFW', loc: '501', city: 'Fort Worth', state: 'TX', available: 9 },
    { code: 'ATL', loc: '502', city: 'Atlanta', state: 'GA', available: 3 }],
  weight: '3.100', upc: null, unspsc: null, etaDate: null, fileDate: '2026-07-13',
  syncedAt: new Date(Date.now() - 6 * 3600_000).toISOString(),
  ...over,
});

const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });

const alerts = () => screen.getAllByRole('alert').map((el) => el.textContent).join('');
const selectNightly = (blockId = 'b1') =>
  fireEvent.change(screen.getByTestId(`quote-distributor-source-${blockId}`), { target: { value: 'nightly' } });

beforeEach(() => {
  ecExpressLookup.mockReset();
  tdSynnexSftpProducts.mockReset();
  tdSynnexSftpProducts.mockResolvedValue(ok([]));
});

describe('DistributorLookup — the limit of the nightly search', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => nightlyRow({ synnexSku: `NF${i}` }));
  const search = async () => {
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'dock' } });
    await screen.findByTestId('quote-distributor-result-NF0', {}, { timeout: 3000 });
  };

  it('says that there are more products than it shows', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok(rows(26)));
    await search();
    expect(screen.getAllByTestId(/^quote-distributor-result-/)).toHaveLength(25);
    expect(screen.getByTestId('quote-distributor-limit-b1')).toHaveTextContent('Showing the first 25 products.');
    // One more than it shows, or it could never know.
    expect(tdSynnexSftpProducts).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 26 }));
  });

  it('says nothing when the whole answer is shown', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok(rows(25)));
    await search();
    expect(screen.getAllByTestId(/^quote-distributor-result-/)).toHaveLength(25);
    expect(screen.queryByTestId('quote-distributor-limit-b1')).not.toBeInTheDocument();
  });
});

describe('DistributorLookup — EC Express (exact lookup)', () => {
  it('searches and lists results with a prefilled price', async () => {
    ecExpressLookup.mockResolvedValue(ok([product]));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByTestId('quote-distributor-search-btn-b1'));
    await waitFor(() => screen.getByTestId('quote-distributor-result-ABC123'));
    expect((screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value).toBe('100.00');
    // Manufacturer now comes from the top-level EC product field (a live lookup
    // has no nightly `row`, so this couldn't render before the field existed).
    expect(screen.getByTestId('quote-distributor-result-ABC123').textContent).toContain('HPE Aruba');
    // The default source must stay EC Express — the live lookup is not debounced.
    expect(tdSynnexSftpProducts).not.toHaveBeenCalled();
  });

  it('starts from the cost plus the default markup, also when the markup arrives late, and keeps a typed price', async () => {
    ecExpressLookup.mockResolvedValue(ok([product, { ...product, synnexSku: 'NOCOST', cost: null }]));
    const view = (pct: number | null) =>
      <DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={pct} onImportAdd={vi.fn()} />;
    const { rerender } = render(view(null));
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByTestId('quote-distributor-search-btn-b1'));
    await waitFor(() => screen.getByTestId('quote-distributor-result-ABC123'));
    const price = () => (screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value;
    expect(price()).toBe('100.00');
    rerender(view(50));
    expect(price()).toBe('120.00'); // cost 80 + 50 %
    // Without a cost there is nothing to mark up: the list price stays.
    expect((screen.getByTestId('quote-distributor-price-NOCOST') as HTMLInputElement).value).toBe('100.00');
    fireEvent.change(screen.getByTestId('quote-distributor-price-ABC123'), { target: { value: '99' } });
    rerender(view(60));
    expect(price()).toBe('99');
  });

  it('uses a markup that was read while the search was running', async () => {
    let answer: (r: Response) => void = () => {};
    ecExpressLookup.mockReturnValue(new Promise<Response>((resolve) => { answer = resolve; }));
    const view = (pct: number | null) =>
      <DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={pct} onImportAdd={vi.fn()} />;
    const { rerender } = render(view(null));
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByTestId('quote-distributor-search-btn-b1'));
    rerender(view(50));
    answer(ok([product]));
    await waitFor(() => screen.getByTestId('quote-distributor-result-ABC123'));
    expect((screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value).toBe('120.00');
    expect(ecExpressLookup).toHaveBeenCalledTimes(1);
  });

  it('calls onImportAdd with the (possibly edited) price', async () => {
    ecExpressLookup.mockResolvedValue(ok([product]));
    const onImportAdd = vi.fn();
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={onImportAdd} />);
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByTestId('quote-distributor-search-btn-b1'));
    await waitFor(() => screen.getByTestId('quote-distributor-result-ABC123'));
    fireEvent.change(screen.getByTestId('quote-distributor-price-ABC123'), { target: { value: '120' } });
    fireEvent.click(screen.getByTestId('quote-distributor-add-ABC123'));
    expect(onImportAdd).toHaveBeenCalledWith(product, 120);
  });

  it('shows an inline error when lookup fails', async () => {
    ecExpressLookup.mockResolvedValue(new Response('{"error":"nope"}', { status: 500 }));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByTestId('quote-distributor-search-btn-b1'));
    await waitFor(() => screen.getByTestId('quote-distributor-error-b1'));
  });

  it('says what is wrong with a price the server would refuse, and never rounds it', async () => {
    ecExpressLookup.mockResolvedValue(ok([product]));
    const onImportAdd = vi.fn();
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={onImportAdd} />);
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByTestId('quote-distributor-search-btn-b1'));
    const price = await screen.findByTestId('quote-distributor-price-ABC123');
    for (const [typed, message] of [['10.005', 'Use at most 2 decimals.'], ['-4', 'Enter a unit price of 0 or more.']] as const) {
      fireEvent.change(price, { target: { value: typed } });
      expect(price.getAttribute('aria-invalid')).toBe('true');
      expect(alerts()).toBe(message);
      fireEvent.click(screen.getByTestId('quote-distributor-add-ABC123'));
      expect(onImportAdd).not.toHaveBeenCalled();
    }
    fireEvent.change(price, { target: { value: '10.05' } });
    expect(alerts()).toBe('');
    fireEvent.click(screen.getByTestId('quote-distributor-add-ABC123'));
    expect(onImportAdd).toHaveBeenCalledWith(expect.anything(), 10.05);
  });

  it('disables Import & add and ignores clicks for an invalid price', async () => {
    ecExpressLookup.mockResolvedValue(ok([product]));
    const onImportAdd = vi.fn();
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={onImportAdd} />);
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByTestId('quote-distributor-search-btn-b1'));
    await waitFor(() => screen.getByTestId('quote-distributor-add-ABC123'));
    for (const bad of ['', '-5']) {
      fireEvent.change(screen.getByTestId('quote-distributor-price-ABC123'), { target: { value: bad } });
      expect((screen.getByTestId('quote-distributor-add-ABC123') as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(screen.getByTestId('quote-distributor-add-ABC123'));
    }
    expect(onImportAdd).not.toHaveBeenCalled();
  });
});

describe('DistributorLookup — nightly catalog (keyword search)', () => {
  it('debounced keyword search hits the nightly endpoint, not EC Express', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok([nightlyRow()]));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'lenovo dock' } });
    await waitFor(() => screen.getByTestId('quote-distributor-result-NF001'));
    expect(tdSynnexSftpProducts).toHaveBeenCalledWith(
      expect.objectContaining({ q: 'lenovo dock', inStockOnly: false }),
    );
    expect(ecExpressLookup).not.toHaveBeenCalled();
    // Sell price seeds from MSRP even though the API sends numerics as strings.
    expect((screen.getByTestId('quote-distributor-price-NF001') as HTMLInputElement).value).toBe('299.99');
  });

  it('requires >= 3 characters before firing', async () => {
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'le' } });
    await new Promise((r) => setTimeout(r, 400));
    expect(tdSynnexSftpProducts).not.toHaveBeenCalled();
    expect((screen.getByTestId('quote-distributor-search-btn-b1') as HTMLButtonElement).disabled).toBe(true);
  });

  it('debounces bursts of keystrokes into a single request', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok([nightlyRow()]));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    selectNightly();
    const input = screen.getByTestId('quote-distributor-search-b1');
    for (const value of ['len', 'leno', 'lenov', 'lenovo']) {
      fireEvent.change(input, { target: { value } });
    }
    await waitFor(() => screen.getByTestId('quote-distributor-result-NF001'));
    expect(tdSynnexSftpProducts).toHaveBeenCalledTimes(1);
    expect(tdSynnexSftpProducts).toHaveBeenCalledWith(expect.objectContaining({ q: 'lenovo' }));
  });

  it('badges an end-of-life SKU (abcCode C) and a to-be-discontinued SKU (abcCode T)', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok([
      nightlyRow({ synnexSku: 'EOL001', abcCode: 'C' }),
      nightlyRow({ synnexSku: 'TBD001', abcCode: 'T' }),
      nightlyRow({ synnexSku: 'OK001', abcCode: 'A' }),
    ]));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'dock' } });
    await waitFor(() => screen.getByTestId('quote-distributor-result-EOL001'));
    expect(screen.getByTestId('quote-distributor-eol-EOL001').textContent).toBe('End of life');
    expect(screen.getByTestId('quote-distributor-eol-TBD001').textContent).toBe('To be discontinued');
    expect(screen.queryByTestId('quote-distributor-eol-OK001')).toBeNull();
  });

  it('badges out-of-stock rows and shows the freshness marker + warehouses', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok([
      nightlyRow({ synnexSku: 'ZERO1', totalQty: 0, warehouses: [] }),
      nightlyRow({ synnexSku: 'NF001' }),
    ]));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'dock' } });
    await waitFor(() => screen.getByTestId('quote-distributor-result-ZERO1'));
    expect(screen.getByTestId('quote-distributor-oos-ZERO1')).toBeTruthy();
    expect(screen.queryByTestId('quote-distributor-oos-NF001')).toBeNull();
    // Nightly snapshot, not live: every row says how stale it is.
    expect(screen.getByTestId('quote-distributor-freshness-NF001').textContent).toBe('synced 6h ago');
    expect(screen.getByTestId('quote-distributor-warehouses-NF001').textContent).toContain('DFW 9');
  });

  it('in-stock-only toggle re-queries with inStockOnly', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok([nightlyRow()]));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'dock' } });
    await waitFor(() => screen.getByTestId('quote-distributor-result-NF001'));
    fireEvent.click(screen.getByTestId('quote-distributor-instock-b1'));
    await waitFor(() => expect(tdSynnexSftpProducts).toHaveBeenLastCalledWith(
      expect.objectContaining({ q: 'dock', inStockOnly: true }),
    ));
  });

  it('imports a nightly row as an EC-shaped product with numeric cost/msrp', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok([nightlyRow()]));
    const onImportAdd = vi.fn();
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={onImportAdd} />);
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'dock' } });
    await waitFor(() => screen.getByTestId('quote-distributor-add-NF001'));
    fireEvent.click(screen.getByTestId('quote-distributor-add-NF001'));
    expect(onImportAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        // Provenance must survive the shape adaptation. A catalog item built
        // from a nightly snapshot must NOT read back as a live EC Express
        // lookup — that field is what you check when a price looks stale.
        source: 'td_synnex_price_file',
        synnexSku: 'NF001',
        name: 'Lenovo ThinkPad Dock',
        manufacturer: 'LENOVO',
        cost: 210.5,
        msrp: 299.99,
        totalQty: 12,
      }),
      299.99,
    );
  });

  it('surfaces an empty result set instead of a silent no-op', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok([]));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'zzzz' } });
    await waitFor(() => screen.getByTestId('quote-distributor-empty-b1'));
  });

  it('shows an inline error when the nightly search fails', async () => {
    tdSynnexSftpProducts.mockResolvedValue(new Response('{"error":"boom"}', { status: 500 }));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'dock' } });
    await waitFor(() => expect(screen.getByTestId('quote-distributor-error-b1').textContent).toBe('boom'));
  });

  it('clears results when switching back to EC Express', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok([nightlyRow()]));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'dock' } });
    await waitFor(() => screen.getByTestId('quote-distributor-result-NF001'));
    fireEvent.change(screen.getByTestId('quote-distributor-source-b1'), { target: { value: 'ec_express' } });
    expect(screen.queryByTestId('quote-distributor-result-NF001')).toBeNull();
  });
});

describe('DistributorLookup — quote currency gate (multi-currency wave 3, review #3)', () => {
  const lookup = async (p: EcProduct, quoteCurrency = 'USD') => {
    ecExpressLookup.mockResolvedValue(ok([p]));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode={quoteCurrency} defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByTestId('quote-distributor-search-btn-b1'));
    await waitFor(() => screen.getByTestId('quote-distributor-result-ABC123'));
  };

  it('prefills the sell price and shows the margin in the quote currency when the feed currency matches', async () => {
    await lookup({ ...product, currency: 'usd' });
    expect((screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value).toBe('100.00');
    const margin = await screen.findByTestId('quote-distributor-margin-ABC123');
    expect(margin.textContent).toContain('Profit USD 20.00');
    expect(screen.queryByTestId('quote-distributor-currency-note-ABC123')).toBeNull();
  });

  it('never copies a foreign-currency MSRP into the sell field: blank price + note, no margin', async () => {
    await lookup({ ...product, currency: 'USD' }, 'EUR');
    expect((screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value).toBe('');
    const note = screen.getByTestId('quote-distributor-currency-note-ABC123');
    expect(note.textContent).toContain('USD');
    expect(note.textContent).toContain('EUR');
    expect(screen.queryByTestId('quote-distributor-margin-ABC123')).toBeNull();
    expect((screen.getByTestId('quote-distributor-add-ABC123') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('quote-distributor-price-ABC123'), { target: { value: '95.00' } });
    expect((screen.getByTestId('quote-distributor-add-ABC123') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId('quote-distributor-margin-ABC123')).toBeNull();
  });

  it('nightly rows are gated the same way (feed currency vs quote currency)', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok([nightlyRow()]));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="EUR" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'lenovo dock' } });
    await waitFor(() => screen.getByTestId('quote-distributor-result-NF001'));
    expect((screen.getByTestId('quote-distributor-price-NF001') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('quote-distributor-currency-note-NF001')).toBeTruthy();
  });

  it('treats a feed with no currency as unknown: blank price + note, no margin', async () => {
    await lookup({ ...product, currency: null });
    expect((screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('quote-distributor-currency-note-ABC123').textContent).toContain('USD');
    expect(screen.queryByTestId('quote-distributor-margin-ABC123')).toBeNull();
  });
});

// #3775 review #4: the quote-currency gate ran only at SEARCH time — `prices`
// was seeded in applyResults and never recomputed, while sameCurrency and the
// note recompute every render. Changing the quote currency with results on
// screen left a foreign-currency number in the field, which Import & add then
// stamped with the NEW currency — the exact bug this PR set out to fix.
describe('DistributorLookup — quote currency changes with results on screen (#3775 review #4)', () => {
  const searchUsdProduct = async (currencyCode: string) => {
    ecExpressLookup.mockResolvedValue(ok([product])); // feed row priced in USD
    const view = render(<DistributorLookup blockId="b1" busy={false} currencyCode={currencyCode} defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByTestId('quote-distributor-search-btn-b1'));
    await waitFor(() => screen.getByTestId('quote-distributor-result-ABC123'));
    return view;
  };

  it('clears the stale prefill when the quote currency moves away from the feed currency', async () => {
    const { rerender } = await searchUsdProduct('USD');
    expect((screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value).toBe('100.00');

    rerender(<DistributorLookup blockId="b1" busy={false} currencyCode="EUR" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    await waitFor(() =>
      expect((screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value).toBe(''));
    // The gate's own note agrees with the (now empty) field.
    expect(screen.getByTestId('quote-distributor-currency-note-ABC123')).toBeInTheDocument();
  });

  it('re-seeds the prefill when the quote currency comes back to the feed currency', async () => {
    const { rerender } = await searchUsdProduct('EUR');
    expect((screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value).toBe('');

    rerender(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    await waitFor(() =>
      expect((screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value).toBe('100.00'));
  });

  it('never hands Import & add a foreign-currency number after a currency switch', async () => {
    const onImportAdd = vi.fn();
    ecExpressLookup.mockResolvedValue(ok([product]));
    const { rerender } = render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={onImportAdd} />);
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByTestId('quote-distributor-search-btn-b1'));
    await waitFor(() => screen.getByTestId('quote-distributor-result-ABC123'));

    rerender(<DistributorLookup blockId="b1" busy={false} currencyCode="EUR" defaultMarkupPct={null} onImportAdd={onImportAdd} />);
    await waitFor(() =>
      expect((screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value).toBe(''));
    // Empty price → Add is blocked, so the USD 100.00 can never be stamped EUR.
    expect((screen.getByTestId('quote-distributor-add-ABC123') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('quote-distributor-add-ABC123'));
    expect(onImportAdd).not.toHaveBeenCalled();
  });

  it('leaves a hand-typed price alone while the currency is unchanged', async () => {
    const { rerender } = await searchUsdProduct('USD');
    fireEvent.change(screen.getByTestId('quote-distributor-price-ABC123'), { target: { value: '133.00' } });
    rerender(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    expect((screen.getByTestId('quote-distributor-price-ABC123') as HTMLInputElement).value).toBe('133.00');
  });
});

describe('DistributorLookup: the outcome is read out', () => {
  const regions = () => ({ status: screen.getByRole('status'), alert: screen.getAllByRole('alert')[0] });
  const open = async (busy = false, onImportAdd = vi.fn()) => {
    const user = userEvent.setup();
    const view = render(<DistributorLookup blockId="b1" busy={busy} currencyCode="USD" defaultMarkupPct={null} onImportAdd={onImportAdd} />);
    await user.type(screen.getByRole('textbox', { name: 'SYNNEX SKU or mfg part #' }), 'ABC123');
    return { user, view, onImportAdd };
  };

  it('says how many were found, nothing, and a failure, in regions that were there before', async () => {
    ecExpressLookup.mockResolvedValueOnce(ok([product]));
    const { user } = await open();
    const { status, alert } = regions();
    expect(status).toBeEmptyDOMElement();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(status).toHaveTextContent('1 product found'));
    const answer = held<Response>();
    ecExpressLookup.mockReturnValueOnce(answer.promise);
    await user.keyboard('{Enter}');
    // Gone in between, so that the same number is said again.
    expect(status).toBeEmptyDOMElement();
    await act(async () => { answer.answer(ok([product])); });
    await waitFor(() => expect(status).toHaveTextContent('1 product found'));
    ecExpressLookup.mockResolvedValueOnce(ok([]));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(status).toHaveTextContent('No matching products.'));
    ecExpressLookup.mockResolvedValueOnce(new Response('{}', { status: 500 }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(alert).not.toBeEmptyDOMElement());
    expect(alert).toContainElement(screen.getByTestId('quote-distributor-error-b1'));
    expect(status).toBeEmptyDOMElement();
  });

  it('says the limit in the same region, once', async () => {
    tdSynnexSftpProducts.mockResolvedValue(ok(Array.from({ length: 26 }, (_, i) => nightlyRow({ synnexSku: `NF${i}` }))));
    render(<DistributorLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    const { status } = regions();
    selectNightly();
    fireEvent.change(screen.getByTestId('quote-distributor-search-b1'), { target: { value: 'dock' } });
    await waitFor(() => expect(status).toHaveTextContent(/^Showing the first 25 products\./), { timeout: 3000 });
  });

  it('keeps the focus on "Search" while it runs and counts one press', async () => {
    const answer = held<Response>();
    ecExpressLookup.mockReturnValue(answer.promise);
    const { user } = await open();
    await user.tab();
    const button = screen.getByTestId('quote-distributor-search-btn-b1');
    await user.keyboard('{Enter}');
    expectWaiting(button);
    await user.keyboard('{Enter}');
    await act(async () => { answer.answer(ok([product])); });
    await waitFor(() => expectReady(button));
    expect(button).toHaveFocus();
    expect(ecExpressLookup).toHaveBeenCalledTimes(1);
  });

  it('names the price and "Import & add" after the product, and keeps the focus while it adds', async () => {
    ecExpressLookup.mockResolvedValue(ok([product]));
    const { user, view, onImportAdd } = await open();
    await user.keyboard('{Enter}');
    const add = await screen.findByRole('button', { name: 'Import & add: Widget' });
    const price = screen.getByRole('spinbutton', { name: 'Sell price: Widget' });
    await user.clear(price);
    await user.type(price, '1.005');
    expect(price).toHaveAccessibleDescription('Use at most 2 decimals.');
    await user.clear(price);
    await user.type(price, '5');
    act(() => add.focus());
    await user.keyboard('{Enter}');
    view.rerender(<DistributorLookup blockId="b1" busy currencyCode="USD" defaultMarkupPct={null} onImportAdd={onImportAdd} />);
    expectWaiting(add);
    await user.keyboard('{Enter}');
    expect(onImportAdd).toHaveBeenCalledTimes(1);
  });
});
