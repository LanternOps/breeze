import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';

let canManageBilling = true;
// #8133: time_entries:write gates the Delete action separately from billing.
let canWriteTime = true;
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ can: (_r: string, action: string) => (action === 'write' ? canWriteTime : canManageBilling) }),
}));
beforeEach(() => { canManageBilling = true; canWriteTime = true; });
const fetchWithAuth = vi.fn();
const authToken = vi.hoisted(() => ({ value: null as string | null }));
const tokenFor = (scope: string) => `h.${btoa(JSON.stringify({ scope }))}.s`;
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign(
    (sel: (s: unknown) => unknown) => sel({ tokens: authToken.value ? { accessToken: authToken.value } : null }),
    { getState: () => ({ tokens: authToken.value ? { accessToken: authToken.value } : null }) },
  ),
}));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

import { expectReady, expectWaiting } from '../../testUtils/waitingButton';
import TicketTimeBilling from './TicketTimeBilling';
import { resetWorkTypeCache } from '../shared/WorkTypeSelect';
import { BILLING_CHANGED_EVENT, TIMER_CHANGED_EVENT } from '../../lib/timerActions';

const summary = {
  time: { totalMinutes: 90, billableMinutes: 60, billableAmounts: [{ currencyCode: 'EUR', amount: '150.00' }] },
  parts: { partsCount: 2, billableTotals: [{ currencyCode: 'EUR', amount: '49.98' }, { currencyCode: 'USD', amount: '12.00' }] },
};
const entries = [{ id: 'te-1', startedAt: '2026-06-12T09:00:00Z', endedAt: '2026-06-12T09:45:00Z', durationMinutes: 45, description: 'diag', isBillable: true, userName: 'Todd', ticketNumber: null, ticketSubject: null, ticketId: 'tk-1', isApproved: false }];
const route = (url: string) => {
  if (url === '/billing-profiles/work-types') return { ok: true, json: async () => ({ workTypes: [{ id: 'wt-1', name: 'Remote', isActive: true }, { id: 'wt-2', name: 'On-site', isActive: true }] }) } as Response;
  if (url.startsWith('/tickets/tk-1/billing-summary')) return { ok: true, status: 200, json: async () => ({ data: summary }) } as Response;
  if (url.startsWith('/tickets/tk-1/time-entries')) return { ok: true, status: 200, json: async () => ({ data: entries, total: 1 }) } as Response;
  return { ok: true, status: 200, json: async () => ({ data: {} }) } as Response;
};

beforeEach(() => { resetWorkTypeCache(); fetchWithAuth.mockReset(); fetchWithAuth.mockImplementation(async (url: string) => route(url)); });

describe('TicketTimeBilling', () => {
  it('renders totals from the billing summary', async () => {
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect((await screen.findByTestId('ticket-billing-time-total')).textContent).toContain('1h 30m');
    expect(screen.getByTestId('ticket-billing-amount').textContent).toContain('€150.00');
    expect(screen.getByTestId('ticket-billing-amount').textContent).not.toContain('$');
    expect(screen.getByTestId('ticket-billing-amount-EUR').textContent).toContain('€150.00');
    // Parts span two currencies → one chip per currency, never a summed total.
    const parts = screen.getByTestId('ticket-billing-parts-total');
    expect(parts.textContent).toContain('€49.98');
    expect(parts.textContent).toContain('$12.00');
    expect(parts.textContent).not.toContain('61.98');
    expect(screen.getByTestId('ticket-billing-parts-total-EUR').textContent).toBe('€49.98');
    expect(screen.getByTestId('ticket-billing-parts-total-USD').textContent).toBe('$12.00');
  });

  // W06 (#3900): the SAME badge the timesheet renders, from the same helper, so
  // the two surfaces cannot disagree about what a provenance value is called.
  it('shows a provenance badge in the rail for a non-manual entry and none for manual', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/tickets/tk-1/time-entries')) {
        return { ok: true, status: 200, json: async () => ({ data: [
          { ...entries[0], id: 'e1', source: 'support_session' },
          { ...entries[0], id: 'e2', source: 'manual' },
          { ...entries[0], id: 'e3' },
        ], total: 3 }) } as Response;
      }
      return route(url);
    });
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect((await screen.findByTestId('time-entry-source-e1')).textContent).toBe('From Quick Support');
    expect(screen.queryByTestId('time-entry-source-e2')).toBeNull();
    expect(screen.queryByTestId('time-entry-source-e3')).toBeNull();
  });

  // #6466: a billable entry with no hourly rate still counts toward
  // billableMinutes (the minimum/rounding SQL doesn't filter on rate), but the
  // money aggregate does — so the panel must not show inflated billable hours
  // beside a blank amount with no explanation. missingRateCount says why.
  it('shows a no-rate indicator when billable minutes have no hourly rate', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/tickets/tk-1/billing-summary')) {
        return { ok: true, status: 200, json: async () => ({ data: {
          time: { totalMinutes: 90, billableMinutes: 30, billableAmounts: [], missingRateCount: 1 },
          parts: { partsCount: 0, billableTotals: [] },
        } }) } as Response;
      }
      return route(url);
    });
    render(<TicketTimeBilling ticketId="tk-1" />);
    // The exact bug reported in #6466: inflated hours beside a blank amount,
    // now paired with an explicit reason instead of no explanation at all.
    expect((await screen.findByTestId('ticket-billing-time-billable')).textContent).toContain('30m');
    expect(screen.getByTestId('ticket-billing-amount').textContent).toBe('—');
    const indicator = await screen.findByTestId('ticket-billing-missing-rate');
    expect(indicator.textContent).toContain('1');
  });

  it('renders no missing-rate indicator when every billable entry has a rate', async () => {
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-time-billable');
    expect(screen.queryByTestId('ticket-billing-missing-rate')).toBeNull();
  });

  // Pins the plural form so a future edit to only one of the _one/_other
  // locale keys (content drift, not a selection bug) shows up as a failure.
  it('pluralizes the no-rate indicator for more than one entry', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/tickets/tk-1/billing-summary')) {
        return { ok: true, status: 200, json: async () => ({ data: {
          time: { totalMinutes: 90, billableMinutes: 30, billableAmounts: [], missingRateCount: 2 },
          parts: { partsCount: 0, billableTotals: [] },
        } }) } as Response;
      }
      return route(url);
    });
    render(<TicketTimeBilling ticketId="tk-1" />);
    const indicator = await screen.findByTestId('ticket-billing-missing-rate');
    expect(indicator.textContent).toBe('2 entries have no hourly rate — not counted in the amount above');
  });

  // BQ-4: the note names what "the amount above" is — it must actually render
  // above the amount, not before it in DOM order (which put it above the
  // Time Amount row it refers to).
  it('renders the missing-rate note below the Time Amount row it refers to', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/tickets/tk-1/billing-summary')) {
        return { ok: true, status: 200, json: async () => ({ data: {
          time: { totalMinutes: 90, billableMinutes: 30, billableAmounts: [], missingRateCount: 1 },
          parts: { partsCount: 0, billableTotals: [] },
        } }) } as Response;
      }
      return route(url);
    });
    render(<TicketTimeBilling ticketId="tk-1" />);
    const amountRow = await screen.findByTestId('ticket-billing-amount');
    const note = await screen.findByTestId('ticket-billing-missing-rate');
    // DOCUMENT_POSITION_FOLLOWING (4) means `note` comes after `amountRow`.
    expect(amountRow.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders a dash (not $0.00) when a summary carries no money', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/tickets/tk-1/billing-summary')) {
        return { ok: true, status: 200, json: async () => ({ data: { time: { totalMinutes: 30, billableMinutes: 0, billableAmounts: [] }, parts: { partsCount: 0, billableTotals: [] } } }) } as Response;
      }
      return route(url);
    });
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect((await screen.findByTestId('ticket-billing-amount')).textContent).toBe('—');
    expect(screen.getByTestId('ticket-billing-parts-total').textContent).toBe('—');
    expect(screen.getByTestId('ticket-time-billing').textContent).not.toContain('$');
  });

  it('starts a timer scoped to the ticket', async () => {
    render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-start-timer'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/start', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ ticketId: 'tk-1' })
    })));
  });

  it('#8604: quick-add tells the tech the note prints on the invoice', async () => {
    render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
    expect(screen.getByTestId('time-entry-note-invoice-cue')).toHaveTextContent(/on their invoice/i);
  });

  describe('a lost start that cannot be looked up', () => {
    beforeEach(() => { showToast.mockReset(); });
    const notKnown = 'No answer came back, so it is not known whether the timer was started.';
    let broken: boolean;
    const startLost = async () => {
      broken = false;
      let asked = false;
      fetchWithAuth.mockImplementation(async (url: string) => {
        if (url === '/time-entries/start') { broken = asked = true; throw new TypeError('Failed to fetch'); }
        if (url === '/time-entries/running') {
          if (broken) throw new TypeError('Failed to fetch');
          return { ok: true, status: 200, json: async () => ({ data: asked ? { id: 'te-9', ticketId: 'tk-1', startedAt: '2026-06-15T08:00:00.000Z' } : null }) } as Response;
        }
        return route(url);
      });
      const view = render(<TicketTimeBilling ticketId="tk-1" />);
      const button = await screen.findByTestId('ticket-billing-start-timer');
      button.focus();
      fireEvent.click(button);
      await screen.findByTestId('ticket-billing-start-check-again');
      return view;
    };
    const started = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/time-entries/start').length;

    it('the reason stands at the button that waits, and no message says it as well', async () => {
      await startLost();
      const button = screen.getByTestId('ticket-billing-start-timer');
      const notice = screen.getByTestId('ticket-billing-start-not-known');
      expect(notice).toHaveTextContent(notKnown);
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAttribute('aria-describedby', notice.id);
      expect(button).toHaveFocus();
      fireEvent.click(button);
      expect(started()).toBe(1);
      expect(showToast).not.toHaveBeenCalled();
      broken = false;
      screen.getByTestId('ticket-billing-start-check-again').focus();
      fireEvent.click(screen.getByTestId('ticket-billing-start-check-again'));
      await waitFor(() => expect(screen.queryByTestId('ticket-billing-start-not-known')).toBeNull());
      expect(showToast.mock.calls.map(([m]) => (m as { message: string }).message)).toEqual(['Timer started']);
      expect(button).toHaveFocus();
      expect(button).not.toHaveAttribute('aria-describedby');
    });

    it('the person leaves: then a message says it, with Retry', async () => {
      const view = await startLost();
      view.unmount();
      expect(showToast.mock.calls).toEqual([[expect.objectContaining({ type: 'warning', message: notKnown, action: expect.objectContaining({ label: 'Retry' }) })]]);
      broken = false;
      await act(async () => { (showToast.mock.calls[0]![0] as { action: { onClick(): void } }).action.onClick(); });
      await waitFor(() => expect(showToast).toHaveBeenLastCalledWith({ type: 'success', message: 'Timer started' }));
    });
  });

  it('quick-add posts a manual entry with computed start/end', async () => {
    render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
    fireEvent.change(screen.getByTestId('ticket-billing-quick-add-minutes'), { target: { value: '30' } });
    fireEvent.change(screen.getByTestId('ticket-billing-quick-add-description'), { target: { value: 'patched' } });
    fireEvent.click(screen.getByTestId('ticket-billing-quick-add-submit'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((args) => args[0] === '/time-entries');
      expect(call).toBeTruthy();
      const body = JSON.parse((call![1] as RequestInit).body as string);
      expect(body.ticketId).toBe('tk-1');
      expect(body.description).toBe('patched');
      expect(new Date(body.endedAt).getTime() - new Date(body.startedAt).getTime()).toBe(30 * 60_000);
    });
  });

  // #5321: the quick-add offered no rate, so an entry landed with hourly_rate
  // NULL and "Create invoice" then 409'd (ALL_MISSING_RATE) for every one.
  describe('quick-add rate (#5321)', () => {
    const withDefaults = (defaults: unknown) => async (url: string) => {
      if (url.startsWith('/tickets/tk-1/billing-summary')) {
        return { ok: true, status: 200, json: async () => ({ data: { ...summary, defaults } }) } as Response;
      }
      return route(url);
    };

    it('prefills the resolved rate but lets the server apply it without an override', async () => {
      fetchWithAuth.mockImplementation(withDefaults({ hourlyRate: '150.00', currencyCode: 'USD', isBillable: true }));
      render(<TicketTimeBilling ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
      const rate = screen.getByTestId('ticket-billing-quick-add-rate') as HTMLInputElement;
      expect(rate.readOnly).toBe(false);
      expect(rate.value).toBe('150.00');
      expect(screen.queryByTestId('ticket-billing-quick-add-no-rate')).toBeNull();
      fireEvent.change(screen.getByTestId('ticket-billing-quick-add-minutes'), { target: { value: '30' } });
      fireEvent.click(screen.getByTestId('ticket-billing-quick-add-submit'));
      await waitFor(() => {
        const call = fetchWithAuth.mock.calls.find((args) => args[0] === '/time-entries');
        expect(call).toBeTruthy();
        expect(JSON.parse((call![1] as RequestInit).body as string)).not.toHaveProperty('hourlyRate');
      });
    });

    it('sends a rate the tech typed when the ticket has no default, and warns until they do', async () => {
      fetchWithAuth.mockImplementation(withDefaults({ hourlyRate: null, currencyCode: 'USD', isBillable: true }));
      render(<TicketTimeBilling ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
      expect((screen.getByTestId('ticket-billing-quick-add-rate') as HTMLInputElement).value).toBe('');
      // Billable + no rate is the un-invoiceable combination — say so up front.
      expect(screen.getByTestId('ticket-billing-quick-add-no-rate')).toBeTruthy();
      fireEvent.change(screen.getByTestId('ticket-billing-quick-add-rate'), { target: { value: '85.5' } });
      expect(screen.queryByTestId('ticket-billing-quick-add-no-rate')).toBeNull();
      fireEvent.change(screen.getByTestId('ticket-billing-quick-add-minutes'), { target: { value: '30' } });
      fireEvent.click(screen.getByTestId('ticket-billing-quick-add-submit'));
      await waitFor(() => {
        const call = fetchWithAuth.mock.calls.find((args) => args[0] === '/time-entries');
        expect(call).toBeTruthy();
        expect(JSON.parse((call![1] as RequestInit).body as string).hourlyRate).toBe(85.5);
      });
    });

    it('omits hourlyRate entirely when the field is left blank, so the server default still applies', async () => {
      fetchWithAuth.mockImplementation(withDefaults({ hourlyRate: null, currencyCode: 'USD', isBillable: true }));
      render(<TicketTimeBilling ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
      fireEvent.change(screen.getByTestId('ticket-billing-quick-add-minutes'), { target: { value: '30' } });
      fireEvent.click(screen.getByTestId('ticket-billing-quick-add-submit'));
      await waitFor(() => {
        const call = fetchWithAuth.mock.calls.find((args) => args[0] === '/time-entries');
        expect(call).toBeTruthy();
        expect(Object.keys(JSON.parse((call![1] as RequestInit).body as string))).not.toContain('hourlyRate');
      });
    });

    // Review finding: <input type=number min=0> does not block a typed negative
    // here (the submit button is an onClick, not a form submit), so the guard
    // must SAY something rather than make the button a dead no-op.
    it('names an invalid rate inline and does not post', async () => {
      fetchWithAuth.mockImplementation(withDefaults({ hourlyRate: null, currencyCode: 'USD', isBillable: true }));
      render(<TicketTimeBilling ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
      fireEvent.change(screen.getByTestId('ticket-billing-quick-add-minutes'), { target: { value: '30' } });
      fireEvent.change(screen.getByTestId('ticket-billing-quick-add-rate'), { target: { value: '-5' } });
      expect(screen.getByTestId('ticket-billing-quick-add-rate-invalid')).toBeTruthy();
      // A negative rate is not the "no rate" case — don't show both.
      expect(screen.queryByTestId('ticket-billing-quick-add-no-rate')).toBeNull();
      fireEvent.click(screen.getByTestId('ticket-billing-quick-add-submit'));
      await waitFor(() => expect(screen.getByTestId('ticket-billing-quick-add-rate-invalid')).toBeTruthy());
      expect(fetchWithAuth.mock.calls.find((args) => args[0] === '/time-entries')).toBeFalsy();
    });

    it('tolerates a defaults-less summary (older API or an unresolvable ticket)', async () => {
      fetchWithAuth.mockImplementation(withDefaults(null));
      render(<TicketTimeBilling ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
      expect((screen.getByTestId('ticket-billing-quick-add-rate') as HTMLInputElement).value).toBe('');
      expect(screen.getByTestId('ticket-billing-quick-add-no-rate')).toBeTruthy();
    });

    // Review finding: the rate is entered in the ORG's currency, so the currency
    // must stay visible. A placeholder disappears the moment the box is
    // prefilled — which is the common case.
    it('keeps the currency visible next to a prefilled rate', async () => {
      fetchWithAuth.mockImplementation(withDefaults({ hourlyRate: '150.00', currencyCode: 'EUR', isBillable: true }));
      render(<TicketTimeBilling ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
      expect((screen.getByTestId('ticket-billing-quick-add-rate') as HTMLInputElement).value).toBe('150.00');
      expect(screen.getByTestId('ticket-billing-quick-add-rate-currency').textContent).toBe('EUR');
    });

    // Review finding: TicketWorkbench renders this component without a `key`, so
    // switching tickets only changes the prop. An in-flight summary for the OLD
    // ticket must never land on the new one — it would prefill the rate box with
    // another org's number, under another org's currency.
    it('drops an in-flight summary that belongs to the previously selected ticket', async () => {
      let releaseOld: (() => void) | undefined;
      fetchWithAuth.mockImplementation(async (url: string) => {
        if (url.startsWith('/tickets/tk-old/billing-summary')) {
          await new Promise<void>((resolve) => { releaseOld = resolve; });
          return { ok: true, status: 200, json: async () => ({ data: { ...summary, defaults: { hourlyRate: '999.00', currencyCode: 'JPY', isBillable: true } } }) } as Response;
        }
        if (url.startsWith('/tickets/tk-new/billing-summary')) {
          return { ok: true, status: 200, json: async () => ({ data: { ...summary, defaults: { hourlyRate: '150.00', currencyCode: 'EUR', isBillable: true } } }) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({ data: [], total: 0 }) } as Response;
      });
      const { rerender } = render(<TicketTimeBilling ticketId="tk-old" />);
      rerender(<TicketTimeBilling ticketId="tk-new" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
      await waitFor(() => expect((screen.getByTestId('ticket-billing-quick-add-rate') as HTMLInputElement).value).toBe('150.00'));
      await act(async () => { releaseOld?.(); await Promise.resolve(); });
      // tk-old's response resolved last — it must be discarded, not applied.
      expect((screen.getByTestId('ticket-billing-quick-add-rate') as HTMLInputElement).value).toBe('150.00');
      expect(screen.getByTestId('ticket-billing-quick-add-rate-currency').textContent).toBe('EUR');
    });

    it('does not warn about a missing rate on a non-billable entry', async () => {
      fetchWithAuth.mockImplementation(withDefaults({ hourlyRate: null, currencyCode: 'USD', isBillable: true }));
      render(<TicketTimeBilling ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
      expect(screen.getByTestId('ticket-billing-quick-add-no-rate')).toBeTruthy();
      fireEvent.click(screen.getByTestId('ticket-billing-quick-add-billable'));
      expect(screen.queryByTestId('ticket-billing-quick-add-no-rate')).toBeNull();
    });
  });

  it('broadcasts billing-changed after a quick-add so the workbench feed live-refreshes', async () => {
    const onBillingChanged = vi.fn();
    window.addEventListener(BILLING_CHANGED_EVENT, onBillingChanged);
    try {
      render(<TicketTimeBilling ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
      fireEvent.change(screen.getByTestId('ticket-billing-quick-add-minutes'), { target: { value: '15' } });
      fireEvent.click(screen.getByTestId('ticket-billing-quick-add-submit'));
      await waitFor(() => expect(onBillingChanged).toHaveBeenCalled());
    } finally {
      window.removeEventListener(BILLING_CHANGED_EVENT, onBillingChanged);
    }
  });

  it('keeps the focus on the start-timer button, which does nothing while a start is in flight', async () => {
    let resolveStart: (v: Response) => void = () => {};
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/time-entries/start') return new Promise<Response>((res) => { resolveStart = res; });
      return route(url);
    });
    render(<TicketTimeBilling ticketId="tk-1" />);
    const btn = await screen.findByTestId('ticket-billing-start-timer');
    btn.focus();
    fireEvent.click(btn);
    expectWaiting(btn);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/start', expect.anything()));
    // A second click while it waits must not fire a second start request.
    fireEvent.click(btn);
    const startCalls = fetchWithAuth.mock.calls.filter((a) => a[0] === '/time-entries/start').length;
    expect(startCalls).toBe(1);
    act(() => resolveStart({ ok: true, status: 201, json: async () => ({ data: { id: 'te-x' } }) } as Response));
    await waitFor(() => expectReady(btn));
    expect(btn).toHaveFocus();
  });

  it('refetches when breeze:billing-changed fires', async () => {
    render(<TicketTimeBilling ticketId="tk-1" />);
    // Wait for the initial load
    expect(await screen.findByTestId('ticket-billing-time-total')).toBeTruthy();
    const callsBefore = fetchWithAuth.mock.calls.length;
    // Dispatch billing-changed event
    act(() => { window.dispatchEvent(new CustomEvent(BILLING_CHANGED_EVENT)); });
    await waitFor(() => expect(fetchWithAuth.mock.calls.length).toBeGreaterThan(callsBefore));
  });
});

const requestBody = (url: string) => {
  const call = fetchWithAuth.mock.calls.find((args) => args[0] === url && args[1]?.method === 'POST');
  expect(call).toBeTruthy();
  return JSON.parse(call![1].body);
};

it('MOUNT: quick-add renders the picker and sends the selected workTypeId', async () => {
  render(<TicketTimeBilling ticketId="tk-1" />);
  fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
  const picker = screen.getByTestId('ticket-billing-quick-add-work-type');
  await waitFor(() => expect(picker).toBeEnabled());
  fireEvent.change(picker, { target: { value: 'wt-2' } });
  fireEvent.change(screen.getByTestId('ticket-billing-quick-add-minutes'), { target: { value: '30' } });
  fireEvent.click(screen.getByTestId('ticket-billing-quick-add-submit'));
  await waitFor(() => expect(requestBody('/time-entries').workTypeId).toBe('wt-2'));
  fireEvent.click(screen.getByTestId('ticket-billing-quick-add-toggle'));
  expect(screen.getByTestId('ticket-billing-quick-add-work-type')).toHaveValue('');
});

it('MOUNT: blank quick-add omits workTypeId for the server category default', async () => {
  render(<TicketTimeBilling ticketId="tk-1" />);
  fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
  fireEvent.change(screen.getByTestId('ticket-billing-quick-add-minutes'), { target: { value: '30' } });
  fireEvent.click(screen.getByTestId('ticket-billing-quick-add-submit'));
  await waitFor(() => expect(requestBody('/time-entries')).not.toHaveProperty('workTypeId'));
});

it('MOUNT: the actual timer start surface sends workTypeId', async () => {
  render(<TicketTimeBilling ticketId="tk-1" />);
  const picker = await screen.findByTestId('timer-work-type');
  await waitFor(() => expect(picker).toBeEnabled());
  fireEvent.change(picker, { target: { value: 'wt-1' } });
  fireEvent.click(screen.getByTestId('ticket-billing-start-timer'));
  await waitFor(() => expect(requestBody('/time-entries/start')).toEqual({ ticketId: 'tk-1', workTypeId: 'wt-1' }));
});

it('MOUNT: switching tickets resets both work type selections', async () => {
  const { rerender } = render(<TicketTimeBilling ticketId="tk-1" />);
  const timerPicker = await screen.findByTestId('timer-work-type');
  await waitFor(() => expect(timerPicker).toBeEnabled());
  fireEvent.change(timerPicker, { target: { value: 'wt-1' } });
  fireEvent.click(screen.getByTestId('ticket-billing-quick-add-toggle'));
  fireEvent.change(screen.getByTestId('ticket-billing-quick-add-work-type'), { target: { value: 'wt-2' } });
  rerender(<TicketTimeBilling ticketId="tk-2" />);
  expect(screen.getByTestId('timer-work-type')).toHaveValue('');
  fireEvent.click(screen.getByTestId('ticket-billing-quick-add-toggle'));
  expect(screen.getByTestId('ticket-billing-quick-add-work-type')).toHaveValue('');
});

// "No work type" was unreachable: the handler sent workTypeId only when truthy,
// so an explicit blank was indistinguishable from an untouched picker and the
// server applied the CATEGORY default anyway. The service already distinguishes
// undefined from null (timeEntryService.test.ts "explicit null clears category
// default") — the client just never sent the null.
it('MOUNT: choosing "No work type" in quick-add sends an explicit null, not an omission', async () => {
  render(<TicketTimeBilling ticketId="tk-1" />);
  fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
  const picker = screen.getByTestId('ticket-billing-quick-add-work-type');
  await waitFor(() => expect(picker).toBeEnabled());
  fireEvent.change(picker, { target: { value: 'wt-2' } });
  fireEvent.change(picker, { target: { value: '' } }); // the blank "No work type" option
  fireEvent.change(screen.getByTestId('ticket-billing-quick-add-minutes'), { target: { value: '30' } });
  fireEvent.click(screen.getByTestId('ticket-billing-quick-add-submit'));
  await waitFor(() => {
    const body = requestBody('/time-entries');
    expect(body).toHaveProperty('workTypeId');
    expect(body.workTypeId).toBeNull();
  });
});

it('MOUNT: choosing "No work type" before starting a timer sends an explicit null', async () => {
  render(<TicketTimeBilling ticketId="tk-1" />);
  const picker = await screen.findByTestId('timer-work-type');
  await waitFor(() => expect(picker).toBeEnabled());
  fireEvent.change(picker, { target: { value: 'wt-1' } });
  fireEvent.change(picker, { target: { value: '' } });
  fireEvent.click(screen.getByTestId('ticket-billing-start-timer'));
  await waitFor(() => expect(requestBody('/time-entries/start')).toEqual({ ticketId: 'tk-1', workTypeId: null }));
});


describe('billing profile outcomes and permissions', () => {
  it('keeps the resolved rate read-only and omits billing overrides without permission', async () => {
    canManageBilling = false;
    fetchWithAuth.mockImplementation(async (url: string) => url.includes('billing-summary')
      ? { ok: true, json: async () => ({ data: { ...summary, defaults: { hourlyRate: '150.00', currencyCode: 'EUR', isBillable: true, coverage: 'billable', minimumMinutes: 60 } } }) } as Response
      : route(url));
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-time-total');
    fireEvent.click(screen.getByTestId('ticket-billing-quick-add-toggle'));
    expect(screen.getByTestId('ticket-billing-quick-add-rate')).toHaveProperty('readOnly', true);
    expect(screen.getByTestId('ticket-billing-quick-add-billable')).toBeDisabled();
    expect(screen.getByTestId('ticket-billing-quick-add-outcome').textContent).toContain('€150.00');
    fireEvent.change(screen.getByTestId('ticket-billing-quick-add-minutes'), { target: { value: '30' } });
    fireEvent.click(screen.getByTestId('ticket-billing-quick-add-submit'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([url, init]) => url === '/time-entries' && init?.method === 'POST')).toBe(true));
    const body = JSON.parse(fetchWithAuth.mock.calls.find(([url, init]) => url === '/time-entries' && init?.method === 'POST')![1].body);
    expect(body).not.toHaveProperty('hourlyRate');
    expect(body).not.toHaveProperty('isBillable');
  });
  it('shows included coverage without a missing-rate warning', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => url.includes('billing-summary')
      ? { ok: true, json: async () => ({ data: { ...summary, defaults: { hourlyRate: null, currencyCode: 'EUR', isBillable: true, coverage: 'included' } } }) } as Response
      : route(url));
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-time-total');
    fireEvent.click(screen.getByTestId('ticket-billing-quick-add-toggle'));
    expect(screen.getByTestId('ticket-billing-quick-add-outcome')).toHaveTextContent('Included');
    expect(screen.queryByTestId('ticket-billing-quick-add-no-rate')).toBeNull();
  });
});


it('shows the default work type and invalidates the advisory outcome after a picker change', async () => {
  fetchWithAuth.mockImplementation(async (url: string) => url.includes('billing-summary')
    ? { ok: true, json: async () => ({ data: { ...summary, defaults: { hourlyRate: '150', currencyCode: 'EUR', isBillable: true, coverage: 'billable', workTypeId: 'wt-1' } } }) } as Response
    : route(url));
  render(<TicketTimeBilling ticketId="tk-1" />);
  await screen.findByTestId('ticket-billing-time-total');
  fireEvent.click(screen.getByTestId('ticket-billing-quick-add-toggle'));
  await waitFor(() => expect(screen.getByTestId('ticket-billing-quick-add-work-type')).toHaveValue('wt-1'));
  fireEvent.change(screen.getByTestId('ticket-billing-quick-add-work-type'), { target: { value: 'wt-2' } });
  expect(screen.getByTestId('ticket-billing-quick-add-outcome')).toHaveTextContent('Billing is recalculated');
  expect(screen.getByTestId('ticket-billing-quick-add-rate')).toHaveValue(null);
});


it('updates the quick-add outcome for a manager rate and billable override', async () => {
  fetchWithAuth.mockImplementation(async (url: string) => url.includes('billing-summary')
    ? { ok: true, json: async () => ({ data: { ...summary, defaults: { hourlyRate: null, currencyCode: 'EUR', isBillable: true, coverage: 'included' } } }) } as Response
    : route(url));
  render(<TicketTimeBilling ticketId="tk-1" />);
  await screen.findByTestId('ticket-billing-time-total');
  fireEvent.click(screen.getByTestId('ticket-billing-quick-add-toggle'));
  fireEvent.change(screen.getByTestId('ticket-billing-quick-add-rate'), { target: { value: '225' } });
  expect(screen.getByTestId('ticket-billing-quick-add-outcome')).toHaveTextContent('€225.00/h');
  fireEvent.click(screen.getByTestId('ticket-billing-quick-add-billable'));
  expect(screen.getByTestId('ticket-billing-quick-add-outcome')).toHaveTextContent('Non-billable');
});

describe('worked vs billed hours (#4628 W03)', () => {
  const routeWith = (over: { entries?: unknown[]; summary?: unknown }) => async (url: string) => {
    if (url === '/billing-profiles/work-types') {
      return { ok: true, json: async () => ({ workTypes: [] }) } as Response;
    }
    if (url.startsWith('/tickets/tk-1/billing-summary')) {
      return { ok: true, status: 200, json: async () => ({ data: over.summary ?? summary }) } as Response;
    }
    if (url.startsWith('/tickets/tk-1/time-entries')) {
      return { ok: true, status: 200, json: async () => ({ data: over.entries ?? [], total: (over.entries ?? []).length }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ data: {} }) } as Response;
  };

  it('shows worked vs billed when a minimum or rounding moved the quantity, straight off the API payload', async () => {
    fetchWithAuth.mockImplementation(routeWith({
      entries: [{ ...entries[0], id: 'te-min', durationMinutes: 30, billableMinutes: 60 }],
    }));
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect(await screen.findByText('0.50 h worked · 1.00 h billed')).toBeInTheDocument();
  });

  it('shows no worked/billed line when they are the same', async () => {
    fetchWithAuth.mockImplementation(routeWith({
      entries: [{ ...entries[0], id: 'te-same', durationMinutes: 60, billableMinutes: 60 }],
    }));
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-time-total');
    expect(screen.queryByText(/h worked ·/)).toBeNull();
  });

  it('a pre-feature entry (no billableMinutes) shows no worked/billed line', async () => {
    fetchWithAuth.mockImplementation(routeWith({
      entries: [{ ...entries[0], id: 'te-old', durationMinutes: 30 }],
    }));
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-time-total');
    expect(screen.queryByText(/h worked ·/)).toBeNull();
  });

  it('shows contract-included hours in the summary', async () => {
    fetchWithAuth.mockImplementation(routeWith({
      summary: { time: { totalMinutes: 45, billableMinutes: 0, includedMinutes: 45, billableAmounts: [] },
        parts: { partsCount: 0, billableTotals: [] } },
    }));
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect(await screen.findByText('0.75 h included in contract')).toBeInTheDocument();
  });

  it('shows no included line when nothing is contract-covered', async () => {
    fetchWithAuth.mockImplementation(routeWith({
      summary: { time: { totalMinutes: 45, billableMinutes: 45, includedMinutes: 0, billableAmounts: [] },
        parts: { partsCount: 0, billableTotals: [] } },
    }));
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-time-total');
    expect(screen.queryByText(/included in contract/)).toBeNull();
  });
});

// #8133: delete an entry from the ticket's Time & Billing rail.
describe('TicketTimeBilling — delete entry (#8133)', () => {
  beforeEach(() => { showToast.mockReset(); });
  const routeWith = (rows: unknown[], onDelete: () => Response) => {
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return onDelete();
      if (url.startsWith('/tickets/tk-1/time-entries')) {
        return { ok: true, status: 200, json: async () => ({ data: rows, total: rows.length }) } as Response;
      }
      return route(url);
    });
  };

  it('deletes after the confirm dialog, fires one billing event and reloads the rail once', async () => {
    routeWith(entries, () => ({ ok: true, status: 200, json: async () => ({ data: { deleted: true } }) }) as Response);
    const timer = vi.fn();
    const billing = vi.fn();
    window.addEventListener(TIMER_CHANGED_EVENT, timer);
    window.addEventListener(BILLING_CHANGED_EVENT, billing);
    try {
      render(<TicketTimeBilling ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-delete-te-1'));
      expect(fetchWithAuth).not.toHaveBeenCalledWith('/time-entries/te-1', expect.anything());
      expect((await screen.findByTestId('ticket-billing-delete-dialog')).textContent).toContain('45m');
      const listsBefore = fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/tickets/tk-1/time-entries')).length;
      fireEvent.click(screen.getByTestId('ticket-billing-delete-confirm'));
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/te-1', expect.objectContaining({ method: 'DELETE' })));
      await waitFor(() => expect(billing).toHaveBeenCalledTimes(1));
      expect(timer).not.toHaveBeenCalled();
      const listCount = () => fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/tickets/tk-1/time-entries')).length;
      await waitFor(() => expect(listCount()).toBe(listsBefore + 1));
      // Settle: a second broadcast would trigger a second reload.
      await new Promise((r) => setTimeout(r, 50));
      expect(listCount()).toBe(listsBefore + 1);
    } finally {
      window.removeEventListener(TIMER_CHANGED_EVENT, timer);
      window.removeEventListener(BILLING_CHANGED_EVENT, billing);
    }
  });

  it('names a running timer as running and fires only the timer event on delete', async () => {
    routeWith([{ ...entries[0], id: 'run-1', endedAt: null, durationMinutes: null }], () => ({ ok: true, status: 200, json: async () => ({ data: { deleted: true } }) }) as Response);
    const timer = vi.fn();
    const billing = vi.fn();
    window.addEventListener(TIMER_CHANGED_EVENT, timer);
    window.addEventListener(BILLING_CHANGED_EVENT, billing);
    try {
      render(<TicketTimeBilling ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-delete-run-1'));
      expect((await screen.findByTestId('ticket-billing-delete-dialog')).textContent).toContain('running');
      fireEvent.click(screen.getByTestId('ticket-billing-delete-confirm'));
      await waitFor(() => expect(timer).toHaveBeenCalledTimes(1));
      expect(billing).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(TIMER_CHANGED_EVENT, timer);
      window.removeEventListener(BILLING_CHANGED_EVENT, billing);
    }
  });

  it('closes an open confirm when the workbench switches tickets, deleting nothing', async () => {
    routeWith(entries, () => ({ ok: true, status: 200, json: async () => ({ data: { deleted: true } }) }) as Response);
    // tk-2 must render normally: an errored render would also unmount the
    // dialog and make this test pass without the fix.
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return { ok: true, status: 200, json: async () => ({ data: { deleted: true } }) } as Response;
      if (url.startsWith('/tickets/tk-2/billing-summary')) return { ok: true, status: 200, json: async () => ({ data: summary }) } as Response;
      if (url.startsWith('/tickets/tk-2/time-entries')) return { ok: true, status: 200, json: async () => ({ data: [], total: 0 }) } as Response;
      if (url.startsWith('/tickets/tk-1/time-entries')) return { ok: true, status: 200, json: async () => ({ data: entries, total: 1 }) } as Response;
      return route(url);
    });
    const { rerender } = render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-delete-te-1'));
    expect(await screen.findByTestId('ticket-billing-delete-dialog')).toBeInTheDocument();
    rerender(<TicketTimeBilling ticketId="tk-2" />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(expect.stringContaining('/tickets/tk-2/billing-summary')));
    await waitFor(() => expect(screen.queryByTestId('ticket-billing-delete-dialog')).toBeNull());
    // The panel itself is still rendered for the new ticket.
    expect(screen.getByTestId('ticket-time-billing')).toBeInTheDocument();
    expect(fetchWithAuth).not.toHaveBeenCalledWith('/time-entries/te-1', expect.objectContaining({ method: 'DELETE' }));
  });

  it('a delete that settles after a ticket switch leaves the new ticket\'s confirm open and usable', async () => {
    let resolveDelete: (r: Response) => void = () => {};
    const other = { ...entries[0], id: 'te-9', description: 'other ticket' };
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return new Promise<Response>((r) => { resolveDelete = r; });
      if (url.startsWith('/tickets/tk-2/billing-summary')) return { ok: true, status: 200, json: async () => ({ data: summary }) } as Response;
      if (url.startsWith('/tickets/tk-2/time-entries')) return { ok: true, status: 200, json: async () => ({ data: [other], total: 1 }) } as Response;
      return route(url);
    });
    const { rerender } = render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-delete-te-1'));
    fireEvent.click(await screen.findByTestId('ticket-billing-delete-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/te-1', expect.objectContaining({ method: 'DELETE' })));
    rerender(<TicketTimeBilling ticketId="tk-2" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-delete-te-9'));
    expect(await screen.findByTestId('ticket-billing-delete-dialog')).toBeInTheDocument();
    expect((screen.getByTestId('ticket-billing-delete-confirm') as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { resolveDelete({ ok: true, status: 200, json: async () => ({ data: { deleted: true } }) } as Response); });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId('ticket-billing-delete-dialog')).toBeInTheDocument();
    expect((screen.getByTestId('ticket-billing-delete-confirm') as HTMLButtonElement).disabled).toBe(false);
  });

  it('gives each Delete button a distinct accessible name', async () => {
    routeWith([
      { ...entries[0], id: 'a1', description: 'printer' },
      { ...entries[0], id: 'a2', description: 'email' },
      { ...entries[0], id: 'a3', description: null, durationMinutes: 30, endedAt: '2026-06-12T10:30:00Z' },
    ], () => ({ ok: true, status: 200, json: async () => ({}) }) as Response);
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect(await screen.findByRole('button', { name: 'Delete 45m time entry by Todd: printer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete 45m time entry by Todd: email' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete 30m time entry by Todd' })).toBeInTheDocument();
  });

  it('localizes the not-found refusal', async () => {
    routeWith(entries, () => ({ ok: false, status: 404, json: async () => ({ error: 'Time entry not found', code: 'ENTRY_NOT_FOUND' }) }) as Response);
    render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-delete-te-1'));
    fireEvent.click(await screen.findByTestId('ticket-billing-delete-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'This entry no longer exists.' })));
  });

  it('shows a localized refusal when the entry is not the caller\'s', async () => {
    routeWith(entries, () => ({ ok: false, status: 403, json: async () => ({ error: 'You can only manage your own time entries', code: 'NOT_OWN_ENTRY' }) }) as Response);
    render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-delete-te-1'));
    fireEvent.click(await screen.findByTestId('ticket-billing-delete-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: 'You can only delete your own time entries.',
    })));
  });

  it('offers no Delete on an invoiced entry', async () => {
    routeWith([{ ...entries[0], id: 'billed-1', billingStatus: 'billed' }, { ...entries[0], id: 'open-1', billingStatus: 'not_billed' }], () => ({ ok: true, status: 200, json: async () => ({}) }) as Response);
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-billing-delete-open-1')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-billing-delete-billed-1')).toBeNull();
  });

  it('offers no Delete without time-entry write permission', async () => {
    canWriteTime = false;
    routeWith(entries, () => ({ ok: true, status: 200, json: async () => ({}) }) as Response);
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-entries');
    expect(screen.queryByTestId('ticket-billing-delete-te-1')).toBeNull();
  });

  it('broadcasts nothing when the server refuses the delete', async () => {
    routeWith(entries, () => ({ ok: false, status: 403, json: async () => ({ error: 'You can only manage your own time entries', code: 'NOT_OWN_ENTRY' }) }) as Response);
    const billing = vi.fn();
    window.addEventListener(BILLING_CHANGED_EVENT, billing);
    try {
      render(<TicketTimeBilling ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-billing-delete-te-1'));
      fireEvent.click(await screen.findByTestId('ticket-billing-delete-confirm'));
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/te-1', expect.objectContaining({ method: 'DELETE' })));
      await waitFor(() => expect(screen.queryByTestId('ticket-billing-delete-dialog')).toBeNull());
      expect(billing).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(BILLING_CHANGED_EVENT, billing);
    }
  });
});

// Customer work approval (#8196).
describe('TicketTimeBilling customer approval', () => {
  const held = { ...entries[0], id: 'held-1', billingStatus: 'awaiting_approval' };
  const rows = (list: unknown[]) => fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/time-entries/start' && init?.method === 'POST') {
      return { ok: false, status: 409, json: async () => ({ error: 'Approval required', code: 'APPROVAL_REQUIRED' }) } as Response;
    }
    if (url.startsWith('/tickets/tk-1/time-entries')) {
      return { ok: true, status: 200, json: async () => ({ data: list, total: list.length }) } as Response;
    }
    return route(url);
  });

  it('marks a held entry with the awaiting-approval chip and offers Write off to billing managers', async () => {
    rows([held, { ...entries[0], id: 'plain-1', billingStatus: 'not_billed' }]);
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect(await screen.findByTestId('time-entry-awaiting-approval-held-1')).toBeInTheDocument();
    expect(screen.queryByTestId('time-entry-awaiting-approval-plain-1')).toBeNull();
    expect(screen.getByTestId('time-entry-write-off-held-1')).toBeInTheDocument();
    expect(screen.queryByTestId('time-entry-write-off-plain-1')).toBeNull();
  });

  it('offers Write off only for the entry whose request the customer did not grant', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/tickets/tk-1/time-entries')) {
        const list = [{ ...held, approvalRequestId: 'rq-denied' }, { ...held, id: 'held-2', approvalRequestId: 'rq-pending' }];
        return { ok: true, status: 200, json: async () => ({ data: list, total: 2 }) } as Response;
      }
      if (url === '/tickets/tk-1/approval-summary') {
        return { ok: true, status: 200, json: async () => ({ data: { requests: [{ id: 'rq-denied', status: 'denied' }, { id: 'rq-pending', status: 'pending' }] } }) } as Response;
      }
      return route(url);
    });
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect(await screen.findByTestId('time-entry-write-off-held-1')).toBeInTheDocument();
    expect(screen.getByTestId('time-entry-awaiting-approval-held-2')).toBeInTheDocument();
    expect(screen.queryByTestId('time-entry-write-off-held-2')).toBeNull();
  });

  it('opens the Approvals of the same ticket from a refused timer, and puts the focus there', async () => {
    rows([]);
    render(<div>
      <details open><summary>Time</summary><TicketTimeBilling ticketId="tk-1" embedded /></details>
      <details data-testid="ticket-details-approvals"><summary data-testid="ticket-details-approvals-summary">Approvals</summary></details>
    </div>);
    fireEvent.click(await screen.findByTestId('ticket-billing-start-timer'));
    const open = await screen.findByTestId('ticket-billing-open-approvals');
    expect(open).toHaveTextContent('Open Approvals');
    expect(screen.getByTestId('ticket-details-approvals')).not.toHaveAttribute('open');
    fireEvent.click(open);
    expect(screen.getByTestId('ticket-details-approvals')).toHaveAttribute('open');
    expect(screen.getByTestId('ticket-details-approvals-summary')).toHaveFocus();
  });

  it('offers no way to Approvals where the page does not show them', async () => {
    rows([]);
    render(<div>
      <details open><TicketTimeBilling ticketId="tk-1" embedded /></details>
      <details data-testid="ticket-details-approvals" hidden><summary /></details>
    </div>);
    fireEvent.click(await screen.findByTestId('ticket-billing-start-timer'));
    await screen.findByTestId('ticket-billing-approval-required');
    expect(screen.queryByTestId('ticket-billing-open-approvals')).toBeNull();
  });

  it('hides Write off without time_entries:manage_billing', async () => {
    canManageBilling = false;
    rows([held]);
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('time-entry-awaiting-approval-held-1');
    expect(screen.queryByTestId('time-entry-write-off-held-1')).toBeNull();
  });

  it('writes off after a confirm step and then refreshes', async () => {
    rows([held]);
    render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('time-entry-write-off-held-1'));
    expect(fetchWithAuth.mock.calls.some((c) => String(c[0]).endsWith('/write-off-held'))).toBe(false);
    fireEvent.click(await screen.findByTestId('time-entry-write-off-confirm-held-1'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/held-1/write-off-held', expect.objectContaining({ method: 'POST' })));
  });

  // DECISION: the server demands manage_billing to start non-billable, so a tech
  // without it is shown guidance only, never an escape button that would 403.
  it('on APPROVAL_REQUIRED offers "Start as non-billable" to billing managers and retries with isBillable:false', async () => {
    rows([]);
    render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-start-timer'));
    const notice = await screen.findByTestId('ticket-billing-approval-required');
    expect(notice.textContent).toMatch(/Approvals panel/);
    fetchWithAuth.mockClear();
    fireEvent.click(screen.getByTestId('ticket-billing-start-non-billable'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/start', expect.anything()));
    const call = fetchWithAuth.mock.calls.find((c) => c[0] === '/time-entries/start')!;
    expect(JSON.parse((call[1] as RequestInit).body as string)).toMatchObject({ ticketId: 'tk-1', isBillable: false });
  });

  it('on APPROVAL_REQUIRED offers NO non-billable retry without time_entries:manage_billing', async () => {
    canManageBilling = false;
    rows([]);
    render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-start-timer'));
    expect((await screen.findByTestId('ticket-billing-approval-required')).textContent).toMatch(/Approvals panel/);
    expect(screen.queryByTestId('ticket-billing-start-non-billable')).toBeNull();
  });

});

// #9561: the 2-decimal-hours labour rule is by design; the rail makes every
// labour figure explainable — rounded hours × rate = amount per entry, and
// the rule itself under the ticket's time amount.
describe('labour rule visibility (#9561)', () => {
  const rated = (over: Record<string, unknown>) => ({ ...entries[0], hourlyRate: '135.00', currencyCode: 'USD', ...over });
  const withEntries = (rows: unknown[]) => fetchWithAuth.mockImplementation(async (url: string) => {
    if (url.startsWith('/tickets/tk-1/time-entries')) return { ok: true, status: 200, json: async () => ({ data: rows, total: rows.length }) } as Response;
    return route(url);
  });

  it('shows rounded hours × rate = amount for a rated billable entry (25 min at $135.00 → 0.42 h, $56.70)', async () => {
    withEntries([rated({ id: 'e25', durationMinutes: 25 })]);
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect((await screen.findByTestId('ticket-billing-entry-labor-e25')).textContent).toBe('0.42 h × $135.00 = $56.70');
  });

  it('prices the billed quantity (billable_minutes), not the worked duration', async () => {
    withEntries([rated({ id: 'emin', durationMinutes: 5, billableMinutes: 15, hourlyRate: '100.00' })]);
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect((await screen.findByTestId('ticket-billing-entry-labor-emin')).textContent).toBe('0.25 h × $100.00 = $25.00');
  });

  it('shows no breakdown for a non-billable, unrated or running entry', async () => {
    withEntries([
      rated({ id: 'nb', isBillable: false }),
      rated({ id: 'nr', hourlyRate: null, currencyCode: null }),
      rated({ id: 'run', endedAt: null, durationMinutes: null }),
    ]);
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-entries');
    expect(screen.queryByTestId('ticket-billing-entry-labor-nb')).toBeNull();
    expect(screen.queryByTestId('ticket-billing-entry-labor-nr')).toBeNull();
    expect(screen.queryByTestId('ticket-billing-entry-labor-run')).toBeNull();
  });

  it('states the rule under the time amount when there is one, and not otherwise', async () => {
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect((await screen.findByTestId('ticket-billing-labor-rule')).textContent).toMatch(/rounded to hours \(2 decimals\) × its rate/);
  });

  it('omits the rule when the ticket has no time amount', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/tickets/tk-1/billing-summary')) {
        return { ok: true, status: 200, json: async () => ({ data: { ...summary, time: { ...summary.time, billableAmounts: [] } } }) } as Response;
      }
      return route(url);
    });
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-amount');
    expect(screen.queryByTestId('ticket-billing-labor-rule')).toBeNull();
  });
});

// #10073: a merged tombstone answers every time write with 409 TICKET_MERGED,
// so the rail keeps its totals and entries but offers no write that would fail.
describe('read-only (merged tombstone)', () => {
  it('keeps totals and entries visible but disables or hides every write', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/tickets/tk-1/time-entries')) {
        return { ok: true, status: 200, json: async () => ({ data: [
          entries[0],
          { ...entries[0], id: 'te-held', billingStatus: 'awaiting_approval' },
        ], total: 2 }) } as Response;
      }
      return route(url);
    });
    render(<TicketTimeBilling ticketId="tk-1" readOnly />);
    expect((await screen.findByTestId('ticket-billing-time-total')).textContent).toContain('1h 30m');
    expect(await screen.findByTestId('ticket-billing-entries')).toHaveTextContent('diag');
    expect(screen.getByTestId('ticket-billing-start-timer')).toBeDisabled();
    expect(screen.getByTestId('ticket-billing-quick-add-toggle')).toBeDisabled();
    expect(screen.getByTestId('timer-work-type')).toBeDisabled();
    expect(screen.queryByTestId('ticket-billing-delete-te-1')).toBeNull();
    expect(screen.queryByTestId('time-entry-write-off-te-held')).toBeNull();
    fireEvent.click(screen.getByTestId('ticket-billing-start-timer'));
    fireEvent.click(screen.getByTestId('ticket-billing-quick-add-toggle'));
    expect(screen.queryByTestId('ticket-billing-quick-add')).toBeNull();
    expect(fetchWithAuth.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toBe(false);
  });

  it('closes an open quick-add form when the ticket becomes read-only', async () => {
    const { rerender } = render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-quick-add-toggle'));
    expect(screen.getByTestId('ticket-billing-quick-add')).toBeInTheDocument();
    rerender(<TicketTimeBilling ticketId="tk-1" readOnly />);
    expect(screen.queryByTestId('ticket-billing-quick-add')).toBeNull();
  });

  it('drops an open delete confirm when the ticket becomes read-only', async () => {
    const { rerender } = render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-delete-te-1'));
    expect(await screen.findByTestId('ticket-billing-delete-confirm')).toBeInTheDocument();
    rerender(<TicketTimeBilling ticketId="tk-1" readOnly />);
    await waitFor(() => expect(screen.queryByTestId('ticket-billing-delete-confirm')).toBeNull());
    expect(fetchWithAuth.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE')).toBe(false);
  });
});

// A role that reads tickets but not time entries gets 403 from both time
// routes: the panel says so instead of rendering an unexplained empty block.
describe('caller without time-entry read', () => {
  const forbidden = { ok: false, status: 403, json: async () => ({ error: 'Permission denied' }) } as Response;

  it('shows a no-access note, no totals or entries, and no error toast', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/tickets/tk-1/billing-summary') || url.startsWith('/tickets/tk-1/time-entries')) return forbidden;
      return route(url);
    });
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect((await screen.findByTestId('ticket-billing-no-access')).textContent).toBe("You don't have permission to view time entries on this ticket.");
    expect(screen.queryByTestId('ticket-billing-time-total')).toBeNull();
    expect(screen.queryByTestId('ticket-billing-entries')).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('shows no note for a caller who can read time', async () => {
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-time-total');
    expect(screen.queryByTestId('ticket-billing-no-access')).toBeNull();
  });
});

describe('TicketTimeBilling scope gating (#13578)', () => {
  afterEach(() => { authToken.value = null; });

  it('organization scope: requests nothing and renders nothing', async () => {
    authToken.value = tokenFor('organization');
    const { container } = render(<TicketTimeBilling ticketId="tk-1" />);
    await act(async () => { await Promise.resolve(); });
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="ticket-time-billing"]')).toBeNull();
  });

  it('partner scope: still requests billing summary and time entries', async () => {
    authToken.value = tokenFor('partner');
    render(<TicketTimeBilling ticketId="tk-1" />);
    await waitFor(() => {
      const urls = fetchWithAuth.mock.calls.map((c) => String(c[0]));
      expect(urls).toContain('/tickets/tk-1/billing-summary');
      expect(urls.some((u) => u.startsWith('/tickets/tk-1/time-entries'))).toBe(true);
    });
  });
});

// #14905: totals and entries that could not be read are said to be unread.
describe('TicketTimeBilling failed reads', () => {
  type Answer = () => Response | Promise<Response>;
  const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) }) as Response;
  const failed = (status: number) => ({ ok: false, status, json: async () => ({ error: 'x' }) }) as Response;
  const reads = (summaryAnswer: Answer, entriesAnswer: Answer) => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.includes('/billing-summary')) return summaryAnswer();
      if (url.includes('/time-entries?')) return entriesAnswer();
      return route(url);
    });
  };
  const okSummary: Answer = () => ok(summary);
  const okEntries: Answer = () => ok(entries);

  it.each([
    ['a 500', () => failed(500)],
    ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a body without data', () => ok(null)],
  ])('shows an error with Retry after %s', async (_name, answer) => {
    reads(answer as Answer, answer as Answer);
    const onRead = vi.fn();
    render(<TicketTimeBilling ticketId="tk-1" onBillingReadChange={onRead} />);
    expect(await screen.findByTestId('ticket-billing-error')).toHaveTextContent('Time and billing could not be loaded.');
    expect(screen.queryByTestId('ticket-billing-no-access')).toBeNull();
    expect(screen.queryByTestId('ticket-billing-time-total')).toBeNull();
    expect(onRead).not.toHaveBeenCalledWith('tk-1', 'read');
    await waitFor(() => expect(onRead).toHaveBeenLastCalledWith('tk-1', 'failed'));

    reads(okSummary, okEntries);
    fireEvent.click(screen.getByTestId('ticket-billing-retry'));
    expect(await screen.findByTestId('ticket-billing-time-total')).toHaveTextContent('1h 30m');
    expect(screen.getByTestId('ticket-billing-entries')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-billing-error')).toBeNull();
    await waitFor(() => expect(onRead).toHaveBeenLastCalledWith('tk-1', 'read'));
  });

  it('a refusal keeps its note and is no error, also when the other read fails', async () => {
    reads(() => failed(403), () => failed(500));
    const onRead = vi.fn();
    render(<TicketTimeBilling ticketId="tk-1" onBillingReadChange={onRead} />);
    expect(await screen.findByTestId('ticket-billing-no-access')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-billing-error')).toBeNull();
    await waitFor(() => expect(onRead).toHaveBeenLastCalledWith('tk-1', 'refused'));
  });

  it.each([
    ['entries', okSummary, () => failed(500), 'ticket-billing-time-total', 'read'],
    ['totals', () => failed(500), okEntries, 'ticket-billing-entries', 'failed'],
  ] as Array<[string, Answer, Answer, string, string]>)('says so when only the %s could not be read', async (_name, s, e, shown, read) => {
    reads(s, e);
    const onRead = vi.fn();
    render(<TicketTimeBilling ticketId="tk-1" onBillingReadChange={onRead} />);
    expect(await screen.findByTestId('ticket-billing-error')).toHaveTextContent('incomplete or out of date');
    expect(screen.getByTestId(shown)).toBeInTheDocument();
    await waitFor(() => expect(onRead).toHaveBeenLastCalledWith('tk-1', read));
  });

  it('switching to a ticket whose read fails leaves no totals, entries or logged time of the earlier one', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => (url.startsWith('/tickets/tk-2/') ? failed(500) : route(url)));
    const onTotal = vi.fn();
    const onRead = vi.fn();
    const props = { onTotalMinutesChange: onTotal, onBillingReadChange: onRead };
    const { rerender } = render(<TicketTimeBilling ticketId="tk-1" {...props} />);
    await screen.findByTestId('ticket-billing-time-total');
    await waitFor(() => expect(onTotal).toHaveBeenLastCalledWith(90));
    rerender(<TicketTimeBilling ticketId="tk-2" {...props} />);
    expect(screen.queryByTestId('ticket-billing-time-total')).toBeNull();
    expect(screen.queryByTestId('ticket-billing-entries')).toBeNull();
    expect(await screen.findByTestId('ticket-billing-error')).toBeInTheDocument();
    await waitFor(() => expect(onTotal).toHaveBeenLastCalledWith(null));
    await waitFor(() => expect(onRead).toHaveBeenLastCalledWith('tk-2', 'failed'));
  });

  it('a failed refresh keeps what was read, says so, and withdraws the go-ahead for the invoice', async () => {
    const onRead = vi.fn();
    render(<TicketTimeBilling ticketId="tk-1" onBillingReadChange={onRead} />);
    await screen.findByTestId('ticket-billing-time-total');
    reads(() => failed(500), () => failed(500));
    await act(async () => { window.dispatchEvent(new CustomEvent(BILLING_CHANGED_EVENT)); });
    expect(await screen.findByTestId('ticket-billing-error')).toHaveTextContent('incomplete or out of date');
    expect(screen.getByTestId('ticket-billing-time-total')).toHaveTextContent('1h 30m');
    await waitFor(() => expect(onRead).toHaveBeenLastCalledWith('tk-1', 'failed'));
  });

  it('an older failure that lands after a newer success changes nothing', async () => {
    let failOld: (r: Response) => void = () => {};
    const old = new Promise<Response>((r) => { failOld = r; });
    reads(() => old, () => old);
    render(<TicketTimeBilling ticketId="tk-1" />);
    reads(okSummary, okEntries);
    await act(async () => { window.dispatchEvent(new CustomEvent(BILLING_CHANGED_EVENT)); });
    await screen.findByTestId('ticket-billing-time-total');
    await act(async () => { failOld(failed(500)); });
    expect(screen.queryByTestId('ticket-billing-error')).toBeNull();
    expect(screen.getByTestId('ticket-billing-time-total')).toBeInTheDocument();
  });
});

describe('how many entries there are (F10)', () => {
  const many = Array.from({ length: 27 }, (_, i) => ({ ...entries[0], id: `m-${i}` }));
  const serve = (rows: typeof many) => fetchWithAuth.mockImplementation(async (url: string) => {
    if (!/^\/tickets\/tk-\d\/time-entries/.test(url)) return route(url.replace('tk-2', 'tk-1'));
    const q = new URLSearchParams(url.split('?')[1]);
    const from = Number(q.get('offset') ?? 0);
    return { ok: true, status: 200, json: async () => ({ data: rows.slice(from, from + Number(q.get('limit'))), total: rows.length }) } as Response;
  });

  it('names the total and leads to the rest, step by step', async () => {
    serve(many);
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-billing-entry-count')).toHaveTextContent('Newest 5 of 27 entries');
    fireEvent.click(screen.getByTestId('ticket-billing-more-entries'));
    await waitFor(() => expect(screen.getByTestId('ticket-billing-entry-count')).toHaveTextContent('Newest 25 of 27 entries'));
    fireEvent.click(screen.getByTestId('ticket-billing-more-entries'));
    await waitFor(() => expect(screen.getByTestId('ticket-billing-entry-count')).toHaveTextContent('27 entries'));
    expect(screen.getByTestId('ticket-billing-entries').children).toHaveLength(27);
    expect(screen.queryByTestId('ticket-billing-more-entries')).toBeNull();
  });

  it('reads past the most the server gives in one answer', async () => {
    const lots = Array.from({ length: 230 }, (_, i) => ({ ...entries[0], id: `l-${i}` }));
    serve(lots);
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-entry-count');
    for (let shown = 5; shown < 230; shown += 20) {
      fireEvent.click(screen.getByTestId('ticket-billing-more-entries'));
      const next = Math.min(shown + 20, 230);
      await waitFor(() => expect(screen.getByTestId('ticket-billing-entries').children).toHaveLength(next));
    }
    expect(screen.queryByTestId('ticket-billing-more-entries')).toBeNull();
  });

  it('Show more reads again after a failed read', async () => {
    serve(many);
    render(<TicketTimeBilling ticketId="tk-1" />);
    await screen.findByTestId('ticket-billing-more-entries');
    fetchWithAuth.mockImplementation(async (url: string) => (/time-entries/.test(url)
      ? ({ ok: false, status: 500, json: async () => ({}) }) as Response
      : route(url)));
    fireEvent.click(screen.getByTestId('ticket-billing-more-entries'));
    await screen.findByTestId('ticket-billing-error');
    serve(many);
    fireEvent.click(screen.getByTestId('ticket-billing-more-entries'));
    await waitFor(() => expect(screen.getByTestId('ticket-billing-entries').children).toHaveLength(25));
  });

  it('one entry is one entry, with nothing more to show', async () => {
    render(<TicketTimeBilling ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-billing-entry-count')).toHaveTextContent('1 entry');
    expect(screen.queryByTestId('ticket-billing-more-entries')).toBeNull();
  });

  it('another ticket starts with its newest entries again', async () => {
    serve(many);
    const { rerender } = render(<TicketTimeBilling ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-billing-more-entries'));
    await waitFor(() => expect(screen.getByTestId('ticket-billing-entries').children).toHaveLength(25));
    fetchWithAuth.mockClear();
    rerender(<TicketTimeBilling ticketId="tk-2" />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/tickets/tk-2/time-entries?limit=5'));
  });
});
