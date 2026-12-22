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

  it('starts over when the last row is gone and no new record can be reached', async () => {
    await open();
    // The server restarts from the top when it cannot find the cursor row.
    intercept = (q) => (q.get('cursor') ? json({ data: book.slice(0, 50), total: 119 }) : json({ data: book.slice(1, 51), total: 119 }));
    fireEvent.click(screen.getByTestId(`${prefix}-load-more`));
    await waitFor(() => expect(shown()).toBe('Showing 50 of 119'));
    expect(screen.queryByTestId(rowId('r0'))).not.toBeInTheDocument();
    expect(screen.getByTestId(rowId('r50'))).toBeInTheDocument();
  });
});
