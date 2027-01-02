// Money correctness in the editable unit-price / internal-cost / ghost-price
// inputs: formatted (currency, thousands-separated) while blurred — matching
// the adjacent read-only Total/summary cells — raw editable decimal while
// focused, commit + reformat on blur, sanitized keystrokes (no NaN commits),
// and ch-based width so long values are never clipped.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteEditor from './QuoteEditor';
import { filterMoneyChars, moneyError } from './QuoteLineRows';
import type { QuoteDetail as QuoteDetailData } from './quoteTypes';
import { updateLine } from '../../../lib/api/quotes';
import { LOCALE_STORAGE_KEY } from '../../../lib/appearance';

// Writer permissions so the inline line editor renders (read-only hides it).
vi.mock('../../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn().mockResolvedValue(
    { ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue({ data: {} }) } as unknown as Response,
  ),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

vi.mock('../../../lib/api/catalog', () => ({
  listCatalog: vi.fn().mockResolvedValue(
    { ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue({ data: [] }) } as unknown as Response,
  ),
  createCatalogItem: vi.fn(),
}));

vi.mock('../../../lib/api/quotes', () => ({
  addBlock: vi.fn(),
  deleteBlock: vi.fn(),
  addManualLine: vi.fn(),
  addCatalogLine: vi.fn(),
  updateLine: vi.fn().mockResolvedValue(
    { ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue({ data: {} }) } as unknown as Response,
  ),
  removeLine: vi.fn(),
  moveLine: vi.fn(),
  uploadQuoteImage: vi.fn(),
  quoteImageUrl: vi.fn().mockReturnValue('/quotes/q-1/images/img-1'),
}));

const block: QuoteDetailData['blocks'][number] = {
  id: 'blk-1', quoteId: 'q-1', orgId: 'org-1', blockType: 'line_items',
  content: { label: 'Monthly services' }, sortOrder: 0, createdAt: '2026-06-01T00:00:00Z',
};

const baseLine: QuoteDetailData['lines'][number] = {
  id: 'line-1', quoteId: 'q-1', blockId: 'blk-1', orgId: 'org-1', sourceType: 'manual',
  catalogItemId: null, parentLineId: null, unitCost: null, sku: null, partNumber: null,
  name: null, description: 'Managed support', quantity: '1.00',
  unitPrice: '1234.00', taxable: false, customerVisible: true, lineTotal: '1234.00',
  recurrence: 'one_time', termMonths: null, billingFrequency: null, sortOrder: 0,
  createdAt: '2026-06-01T00:00:00Z',
};

const baseQuote: QuoteDetailData['quote'] = {
  id: 'q-1', quoteNumber: null, partnerId: 'p-1', orgId: 'org-1', siteId: null, status: 'draft',
  currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '1234.00', taxRate: null,
  taxTotal: '0.00', total: '1234.00', oneTimeTotal: '1234.00', monthlyRecurringTotal: '0.00',
  annualRecurringTotal: '0.00', billToName: null, introNotes: null, terms: null,
  termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
  convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null, createdBy: null,
  createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
};

const detailWith = (lines: QuoteDetailData['lines']): QuoteDetailData => ({
  quote: baseQuote, blocks: [block], lines,
});

const updateLineMock = vi.mocked(updateLine);

// The money/percent inputs size themselves as `calc(<n>ch + <padding> + <border>)`.
// jsdom does no layout, so the assertable contract is the width EXPRESSION:
//   - `chBudget` — the character allowance, which must clear the displayed
//     string with room for glyphs wider than the font's "0" ("$", "€", and the
//     tabular digits themselves), and
//   - `fundsChrome` — whether the padding/border are added on TOP of that
//     allowance. `box-sizing: border-box` means a width of bare `<n>ch` spends
//     the buffer on the input's own chrome instead of on glyphs, which is what
//     clipped the last digit of "$45.00" in issue #3318.
// `expectedPadX` must name the field's OWN padding (the `px-2` money inputs are
// 1rem, the `px-1` internal-band inputs 0.5rem). Asserting the exact value —
// not merely "some rem term is present" — is what makes the check bite: sizing
// a px-2 input with the band's 0.5rem constant under-funds its chrome by 8px
// and silently reopens #3318, and jsdom does no layout to catch it.
function widthBudget(el: HTMLInputElement, expectedPadX: '1rem' | '0.5rem'): { chBudget: number; fundsChrome: boolean } {
  const width = el.style.width;
  const ch = /(\d+(?:\.\d+)?)ch/.exec(width);
  if (!ch) throw new Error(`expected a ch-based width, got "${width}"`);
  // jsdom reorders calc() terms, so match on presence, not position.
  const padRe = new RegExp(`(?<![\\d.])${expectedPadX.replace('.', '\\.')}(?![\\d.])`);
  return {
    chBudget: Number(ch[1]),
    fundsChrome: /^calc\(/.test(width) && /(?<![\d.])2px(?![\d.])/.test(width) && padRe.test(width),
  };
}

describe('QuoteLineRows — money-formatted price/cost inputs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    updateLineMock.mockResolvedValue(
      { ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue({ data: {} }) } as unknown as Response,
    );
  });

  it('unit price renders currency-formatted while blurred and the raw decimal while focused', async () => {
    render(<QuoteEditor detail={detailWith([baseLine])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));

    const priceEl = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    expect(priceEl.value).toBe('$1,234.00');

    fireEvent.focus(priceEl);
    expect(priceEl.value).toBe('1234.00');
  });

  it('commits the typed value on blur and reformats back to currency', async () => {
    render(<QuoteEditor detail={detailWith([baseLine])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));

    const priceEl = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    fireEvent.focus(priceEl);
    fireEvent.change(priceEl, { target: { value: '75' } });
    expect(priceEl.value).toBe('75'); // still raw while focused
    fireEvent.blur(priceEl);

    await waitFor(() => expect(updateLineMock).toHaveBeenCalledWith('q-1', 'line-1', { unitPrice: 75 }));
    expect(priceEl.value).toBe('$75.00'); // reformatted once unfocused
  });

  it('internal cost input formats the same way once the band is expanded', async () => {
    render(<QuoteEditor detail={detailWith([{ ...baseLine, unitCost: '100.00' }])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));
    fireEvent.click(screen.getByTestId('quote-editor-toggle-internal'));
    fireEvent.click(screen.getByTestId('quote-line-internal-toggle-line-1'));

    const costEl = screen.getByTestId('quote-line-cost-line-1') as HTMLInputElement;
    expect(costEl.value).toBe('$100.00');
    fireEvent.focus(costEl);
    expect(costEl.value).toBe('100.00');
    fireEvent.blur(costEl);
    expect(costEl.value).toBe('$100.00');
  });

  it('sanitizes garbage keystrokes so a non-numeric value can never commit', async () => {
    render(<QuoteEditor detail={detailWith([baseLine])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));

    const priceEl = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    fireEvent.focus(priceEl);
    // Letters around a real number are stripped rather than rejecting the
    // whole keystroke — the digits/decimal point the user typed survive.
    fireEvent.change(priceEl, { target: { value: 'abc123.45xyz' } });
    expect(priceEl.value).toBe('123.45');
    fireEvent.blur(priceEl);
    await waitFor(() => expect(updateLineMock).toHaveBeenCalledWith('q-1', 'line-1', { unitPrice: 123.45 }));
  });

  it('a lone decimal point (no digits) is rejected on blur with no PATCH and no NaN in the field', async () => {
    render(<QuoteEditor detail={detailWith([baseLine])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));

    const priceEl = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    fireEvent.focus(priceEl);
    fireEvent.change(priceEl, { target: { value: '.' } });
    fireEvent.blur(priceEl);

    await waitFor(() => expect(screen.getByTestId('quote-line-price-error-line-1')).toBeInTheDocument());
    expect(updateLineMock).not.toHaveBeenCalled();
    // Rejected entry stays visible (raw, not "NaN" or a silently-formatted
    // "$0.00") so the user can see and correct it.
    expect(priceEl.value).toBe('.');
  });

  it.each([['10.005', 'Use at most 2 decimals.'], ['-4', 'Enter a cost of 0 or more.']])('refuses the cost %s and keeps it in the field', async (value, message) => {
    render(<QuoteEditor detail={detailWith([{ ...baseLine, unitCost: '100.00' }])} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('quote-editor-toggle-internal'));
    fireEvent.click(screen.getByTestId('quote-line-internal-toggle-line-1'));
    const cost = screen.getByTestId('quote-line-cost-line-1') as HTMLInputElement;
    fireEvent.focus(cost);
    fireEvent.change(cost, { target: { value } });
    fireEvent.blur(cost);
    expect(screen.getByTestId('quote-line-cost-error-line-1')).toHaveTextContent(message);
    expect(cost.value).toBe(value);
    expect(updateLineMock).not.toHaveBeenCalled();
  });

  it.each([['10.005', 'Use at most 2 decimals.'], ['-4', 'Enter a unit price of 0 or more.']])('refuses the price %s in the new-line row', async (value, message) => {
    render(<QuoteEditor detail={detailWith([baseLine])} onChanged={vi.fn()} />);
    fireEvent.change(await screen.findByTestId('quote-ghost-name-blk-1'), { target: { value: 'Backup agent' } });
    const price = screen.getByTestId('quote-ghost-price-blk-1') as HTMLInputElement;
    fireEvent.focus(price);
    fireEvent.change(price, { target: { value } });
    fireEvent.click(screen.getByTestId('quote-ghost-add-blk-1'));
    expect(await screen.findByText(message)).toBeInTheDocument();
    fireEvent.blur(price);
    expect(price.value).toBe(value);
  });

  it('grows the input width for a long (7-digit) price instead of clipping it', async () => {
    render(<QuoteEditor detail={detailWith([{ ...baseLine, unitPrice: '1234567.89', lineTotal: '1234567.89' }])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));

    const priceEl = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    // Unfocused display "$1,234,567.89" is 13 characters — width must grow well
    // past the old fixed w-24 (~12ch) to avoid clipping the formatted value.
    expect(priceEl.value).toBe('$1,234,567.89');
    const { chBudget, fundsChrome } = widthBudget(priceEl, '1rem');
    expect(chBudget).toBeGreaterThanOrEqual(priceEl.value.length + 2);
    expect(fundsChrome).toBe(true);
  });

  // Regression for #3318: the blurred, currency-formatted price was clipped of
  // its last digit ("$1,850.0" / "$45.0") because the two-character buffer was
  // consumed by the input's own px-2 padding + border under border-box sizing.
  it.each([
    ['1850.00', '$1,850.00'],
    ['45.00', '$45.00'],
  ])('sizes the blurred price %s past its formatted glyphs, chrome funded separately', async (unitPrice, formatted) => {
    render(<QuoteEditor detail={detailWith([{ ...baseLine, unitPrice, lineTotal: unitPrice }])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));

    const priceEl = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    expect(priceEl.value).toBe(formatted);
    const { chBudget, fundsChrome } = widthBudget(priceEl, '1rem');
    expect(chBudget).toBeGreaterThanOrEqual(formatted.length + 2);
    expect(fundsChrome).toBe(true);
  });

  // A non-USD quote formats wider (symbol + separators), so the budget has to
  // track the FORMATTED string rather than the raw decimal behind it.
  it('sizes a non-USD formatted price off the formatted string, not the raw decimal', async () => {
    render(
      <QuoteEditor
        detail={{
          quote: { ...baseQuote, currencyCode: 'EUR' },
          blocks: [block],
          lines: [{ ...baseLine, unitPrice: '1234.56', lineTotal: '1234.56' }],
        }}
        onChanged={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));

    const priceEl = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    expect(priceEl.value.length).toBeGreaterThan('1234.56'.length); // actually formatted
    const { chBudget, fundsChrome } = widthBudget(priceEl, '1rem');
    expect(chBudget).toBeGreaterThanOrEqual(priceEl.value.length + 2);
    expect(fundsChrome).toBe(true);
  });

  // The widest case the field can reach: `currencyCode` is free text, and Intl
  // prefixes many ISO codes instead of using a symbol — "CHF 1,234,567.89" is
  // 16 characters where the USD form is 13. A ceiling tuned to USD would clamp
  // this back into a clip, which is the #3318 failure mode all over again, so
  // the price ceiling has to clear a code-prefixed currency at 7 digits.
  it.each(['CHF', 'SEK'])('does not clamp a code-prefixed %s price at 7 digits back into a clip', async (currencyCode) => {
    render(
      <QuoteEditor
        detail={{
          quote: { ...baseQuote, currencyCode },
          blocks: [block],
          lines: [{ ...baseLine, unitPrice: '1234567.89', lineTotal: '1234567.89' }],
        }}
        onChanged={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));

    const priceEl = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    expect(priceEl.value).toContain(currencyCode); // prefixed, not symbolised
    expect(priceEl.value.length).toBeGreaterThanOrEqual(16);
    const { chBudget, fundsChrome } = widthBudget(priceEl, '1rem');
    expect(chBudget).toBeGreaterThanOrEqual(priceEl.value.length + 2);
    expect(fundsChrome).toBe(true);
  });

  it('sizes the internal cost input past its formatted value with chrome funded separately', async () => {
    render(<QuoteEditor detail={detailWith([{ ...baseLine, unitCost: '1234.56' }])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));
    fireEvent.click(screen.getByTestId('quote-editor-toggle-internal'));
    fireEvent.click(screen.getByTestId('quote-line-internal-toggle-line-1'));

    const costEl = screen.getByTestId('quote-line-cost-line-1') as HTMLInputElement;
    expect(costEl.value).toBe('$1,234.56');
    const { chBudget, fundsChrome } = widthBudget(costEl, '0.5rem');
    expect(chBudget).toBeGreaterThanOrEqual(costEl.value.length + 2);
    expect(fundsChrome).toBe(true);
  });

  it('sizes the ghost-row price past its formatted value once blurred', async () => {
    render(<QuoteEditor detail={detailWith([baseLine])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('quote-ghost-name-blk-1'), { target: { value: 'Backup agent' } });
    const ghostPrice = screen.getByTestId('quote-ghost-price-blk-1') as HTMLInputElement;
    fireEvent.focus(ghostPrice);
    fireEvent.change(ghostPrice, { target: { value: '1234567.89' } });
    fireEvent.blur(ghostPrice);

    expect(ghostPrice.value).toBe('$1,234,567.89');
    const { chBudget, fundsChrome } = widthBudget(ghostPrice, '1rem');
    expect(chBudget).toBeGreaterThanOrEqual(ghostPrice.value.length + 2);
    expect(fundsChrome).toBe(true);
  });

  it('grows the markup input width for a longer value like "155.1"', async () => {
    render(<QuoteEditor detail={detailWith([{ ...baseLine, unitCost: '100.00', unitPrice: '255.10' }])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));
    fireEvent.click(screen.getByTestId('quote-editor-toggle-internal'));
    fireEvent.click(screen.getByTestId('quote-line-internal-toggle-line-1'));

    const markupEl = screen.getByTestId('quote-line-markup-line-1') as HTMLInputElement;
    expect(markupEl.value).toBe('155.1'); // (255.10-100)/100
    const { chBudget, fundsChrome } = widthBudget(markupEl, '0.5rem');
    expect(chBudget).toBeGreaterThanOrEqual(markupEl.value.length + 2);
    expect(fundsChrome).toBe(true);
  });

  it('markup is a text/inputMode=decimal field (no spinner) that sanitizes keystrokes but allows a leading minus for a loss', async () => {
    render(<QuoteEditor detail={detailWith([{ ...baseLine, unitCost: '100.00', unitPrice: '80.00' }])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-blk-1'));
    fireEvent.click(screen.getByTestId('quote-editor-toggle-internal'));
    fireEvent.click(screen.getByTestId('quote-line-internal-toggle-line-1'));

    const markupEl = screen.getByTestId('quote-line-markup-line-1') as HTMLInputElement;
    expect(markupEl.type).toBe('text');
    expect(markupEl.getAttribute('inputmode')).toBe('decimal');
    // Priced below cost is a real loss, not a typo — the negative markup that
    // gave (80-100)/100 = -20 must round-trip through the field.
    expect(markupEl.value).toBe('-20');

    // Garbage keystrokes strip to digits/decimal/leading-minus only.
    fireEvent.change(markupEl, { target: { value: 'abc-12.5xyz' } });
    expect(markupEl.value).toBe('-12.5');
    fireEvent.blur(markupEl);

    // Commit semantics unchanged: markup edits still derive and PATCH price
    // (unitPrice = cost·(1 + markup/100) = 100·0.875 = 87.50).
    await waitFor(() => expect(updateLineMock).toHaveBeenCalledWith('q-1', 'line-1', { unitPrice: 87.5 }));
  });

  it('ghost-row price formats on blur and shows the raw decimal while focused', async () => {
    render(<QuoteEditor detail={detailWith([baseLine])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('quote-ghost-name-blk-1'), { target: { value: 'Backup agent' } });
    const ghostPrice = screen.getByTestId('quote-ghost-price-blk-1') as HTMLInputElement;
    fireEvent.focus(ghostPrice);
    fireEvent.change(ghostPrice, { target: { value: '2500' } });
    expect(ghostPrice.value).toBe('2500'); // raw while focused
    fireEvent.blur(ghostPrice);
    expect(ghostPrice.value).toBe('$2,500.00'); // formatted once unfocused
  });
});

// A dropped decimal comma turned a typed 10,50 into a saved 1050.
describe('the decimal sign of a typed or pasted amount', () => {
  afterEach(() => localStorage.clear());

  /** What the field holds after these keys, each one filtered as it is typed. */
  const type = (keys: string) => [...keys].reduce((value, key) => filterMoneyChars(value + key), '');

  it.each([
    ['10,50', '10.50'],
    ['1.234,56', '1234.56'],
    ['10.50', '10.50'],
    ['-4,5', '-4.5'],
    ['10,5,', '10.5'],
  ])('takes a typed %s in a language with a decimal comma', (keys, amount) => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    expect(type(keys)).toBe(amount);
  });

  it.each([
    ['1,234.56', '1234.56'],
    ['1,234', '1234'],
  ])('takes a typed %s in a language with a decimal point', (keys, amount) => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    expect(type(keys)).toBe(amount);
  });

  it.each(['en', 'de-DE'])('reads a pasted amount as it is written (%s)', (locale) => {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    expect(filterMoneyChars('$1,234.56')).toBe('1234.56');
    expect(filterMoneyChars('1.234.567,89 €')).toBe('1234567.89');
    expect(filterMoneyChars('1\u202f234,56 €')).toBe('1234.56');
    expect(filterMoneyChars(' 10,50 €')).toBe('10.50');
    expect(filterMoneyChars('1,23,456.00')).toBe('123456.00');
  });

  // 1.234 can be either number, so it is refused for its decimals and not saved as one of them.
  it('leaves a group of thousands alone to the check', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    expect(moneyError(filterMoneyChars('1.234'), 'below', 'decimals')).toBe('decimals');
  });
});

// Focus swaps "$1,234.00" for "1234.00", and the browser drops the selection that Tab made.
describe('QuoteLineRows — a number typed after Tab replaces the old one', () => {
  /** Tab selects what the field holds. user-event keeps a selection of its own that no new value drops, so it cannot show this. */
  const tabInto = (field: HTMLInputElement) => act(() => { field.select(); field.focus(); });
  /** Puts the keys where the browser would: over the selection, or at the cursor. */
  const type = (field: HTMLInputElement, keys: string) => {
    const { value, selectionStart, selectionEnd } = field;
    fireEvent.change(field, { target: { value: value.slice(0, selectionStart!) + keys + value.slice(selectionEnd!) } });
  };
  const open = async () => {
    localStorage.clear();
    render(<QuoteEditor detail={detailWith([{ ...baseLine, unitCost: '100.00' }])} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-editor')).toBeInTheDocument());
  };

  it('in the price of a line', async () => {
    await open();
    const price = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    tabInto(price);
    type(price, '150');
    expect(price.value).toBe('150');
  });

  it('but a click, which selects nothing, keeps its cursor', async () => {
    await open();
    const price = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    act(() => { price.setSelectionRange(2, 2); price.focus(); });
    expect(price.value).toBe('1234.00');
    expect(price.selectionStart).toBe(price.selectionEnd);
  });

  it('in the cost of a line', async () => {
    await open();
    fireEvent.click(screen.getByTestId('quote-editor-toggle-internal'));
    fireEvent.click(screen.getByTestId('quote-line-internal-toggle-line-1'));
    const cost = screen.getByTestId('quote-line-cost-line-1') as HTMLInputElement;
    tabInto(cost);
    type(cost, '90');
    expect(cost.value).toBe('90');
  });

  it('in the price of the empty last row', async () => {
    await open();
    fireEvent.change(screen.getByTestId('quote-ghost-name-blk-1'), { target: { value: 'Switch' } });
    const price = screen.getByTestId('quote-ghost-price-blk-1') as HTMLInputElement;
    tabInto(price);
    type(price, '25');
    act(() => price.blur());
    expect(price.value).toBe('$25.00');
    tabInto(price);
    type(price, '30');
    expect(price.value).toBe('30');
  });

  // The whole amount is selected, so a letter takes its place: it must not leave an empty field that is saved as 0.
  it.each(['x', ' '])('but the key "%s", which belongs to no amount, changes and saves nothing', async (key) => {
    await open();
    fireEvent.click(screen.getByTestId('quote-editor-toggle-internal'));
    fireEvent.click(screen.getByTestId('quote-line-internal-toggle-line-1'));
    const price = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    tabInto(price);
    type(price, key);
    expect(price.value).toBe('1234.00');
    act(() => price.blur());
    const cost = screen.getByTestId('quote-line-cost-line-1') as HTMLInputElement;
    tabInto(cost);
    type(cost, key);
    expect(cost.value).toBe('100.00');
    act(() => cost.blur());
    fireEvent.change(screen.getByTestId('quote-ghost-name-blk-1'), { target: { value: 'Switch' } });
    const ghost = screen.getByTestId('quote-ghost-price-blk-1') as HTMLInputElement;
    tabInto(ghost);
    type(ghost, '25');
    act(() => ghost.blur());
    tabInto(ghost);
    type(ghost, key);
    expect(ghost.value).toBe('25');
    expect(updateLineMock).not.toHaveBeenCalled();
  });

  it.each(['$30', ' 30', '€30'])('and "%s" is that amount, not added to the old one', async (keys) => {
    await open();
    fireEvent.click(screen.getByTestId('quote-editor-toggle-internal'));
    fireEvent.click(screen.getByTestId('quote-line-internal-toggle-line-1'));
    fireEvent.change(screen.getByTestId('quote-ghost-name-blk-1'), { target: { value: 'Switch' } });
    const ghost = screen.getByTestId('quote-ghost-price-blk-1') as HTMLInputElement;
    tabInto(ghost);
    type(ghost, '25');
    act(() => ghost.blur());
    for (const id of ['quote-ghost-price-blk-1', 'quote-line-price-line-1', 'quote-line-cost-line-1']) {
      const field = screen.getByTestId(id) as HTMLInputElement;
      tabInto(field);
      for (const key of keys) {
        type(field, key);
        await act(async () => {});
      }
      expect(field.value, id).toBe('30');
    }
  });

  it('an emptied price is refused, not saved as 0', async () => {
    await open();
    const price = screen.getByTestId('quote-line-price-line-1') as HTMLInputElement;
    tabInto(price);
    fireEvent.change(price, { target: { value: '' } });
    act(() => price.blur());
    expect(await screen.findByTestId('quote-line-price-error-line-1')).toHaveTextContent('0 or more');
    expect(updateLineMock).not.toHaveBeenCalled();
  });
});
