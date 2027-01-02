/** The page of a draft quote and of a draft invoice, over an API that a test can make refuse. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { vi, type Mock } from 'vitest';
import { useAuthStore } from '../../../stores/auth';
import InvoiceWorkspace from '../InvoiceWorkspace';
import QuoteWorkspace from '../quotes/QuoteWorkspace';

const line = (id: string) => ({
  id, blockId: 'b-items', catalogItemId: null, parentLineId: null, sourceType: 'manual', name: 'Consulting', description: 'On site',
  quantity: '1.00', unitPrice: '100.00', unitCost: '40.00', costBasis: null, revenueAllocation: null, sku: 'SKU-1', partNumber: 'PN-1',
  taxable: false, customerVisible: true, recurrence: 'one_time', lineTotal: '100.00', isUnapprovedTime: false, sortOrder: 0,
});
const totals = { currencyCode: 'USD', subtotal: '100.00', taxRate: null, taxTotal: '0.00', total: '100.00' };

export const draftQuote = (over: Record<string, unknown> = {}) => ({
  quote: {
    id: 'q-1', quoteNumber: 'Q-2026-0001', partnerId: 'p-1', orgId: 'org-1', siteId: null, title: 'New laptops', status: 'draft', ...totals,
    issueDate: null, expiryDate: '2026-12-01', oneTimeTotal: '100.00', monthlyRecurringTotal: '0.00', annualRecurringTotal: '0.00',
    depositType: 'percent', depositPercent: '30.00', billToName: 'Acme', introNotes: 'Hello', terms: 'Footer', termsAndConditions: 'Net 30',
    coverPage: { enabled: true, showPreparedBy: true, title: 'Proposal', preparedForName: 'The board' },
    sellerSnapshot: null, acceptedAt: null, declinedAt: null, convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null,
    createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...over,
  },
  blocks: [
    { id: 'b-head', quoteId: 'q-1', blockType: 'heading', sortOrder: 0, content: { text: 'Scope', level: 2 } },
    { id: 'b-rich', quoteId: 'q-1', blockType: 'rich_text', sortOrder: 1, content: { html: '<p>Work</p>' } },
    { id: 'b-items', quoteId: 'q-1', blockType: 'line_items', sortOrder: 2, content: { label: 'Hardware' } },
  ],
  lines: [line('l-1')],
});

export const draftInvoice = (over: Record<string, unknown> = {}) => ({
  invoice: {
    id: 'inv-1', invoiceNumber: null, orgId: 'org-1', siteId: null, status: 'draft', ...totals, issueDate: '2026-06-01', dueDate: '2026-07-01',
    sentAt: null, amountPaid: '0.00', balance: '100.00', billToName: 'Acme', notes: 'Thanks', termsAndConditions: 'Net 30', sellerSnapshot: null,
    createdAt: '2026-06-01T00:00:00Z', ...over,
  },
  lines: [line('l-1')],
  stripeConnected: false,
});

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;

/** What the server does with a change: stores nothing, and says yes, no, or nothing yet. */
export type Answer = 'ok' | 'refused' | 'waits';

/**
 * Opens one of the two pages. `fetchMock` is the test's own mock of `fetchWithAuth`.
 * `sent()` = every request that changes something, as `METHOD path body`.
 */
export async function openDraft(kind: 'quote' | 'invoice', fetchMock: Mock, options: { answer?: Answer; detail?: unknown } = {}) {
  const server = { answer: options.answer ?? ('ok' as Answer), detail: options.detail ?? (kind === 'quote' ? draftQuote() : draftInvoice()) };
  const waiting: ((answer: 'ok' | 'refused') => void)[] = [];
  const said = (answer: 'ok' | 'refused') => (answer === 'ok' ? json({ data: {} }) : json({ error: 'Not now' }, 500));
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  const path = kind === 'quote' ? '/quotes/q-1' : '/invoices/inv-1';
  // Opened from the list: one step back is another page.
  window.history.replaceState(window.history.state, '', kind === 'quote' ? '/billing/quotes' : '/billing/invoices');
  window.history.pushState(null, '', `/billing${path}`);
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') {
      if (server.answer === 'waits') return new Promise<Response>((done) => { waiting.push((a) => done(said(a))); });
      return Promise.resolve(said(server.answer));
    }
    return Promise.resolve(json({ data: url === path ? server.detail : [] }));
  });
  const view = render(kind === 'quote' ? <QuoteWorkspace id="q-1" /> : <InvoiceWorkspace id="inv-1" />);
  await screen.findByTestId(`${kind}-editor`);
  await settle();
  return {
    ...view,
    server,
    /** Answers the requests that wait. */
    async answer(answer: 'ok' | 'refused') {
      await act(async () => { waiting.splice(0).forEach((done) => done(answer)); });
      await settle();
    },
    sent: () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET').map(([url, init]) => `${init.method} ${url} ${init.body ?? ''}`.trim()),
  };
}

export const settle = () => act(async () => { await new Promise((done) => { setTimeout(done, 0); }); });
export const field = (testId: string) => screen.getByTestId(testId) as HTMLInputElement;
export const type = (testId: string, value: string) => {
  fireEvent.focus(field(testId));
  fireEvent.change(field(testId), { target: { value } });
};
export const leave = async (testId: string) => {
  fireEvent.blur(field(testId));
  await settle();
};

/** Every field that saves when it is left: its test id, a new value, what the change holds. */
export const BLUR_SAVED: ['quote' | 'invoice', string, string, string, string][] = [
  ['quote', 'the title', 'quote-title', 'Old laptops', '"title":"Old laptops"'],
  ['quote', 'the title of the cover page', 'quote-cover-page-title', 'Offer', '"title":"Offer"'],
  ['quote', 'whom the cover page is for', 'quote-cover-page-prepared-for', 'The owner', '"preparedForName":"The owner"'],
  ['quote', 'the deposit percent', 'deposit-percent-input', '50', '"depositPercent":50'],
  ['quote', 'a heading', 'quote-block-heading-input-b-head', 'Plan', '"text":"Plan"'],
  ['quote', 'a text', 'quote-block-rich-editor-b-rich', '<p>More</p>', '<p>More</p>'],
  ['quote', 'the name of a price table', 'quote-block-table-label-input-b-items', 'Parts', '"label":"Parts"'],
  ['quote', 'the expiry date', 'quote-expiry-date', '2027-01-31', '"expiryDate":"2027-01-31"'],
  ['quote', 'the intro', 'quote-intro-notes', 'Good day', '"introNotes":"Good day"'],
  ['quote', 'the terms', 'quote-terms', 'Net 14', '"termsAndConditions":"Net 14"'],
  ['quote', 'the footer', 'quote-footer', 'Bye', '"terms":"Bye"'],
  ['quote', 'the name of a line', 'quote-line-name-l-1', 'Advice', '"name":"Advice"'],
  ['quote', 'the description of a line', 'quote-line-desc-l-1', 'Remote', '"description":"Remote"'],
  ['quote', 'the quantity of a line', 'quote-line-qty-l-1', '3', '"quantity":3'],
  ['quote', 'the price of a line', 'quote-line-price-l-1', '120', '"unitPrice":120'],
  ['quote', 'the cost of a line', 'quote-line-cost-l-1', '50', '"unitCost":50'],
  ['quote', 'the SKU of a line', 'quote-line-sku-l-1', 'SKU-2', '"sku":"SKU-2"'],
  ['quote', 'the part number of a line', 'quote-line-partnumber-l-1', 'PN-2', '"partNumber":"PN-2"'],
  ['invoice', 'the notes', 'invoice-notes', 'Thank you', '"notes":"Thank you"'],
  ['invoice', 'the terms', 'invoice-terms', 'Net 14', '"termsAndConditions":"Net 14"'],
  ['invoice', 'the name of a line', 'invoice-line-name-l-1', 'Advice', '"name":"Advice"'],
  ['invoice', 'the description of a line', 'invoice-line-desc-l-1', 'Remote', '"description":"Remote"'],
  ['invoice', 'the quantity of a line', 'invoice-line-qty-l-1', '3', '"quantity":3'],
  ['invoice', 'the price of a line', 'invoice-line-price-l-1', '120', '"unitPrice":120'],
];

export const mockWidths = () => vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
