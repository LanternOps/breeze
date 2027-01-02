import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', async (original) => ({
  ...await original<object>(), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));

import { useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { ContractsList } from '../../contracts/ContractsList';
import { InvoicesPage } from '../InvoicesPage';
import { QuotesPage } from '../quotes/QuotesPage';

const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });

type Row = Record<string, unknown> & { id: string };
const common = { orgId: 'o1', currencyCode: 'USD', createdAt: '2026-01-01T00:00:00Z', status: 'draft', total: '10.00' };
const PAGES = [
  { name: 'invoices', Page: InvoicesPage, sort: 'total', card: 'invoices-drafts-card', row: (i: number): Row => ({ ...common, id: `r${i}`, invoiceNumber: `N-${i}`, balance: '10.00', issueDate: null, dueDate: null }) },
  { name: 'quotes', Page: QuotesPage, sort: 'total', card: 'quotes-drafts-card', row: (i: number): Row => ({ ...common, id: `r${i}`, quoteNumber: `N-${i}`, title: null }) },
  { name: 'contracts', Page: ContractsList, sort: 'name', card: 'contracts-mrr-strip', row: (i: number): Row => ({ ...common, id: `r${i}`, name: `N-${i}`, intervalMonths: 1, startDate: '2026-01-01', nextBillingAt: null, estimatedPeriodValue: '10.00' }) },
];

describe.each(PAGES)('$name list', ({ name, Page, sort, card, row }) => {
  let book: Row[];
  /** Overrides the list answer for one request; undefined = the normal answer. */
  let intercept: (q: URLSearchParams) => Promise<Response> | Response | undefined;
  const listCalls = () => fetchWithAuth.mock.calls
    .map(([url]) => new URL(String(url), 'http://x')).filter((u) => u.pathname === `/${name}`).map((u) => u.searchParams);
  const posted = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit)?.method === 'POST').map(([, init]) => JSON.parse(String((init as RequestInit).body)).ids);

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    window.history.replaceState(null, '', '/list');
    useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
    useOrgStore.setState({ currentOrgId: null, error: null });
    book = Array.from({ length: 120 }, (_, i) => row(i));
    intercept = () => undefined;
    fetchWithAuth.mockImplementation(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      if (init?.method === 'POST') return json({ data: { total: 1, succeeded: 1, skipped: 0, failed: 0 } });
      if (url.pathname === `/${name}/totals`) return json({ data: { totalCount: 9, draftCount: 9, activeCount: 9, fallbackCurrencyCode: 'USD' } });
      if (url.pathname !== `/${name}`) return json({ data: [] });
      const q = url.searchParams;
      const special = intercept(q);
      if (special) return special;
      const text = q.get('search');
      const matches = text ? book.filter((r) => Object.values(r).includes(text)) : book;
      const from = q.get('cursor') ? matches.findIndex((r) => r.id === q.get('cursor')) + 1 : 0;
      return json({ data: matches.slice(from, from + Number(q.get('limit') ?? 50)), total: matches.length });
    });
  });
  const range = () => screen.getByTestId(`${name}-pager-range`).textContent;
  const next = () => fireEvent.click(screen.getByTestId(`${name}-pager-next`));
  const rowOf = (id: string) => screen.queryByTestId(`${name}-table-row-${id}`);
  const box = (id: string) => screen.getByTestId(`${name}-table-select-${id}`);
  const open = async () => {
    render(<Page />);
    await waitFor(() => expect(range()).toMatch(/1.*50.*120/));
  };

  it('says how many there are and pages through them, with the page in the address', async () => {
    await open();
    next();
    await waitFor(() => expect(range()).toMatch(/51.*100.*120/));
    expect(listCalls().at(-1)!.get('cursor')).toBe('r49');
    expect(rowOf('r3')).toBeNull();
    expect(window.location.hash).toMatch(/^#page=2(&|$)/);
    next();
    await waitFor(() => expect(range()).toMatch(/101.*120.*120/));
    expect(rowOf('r119')).toBeInTheDocument();
  });

  it('a question names the records ticked on every page, and exactly those are sent', async () => {
    await open();
    fireEvent.click(box('r3'));
    next();
    await waitFor(() => expect(rowOf('r60')).toBeInTheDocument());
    fireEvent.click(box('r60'));
    fireEvent.click(await screen.findByTestId(`${name}-bulk-action-delete`));
    const question = (await screen.findByTestId(`${name}-bulk-delete-confirm`)).closest('[role="alertdialog"], [role="dialog"]') as HTMLElement;
    expect(question).toHaveTextContent('N-3');
    expect(question).toHaveTextContent('N-60');
    fireEvent.click(screen.getByTestId(`${name}-bulk-delete-confirm`));
    await waitFor(() => expect(posted()).toEqual([['r3', 'r60']]));
  });

  it('more than the server takes at once: the action is off, and the bar says why', async () => {
    await open();
    fireEvent.click(screen.getByTestId(`${name}-table-select-page`));
    next();
    await waitFor(() => expect(rowOf('r60')).toBeInTheDocument());
    fireEvent.click(box('r60'));
    await waitFor(() => expect(screen.getByTestId(`${name}-bulk`)).toHaveTextContent('51'));
    const button = screen.getByTestId(`${name}-bulk-action-delete`);
    expect(button.getAttribute('aria-disabled') ?? String((button as HTMLButtonElement).disabled)).toBe('true');
    expect(screen.getByTestId(`${name}-bulk`)).toHaveTextContent(/at most 50|up to 50|50 or fewer|maximum of 50|50 at a time/i);
    fireEvent.click(button);
    expect(screen.queryByTestId(`${name}-bulk-delete-confirm`)).toBeNull();
  });

  it('searches on the server and finds a record the first page does not hold', async () => {
    await open();
    const search = screen.getByTestId(`${name}-search`);
    search.focus();
    for (const value of ['N', 'N-', 'N-11', 'N-117']) fireEvent.change(search, { target: { value } });
    await waitFor(() => expect(rowOf('r117')).toBeInTheDocument());
    // One request for the whole word, not one per key.
    expect(listCalls().map((q) => q.get('search')).filter(Boolean)).toEqual(['N-117']);
    fireEvent.change(search, { target: { value: '' } });
    await waitFor(() => expect(range()).toMatch(/1.*50.*120/));
    expect(screen.getByTestId(`${name}-search`)).toBe(document.activeElement);
    expect(search).toHaveAttribute('maxlength', '200');
  });

  it('sorts on the server, over all records, and keeps the order on further pages', async () => {
    await open();
    fireEvent.click(screen.getByTestId(`${name}-table-sort-${sort}`));
    await waitFor(() => expect(Object.fromEntries(listCalls().at(-1)!)).toMatchObject({ sort, dir: 'asc' }));
    await waitFor(() => expect(screen.getByTestId(`${name}-pager-next`)).not.toHaveAttribute('aria-disabled'));
    next();
    await waitFor(() => expect(range()).toMatch(/51.*100.*120/));
    expect(Object.fromEntries(listCalls().at(-1)!)).toMatchObject({ sort, dir: 'asc', cursor: 'r49' });
  });

  it('a page that could not be read says so, and Retry reads it', async () => {
    await open();
    intercept = (q) => (q.get('cursor') ? json({ error: 'x' }, 500) : undefined);
    next();
    const retry = await screen.findByTestId(`${name}-state-retry`);
    intercept = () => undefined;
    fireEvent.click(retry);
    await waitFor(() => expect(range()).toMatch(/51.*100.*120/));
  });

  it('a link to a page opens that page', async () => {
    window.history.replaceState(null, '', '/list#page=3');
    render(<Page />);
    await waitFor(() => expect(range()).toMatch(/101.*120.*120/));
    expect(rowOf('r119')).toBeInTheDocument();
    expect(rowOf('r99')).toBeNull();
    expect(window.location.hash).toMatch(/^#page=3(&|$)/);
  });

  it('an error in the middle of a jump says so, and Retry opens the page asked for', async () => {
    window.history.replaceState(null, '', '/list#page=3');
    intercept = (q) => (q.get('cursor') ? json({ error: 'x' }, 500) : undefined);
    render(<Page />);
    const retry = await screen.findByTestId(`${name}-state-retry`);
    expect(rowOf('r3')).toBeNull();
    intercept = () => undefined;
    fireEvent.click(retry);
    await waitFor(() => expect(range()).toMatch(/101.*120.*120/));
    expect(rowOf('r119')).toBeInTheDocument();
    expect(rowOf('r99')).toBeNull();
  });

  it("the bar of ticked records stays inside its list in an organization's record, where the three lists stand below each other", async () => {
    const own = render(<Page />);
    await waitFor(() => expect(range()).toMatch(/1.*50.*120/));
    fireEvent.click(box('r3'));
    expect(screen.getByTestId(`${name}-bulk`)).toHaveClass('fixed');
    own.unmount();
    window.history.replaceState(null, '', '/organizations/o1#billing');
    render(<Page lockedOrgId="o1" />);
    await waitFor(() => expect(range()).toMatch(/1.*50.*120/));
    fireEvent.click(box('r3'));
    expect(screen.getByTestId(`${name}-bulk`)).toHaveClass('sticky');
    expect(screen.getByTestId(`${name}-bulk`)).not.toHaveClass('fixed');
  });

  it('drops a further page that arrives after the search changed', async () => {
    await open();
    let release!: (r: Response) => void;
    intercept = (q) => (q.get('cursor') ? new Promise<Response>((r) => { release = r; }) : undefined);
    next();
    await waitFor(() => expect(release).toBeDefined());
    fireEvent.change(screen.getByTestId(`${name}-search`), { target: { value: 'N-117' } });
    await waitFor(() => expect(rowOf('r117')).toBeInTheDocument());
    await act(async () => { release(json({ data: book.slice(50, 100), total: 120 })); });
    expect(rowOf('r60')).toBeNull();
    expect(rowOf('r117')).toBeInTheDocument();
  });

  it('after a switch of the organization nothing of the former one stays, and its late answer is dropped', async () => {
    await open();
    await screen.findByTestId(card);
    fireEvent.click(box('r3'));
    fireEvent.click(await screen.findByTestId(`${name}-bulk-action-delete`));
    await screen.findByTestId(`${name}-bulk-delete-confirm`);
    let late!: (r: Response) => void;
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === `/${name}/totals`) return new Promise(() => {});
      return answer(url, init);
    });
    intercept = () => new Promise<Response>((r) => { late = r; });
    act(() => { useOrgStore.setState({ currentOrgId: 'org-a' }); });
    await waitFor(() => expect(late).toBeDefined());
    expect(rowOf('r3')).toBeNull();
    expect(screen.queryByTestId(card)).toBeNull();
    expect(screen.queryByTestId(`${name}-bulk-delete-confirm`)).toBeNull();
    intercept = () => json({ data: [row(900)], total: 1 });
    act(() => { useOrgStore.setState({ currentOrgId: 'org-b' }); });
    await waitFor(() => expect(rowOf('r900')).toBeInTheDocument());
    await act(async () => { late(json({ data: [row(800)], total: 1 })); });
    expect(rowOf('r800')).toBeNull();
    expect(box('r900')).not.toBeChecked();
    expect(posted()).toEqual([]);
  });

  it('an action that ends after a switch of the organization: the new one keeps its rows, its ticks and its totals, and its question names only its own record', async () => {
    await open();
    await screen.findByTestId(card);
    fireEvent.click(box('r3'));
    fireEvent.click(await screen.findByTestId(`${name}-bulk-action-delete`));
    let finish!: (r: Response) => void;
    let totals!: (r: Response) => void;
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Promise<Response>((r) => { finish = r; });
      if (url === `/${name}/totals`) return new Promise<Response>((r) => { totals ??= r; });
      if (url.startsWith(`/${name}?`) && useOrgStore.getState().currentOrgId === 'org-a') return json({ data: [row(900)], total: 1 });
      return answer(url, init);
    });
    fireEvent.click(await screen.findByTestId(`${name}-bulk-delete-confirm`));
    await waitFor(() => expect(finish).toBeDefined());
    act(() => { useOrgStore.setState({ currentOrgId: 'org-a' }); });
    await waitFor(() => expect(totals).toBeDefined());
    await waitFor(() => expect(rowOf('r900')).toBeInTheDocument());
    expect(rowOf('r3')).toBeNull();
    fireEvent.click(box('r900'));
    await act(async () => { finish(json({ data: { total: 1, succeeded: 1, skipped: 0, failed: 0 } })); });
    await act(async () => { totals(json({ data: { totalCount: 9, draftCount: 9, activeCount: 9, fallbackCurrencyCode: 'USD' } })); });
    expect(await screen.findByTestId(card)).toBeInTheDocument();
    expect(rowOf('r900')).toBeInTheDocument();
    expect(rowOf('r3')).toBeNull();
    expect(box('r900')).toBeChecked();
    fireEvent.click(screen.getByTestId(`${name}-bulk-action-delete`));
    const question = (await screen.findByTestId(`${name}-bulk-delete-confirm`)).closest('[role="alertdialog"], [role="dialog"]') as HTMLElement;
    expect(question).toHaveTextContent('N-900');
    expect(question).not.toHaveTextContent('N-3');
    expect(posted()).toEqual([['r3']]);
  });

  it('a question left behind by a switch of the organization does not come back with it', async () => {
    await open();
    fireEvent.click(box('r3'));
    fireEvent.click(await screen.findByTestId(`${name}-bulk-action-delete`));
    await screen.findByTestId(`${name}-bulk-delete-confirm`);
    act(() => { useOrgStore.setState({ currentOrgId: 'org-a' }); });
    act(() => { useOrgStore.setState({ currentOrgId: null }); });
    await waitFor(() => expect(rowOf('r3')).toBeInTheDocument());
    expect(screen.queryByTestId(`${name}-bulk-delete-confirm`)).toBeNull();
  });

  it('the organizations could not be read: the question still names what is ticked', async () => {
    await open();
    fireEvent.click(box('r3'));
    act(() => { useOrgStore.setState({ error: 'x' }); });
    fireEvent.click(await screen.findByTestId(`${name}-bulk-action-delete`));
    const question = (await screen.findByTestId(`${name}-bulk-delete-confirm`)).closest('[role="alertdialog"], [role="dialog"]') as HTMLElement;
    expect(question).toHaveTextContent('N-3');
  });

  it('a status list that no link ever had narrows nothing', async () => {
    window.history.replaceState(null, '', '/list#status=draft,sent');
    await open();
    expect(listCalls().every((q) => !q.has('status'))).toBe(true);
  });

  it('without the permission for the list only the denial stands on the page', async () => {
    intercept = () => json({ error: 'no' }, 403);
    render(<Page />);
    const page = screen.getByTestId(`${name}-page`);
    expect(await within(page).findByText(/permission/i)).toBeInTheDocument();
    await waitFor(() => expect(within(page).queryByRole('button')).toBeNull());
    expect(within(page).queryByRole('link')).toBeNull();
    expect(screen.queryByTestId(card)).toBeNull();
  });
});

it.each([
  ['#from=2026-03-01&to=2026-03-31', 'from=2026-03-01&to=2026-03-31'],
  ['#status=overdue&from=2026-03-01', 'status=overdue&from=2026-03-01'],
])('the invoice list sends the dates of %s on every page', async (hash, query) => {
  window.history.replaceState(null, '', `/billing/invoices${hash}`);
  const rows = Array.from({ length: 50 }, (_, i) => PAGES[0]!.row(i));
  fetchWithAuth.mockImplementation(async (url: string) => json(url.startsWith('/invoices?') ? { data: rows, total: 60 } : { data: [] }));
  render(<InvoicesPage />);
  const last = () => String(fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/invoices?')).at(-1)![0]);
  await screen.findByTestId('invoices-table-row-r1');
  expect(last()).toContain(query);
  fireEvent.click(screen.getByTestId('invoices-pager-next'));
  await waitFor(() => expect(last()).toContain('cursor=r49'));
  expect(last()).toContain(query);
});

describe.each([
  { name: 'invoices', Page: InvoicesPage, word: 'Draft invoice', number: 'invoiceNumber' },
  { name: 'quotes', Page: QuotesPage, word: 'Draft quote', number: 'quoteNumber' },
])('$name without a number', ({ name, Page, word, number }) => {
  it('two drafts of one organization with one amount: the tick boxes and the question tell them apart', async () => {
    window.history.replaceState(null, '', '/list');
    useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
    useOrgStore.setState({ currentOrgId: null, error: null });
    const ids = ['aaaaaaa1-0000-4000-8000-000000000000', 'bbbbbbb2-0000-4000-8000-000000000000'];
    const rows = ids.map((id) => ({ ...PAGES.find((p) => p.name === name)!.row(0), id, [number]: null }));
    fetchWithAuth.mockImplementation(async (url: string) => json(url.startsWith(`/${name}?`) ? { data: rows, total: 2 } : { data: [] }));
    render(<Page />);
    for (const id of ids) {
      const tick = await screen.findByTestId(`${name}-table-select-${id}`);
      expect(tick).toHaveAccessibleName(expect.stringContaining(`${word} ${id.slice(0, 8)}`));
      fireEvent.click(tick);
      expect(screen.getByTestId(`${name}-table-row-${id}`)).not.toHaveTextContent(id.slice(0, 8));
      // The link is the one way to open the record with the mouse: a dash is too small to hit.
      for (const link of screen.getAllByTestId(`${name}-row-link-${id}`)) expect(link).toHaveTextContent(new RegExp(`^${word}$`));
    }
    fireEvent.click(await screen.findByTestId(`${name}-bulk-action-delete`));
    const question = (await screen.findByTestId(`${name}-bulk-delete-confirm`)).closest('[role="alertdialog"], [role="dialog"]') as HTMLElement;
    for (const id of ids) expect(question).toHaveTextContent(`${word} ${id.slice(0, 8)}`);
  });
});
