import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', async (original) => ({
  ...await original<object>(), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));

import { ContractsList } from '../../contracts/ContractsList';
import { InvoicesPage } from '../InvoicesPage';
import { QuotesPage } from '../quotes/QuotesPage';

const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const common = { id: 'r1', orgId: 'o1', currencyCode: 'GBP', createdAt: '2026-01-01T00:00:00Z' };
const MIXED = [{ currencyCode: 'USD', amount: '12300.00' }, { currencyCode: 'EUR', amount: '4100.50' }];
const SHOWN = '$12,300.00 + €4,100.50';
const LISTS = [
  {
    name: 'invoices', Page: InvoicesPage, card: 'invoices-outstanding-card', hint: '61 open', amounts: 'outstanding', opens: 'open',
    row: { ...common, invoiceNumber: 'N-1', status: 'draft', total: '7.00', balance: '7.00', issueDate: null, dueDate: null },
    totals: { totalCount: 73, openCount: 61, overdueCount: 9, draftCount: 4 },
  },
  {
    name: 'quotes', Page: QuotesPage, card: 'quotes-signature-card', hint: '61', amounts: 'outForSignature', opens: 'awaiting',
    row: { ...common, quoteNumber: 'N-1', title: null, status: 'draft', total: '7.00' },
    totals: { totalCount: 73, awaitingCount: 61, draftCount: 4 },
  },
  {
    name: 'contracts', Page: ContractsList, card: 'contracts-mrr-strip', hint: '61', amounts: 'monthlyRecurring', opens: null,
    row: { ...common, name: 'N-1', status: 'draft', intervalMonths: 1, startDate: '2026-01-01', nextBillingAt: null, estimatedPeriodValue: '7.00' },
    totals: { totalCount: 73, activeCount: 61, excludedCount: 3 },
  },
];

describe.each(LISTS)('$name totals', ({ name, Page, card, hint, amounts, opens, row, totals }) => {
  let answer: () => Promise<Response> | Response;
  let rows: unknown[];
  const totalsCalls = () => fetchWithAuth.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith(`/${name}/totals`));
  const ok = (over: object = {}) => json({ data: { ...totals, fallbackCurrencyCode: 'GBP', [amounts]: MIXED, ...over } });

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    rows = [row];
    answer = () => ok();
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith(`/${name}/totals`)) return answer();
      if (url.startsWith(`/${name}?`)) return json({ data: rows, total: rows.length });
      return json({ data: [] });
    });
  });

  it('come from the server, per currency, and not from the rows on screen', async () => {
    render(<Page />);
    const strip = await screen.findByTestId(card);
    expect(strip).toHaveTextContent(SHOWN);
    expect(strip).toHaveTextContent(hint);
    expect(strip.textContent).not.toContain('£');
  });

  it.runIf(opens)('the figure opens its own rows, and a link to them opens them too', async () => {
    const lists = () => fetchWithAuth.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith(`/${name}?`));
    const page = render(<Page />);
    const figure = await screen.findByTestId(card);
    expect(figure).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(figure);
    await waitFor(() => expect(lists().at(-1)).toContain(`status=${opens}`));
    expect(screen.getByTestId(card)).toHaveAttribute('aria-pressed', 'true');
    // A search left in the box would hide rows that the figure counts.
    fireEvent.change(screen.getByTestId(`${name}-search`), { target: { value: 'north' } });
    await waitFor(() => expect(lists().at(-1)).toContain('search=north'));
    expect(screen.getByTestId(card)).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByTestId(card));
    await waitFor(() => expect(lists().at(-1)).not.toContain('search='));
    expect(lists().at(-1)).toContain(`status=${opens}`);
    expect(screen.getByTestId(`${name}-search`)).toHaveValue('');
    // Figures and rows are of the same moment: each press read both once.
    await waitFor(() => expect(totalsCalls()).toHaveLength(3));
    expect(lists().filter((u) => u.includes(`status=${opens}`) && !u.includes('search='))).toHaveLength(2);
    // Pressed once more, with its rows already open: both are read again.
    fireEvent.click(screen.getByTestId(card));
    await waitFor(() => expect(lists().filter((u) => u.includes(`status=${opens}`) && !u.includes('search='))).toHaveLength(3));
    expect(totalsCalls()).toHaveLength(4);
    page.unmount();
    window.location.hash = `#status=${opens}`;
    fetchWithAuth.mockClear();
    render(<Page />);
    await waitFor(() => expect(lists().length).toBeGreaterThan(0));
    expect(lists().every((u) => u.includes(`status=${opens}`))).toBe(true);
  });

  it('do not follow the status filter or the search, also when nothing matches', async () => {
    render(<Page />);
    await screen.findByTestId(card);
    rows = [];
    fireEvent.click(await screen.findByTestId(`${name}-filter-quick-draft`));
    fireEvent.change(screen.getByTestId(`${name}-search`), { target: { value: 'nothing' } });
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([u]) => String(u).includes('search=nothing'))).toBe(true));
    expect(screen.getByTestId(card)).toHaveTextContent(SHOWN);
    expect(totalsCalls()).toEqual([`/${name}/totals`]);
  });

  it.each([
    ['an error answer', () => json({ error: 'x' }, 500)],
    ['a lost connection', () => Promise.reject(new Error('offline'))],
    ['an answer without figures', () => json({ data: null })],
  ])('show a missing value and Retry, never a zero, on %s', async (_what, failure) => {
    answer = failure;
    render(<Page />);
    await screen.findByTestId(`${name}-totals-error`);
    const failed = screen.getByTestId(`${name}-totals-unavailable`);
    expect(failed).toHaveTextContent('—');
    expect(failed.textContent).not.toMatch(/\d/);
    expect(screen.queryByTestId(card)).not.toBeInTheDocument();
    // The list itself is unharmed.
    expect(await screen.findByTestId(`${name}-table-row-r1`)).toBeInTheDocument();

    answer = () => ok();
    screen.getByTestId(`${name}-totals-error-retry`).focus();
    fireEvent.click(screen.getByTestId(`${name}-totals-error-retry`));
    expect(await screen.findByTestId(card)).toHaveTextContent(SHOWN);
    expect(screen.queryByTestId(`${name}-totals-error`)).not.toBeInTheDocument();
    // Keyboard focus is not lost with the button.
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it('are read again after a bulk action; a failed second read leaves no old amount', async () => {
    render(<Page />);
    await screen.findByTestId(card);
    fireEvent.click(await screen.findByTestId(`${name}-table-select-r1`));
    answer = () => json({ error: 'x' }, 500);
    fetchWithAuth.mockImplementationOnce(async () => json({ data: { total: 1, succeeded: 1, skipped: 0, failed: 0, skippedReasons: {} } }));
    fireEvent.click(screen.getByTestId(`${name}-bulk-action-delete`));
    fireEvent.click(await screen.findByTestId(`${name}-bulk-delete-confirm`));
    expect(await screen.findByTestId(`${name}-totals-error`)).toBeInTheDocument();
    expect(totalsCalls()).toHaveLength(2);
    expect(screen.queryByTestId(card)).not.toBeInTheDocument();
  });

  it('are read for the locked organization', async () => {
    render(<Page lockedOrgId="org-9" />);
    await screen.findByTestId(card);
    expect(totalsCalls()).toEqual([`/${name}/totals?orgId=org-9`]);
  });

  it('are not shown for an empty book', async () => {
    rows = [];
    answer = () => ok({ totalCount: 0, awaitingCount: 0, draftCount: 0, [amounts]: [], fallbackCurrencyCode: null });
    render(<Page />);
    await waitFor(() => expect(totalsCalls()).toHaveLength(1));
    await screen.findByTestId(`${name}-empty`);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId(card)).not.toBeInTheDocument();
    expect(screen.queryByTestId(`${name}-totals-error`)).not.toBeInTheDocument();
  });
});

it('a book with nothing open shows a zero in the currency of its newest record', async () => {
  window.location.hash = '';
  fetchWithAuth.mockImplementation(async (url: string) => (url.startsWith('/contracts/totals')
    ? json({ data: { totalCount: 2, activeCount: 0, excludedCount: 0, monthlyRecurring: [], fallbackCurrencyCode: 'EUR' } })
    : json({ data: [] })));
  render(<ContractsList />);
  expect(await screen.findByTestId('contracts-mrr-strip')).toHaveTextContent('€0.00');
});
