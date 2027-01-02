import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WHOLE_ENTITY_NAME } from '../shared/EntityLink';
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
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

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
const source = { contracts: [], quote: null };
const show = (over: Partial<InvoiceDetailData>, status: 'sent' | 'void' = 'sent') =>
  render(<InvoiceDetail detail={{ ...issued, invoice: { ...issued.invoice, status }, ...over }} onChanged={vi.fn()} />);

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async (input: string) => json({ data: input.endsWith('/payments') ? [] : {} }));
});

describe('InvoiceDetail: a reissued invoice', () => {
  it('links the void invoice and its replacement both ways', () => {
    const { unmount } = show({ source: { ...source, replacedBy: { id: 'inv-2', invoiceNumber: 'INV-0008' } } }, 'void');
    expect(screen.getByRole('link', { name: 'Replaced by invoice INV-0008' })).toHaveAttribute('href', '/billing/invoices/inv-2');
    unmount();
    show({ source: { ...source, replaces: { id: 'inv-0', invoiceNumber: 'INV-0006' } } });
    expect(screen.getByRole('link', { name: 'Replaces invoice INV-0006' })).toHaveAttribute('href', '/billing/invoices/inv-0');
  });

  it.each(['replacedBy', 'replaces'] as const)('shows the whole number of the other invoice (%s)', (side) => {
    show({ source: { ...source, [side]: { id: 'inv-2', invoiceNumber: 'INV-2027-0000123456' } } });
    expect(screen.getByRole('link', { name: /INV-2027-0000123456$/ })).toHaveClass(...WHOLE_ENTITY_NAME.split(' '));
  });

  it('a replacement that is still a draft has no number', () => {
    show({ source: { ...source, replacedBy: { id: 'inv-2', invoiceNumber: null } } }, 'void');
    expect(screen.getByRole('link', { name: 'Replaced by a new draft' })).toHaveAttribute('href', '/billing/invoices/inv-2');
  });

  it('shows nothing without a reissue, or from an older API', () => {
    const { unmount } = show({ source: { ...source, replaces: null, replacedBy: null } });
    expect(screen.queryByTestId('invoice-detail-reissue')).toBeNull();
    unmount();
    show({ source });
    expect(screen.queryByTestId('invoice-detail-reissue')).toBeNull();
  });
});
