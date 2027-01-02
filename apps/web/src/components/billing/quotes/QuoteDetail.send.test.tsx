import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteDetail from './QuoteDetail';
import * as quotesApi from '../../../lib/api/quotes';
import { fetchWithAuth } from '../../../stores/auth';
import type { QuoteDetail as QuoteDetailData, QuoteLine, QuoteSendEmailReason } from './quoteTypes';

// Same auth-mock pattern as QuoteDetail.delete.test.tsx, plus controllable
// tokens so tests can flip the JWT scope the send composer reads (partner
// scope unlocks the signature/Stripe support fetches).
type Perm = { resource: string; action: string };
const state = vi.hoisted(() => ({
  permissions: [] as Perm[],
  tokens: null as { accessToken: string } | null,
}));

vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: Perm[] } }) => unknown) =>
      selector({ user: { permissions: state.permissions } }),
    { getState: () => ({ tokens: state.tokens }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

vi.mock('../../../lib/api/quotes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/api/quotes')>();
  return { ...actual, sendQuote: vi.fn(), scheduleQuoteSend: vi.fn(), cancelScheduledSend: vi.fn() };
});

const resp = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 500, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const line: QuoteLine = {
  id: 'l-1', quoteId: 'q-1', blockId: null, orgId: 'org-1', sourceType: 'manual',
  catalogItemId: null, parentLineId: null, name: null, description: 'Onboarding', quantity: '1',
  unitPrice: '500.00', unitCost: null, sku: null, partNumber: null, taxable: false,
  customerVisible: true, lineTotal: '500.00',
  recurrence: 'one_time', termMonths: null, billingFrequency: null, sortOrder: 0,
  createdAt: '2026-06-01T00:00:00Z',
};

const emptyDraft: QuoteDetailData = {
  quote: {
    id: 'q-1', quoteNumber: null, partnerId: 'p-1', orgId: 'org-1', siteId: null, status: 'draft',
    currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '0.00', taxRate: null,
    taxTotal: '0.00', total: '0.00', oneTimeTotal: '0.00', monthlyRecurringTotal: '0.00',
    annualRecurringTotal: '0.00', dueOnAcceptanceTotal: '0.00', billToName: 'Acme', introNotes: null,
    terms: null, termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
    convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null,
    createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
  blocks: [],
  lines: [],
};

const filledDraft: QuoteDetailData = {
  ...emptyDraft,
  quote: { ...emptyDraft.quote, oneTimeTotal: '500.00', dueOnAcceptanceTotal: '500.00', subtotal: '500.00', total: '500.00' },
  lines: [line],
};

/** Access token whose (unverified) payload claims partner scope — enough for
 *  the composer's client-side getJwtClaims() gate on the support fetches. */
const PARTNER_TOKENS = {
  accessToken: `x.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'p-1' }))}.y`,
};

beforeEach(() => {
  vi.clearAllMocks();
  state.permissions = [{ resource: 'quotes', action: 'send' }];
  state.tokens = null;
  vi.mocked(quotesApi.scheduleQuoteSend).mockResolvedValue(
    resp({ data: { sendScheduledAt: new Date(Date.now() + 30_000).toISOString() } }),
  );
  // The composer's prefill/support fetches, routed by URL (not call order).
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
    if (url.startsWith('/orgs/organizations/')) return resp({ billingContact: { email: 'ap@customer.example' } });
    if (url === '/orgs/partners/me') return resp({ emailSignature: null });
    return resp({}, false);
  });
});

/** Open the composer and wait for the billing-contact prefill (Send stays
 *  disabled until To holds at least one valid address). */
async function openComposer() {
  fireEvent.click(screen.getByTestId('quote-send'));
  await waitFor(() => expect(screen.getByTestId('quote-send-to')).toHaveValue('ap@customer.example'));
}

describe('QuoteDetail — send proposal', () => {
  it('disables Send and shows a hint when the quote has no content', async () => {
    render(<QuoteDetail detail={emptyDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    expect(screen.getByTestId('quote-send')).toBeDisabled();
    expect(screen.getByTestId('quote-send-empty-hint')).toBeInTheDocument();
  });

  it('does not schedule on the first click — it opens a confirm step first', async () => {
    render(<QuoteDetail detail={filledDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('quote-send'));
    await waitFor(() => expect(screen.getByTestId('quote-send-confirm')).toBeInTheDocument());
    // Critical: nothing irreversible may start from the first click.
    expect(quotesApi.scheduleQuoteSend).not.toHaveBeenCalled();
    expect(quotesApi.sendQuote).not.toHaveBeenCalled();
  });

  it('confirm SCHEDULES the delayed send (not an immediate email) and refreshes', async () => {
    const scheduleQuoteSend = vi.mocked(quotesApi.scheduleQuoteSend);
    const onChanged = vi.fn();

    render(<QuoteDetail detail={filledDraft} onChanged={onChanged} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    await openComposer();

    fireEvent.click(screen.getByTestId('quote-send-confirm'));
    await waitFor(() => {
      // Untouched composer → only the (prefilled, user-visible) To list goes out;
      // blank subject/message and the default includePdf are omitted.
      expect(scheduleQuoteSend).toHaveBeenCalledWith('q-1', { to: ['ap@customer.example'] });
      expect(onChanged).toHaveBeenCalled();
    });
    // The undo window means the direct-send endpoint is never hit from here.
    expect(quotesApi.sendQuote).not.toHaveBeenCalled();
  });

  it('confirm shows the "you can still undo" toast, not a sent-success toast', async () => {
    const { showToast } = await import('../../shared/Toast');

    render(<QuoteDetail detail={filledDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    await openComposer();
    fireEvent.click(screen.getByTestId('quote-send-confirm'));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'success',
        message: expect.stringContaining('undo'),
      }));
    });
  });

  it('the draft→sent flip surfaces a WARNING toast when the worker recorded an email failure', async () => {
    const { showToast } = await import('../../shared/Toast');

    // Simulate the countdown's reload landing the flip: same component, quote
    // now Sent with the worker-persisted outcome (e.g. no billing contact —
    // the black hole this regression-guards).
    const { rerender } = render(<QuoteDetail detail={filledDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    rerender(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: { ...filledDraft.quote, status: 'sent', sentAt: '2026-06-01T00:01:00Z', sendEmailReason: 'no_billing_contact' },
      }}
      onChanged={vi.fn()}
    />);

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning',
        message: expect.stringContaining('no email was delivered'),
      }));
    });
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it.each<[QuoteSendEmailReason, string]>([
    ['no_email_service', 'not configured'],
    ['send_failed', 'could not be delivered'],
    ['pdf_render_failed', 'PDF could not be generated'],
    ['send_unconfirmed', 'could not confirm that the email went out'],
  ])('the flip shows a distinct WARNING toast for sendEmailReason %s', async (reason, fragment) => {
    const { showToast } = await import('../../shared/Toast');

    const { rerender } = render(<QuoteDetail detail={filledDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    rerender(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: { ...filledDraft.quote, status: 'sent', sentAt: '2026-06-01T00:01:00Z', sendEmailReason: reason },
      }}
      onChanged={vi.fn()}
    />);

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning',
        message: expect.stringContaining(fragment),
      }));
    });
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('the flip shows the success toast when the email actually went out', async () => {
    const { showToast } = await import('../../shared/Toast');

    const { rerender } = render(<QuoteDetail detail={filledDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    rerender(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: { ...filledDraft.quote, status: 'sent', sentAt: '2026-06-01T00:01:00Z', sendEmailReason: null },
      }}
      onChanged={vi.fn()}
    />);

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    });
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it('a scheduled draft shows the countdown + Undo instead of Send, and Undo cancels', async () => {
    const cancelScheduledSend = vi.mocked(quotesApi.cancelScheduledSend);
    cancelScheduledSend.mockResolvedValue(resp({ data: { canceled: true } }));
    const onChanged = vi.fn();

    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: { ...filledDraft.quote, sendScheduledAt: new Date(Date.now() + 25_000).toISOString() },
      }}
      onChanged={onChanged}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    expect(screen.queryByTestId('quote-send')).not.toBeInTheDocument();
    expect(screen.getByTestId('quote-send-countdown')).toBeInTheDocument();
    // The ticking chip is visual-only (a per-second live region narrated the
    // whole window to screen readers); the one-shot announcement carries the
    // org name in the always-mounted status region.
    expect(screen.getByTestId('quote-send-countdown')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('quote-send-countdown-sr')).toHaveTextContent('Acme');
    // Send now is session-scoped: without a compose in THIS session there are
    // no options to replay, so the button must not be offered — synthesizing
    // send options after a reload would email content the user never reviewed.
    expect(screen.queryByTestId('quote-send-now')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('quote-send-undo'));
    await waitFor(() => {
      expect(cancelScheduledSend).toHaveBeenCalledWith('q-1');
      expect(onChanged).toHaveBeenCalled();
    });
  });

  /** Compose with overrides, confirm (schedules), then land the schedule in
   *  props the way the real app's refetch would — same component instance, so
   *  the session's lastSendOpts survive and Send now renders. Returns the
   *  exact options the schedule call received. */
  async function composeAndSchedule(rerender: ReturnType<typeof render>['rerender'], onChanged: () => void) {
    await openComposer();
    fireEvent.change(screen.getByTestId('quote-send-subject'), { target: { value: 'Custom subject' } });
    fireEvent.click(screen.getByTestId('quote-send-confirm'));
    await waitFor(() => expect(quotesApi.scheduleQuoteSend).toHaveBeenCalledTimes(1));
    const scheduledOpts = vi.mocked(quotesApi.scheduleQuoteSend).mock.calls[0]![1];
    rerender(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: { ...filledDraft.quote, sendScheduledAt: new Date(Date.now() + 25_000).toISOString() },
      }}
      onChanged={onChanged}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-send-now')).toBeInTheDocument());
    return scheduledOpts;
  }

  it('Send now cancels the schedule, then dispatches the SAME composed options exactly once', async () => {
    const cancelScheduledSend = vi.mocked(quotesApi.cancelScheduledSend);
    cancelScheduledSend.mockResolvedValue(resp({ data: { canceled: true } }));
    vi.mocked(quotesApi.sendQuote).mockResolvedValue(resp({ data: {} }));
    const onChanged = vi.fn();

    const { rerender } = render(<QuoteDetail detail={filledDraft} onChanged={onChanged} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());
    const scheduledOpts = await composeAndSchedule(rerender, onChanged);

    fireEvent.click(screen.getByTestId('quote-send-now'));
    await waitFor(() => {
      expect(cancelScheduledSend).toHaveBeenCalledWith('q-1');
      // The immediate dispatch replays EXACTLY what the user reviewed and
      // confirmed — a drift here mails the wrong recipients/subject.
      expect(quotesApi.sendQuote).toHaveBeenCalledWith('q-1', scheduledOpts);
    });
    // No second schedule: cancel→send, never re-schedule.
    expect(quotesApi.scheduleQuoteSend).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalled();
  });

  it('Send now with canceled:false NEVER dispatches a second email, and acknowledges the click', async () => {
    const { showToast } = await import('../../shared/Toast');
    const cancelScheduledSend = vi.mocked(quotesApi.cancelScheduledSend);
    // The window fired server-side first — the worker owns the send. A
    // re-dispatch here would email the customer TWICE.
    cancelScheduledSend.mockResolvedValue(resp({ data: { canceled: false } }));
    const onChanged = vi.fn();

    const { rerender } = render(<QuoteDetail detail={filledDraft} onChanged={onChanged} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());
    await composeAndSchedule(rerender, onChanged);
    // Read again, its time is over and it is still a draft: the worker has it.
    onChanged.mockImplementation(async () => rerender(<QuoteDetail
      detail={{ ...filledDraft, quote: { ...filledDraft.quote, sendScheduledAt: new Date(Date.now() - 2_000).toISOString() } }}
      onChanged={onChanged}
    />));

    fireEvent.click(screen.getByTestId('quote-send-now'));
    await waitFor(() => expect(cancelScheduledSend).toHaveBeenCalledWith('q-1'));
    expect(quotesApi.sendQuote).not.toHaveBeenCalled();
    // The click is acknowledged — the draft→sent flip can land 5-10s later,
    // and a silently re-armed Send button reads as a dead click.
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'success',
        message: expect.stringContaining('on its way'),
      }));
    });
    expect(onChanged).toHaveBeenCalled();
  });

  it('Send now with a cancel that has no answer dispatches nothing and promises neither outcome before the quote is read', async () => {
    const { showToast } = await import('../../shared/Toast');
    const cancelScheduledSend = vi.mocked(quotesApi.cancelScheduledSend);
    // The DELETE dies on the network: it may have been taken back all the same,
    // so neither "will still send" nor "could not send" is known to be true.
    cancelScheduledSend.mockRejectedValue(new Error('network down'));

    const { rerender } = render(<QuoteDetail detail={filledDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());
    await composeAndSchedule(rerender, vi.fn(() => new Promise<void>(() => {})));

    fireEvent.click(screen.getByTestId('quote-send-now'));
    expect(await screen.findByTestId('quote-cancel-not-known')).toHaveTextContent('not known whether the send was canceled');
    expect(quotesApi.sendQuote).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('will still send') }));
  });

  it('a PAST sendScheduledAt on a draft is treated as not scheduled (plain Send shows)', async () => {
    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: { ...filledDraft.quote, sendScheduledAt: new Date(Date.now() - 5_000).toISOString() },
      }}
      onChanged={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    expect(screen.getByTestId('quote-send')).toBeInTheDocument();
    expect(screen.queryByTestId('quote-send-undo')).not.toBeInTheDocument();
  });

  it('forwards a typed personal message to the schedule call', async () => {
    const scheduleQuoteSend = vi.mocked(quotesApi.scheduleQuoteSend);

    render(<QuoteDetail detail={filledDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    await openComposer();
    fireEvent.change(screen.getByTestId('quote-send-message'), { target: { value: 'Thanks for your business!' } });

    fireEvent.click(screen.getByTestId('quote-send-confirm'));
    await waitFor(() =>
      expect(scheduleQuoteSend).toHaveBeenCalledWith('q-1', { to: ['ap@customer.example'], message: 'Thanks for your business!' }),
    );
  });

  it('forwards To/Cc/Subject/includePdf overrides to the schedule call', async () => {
    const scheduleQuoteSend = vi.mocked(quotesApi.scheduleQuoteSend);

    render(<QuoteDetail detail={filledDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    await openComposer();
    fireEvent.change(screen.getByTestId('quote-send-to'), { target: { value: 'a@x.com, b@x.com' } });
    // Cc starts collapsed behind the toggle, like a mail client.
    expect(screen.queryByTestId('quote-send-cc')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('quote-send-cc-toggle'));
    fireEvent.change(screen.getByTestId('quote-send-cc'), { target: { value: 'c@x.com' } });
    fireEvent.change(screen.getByTestId('quote-send-subject'), { target: { value: 'Custom subject' } });
    fireEvent.click(screen.getByTestId('quote-send-include-pdf'));

    fireEvent.click(screen.getByTestId('quote-send-confirm'));
    await waitFor(() =>
      expect(scheduleQuoteSend).toHaveBeenCalledWith('q-1', {
        to: ['a@x.com', 'b@x.com'],
        cc: ['c@x.com'],
        subject: 'Custom subject',
        includePdf: false,
      }),
    );
  });

  it('an invalid To keeps the inline error, and clicking Send focuses the field instead of scheduling', async () => {
    render(<QuoteDetail detail={filledDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    await openComposer();
    fireEvent.change(screen.getByTestId('quote-send-to'), { target: { value: 'not-an-email' } });

    // Send stays ENABLED — its click performs the prerequisite (focus the To
    // field) rather than sitting dead; nothing is scheduled while invalid.
    const confirm = screen.getByTestId('quote-send-confirm');
    expect(confirm).not.toBeDisabled();
    expect(screen.getByTestId('quote-send-to-error')).toHaveTextContent('not-an-email');
    fireEvent.click(confirm);
    expect(quotesApi.scheduleQuoteSend).not.toHaveBeenCalled();
    expect(screen.getByTestId('quote-send-to')).toHaveFocus();
  });

  it('an EMPTY To gets a visible reason on Send click (no silent dead button)', async () => {
    render(<QuoteDetail detail={filledDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    await openComposer();
    fireEvent.change(screen.getByTestId('quote-send-to'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('quote-send-confirm'));

    expect(quotesApi.scheduleQuoteSend).not.toHaveBeenCalled();
    expect(screen.getByTestId('quote-send-to-missing')).toBeInTheDocument();
    expect(screen.getByTestId('quote-send-to')).toHaveFocus();
  });

  it('Undo returning canceled:false shows the too-late WARNING toast (not undo-success)', async () => {
    const { showToast } = await import('../../shared/Toast');
    const cancelScheduledSend = vi.mocked(quotesApi.cancelScheduledSend);
    // The window elapsed server-side between render and the click: nothing was
    // canceled — the proposal already went out.
    cancelScheduledSend.mockResolvedValue(resp({ data: { canceled: false } }));
    const onChanged = vi.fn();

    const page = (over: object) => <QuoteDetail detail={{ ...filledDraft, quote: { ...filledDraft.quote, ...over } }} onChanged={onChanged} />;
    const view = render(page({ sendScheduledAt: new Date(Date.now() + 25_000).toISOString() }));
    // The refresh shows the flipped status.
    onChanged.mockImplementation(async () => view.rerender(page({ status: 'sent' })));
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('quote-send-undo'));
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning',
        message: expect.stringContaining('Too late to undo'),
      }));
      expect(onChanged).toHaveBeenCalled();
    });
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('the post-window poll burst keeps its 2.5s cadence and is bounded (regression: nowMs/refresh in deps)', () => {
    // Guards the effect keying: the poll effect must depend ONLY on the stable
    // windowElapsed boolean. If someone re-adds nowMs (or refresh) to its deps,
    // the 1s countdown ticker tears the interval down every second and only the
    // initial refresh ever fires — the flip is never picked up.
    vi.useFakeTimers();
    // One second per act() call, NOT one big advance: a single bulk advance runs
    // every queued timer before React flushes a single re-render, so a deps-array
    // regression (whose damage is the per-render effect teardown) would never
    // interleave with the ticks and the test would pass vacuously. Stepping makes
    // each 1s tick re-render (and re-run a mis-keyed effect) before the next fire.
    const stepSeconds = (n: number) => {
      for (let i = 0; i < n; i += 1) act(() => { vi.advanceTimersByTime(1_000); });
    };
    try {
      const onChanged = vi.fn();
      render(<QuoteDetail
        detail={{
          ...filledDraft,
          quote: { ...filledDraft.quote, sendScheduledAt: new Date(Date.now() + 2_000).toISOString() },
        }}
        onChanged={onChanged}
      />);
      // Window still live: countdown showing, no polling yet.
      expect(screen.getByTestId('quote-send-countdown')).toBeInTheDocument();
      expect(onChanged).not.toHaveBeenCalled();

      // Cross the window end (the 1s ticker flips windowElapsed): one
      // immediate refresh fires.
      stepSeconds(2);
      expect(onChanged).toHaveBeenCalledTimes(1);

      // The 2.5s cadence keeps firing WHILE the 1s ticker keeps ticking —
      // 10s later at least 3 more polls have landed (t+2.5/5/7.5/10s).
      stepSeconds(10);
      expect(onChanged.mock.calls.length).toBeGreaterThanOrEqual(4);

      // Bounded: the burst caps at 12 cadence polls (+1 immediate) in case the
      // job was lost and the draft→sent flip never comes…
      stepSeconds(33);
      const settled = onChanged.mock.calls.length;
      expect(settled).toBeLessThanOrEqual(13);
      // …and once stopped, it stays stopped.
      stepSeconds(10);
      expect(onChanged).toHaveBeenCalledTimes(settled);
    } finally {
      vi.useRealTimers();
    }
  });

  it('warns when a deposit is configured but Stripe is not connected', async () => {
    // Stripe status arrives on the detail payload (GET /quotes/:id), never via
    // the BILLING_MANAGE-only /partner/stripe-connect endpoint (#3777 F5).
    state.tokens = PARTNER_TOKENS;
    const withDeposit: QuoteDetailData = {
      ...filledDraft,
      quote: { ...filledDraft.quote, depositType: 'percent', depositPercent: '30.00' },
      stripeConnected: false,
    };

    render(<QuoteDetail detail={withDeposit} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    await openComposer();
    await waitFor(() => expect(screen.getByTestId('quote-send-payment-warning')).toBeInTheDocument());
  });
});

describe('QuoteDetail — persisted send-outcome banners', () => {
  it('a draft with a failure marker and a PAST schedule shows the scheduled-send-failed banner', async () => {
    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: {
          ...filledDraft.quote,
          sendEmailReason: 'send_failed',
          sendScheduledAt: new Date(Date.now() - 60_000).toISOString(),
        },
      }}
      onChanged={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    const banner = screen.getByTestId('quote-schedule-send-failed-banner');
    expect(banner).toHaveTextContent('The scheduled send failed');
    expect(banner).toHaveTextContent('still a draft');
    // The sent-but-not-delivered banner belongs to the SENT state only.
    expect(screen.queryByTestId('quote-email-not-delivered-banner')).not.toBeInTheDocument();
  });

  it('a draft with a failure marker and NO schedule still shows the failed banner', async () => {
    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: { ...filledDraft.quote, sendEmailReason: 'send_failed', sendScheduledAt: null },
      }}
      onChanged={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    expect(screen.getByTestId('quote-schedule-send-failed-banner')).toBeInTheDocument();
  });

  it('a LIVE (future) schedule supersedes a stale failure marker — no banner', async () => {
    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: {
          ...filledDraft.quote,
          sendEmailReason: 'send_failed',
          sendScheduledAt: new Date(Date.now() + 25_000).toISOString(),
        },
      }}
      onChanged={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    expect(screen.queryByTestId('quote-schedule-send-failed-banner')).not.toBeInTheDocument();
    // The user is inside a fresh undo window instead.
    expect(screen.getByTestId('quote-send-countdown')).toBeInTheDocument();
  });

  it('a SENT quote with no_billing_contact shows the not-delivered banner with the org-specific copy', async () => {
    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: {
          ...filledDraft.quote,
          status: 'sent',
          sentAt: '2026-06-01T00:01:00Z',
          sendEmailReason: 'no_billing_contact',
        },
      }}
      onChanged={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    const banner = screen.getByTestId('quote-email-not-delivered-banner');
    expect(banner).toHaveTextContent('no email was delivered');
    // The reason-specific copy interpolates the customer name (billToName here).
    expect(banner).toHaveTextContent('Acme has no billing contact email');
    expect(screen.queryByTestId('quote-schedule-send-failed-banner')).not.toBeInTheDocument();
  });

  // #3431: the failure copy told the sender to "share the accept link
  // manually" while naming nothing they could act on. The Copy share link
  // control now exists, so the banner names it — but ONLY when it is actually
  // on screen, otherwise the advice is unfollowable in a new way.
  it('the not-delivered banner names the Copy share link control', async () => {
    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: {
          ...filledDraft.quote,
          status: 'sent',
          sentAt: '2026-06-01T00:01:00Z',
          sendEmailReason: 'send_failed',
        },
      }}
      onChanged={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    const banner = screen.getByTestId('quote-email-not-delivered-banner');
    expect(banner).toHaveTextContent('could not be delivered');
    expect(banner).toHaveTextContent('Copy share link');
    // The named control is genuinely rendered — the hint is not a dead pointer.
    expect(screen.getByTestId('quote-copy-share-link')).toBeInTheDocument();
  });

  it('omits the Copy share link hint when the control is not offered (no quotes:send)', async () => {
    state.permissions = [{ resource: 'quotes', action: 'read' }];
    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: {
          ...filledDraft.quote,
          status: 'sent',
          sentAt: '2026-06-01T00:01:00Z',
          sendEmailReason: 'send_failed',
        },
      }}
      onChanged={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    const banner = screen.getByTestId('quote-email-not-delivered-banner');
    expect(banner).toHaveTextContent('could not be delivered');
    expect(banner).not.toHaveTextContent('Copy share link');
    expect(screen.queryByTestId('quote-copy-share-link')).not.toBeInTheDocument();
  });

  it('omits the Copy share link hint on an EXPIRED sent quote (link cannot be resolved)', async () => {
    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: {
          ...filledDraft.quote,
          status: 'sent',
          sentAt: '2026-06-01T00:01:00Z',
          expiryDate: '2026-06-02',
          sendEmailReason: 'send_failed',
        },
      }}
      onChanged={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    const banner = screen.getByTestId('quote-email-not-delivered-banner');
    expect(banner).not.toHaveTextContent('Copy share link');
    expect(screen.queryByTestId('quote-copy-share-link')).not.toBeInTheDocument();
  });

  // pdf_render_failed covers contract-input load and uploaded-contract merge
  // failures, and the PUBLIC accept page re-runs that same path on every open.
  // Recommending the link for this reason would aim the customer at a page that
  // breaks for the identical cause, so the hint is withheld even though the
  // control is right there.
  it('omits the Copy share link hint for pdf_render_failed even though the control is offered', async () => {
    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: {
          ...filledDraft.quote,
          status: 'sent',
          sentAt: '2026-06-01T00:01:00Z',
          sendEmailReason: 'pdf_render_failed',
        },
      }}
      onChanged={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    const banner = screen.getByTestId('quote-email-not-delivered-banner');
    expect(banner).toHaveTextContent('Check the attached contract files');
    expect(banner).not.toHaveTextContent('Copy share link');
    // The control IS on screen — this exclusion is about the reason code, not
    // about availability.
    expect(screen.getByTestId('quote-copy-share-link')).toBeInTheDocument();
  });

  // The base copy must not promise a manual share on its own: when the hint is
  // suppressed there is no control to follow it with (#3431).
  it('base failure copy no longer instructs an unfollowable manual share', async () => {
    state.permissions = [{ resource: 'quotes', action: 'read' }];
    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: {
          ...filledDraft.quote,
          status: 'sent',
          sentAt: '2026-06-01T00:01:00Z',
          sendEmailReason: 'send_failed',
        },
      }}
      onChanged={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    const banner = screen.getByTestId('quote-email-not-delivered-banner');
    expect(banner).not.toHaveTextContent('manually');
    expect(banner).toHaveTextContent('then resend');
  });

  it('a VIEWED quote retires the banner even with a failure marker still set', async () => {
    render(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: {
          ...filledDraft.quote,
          status: 'viewed',
          sentAt: '2026-06-01T00:01:00Z',
          viewedAt: '2026-06-02T00:00:00Z',
          sendEmailReason: 'no_billing_contact',
        },
      }}
      onChanged={vi.fn()}
    />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());

    // The customer evidently received it — neither banner renders.
    expect(screen.queryByTestId('quote-email-not-delivered-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('quote-schedule-send-failed-banner')).not.toBeInTheDocument();
  });

  it('no banners when sendEmailReason is null (draft or sent)', async () => {
    const { rerender } = render(<QuoteDetail detail={filledDraft} onChanged={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('quote-detail')).toBeInTheDocument());
    expect(screen.queryByTestId('quote-schedule-send-failed-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('quote-email-not-delivered-banner')).not.toBeInTheDocument();

    rerender(<QuoteDetail
      detail={{
        ...filledDraft,
        quote: { ...filledDraft.quote, status: 'sent', sentAt: '2026-06-01T00:01:00Z', sendEmailReason: null },
      }}
      onChanged={vi.fn()}
    />);
    expect(screen.queryByTestId('quote-schedule-send-failed-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('quote-email-not-delivered-banner')).not.toBeInTheDocument();
  });
});
