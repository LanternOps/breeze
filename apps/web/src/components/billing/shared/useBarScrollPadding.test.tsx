/**
 * The bar with the totals stays at the lower edge, over what passes behind it. jsdom lays
 * nothing out: what is tested is that the part that scrolls leaves out as much as the bar covers.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', async (original) => ({
  ...(await original<object>()),
  fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }) as unknown as Response),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

import InvoiceEditor from '../InvoiceEditor';
import type { InvoiceDetail } from '../invoiceTypes';
import QuoteEditor from '../quotes/QuoteEditor';
import type { QuoteDetail } from '../quotes/quoteTypes';
import { useAuthStore } from '../../../stores/auth';

const line = { id: 'l-1', name: 'Consulting', description: null, quantity: '1.00', unitPrice: '100.00', taxable: false, customerVisible: true, lineTotal: '100.00', sortOrder: 0, catalogItemId: null, parentLineId: null, sourceType: 'manual' };
const quote = {
  quote: { id: 'q-1', orgId: 'org-1', status: 'draft', currencyCode: 'USD', subtotal: '100.00', taxRate: null, taxTotal: '0.00', total: '100.00', oneTimeTotal: '100.00', monthlyRecurringTotal: '0.00', annualRecurringTotal: '0.00' },
  blocks: [{ id: 'b-1', quoteId: 'q-1', blockType: 'line_items', content: { label: 'Services' }, sortOrder: 0 }],
  lines: [{ ...line, quoteId: 'q-1', blockId: 'b-1', recurrence: 'one_time', unitCost: null }],
} as unknown as QuoteDetail;
const invoice = {
  invoice: { id: 'inv-1', orgId: 'org-1', status: 'draft', currencyCode: 'USD', subtotal: '100.00', taxRate: null, taxTotal: '0.00', total: '100.00', amountPaid: '0.00', balance: '100.00', notes: '', termsAndConditions: null },
  lines: [{ ...line, invoiceId: 'inv-1', costBasis: null, revenueAllocation: null, isUnapprovedTime: false }],
} as unknown as InvoiceDetail;

/** The height that the browser would give the bars: one of them alone, or none (from `xl` on, and in a hidden tab). */
let totals = 41;
let resized: (() => void)[] = [];

beforeEach(() => {
  totals = 41;
  resized = [];
  localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    const bars = this.matches('[data-testid$="totals-sticky"]') || this.querySelector(':scope > [data-testid$="totals-sticky"]');
    if (!bars) return 0;
    return totals + (this.querySelector('[data-testid="quote-bulk-bar"]') ? 54 : 0);
  });
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly call: () => void) {}
    observe() { resized.push(this.call); }
    unobserve() {}
    disconnect() { resized = resized.filter((f) => f !== this.call); }
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const resize = () => act(() => resized.forEach((f) => f()));
const main = (editor: 'quote' | 'invoice' | null) => (
  // The padding of the page's <main>: a sticky bar stands inside it.
  <main data-testid="scroller" style={{ paddingBottom: '16px' }}>
    {editor === 'quote' && <QuoteEditor detail={quote} onChanged={vi.fn()} />}
    {editor === 'invoice' && <InvoiceEditor detail={invoice} onChanged={vi.fn()} />}
  </main>
);
const room = () => screen.getByTestId('scroller').style.scrollPaddingBottom;

describe.each(['quote', 'invoice'] as const)('a field of the %s that gets the focus', (editor) => {
  it('is kept clear of the bar with the totals, also when the bar takes two rows', () => {
    render(main(editor));
    // 41 of the bar, 8 below it, 16 of the page's own padding, 8 for the focus ring.
    expect(room()).toBe('73px');
    totals = 65;
    resize();
    expect(room()).toBe('97px');
  });

  it('has the whole height of the page where the bar is not drawn', () => {
    render(main(editor));
    totals = 0;
    resize();
    expect(room()).toBe('');
  });

  it('leaves nothing behind on a page that is left', () => {
    const view = render(main(editor));
    view.rerender(main(null));
    expect(room()).toBe('');
    expect(resized).toEqual([]);
  });
});

it('the bar for ticked lines counts too, and only while it is there', () => {
  render(main('quote'));
  fireEvent.click(screen.getByTestId('quote-line-select-l-1'));
  expect(screen.getByTestId('quote-bulk-bar')).toBeInTheDocument();
  resize();
  expect(room()).toBe('127px');
  // Its own buttons are in view wherever the page stands: without this the page jumps when one gets the focus.
  const bar = screen.getByTestId('quote-totals-sticky').parentElement!;
  expect(bar.style.getPropertyValue('--bar-room')).toBe('127px');
  expect(bar).toHaveClass('[&_*]:scroll-mb-[calc(var(--bar-room,0px)*-1)]');
  fireEvent.click(screen.getByTestId('quote-line-select-l-1'));
  resize();
  expect(room()).toBe('73px');
});
