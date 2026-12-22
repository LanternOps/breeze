import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteWorkspace from './QuoteWorkspace';
import { fetchWithAuth } from '../../../stores/auth';
import { resendQuote } from '../../../lib/api/quotes';

vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: vi.fn() }) }));
vi.mock('../../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
const orgs = vi.hoisted(() => ({ list: [] as { id: string; name: string }[] }));
vi.mock('../../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { organizations: { id: string; name: string }[] }) => unknown) =>
    selector({ organizations: orgs.list }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../../../lib/api/quotes', async (original) => ({
  ...(await original<typeof import('../../../lib/api/quotes')>()),
  resendQuote: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const sent = {
  quote: {
    id: 'q-1', quoteNumber: 'Q-1', partnerId: 'p-1', orgId: 'org-1', siteId: null,
    status: 'sent', currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '100.00',
    taxRate: null, taxTotal: '0.00', total: '100.00', oneTimeTotal: '100.00', monthlyRecurringTotal: '0.00',
    annualRecurringTotal: '0.00', billToName: 'Acme', introNotes: null, terms: null,
    termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
    convertedAt: null, convertedInvoiceId: null, sentAt: '2026-06-01T00:00:00Z', viewedAt: null,
    createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
  blocks: [], lines: [], recipients: ['ap@customer.example'],
};

describe('QuoteWorkspace when the quote cannot be read again', () => {
  let answer: () => Promise<Response>;
  let resent: boolean;
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    resent = false;
    answer = async () => json({ data: sent });
    vi.mocked(resendQuote).mockImplementation(async () => { resent = true; return json({ data: { emailed: true, origin: 'reproduced' } }); });
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/quotes/q-1') return resent ? answer() : json({ data: sent });
      return json({ data: [] });
    });
  });

  const resend = async () => {
    render(<QuoteWorkspace id="q-1" />);
    await screen.findByTestId('quote-workspace');
    fireEvent.click(screen.getByTestId('quote-resend'));
    fireEvent.click(await screen.findByTestId('quote-send-confirm'));
    await waitFor(() => expect(resendQuote).toHaveBeenCalled());
  };

  it.each([
    ['a refusal', async () => json({}, false)],
    ['a lost connection', async () => { throw new Error('offline'); }],
    ['a missing quote', async () => json({}, false, 404)],
    ['an answer without a quote', async () => json({})],
  ])('says that the change went through and the page may be old after %s', async (_name, failed) => {
    answer = failed as () => Promise<Response>;
    await resend();
    const notice = await screen.findByTestId('quote-stale');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent('Your change went through');
    expect(notice).toHaveTextContent('may be old');
    expect(screen.getByTestId('quote-workspace')).toBeInTheDocument();
  });

  it('reads again on Retry and takes the notice away', async () => {
    answer = async () => json({}, false);
    await resend();
    const notice = await screen.findByTestId('quote-stale');
    answer = async () => json({ data: { ...sent, quote: { ...sent.quote, status: 'viewed' } } });
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('quote-stale')).toBeNull());
    expect(screen.getByTestId('quote-workspace-status')).toHaveTextContent('Viewed');
  });

  it('does not claim that a refused customer change went through', async () => {
    orgs.list = [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }];
    let tried = false;
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') { tried = true; return json({ error: 'nope' }, false); }
      if (input === '/quotes/q-1') return tried ? json({}, false) : json({ data: { ...sent, quote: { ...sent.quote, status: 'draft' } } });
      return json({ data: [] });
    });
    render(<QuoteWorkspace id="q-1" />);
    fireEvent.click(await screen.findByTestId('quote-customer-trigger'));
    fireEvent.click(await screen.findByTestId('quote-customer-option-org-2'));
    fireEvent.click(await screen.findByTestId('quote-customer-confirm'));
    const notice = await screen.findByTestId('quote-stale');
    expect(notice).not.toHaveTextContent('went through');
    expect(notice).toHaveTextContent('may be old');
    orgs.list = [];
  });

  it('shows no notice while the reads work', async () => {
    await resend();
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => u === '/quotes/q-1').length).toBeGreaterThan(1));
    expect(screen.queryByTestId('quote-stale')).toBeNull();
  });
});
