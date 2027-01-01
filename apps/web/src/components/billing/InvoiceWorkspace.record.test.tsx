/**
 * What the invoice's page promises whatever draws its frame: what it reads, which
 * actions it offers to whom, what each asks first, and its addresses.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

import InvoiceWorkspace from './InvoiceWorkspace';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const line = {
  id: 'line-1', invoiceId: 'inv-1', sourceType: 'manual', parentLineId: null, catalogItemId: null,
  description: 'Consulting', quantity: '2.00', unitPrice: '50.00', costBasis: null, revenueAllocation: null,
  taxable: false, customerVisible: true, lineTotal: '100.00', isUnapprovedTime: false, sortOrder: 1,
};
const invoice = (status: string, over: Record<string, unknown> = {}) => ({
  invoice: {
    id: 'inv-1', invoiceNumber: status === 'draft' ? null : 'INV-0001', orgId: 'org-1', siteId: null, status,
    currencyCode: 'USD', issueDate: '2026-06-01', dueDate: '2026-07-01', sentAt: status === 'draft' ? null : '2026-06-01T00:00:00Z',
    subtotal: '100.00', taxRate: null, taxTotal: '0.00', total: '100.00', amountPaid: '0.00', balance: '100.00',
    billToName: 'Acme', notes: '', termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z', ...over,
  },
  lines: [line],
  stripeConnected: false,
});

const grant = (...permissions: string[]) =>
  useAuthStore.setState({
    user: { id: 'u1', permissions: permissions.map((p) => ({ resource: p.split(':')[0]!, action: p.split(':')[1]! })) } as never,
  });

/** Every request but the reads, as `METHOD path`. */
const changes = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET').map(([url, init]) => `${init!.method} ${url}`);

function open(detail: ReturnType<typeof invoice>, hash = '') {
  window.history.replaceState(null, '', `/billing/invoices/inv-1${hash}`);
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/invoices/inv-1') return json({ data: detail });
    if (url.startsWith('/catalog') || url.endsWith('/payments')) return json({ data: [] });
    return json({ data: {} });
  });
  return render(<InvoiceWorkspace id="inv-1" />);
}

const ACTIONS = ['invoice-issue', 'invoice-issue-send', 'invoice-resend', 'invoice-pay-link', 'invoice-download-pdf', 'invoice-delete-open'];
const offered = () => ACTIONS.filter((id) => screen.queryByTestId(id));

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom measures every width as 0, and the tab strip would fold its tabs away.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  localStorage.clear();
  grant('*:*');
});

describe('the actions of an invoice', () => {
  it.each<[string, string[], string[]]>([
    ['draft', ['*:*'], ['invoice-issue', 'invoice-issue-send', 'invoice-download-pdf', 'invoice-delete-open']],
    ['draft', ['invoices:read', 'invoices:send'], ['invoice-issue', 'invoice-issue-send']],
    ['draft', ['invoices:read', 'invoices:write'], ['invoice-delete-open']],
    ['draft', ['invoices:read', 'invoices:export'], ['invoice-download-pdf']],
    ['draft', ['invoices:read'], []],
    ['sent', ['*:*'], ['invoice-resend', 'invoice-pay-link', 'invoice-download-pdf']],
    ['sent', ['invoices:read', 'invoices:write'], []],
    ['sent', ['invoices:read', 'invoices:send'], ['invoice-resend', 'invoice-pay-link']],
    ['paid', ['*:*'], ['invoice-resend', 'invoice-pay-link', 'invoice-download-pdf']],
    ['void', ['*:*'], ['invoice-download-pdf']],
  ])('on a %s one for %j are %j', async (status, permissions, expected) => {
    grant(...permissions);
    open(invoice(status));
    await screen.findByTestId('invoice-workspace-status');
    expect(offered()).toEqual(expected);
  });

  it.each(['preview', 'detail'])('are there on the %s tab too', async (tab) => {
    open(invoice('draft'), `#${tab}`);
    await screen.findByTestId('invoice-workspace-status');
    expect(offered()).toContain('invoice-issue-send');
  });

  it.each([
    ['invoice-issue', 'invoice-issue-question', 'invoice-issue-confirm', 'POST /invoices/inv-1/issue'],
    ['invoice-delete-open', undefined, 'invoice-delete-confirm', 'DELETE /invoices/inv-1'],
  ])('%s asks first and then sends one request', async (button, question, confirm, request) => {
    open(invoice('draft'));
    fireEvent.click(await screen.findByTestId(button));
    await screen.findByTestId(confirm);
    if (question) expect(screen.getByTestId(question)).toHaveTextContent('Acme');
    expect(changes()).toEqual([]);
    fireEvent.click(screen.getByTestId(confirm));
    await waitFor(() => expect(changes()).toEqual([request]));
  });
});

describe('the addresses of an invoice', () => {
  it.each([
    ['draft', '', 'editor'],
    ['draft', '#preview', 'preview'],
    ['draft', '#detail', 'detail'],
    ['draft', '#edit', 'editor'],
    ['sent', '', 'detail'],
    ['sent', '#editor', 'detail'],
    ['sent', '#preview', 'preview'],
    ['sent', '#devices=line-9', 'detail'],
    ['sent', '#devices=line-9&preview', 'preview'],
  ])('a %s one at "%s" opens on %s, and the address stays', async (status, hash, tab) => {
    open(invoice(status), hash);
    expect(await screen.findByTestId(`invoice-tab-${tab}`)).toHaveAttribute('aria-selected', 'true');
    expect(window.location.hash).toBe(hash);
  });

  it('has no Editor tab once it is issued', async () => {
    open(invoice('sent'));
    await screen.findByTestId('invoice-tab-detail');
    expect(screen.queryByTestId('invoice-tab-editor')).toBeNull();
    expect(screen.getByTestId('invoice-tab-preview')).toBeInTheDocument();
  });

  it('a tab is a step that Back takes back', async () => {
    open(invoice('draft'));
    const steps = window.history.length;
    fireEvent.click(await screen.findByTestId('invoice-tab-preview'));
    expect(window.location.hash).toBe('#preview');
    expect(window.history.length).toBe(steps + 1);
    window.history.back();
    await waitFor(() => expect(screen.getByTestId('invoice-tab-editor')).toHaveAttribute('aria-selected', 'true'));
  });
});

describe('what an invoice reads', () => {
  it.each(['draft', 'sent'])('a %s one is read once, and nothing is written', async (status) => {
    open(invoice(status));
    await screen.findByTestId('invoice-workspace-status');
    expect(fetchMock.mock.calls.filter(([url]) => url === '/invoices/inv-1')).toHaveLength(1);
    expect(changes()).toEqual([]);
  });
});
