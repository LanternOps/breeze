import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const pax8Search = vi.fn();
const pax8Pricing = vi.fn();
vi.mock('../../../lib/api/distributors', () => ({
  pax8Search: (...a: unknown[]) => pax8Search(...a),
  pax8Pricing: (...a: unknown[]) => pax8Pricing(...a),
}));

import Pax8ProductLookup from './Pax8ProductLookup';

const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });

beforeEach(() => {
  pax8Search.mockReset(); pax8Pricing.mockReset();
  pax8Search.mockResolvedValue(ok([{ pax8ProductId: 'p1', name: 'Microsoft 365 Business Premium', vendorName: 'Microsoft', vendorSku: 'CFQ7', shortDescription: null, raw: {} }]));
  pax8Pricing.mockResolvedValue(ok([{ commitmentTerm: 'Annual', billingTerm: 'Monthly', partnerBuyRate: '18.50', suggestedRetailPrice: '22.00', currencyCode: 'USD' }]));
});

describe('Pax8ProductLookup', () => {
  it('searches, loads pricing, defaults the sell price to list, and emits on import', async () => {
    const onImportAdd = vi.fn();
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={onImportAdd} />);
    fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'micro' } });
    fireEvent.click(screen.getByTestId('pax8-product-search-btn-b1'));
    await waitFor(() => screen.getByTestId('pax8-product-result-p1'));
    // term dropdown populated from pricing
    await waitFor(() => screen.getByTestId('pax8-product-term-p1'));
    const price = screen.getByTestId('pax8-product-price-p1') as HTMLInputElement;
    expect(price.value).toBe('22.00'); // defaults to suggested retail
    fireEvent.click(screen.getByTestId('pax8-product-add-p1'));
    expect(onImportAdd).toHaveBeenCalledTimes(1);
    const [product, term, sell] = onImportAdd.mock.calls[0];
    expect(product.pax8ProductId).toBe('p1');
    expect(term.partnerBuyRate).toBe('18.50');
    expect(sell).toBe(22);
  });

  it.each([[21, true], [20, false]])('with %i matches says that there are more: %s', async (matches, more) => {
    pax8Search.mockResolvedValue(ok(Array.from({ length: matches }, (_, i) => ({ pax8ProductId: `p${i}`, name: `Product ${i}`, vendorName: null, vendorSku: null, shortDescription: null, raw: {} }))));
    pax8Pricing.mockImplementation(async () => ok([]));
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'micro' } });
    fireEvent.click(screen.getByTestId('pax8-product-search-btn-b1'));
    await screen.findByTestId('pax8-product-result-p0');
    expect(screen.getAllByTestId(/^pax8-product-result-/)).toHaveLength(20);
    expect(pax8Search).toHaveBeenLastCalledWith('micro', undefined, 21);
    // The product that is not shown costs no price lookup.
    expect(pax8Pricing).toHaveBeenCalledTimes(20);
    if (more) expect(screen.getByTestId('pax8-product-limit-b1')).toHaveTextContent('Showing the first 20 products.');
    else expect(screen.queryByTestId('pax8-product-limit-b1')).not.toBeInTheDocument();
  });

  it('starts from the buy rate plus the default markup', async () => {
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={10} onImportAdd={() => {}} />);
    fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'micro' } });
    fireEvent.click(screen.getByTestId('pax8-product-search-btn-b1'));
    const price = (await screen.findByTestId('pax8-product-price-p1')) as HTMLInputElement;
    await waitFor(() => expect(price.value).toBe('20.35')); // 18.50 + 10 %
  });

  it.each([
    ['a cost of 0 starts from the list price', 'USD', '0.00', '22.00', '22.00'],
    ['the start price has the minor unit of the currency', 'JPY', '1333.00', '1500.00', '1466.00'],
  ])('%s', async (_name, currency, partnerBuyRate, suggestedRetailPrice, expected) => {
    pax8Pricing.mockResolvedValueOnce(ok([{ commitmentTerm: 'Monthly', billingTerm: 'Monthly', partnerBuyRate, suggestedRetailPrice, currencyCode: currency }]));
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode={currency} defaultMarkupPct={10} onImportAdd={() => {}} />);
    fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'micro' } });
    fireEvent.click(screen.getByTestId('pax8-product-search-btn-b1'));
    const price = (await screen.findByTestId('pax8-product-price-p1')) as HTMLInputElement;
    await waitFor(() => expect(price.value).toBe(expected));
  });

  it('term switch re-defaults sell price', async () => {
    pax8Pricing.mockResolvedValue(ok([
      { commitmentTerm: 'Annual', billingTerm: 'Monthly', partnerBuyRate: '18.50', suggestedRetailPrice: '22.00', currencyCode: 'USD' },
      { commitmentTerm: 'Monthly', billingTerm: 'Monthly', partnerBuyRate: '20.00', suggestedRetailPrice: '30.00', currencyCode: 'USD' },
    ]));
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={() => {}} />);
    fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'micro' } });
    fireEvent.click(screen.getByTestId('pax8-product-search-btn-b1'));
    await waitFor(() => screen.getByTestId('pax8-product-result-p1'));
    const select = screen.getByTestId('pax8-product-term-p1') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: '1' } });
    const price = screen.getByTestId('pax8-product-price-p1') as HTMLInputElement;
    expect(price.value).toBe('30.00');
  });

  it('pricing failure keeps the product visible', async () => {
    pax8Pricing.mockRejectedValue(new Error('boom'));
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={() => {}} />);
    fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'micro' } });
    fireEvent.click(screen.getByTestId('pax8-product-search-btn-b1'));
    await waitFor(() => screen.getByTestId('pax8-product-result-p1'));
    expect(screen.queryByTestId('pax8-product-error-b1')).not.toBeInTheDocument();
  });

  const lookUp = () => {
    fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'micro' } });
    fireEvent.click(screen.getByTestId('pax8-product-search-btn-b1'));
  };

  it.each([
    ['a refusal', () => pax8Pricing.mockResolvedValue(new Response('{}', { status: 502 }))],
    ['a lost connection', () => pax8Pricing.mockRejectedValue(new Error('boom'))],
    ['an answer without a list', () => pax8Pricing.mockResolvedValue(new Response('{}', { status: 200 }))],
  ])('says that the prices of a product could not be read after %s, and reads them again on Retry', async (_name, fail) => {
    fail();
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={() => {}} />);
    lookUp();
    const error = await screen.findByTestId('pax8-product-pricing-error-p1');
    expect(error).toHaveTextContent('could not be read');
    pax8Pricing.mockResolvedValue(ok([{ commitmentTerm: 'Annual', billingTerm: 'Monthly', partnerBuyRate: '18.50', suggestedRetailPrice: '22.00', currencyCode: 'USD' }]));
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('pax8-product-price-p1')).toHaveValue(22));
    expect(screen.queryByTestId('pax8-product-pricing-error-p1')).toBeNull();
  });

  it('a new search reads the prices again after a failure', async () => {
    pax8Pricing.mockRejectedValueOnce(new Error('boom'));
    // One Response body can be read once only: a fresh one per search.
    pax8Search.mockImplementation(async () => ok([{ pax8ProductId: 'p1', name: 'Microsoft 365', vendorName: null, vendorSku: null, shortDescription: null, raw: {} }]));
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={() => {}} />);
    lookUp();
    await screen.findByTestId('pax8-product-pricing-error-p1');
    await waitFor(() => expect(screen.getByTestId('pax8-product-search-btn-b1')).toBeEnabled());
    lookUp();
    await screen.findByTestId('pax8-product-term-p1');
  });

  it('says that a search has no match, and only after it was answered', async () => {
    pax8Search.mockResolvedValue(ok([]));
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={() => {}} />);
    expect(screen.queryByTestId('pax8-product-no-results-b1')).toBeNull();
    lookUp();
    expect(await screen.findByTestId('pax8-product-no-results-b1')).toHaveTextContent('No matching products.');
    // The text answers the search that ran, not the one being typed.
    fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'other' } });
    expect(screen.queryByTestId('pax8-product-no-results-b1')).toBeNull();
  });

  it('does not put the answer to one query under another', async () => {
    let answer: (r: Response) => void = () => {};
    pax8Search.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={() => {}} />);
    lookUp();
    fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'other' } });
    answer(ok([]));
    await waitFor(() => expect(screen.getByTestId('pax8-product-search-btn-b1')).toBeEnabled());
    expect(screen.queryByTestId('pax8-product-no-results-b1')).toBeNull();
  });

  it('says that a product has no prices', async () => {
    pax8Pricing.mockResolvedValue(ok([]));
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={() => {}} />);
    lookUp();
    expect(await screen.findByTestId('pax8-product-no-prices-p1')).toHaveTextContent('no prices');
    expect(screen.queryByTestId('pax8-product-pricing-error-p1')).toBeNull();
  });

  it('sends one read for two clicks on Retry', async () => {
    pax8Pricing.mockRejectedValueOnce(new Error('boom'));
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={() => {}} />);
    lookUp();
    const retry = within(await screen.findByTestId('pax8-product-pricing-error-p1')).getByRole('button', { name: 'Retry' });
    const before = pax8Pricing.mock.calls.length;
    pax8Pricing.mockImplementation(() => new Promise<Response>(() => {}));
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    expect(pax8Pricing.mock.calls.length).toBe(before + 1);
  });

  it('does not call a failed search a search without a match', async () => {
    pax8Search.mockResolvedValue(new Response('{}', { status: 200 }));
    render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={() => {}} />);
    lookUp();
    expect(await screen.findByTestId('pax8-product-error-b1')).toBeInTheDocument();
    expect(screen.queryByTestId('pax8-product-no-results-b1')).toBeNull();
  });

  describe('quote currency gate (multi-currency wave 3, review #3)', () => {
    const search = async (currencyCode: string | null, quoteCurrency = 'USD') => {
      pax8Pricing.mockResolvedValue(ok([{ commitmentTerm: 'Annual', billingTerm: 'Monthly', partnerBuyRate: '18.50', suggestedRetailPrice: '22.00', currencyCode }]));
      render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode={quoteCurrency} defaultMarkupPct={null} onImportAdd={vi.fn()} />);
      fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'micro' } });
      fireEvent.click(screen.getByTestId('pax8-product-search-btn-b1'));
      await waitFor(() => screen.getByTestId('pax8-product-term-p1'));
    };

    it('prefills the sell price and shows the margin in the quote currency when the feed currency matches', async () => {
      await search('usd');
      expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe('22.00');
      const margin = await screen.findByTestId('pax8-product-margin-p1');
      expect(margin.textContent).toContain('Profit USD 3.50');
      expect(screen.queryByTestId('pax8-product-currency-note-p1')).toBeNull();
    });

    it('says what is wrong with a price the server would refuse, and never rounds it', async () => {
      await search('USD');
      const price = screen.getByTestId('pax8-product-price-p1');
      for (const [typed, message] of [['10.005', 'Use at most 2 decimals.'], ['-4', 'Enter a unit price of 0 or more.']] as const) {
        fireEvent.change(price, { target: { value: typed } });
        expect(price.getAttribute('aria-invalid')).toBe('true');
        expect(screen.getByRole('alert').textContent).toBe(message);
        expect((screen.getByTestId('pax8-product-add-p1') as HTMLButtonElement).disabled).toBe(true);
      }
    });

    it('never copies a foreign-currency feed price into the sell field: blank price + note, no margin', async () => {
      await search('USD', 'EUR');
      expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe('');
      const note = screen.getByTestId('pax8-product-currency-note-p1');
      expect(note.textContent).toContain('USD');
      expect(note.textContent).toContain('EUR');
      expect(screen.queryByTestId('pax8-product-margin-p1')).toBeNull();
      // Add stays disabled until a EUR price is typed; the typed value is emitted as-is.
      expect((screen.getByTestId('pax8-product-add-p1') as HTMLButtonElement).disabled).toBe(true);
      fireEvent.change(screen.getByTestId('pax8-product-price-p1'), { target: { value: '19.00' } });
      expect((screen.getByTestId('pax8-product-add-p1') as HTMLButtonElement).disabled).toBe(false);
      // Margin still hidden: the cost is USD, the price is EUR.
      expect(screen.queryByTestId('pax8-product-margin-p1')).toBeNull();
    });

    it('term switch onto a foreign-currency term clears the prefilled price', async () => {
      pax8Pricing.mockResolvedValue(ok([
        { commitmentTerm: 'Annual', billingTerm: 'Monthly', partnerBuyRate: '18.50', suggestedRetailPrice: '22.00', currencyCode: 'EUR' },
        { commitmentTerm: 'Annual', billingTerm: 'Annual', partnerBuyRate: '200.00', suggestedRetailPrice: '240.00', currencyCode: 'USD' },
      ]));
      render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="EUR" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
      fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'micro' } });
      fireEvent.click(screen.getByTestId('pax8-product-search-btn-b1'));
      await waitFor(() => screen.getByTestId('pax8-product-term-p1'));
      expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe('22.00');
      fireEvent.change(screen.getByTestId('pax8-product-term-p1'), { target: { value: '1' } });
      expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe('');
      expect(screen.getByTestId('pax8-product-currency-note-p1').textContent).toContain('USD');
    });

    it('treats a term with no currency as unknown: blank price + note, no margin', async () => {
      await search(null);
      expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe('');
      expect(screen.getByTestId('pax8-product-currency-note-p1').textContent).toContain('USD');
      expect(screen.queryByTestId('pax8-product-margin-p1')).toBeNull();
    });
  });
});

// #3775 review #4: same shape as DistributorLookup — `prices` was seeded only
// when pricing loaded or a term was picked, never when the QUOTE currency
// changed under results already on screen, while the note/margin gate
// recomputed every render.
describe('Pax8ProductLookup — quote currency changes with results on screen (#3775 review #4)', () => {
  const searchUsdTerm = async (currencyCode: string) => {
    pax8Pricing.mockResolvedValue(ok([{ commitmentTerm: 'Annual', billingTerm: 'Monthly', partnerBuyRate: '18.50', suggestedRetailPrice: '22.00', currencyCode: 'USD' }]));
    const view = render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode={currencyCode} defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'micro' } });
    fireEvent.click(screen.getByTestId('pax8-product-search-btn-b1'));
    await waitFor(() => screen.getByTestId('pax8-product-term-p1'));
    return view;
  };

  it('clears the stale prefill when the quote currency moves away from the term currency', async () => {
    const { rerender } = await searchUsdTerm('USD');
    expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe('22.00');

    rerender(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="EUR" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    await waitFor(() =>
      expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe(''));
    expect(screen.getByTestId('pax8-product-currency-note-p1')).toBeInTheDocument();
    expect((screen.getByTestId('pax8-product-add-p1') as HTMLButtonElement).disabled).toBe(true);
  });

  it('re-seeds the prefill when the quote currency comes back to the term currency', async () => {
    const { rerender } = await searchUsdTerm('EUR');
    expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe('');

    rerender(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    await waitFor(() =>
      expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe('22.00'));
  });

  it('re-derives against the SELECTED term, not the first one', async () => {
    pax8Pricing.mockResolvedValue(ok([
      { commitmentTerm: 'Annual', billingTerm: 'Monthly', partnerBuyRate: '18.50', suggestedRetailPrice: '22.00', currencyCode: 'USD' },
      { commitmentTerm: 'Annual', billingTerm: 'Annual', partnerBuyRate: '200.00', suggestedRetailPrice: '240.00', currencyCode: 'EUR' },
    ]));
    const { rerender } = render(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    fireEvent.change(screen.getByTestId('pax8-product-search-b1'), { target: { value: 'micro' } });
    fireEvent.click(screen.getByTestId('pax8-product-search-btn-b1'));
    await waitFor(() => screen.getByTestId('pax8-product-term-p1'));
    // Pick the EUR term while the quote is USD → blank.
    fireEvent.change(screen.getByTestId('pax8-product-term-p1'), { target: { value: '1' } });
    expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe('');

    // Quote moves to EUR → the SELECTED (EUR) term now matches and seeds 240.00.
    rerender(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="EUR" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    await waitFor(() =>
      expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe('240.00'));
  });

  it('leaves a hand-typed price alone while the currency is unchanged', async () => {
    const { rerender } = await searchUsdTerm('USD');
    fireEvent.change(screen.getByTestId('pax8-product-price-p1'), { target: { value: '19.00' } });
    rerender(<Pax8ProductLookup blockId="b1" busy={false} currencyCode="USD" defaultMarkupPct={null} onImportAdd={vi.fn()} />);
    expect((screen.getByTestId('pax8-product-price-p1') as HTMLInputElement).value).toBe('19.00');
  });
});
