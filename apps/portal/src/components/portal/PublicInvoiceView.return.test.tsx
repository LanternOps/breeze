// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { portalApi, type PublicInvoiceDetail } from '@/lib/api';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { PublicInvoiceView } from './PublicInvoiceView';

beforeEach(() => window.history.replaceState({}, '', '/invoice/t'));
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState({}, '', '/'); });

type Over = Partial<PublicInvoiceDetail['invoice']>;
const detail = (invoice: Over = {}, over: Partial<PublicInvoiceDetail> = {}): PublicInvoiceDetail => ({
  invoice: {
    id: 'inv-1', invoiceNumber: 'INV-2026-0001', status: 'sent', currencyCode: 'USD',
    issueDate: '2026-08-01', dueDate: '2026-08-31', total: '100.00', amountPaid: '0.00',
    balance: '100.00', depositDue: null, subtotal: '100.00', taxTotal: '0.00', taxRate: null, displayStatus: 'sent', ...invoice,
  },
  documentLocale: 'en', lines: [], chargeNow: { amount: '100.00', isDeposit: false }, payable: true,
  branding: { partnerName: 'Example IT', contactEmail: null, logoUrl: null, primaryColor: null, theme: 'classic', pageSize: 'letter' },
  ...over,
}) as PublicInvoiceDetail;
const ok = (d: PublicInvoiceDetail) => ({ data: { data: d }, statusCode: 200 });
const paid = () => detail({ status: 'paid', displayStatus: 'paid', amountPaid: '100.00', balance: '0.00' }, { payable: false, chargeNow: null });
const depositPaid = () => detail({ status: 'partially_paid', amountPaid: '40.00', balance: '60.00' }, { chargeNow: { amount: '60.00', isDeposit: false } });
const returned = (flag: string) => window.history.replaceState({ keep: 1 }, '', `/invoice/t?${flag}`);

describe('PublicInvoiceView — an invoice that does not load', () => {
  it.each([
    ['a server error', { error: 'Internal error', statusCode: 500 }],
    ['too many requests', { error: 'Too many requests', statusCode: 429 }],
    ['a lost connection', { error: 'Network error' }],
  ])('%s is never called expired: Try again loads it', async (_label, failure) => {
    const get = vi.spyOn(portalApi, 'getPublicInvoice').mockResolvedValue(failure);
    render(<PublicInvoiceView token="t" />);
    const panel = await screen.findByTestId('public-invoice-error');
    expect(screen.getByRole('heading', { level: 1, name: "We couldn't open this invoice" })).toHaveFocus();
    expect(panel.textContent).not.toMatch(/expired|invalid|Internal error|Network error|Too many/);
    get.mockResolvedValue(ok(detail()));
    fireEvent.click(screen.getByTestId('public-invoice-retry'));
    expect(await screen.findByTestId('public-invoice-pay')).toBeEnabled();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('a rejected load can be tried again', async () => {
    vi.spyOn(portalApi, 'getPublicInvoice').mockRejectedValue(new Error('offline'));
    render(<PublicInvoiceView token="t" />);
    expect(await screen.findByTestId('public-invoice-retry')).toBeInTheDocument();
  });

  it.each([
    [401, "This invoice link doesn't work", 'ask the company that sent it for a new one'],
    [400, "This invoice link doesn't work", 'ask the company that sent it for a new one'],
    [410, 'This invoice is no longer available', 'Ask the company that sent it'],
  ])('%i: title, reason and who to ask, with nothing to try again', async (statusCode, title, next) => {
    vi.spyOn(portalApi, 'getPublicInvoice').mockResolvedValue({ error: 'x', statusCode });
    render(<PublicInvoiceView token="t" />);
    expect(await screen.findByRole('heading', { level: 1, name: title })).toHaveFocus();
    expect(screen.getByTestId('public-invoice-error')).toHaveTextContent(next);
    expect(screen.queryByTestId('public-invoice-retry')).toBeNull();
  });
});

describe('PublicInvoiceView — back from the payment page, not confirmed yet', () => {
  it('offers no Pay, says why, and Check again shows the payment once it is there', async () => {
    returned('pending=1');
    const get = vi.spyOn(portalApi, 'getPublicInvoice').mockResolvedValue(ok(detail()));
    render(<PublicInvoiceView token="t" />);
    const notice = await screen.findByTestId('public-invoice-pending-banner');
    expect(screen.queryByTestId('public-invoice-pay')).toBeNull();
    expect(notice).toHaveTextContent("You can't pay again while we confirm it");

    fireEvent.click(screen.getByTestId('public-invoice-check-again'));
    await waitFor(() => expect(screen.getByTestId('public-invoice-check-result')).toHaveTextContent(/Last checked at .*not confirmed yet/));
    // A payment that was never finished has a way back to Pay.
    expect(screen.getByTestId('public-invoice-check-result')).toHaveTextContent("If you didn't finish paying, or something is still left to pay, open the invoice again from your email");
    expect(screen.getByTestId('public-invoice-check-result')).toHaveTextContent('contact Example IT');
    expect(screen.queryByTestId('public-invoice-pay')).toBeNull();

    get.mockResolvedValue(ok(paid()));
    fireEvent.click(screen.getByTestId('public-invoice-check-again'));
    expect(await screen.findByTestId('public-invoice-paid-banner')).toBeInTheDocument();
    // The button is gone; the keyboard focus goes to what replaced it.
    await waitFor(() => expect(screen.getByTestId('public-invoice-notices')).toHaveFocus());
    expect(screen.getByTestId('public-invoice-notices')).toContainElement(screen.getByTestId('public-invoice-paid-banner'));
    expect(screen.queryByTestId('public-invoice-pending-banner')).toBeNull();
    expect(screen.queryByTestId('public-invoice-pay')).toBeNull();
  });

  it('a second click while checking asks once, and the button keeps the focus', async () => {
    returned('pending=1');
    const get = vi.spyOn(portalApi, 'getPublicInvoice');
    let answer!: (v: ReturnType<typeof ok>) => void;
    get.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    render(<PublicInvoiceView token="t" initial={detail()} />);
    const button = screen.getByTestId('public-invoice-check-again');
    button.focus();
    fireEvent.click(button); fireEvent.click(button);
    expect(get).toHaveBeenCalledTimes(1);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveTextContent('Checking…');
    expect(button).toHaveFocus();
    await act(async () => answer(ok(detail())));
    expect(button).toHaveAttribute('aria-disabled', 'false');
  });

  it.each([['fails', false], ['throws', true]])('a check that %s says so and keeps Pay away', async (_label, throws) => {
    returned('pending=1');
    const get = vi.spyOn(portalApi, 'getPublicInvoice');
    if (throws) get.mockRejectedValue(new Error('offline')); else get.mockResolvedValue({ error: 'Network error' });
    render(<PublicInvoiceView token="t" initial={detail()} />);
    fireEvent.click(screen.getByTestId('public-invoice-check-again'));
    await waitFor(() => expect(screen.getByTestId('public-invoice-check-result')).toHaveTextContent("We couldn't check just now"));
    expect(screen.queryByTestId('public-invoice-pay')).toBeNull();
    expect(screen.getByTestId('public-invoice-check-again')).toHaveAttribute('aria-disabled', 'false');
  });

  it('a confirmed deposit ends the wait and offers the rest, also after a reload', async () => {
    returned('pending=1');
    vi.spyOn(portalApi, 'getPublicInvoice').mockResolvedValue(ok(depositPaid()));
    const view = render(<PublicInvoiceView token="t" initial={detail()} />);
    expect(screen.queryByTestId('public-invoice-pay')).toBeNull();
    // What was paid before this return stays in the address, with the router's state.
    expect(window.location.search).toBe('?pending=1&before=0.00');
    expect(window.history.state).toEqual({ keep: 1 });
    fireEvent.click(screen.getByTestId('public-invoice-check-again'));
    expect(await screen.findByTestId('public-invoice-paid-banner')).toHaveTextContent('Payment received');
    await waitFor(() => expect(screen.getByTestId('public-invoice-pay')).toHaveTextContent('Pay $60.00'));
    view.unmount();
    render(<PublicInvoiceView token="t" initial={depositPaid()} />);
    expect(screen.queryByTestId('public-invoice-pending-banner')).toBeNull();
    expect(screen.getByTestId('public-invoice-pay')).toBeEnabled();
  });

  it('a later payment that is being confirmed is not mistaken for the earlier deposit', () => {
    returned('pending=1');
    render(<PublicInvoiceView token="t" initial={depositPaid()} />);
    expect(screen.getByTestId('public-invoice-pending-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('public-invoice-pay')).toBeNull();
  });

  it('a reload while it is still being confirmed keeps Pay away', () => {
    returned('pending=1&before=0.00');
    render(<PublicInvoiceView token="t" initial={detail()} />);
    expect(screen.getByTestId('public-invoice-check-again')).toBeInTheDocument();
    expect(screen.queryByTestId('public-invoice-pay')).toBeNull();
  });

  it('does not ask for a payment another way while it confirms this one', () => {
    returned('pending=1');
    render(<PublicInvoiceView token="t" initial={detail({}, { payable: false,
      autopayStatus: { state: 'skipped', amount: null, currency: 'USD', chargeDate: null, fee: null, methodLabel: null, methodType: null, reason: null, paidAt: null, canPayNow: false } as never })} />);
    expect(document.body.textContent).not.toContain('Please pay it below');
    expect(document.body.textContent).not.toContain('to pay.');
  });

  it('a cancelled payment (no flag) offers Pay', () => {
    render(<PublicInvoiceView token="t" initial={detail()} />);
    expect(screen.getByTestId('public-invoice-pay')).toBeEnabled();
    expect(screen.queryByTestId('public-invoice-check-again')).toBeNull();
    expect(window.location.search).toBe('');
  });

  it('a received payment the invoice does not show yet can be checked again', async () => {
    returned('paid=1');
    vi.spyOn(portalApi, 'getPublicInvoice').mockResolvedValue(ok(paid()));
    render(<PublicInvoiceView token="t" initial={detail()} />);
    expect(screen.queryByTestId('public-invoice-pay')).toBeNull();
    fireEvent.click(screen.getByTestId('public-invoice-check-again'));
    await waitFor(() => expect(screen.getByTestId('public-invoice-paid-banner')).toHaveTextContent('Paid'));
    expect(screen.queryByTestId('public-invoice-check-again')).toBeNull();
  });

  it('a received payment that never reaches the invoice names whom to contact', async () => {
    returned('paid=1');
    vi.spyOn(portalApi, 'getPublicInvoice').mockResolvedValue(ok(detail()));
    render(<PublicInvoiceView token="t" initial={detail()} />);
    fireEvent.click(screen.getByTestId('public-invoice-check-again'));
    await waitFor(() => expect(screen.getByTestId('public-invoice-check-result')).toHaveTextContent('contact Example IT'));
    expect(screen.queryByTestId('public-invoice-pay')).toBeNull();
  });

  it('a received deposit that is already on the invoice says how to pay the rest', () => {
    returned('paid=1');
    render(<PublicInvoiceView token="t" initial={depositPaid()} />);
    const banner = screen.getByTestId('public-invoice-paid-banner');
    expect(banner).toHaveTextContent('To pay the rest, open the invoice again from your email');
    expect(banner).not.toHaveTextContent('It may take a moment');
  });
});
