// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PublicQuoteDetail } from '@/lib/api';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/replaceLocation', () => ({ replaceLocation: vi.fn() }));

import { replaceLocation } from '@/lib/replaceLocation';
import { PublicQuoteView } from './PublicQuoteView';

afterEach(() => { cleanup(); vi.clearAllMocks(); window.history.replaceState({}, '', '/'); });

const quote = (status: string) => ({
  quote: {
    id: 'quote-1', quoteNumber: 'Q-2026-0042', title: 'Managed Services', status, currencyCode: 'USD',
    issueDate: '2026-07-01', expiryDate: '2026-08-01', subtotal: '100.00', taxRate: null, taxTotal: '0.00', total: '100.00',
    oneTimeTotal: '100.00', monthlyRecurringTotal: '0.00', annualRecurringTotal: '0.00', depositType: 'none', depositAmount: null,
    dueOnAcceptanceTotal: '100.00', depositDueTotal: null, categoryBreakdown: [], billToName: 'Example Customer', introNotes: null,
    terms: null, sellerSnapshot: null, coverPage: null, termsAndConditions: null,
  },
  blocks: [], lines: [],
  branding: { partnerName: 'Example IT', logoUrl: null, primaryColor: null },
}) as unknown as PublicQuoteDetail;

describe('PublicQuoteView — a link that opens no proposal', () => {
  it.each([
    // The page passes no error for a 401: unknown, expired and spent links answer the same.
    ['a 401', {}],
    ['the same answer with its status', { error: 'This link is invalid or has expired', statusCode: 401 }],
    ['a cut-off link (400)', { error: 'token: Too small', statusCode: 400 }],
  ])('%s: title, reason and who to ask', (_label, props) => {
    render(<PublicQuoteView token="t" initial={null} {...props} />);
    const panel = screen.getByTestId('public-quote-error');
    expect(screen.getByRole('heading', { level: 1, name: "This proposal link doesn't work" })).toHaveFocus();
    expect(panel).toHaveTextContent('It may have expired');
    expect(panel).toHaveTextContent('ask the company that sent it for a new one');
    expect(screen.queryByTestId('public-quote-retry')).toBeNull();
  });

  it.each([
    ['410 by its text', { error: 'This link is no longer available' }],
    ['404 by its text', { error: 'Quote not found' }],
    ['410 by its status', { error: 'gone', statusCode: 410 }],
  ])('%s: no longer available, and nothing to try again', (_label, props) => {
    render(<PublicQuoteView token="t" initial={null} {...props} />);
    expect(screen.getByRole('heading', { level: 1, name: 'This proposal is no longer available' })).toHaveFocus();
    expect(screen.getByTestId('public-quote-error')).toHaveTextContent('Ask the company that sent it');
    expect(screen.queryByTestId('public-quote-retry')).toBeNull();
  });

  it.each([
    ['a lost connection', { error: 'Network error' }],
    ['a server error', { error: 'Internal Server Error', statusCode: 500 }],
    ['too many requests', { error: 'Too many requests', statusCode: 429 }],
  ])('%s is never called expired and can be tried again once per click', (_label, props) => {
    window.history.replaceState({}, '', '/quote/token-1?x=1#part');
    render(<PublicQuoteView token="t" initial={null} {...props} />);
    const panel = screen.getByTestId('public-quote-error');
    expect(screen.getByRole('heading', { level: 1, name: "We couldn't open this proposal" })).toHaveFocus();
    expect(panel.textContent).not.toMatch(/expired|invalid|Network error|Internal|Too many/);
    fireEvent.click(screen.getByTestId('public-quote-retry'));
    fireEvent.click(screen.getByTestId('public-quote-retry'));
    // Without the hash: the same address with a hash would only scroll.
    expect(replaceLocation).toHaveBeenCalledExactlyOnceWith('/quote/token-1?x=1');
  });
});

describe('PublicQuoteView — an answered or old proposal opened again', () => {
  it('declined: says so and whom to ask, above the document', () => {
    render(<PublicQuoteView token="t" initial={quote('declined')} />);
    const notice = screen.getByTestId('public-quote-closed');
    expect(notice).toHaveTextContent('This proposal was declined.');
    expect(notice).toHaveTextContent('ask Example IT to send you a new one');
    expect(notice.compareDocumentPosition(screen.getByTestId('document-root')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId('public-quote-accept')).toBeNull();
  });

  it('expired: says so and whom to ask', () => {
    render(<PublicQuoteView token="t" initial={quote('expired')} />);
    const notice = screen.getByTestId('public-quote-closed');
    expect(notice).toHaveTextContent('This proposal has expired.');
    expect(notice).toHaveTextContent('Ask Example IT to send you an updated one');
  });

  it.each(['viewed', 'converted'])('%s: no such notice', (status) => {
    render(<PublicQuoteView token="t" initial={quote(status)} />);
    expect(screen.queryByTestId('public-quote-closed')).toBeNull();
  });

  it('declining on this page thanks the customer and does not add the reopened notice', async () => {
    const { portalApi } = await import('@/lib/api');
    vi.spyOn(portalApi, 'declinePublicQuote').mockResolvedValue({ data: { data: { status: 'declined' } } });
    render(<PublicQuoteView token="t" initial={quote('viewed')} />);
    fireEvent.click(screen.getByTestId('public-quote-decline'));
    fireEvent.click(screen.getByTestId('public-quote-decline-confirm'));
    expect(await screen.findByText('Thanks — Example IT has been notified.')).toBeInTheDocument();
    expect(screen.queryByTestId('public-quote-closed')).toBeNull();
  });
});
