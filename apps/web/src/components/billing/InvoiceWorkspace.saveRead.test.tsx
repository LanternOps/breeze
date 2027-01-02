/** Issue opens its question with the total that the server worked out after the last save, never the one from before. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

import InvoiceWorkspace from './InvoiceWorkspace';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const line = {
  id: 'line-1', invoiceId: 'inv-1', sourceType: 'manual', parentLineId: null, catalogItemId: null,
  description: 'Consulting', quantity: '2.00', unitPrice: '50.00', costBasis: null, revenueAllocation: null,
  taxable: false, customerVisible: true, lineTotal: '100.00', isUnapprovedTime: false, sortOrder: 1,
};
const invoice = (status: string, over: Record<string, unknown> = {}) => ({
  invoice: {
    id: 'inv-1', invoiceNumber: status === 'draft' ? null : 'INV-0001', orgId: 'org-1', siteId: null, status,
    currencyCode: 'USD', issueDate: '2026-06-01', dueDate: '2026-07-01', sentAt: status === 'draft' ? null : '2026-06-01T00:00:00Z',
    subtotal: '100.00', taxRate: null, taxTotal: '0.00', total: '100.00', amountPaid: '0.00', balance: '100.00',
    billToName: 'Acme', notes: '', termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z', ...over,
  },
  lines: [line],
  stripeConnected: false,
});


const grown = () => {
  const d = invoice('draft', { subtotal: '250.00', total: '250.00', balance: '250.00' });
  return { ...d, lines: [{ ...line, quantity: '5.00', lineTotal: '250.00' }] };
};
const held = () => {
  let answer!: (r: Response) => void;
  const promise = new Promise<Response>((resolve) => { answer = resolve; });
  return { promise, answer };
};

/** The saves and the reads of the page wait here until a test answers them. */
let patch: ReturnType<typeof held>;
let reads: ReturnType<typeof held>[];

async function openAndSave() {
  let first = true;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return patch.promise;
    if (url === '/invoices/inv-1') {
      if (first) { first = false; return json({ data: invoice('draft') }); }
      reads.push(held());
      return reads.at(-1)!.promise;
    }
    return json({ data: [] });
  });
  render(<InvoiceWorkspace id="inv-1" />);
  const qty = await screen.findByTestId('invoice-line-qty-line-1');
  fireEvent.change(qty, { target: { value: '5' } });
  fireEvent.blur(qty);
  await act(async () => patch.answer(json({ data: {} })));
  expect(reads).toHaveLength(1);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  localStorage.clear();
  window.history.replaceState(null, '', '/billing/invoices/inv-1');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
  patch = held();
  reads = [];
});

describe('Issue after a save', () => {
  it.each([
    ['invoice-issue', 'invoice-issue-confirm'],
    ['invoice-issue-send', 'invoice-issue-send-confirm'],
  ])('%s opens once the invoice was read again, with the new total', async (button, confirm) => {
    await openAndSave();
    expect(screen.getByTestId('invoice-issue-saving-hint')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(button));
    await act(async () => {});
    expect(screen.queryByTestId(confirm)).toBeNull();

    await act(async () => reads[0]!.answer(json({ data: grown() })));
    expect(screen.getByTestId(confirm)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent('$250.00');
  });

  it('opens nothing when that read fails: the page says that it may be old', async () => {
    await openAndSave();
    fireEvent.click(screen.getByTestId('invoice-issue'));
    await act(async () => reads[0]!.answer(json({}, 500)));
    expect(screen.queryByTestId('invoice-issue-confirm')).toBeNull();
    expect(screen.queryByTestId('invoice-issue-saving-hint')).toBeNull();
    expect(screen.getByTestId('invoice-stale')).toBeInTheDocument();
    expect(screen.getByTestId('invoice-issue')).toHaveAttribute('aria-disabled', 'true');
  });

  it('waits for the read of the LAST save when two are under way', async () => {
    await openAndSave();
    patch = held();
    const price = screen.getByTestId('invoice-line-price-line-1');
    fireEvent.change(price, { target: { value: '60' } });
    fireEvent.blur(price);
    await act(async () => patch.answer(json({ data: {} })));
    expect(reads).toHaveLength(2);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    await act(async () => reads[0]!.answer(json({ data: invoice('draft') })));
    expect(screen.queryByTestId('invoice-issue-confirm')).toBeNull();
    await act(async () => reads[1]!.answer(json({ data: grown() })));
    expect(screen.getByTestId('invoice-issue-question')).toHaveTextContent('$250.00');
  });

  it('leaves the field free as soon as its save has answered', async () => {
    await openAndSave();
    expect(screen.getByTestId('invoice-line-qty-line-1')).toBeEnabled();
  });
});
