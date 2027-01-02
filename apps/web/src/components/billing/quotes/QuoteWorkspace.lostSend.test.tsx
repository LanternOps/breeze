import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteWorkspace from './QuoteWorkspace';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';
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

  it('a gateway gives up while the server is still at it: nothing is denied, and the second look finds the send', async () => {
    server.write = () => { setTimeout(() => { server.doc = scheduled(); }, 1_000); return json(null, 504); };
    await compose();
    expect(screen.queryByTestId('quote-send-lost')).toBeNull();
    expect(screen.getByTestId('quote-send-stale')).toHaveTextContent('it is not known whether this was sent');
    fireEvent.click(confirm());
    expect(await screen.findByTestId('quote-send-undo')).toBeInTheDocument();
    expect(screen.queryByTestId('quote-send-confirm')).toBeNull();
    expect(messages()).toEqual([expect.stringContaining('nothing was sent again')]);
    expect(posts()).toBe(1);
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

describe('a cancellation of the send that has no clear answer', () => {
  const isSent = () => document_({ status: 'sent', sentAt: '2026-06-02T00:00:00Z' });
  const cancels = () => fetchMock.mock.calls.filter(([, i]) => i?.method === 'DELETE').length;
  const notKnown = () => screen.queryByTestId('quote-cancel-not-known');
  const hold = () => { let open!: () => void; server.read = async () => { await new Promise<void>((r) => { open = r; }); return json({ data: server.doc }); }; return () => act(async () => open()); };
  /** A quote of which this page composed the send, so that Undo and "Send now" are both there. */
  const counting = async () => {
    server.write = () => { server.doc = scheduled(); return json({ data: {} }); };
    await compose();
    await screen.findByTestId('quote-send-undo');
    await waitFor(() => expect(screen.getByTestId('quote-send-now')).not.toHaveAttribute('aria-disabled'));
    vi.mocked(showToast).mockClear();
    fetchMock.mockClear();
  };
  const press = async (id: string) => { fireEvent.click(screen.getByTestId(id)); await act(async () => {}); };

  it.each(['quote-send-undo', 'quote-send-now'])('%s, lost after the server: not known until the quote is read, then canceled, and Send works again', async (id) => {
    await counting();
    server.write = () => { server.doc = document_(); return lost(); };
    const answer = hold();
    await press(id);
    expect(notKnown()).toHaveTextContent('it is not known whether the send was canceled');
    for (const button of ['quote-send-undo', 'quote-send-now']) {
      expect(screen.getByTestId(button)).toBeEnabled();
      expect(screen.getByTestId(button)).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId(button)).toHaveAccessibleDescription(/not known whether the send was canceled/);
      await press(button);
    }
    expect(cancels()).toBe(1);
    expect(messages()).toEqual([]);
    readable();
    await answer();
    await waitFor(() => expect(messages()).toEqual(['Send canceled — the quote is still a draft.']));
    expect(notKnown()).toBeNull();
    expect(screen.getByTestId('quote-send')).not.toHaveAttribute('aria-disabled');
    expect(posts()).toBe(0);
  });

  it.each([
    ['quote-send-undo', 'Could not cancel the send.'],
    ['quote-send-now', "Couldn't send immediately — the proposal will still send as scheduled."],
  ])('%s, lost before the server: it is still counting, and a second press cancels', async (id, words) => {
    await counting();
    server.write = lost;
    await press(id);
    await waitFor(() => expect(messages()).toEqual([words]));
    server.write = () => { server.doc = document_(); return json({ data: { canceled: true } }); };
    await press(id);
    expect(cancels()).toBe(2);
    expect(posts()).toBe(id === 'quote-send-now' ? 1 : 0);
  });

  it.each(['quote-send-undo', 'quote-send-now'])('%s answered "nothing to cancel" on a draft without a schedule: it was canceled before', async (id) => {
    await counting();
    server.write = () => { server.doc = document_(); return json({ data: { canceled: false } }); };
    await press(id);
    await waitFor(() => expect(messages()).toEqual(['Send canceled — the quote is still a draft.']));
    expect(posts()).toBe(0);
  });

  it.each([
    ['quote-send-undo', 'Too late to undo — the proposal was already sent.'],
    ['quote-send-now', 'Proposal sent'],
  ])('%s, and the quote was sent: one message says so', async (id, words) => {
    for (const answer of [() => json({ data: { canceled: false } }), lost]) {
      vi.mocked(showToast).mockClear();
      server.doc = document_();
      await counting();
      server.write = () => { server.doc = isSent(); return answer(); };
      await press(id);
      await waitFor(() => expect(messages()).toEqual([expect.stringContaining(words)]));
      expect(posts()).toBe(0);
      cleanup();
    }
  });

  it('the page is offline: it stays unknown, and is said when the quote can be read again', async () => {
    await counting();
    server.write = () => { server.doc = document_(); unreadable(); return lost(); };
    await press('quote-send-undo');
    expect(notKnown()).toBeInTheDocument();
    expect(messages()).toEqual([]);
    readable();
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(messages()).toEqual(['Send canceled — the quote is still a draft.']));
  });

  it('the server is back after two seconds and no event says so: the quote is read by itself', async () => {
    await counting();
    server.write = () => { server.doc = document_(); unreadable(); return json(null, 502); };
    await press('quote-send-undo');
    expect(notKnown()).toBeInTheDocument();
    readable();
    await waitFor(() => expect(messages()).toEqual(['Send canceled — the quote is still a draft.']));
  });

  it('while the quote cannot be read Undo may be pressed again, and "Send now" may not', async () => {
    await counting();
    server.write = () => { unreadable(); return json(null, 502); };
    await press('quote-send-undo');
    expect(screen.getByTestId('quote-send-now')).toHaveAttribute('aria-disabled', 'true');
    await press('quote-send-now');
    expect(cancels()).toBe(1);
    server.write = () => { server.doc = document_(); readable(); return json({ data: { canceled: true } }); };
    await press('quote-send-undo');
    expect(cancels()).toBe(2);
    expect(messages()).toEqual(['Send canceled — the quote is still a draft.']);
    await waitFor(() => expect(notKnown()).toBeNull());
    expect(posts()).toBe(0);
  });

  it.each(['quote-send-undo', 'quote-send-now'])('%s: a gateway gives up while the server still cancels: nobody is told that it goes out', async (id) => {
    await counting();
    server.write = () => { setTimeout(() => { server.doc = document_(); }, 1_000); return json(null, 504); };
    await press(id);
    expect(messages()).toEqual([]);
    expect(notKnown()).toBeInTheDocument();
    await waitFor(() => expect(messages()).toEqual(['Send canceled — the quote is still a draft.']));
  });

  it('left during a second Undo: one message, from its answer', async () => {
    await counting();
    server.write = lost;
    await press('quote-send-undo');
    let answer!: (r: Response) => void;
    server.write = () => new Promise<Response>((r) => { answer = r; });
    await press('quote-send-undo');
    expect(cancels()).toBe(2);
    cleanup();
    expect(messages()).toEqual([]);
    await act(async () => answer(json({ data: { canceled: true } })));
    expect(messages()).toEqual(['Send canceled — the quote is still a draft.']);
  });

  it.each([
    [{ emailed: true }, 'Proposal sent'], [{ emailed: false, emailReason: 'no_billing_contact' }, 'billing contact'],
  ])('"Send now" goes through after the page was left (%o): a message says what came of it', async (data, words) => {
    await counting();
    let answer!: (r: Response) => void;
    server.write = () => {
      server.write = () => new Promise<Response>((r) => { answer = r; });
      return json({ data: { canceled: true } });
    };
    await press('quote-send-now');
    cleanup();
    await act(async () => answer(json({ data })));
    expect(messages()).toEqual([expect.stringContaining(words)]);
  });

  it('the draft is deleted while it is not known: no message with a link to it', async () => {
    await counting();
    server.write = lost;
    hold();
    await press('quote-send-undo');
    server.write = () => json({ data: {} });
    fireEvent.click(screen.getByTestId('quote-actions-menu'));
    fireEvent.click(await screen.findByTestId('quote-delete-open'));
    fireEvent.click(await screen.findByTestId('quote-delete-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes'));
    cleanup();
    expect(messages().join()).not.toContain('not known');
  });

  it('a refusal: the reason, and a second press asks again', async () => {
    await counting();
    server.write = () => json({ error: 'No right to cancel' }, 403);
    await press('quote-send-undo');
    expect(messages()).toHaveLength(1);
    expect(notKnown()).toBeNull();
    await press('quote-send-undo');
    expect(cancels()).toBe(2);
  });

  it('Undo between the two halves of a "Send now" of a colleague: "canceled" is never said about a quote that goes out', async () => {
    await counting();
    server.write = () => { server.doc = document_(); setTimeout(() => { server.doc = isSent(); }, 1_000); return json({ data: { canceled: false } }); };
    await press('quote-send-undo');
    await waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()).toEqual([expect.stringContaining('Too late to undo')]);
  });

  it('the same when the page is left: the message waits for a second look', async () => {
    await counting();
    server.write = () => { server.doc = document_(); setTimeout(() => { server.doc = isSent(); }, 1_000); return json({ data: { canceled: false } }); };
    fireEvent.click(screen.getByTestId('quote-send-undo'));
    cleanup();
    await waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()).toEqual([expect.stringContaining('Too late to undo')]);
  });

  /** "Send now": the cancellation goes through, and the send after it loses its answer. */
  const loseSecondHalf = async (then: () => void, answer: () => Response = lost) => {
    await counting();
    server.write = () => {
      server.write = () => { then(); return answer(); };
      return json({ data: { canceled: true } });
    };
    await press('quote-send-now');
  };

  it('the second half of "Send now" has no answer and the page is old: neither Undo nor "Send now" acts until it is known', async () => {
    await loseSecondHalf(() => { server.doc = isSent(); unreadable(); });
    expect(notKnown()).toHaveTextContent('it is not known whether this was sent');
    expect(messages()).toEqual([]);
    for (const button of ['quote-send-undo', 'quote-send-now']) {
      expect(screen.getByTestId(button)).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId(button)).toHaveAccessibleDescription(/not known whether this was sent/);
      await press(button);
    }
    expect(cancels()).toBe(1);
    expect(posts()).toBe(1);
    readable();
    await waitFor(() => expect(messages()).toEqual([expect.stringContaining('Proposal sent')]));
    expect(notKnown()).toBeNull();
  });

  it('the second half of "Send now" is slow and a read shows a draft without a schedule: Send waits too', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await counting();
    let answer!: (r: Response) => void;
    server.write = () => {
      server.doc = document_();
      server.write = () => new Promise<Response>((r) => { answer = r; });
      return json({ data: { canceled: true } });
    };
    await press('quote-send-now');
    for (let i = 0; i < 32; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    vi.useRealTimers();
    expect(screen.getByTestId('quote-send')).toHaveAttribute('aria-disabled', 'true');
    await press('quote-send');
    expect(screen.queryByTestId('quote-send-confirm')).toBeNull();
    server.doc = isSent();
    await act(async () => answer(json({ data: { emailed: true } })));
    await waitFor(() => expect(messages()).toEqual([expect.stringContaining('Proposal sent')]));
    expect(posts()).toBe(1);
  });

  it('a gateway gives up while the server still sends: Send waits for a second look, which finds it', async () => {
    await loseSecondHalf(() => { server.doc = document_(); setTimeout(() => { server.doc = isSent(); }, 1_000); }, () => json(null, 504));
    const button = screen.getByTestId('quote-send');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(/not known whether this was sent/);
    await press('quote-send');
    expect(screen.queryByTestId('quote-send-confirm')).toBeNull();
    expect(messages()).toEqual([]);
    await waitFor(() => expect(messages()).toEqual([expect.stringContaining('Proposal sent')]));
    expect(posts()).toBe(1);
  });

  it('lost before the server: after the second look it says that it was not sent, and Send works', async () => {
    await loseSecondHalf(() => { server.doc = document_(); });
    await waitFor(() => expect(messages()).toEqual([expect.stringContaining('it was not sent, and no send is waiting')]));
    expect(notKnown()).toBeNull();
    await press('quote-send');
    expect(await screen.findByTestId('quote-send-confirm')).toBeInTheDocument();
    expect(posts()).toBe(1);
  });

  describe.each(['quote-send-undo', 'quote-send-now'])('%s, and the page is left', (id) => {
    type Said = { message: string; action?: { label: string; onClick: () => void } };
    const leaveWith = async (answer: () => Response | Promise<Response>, doc: ReturnType<typeof document_>) => {
      await counting();
      let finish!: () => void;
      server.write = () => new Promise<Response>((resolve, reject) => {
        finish = () => { server.doc = doc; try { resolve(answer()); } catch (e) { reject(e); } };
      });
      await press(id);
      cleanup();
      expect(messages()).toEqual([]);
      await act(async () => finish());
      await waitFor(() => expect(messages()).toHaveLength(1));
      const [said] = vi.mocked(showToast).mock.calls[0] as unknown as [Said];
      expect(said.action?.label).toBe('Open the quote');
      said.action!.onClick();
      expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/q-1');
      expect(posts()).toBe(0);
      return said.message;
    };

    it('no answer: a message says that it is not known, with a link', async () => {
      expect(await leaveWith(lost, document_())).toBe('It is not known whether the send was canceled.');
    });

    it('"nothing to cancel", and it was sent: the quote is read, and the message says so', async () => {
      const said = await leaveWith(() => json({ data: { canceled: false } }), isSent());
      expect(said).toMatch(id === 'quote-send-undo' ? /^Too late to undo/ : /^Already on its way/);
    });

    it('"nothing to cancel", and it was sent without an e-mail: the message says that', async () => {
      const said = await leaveWith(() => json({ data: { canceled: false } }), document_({ status: 'sent', sentAt: '2026-06-02T00:00:00Z', sendEmailReason: 'no_billing_contact' }));
      expect(said).toMatch(/no billing contact|billing contact/i);
    });

    it('left while the quote is read: the same message, once', async () => {
      await counting();
      server.write = lost;
      hold();
      await press(id);
      cleanup();
      expect(messages()).toEqual(['It is not known whether the send was canceled.']);
      await act(async () => { await new Promise((r) => { setTimeout(r, 3_200); }); });
      expect(messages()).toHaveLength(1);
    });
  });

  it('a slow answer: a second press asks nothing', async () => {
    await counting();
    let answer!: (r: Response) => void;
    server.write = () => new Promise<Response>((r) => { answer = r; });
    await press('quote-send-undo');
    await press('quote-send-undo');
    expect(cancels()).toBe(1);
    server.doc = document_();
    await act(async () => answer(json({ data: { canceled: true } })));
    expect(messages()).toEqual(['Send canceled — the quote is still a draft.']);
  });
});

describe('a clock of this computer that is wrong', () => {
  const T0 = Date.parse('2026-06-01T10:00:00Z');
  /** What the server makes of `later` milliseconds after now; its clock is `ahead` of the one here. */
  const serverTime = (ahead: number, later = 0) => new Date(Date.now() + ahead + later);
  const seconds = async (n: number) => { for (let i = 0; i < n; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); }); };
  const open = async (ahead: number) => {
    server.doc = document_({ sendScheduledAt: serverTime(ahead, 30_000).toISOString() });
    server.read = async () => ({ ...json({ data: server.doc }), headers: new Headers({ date: serverTime(ahead).toUTCString() }) }) as Response;
    render(<QuoteWorkspace id="q-1" />);
    await seconds(1);
  };
  afterEach(() => { vi.useRealTimers(); });

  it.each([['two minutes slow', 120_000], ['two minutes fast', -120_000], ['right', 0]])('%s: it counts the 30 seconds of the server, with Undo', async (_n, ahead) => {
    vi.useFakeTimers({ now: T0 });
    await open(ahead);
    expect(screen.getByTestId('quote-send-undo')).toBeInTheDocument();
    await seconds(10);
    expect(screen.getByTestId('quote-send-countdown')).toHaveTextContent(/Sending in (19|20)s/);
    await seconds(21);
    expect(screen.queryByTestId('quote-send-undo')).toBeNull();
  });

  /** An answer whose headers take `way` and whose body takes `body` milliseconds to come here. */
  const slowRead = (way: number, body = 0) => {
    const wait = (ms: number) => new Promise((r) => { setTimeout(r, ms); });
    return async () => {
      const date = serverTime(120_000).toUTCString();
      await wait(way);
      return { ...json(null), json: async () => { await wait(body); return { data: server.doc }; }, headers: new Headers({ date }) } as Response;
    };
  };

  it.each([['the headers', 8_000, 0], ['the body', 0, 8_000]])('a slow answer in between does not move the countdown: 8 seconds for %s', async (_n, way, body) => {
    vi.useFakeTimers({ now: T0 });
    await open(120_000);
    server.read = slowRead(way, body);
    server.write = () => lost();
    await act(async () => { fireEvent.click(screen.getByTestId('quote-send-undo')); });
    await seconds(9);
    expect(screen.getByTestId('quote-send-countdown')).toHaveTextContent(/Sending in (19|20|21)s/);
  });

  it('where the time of the server cannot be read, the clock here counts as before', async () => {
    vi.useFakeTimers({ now: T0 });
    server.doc = scheduled();
    render(<QuoteWorkspace id="q-1" />);
    await seconds(10);
    expect(screen.getByTestId('quote-send-countdown')).toHaveTextContent('Sending in 20s');
  });
});
