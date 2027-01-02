import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteActions from './QuoteActions';
import type { QuoteDetail } from './quoteTypes';
import ToastContainer from '../../shared/Toast';
import { fetchWithAuth } from '../../../stores/auth';

vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../../../stores/orgStore', () => ({ useOrgStore: (sel: (s: { organizations: unknown[] }) => unknown) => sel({ organizations: [] }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(() => null, { getState: () => ({ tokens: null }) }),
}));

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const lost = () => { throw new TypeError('network'); };
const draft = (sendScheduledAt: string | null = null) => ({
  quote: {
    id: 'q-1', quoteNumber: 'Q-1', partnerId: 'p-1', orgId: 'org-1', siteId: null, status: 'draft', sendScheduledAt,
    currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '100.00', taxRate: null, taxTotal: '0.00', total: '100.00',
    oneTimeTotal: '100.00', monthlyRecurringTotal: '0.00', annualRecurringTotal: '0.00', dueOnAcceptanceTotal: '100.00',
    billToName: 'Acme', introNotes: null, terms: null, termsAndConditions: null, sellerSnapshot: null, acceptedAt: null,
    declinedAt: null, convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null, createdBy: null,
    createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
  blocks: [{ id: 'b-1', quoteId: 'q-1', orgId: 'org-1', blockType: 'line_items', content: {}, sortOrder: 0, createdAt: '' }],
  lines: [{
    id: 'l-1', quoteId: 'q-1', blockId: 'b-1', orgId: 'org-1', sourceType: 'manual', catalogItemId: null, parentLineId: null,
    unitCost: null, sku: null, partNumber: 'P-1', name: 'Support', description: null, quantity: '1.00', unitPrice: '100.00',
    taxable: false, customerVisible: true, lineTotal: '100.00', recurrence: 'one_time', termMonths: null,
    billingFrequency: null, sortOrder: 0, createdAt: '',
  }],
}) as unknown as QuoteDetail;

const UNDO_TEXT = /you can still undo/;
let cancel: () => Promise<Response> | Response;
let dispatch: () => Promise<Response> | Response;
let schedules: () => Promise<Response> | Response;
const onChanged = vi.fn();
const calls = (method: string, end: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([u, i]) => i?.method === method && String(u).endsWith(end)).length;
const toasts = () => screen.queryAllByText(UNDO_TEXT).filter((el) => !el.closest('[data-testid="quote-send-countdown-sr"]'));
/** The visible messages. */
const shown = () => screen.queryAllByTestId('toast').map((el) => el.textContent);
const sends = () => calls('POST', '/send');

beforeEach(() => {
  vi.clearAllMocks();
  cancel = () => json({ data: { canceled: true } });
  dispatch = () => json({ data: {} });
  schedules = () => json({ data: {} });
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'DELETE') return cancel();
    if (init?.method === 'POST' && url.endsWith('/send')) return dispatch();
    if (init?.method === 'POST' && url.endsWith('/schedule-send')) return schedules();
    if (url.startsWith('/orgs/organizations/')) return json({ billingContact: { email: 'ap@example.com' } });
    return json({ data: {} });
  });
});

/** Composes and confirms, then shows the quote as it is scheduled. */
const schedule = async (inMs = 30_000) => {
  const page = (d: QuoteDetail) => <><ToastContainer /><QuoteActions detail={d} variant="header" onChanged={onChanged} /></>;
  const view = render(page(draft()));
  fireEvent.click(screen.getByTestId('quote-send'));
  await waitFor(() => expect(screen.getByTestId('quote-send-to')).toHaveValue('ap@example.com'));
  fireEvent.click(screen.getByTestId('quote-send-confirm'));
  await waitFor(() => expect(screen.queryByTestId('quote-send-to')).toBeNull());
  view.rerender(page(draft(new Date(Date.now() + inMs).toISOString())));
  await waitFor(() => expect(toasts().length).toBeGreaterThan(0));
  return view;
};

describe('the 30 seconds in which a send can be undone', () => {
  it('never shows more than 30 seconds, also when the clock here is behind', async () => {
    await schedule(33_000);
    expect(screen.getByTestId('quote-send-countdown')).toHaveTextContent('Sending in 30s');
  });

  it('"Send now" takes the message "you can still undo" away', async () => {
    await schedule();
    fireEvent.click(screen.getByTestId('quote-send-now'));
    await waitFor(() => expect(sends()).toBe(1));
    expect(toasts()).toHaveLength(0);
  });

  it('Undo takes it away too', async () => {
    await schedule();
    fireEvent.click(screen.getByTestId('quote-send-undo'));
    await waitFor(() => expect(screen.getAllByText(/not sent|undone|cancel/i).length).toBeGreaterThan(0));
    expect(toasts()).toHaveLength(0);
  });

  it('a refused cancellation says that it is sent as scheduled, and dispatches nothing', async () => {
    cancel = () => json({ error: 'no' }, 409);
    await schedule();
    fireEvent.click(screen.getByTestId('quote-send-now'));
    await waitFor(() => expect(screen.getByTestId('quote-send-now')).toBeEnabled());
    expect(shown()).toEqual(['no']);
    expect(sends()).toBe(0);
  });
});

describe('"Send now": what each answer does', () => {
  it.each([['no answer', lost], ['a page of a gateway', () => json('<html>')]])('%s to the cancellation: nothing is dispatched, one message, and the quote is read', async (_n, answer) => {
    cancel = answer;
    await schedule();
    onChanged.mockClear();
    fireEvent.click(screen.getByTestId('quote-send-now'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(sends()).toBe(0);
    // The quote, read again, still counts.
    await waitFor(() => expect(shown()).toEqual([expect.stringContaining('will still send as scheduled')]));
  });

  it('no answer to the send: does not say that it failed, and reads the quote', async () => {
    dispatch = lost;
    await schedule();
    onChanged.mockClear();
    fireEvent.click(screen.getByTestId('quote-send-now'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(shown()).toEqual([]));
    expect(screen.getByTestId('quote-cancel-not-known')).toHaveTextContent('it is not known whether this was sent');
    expect(sends()).toBe(1);
  });

  it('a slow answer: a second press sends nothing', async () => {
    let answer!: (r: Response) => void;
    cancel = () => new Promise<Response>((r) => { answer = r; });
    await schedule();
    fireEvent.click(screen.getByTestId('quote-send-now'));
    await act(async () => {});
    fireEvent.click(screen.getByTestId('quote-send-now'));
    await act(async () => answer(json({ data: { canceled: true } })));
    await waitFor(() => expect(sends()).toBe(1));
    expect(calls('DELETE', '')).toBe(1);
  });
});

describe('a schedule that a colleague made later', () => {
  const page = (d: QuoteDetail) => <><ToastContainer /><QuoteActions detail={d} variant="header" onChanged={onChanged} /></>;
  const soon = () => draft(new Date(Date.now() + 30_000).toISOString());

  it.each([
    ['answered', () => json({ data: { canceled: true } })], ['without an answer', lost],
  ])('after an Undo %s it has no "Send now", which would send the old message of this page', async (_n, answer) => {
    cancel = answer;
    const view = await schedule();
    fireEvent.click(screen.getByTestId('quote-send-undo'));
    await act(async () => {});
    view.rerender(page(draft()));
    await waitFor(() => expect(shown()).toEqual(['Send canceled — the quote is still a draft.']), { timeout: 4_500 });
    view.rerender(page(soon()));
    expect(screen.getByTestId('quote-send-undo')).toBeInTheDocument();
    expect(screen.queryByTestId('quote-send-now')).toBeNull();
  });

  it('after a refused send it has none either', async () => {
    const view = render(page(draft()));
    fireEvent.click(screen.getByTestId('quote-send'));
    await waitFor(() => expect(screen.getByTestId('quote-send-to')).toHaveValue('ap@example.com'));
    schedules = () => json({ error: 'It is scheduled already' }, 409);
    fireEvent.click(screen.getByTestId('quote-send-confirm'));
    await waitFor(() => expect(shown()).toEqual(['It is scheduled already']));
    view.rerender(page(soon()));
    expect(screen.getByTestId('quote-send-undo')).toBeInTheDocument();
    expect(screen.queryByTestId('quote-send-now')).toBeNull();
  });
});
