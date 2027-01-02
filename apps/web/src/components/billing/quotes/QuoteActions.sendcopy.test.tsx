import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ActionError } from '../../../lib/runAction';
import QuoteActions from './QuoteActions';
import type { QuoteDetail as QuoteDetailData } from './quoteTypes';
import { cancelScheduledSend, sendQuote } from '../../../lib/api/quotes';

// The post-send success toast should tell the seller "what happens next" — that
// the proposal will move to Viewed and Accepted on its own as the customer opens
// and signs — instead of a bare "Proposal sent". Since the undo-send window, the
// composer confirm only SCHEDULES (with its own undo-hint toast); the lifecycle
// copy fires when the draft→sent flip lands in a reload.
const runAction = vi.hoisted(() => vi.fn(async (opts: { request: () => Promise<unknown> }) => opts.request()));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/runAction', async (original) => ({ ...(await original<typeof import('../../../lib/runAction')>()), runAction, handleActionError: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast }));
vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../../../stores/orgStore', () => ({ useOrgStore: (sel: (s: { organizations: unknown[] }) => unknown) => sel({ organizations: [] }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
// fetchWithAuth serves the composer's billing-contact prefill (Send stays
// disabled until To is valid); tokens: null keeps the composer org-scoped so
// the partner-only signature/Stripe fetches are skipped.
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(async () =>
    ({ ok: true, json: async () => ({ billingContact: { email: 'ap@customer.example' } }) }) as unknown as Response),
  useAuthStore: { getState: () => ({ tokens: null }) },
}));
vi.mock('../../../lib/api/quotes', () => ({
  sendQuote: vi.fn(),
  scheduleQuoteSend: vi.fn().mockResolvedValue({ data: { sendScheduledAt: '2099-01-01T00:00:00Z' } }),
  cancelScheduledSend: vi.fn(),
  deleteQuote: vi.fn(),
  quotePdfUrl: vi.fn().mockReturnValue('/quotes/q-1/pdf'),
}));

function draft(extra: Partial<QuoteDetailData['quote']> = {}): QuoteDetailData {
  return {
    quote: {
      id: 'q-1', quoteNumber: null, partnerId: 'p-1', orgId: 'org-1', siteId: null, status: 'draft',
      currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '0.00', taxRate: null,
      taxTotal: '0.00', total: '0.00', oneTimeTotal: '0.00', monthlyRecurringTotal: '0.00',
      annualRecurringTotal: '0.00', dueOnAcceptanceTotal: '0.00', billToName: 'Acme Inc.', introNotes: null,
      terms: null, termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
      convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null,
      createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...extra,
    },
    blocks: [{ id: 'b-1', quoteId: 'q-1', orgId: 'org-1', blockType: 'line_items', content: {}, sortOrder: 0, createdAt: '2026-06-01T00:00:00Z' }],
    // Send gates on customer-visible LINES — a sendable fixture needs one.
    lines: [{
      id: 'l-1', quoteId: 'q-1', blockId: 'b-1', orgId: 'org-1', sourceType: 'manual',
      catalogItemId: null, parentLineId: null, unitCost: null, sku: null, partNumber: null,
      name: 'Support', description: null, quantity: '1.00', unitPrice: '100.00', taxable: false,
      customerVisible: true, lineTotal: '100.00', recurrence: 'one_time', termMonths: null,
      billingFrequency: null, sortOrder: 0, createdAt: '2026-06-01T00:00:00Z',
    }],
  };
}

beforeEach(() => vi.clearAllMocks());

describe('QuoteActions — post-send success copy', () => {
  it('warns once with every device-set count drift returned by Send now', async () => {
    vi.mocked(cancelScheduledSend).mockResolvedValue({ data: { canceled: true } } as never);
    vi.mocked(sendQuote).mockResolvedValue({
      data: {
        deviceSetDrift: [
          { lineId: 'l-1', description: 'Servers', storedQuantity: '12.00', liveQuantity: 15 },
          { lineId: 'l-2', description: 'VIP laptops', storedQuantity: '8.00', liveQuantity: null, error: 'GROUP_EVALUATION_FAILED' },
        ],
      },
    } as never);
    const onChanged = vi.fn();
    const view = render(<QuoteActions detail={draft()} onChanged={onChanged} variant="rail" />);

    fireEvent.click(screen.getByTestId('quote-send'));
    await waitFor(() => expect(screen.getByTestId('quote-send-to')).toHaveValue('ap@customer.example'));
    fireEvent.click(screen.getByTestId('quote-send-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());

    view.rerender(<QuoteActions
      detail={draft({ sendScheduledAt: '2099-01-01T00:00:00Z' })}
      onChanged={onChanged}
      variant="rail"
    />);
    fireEvent.click(await screen.findByTestId('quote-send-now'));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: '2 line(s) no longer match the live device count: Servers: 12.00 → 15; VIP laptops: GROUP_EVALUATION_FAILED',
    }));
  });

  it.each([[true, 1], [false, 0]])('Send now lets a waiting removal go first (taken: %s)', async (taken, sends) => {
    vi.mocked(cancelScheduledSend).mockResolvedValue({ data: { canceled: true } } as never);
    vi.mocked(sendQuote).mockResolvedValue({ data: {} } as never);
    let answer!: (ok: boolean) => void;
    const sendRemovals = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const props = { onChanged: vi.fn(), variant: 'rail' as const, sendRemovals };
    const view = render(<QuoteActions detail={draft()} {...props} />);
    fireEvent.click(screen.getByTestId('quote-send'));
    await waitFor(() => expect(screen.getByTestId('quote-send-to')).toHaveValue('ap@customer.example'));
    fireEvent.click(screen.getByTestId('quote-send-confirm'));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
    view.rerender(<QuoteActions detail={draft({ sendScheduledAt: '2099-01-01T00:00:00Z' })} {...props} />);

    const sendNow = await screen.findByTestId('quote-send-now');
    fireEvent.click(sendNow);
    await waitFor(() => expect(sendRemovals).toHaveBeenCalledTimes(1));
    fireEvent.click(sendNow);
    expect(sendRemovals).toHaveBeenCalledTimes(1);
    expect(cancelScheduledSend).not.toHaveBeenCalled();
    answer(taken);
    await waitFor(() => expect(sendNow).toBeEnabled());
    expect(cancelScheduledSend).toHaveBeenCalledTimes(sends);
    expect(sendQuote).toHaveBeenCalledTimes(sends);
  });

  it('a waiting removal goes before the scheduled send, and not as long as Undo has its time', () => {
    vi.useFakeTimers({ now: new Date('2026-06-01T10:00:00Z') });
    try {
      const sendRemovals = vi.fn(async () => true);
      const props = { onChanged: vi.fn(), variant: 'rail' as const, sendRemovals };
      const scheduled = draft({ sendScheduledAt: '2026-06-01T10:00:30Z' });
      const view = render(<QuoteActions detail={scheduled} {...props} savePending />);
      act(() => { vi.advanceTimersByTime(19_000); });
      expect(sendRemovals).not.toHaveBeenCalled();
      act(() => { vi.advanceTimersByTime(3_000); });
      expect(sendRemovals).toHaveBeenCalled();
      // Nothing waits: nothing is asked. A line removed in the last seconds is.
      view.rerender(<QuoteActions detail={scheduled} {...props} savePending={false} />);
      sendRemovals.mockClear();
      act(() => { vi.advanceTimersByTime(3_000); });
      expect(sendRemovals).not.toHaveBeenCalled();
      view.rerender(<QuoteActions detail={scheduled} {...props} savePending />);
      expect(sendRemovals).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[120_000], [-120_000]])('a waiting removal goes before the send also when the server is %i ms ahead', (serverAheadMs) => {
    vi.useFakeTimers({ now: new Date('2026-06-01T10:00:00Z') });
    try {
      const sendRemovals = vi.fn(async () => true);
      const sendScheduledAt = new Date(Date.now() + serverAheadMs + 30_000).toISOString();
      render(<QuoteActions detail={draft({ sendScheduledAt })} onChanged={vi.fn()} variant="rail" sendRemovals={sendRemovals} savePending serverAheadMs={serverAheadMs} />);
      act(() => { vi.advanceTimersByTime(19_000); });
      expect(sendRemovals).not.toHaveBeenCalled();
      act(() => { vi.advanceTimersByTime(3_000); });
      expect(sendRemovals).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a removal that is refused takes the scheduled send back, once', async () => {
    vi.useFakeTimers({ now: new Date('2026-06-01T10:00:00Z') });
    try {
      vi.mocked(cancelScheduledSend).mockResolvedValue({ data: { canceled: true } } as never);
      const sendRemovals = vi.fn(async () => false);
      render(<QuoteActions detail={draft({ sendScheduledAt: '2026-06-01T10:00:30Z' })} onChanged={vi.fn()} variant="rail" sendRemovals={sendRemovals} savePending />);
      await act(async () => { await vi.advanceTimersByTimeAsync(19_000); });
      expect(cancelScheduledSend).not.toHaveBeenCalled();
      for (let second = 0; second < 5; second += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(sendRemovals.mock.calls.length).toBeGreaterThan(1);
      expect(cancelScheduledSend).toHaveBeenCalledTimes(1);
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not try again when the quote shows that the send was taken back, though no answer came', async () => {
    vi.useFakeTimers({ now: new Date('2026-06-01T10:00:00Z') });
    try {
      vi.mocked(cancelScheduledSend).mockReset().mockRejectedValue(new ActionError('no connection', 0));
      showToast.mockClear();
      const page = (sendScheduledAt: string | null) => <QuoteActions detail={draft({ sendScheduledAt })} onChanged={onChanged} variant="rail" sendRemovals={async () => false} savePending />;
      const onChanged: () => Promise<void> = async () => view.rerender(page(null));
      const view = render(page('2026-06-01T10:00:30Z'));
      for (let second = 0; second < 29; second += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(cancelScheduledSend).toHaveBeenCalledTimes(1);
      expect(showToast.mock.calls.map(([toast]) => toast.message)).toEqual(['Send canceled — the quote is still a draft.']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tries once more when the scheduled send could not be taken back', async () => {
    vi.useFakeTimers({ now: new Date('2026-06-01T10:00:00Z') });
    try {
      vi.mocked(cancelScheduledSend).mockClear();
      vi.mocked(cancelScheduledSend).mockRejectedValueOnce(new ActionError('no connection', 0)).mockResolvedValue({ data: { canceled: true } } as never);
      const sendRemovals = vi.fn(async () => false);
      render(<QuoteActions detail={draft({ sendScheduledAt: '2026-06-01T10:00:30Z' })} onChanged={vi.fn()} variant="rail" sendRemovals={sendRemovals} savePending />);
      for (let second = 0; second < 29; second += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(cancelScheduledSend).toHaveBeenCalledTimes(2);
      expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'success' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('confirm shows the undo-window toast with the customer name', async () => {
    render(<QuoteActions detail={draft()} onChanged={vi.fn()} variant="rail" />);
    fireEvent.click(screen.getByTestId('quote-send'));
    // Send unlocks once the billing-contact prefill lands in To.
    await waitFor(() => expect(screen.getByTestId('quote-send-to')).toHaveValue('ap@customer.example'));
    fireEvent.click(screen.getByTestId('quote-send-confirm'));

    await waitFor(() => expect(runAction).toHaveBeenCalled());
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'success',
        message: 'Sending to Acme Inc. in 30 seconds — you can still undo.',
      })),
    );
  });

  it('the draft→sent flip advertises the auto Viewed/Accepted lifecycle with the customer name', async () => {
    const { rerender } = render(<QuoteActions detail={draft()} onChanged={vi.fn()} variant="rail" />);

    rerender(<QuoteActions
      detail={draft({ status: 'sent', sentAt: '2026-06-01T00:01:00Z', sendEmailReason: null })}
      onChanged={vi.fn()}
      variant="rail"
    />);

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith({
        type: 'success',
        message: "Proposal sent — we'll mark it Viewed and Accepted as Acme Inc. opens and signs.",
      }),
    );
  });
});
