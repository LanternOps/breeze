import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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

let answerSave: () => Promise<Response>;
beforeEach(() => {
  vi.clearAllMocks();
  answerSave = async () => json({ data: {} });
  fetchMock.mockImplementation(async (input: string) => (input.endsWith('/due-date') ? answerSave() : json({ data: [] })));
});

describe('InvoiceDetail: the keyboard keeps its place while the due date is changed', () => {
  const edit = () => screen.getByTestId('invoice-due-date-edit');
  const field = () => screen.getByTestId('invoice-due-date-input');
  async function openField() {
    const user = userEvent.setup();
    render(<InvoiceDetail detail={issued} onChanged={vi.fn()} />);
    expect(edit()).toHaveAttribute('data-print', 'keep'); // The date stands nowhere else on the page.
    act(() => edit().focus());
    await user.keyboard('{Enter}');
    return user;
  }

  it('opens in the date field, and Cancel leads back to "Due …"', async () => {
    const user = await openField();
    expect(field()).toHaveFocus();
    await user.click(screen.getByTestId('invoice-due-date-cancel'));
    expect(edit()).toHaveFocus();
  });

  it('leads back to "Due …" after Save', async () => {
    const user = await openField();
    await user.click(screen.getByTestId('invoice-due-date-save'));
    await waitFor(() => expect(edit()).toHaveFocus());
  });

  it('leads back to the date field when the save is refused', async () => {
    const user = await openField();
    let refuse!: () => void;
    answerSave = () => new Promise((resolve) => {
      refuse = () => resolve({ ok: false, status: 500, statusText: 'x', json: async () => ({ error: 'no' }) } as unknown as Response);
    });
    await user.click(screen.getByTestId('invoice-due-date-save'));
    // A browser takes the focus from a button that is switched off, jsdom does not.
    act(() => { const other = screen.getByTestId('invoice-reset-link-open'); other.focus(); other.blur(); });
    await act(async () => refuse());
    await waitFor(() => expect(field()).toBeEnabled());
    expect(field()).toHaveFocus();
  });

  it('leaves the focus where the person went while the save was on its way', async () => {
    let release!: () => void;
    answerSave = () => new Promise((resolve) => { release = () => resolve(json({ data: {} })); });
    const user = await openField();
    await user.click(screen.getByTestId('invoice-due-date-save'));
    const elsewhere = screen.getByTestId('invoice-reset-link-open');
    act(() => elsewhere.focus());
    await act(async () => release());
    await waitFor(() => expect(screen.queryByTestId('invoice-due-date-input')).toBeNull());
    expect(elsewhere).toHaveFocus();
  });
});
