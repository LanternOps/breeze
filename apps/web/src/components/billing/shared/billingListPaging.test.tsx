import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', async (original) => ({
  ...await original<object>(), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));

import { ContractsList } from '../../contracts/ContractsList';
import { InvoicesPage } from '../InvoicesPage';
import { QuotesPage } from '../quotes/QuotesPage';

const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

type Row = Record<string, unknown> & { id: string };
const common = { orgId: 'o1', currencyCode: 'USD', createdAt: '2026-01-01T00:00:00Z' };
const PAGES = [
  {
    name: 'invoices', Page: InvoicesPage, prefix: 'invoices', rowId: (id: string) => `invoices-row-${id}`, select: (id: string) => `invoices-select-${id}`, sort: 'total', firstDir: 'desc',
    row: (i: number): Row => ({ ...common, id: `r${i}`, invoiceNumber: `N-${i}`, status: 'sent', total: '10.00', balance: '10.00', issueDate: null, dueDate: null }),
  },
  {
    name: 'quotes', Page: QuotesPage, prefix: 'quotes', rowId: (id: string) => `quotes-row-${id}`, select: (id: string) => `quotes-select-${id}`, sort: 'total', firstDir: 'desc',
    row: (i: number): Row => ({ ...common, id: `r${i}`, quoteNumber: `N-${i}`, title: null, status: 'sent', total: '10.00' }),
  },
  {
    name: 'contracts', Page: ContractsList, prefix: 'contracts', rowId: (id: string) => `contract-row-${id}`, select: (id: string) => `contract-select-${id}`, sort: 'name', firstDir: 'asc',
    row: (i: number): Row => ({ ...common, id: `r${i}`, name: `N-${i}`, status: 'active', intervalMonths: 1, startDate: '2026-01-01', nextBillingAt: null, estimatedPeriodValue: '10.00' }),
  },
];

describe.each(PAGES)('$name list', ({ name, Page, prefix, row, rowId, select, sort, firstDir }) => {
  let book: Row[];
  /** Overrides the list answer for one request; undefined = the normal answer. */
  let intercept: (q: URLSearchParams) => Promise<Response> | Response | undefined;
  const listCalls = () => fetchWithAuth.mock.calls
    .map(([url]) => new URL(String(url), 'http://x')).filter((u) => u.pathname === `/${name}`).map((u) => u.searchParams);

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    book = Array.from({ length: 120 }, (_, i) => row(i));
    intercept = () => undefined;
    fetchWithAuth.mockImplementation(async (input: string) => {
      const url = new URL(input, 'http://x');
      if (url.pathname !== `/${name}`) return json({ data: [] });
      const q = url.searchParams;
      const special = intercept(q);
      if (special) return special;
      const text = q.get('search');
      const matches = text ? book.filter((r) => Object.values(r).includes(text)) : book;
      const from = q.get('cursor') ? matches.findIndex((r) => r.id === q.get('cursor')) + 1 : 0;
      return json({ data: matches.slice(from, from + 50), total: matches.length });
    });
  });
  const shown = () => screen.getByTestId(`${prefix}-shown`).textContent;
  const open = async () => {
    render(<Page />);
    await waitFor(() => expect(shown()).toBe('Showing 50 of 120'));
  };

  it('says how many are shown and loads further pages with the cursor', async () => {
    await open();
    fireEvent.click(screen.getByTestId(select('r3')));
    fireEvent.click(screen.getByTestId(`${prefix}-load-more`));
    await waitFor(() => expect(shown()).toBe('Showing 100 of 120'));
    expect(listCalls().at(-1)!.get('cursor')).toBe('r49');
    // A further page does not throw away what was selected.
    expect(screen.getByTestId(select('r3'))).toBeChecked();
    fireEvent.click(screen.getByTestId(`${prefix}-load-more`));
    await waitFor(() => expect(shown()).toBe('Showing 120 of 120'));
    expect(screen.queryByTestId(`${prefix}-load-more`)).not.toBeInTheDocument();
    expect(screen.getByTestId(rowId('r119'))).toBeInTheDocument();
  });

  it('searches on the server and finds a record the first page does not hold', async () => {
    await open();
    const box = screen.getByTestId(`${prefix}-search`);
    box.focus();
    for (const value of ['N', 'N-', 'N-11', 'N-117']) fireEvent.change(box, { target: { value } });
    await waitFor(() => expect(screen.getByTestId(rowId('r117'))).toBeInTheDocument());
    expect(shown()).toBe('Showing 1 of 1');
    // One request for the whole word, not one per key.
    expect(listCalls().map((q) => q.get('search')).filter(Boolean)).toEqual(['N-117']);
    fireEvent.change(box, { target: { value: '' } });
    await waitFor(() => expect(shown()).toBe('Showing 50 of 120'));
    expect(screen.getByTestId(`${prefix}-search`)).toBe(document.activeElement);
  });

  it('sorts on the server, over all records, and keeps the order for further pages', async () => {
    await open();
    fireEvent.click(screen.getByTestId(select('r3')));
    fireEvent.click(screen.getByTestId(`${prefix}-sort-${sort}`));
    await waitFor(() => expect(Object.fromEntries(listCalls().at(-1)!)).toMatchObject({ sort, dir: firstDir }));
    await waitFor(() => expect(screen.getByTestId(select('r3'))).not.toBeChecked());
    fireEvent.click(screen.getByTestId(`${prefix}-load-more`));
    await waitFor(() => expect(shown()).toBe('Showing 100 of 120'));
    expect(Object.fromEntries(listCalls().at(-1)!)).toMatchObject({ sort, dir: firstDir, cursor: 'r49' });
  });

  it('keeps the rows when a further page fails, and tries again', async () => {
    await open();
    intercept = (q) => (q.get('cursor') ? json({ error: 'x' }, 500) : undefined);
    fireEvent.click(screen.getByTestId(`${prefix}-load-more`));
    expect(await screen.findByTestId(`${prefix}-more-error`)).toBeInTheDocument();
    expect(shown()).toBe('Showing 50 of 120');
    intercept = () => undefined;
    fireEvent.click(screen.getByTestId(`${prefix}-load-more`));
    await waitFor(() => expect(shown()).toBe('Showing 100 of 120'));
    expect(screen.queryByTestId(`${prefix}-more-error`)).not.toBeInTheDocument();
  });

  it('drops a further page that arrives after the search changed', async () => {
    await open();
    let release!: (r: Response) => void;
    intercept = (q) => (q.get('cursor') ? new Promise<Response>((r) => { release = r; }) : undefined);
    fireEvent.click(screen.getByTestId(`${prefix}-load-more`));
    fireEvent.change(screen.getByTestId(`${prefix}-search`), { target: { value: 'N-117' } });
    await waitFor(() => expect(shown()).toBe('Showing 1 of 1'));
    release(json({ data: book.slice(50, 100), total: 120 }));
    await new Promise((r) => { setTimeout(r, 20); });
    expect(shown()).toBe('Showing 1 of 1');
  });

  it('still reaches the last record when a shown one was deleted while paging', async () => {
    book = book.slice(0, 101);
    render(<Page />);
    await waitFor(() => expect(shown()).toBe('Showing 50 of 101'));
    book = book.filter((r) => r.id !== 'r7');
    fireEvent.click(screen.getByTestId(`${prefix}-load-more`));
    // 100 rows and 100 records, but one of the rows is the deleted one.
    await waitFor(() => expect(shown()).toBe('Showing 100 of 100'));
    fireEvent.click(screen.getByTestId(`${prefix}-load-more`));
    await waitFor(() => expect(screen.getByTestId(rowId('r100'))).toBeInTheDocument());
    expect(screen.queryByTestId(`${prefix}-load-more`)).not.toBeInTheDocument();
  });

  it('does not take a search the server would refuse for its length', async () => {
    await open();
    expect(screen.getByTestId(`${prefix}-search`)).toHaveAttribute('maxlength', '200');
  });

  const loadMore = () => fireEvent.click(screen.getByTestId(`${prefix}-load-more`));
  const order = () => screen.getAllByTestId(/-row-r\d+$/).map((el) => el.dataset.testid!.replace(/^.*-row-/, ''));

  it('brings in a record created while paging, and keeps the rows and the selection', async () => {
    await open();
    fireEvent.click(screen.getByTestId(select('r3')));
    loadMore();
    await waitFor(() => expect(shown()).toBe('Showing 100 of 120'));
    book = [row(500), ...book];
    loadMore();
    await waitFor(() => expect(shown()).toBe('Showing 120 of 121'));
    loadMore();
    await waitFor(() => expect(shown()).toBe('Showing 121 of 121'));
    expect(order()).toEqual(book.map((r) => r.id));
    expect(screen.getByTestId(select('r3'))).toBeChecked();
    expect(screen.queryByTestId(`${prefix}-load-more`)).not.toBeInTheDocument();
  });

  it('finds a new record in the middle of the order with one click', async () => {
    await open();
    loadMore();
    await waitFor(() => expect(shown()).toBe('Showing 100 of 120'));
    book = [...book.slice(0, 70), row(500), ...book.slice(70)];
    loadMore();
    await waitFor(() => expect(shown()).toBe('Showing 120 of 121'));
    loadMore();
    await waitFor(() => expect(shown()).toBe('Showing 121 of 121'));
    expect(order()).toEqual(book.map((r) => r.id));
  });

  it('goes on from what the server still has when the last shown row is gone', async () => {
    await open();
    fireEvent.click(screen.getByTestId(select('r3')));
    // The server answers from the top when it cannot find the cursor row.
    book = book.filter((r) => r.id !== 'r49');
    loadMore();
    await waitFor(() => expect(shown()).toBe('Showing 51 of 119'));
    loadMore();
    await waitFor(() => expect(shown()).toBe('Showing 101 of 119'));
    loadMore();
    await waitFor(() => expect(screen.queryByTestId(`${prefix}-load-more`)).not.toBeInTheDocument());
    for (const r of book) expect(screen.getByTestId(rowId(r.id))).toBeInTheDocument();
    expect(screen.getByTestId(select('r3'))).toBeChecked();
  });

  it('stops asking when a full pass finds nothing the list does not show', async () => {
    await open();
    // The count says one more than the pages ever hold.
    intercept = (q) => {
      const from = q.get('cursor') ? book.findIndex((r) => r.id === q.get('cursor')) + 1 : 0;
      return json({ data: book.slice(from, from + 50), total: 121 });
    };
    loadMore();
    await waitFor(() => expect(shown()).toBe('Showing 100 of 121'));
    loadMore();
    await waitFor(() => expect(shown()).toBe('Showing 120 of 121'));
    loadMore();
    await waitFor(() => expect(shown()).toBe('Showing 120 of 120'));
    expect(screen.queryByTestId(`${prefix}-load-more`)).not.toBeInTheDocument();
  });
});

it('the invoice list sends the dates, on every page', async () => {
  window.location.hash = '';
  const rows = Array.from({ length: 50 }, (_, i) => PAGES[0]!.row(i));
  fetchWithAuth.mockImplementation(async (url: string) => json(url.startsWith('/invoices?') ? { data: rows, total: 60 } : { data: [] }));
  render(<InvoicesPage />);
  fireEvent.change(await screen.findByTestId('invoices-filter-from'), { target: { value: '2026-03-01' } });
  fireEvent.change(screen.getByTestId('invoices-filter-to'), { target: { value: '2026-03-31' } });
  const last = () => String(fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/invoices?')).at(-1)![0]);
  await waitFor(() => expect(last()).toContain('from=2026-03-01&to=2026-03-31'));
  fireEvent.click(await screen.findByTestId('invoices-load-more'));
  await waitFor(() => expect(last()).toMatch(/from=2026-03-01&to=2026-03-31.*cursor=r49/));
});
