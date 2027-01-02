// A draft with 2,000 lines took a minute to open: each row set the height of its description
// and read it back, and the browser laid out the whole page for every one.
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import InvoiceEditor from './InvoiceEditor';
import type { InvoiceDetail } from './invoiceTypes';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const line = (id: string, name: string | null, over: Partial<InvoiceDetail['lines'][number]> = {}): InvoiceDetail['lines'][number] => ({
  id, invoiceId: 'inv-1', sourceType: 'manual', parentLineId: null, catalogItemId: null,
  name, description: null, quantity: '2.00', unitPrice: '50.00', costBasis: null, revenueAllocation: null,
  taxable: false, customerVisible: true, lineTotal: '100.00', isUnapprovedTime: false, sortOrder: 1, deviceCount: 0, ...over,
});

const draft = (lines: InvoiceDetail['lines']): InvoiceDetail => ({
  autopay: null,
  invoice: {
    id: 'inv-1', invoiceNumber: null, orgId: 'org-1', siteId: null, status: 'draft',
    currencyCode: 'USD', issueDate: null, dueDate: null, sentAt: null, subtotal: '100.00', taxRate: null,
    taxTotal: '0.00', total: '100.00', amountPaid: '0.00', balance: '100.00', billToName: 'Acme',
    notes: '', termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z',
  },
  lines,
});


/** The height of every description box at the moment that one is read. */
let reads: string[][];
const boxes = () => [...document.querySelectorAll<HTMLTextAreaElement>('[data-testid^="invoice-line-desc-l"]')];
const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')!;

beforeEach(() => {
  vi.clearAllMocks();
  reads = [];
  fetchMock.mockImplementation(async () => json({ data: [] }));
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

const LINES = ['l1', 'l2', 'l3'].map((id, i) => line(id, `Work ${i}`, { description: 'x'.repeat(i * 10), sortOrder: i }));

describe('InvoiceEditor: the heights of many descriptions', () => {
  it('are measured together, and each box gets its own', async () => {
    render(<InvoiceEditor detail={draft(LINES)} onChanged={vi.fn()} />);
    await screen.findByTestId('invoice-line-desc-l3');
    expect(reads).toEqual([['auto', 'auto', 'auto'], ['auto', 'auto', 'auto'], ['auto', 'auto', 'auto']]);
    expect(boxes().map((b) => b.style.height)).toEqual(['40px', '50px', '60px']);
  });

  it('a box that is typed in is measured alone, at once', async () => {
    render(<InvoiceEditor detail={draft(LINES)} onChanged={vi.fn()} />);
    const box = await screen.findByTestId('invoice-line-desc-l1');
    reads = [];
    box.focus();
    fireEvent.change(box, { target: { value: 'y'.repeat(25) } });
    expect(reads).toEqual([['auto', '50px', '60px']]);
    expect(box.style.height).toBe('65px');
  });
});
