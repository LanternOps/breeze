import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import InvoiceDetail from './InvoiceDetail';
import type { InvoiceDetail as InvoiceDetailData } from './invoiceTypes';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown) => ({ ok: true, status: 200, statusText: 'OK', json: async () => payload }) as unknown as Response;
const issued: InvoiceDetailData = {
  autopay: null, lines: [],
  invoice: {
    id: 'inv-1', invoiceNumber: 'INV-0007', orgId: 'org-1', siteId: null, status: 'sent',
    currencyCode: 'USD', issueDate: '2026-06-01', dueDate: '2026-06-30', sentAt: null, subtotal: '120.00',
    taxRate: null, taxTotal: '0.00', total: '120.00', amountPaid: '0.00', balance: '120.00',
    billToName: 'Acme', notes: null, termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z',
  },
};
const sync = {
  provider: 'xero' as const, syncStatus: 'synced' as const, lastSyncedAt: '2026-06-02T00:00:00Z', lastError: null, remoteDocNumber: null,
};
const edit = (accountingSync: InvoiceDetailData['accountingSync']) => {
  render(<InvoiceDetail detail={{ ...issued, accountingSync }} onChanged={vi.fn()} />);
  fireEvent.click(screen.getByTestId('invoice-due-date-edit'));
  return screen.getByTestId('invoice-due-date-input');
};
const save = async (message: string) => {
  fireEvent.change(screen.getByTestId('invoice-due-date-input'), { target: { value: '2026-07-15' } });
  fireEvent.click(screen.getByTestId('invoice-due-date-save'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message })));
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async (input: string) => json({ data: input.endsWith('/payments') ? [] : {} }));
});

describe('InvoiceDetail: a new due date of an invoice that is in the accounting', () => {
  it('says beside the field and after saving that it has to be changed there too', async () => {
    const input = edit({ ...sync, inBooks: true });
    expect(input).toHaveAccessibleDescription('The new date is not sent to Xero. Change it in Xero too.');
    await save('Due date updated. Change it in Xero too.');
  });

  it('an older API only says when the invoice was sent', () => {
    edit(sync);
    expect(screen.getByTestId('invoice-due-date-books')).toBeInTheDocument();
  });

  it.each([
    ['no accounting', null],
    ['not connected any more', { ...sync, inBooks: false }],
    ['never sent', { ...sync, syncStatus: 'pending' as const, lastSyncedAt: null }],
    ['deleted there', { ...sync, remoteDeleted: true }],
  ])('says nothing: %s', async (_why, accountingSync) => {
    edit(accountingSync);
    expect(screen.queryByTestId('invoice-due-date-books')).toBeNull();
    await save('Due date updated');
  });
});
