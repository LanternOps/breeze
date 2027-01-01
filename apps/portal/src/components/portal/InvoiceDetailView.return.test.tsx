// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { portalApi, type InvoiceDetail } from '@/lib/api';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/replaceLocation', () => ({ replaceLocation: vi.fn() }));

import { withBase } from '@/lib/basePath';
import { replaceLocation } from '@/lib/replaceLocation';
import InvoiceDetailView from './InvoiceDetailView';

const detail = (invoice: Partial<InvoiceDetail['invoice']> = {}, over: Partial<InvoiceDetail> = {}): InvoiceDetail => ({
  invoice: {
    id: 'inv-1', invoiceNumber: 'INV-2026-0001', status: 'sent', currencyCode: 'USD', issueDate: '2026-08-01', dueDate: '2026-08-31',
    total: '100.00', amountPaid: '0.00', balance: '100.00', depositDue: null, subtotal: '100.00', taxTotal: '0.00', taxRate: null,
    billToName: 'Example Customer', notes: null, displayStatus: 'sent', ...invoice,
  },
  lines: [], documentLocale: 'en',
  branding: { partnerName: 'Example IT', logoUrl: null, primaryColor: null, theme: 'classic', pageSize: 'letter' }, ...over,
}) as InvoiceDetail;
const clean = withBase('/invoices/inv-1');
const paid = () => ({ data: detail({ status: 'paid', amountPaid: '100.00', balance: '0.00' }), statusCode: 200 });

beforeEach(() => {
  window.history.replaceState({}, '', '/?paid=1&session_id=cs_test');
  vi.spyOn(portalApi, 'getInvoice').mockResolvedValue(paid());
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.mocked(replaceLocation).mockClear(); window.history.replaceState({}, '', '/'); });

describe('InvoiceDetailView — back from the payment page', () => {
  it('offers no Pay while it confirms, then opens the settled invoice', async () => {
    let answer!: (v: { data: { settled: boolean }; statusCode: number }) => void;
    vi.spyOn(portalApi, 'settleInvoice').mockReturnValue(new Promise(resolve => { answer = resolve; }));
    render(<InvoiceDetailView detail={detail()} />);
    expect(screen.getByTestId('invoice-settle-confirming')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-pay-button')).toBeNull();
    await act(async () => answer({ data: { settled: true }, statusCode: 200 }));
    expect(replaceLocation).toHaveBeenCalledExactlyOnceWith(clean);
  });

  it('not confirmed yet: no Pay, says why, and Check again asks the server again', async () => {
    const settle = vi.spyOn(portalApi, 'settleInvoice').mockResolvedValue({ data: { settled: false }, statusCode: 200 });
    const get = vi.spyOn(portalApi, 'getInvoice').mockResolvedValue({ data: detail(), statusCode: 200 });
    render(<InvoiceDetailView detail={detail()} />);
    const notice = await screen.findByTestId('invoice-settle-pending');
    expect(notice).toHaveTextContent("You can't pay again while we confirm it");
    expect(screen.queryByTestId('invoice-pay-button')).toBeNull();
    expect(get).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('invoice-check-again'));
    await waitFor(() => expect(screen.getByTestId('invoice-check-result')).toHaveTextContent(/Last checked at .*not confirmed yet/));
    expect(screen.getByTestId('invoice-check-result')).toHaveTextContent("If you didn't finish paying, open this invoice again from your invoice list");
    expect(settle).toHaveBeenCalledTimes(2);
    expect(settle).toHaveBeenLastCalledWith('inv-1', 'cs_test');
    expect(screen.queryByTestId('invoice-pay-button')).toBeNull();

    settle.mockResolvedValue({ data: { settled: true }, statusCode: 200 });
    get.mockResolvedValue(paid());
    fireEvent.click(screen.getByTestId('invoice-check-again'));
    await waitFor(() => expect(replaceLocation).toHaveBeenCalledExactlyOnceWith(clean));
  });

  it('a payment the server took but did not book never brings Pay back', async () => {
    vi.spyOn(portalApi, 'settleInvoice').mockResolvedValue({ data: { settled: true }, statusCode: 200 });
    vi.spyOn(portalApi, 'getInvoice').mockResolvedValue({ data: detail(), statusCode: 200 });
    render(<InvoiceDetailView detail={detail()} />);
    fireEvent.click(await screen.findByTestId('invoice-check-again'));
    await waitFor(() => expect(screen.getByTestId('invoice-check-result')).toHaveTextContent('contact Example IT'));
    expect(screen.queryByTestId('invoice-pay-button')).toBeNull();
    expect(replaceLocation).not.toHaveBeenCalled();
  });

  it('a settled payment opens the invoice even when reading it fails', async () => {
    vi.spyOn(portalApi, 'settleInvoice').mockResolvedValue({ data: { settled: true }, statusCode: 200 });
    vi.spyOn(portalApi, 'getInvoice').mockRejectedValue(new Error('offline'));
    render(<InvoiceDetailView detail={detail()} />);
    await waitFor(() => expect(replaceLocation).toHaveBeenCalledExactlyOnceWith(clean));
  });

  it('a check finds a booked payment even when asking about the payment fails', async () => {
    vi.spyOn(portalApi, 'settleInvoice').mockResolvedValue({ error: 'x', statusCode: 500 });
    render(<InvoiceDetailView detail={detail()} />);
    await screen.findByTestId('invoice-settle-failed');
    expect(replaceLocation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('invoice-check-again'));
    await waitFor(() => expect(replaceLocation).toHaveBeenCalledExactlyOnceWith(clean));
  });

  it('the button keeps the focus when the answer changes from waiting to failed', async () => {
    const settle = vi.spyOn(portalApi, 'settleInvoice').mockResolvedValue({ data: { settled: false }, statusCode: 200 });
    vi.spyOn(portalApi, 'getInvoice').mockResolvedValue({ error: 'x', statusCode: 500 });
    render(<InvoiceDetailView detail={detail()} />);
    const button = await screen.findByTestId('invoice-check-again');
    settle.mockResolvedValue({ error: 'x', statusCode: 500 });
    button.focus(); fireEvent.click(button);
    await screen.findByTestId('invoice-settle-failed');
    expect(screen.getByTestId('invoice-check-again')).toHaveFocus();
  });

  it('with the page telling it about the return, Pay is not even in the first render', () => {
    window.history.replaceState({}, '', '/');
    render(<InvoiceDetailView detail={detail()} returned />);
    expect(screen.queryByTestId('invoice-pay-button')).toBeNull();
    expect(screen.getByTestId('invoice-settle-confirming')).toBeInTheDocument();
  });

  it.each([
    ['the invoice is paid', { status: 'paid', amountPaid: '100.00', balance: '0.00' }],
    ['more is paid than before', { status: 'partially_paid', amountPaid: '40.00', balance: '60.00' }],
  ] as const)('a check also finds the payment on the invoice itself: %s', async (_label, now) => {
    vi.spyOn(portalApi, 'settleInvoice').mockResolvedValue({ data: { settled: false }, statusCode: 200 });
    vi.spyOn(portalApi, 'getInvoice').mockResolvedValue({ data: detail(now), statusCode: 200 });
    render(<InvoiceDetailView detail={detail()} />);
    fireEvent.click(await screen.findByTestId('invoice-check-again'));
    await waitFor(() => expect(replaceLocation).toHaveBeenCalledExactlyOnceWith(clean));
  });

  it('a failed confirmation is one message with a button, never an active Pay beside it', async () => {
    const settle = vi.spyOn(portalApi, 'settleInvoice').mockRejectedValue(new Error('offline'));
    vi.spyOn(portalApi, 'getInvoice').mockRejectedValue(new Error('offline'));
    render(<InvoiceDetailView detail={detail()} />);
    const notice = await screen.findByTestId('invoice-settle-failed');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent('Example IT');
    expect(screen.queryByTestId('invoice-pay-error')).toBeNull();
    expect(screen.queryByTestId('invoice-pay-button')).toBeNull();
    settle.mockResolvedValue({ data: { settled: true }, statusCode: 200 });
    fireEvent.click(screen.getByTestId('invoice-check-again'));
    await waitFor(() => expect(replaceLocation).toHaveBeenCalledWith(clean));
  });

  it('a return without a session id checks the invoice itself', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    window.history.replaceState({}, '', '/?paid=1');
    const settle = vi.spyOn(portalApi, 'settleInvoice');
    const get = vi.spyOn(portalApi, 'getInvoice').mockResolvedValue({ error: 'Network error' });
    render(<InvoiceDetailView detail={detail()} />);
    fireEvent.click(await screen.findByTestId('invoice-check-again'));
    expect(await screen.findByTestId('invoice-settle-failed')).toBeInTheDocument();
    get.mockResolvedValue({ data: detail({ status: 'paid' }), statusCode: 200 });
    fireEvent.click(screen.getByTestId('invoice-check-again'));
    await waitFor(() => expect(replaceLocation).toHaveBeenCalledWith(clean));
    expect(settle).not.toHaveBeenCalled();
  });

  it('a second click while checking asks once and the button keeps the focus', async () => {
    const settle = vi.spyOn(portalApi, 'settleInvoice').mockResolvedValue({ data: { settled: false }, statusCode: 200 });
    render(<InvoiceDetailView detail={detail()} />);
    const button = await screen.findByTestId('invoice-check-again');
    settle.mockReturnValue(new Promise(() => {}));
    button.focus();
    fireEvent.click(button); fireEvent.click(button);
    expect(settle).toHaveBeenCalledTimes(2); // the return and one check
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
  });

  it('an answer that arrives after the page was left opens nothing', async () => {
    const settle = vi.spyOn(portalApi, 'settleInvoice').mockResolvedValue({ data: { settled: false }, statusCode: 200 });
    const view = render(<InvoiceDetailView detail={detail()} />);
    const button = await screen.findByTestId('invoice-check-again');
    let answer!: (v: { data: { settled: boolean }; statusCode: number }) => void;
    settle.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    fireEvent.click(button);
    view.unmount();
    await act(async () => answer({ data: { settled: true }, statusCode: 200 }));
    expect(replaceLocation).not.toHaveBeenCalled();
  });

  it('an invoice that is already paid shows that, not a payment being confirmed', async () => {
    vi.spyOn(portalApi, 'settleInvoice').mockResolvedValue({ data: { settled: false }, statusCode: 200 });
    render(<InvoiceDetailView detail={detail({ status: 'paid', amountPaid: '100.00', balance: '0.00' })} />);
    await act(async () => {});
    expect(screen.getByText('Paid. Thank you.')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-settle-pending')).toBeNull();
  });

  it('a cancelled payment (no flags) offers Pay', () => {
    window.history.replaceState({}, '', '/');
    const settle = vi.spyOn(portalApi, 'settleInvoice');
    render(<InvoiceDetailView detail={detail()} />);
    expect(screen.getByTestId('invoice-pay-button')).toBeEnabled();
    expect(settle).not.toHaveBeenCalled();
  });
});
