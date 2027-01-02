// As InvoiceEditor.longDraft.test.tsx: one layout of the page for each line is too many.
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteEditor from './QuoteEditor';
import type { QuoteDetail as QuoteDetailData, QuoteBlock, QuoteLine } from './quoteTypes';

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
  polishTextRequest: vi.fn(),
}));

vi.mock('../../../lib/api/quotes', () => ({
  addBlock: vi.fn(),
  deleteBlock: vi.fn(),
  updateBlock: vi.fn(),
  addManualLine: vi.fn(),
  addCatalogLine: vi.fn(),
  updateLine: vi.fn().mockResolvedValue(
    { ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue({ data: {} }) } as unknown as Response,
  ),
  removeLine: vi.fn(),
  moveLine: vi.fn(),
  reorderBlocks: vi.fn(),
  reorderLines: vi.fn(),
  uploadQuoteImage: vi.fn(),
  addQuoteImageFromUrl: vi.fn(),
  quoteImageUrl: vi.fn().mockReturnValue('/quotes/q-1/images/img-1'),
}));

const quote: QuoteDetailData['quote'] = {
  id: 'q-1', quoteNumber: null, partnerId: 'p-1', orgId: 'org-1', siteId: null, status: 'draft',
  currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '10.00', taxRate: null,
  taxTotal: '0.00', total: '10.00', oneTimeTotal: '10.00', monthlyRecurringTotal: '0.00',
  annualRecurringTotal: '0.00', billToName: null, introNotes: null, terms: null,
  termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
  convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null, createdBy: null,
  createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
};

const mkTable = (id: string, sortOrder: number, label?: string): QuoteBlock => ({
  id, quoteId: 'q-1', orgId: 'org-1', blockType: 'line_items',
  content: label ? { label } : {}, sortOrder, createdAt: '2026-06-01T00:00:00Z',
});
const mkLine = (id: string, blockId: string, sortOrder: number, overrides: Partial<QuoteLine> = {}): QuoteLine => ({
  id, quoteId: 'q-1', blockId, orgId: 'org-1', sourceType: 'manual',
  catalogItemId: null, imageId: null, parentLineId: null, unitCost: null, sku: null, partNumber: null,
  name: 'Widget', description: null, quantity: '1.00', unitPrice: '10.00', taxable: false,
  customerVisible: true, lineTotal: '10.00', recurrence: 'one_time', termMonths: null,
  billingFrequency: null, sortOrder, createdAt: '2026-06-01T00:00:00Z', ...overrides,
});

/** The height of every description box at the moment that one is read. */
let reads: string[][];
const boxes = () => [...document.querySelectorAll<HTMLTextAreaElement>('textarea[data-testid^="quote-line-desc-l"]')];
const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')!;

beforeEach(() => {
  reads = [];
  Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      if (!boxes().includes(this)) return original.get!.call(this);
      reads.push(boxes().map((b) => b.style.height));
      return 40 + this.value.length;
    },
  });
  // A box without a width is one in a hidden tab.
  Object.defineProperty(HTMLTextAreaElement.prototype, 'offsetWidth', { configurable: true, get: () => 300 });
});
afterEach(() => {
  const proto = HTMLTextAreaElement.prototype as { scrollHeight?: number; offsetWidth?: number };
  delete proto.scrollHeight;
  delete proto.offsetWidth;
});

describe('QuoteEditor: the heights of many descriptions', () => {
  it('are measured together, and only a long one is cut, with a way to see all of it', async () => {
    const lines = [5, 200, 10].map((n, i) => mkLine(`l${i}`, 'blk-1', i, { description: 'x'.repeat(n) }));
    render(<QuoteEditor detail={{ quote, blocks: [mkTable('blk-1', 0, 'Services')], lines }} onChanged={vi.fn()} />);
    await waitFor(() => expect(boxes().map((b) => b.style.height)).toEqual(['45px', '88px', '50px']));
    expect(reads.slice(0, 3)).toEqual([['auto', 'auto', 'auto'], ['auto', 'auto', 'auto'], ['auto', 'auto', 'auto']]);
    expect(screen.getByTestId('quote-line-desc-clamp-toggle-l1')).toBeInTheDocument();
    expect(screen.queryByTestId('quote-line-desc-clamp-toggle-l0')).toBeNull();
  });
});
