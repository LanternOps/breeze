/** Send opens its window with the total that the server worked out after the last save, never the one from before. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

import QuoteWorkspace from './QuoteWorkspace';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const line = {
  id: 'ql-1', quoteId: 'q-1', blockId: 'b-1', catalogItemId: null, name: 'Consulting', description: 'Consulting', quantity: '1.00',
  unitPrice: '100.00', unitCost: null, taxable: false, customerVisible: true, recurrence: 'one_time', lineTotal: '100.00', sortOrder: 0,
};
const quote = (status: string, over: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => ({
  quote: {
    id: 'q-1', quoteNumber: 'Q-2026-0001', partnerId: 'p-1', orgId: 'org-1', siteId: null, title: 'New laptops',
    status, currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '100.00',
    taxRate: null, taxTotal: '0.00', total: '100.00', oneTimeTotal: '100.00', monthlyRecurringTotal: '0.00',
    annualRecurringTotal: '0.00', billToName: 'Acme', introNotes: null, terms: null,
    termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
    convertedAt: null, convertedInvoiceId: null, sentAt: status === 'draft' ? null : '2026-06-01T00:00:00Z', viewedAt: null,
    createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...over,
  },
  blocks: [{ id: 'b-1', quoteId: 'q-1', blockType: 'line_items', sortOrder: 0, content: {} }],
  lines: [line],
  ...rest,
});


const withTotal = (total: string) => quote('draft', { subtotal: total, total, oneTimeTotal: total });
const held = () => {
  let answer!: (r: Response) => void;
  const promise = new Promise<Response>((resolve) => { answer = resolve; });
  return { promise, answer };
};
let reads: ReturnType<typeof held>[];
const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const message = () => screen.getByRole('dialog');

async function open() {
  let first = true;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') return json({ data: {} });
    if (url === '/quotes/q-1') {
      if (first) { first = false; return json({ data: withTotal('100.00') }); }
      reads.push(held());
      return reads.at(-1)!.promise;
    }
    return json({ data: [] });
  });
  render(<QuoteWorkspace id="q-1" />);
  await settle();
}
/** Types into a field and leaves it; its save answers at once. */
async function save(testId: string, value: string) {
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
  fireEvent.blur(screen.getByTestId(testId));
  await settle();
}
const answer = (n: number, total: string) => act(async () => { reads[n]!.answer(json({ data: withTotal(total) })); });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  localStorage.clear();
  window.history.replaceState(null, '', '/billing/quotes/q-1');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
  reads = [];
});
afterEach(() => { vi.useRealTimers(); });

describe('Send after a save', () => {
  it.each([
    ['a line', 'quote-line-qty-ql-1', '5'],
    ['the title', 'quote-title', 'New screens'],
  ])('of %s opens once the quote was read again, with the new total', async (_what, field, value) => {
    await open();
    await save(field, value);
    expect(reads).toHaveLength(1);
    expect(screen.getByTestId('quote-send-saving-hint')).toBeInTheDocument();
    // The field itself is free again.
    expect(screen.getByTestId(field)).toBeEnabled();
    fireEvent.click(screen.getByTestId('quote-send'));
    await settle();
    expect(screen.queryByTestId('quote-send-to')).toBeNull();
    await answer(0, '500.00');
    expect(message()).toHaveTextContent('$500.00');
  });

  it('counts a read that is still to come', async () => {
    await open();
    await save('quote-line-qty-ql-1', '5');
    // The second save falls into the 300 ms in which the editor collects its reads.
    await save('quote-line-price-ql-1', '120');
    expect(reads).toHaveLength(1);
    await answer(0, '500.00');
    fireEvent.click(screen.getByTestId('quote-send'));
    await settle();
    expect(screen.queryByTestId('quote-send-to')).toBeNull();
    await settle(300);
    expect(reads).toHaveLength(2);
    expect(screen.queryByTestId('quote-send-to')).toBeNull();
    await answer(1, '600.00');
    expect(message()).toHaveTextContent('$600.00');
  });

  it('opens nothing when that read fails: the page says that it may be old', async () => {
    await open();
    await save('quote-line-qty-ql-1', '5');
    fireEvent.click(screen.getByTestId('quote-send'));
    await act(async () => { reads[0]!.answer(json({}, 500)); });
    expect(screen.queryByTestId('quote-send-to')).toBeNull();
    expect(screen.getByTestId('quote-stale')).toBeInTheDocument();
    expect(screen.getByTestId('quote-send')).toBeDisabled();
  });
});

describe('Accept on behalf after a removal', () => {
  it('waits out the undo time of the line, its deletion and the read after it', async () => {
    await open();
    expect(screen.getByTestId('quote-accept-on-behalf')).toBeEnabled();
    fireEvent.click(screen.getByTestId('quote-line-actions-ql-1'));
    fireEvent.click(screen.getByTestId('quote-line-remove-ql-1'));
    fireEvent.click(screen.getByTestId('quote-line-remove-confirm'));
    await settle();
    const accept = screen.getByTestId('quote-accept-on-behalf');
    expect(accept).toBeDisabled();
    expect(accept).toHaveAccessibleDescription(screen.getByTestId('quote-send-saving-hint').textContent!);
    fireEvent.click(accept);
    expect(screen.queryByTestId('accept-on-behalf-submit')).toBeNull();
    await settle(60_000);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true);
    expect(accept).toBeDisabled();
    await act(async () => { reads[0]!.answer(json({ data: quote('draft', {}, { lines: [{ ...line, id: 'ql-2' }] }) })); });
    expect(accept).toBeEnabled();
  });
});
