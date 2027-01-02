import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteWorkspace from './QuoteWorkspace';
import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';
import { getQuoteShareLink, resendQuote } from '../../../lib/api/quotes';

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
  getQuoteShareLink: vi.fn(),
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

  /** A draft with a line, whose customer is changed; `read` answers every read after the change. */
  const changeCustomer = async (patch: () => Response, read: () => Promise<Response>) => {
    orgs.list = [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }];
    let tried = false;
    const state = { read };
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') { tried = true; return patch(); }
      if (input === '/quotes/q-1') return tried ? state.read() : json({ data: draftOf('org-1') });
      if (input === '/orgs/organizations/org-1') return json({ billingContact: { email: 'former@customer.example' } });
      if (input === '/orgs/organizations/org-2') return json({ billingContact: { email: 'new@customer.example' } });
      return json({ data: [] });
    });
    render(<QuoteWorkspace id="q-1" />);
    fireEvent.click(await screen.findByTestId('quote-customer-trigger'));
    fireEvent.click(await screen.findByTestId('quote-customer-option-org-2'));
    fireEvent.click(await screen.findByTestId('quote-customer-confirm'));
    return state;
  };
  const draftOf = (orgId: string) => ({
    ...sent, recipients: [],
    quote: { ...sent.quote, status: 'draft', sentAt: null, orgId },
    blocks: [{ id: 'b-1', quoteId: 'q-1', orgId, blockType: 'line_items', content: {}, sortOrder: 0, createdAt: '' }],
    lines: [{
      id: 'l-1', quoteId: 'q-1', blockId: 'b-1', orgId, sourceType: 'manual', catalogItemId: null, parentLineId: null,
      unitCost: null, sku: null, partNumber: null, name: 'Support', description: null, quantity: '1.00', unitPrice: '100.00',
      taxable: false, customerVisible: true, lineTotal: '100.00', recurrence: 'one_time', termMonths: null,
      billingFrequency: null, sortOrder: 0, createdAt: '',
    }],
  });

  it('holds Send after a customer change whose re-read failed, and fills in the new customer after Retry', async () => {
    const state = await changeCustomer(() => json({ data: {} }), async () => json({}, false));
    const notice = await screen.findByTestId('quote-stale');
    await waitFor(() => expect(screen.getByTestId('quote-send')).toHaveAttribute('aria-disabled', 'true'));
    expect(screen.getByTestId('quote-actions-stale-hint')).toHaveTextContent('may have changed');
    expect(screen.getByTestId('quote-send')).toHaveAccessibleDescription(/may have changed/);
    expect(screen.getByTestId('quote-accept-on-behalf')).toBeDisabled();
    expect(fetchMock.mock.calls.some(([u]) => u === '/orgs/organizations/org-1')).toBe(false);

    state.read = async () => json({ data: draftOf('org-2') });
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('quote-send')).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(screen.getByTestId('quote-send'));
    await waitFor(() => expect(screen.getByTestId('quote-send-to')).toHaveValue('new@customer.example'));
    orgs.list = [];
  });

  it('makes a Send pressed during the re-read wait for it, and opens it for the new customer', async () => {
    let answerRead!: (r: Response) => void;
    await changeCustomer(() => json({ data: {} }), () => new Promise<Response>((r) => { answerRead = r; }));
    await waitFor(() => expect(answerRead).toBeTypeOf('function'));
    fireEvent.click(screen.getByTestId('quote-send'));
    expect(screen.queryByTestId('quote-send-to')).toBeNull();
    await act(async () => answerRead(json({ data: draftOf('org-2') })));
    await waitFor(() => expect(screen.getByTestId('quote-send-to')).toHaveValue('new@customer.example'));
    expect(fetchMock.mock.calls.some(([u]) => u === '/orgs/organizations/org-1')).toBe(false);
    orgs.list = [];
  });

  it('drops a Send that waited for a re-read that failed', async () => {
    let answerRead!: (r: Response) => void;
    await changeCustomer(() => json({ data: {} }), () => new Promise<Response>((r) => { answerRead = r; }));
    await waitFor(() => expect(answerRead).toBeTypeOf('function'));
    fireEvent.click(screen.getByTestId('quote-send'));
    await act(async () => answerRead(json({}, false)));
    expect(await screen.findByTestId('quote-actions-stale-hint')).toBeInTheDocument();
    expect(screen.queryByTestId('quote-send-to')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('may have changed') }));
    orgs.list = [];
  });

  /** Send without an answer; `after` answers the reads that follow. */
  const loseSend = async (after: () => Promise<Response>) => {
    const state = { read: async () => json({ data: draftOf('org-1') }), posts: 0 };
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') { state.posts += 1; state.read = after; throw new TypeError('network'); }
      if (input === '/quotes/q-1') return state.read();
      return json({ data: [] });
    });
    render(<QuoteWorkspace id="q-1" />);
    fireEvent.click(await screen.findByTestId('quote-send'));
    fireEvent.change(await screen.findByTestId('quote-send-to'), { target: { value: 'ap@customer.example' } });
    fireEvent.click(screen.getByTestId('quote-send-confirm'));
    return state;
  };

  it('holds an open message whose quote could not be read again, with Retry in the dialog', async () => {
    const state = await loseSend(async () => json({}, false));
    const held = await screen.findByTestId('quote-send-stale');
    expect(screen.getByTestId('quote-send-confirm')).toHaveAttribute('aria-disabled', 'true');
    state.read = async () => json({ data: draftOf('org-1') });
    fireEvent.click(within(held).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('quote-send-confirm')).not.toHaveAttribute('aria-disabled'));
    expect(screen.getByTestId('quote-send-to')).toHaveValue('ap@customer.example');
    expect(state.posts).toBe(1);
  });

  it('closes the message when the re-read shows that the send without an answer was taken', async () => {
    const draft = draftOf('org-1');
    const state = await loseSend(async () => json({
      data: { ...draft, quote: { ...draft.quote, sendScheduledAt: new Date(Date.now() + 30_000).toISOString() } },
    }));
    expect(await screen.findByTestId('quote-send-undo')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('quote-send-confirm')).toBeNull());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('nothing was sent again') }));
    expect(state.posts).toBe(1);
  });

  it('holds Re-send too', async () => {
    answer = async () => json({}, false);
    await resend();
    await screen.findByTestId('quote-stale');
    await waitFor(() => expect(screen.getByTestId('quote-actions-stale-hint')).toBeInTheDocument());
    expect(screen.getByTestId('quote-resend')).toHaveAttribute('aria-disabled', 'true');
  });

  it('takes back "went through" when a later change is refused', async () => {
    answer = async () => json({}, false);
    await resend();
    expect(await screen.findByTestId('quote-stale')).toHaveTextContent('went through');
    // Any refused action of the page, here the link that is asked for by hand.
    vi.mocked(getQuoteShareLink).mockResolvedValue(json({ error: 'nope' }, false));
    fireEvent.click(screen.getByTestId('quote-actions-menu'));
    fireEvent.click(await screen.findByTestId('quote-copy-share-link'));
    await waitFor(() => expect(screen.getByTestId('quote-stale')).not.toHaveTextContent('went through'));
    expect(screen.getByTestId('quote-stale')).toHaveTextContent('may be old');
  });
});
