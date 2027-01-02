/** A draft invoice for a person who may read invoices and not change them: no field or button that the server would refuse. */
import { render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

import InvoiceWorkspace from './InvoiceWorkspace';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const line = (id: string, sourceType: string) => ({
  id, invoiceId: 'inv-1', sourceType, parentLineId: null, catalogItemId: null, name: 'Consulting',
  description: 'On site', quantity: '2.00', unitPrice: '50.00', costBasis: null, revenueAllocation: null,
  taxable: false, customerVisible: true, lineTotal: '100.00', isUnapprovedTime: false, sortOrder: 1,
});
const DRAFT = {
  invoice: {
    id: 'inv-1', invoiceNumber: null, orgId: 'org-1', siteId: null, status: 'draft', currencyCode: 'USD',
    issueDate: '2026-06-01', dueDate: '2026-07-01', sentAt: null, subtotal: '200.00', taxRate: null, taxTotal: '0.00',
    total: '200.00', amountPaid: '0.00', balance: '200.00', billToName: 'Acme', notes: 'Thanks', termsAndConditions: 'Net 30',
    sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z',
  },
  lines: [line('line-1', 'manual'), line('line-2', 'time_entry')],
  stripeConnected: false,
};

async function open(...permissions: string[]) {
  useAuthStore.setState({
    user: { id: 'u1', permissions: permissions.map((p) => ({ resource: p.split(':')[0]!, action: p.split(':')[1]! })) } as never,
  });
  window.history.replaceState(null, '', '/billing/invoices/inv-1');
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/invoices/inv-1') return json({ data: DRAFT });
    if (url.startsWith('/catalog')) return json({ data: [] });
    return json({ data: {} });
  });
  render(<InvoiceWorkspace id="inv-1" />);
  await screen.findByTestId('invoice-workspace-status');
}

/** What can take text or a choice right now. */
const editable = () =>
  [...screen.getByTestId('invoice-workspace').querySelectorAll<HTMLInputElement>('input, textarea, select, [contenteditable="true"], [draggable="true"]')]
    .filter((el) => !el.disabled)
    .map((el) => el.dataset.testid ?? el.outerHTML.slice(0, 80));

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom measures every width as 0, and the tab strip would fold its tabs away.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  localStorage.clear();
});

it('offers a reader no field, no choice and no button in the editor of a draft, and keeps the switch for cost and margin', async () => {
  await open('invoices:read');
  expect(editable()).toEqual([]);
  expect(within(screen.getByTestId('invoice-editor')).queryAllByRole('button')).toEqual([]);
  expect(screen.getByTestId('invoice-editor-toggle-internal')).toBeEnabled();
});

it('offers them to a person who may change it', async () => {
  await open('invoices:read', 'invoices:write');
  expect(editable()).toEqual(expect.arrayContaining(['invoice-line-qty-line-1', 'invoice-notes', 'invoice-terms', 'invoice-line-detail-grouping']));
  expect(screen.getByTestId('invoice-refresh-time-lines')).toBeEnabled();
});
