/**
 * A read that failed is not an answer: after an action the invoice page says
 * the action went through and that what it shows may be old, and the payments
 * card never turns "not read" into "no payments".
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import InvoiceWorkspace from './InvoiceWorkspace';
import { fetchWithAuth } from '../../stores/auth';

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
  ({ ok: status < 400, status, statusText: status < 400 ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const line = {
  id: 'line-1', invoiceId: 'inv-1', sourceType: 'manual', parentLineId: null, catalogItemId: null,
  description: 'Consulting', quantity: '2.00', unitPrice: '50.00', costBasis: null, revenueAllocation: null,
  taxable: false, customerVisible: true, lineTotal: '100.00', isUnapprovedTime: false, sortOrder: 1,
};
const invoice = (over: Record<string, unknown> = {}) => ({
  invoice: {
    id: 'inv-1', invoiceNumber: 'INV-0001', orgId: 'org-1', siteId: null, status: 'sent',
    currencyCode: 'USD', issueDate: '2026-06-01', dueDate: '2026-07-01', sentAt: '2026-06-01T00:00:00Z',
    subtotal: '100.00', taxRate: null, taxTotal: '0.00', total: '100.00', amountPaid: '0.00', balance: '100.00',
    billToName: 'Acme', notes: '', termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z', ...over,
  },
  lines: [line],
  stripeConnected: false,
});

/** Server state the handlers read, so a test can break one read at a time. */
let server: {
  detail: ReturnType<typeof invoice>;
  detailRead: () => Promise<Response>;
  paymentsRead: () => Promise<Response>;
  mutation: () => Promise<Response>;
};

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  server = {
    detail: invoice(),
    detailRead: async () => json({ data: server.detail }),
    paymentsRead: async () => json({ data: [] }),
    mutation: async () => json({ data: {} }),
  };
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') return server.mutation();
    if (input === '/invoices/inv-1') return server.detailRead();
    if (input === '/invoices/inv-1/payments') return server.paymentsRead();
    if (input.startsWith('/catalog')) return json({ data: [] });
    return json({ data: {} });
  });
});

async function pay(amount: string) {
  fireEvent.change(await screen.findByTestId('invoice-payment-amount'), { target: { value: amount } });
  fireEvent.click(screen.getByTestId('invoice-payment-submit'));
  fireEvent.click(await screen.findByTestId('invoice-payment-confirm'));
}

describe('InvoiceWorkspace — the re-read after an action fails', () => {
  it.each([
    ['answers with an error', async () => json(null, 500)],
    ['is refused', async () => json(null, 403)],
    ['never arrives', async () => { throw new TypeError('network'); }],
  ])('after a payment says it was done and that the page may be old when the re-read %s, with Retry', async (_name, failing) => {
    render(<InvoiceWorkspace id="inv-1" />);
    await screen.findByTestId('invoice-payment-form');
    expect(screen.queryByTestId('invoice-stale')).toBeNull();
    server.detailRead = failing;
    await pay('100');

    const notice = await screen.findByTestId('invoice-stale');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent('Your change went through');
    expect(notice).toHaveTextContent('may be old');

    server.detail = invoice({ status: 'paid', amountPaid: '100.00', balance: '0.00' });
    server.detailRead = async () => json({ data: server.detail });
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('invoice-stale')).toBeNull());
    expect(screen.getByTestId('invoice-workspace-status')).toHaveTextContent('Paid');
    expect(screen.queryByTestId('invoice-payment-form')).toBeNull();
  });

  it('names the old balance in the payment form and in the question before a second payment', async () => {
    render(<InvoiceWorkspace id="inv-1" />);
    await screen.findByTestId('invoice-payment-form');
    server.detailRead = async () => json(null, 500);
    await pay('40');
    expect(await screen.findByTestId('invoice-payment-stale')).toHaveTextContent('$100.00');

    fireEvent.change(screen.getByTestId('invoice-payment-amount'), { target: { value: '100' } });
    await waitFor(() => expect(screen.getByTestId('invoice-payment-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('invoice-payment-submit'));
    expect(await screen.findByTestId('invoice-payment-confirm-stale')).toHaveTextContent('$100.00');
  });

  it('keeps the payment form closed until the re-read has answered', async () => {
    render(<InvoiceWorkspace id="inv-1" />);
    await screen.findByTestId('invoice-payment-form');
    let answer!: (r: Response) => void;
    server.detailRead = () => new Promise<Response>((r) => { answer = r; });
    await pay('40');
    await waitFor(() => expect(answer).toBeTypeOf('function'));
    fireEvent.change(screen.getByTestId('invoice-payment-amount'), { target: { value: '60' } });
    expect(screen.getByTestId('invoice-payment-submit')).toBeDisabled();
    await act(async () => answer(json({ data: invoice({ status: 'partially_paid', amountPaid: '40.00', balance: '60.00' }) })));
    await waitFor(() => expect(screen.getByTestId('invoice-payment-submit')).toBeEnabled());
  });

  it('says it after a void', async () => {
    render(<InvoiceWorkspace id="inv-1" />);
    fireEvent.click(await screen.findByTestId('invoice-void-open'));
    fireEvent.change(await screen.findByTestId('invoice-void-reason'), { target: { value: 'Wrong customer' } });
    server.detailRead = async () => json(null, 500);
    fireEvent.click(screen.getByTestId('invoice-void-submit'));
    expect(await screen.findByTestId('invoice-stale')).toHaveTextContent('Your change went through');
  });

  it('says it after an issue, on the draft it still shows', async () => {
    server.detail = invoice({ status: 'draft', invoiceNumber: null, sentAt: null });
    render(<InvoiceWorkspace id="inv-1" />);
    await screen.findByTestId('invoice-editor');
    server.detailRead = async () => json(null, 500);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    expect(await screen.findByTestId('invoice-stale')).toHaveTextContent('Your change went through');
  });

  it('does not claim that a refused issue went through', async () => {
    server.detail = invoice({ status: 'draft', invoiceNumber: null, sentAt: null });
    render(<InvoiceWorkspace id="inv-1" />);
    await screen.findByTestId('invoice-editor');
    server.detailRead = async () => json(null, 500);
    server.mutation = async () => json({ error: 'nope' }, 409);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    const notice = await screen.findByTestId('invoice-stale');
    expect(notice).not.toHaveTextContent('went through');
    expect(notice).toHaveTextContent('may be old');
  });

  /** A Retry and then a void: two re-reads on their way, answered by the test in its own order. */
  const twoOpenReads = async () => {
    const answers: ((r: Response) => void)[] = [];
    render(<InvoiceWorkspace id="inv-1" />);
    await screen.findByTestId('invoice-payment-form');
    server.detailRead = async () => json(null, 500);
    await pay('40');
    const notice = await screen.findByTestId('invoice-stale');
    server.detailRead = () => new Promise<Response>((r) => { answers.push(r); });
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.click(screen.getByTestId('invoice-void-open'));
    fireEvent.change(await screen.findByTestId('invoice-void-reason'), { target: { value: 'Wrong customer' } });
    fireEvent.click(screen.getByTestId('invoice-void-submit'));
    await waitFor(() => expect(answers).toHaveLength(2));
    return answers;
  };

  it('does not take an earlier read that ends late for a fresh page', async () => {
    const answers = await twoOpenReads();
    await act(async () => answers[1]!(json(null, 500)));
    expect(await screen.findByTestId('invoice-stale')).toBeInTheDocument();
    await act(async () => answers[0]!(json({ data: invoice({ status: 'partially_paid', amountPaid: '40.00', balance: '60.00' }) })));
    expect(screen.getByTestId('invoice-stale')).toBeInTheDocument();
  });

  it('does not let an earlier read that ends late replace a newer one', async () => {
    const answers = await twoOpenReads();
    await act(async () => answers[1]!(json({ data: invoice({ status: 'void', balance: '0.00' }) })));
    await waitFor(() => expect(screen.getByTestId('invoice-workspace-status')).toHaveTextContent('Void'));
    await act(async () => answers[0]!(json({ data: invoice({ status: 'partially_paid', amountPaid: '40.00', balance: '60.00' }) })));
    expect(screen.getByTestId('invoice-workspace-status')).toHaveTextContent('Void');
    expect(screen.queryByTestId('invoice-stale')).toBeNull();
  });
});

describe('InvoiceDetail — the payments card', () => {
  it('says it is reading, not that there are no payments', async () => {
    let answer!: (r: Response) => void;
    server.paymentsRead = () => new Promise<Response>((r) => { answer = r; });
    render(<InvoiceWorkspace id="inv-1" />);
    expect(await screen.findByTestId('invoice-payments-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-payments-empty')).toBeNull();
    await act(async () => answer(json({ data: [] })));
    expect(await screen.findByTestId('invoice-payments-empty')).toBeInTheDocument();
  });

  it.each([
    ['fails on the way', async () => { throw new TypeError('network'); }],
    ['has no list in its answer', async () => json({})],
  ])('shows the error with Retry when the read %s', async (_name, failing) => {
    server.paymentsRead = failing;
    render(<InvoiceWorkspace id="inv-1" />);
    const error = await screen.findByTestId('invoice-payments-error');
    expect(screen.queryByTestId('invoice-payments-empty')).toBeNull();
    server.paymentsRead = async () => json({ data: [] });
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('invoice-payments-empty')).toBeInTheDocument();
  });

  it('does not let an earlier payments read that ends late replace a newer one', async () => {
    const row = (id: string) => ({ id, amount: '10.00', method: 'cash', receivedAt: '2026-06-02', source: 'manual' });
    let first!: (r: Response) => void;
    server.paymentsRead = () => new Promise<Response>((r) => { first = r; });
    render(<InvoiceWorkspace id="inv-1" />);
    await screen.findByTestId('invoice-payments-loading');
    server.paymentsRead = async () => json({ data: [row('new')] });
    await pay('10');
    await screen.findByTestId('invoice-payment-new');
    await act(async () => first(json({ data: [] })));
    expect(screen.getByTestId('invoice-payment-new')).toBeInTheDocument();
  });

  it('keeps the payments it has when a later read fails', async () => {
    server.paymentsRead = async () => json({ data: [{ id: 'p1', amount: '10.00', method: 'cash', receivedAt: '2026-06-02', source: 'manual' }] });
    render(<InvoiceWorkspace id="inv-1" />);
    await screen.findByTestId('invoice-payment-p1');
    server.paymentsRead = async () => json(null, 500);
    await pay('20');
    expect(await screen.findByTestId('invoice-payments-error')).toBeInTheDocument();
    expect(screen.getByTestId('invoice-payment-p1')).toBeInTheDocument();
  });
});
