/**
 * A read that failed is not an answer: after an action the invoice page says
 * the action went through and that what it shows may be old, and the payments
 * card never turns "not read" into "no payments".
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import InvoiceWorkspace from './InvoiceWorkspace';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: vi.fn() }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { organizations: { id: string; name: string }[] }) => unknown) => selector({ organizations: [] }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const lost = () => { throw new TypeError('network'); };

const invoice = (over: Record<string, unknown> = {}) => ({
  invoice: {
    id: 'inv-1', invoiceNumber: null, orgId: 'org-1', siteId: null, status: 'draft',
    currencyCode: 'USD', issueDate: null, dueDate: null, sentAt: null,
    subtotal: '100.00', taxRate: null, taxTotal: '0.00', total: '100.00', amountPaid: '0.00', balance: '100.00',
    billToName: 'Acme', notes: '', termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z', ...over,
  },
  lines: [{
    id: 'line-1', invoiceId: 'inv-1', sourceType: 'manual', parentLineId: null, catalogItemId: null,
    description: 'Consulting', quantity: '2.00', unitPrice: '50.00', costBasis: null, revenueAllocation: null,
    taxable: false, customerVisible: true, lineTotal: '100.00', isUnapprovedTime: false, sortOrder: 1,
  }],
  stripeConnected: false,
});
const issued = () => invoice({ status: 'sent', invoiceNumber: 'INV-1', issueDate: '2026-06-02' });
const emailed = () => invoice({ status: 'sent', invoiceNumber: 'INV-1', issueDate: '2026-06-02', sentAt: '2026-06-02T00:00:00Z' });

let unread: boolean;
let doc: ReturnType<typeof invoice>;
let send: () => Promise<Response> | Response;
beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  doc = invoice();
  unread = false;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return send();
    if (url === '/invoices/inv-1') return unread ? lost() : json({ data: doc });
    if (url === '/invoices/inv-1/payments' || url.startsWith('/catalog')) return json({ data: [] });
    return json({ data: {} });
  });
});

const posts = () => fetchMock.mock.calls.filter(([, i]) => i?.method === 'POST').map(([u]) => u);
const messages = () => vi.mocked(showToast).mock.calls.map(([x]) => x.message);
const confirm = () => screen.getByTestId('invoice-issue-send-confirm');
const press = async () => {
  render(<InvoiceWorkspace id="inv-1" />);
  fireEvent.click(await screen.findByTestId('invoice-issue-send'));
  fireEvent.change(await screen.findByTestId('invoice-send-to'), { target: { value: 'typed@example.com' } });
  fireEvent.change(screen.getByTestId('invoice-send-message'), { target: { value: 'As discussed' } });
  fireEvent.click(confirm());
  await act(async () => {});
};

describe('"Issue & send": what stays after each kind of answer, and what a second press does', () => {
  it('refused (409): the message stays with what was typed, and a second press sends it once more', async () => {
    send = () => json({ error: 'The customer has no tax number', code: 'TAX_ID_MISSING' }, 409);
    await press();
    await waitFor(() => expect(messages()).toHaveLength(1));
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(screen.getByTestId('invoice-send-to')).toHaveValue('typed@example.com');
    expect(screen.getByTestId('invoice-send-message')).toHaveValue('As discussed');

    send = () => { doc = emailed(); return json({ data: { emailed: true } }); };
    fireEvent.click(confirm());
    await waitFor(() => expect(screen.queryByTestId('invoice-send-to')).toBeNull());
    expect(posts()).toEqual(['/invoices/inv-1/send', '/invoices/inv-1/send']);
    const last = fetchMock.mock.calls.filter(([, i]) => i?.method === 'POST').at(-1)![1]!;
    expect(JSON.parse(String(last.body))).toMatchObject({ to: ['typed@example.com'], message: 'As discussed' });
  });

  it('refused, but issued elsewhere: no draft any more, so the message closes and nothing can issue it again', async () => {
    send = () => { doc = issued(); return json({ error: 'Not a draft', code: 'NOT_A_DRAFT' }, 409); };
    await press();
    expect(await screen.findByTestId('invoice-resend')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-send-to')).toBeNull();
    expect(screen.queryByTestId('invoice-issue-send')).toBeNull();
    expect(posts()).toHaveLength(1);
  });

  it('refused for a line: the window that names it lies over the message', async () => {
    send = () => json({ error: 'raw', code: 'SOURCE_ALREADY_BILLED', details: { lineIds: ['line-1'] } }, 409);
    await press();
    const named = await screen.findByTestId('invoice-refused-lines');
    expect(screen.getAllByRole('dialog').at(-1)).toContainElement(named);
    fireEvent.click(screen.getByTestId('invoice-refused-lines-close'));
    expect(screen.getByTestId('invoice-send-message')).toHaveValue('As discussed');
  });

  it.each([['no answer', lost], ['a gateway answer', () => json(null, 504)]])('lost after the server (%s): closed, and nothing is left that sends it again', async (_n, answer) => {
    send = () => { doc = emailed(); return answer(); };
    await press();
    await waitFor(() => expect(screen.queryByTestId('invoice-issue-send')).toBeNull());
    expect(screen.queryByTestId('invoice-send-to')).toBeNull();
    expect(messages()).toHaveLength(1);
    expect(posts()).toHaveLength(1);
  });

  it('lost before the server: closed as before, and a second press asks with an empty message', async () => {
    send = lost;
    await press();
    await waitFor(() => expect(screen.getByTestId('invoice-issue-send')).toBeEnabled());
    expect(screen.queryByTestId('invoice-send-to')).toBeNull();
    fireEvent.click(screen.getByTestId('invoice-issue-send'));
    expect(await screen.findByTestId('invoice-send-message')).toHaveValue('');
    expect(posts()).toHaveLength(1);
  });

  it('a slow answer: a second press sends nothing', async () => {
    let answer!: (r: Response) => void;
    send = () => new Promise<Response>((r) => { answer = r; });
    await press();
    fireEvent.click(confirm());
    await act(async () => {});
    expect(posts()).toHaveLength(1);
    doc = emailed();
    await act(async () => answer(json({ data: { emailed: true } })));
    await waitFor(() => expect(screen.queryByTestId('invoice-send-to')).toBeNull());
  });
});

describe('a copy of an invoice that was emailed before', () => {
  const copy = async () => {
    doc = emailed();
    render(<InvoiceWorkspace id="inv-1" />);
    fireEvent.click(await screen.findByTestId('invoice-resend'));
    fireEvent.change(await screen.findByTestId('invoice-send-to'), { target: { value: 'typed@example.com' } });
    fireEvent.change(screen.getByTestId('invoice-send-message'), { target: { value: 'As discussed' } });
    fireEvent.click(screen.getByTestId('invoice-send-confirm'));
    await act(async () => {});
  };

  it.each([['no answer', lost], ['a gateway answer', () => json(null, 504)]])('%s: the page cannot show it, so the person is sent to the customer, and the text stays', async (_n, answer) => {
    send = answer;
    await copy();
    await waitFor(() => expect(messages()).toEqual(['No answer came back, so it is not known whether this copy was sent, and the invoice does not show it. Ask the customer before you send another one.']));
    expect(screen.getByTestId('invoice-send-message')).toHaveValue('As discussed');
    expect(posts()).toEqual(['/invoices/inv-1/resend']);
    await waitFor(() => expect(screen.getByTestId('invoice-send-confirm')).toBeEnabled());
  });

  it('refused: the reason only', async () => {
    send = () => json({ error: 'The customer is blocked' }, 409);
    await copy();
    await waitFor(() => expect(messages()).toEqual(['The customer is blocked']));
  });
});

describe('"Issue & send", and the mail server refuses: the invoice is issued, the e-mail is not out', () => {
  const REFUSED = 'The mail server refused the email. Nothing was sent.';
  const bodies = () => fetchMock.mock.calls.filter(([, i]) => i?.method === 'POST').map(([, i]) => JSON.parse(String(i!.body)) as Record<string, unknown>);
  const refuse = (code: string) => { send = () => { doc = issued(); return json({ error: REFUSED, code }, 409); }; };

  it.each(['EMAIL_REFUSED', 'EMAIL_REFUSED_RETRYING'])('%s: the window stays with everything in it and the reason, and its button sends without issuing', async (code) => {
    refuse(code);
    render(<InvoiceWorkspace id="inv-1" />);
    fireEvent.click(await screen.findByTestId('invoice-issue-send'));
    fireEvent.change(await screen.findByTestId('invoice-send-to'), { target: { value: 'typed@example.com' } });
    fireEvent.change(screen.getByTestId('invoice-send-subject'), { target: { value: 'Our invoice' } });
    fireEvent.change(screen.getByTestId('invoice-send-message'), { target: { value: 'As discussed' } });
    fireEvent.click(screen.getByTestId('invoice-send-include-pdf'));
    fireEvent.click(confirm());
    const again = await screen.findByTestId('invoice-send-confirm');
    await waitFor(() => expect(again).toBeEnabled());
    expect(again).toHaveTextContent('Send invoice');
    expect(screen.queryByTestId('invoice-issue-send-confirm')).toBeNull();
    expect(screen.getByTestId('invoice-send-problem')).toHaveTextContent(`Invoice issued. ${REFUSED}`);
    expect(messages()).toEqual([]);
    expect(screen.getByTestId('invoice-send-to')).toHaveValue('typed@example.com');
    expect(screen.getByTestId('invoice-send-subject')).toHaveValue('Our invoice');
    expect(screen.getByTestId('invoice-send-message')).toHaveValue('As discussed');
    expect(screen.getByTestId('invoice-send-include-pdf')).not.toBeChecked();

    send = () => { doc = emailed(); return json({ data: { emailed: true } }); };
    fireEvent.click(again);
    await waitFor(() => expect(screen.queryByTestId('invoice-send-to')).toBeNull());
    // For an issued invoice that was never emailed, /send only emails it.
    expect(posts()).toEqual(['/invoices/inv-1/send', '/invoices/inv-1/send']);
    expect(bodies()[1]).toMatchObject({ to: ['typed@example.com'], subject: 'Our invoice', message: 'As discussed', includePdf: false });
    expect(bodies()[1]).not.toHaveProperty('sourceChanges');
  });

  it('closed with a yes to "discard": the next window is empty and has no old reason', async () => {
    refuse('EMAIL_REFUSED');
    await press();
    await waitFor(() => expect(screen.getByTestId('invoice-send-confirm')).toBeEnabled());
    fireEvent.keyDown(screen.getByTestId('invoice-send-to').closest('[role="dialog"]')!, { key: 'Escape' });
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('invoice-send-to')).toBeNull());
    fireEvent.click(screen.getByTestId('invoice-resend'));
    expect(await screen.findByTestId('invoice-send-message')).toHaveValue('');
    expect(screen.queryByTestId('invoice-send-problem')).toBeNull();
  });

  it('a colleague voids the invoice meanwhile: the window closes, for there is nothing to send', async () => {
    send = () => { doc = issued(); unread = true; return json({ error: REFUSED, code: 'EMAIL_REFUSED' }, 409); };
    await press();
    await waitFor(() => expect(screen.getByTestId('invoice-send-problem')).toBeInTheDocument());
    await act(async () => {});
    unread = false;
    doc = invoice({ status: 'void', invoiceNumber: 'INV-1', issueDate: '2026-06-02' });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(screen.queryByTestId('invoice-send-to')).toBeNull());
    expect(posts()).toHaveLength(1);
  });

  it('closed while the page could not read: the read that works later opens nothing', async () => {
    send = () => { unread = true; doc = issued(); return json({ error: REFUSED, code: 'EMAIL_REFUSED' }, 409); };
    await press();
    await waitFor(() => expect(screen.getByTestId('invoice-send-problem')).toBeInTheDocument());
    await act(async () => {});
    fireEvent.keyDown(screen.getByTestId('invoice-send-to').closest('[role="dialog"]')!, { key: 'Escape' });
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    unread = false;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(await screen.findByTestId('invoice-resend')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-send-to')).toBeNull();
  });

  it('the read fails too: the button is held, so nothing can issue it again, and the text stays', async () => {
    send = () => { unread = true; doc = issued(); return json({ error: REFUSED, code: 'EMAIL_REFUSED' }, 409); };
    await press();
    await waitFor(() => expect(screen.getByTestId('invoice-send-problem')).toBeInTheDocument());
    fireEvent.click(confirm());
    await act(async () => {});
    expect(posts()).toHaveLength(1);
    unread = false;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(await screen.findByTestId('invoice-send-confirm')).toBeInTheDocument();
    expect(screen.getByTestId('invoice-send-message')).toHaveValue('As discussed');
  });
});

describe('the server is still at the e-mail when the gateway gives up', () => {
  it('"Issue & send": Send waits for a second look, which finds the e-mail', async () => {
    send = () => { doc = issued(); setTimeout(() => { doc = emailed(); }, 1_000); return json(null, 504); };
    await press();
    const button = await screen.findByTestId('invoice-resend');
    expect(button).toHaveTextContent('Send invoice');
    fireEvent.click(button);
    expect(screen.queryByTestId('invoice-send-to')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('invoice-resend')).toHaveTextContent('Re-send'));
    expect(posts()).toHaveLength(1);
  });

  it('"Send invoice": its button waits too, and the window closes when the e-mail is found', async () => {
    doc = issued();
    send = () => { setTimeout(() => { doc = emailed(); }, 1_000); return json(null, 504); };
    render(<InvoiceWorkspace id="inv-1" />);
    fireEvent.click(await screen.findByTestId('invoice-resend'));
    fireEvent.change(await screen.findByTestId('invoice-send-to'), { target: { value: 'typed@example.com' } });
    fireEvent.click(screen.getByTestId('invoice-send-confirm'));
    await act(async () => {});
    fireEvent.click(screen.getByTestId('invoice-send-confirm'));
    await waitFor(() => expect(screen.queryByTestId('invoice-send-to')).toBeNull());
    expect(posts()).toHaveLength(1);
  });
});

describe('a first e-mail without an answer that the invoice does not show', () => {
  const LINE = 'No answer came back. The invoice does not show an e-mail yet, but one may still be on its way.';
  const line = () => screen.queryByTestId('invoice-send-problem');

  it('"Send invoice": the window says that one may be on its way, keeps the text, and its button is free', async () => {
    doc = issued();
    send = () => json(null, 504);
    render(<InvoiceWorkspace id="inv-1" />);
    fireEvent.click(await screen.findByTestId('invoice-resend'));
    fireEvent.change(await screen.findByTestId('invoice-send-to'), { target: { value: 'typed@example.com' } });
    fireEvent.change(screen.getByTestId('invoice-send-message'), { target: { value: 'As discussed' } });
    fireEvent.click(screen.getByTestId('invoice-send-confirm'));
    await waitFor(() => expect(line()).toHaveTextContent(LINE));
    expect(screen.getByTestId('invoice-send-message')).toHaveValue('As discussed');
    await waitFor(() => expect(screen.getByTestId('invoice-send-confirm')).toBeEnabled());
    expect(posts()).toHaveLength(1);

    // The same window later still says so; a copy of an invoice that shows its e-mail does not.
    send = () => { doc = emailed(); return json({ data: { emailed: true } }); };
    fireEvent.click(screen.getByTestId('invoice-send-confirm'));
    await waitFor(() => expect(screen.getByTestId('invoice-resend')).toHaveTextContent('Re-send'));
    fireEvent.click(screen.getByTestId('invoice-resend'));
    await screen.findByTestId('invoice-send-to');
    expect(line()).toBeNull();
  });

  it('"Issue & send": the window of "Send invoice" that is opened after it says so too', async () => {
    send = () => { doc = issued(); return lost(); };
    await press();
    await waitFor(() => expect(screen.getByTestId('invoice-resend')).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(screen.getByTestId('invoice-resend'));
    await screen.findByTestId('invoice-send-to');
    expect(line()).toHaveTextContent(LINE);
  });

  it('"Issue & send" without an answer, then an Issue that is answered: no e-mail is on its way', async () => {
    send = lost;
    await press();
    await waitFor(() => expect(screen.getByTestId('invoice-issue')).toBeEnabled(), { timeout: 5_000 });
    send = () => { doc = issued(); return json({ data: {} }); };
    fireEvent.click(screen.getByTestId('invoice-issue'));
    fireEvent.click(await screen.findByTestId('invoice-issue-confirm'));
    fireEvent.click(await screen.findByTestId('invoice-resend'));
    await screen.findByTestId('invoice-send-to');
    expect(line()).toBeNull();
  });
});
