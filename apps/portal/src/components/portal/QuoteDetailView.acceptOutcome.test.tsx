// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { QuoteDetail } from '@/lib/api';

const { acceptQuote, declineQuote, getInvoice, getQuote } = vi.hoisted(() => ({
  acceptQuote: vi.fn(), declineQuote: vi.fn(), getInvoice: vi.fn(), getQuote: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/api')>()),
  portalApi: { acceptQuote, declineQuote, getInvoice, getQuote },
}));

import { QuoteDetailView } from './QuoteDetailView';

const QUOTE_ID = '22222222-2222-4222-8222-222222222222';

function detail(quote: Record<string, unknown> = {}, top: Record<string, unknown> = {}): QuoteDetail {
  return {
    quote: {
      id: QUOTE_ID, quoteNumber: 'Q-1', title: 'Managed Services', status: 'sent', currencyCode: 'USD',
      total: '200.00', oneTimeTotal: '0.00', monthlyRecurringTotal: '200.00', dueOnAcceptanceTotal: '0.00',
      depositDueTotal: null, ...quote,
    },
    blocks: [], lines: [],
    branding: { partnerName: 'Example MSP', logoUrl: null, primaryColor: null, supportEmail: 'help@example.com', supportPhone: null },
    canAccept: true,
    ...top,
  } as unknown as QuoteDetail;
}

function sign() {
  fireEvent.change(screen.getByTestId('quote-signer'), { target: { value: 'Pat Customer' } });
  fireEvent.click(screen.getByTestId('quote-agree'));
  fireEvent.click(screen.getByTestId('quote-accept'));
}

beforeEach(() => {
  getInvoice.mockResolvedValue({ error: 'Invoice not found', statusCode: 404 });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('accepting a proposal says what follows', () => {
  it('without an issued invoice: the service starts, the invoice follows, and nothing to open', async () => {
    acceptQuote.mockResolvedValue({ data: { data: { invoiceId: 'inv-draft', invoiceIssued: false, status: 'converted' } }, statusCode: 200 });
    render(<QuoteDetailView detail={detail()} />);
    sign();

    const panel = await screen.findByTestId('quote-accept-success');
    expect(panel.textContent).toBe('Accepted. Your service starts as agreed; the first invoice follows.');
    expect(panel.querySelector('a, button')).toBeNull();
    // The form and its focused button are gone; the keyboard continues here.
    await waitFor(() => expect(document.activeElement).toBe(panel));
    // The draft is a 404 to the customer: it is not looked up either.
    expect(getInvoice).not.toHaveBeenCalled();
  });

  it('with an issued invoice: the invoice and its link, as before', async () => {
    acceptQuote.mockResolvedValue({ data: { data: { invoiceId: 'inv-1', invoiceIssued: true, status: 'converted' } }, statusCode: 200 });
    getInvoice.mockResolvedValue({ data: { onlinePaymentAvailable: true } });
    render(<QuoteDetailView detail={detail({ oneTimeTotal: '300.00', dueOnAcceptanceTotal: '300.00' })} />);
    sign();

    expect((await screen.findByTestId('quote-accept-success')).textContent).toContain('Accepted. Your invoice is ready.');
    expect(screen.getByTestId('quote-accepted-invoice').getAttribute('href')).toMatch(/\/invoices\/inv-1$/);
    expect(screen.getByTestId('quote-pay').textContent).toBe('Pay $300.00');
  });

  // A dropped connection has no status at all; a gateway answers 502 or 504.
  const LOST = [
    ['a dropped connection', { error: 'Network error' }],
    ['a 500', { error: "That didn't go through. Nothing was lost — try again in a moment.", statusCode: 500 }],
    ['a 504', { error: "That didn't go through. Nothing was lost — try again in a moment.", statusCode: 504 }],
  ] as const;
  const UNCONFIRMED = "We couldn't confirm your answer. Reload this page before you try again.";
  const declineIt = () => {
    fireEvent.click(screen.getByTestId('quote-decline'));
    fireEvent.click(screen.getByTestId('quote-decline-confirm'));
  };

  it.each(LOST)('an acceptance that went through behind %s shows the accepted state', async (_n, lost) => {
    acceptQuote.mockResolvedValue(lost);
    getQuote.mockResolvedValue({ data: { data: detail({ status: 'converted' }) } });
    render(<QuoteDetailView detail={detail()} />);
    sign();
    const panel = await screen.findByTestId('quote-accept-success');
    expect(panel.textContent).toContain('This proposal has been accepted.');
    await waitFor(() => expect(document.activeElement).toBe(panel));
    expect(screen.queryByTestId('quote-msg')).toBeNull();
    expect(screen.queryByTestId('quote-sign')).toBeNull();
    expect(getQuote).toHaveBeenCalledWith(QUOTE_ID, { redirectOnUnauthorized: false });
  });

  it.each(LOST)('a decline that went through behind %s shows the declined state', async (_n, lost) => {
    declineQuote.mockResolvedValue(lost);
    getQuote.mockResolvedValue({ data: { data: detail({ status: 'declined' }) } });
    render(<QuoteDetailView detail={detail()} />);
    declineIt();
    const msg = await screen.findByTestId('quote-msg');
    expect(msg.textContent).toBe('This proposal has been declined.');
    expect(msg.getAttribute('role')).toBe('status');
    expect(screen.queryByTestId('quote-sign')).toBeNull();
  });

  it.each([
    ['accepting, still open', sign, () => getQuote.mockResolvedValue({ data: { data: detail({ status: 'viewed' }) } })],
    ['accepting, the read fails', sign, () => getQuote.mockResolvedValue({ error: 'Network error' })],
    ['accepting, the read throws', sign, () => getQuote.mockRejectedValue(new Error('offline'))],
    ['declining, still open', declineIt, () => getQuote.mockResolvedValue({ data: { data: detail({ status: 'viewed' }) } })],
    ['declining, the read fails', declineIt, () => getQuote.mockResolvedValue({ error: 'Network error' })],
  ])('a lost answer that cannot be settled says so: %s', async (_n, answer, read) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    acceptQuote.mockResolvedValue({ error: 'Network error' });
    declineQuote.mockResolvedValue({ error: 'Network error' });
    read();
    render(<QuoteDetailView detail={detail()} />);
    answer();
    const msg = await screen.findByTestId('quote-msg');
    expect(msg.textContent).toBe(UNCONFIRMED);
    expect(msg.getAttribute('role')).toBe('alert');
  });

  it('a proposal that expired while the page was open turns into the expired notice', async () => {
    acceptQuote.mockResolvedValue({ error: 'This quote has expired and can no longer be accepted', code: 'QUOTE_EXPIRED', statusCode: 410 });
    // The expiry sweep has not run yet, so the stored status is still open.
    getQuote.mockResolvedValue({ data: { data: detail({ status: 'viewed' }) } });
    render(<QuoteDetailView detail={detail()} />);
    sign();
    const notice = await screen.findByTestId('quote-expired');
    expect(screen.queryByTestId('quote-sign')).toBeNull();
    expect(screen.queryByTestId('quote-msg')).toBeNull();
    await waitFor(() => expect(document.activeElement?.contains(notice)).toBe(true));
    expect(document.activeElement).not.toBe(document.body);
  });

  it.each([
    ['accepting', () => { acceptQuote.mockResolvedValue({ error: 'This quote has been replaced by a newer version', code: 'QUOTE_SUPERSEDED', statusCode: 410 }); return sign; }],
    ['declining', () => { declineQuote.mockResolvedValue({ error: 'Cannot decline a quote in status superseded', code: 'INVALID_STATE', statusCode: 409 }); return declineIt; }],
  ])('%s a proposal replaced meanwhile leads to the new one, without an error', async (_n, refuse) => {
    const answer = refuse();
    getQuote.mockResolvedValue({ data: { data: detail({ status: 'superseded', supersededByQuoteId: 'next-quote' }) } });
    render(<QuoteDetailView detail={detail()} />);
    answer();
    const notice = await screen.findByTestId('portal-quote-superseded');
    expect(notice.textContent).toContain('This proposal has been replaced by a newer version.');
    expect(screen.getByTestId('portal-quote-successor-link').getAttribute('href')).toMatch(/\/quotes\/next-quote$/);
    await waitFor(() => expect(document.activeElement).toBe(notice));
    expect(screen.queryByTestId('quote-msg')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('quote-sign')).toBeNull();
  });

  it('keeps the form and the reason when the refusal changes nothing or the re-read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    acceptQuote.mockResolvedValue({ error: 'One of the device sets no longer exists.', code: 'QUOTE_LINE_REFERENCE_DELETED', statusCode: 409 });
    getQuote.mockRejectedValue(new Error('offline'));
    render(<QuoteDetailView detail={detail()} />);
    sign();
    const msg = await screen.findByTestId('quote-msg');
    expect(msg.textContent).toBe('One of the device sets no longer exists.');
    expect(msg.getAttribute('role')).toBe('alert');
    expect(screen.getByTestId('quote-sign')).toBeTruthy();
  });

  it('declining a proposal someone else already declined says so', async () => {
    declineQuote.mockResolvedValue({ error: 'Cannot decline a quote in status declined', code: 'INVALID_STATE', statusCode: 409 });
    getQuote.mockResolvedValue({ data: { data: detail({ status: 'declined' }) } });
    render(<QuoteDetailView detail={detail()} />);
    fireEvent.click(screen.getByTestId('quote-decline'));
    fireEvent.click(screen.getByTestId('quote-decline-confirm'));
    const msg = await screen.findByTestId('quote-msg');
    expect(msg.textContent).toBe('This proposal has been declined.');
    expect(screen.queryByTestId('quote-sign')).toBeNull();
  });
});

describe('who may accept', () => {
  it('a colleague it was not sent to gets an explanation instead of the signing form', () => {
    render(<QuoteDetailView detail={detail({}, { canAccept: false })} />);
    expect(screen.queryByTestId('quote-sign')).toBeNull();
    const notice = screen.getByTestId('quote-not-recipient');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toContain('Only the person this proposal was sent to can accept or decline it.');
    expect(notice.textContent).toContain('Example MSP');
    expect(notice.querySelector('a')?.getAttribute('href')).toBe('mailto:help@example.com');
  });

  it('leaves the keyboard alone on a page that merely opens', () => {
    render(<QuoteDetailView detail={detail({}, { canAccept: false })} />);
    expect(document.activeElement).toBe(document.body);
  });

  it.each([['a recipient', true], ['an API that does not say', undefined]])('%s gets the signing form', (_n, canAccept) => {
    render(<QuoteDetailView detail={detail({}, { canAccept })} />);
    expect(screen.getByTestId('quote-sign')).toBeTruthy();
    expect(screen.queryByTestId('quote-not-recipient')).toBeNull();
  });

  it('turns into the explanation when the acceptance itself finds the person is no longer a recipient', async () => {
    acceptQuote.mockResolvedValue({ error: 'You are not authorized to accept this quote', code: 'ACCESS_DENIED', statusCode: 403 });
    getQuote.mockResolvedValue({ data: { data: detail({}, { canAccept: false }) } });
    render(<QuoteDetailView detail={detail()} />);
    sign();
    await screen.findByTestId('quote-not-recipient');
    expect(screen.queryByTestId('quote-sign')).toBeNull();
  });

  it.each([[true], [false]])('an expired proposal says whom to ask (canAccept %s)', (canAccept) => {
    render(<QuoteDetailView detail={detail({ status: 'expired' }, { canAccept })} />);
    const notice = screen.getByTestId('quote-expired');
    expect(notice.textContent).toContain('This proposal has expired and can no longer be accepted.');
    expect(notice.textContent).toContain('Contact Example MSP');
    expect(screen.queryByTestId('quote-not-recipient')).toBeNull();
  });

  it('names no address when the provider published none', () => {
    render(<QuoteDetailView detail={detail({ status: 'expired' }, { branding: undefined })} />);
    const notice = screen.getByTestId('quote-expired');
    expect(notice.textContent).toContain('Contact your provider');
    expect(notice.querySelector('a')).toBeNull();
  });

  it('an accepted proposal is not about who may sign', () => {
    render(<QuoteDetailView detail={detail({ status: 'converted' }, { canAccept: false })} />);
    expect(screen.queryByTestId('quote-not-recipient')).toBeNull();
  });
});
