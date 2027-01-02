// A refused value in a quote line, a new line or the deposit says why: tied to its
// field, read out once, in a region that was in the page before.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteEditor from './QuoteEditor';
import type { QuoteDetail as QuoteDetailData } from './quoteTypes';
import { addManualLine, updateLine } from '../../../lib/api/quotes';

import { expectWaiting, held } from '@/testUtils/waitingButton';

// Writer permissions so the inline line editor renders (read-only hides it).
vi.mock('../../../stores/auth', () => ({
  // orgStore (imported by QuoteEditor for the customer select) registers an
  // org-id provider against the auth store at module scope.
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
const showToast = vi.fn();
vi.mock('../../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

vi.mock('../../../lib/api/catalog', () => ({
  listCatalog: vi.fn().mockResolvedValue(
    { ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue({ data: [] }) } as unknown as Response,
  ),
  createCatalogItem: vi.fn(),
  polishTextRequest: vi.fn().mockResolvedValue(
    { ok: true, status: 200, statusText: 'OK',
      json: vi.fn().mockResolvedValue({ data: { name: null, description: 'Premium managed support.', changed: true } }) } as unknown as Response,
  ),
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

const line: QuoteDetailData['lines'][number] = {
  id: 'line-1', quoteId: 'q-1', blockId: 'blk-1', orgId: 'org-1', sourceType: 'manual',
  catalogItemId: null, parentLineId: null, unitCost: null, sku: null, partNumber: null,
  name: null, description: 'Managed support', quantity: '1.00',
  unitPrice: '50.00', taxable: false, customerVisible: true, lineTotal: '50.00',
  recurrence: 'monthly', termMonths: null, billingFrequency: null, sortOrder: 0,
  createdAt: '2026-06-01T00:00:00Z',
};

const detail: QuoteDetailData = {
  quote: {
    id: 'q-1', quoteNumber: null, partnerId: 'p-1', orgId: 'org-1', siteId: null, status: 'draft',
    currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '50.00', taxRate: null,
    taxTotal: '0.00', total: '50.00', oneTimeTotal: '0.00', monthlyRecurringTotal: '50.00',
    annualRecurringTotal: '0.00', billToName: null, introNotes: null, terms: null,
    termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
    convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null, createdBy: null,
    createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
  blocks: [block],
  lines: [line],
};

const json = (status: number) =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue({ data: {} }) }) as unknown as Response;
const WHOLE = 'Enter a whole-number quantity greater than 0.';
const DECIMALS = 'Use at most 2 decimals.';

/** The message, in a region that was there before it. */
function expectRefused(field: HTMLElement, before: HTMLElement[], text: string) {
  expect(field).toHaveAttribute('aria-invalid', 'true');
  expect(field).toHaveAccessibleDescription(expect.stringContaining(text));
  const regions = before.filter((r) => r.isConnected && r.textContent === text);
  expect(regions).toHaveLength(1);
  expect(within(regions[0]).getByText(text)).toBeInTheDocument();
}
const regions = () => screen.queryAllByRole('alert');

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(updateLine).mockResolvedValue(json(200));
  vi.mocked(addManualLine).mockResolvedValue(json(200));
});

describe('QuoteEditor: a refused value says why', () => {
  it('in the quantity and the price of a line', async () => {
    const user = userEvent.setup();
    render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
    const qty = await screen.findByTestId('quote-line-qty-line-1');
    const before = regions();
    await user.clear(qty);
    await user.type(qty, '0');
    await user.tab();
    expectRefused(qty, before, WHOLE);
    const price = screen.getByTestId('quote-line-price-line-1');
    await user.clear(price);
    await user.type(price, '1.005');
    await user.tab();
    expectRefused(price, before, DECIMALS);
    expect(updateLine).not.toHaveBeenCalled();
  });

  it('in the cost of a line', async () => {
    const user = userEvent.setup();
    render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
    await user.click(await screen.findByTestId('quote-editor-toggle-internal'));
    await user.click(screen.getByTestId('quote-line-internal-toggle-line-1'));
    const before = regions();
    const cost = screen.getByTestId('quote-line-cost-line-1');
    await user.type(cost, '-4');
    await user.tab();
    expectRefused(cost, before, 'Enter a cost of 0 or more.');
  });

  it('in the quick row, and the focus goes to the field that is wrong', async () => {
    const user = userEvent.setup();
    render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
    const name = await screen.findByTestId('quote-ghost-name-blk-1');
    const before = regions();
    const qty = screen.getByTestId('quote-ghost-qty-blk-1');
    await user.type(name, 'Dock');
    await user.clear(qty);
    await user.type(qty, '0');
    act(() => name.focus());
    await user.keyboard('{Enter}');
    expectRefused(qty, before, WHOLE);
    expect(qty).toHaveFocus();
    await user.clear(qty);
    await user.type(qty, '1');
    expect(qty).not.toHaveAttribute('aria-invalid');
    const price = screen.getByTestId('quote-ghost-price-blk-1');
    await user.type(price, '1.005');
    act(() => screen.getByTestId('quote-ghost-add-blk-1').focus());
    await user.keyboard('{Enter}');
    expectRefused(price, before, DECIMALS);
    expect(qty).not.toHaveAttribute('aria-invalid');
    expect(price).toHaveFocus();
    expect(addManualLine).not.toHaveBeenCalled();
  });

  it('gives the focus back in the quick row when the save failed', async () => {
    vi.mocked(addManualLine).mockResolvedValue(json(500));
    const user = userEvent.setup();
    render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
    const name = await screen.findByTestId('quote-ghost-name-blk-1');
    await user.type(name, 'Dock');
    await user.type(screen.getByTestId('quote-ghost-price-blk-1'), '5{Enter}');
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('quote-ghost-price-blk-1')).toHaveFocus());
    expect(name).toHaveValue('Dock');
  });

  it('in the form of a line written by hand, and the focus goes to the first wrong field', async () => {
    const user = userEvent.setup();
    render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
    await user.click(await screen.findByTestId('quote-block-add-line-toggle-blk-1'));
    await user.click(screen.getByTestId('quote-line-mode-blk-1-manual'));
    const field = (f: string) => screen.getByTestId(`quote-manual-${f}-blk-1`);
    const before = regions();
    await user.type(field('name'), 'Dock');
    await user.clear(field('qty'));
    await user.type(field('qty'), '0');
    await user.clear(field('price'));
    await user.type(field('price'), '1.005');
    await user.type(field('cost'), '-4');
    act(() => field('add').focus());
    await user.keyboard('{Enter}');
    expectRefused(field('qty'), before, WHOLE);
    expectRefused(field('price'), before, DECIMALS);
    expectRefused(field('cost'), before, 'Enter a cost of 0 or more.');
    expect(field('qty')).toHaveFocus();
    // The reason describes the field; it is no part of its name.
    expect(field('qty')).toHaveAccessibleName('Qty');
    expect(addManualLine).not.toHaveBeenCalled();
  });

  it('under the whole row of that form, not in the narrow column of its field', async () => {
    const user = userEvent.setup();
    render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
    await user.click(await screen.findByTestId('quote-block-add-line-toggle-blk-1'));
    await user.click(screen.getByTestId('quote-line-mode-blk-1-manual'));
    await user.type(screen.getByTestId('quote-manual-name-blk-1'), 'Dock');
    const fields = { qty: '0', price: '1.005' };
    for (const [field, wrong] of Object.entries(fields)) {
      const input = screen.getByTestId(`quote-manual-${field}-blk-1`);
      await user.clear(input);
      await user.type(input, wrong);
    }
    await user.click(screen.getByTestId('quote-manual-add-blk-1'));
    for (const field of Object.keys(fields)) {
      const column = screen.getByTestId(`quote-manual-${field}-blk-1`).closest('.grid > *');
      const message = await screen.findByTestId(`quote-manual-${field}-error-blk-1`);
      expect(column).not.toContainElement(message);
      expect(message.closest('.grid > *')).toHaveClass('sm:col-span-full', 'sm:order-last');
    }
  });

  it('an empty price of that form is missing and not zero; it starts empty, and a typed 0 stays allowed', async () => {
    vi.mocked(addManualLine).mockClear();
    vi.mocked(addManualLine).mockResolvedValue(json(200));
    const user = userEvent.setup();
    render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
    await user.click(await screen.findByTestId('quote-block-add-line-toggle-blk-1'));
    await user.click(screen.getByTestId('quote-line-mode-blk-1-manual'));
    const price = screen.getByTestId('quote-manual-price-blk-1');
    expect(price).toHaveValue(null);
    await user.type(screen.getByTestId('quote-manual-name-blk-1'), 'Dock');
    const before = regions();
    await user.click(screen.getByTestId('quote-manual-add-blk-1'));
    expectRefused(price, before, 'Enter a unit price of 0 or more.');
    expect(price).toHaveFocus();
    await user.type(price, '5');
    await user.clear(price);
    await user.click(screen.getByTestId('quote-manual-add-blk-1'));
    expect(addManualLine).not.toHaveBeenCalled();
    await user.type(price, '0');
    await user.click(screen.getByTestId('quote-manual-add-blk-1'));
    await waitFor(() => expect(addManualLine).toHaveBeenCalledWith('q-1', expect.objectContaining({ unitPrice: 0 })));
    // The next line starts without a price as well.
    await waitFor(() => expect(price).toHaveValue(null));
  });

  it('keeps the focus on "Add" in that form while it saves, then starts the next line', async () => {
    const answer = held<Response>();
    vi.mocked(addManualLine).mockReturnValue(answer.promise);
    const user = userEvent.setup();
    render(<QuoteEditor detail={detail} onChanged={vi.fn()} />);
    await user.click(await screen.findByTestId('quote-block-add-line-toggle-blk-1'));
    await user.click(screen.getByTestId('quote-line-mode-blk-1-manual'));
    await user.type(screen.getByTestId('quote-manual-name-blk-1'), 'Dock');
    await user.type(screen.getByTestId('quote-manual-price-blk-1'), '5');
    const add = screen.getByTestId('quote-manual-add-blk-1');
    act(() => add.focus());
    await user.keyboard('{Enter}');
    expectWaiting(add);
    await user.keyboard('{Enter}');
    await act(async () => { answer.answer(json(200)); });
    await waitFor(() => expect(screen.getByTestId('quote-manual-name-blk-1')).toHaveValue(''));
    expect(screen.getByTestId('quote-manual-name-blk-1')).toHaveFocus();
    expect(addManualLine).toHaveBeenCalledTimes(1);
  });

  it('in the percent of the deposit, also when a wrong percent comes back with its type', async () => {
    const user = userEvent.setup();
    const quote = { ...detail.quote, depositType: 'percent', depositPercent: '10' } as QuoteDetailData['quote'];
    render(<QuoteEditor detail={{ ...detail, quote }} onChanged={vi.fn()} />);
    const before = (await screen.findByTestId('deposit-percent-input'), regions());
    const percent = screen.getByTestId('deposit-percent-input');
    await user.clear(percent);
    await user.type(percent, '150');
    await user.tab();
    const text = screen.getByTestId('deposit-percent-error').textContent!;
    expectRefused(percent, before, text);
    const type = screen.getByTestId('quote-deposit-type');
    await user.selectOptions(type, 'none');
    await waitFor(() => expect(type).toBeEnabled());
    expect(screen.queryByTestId('deposit-percent-error')).toBeNull();
    await user.selectOptions(type, 'percent');
    expectRefused(screen.getByTestId('deposit-percent-input'), before, text);
  });
});
