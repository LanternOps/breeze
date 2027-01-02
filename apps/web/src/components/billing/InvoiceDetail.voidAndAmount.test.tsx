import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import InvoiceDetail from './InvoiceDetail';
import type { InvoiceDetail as InvoiceDetailData } from './invoiceTypes';
import { _resetShowMarginMemoryForTests } from './billingUi';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { pageAsks } from '@/lib/__tests__/windowAsks';

const authPerms = vi.hoisted(() => ({
  permissions: [{ resource: '*', action: '*' }] as { resource: string; action: string }[],
}));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // usePermissions() (billing-RBAC UI gating) reads grants off the store; grant
  // the admin wildcard so every gated control renders and these tests exercise
  // full functionality.
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: authPerms.permissions } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const lines: InvoiceDetailData['lines'] = [
  {
    id: 'l1', invoiceId: 'inv-1', sourceType: 'catalog', parentLineId: null, catalogItemId: 'c1',
    name: null, description: 'Widget', quantity: '1.00', unitPrice: '120.00', costBasis: '80.00', revenueAllocation: '120.00',
    taxable: true, customerVisible: true, lineTotal: '120.00', isUnapprovedTime: false, sortOrder: 0, deviceCount: 0,
    workedMinutes: null,
  },
  {
    id: 'l2', invoiceId: 'inv-1', sourceType: 'bundle', parentLineId: 'l1', catalogItemId: 'c2',
    name: null, description: 'Hidden component', quantity: '1.00', unitPrice: '0.00', costBasis: '10.00', revenueAllocation: null,
    taxable: false, customerVisible: false, lineTotal: '0.00', isUnapprovedTime: false, sortOrder: 0, deviceCount: 0,
    workedMinutes: null,
  },
];

const issued: InvoiceDetailData = {
  autopay: null,
  invoice: {
    id: 'inv-1', invoiceNumber: 'INV-0007', orgId: 'org-1', siteId: null, status: 'sent',
    currencyCode: 'USD', issueDate: '2026-06-01', dueDate: '2026-06-30', sentAt: null, subtotal: '120.00',
    taxRate: '0.000', taxTotal: '0.00', total: '120.00', amountPaid: '0.00', balance: '120.00',
    billToName: 'Acme', notes: null, termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z',
  },
  lines,
};

const contractInvoice: InvoiceDetailData = {
  ...issued,
  lines: [{ ...lines[0]!, sourceType: 'contract', catalogItemId: null }],
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  _resetShowMarginMemoryForTests();
  fetchMock.mockImplementation(async (input: string) => (input.endsWith('/payments') ? json({ data: [] }) : json({ data: {} })));
});

describe('InvoiceDetail: what the void dialog promises', () => {
  const openVoid = async () => {
    fireEvent.click(await screen.findByTestId('invoice-void-open'));
    return screen.findByTestId('invoice-void-dialog');
  };

  it('says of a contract invoice that the period stays billed and names Reissue', async () => {
    render(<InvoiceDetail detail={contractInvoice} onChanged={vi.fn()} />);
    const dialog = await openVoid();
    expect(dialog).toHaveTextContent('billing period stays billed');
    expect(dialog).toHaveTextContent('choose "Reissue as a new draft" below');
    expect(dialog).not.toHaveTextContent('releases billed work so it can be re-invoiced');
  });

  it('says of a quote invoice that only Reissue brings its lines back', async () => {
    render(<InvoiceDetail detail={{ ...issued, source: { contracts: [], quote: null, fromQuote: true } }} onChanged={vi.fn()} />);
    const dialog = await openVoid();
    expect(dialog).toHaveTextContent('came from an accepted quote');
    expect(dialog).toHaveTextContent('choose "Reissue as a new draft" below');
    expect(dialog).not.toHaveTextContent('releases billed work so it can be re-invoiced');
  });

  it.each([
    ['the server says so', { ...issued, source: { contracts: [], quote: null, fromQuote: true, billsPeriod: true } }],
    ['an older API shows a contract line', { ...contractInvoice, source: { contracts: [], quote: { id: 'q1', quoteNumber: 'Q-1' } } }],
  ])('names the quote and the contract when both stand behind the invoice (%s)', async (_name, detail) => {
    render(<InvoiceDetail detail={detail} onChanged={vi.fn()} />);
    const dialog = await openVoid();
    expect(dialog).toHaveTextContent('came from an accepted quote');
    expect(dialog).toHaveTextContent('billing period stays billed');
    expect(dialog).toHaveTextContent('To bill the lines and the period again, choose "Reissue as a new draft" below');
  });

  it('keeps the words for an invoice without contract lines', async () => {
    render(<InvoiceDetail detail={issued} onChanged={vi.fn()} />);
    const dialog = await openVoid();
    expect(dialog).toHaveTextContent('Voiding releases billed work so it can be re-invoiced.');
    expect(dialog).not.toHaveTextContent('billing period');
  });
});

describe('InvoiceDetail: the void window after a refusal', () => {
  it('hears Escape after the server refused (409), and asks about the typed reason', async () => {
    fetchMock.mockImplementation(async (input: string) => (input.endsWith('/void')
      ? json({ error: 'Invoice has payments' }, false, 409)
      : json({ data: [] })));
    render(<InvoiceDetail detail={issued} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('invoice-void-open'));
    fireEvent.change(await screen.findByTestId('invoice-void-reason'), { target: { value: 'wrong customer' } });
    const submit = screen.getByTestId('invoice-void-submit');
    // A browser takes the focus from a button that gets disabled; jsdom does not.
    submit.focus();
    submit.blur();
    fireEvent.click(submit);
    expect(submit).toBeDisabled();
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('invoice-void-dialog')).not.toBeInTheDocument());
  });
});

describe('InvoiceDetail: the quantity of a line', () => {
  it('is written as the price is, in the language of the reader', async () => {
    localStorage.setItem('breeze.locale', 'de-DE');
    try {
      render(<InvoiceDetail detail={{ ...issued, lines: [lines[0]!, { ...lines[0]!, id: 'l3', quantity: '1.50' }] }} onChanged={vi.fn()} />);
      const quantities = (await screen.findAllByRole('row')).slice(1, 3).map((row) => row.querySelectorAll('td')[1]!.textContent);
      expect(quantities).toEqual(['Qty1', 'Qty1,5']); // the label is for a phone
    } finally { localStorage.removeItem('breeze.locale'); }
  });
});

describe('InvoiceDetail: a payment amount the server would refuse', () => {
  it.each(['0', '-5', '0.00', '10.005'])('refuses %s in the form', async (amount) => {
    render(<InvoiceDetail detail={issued} onChanged={vi.fn()} />);
    fireEvent.change(await screen.findByTestId('invoice-payment-amount'), { target: { value: amount } });
    expect(screen.getByTestId('invoice-payment-invalid-amount')).toHaveTextContent('Enter an amount greater than 0, with up to 2 decimals.');
    expect(screen.getByTestId('invoice-payment-amount')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('invoice-payment-submit')).toBeDisabled();
    fireEvent.click(screen.getByTestId('invoice-payment-submit'));
    expect(screen.queryByTestId('invoice-payment-confirm')).not.toBeInTheDocument();
  });

  it('takes a normal amount', async () => {
    render(<InvoiceDetail detail={issued} onChanged={vi.fn()} />);
    fireEvent.change(await screen.findByTestId('invoice-payment-amount'), { target: { value: '19.99' } });
    expect(screen.queryByTestId('invoice-payment-invalid-amount')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('invoice-payment-submit')).toBeEnabled());
  });
});

describe('InvoiceDetail: the void window and the typed reason', () => {
  const asks = () => screen.queryByTestId('settings-discard-dialog') !== null;
  const escape = () => fireEvent.keyDown(screen.getByTestId('invoice-void-dialog').closest('[role="dialog"]')!, { key: 'Escape' });
  const open = async () => {
    render(<InvoiceDetail detail={issued} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('invoice-void-open'));
  };
  const reason = () => screen.getByTestId('invoice-void-reason');

  it('closes freely while nothing is typed', async () => {
    await open();
    escape();
    expect(asks()).toBe(false);
    expect(screen.queryByTestId('invoice-void-dialog')).toBeNull();
  });

  it('asks before a typed reason is lost; Discard closes it and the next opening is empty', async () => {
    await open();
    fireEvent.change(reason(), { target: { value: 'Wrong customer' } });
    for (const leave of [escape, () => fireEvent.click(screen.getByText('Cancel', { selector: '[data-testid="invoice-void-dialog"] button' }))]) {
      leave();
      expect(asks()).toBe(true);
      fireEvent.keyDown(screen.getByTestId('settings-discard-dialog'), { key: 'Escape' });
      await waitFor(() => expect(asks()).toBe(false));
      expect(reason()).toHaveValue('Wrong customer');
    }
    expect(pageAsks()).toBe(true);
    escape();
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('invoice-void-dialog')).toBeNull());
    fireEvent.click(screen.getByTestId('invoice-void-open'));
    expect(reason()).toHaveValue('');
  });

  it('stays while it runs (a second press voids nothing twice), keeps the reason after a refusal, and goes to the new draft without a question', async () => {
    let answer!: (r: Response) => void;
    const voids = () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/void')).length;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/void')) return new Promise<Response>((r) => { answer = r; });
      return json({ data: url.endsWith('/payments') ? [] : {} });
    });
    await open();
    fireEvent.change(reason(), { target: { value: 'Wrong customer' } });
    fireEvent.click(screen.getByTestId('invoice-void-reissue'));
    fireEvent.click(screen.getByTestId('invoice-void-submit'));
    await act(async () => {});
    fireEvent.click(screen.getByTestId('invoice-void-submit'));
    escape();
    expect(asks()).toBe(false);
    expect(voids()).toBe(1);
    await act(async () => answer(json({ error: 'It has a payment' }, false, 409)));
    expect(reason()).toHaveValue('Wrong customer');
    escape();
    expect(asks()).toBe(true);
    fireEvent.keyDown(screen.getByTestId('settings-discard-dialog'), { key: 'Escape' });

    let askedOnLeaving: boolean | null = null;
    vi.mocked(navigateTo).mockImplementation(async () => { askedOnLeaving = pageAsks(); return 'soft'; });
    fireEvent.click(screen.getByTestId('invoice-void-submit'));
    await act(async () => {});
    await act(async () => answer(json({ data: { invoice: { id: 'inv-2' } } })));
    expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-2');
    expect(askedOnLeaving).toBe(false);
  });
});
