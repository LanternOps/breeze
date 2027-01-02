// Where the focus is after a line was picked, added or removed: a person on the
// keyboard goes on to the next line and never starts again at the top of the page.
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import InvoiceEditor from './InvoiceEditor';
import type { InvoiceDetail } from './invoiceTypes';
import { fetchWithAuth } from '../../stores/auth';
import { expectReady, expectWaiting, held } from '@/testUtils/waitingButton';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const line = (id: string, name: string | null, over: Partial<InvoiceDetail['lines'][number]> = {}): InvoiceDetail['lines'][number] => ({
  id, invoiceId: 'inv-1', sourceType: 'manual', parentLineId: null, catalogItemId: null,
  name, description: null, quantity: '2.00', unitPrice: '50.00', costBasis: null, revenueAllocation: null,
  taxable: false, customerVisible: true, lineTotal: '100.00', isUnapprovedTime: false, sortOrder: 1, deviceCount: 0, ...over,
});

const draft = (lines: InvoiceDetail['lines']): InvoiceDetail => ({
  autopay: null,
  invoice: {
    id: 'inv-1', invoiceNumber: null, orgId: 'org-1', siteId: null, status: 'draft',
    currencyCode: 'USD', issueDate: null, dueDate: null, sentAt: null, subtotal: '100.00', taxRate: null,
    taxTotal: '0.00', total: '100.00', amountPaid: '0.00', balance: '100.00', billToName: 'Acme',
    notes: '', termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z',
  },
  lines,
});

const CATALOG = [
  { id: 'c1', name: 'Backup', sku: 'BK', itemType: 'service', isBundle: false, isActive: true, prices: [] },
  { id: 'c2', name: 'Firewall', sku: 'FW', itemType: 'hardware', isBundle: false, isActive: true, prices: [] },
];

let onAdd: () => Promise<Response>;
let catalog: unknown[];
const posts = () => fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST');

beforeEach(() => {
  vi.clearAllMocks();
  onAdd = async () => json({ data: {} });
  catalog = CATALOG;
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (input.startsWith('/catalog')) return json({ data: catalog });
    if (init?.method === 'POST') return onAdd();
    return json({ data: {} });
  });
});

const search = () => screen.findByTestId('invoice-catalog-picker-input');

async function pickFirst(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await search());
  await screen.findByRole('option', { name: /Backup/ });
  await user.keyboard('{Enter}');
}

describe('InvoiceEditor: focus while lines are added', () => {
  it('goes from the picked product to its quantity, ready to be typed over', async () => {
    const user = userEvent.setup();
    render(<InvoiceEditor detail={draft([])} onChanged={vi.fn()} />);
    await pickFirst(user);
    const qty = screen.getByTestId('invoice-pick-qty');
    expect(qty).toHaveFocus();
    await user.keyboard('3');
    expect(qty).toHaveValue(3);
  });

  it('keeps the focus on Add while it saves, counts one press, then goes to the search', async () => {
    const answer = held<Response>();
    onAdd = () => answer.promise;
    const user = userEvent.setup();
    render(<InvoiceEditor detail={draft([])} onChanged={vi.fn()} />);
    await pickFirst(user);
    await user.tab();
    const add = screen.getByTestId('invoice-catalog-add');
    expect(add).toHaveFocus();
    expect(add).toHaveAccessibleName('Add: Backup');
    await user.keyboard('{Enter}');
    expectWaiting(add);
    await user.keyboard('{Enter}');
    // What is being saved cannot be changed or dropped under the request.
    await user.click(screen.getByRole('button', { name: 'Clear selection' }));
    await user.type(screen.getByTestId('invoice-pick-qty'), '9');
    expect(screen.getByTestId('invoice-pick-qty')).toHaveValue(1);
    await act(async () => { answer.answer(json({ data: {} })); });
    expect(await search()).toHaveFocus();
    expect(posts()).toHaveLength(1);
    // The person did not ask for the list: it opens with a click, a key or a letter.
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.click(await search());
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });

  it('stays on Add when the line was refused', async () => {
    onAdd = async () => json({ error: 'no' }, false, 500);
    const user = userEvent.setup();
    render(<InvoiceEditor detail={draft([])} onChanged={vi.fn()} />);
    await pickFirst(user);
    await user.tab();
    await user.keyboard('{Enter}');
    const add = screen.getByTestId('invoice-catalog-add');
    await waitFor(() => expectReady(add));
    expect(add).toHaveFocus();
  });

  it('does not take the focus from a person who has moved on', async () => {
    const answer = held<Response>();
    onAdd = () => answer.promise;
    const user = userEvent.setup();
    render(<InvoiceEditor detail={draft([line('a', 'Setup')])} onChanged={vi.fn()} />);
    await pickFirst(user);
    await user.tab();
    await user.keyboard('{Enter}');
    await user.click(screen.getByTestId('invoice-notes'));
    await act(async () => { answer.answer(json({ data: {} })); });
    await search();
    expect(screen.getByTestId('invoice-notes')).toHaveFocus();
  });

  it('gives the focus back to the search when the picked product is dropped', async () => {
    const user = userEvent.setup();
    render(<InvoiceEditor detail={draft([])} onChanged={vi.fn()} />);
    await pickFirst(user);
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Clear selection' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await search()).toHaveFocus();
  });

  it('goes back to the name after a line written by hand', async () => {
    const answer = held<Response>();
    onAdd = () => answer.promise;
    const user = userEvent.setup();
    render(<InvoiceEditor detail={draft([])} onChanged={vi.fn()} />);
    await user.click(screen.getByTestId('invoice-add-mode-manual'));
    await user.type(screen.getByTestId('invoice-manual-name'), 'Cabling');
    const add = screen.getByTestId('invoice-add-line-submit');
    act(() => add.focus());
    await user.keyboard('{Enter}');
    expectWaiting(add);
    await user.keyboard('{Enter}');
    await user.type(screen.getByTestId('invoice-manual-name'), ' late');
    expect(screen.getByTestId('invoice-manual-name')).toHaveValue('Cabling');
    await act(async () => { answer.answer(json({ data: {} })); });
    await waitFor(() => expect(screen.getByTestId('invoice-manual-name')).toHaveValue(''));
    expect(screen.getByTestId('invoice-manual-name')).toHaveFocus();
    expect(posts()).toHaveLength(1);
  });
});

describe('InvoiceEditor: focus after a line was removed', () => {
  const lines = [
    line('a', 'Setup'),
    line('a1', 'Part of the setup', { parentLineId: 'a' }),
    line('b', null, { description: 'Consulting' }),
  ];

  it('names the item that Remove removes', () => {
    render(<InvoiceEditor detail={draft(lines)} onChanged={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Remove: Setup' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove: Consulting' })).toBeInTheDocument();
  });

  it('goes to the next line, and after the last one to the search', async () => {
    const user = userEvent.setup();
    render(<InvoiceEditor detail={draft(lines)} onChanged={vi.fn()} />);
    await search();
    act(() => screen.getByTestId('invoice-line-remove-a').focus());
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('invoice-line-a')).toBeNull();
    expect(screen.getByTestId('invoice-line-name-b')).toHaveFocus();
    act(() => screen.getByTestId('invoice-line-remove-b').focus());
    await user.keyboard('{Enter}');
    expect(await search()).toHaveFocus();
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });

  it('goes to what stands in for the search when the catalog is empty', async () => {
    catalog = [];
    const user = userEvent.setup();
    render(<InvoiceEditor detail={draft([line('a', 'Setup')])} onChanged={vi.fn()} />);
    await screen.findByTestId('invoice-catalog-empty');
    act(() => screen.getByTestId('invoice-line-remove-a').focus());
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('invoice-add-mode-catalog')).toHaveFocus();
  });
});
