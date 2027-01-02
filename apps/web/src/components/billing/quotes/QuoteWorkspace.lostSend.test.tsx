import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteWorkspace from './QuoteWorkspace';
import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';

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
vi.mock('../../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { organizations: { id: string; name: string }[] }) => unknown) => selector({ organizations: [] }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const lost = () => { throw new TypeError('network'); };

const document_ = (over: Record<string, unknown> = {}) => ({
  quote: {
    id: 'q-1', quoteNumber: 'Q-1', partnerId: 'p-1', orgId: 'org-1', siteId: null,
    status: 'draft', currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '100.00',
    taxRate: null, taxTotal: '0.00', total: '100.00', oneTimeTotal: '100.00', monthlyRecurringTotal: '0.00',
    annualRecurringTotal: '0.00', billToName: 'Acme', introNotes: null, terms: null,
    termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
    convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null,
    createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...over,
  },
  blocks: [{ id: 'b-1', quoteId: 'q-1', orgId: 'org-1', blockType: 'line_items', content: {}, sortOrder: 0, createdAt: '' }],
  lines: [{
    id: 'l-1', quoteId: 'q-1', blockId: 'b-1', orgId: 'org-1', sourceType: 'manual', catalogItemId: null, parentLineId: null,
    unitCost: null, sku: null, partNumber: 'P-1', name: 'Support', description: null, quantity: '1.00', unitPrice: '100.00',
    taxable: false, customerVisible: true, lineTotal: '100.00', recurrence: 'one_time', termMonths: null,
    billingFrequency: null, sortOrder: 0, createdAt: '',
  }],
  recipients: over.status === 'sent' ? ['ap@example.com'] : [],
});
const scheduled = () => document_({ sendScheduledAt: new Date(Date.now() + 30_000).toISOString() });

let server: { doc: ReturnType<typeof document_>; read: () => Promise<Response>; write: () => Promise<Response> | Response };
beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  server = { doc: document_(), read: async () => json({ data: server.doc }), write: () => json({ data: {} }) };
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') return server.write();
    if (url === '/quotes/q-1') return server.read();
    return json({ data: [] });
  });
});

const posts = () => fetchMock.mock.calls.filter(([, i]) => i?.method === 'POST').length;
const confirm = () => screen.getByTestId('quote-send-confirm');
const messages = () => vi.mocked(showToast).mock.calls.map(([x]) => x.message);
const compose = async (open = 'quote-send') => {
  render(<QuoteWorkspace id="q-1" />);
  fireEvent.click(await screen.findByTestId(open));
  fireEvent.change(await screen.findByTestId('quote-send-to'), { target: { value: 'ap@example.com' } });
  fireEvent.change(screen.getByTestId('quote-send-message'), { target: { value: 'As discussed' } });
  fireEvent.click(confirm());
  await act(async () => {});
};
const unreadable = () => { server.read = async () => lost(); };
const readable = () => { server.read = async () => json({ data: server.doc }); };

describe('a quote whose send has no answer', () => {
  it.each([['no answer', lost], ['a gateway answer', () => json(null, 504)]])(
    'lost after the server (%s), page offline: one message, held; back online the 30 seconds to undo are there', async (_n, write) => {
      server.write = () => { server.doc = scheduled(); unreadable(); return write(); };
      await compose();
      const held = await screen.findByTestId('quote-send-stale');
      expect(held).toHaveTextContent('No answer came back, so it is not known whether this was sent.');
      expect(confirm()).toHaveAttribute('aria-disabled', 'true');
      expect(confirm()).toBeEnabled();
      expect(confirm()).toHaveAccessibleDescription(/not known whether this was sent/);
      expect(messages()).toEqual([]);

      fireEvent.click(confirm());
      await act(async () => {});
      expect(posts()).toBe(1);

      readable();
      await act(async () => { window.dispatchEvent(new Event('online')); });
      expect(await screen.findByTestId('quote-send-undo')).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByTestId('quote-send-confirm')).toBeNull());
      expect(messages()).toEqual([expect.stringContaining('nothing was sent again')]);
      expect(posts()).toBe(1);
    });

  it('lost before the server: says that it was not sent, keeps the text, and a second press sends it once', async () => {
    server.write = lost;
    await compose();
    const note = await screen.findByTestId('quote-send-lost');
    expect(note).toHaveTextContent('it was not sent, and no send is waiting');
    expect(messages()).toEqual([]);
    expect(screen.getByTestId('quote-send-to')).toHaveValue('ap@example.com');
    expect(screen.getByTestId('quote-send-message')).toHaveValue('As discussed');
    expect(confirm()).not.toHaveAttribute('aria-disabled');
    server.write = () => { server.doc = scheduled(); return json({ data: {} }); };
    fireEvent.click(confirm());
    expect(await screen.findByTestId('quote-send-undo')).toBeInTheDocument();
    expect(posts()).toBe(2);
  });

  it('reads again when the window comes back, and on Retry', async () => {
    server.write = () => { unreadable(); return lost(); };
    await compose();
    const held = await screen.findByTestId('quote-send-stale');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(screen.getByTestId('quote-send-stale')).toBeInTheDocument();
    readable();
    fireEvent.click(within(held).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('quote-send-lost')).toBeInTheDocument();
    expect(screen.queryByTestId('quote-send-stale')).toBeNull();
  });

  it('a page of a gateway with 200: the quote is read before it says anything', async () => {
    server.write = () => { server.doc = scheduled(); return json('<html>'); };
    await compose();
    expect(await screen.findByTestId('quote-send-undo')).toBeInTheDocument();
    expect(screen.queryByTestId('quote-send-lost')).toBeNull();
    expect(posts()).toBe(1);
  });

  it('a clock here that is a minute fast: a send that waits is not denied', async () => {
    server.write = () => { server.doc = document_({ sendScheduledAt: new Date(Date.now() - 30_000).toISOString() }); return lost(); };
    await compose();
    await waitFor(() => expect(screen.queryByTestId('quote-send-confirm')).toBeNull());
    expect(messages()).toEqual([expect.stringContaining('nothing was sent again')]);
  });

  it('"Send now" after a lost answer sends this message, not one that was taken back before', async () => {
    server.write = () => { server.doc = scheduled(); return json({ data: {} }); };
    await compose();
    fireEvent.click(await screen.findByTestId('quote-send-undo'));
    server.doc = document_();
    fireEvent.click(await screen.findByTestId('quote-send'));
    fireEvent.change(await screen.findByTestId('quote-send-to'), { target: { value: 'other@example.com' } });
    server.write = () => { server.doc = scheduled(); return lost(); };
    await waitFor(() => expect(confirm()).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(confirm());
    const now = await screen.findByTestId('quote-send-now');
    server.write = () => json({ data: { canceled: true } });
    fireEvent.click(now);
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/send'))).toBe(true));
    const sent = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/send'))![1]!;
    expect(JSON.parse(String(sent.body))).toMatchObject({ to: ['other@example.com'] });
  });

  it('says it once when the customer has the quote already', async () => {
    server.write = () => { server.doc = document_({ status: 'sent', sentAt: '2026-06-02T00:00:00Z' }); return lost(); };
    await compose();
    await waitFor(() => expect(screen.queryByTestId('quote-send-confirm')).toBeNull());
    expect(messages()).toHaveLength(1);
    expect(posts()).toBe(1);
  });

  it('a refusal: the reason, the text stays, and a second press asks the server again', async () => {
    server.write = () => json({ error: 'The quote has no total' }, 409);
    await compose();
    await waitFor(() => expect(messages()).toHaveLength(1));
    expect(screen.queryByTestId('quote-send-lost')).toBeNull();
    expect(screen.getByTestId('quote-send-message')).toHaveValue('As discussed');
    fireEvent.click(confirm());
    await waitFor(() => expect(posts()).toBe(2));
  });

  it('a slow answer: a second press sends nothing', async () => {
    let answer!: (r: Response) => void;
    server.write = () => new Promise<Response>((r) => { answer = r; });
    await compose();
    fireEvent.click(confirm());
    await act(async () => {});
    expect(posts()).toBe(1);
    server.doc = scheduled();
    await act(async () => answer(json({ data: {} })));
    expect(await screen.findByTestId('quote-send-undo')).toBeInTheDocument();
  });

  it('a copy for the customer: the quote cannot show it, so the person is told and decides', async () => {
    server.doc = document_({ status: 'sent', sentAt: '2026-06-02T00:00:00Z' });
    server.write = lost;
    await compose('quote-resend');
    expect(await screen.findByTestId('quote-send-lost')).toHaveTextContent('Ask the customer before you send another one');
    expect(messages()).toEqual([]);
    expect(screen.getByTestId('quote-send-message')).toHaveValue('As discussed');
    expect(posts()).toBe(1);
  });
});
