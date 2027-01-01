import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', async (original) => ({
  ...await original<object>(), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));

import { ContractsList } from '../../contracts/ContractsList';
import { useAuthStore } from '../../../stores/auth';
import { parseListHash } from '../../shared/list';
import { InvoicesPage } from '../InvoicesPage';
import { QuotesPage } from '../quotes/QuotesPage';

const json = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;
const common = { id: 'r1', orgId: 'org-9', currencyCode: 'GBP', createdAt: '2026-01-01T00:00:00Z', status: 'draft', total: '7.00' };
const LISTS = [
  { name: 'invoices', Page: InvoicesPage, sort: 'due', first: 'asc', row: { ...common, invoiceNumber: 'N-1', balance: '7.00', issueDate: null, dueDate: null } },
  { name: 'quotes', Page: QuotesPage, sort: 'total', first: 'asc', row: { ...common, quoteNumber: 'N-1', title: null } },
  { name: 'contracts', Page: ContractsList, sort: 'status', first: 'asc', row: { ...common, name: 'N-1', intervalMonths: 1, startDate: '2026-01-01', nextBillingAt: null, estimatedPeriodValue: '7.00' } },
];

describe.each(LISTS)("the $name of an organization's record", ({ name, Page, sort, first, row }) => {
  const asked = () => fetchWithAuth.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith(`/${name}?`)).map((u) => new URLSearchParams(u.split('?')[1]));
  const last = () => asked().at(-1)!;
  const at = (hash: string) => window.history.replaceState(null, '', `/organizations/org-9${hash}`);
  const showRows = async () => { await screen.findByTestId(`${name}-table-row-r1`); };
  /** The address without the page size, which the list writes beside the rest. */
  const address = () => window.location.hash.replace(/&?[\w.]*\bsize=50/, '');
  const draft = () => screen.getByTestId(`${name}-filter-quick-draft`);
  const chosen = (hashPrefix?: string) => parseListHash(window.location.hash, { hashPrefix }).filter?.conditions;
  const DRAFT = [{ field: 'status', operator: 'equals', value: 'draft' }];

  beforeEach(() => {
    vi.clearAllMocks();
    // The order and the page size that a person chose are kept.
    localStorage.clear();
    useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
    at('#billing');
    fetchWithAuth.mockImplementation(async (url: string) => json(url.startsWith(`/${name}?`) ? { data: [row], total: 1 } : { data: [] }));
  });

  it('status, search and order stay in the address beside the open tab, and stand after a reload', async () => {
    const { unmount } = render(<Page lockedOrgId="org-9" />);
    await showRows();
    fireEvent.click(draft());
    fireEvent.change(screen.getByTestId(`${name}-search`), { target: { value: 'north ' } });
    await waitFor(() => expect(last().get('search')).toBe('north'));
    await showRows();
    fireEvent.click(screen.getByTestId(`${name}-table-sort-${sort}`));
    await waitFor(() => expect(last().get('sort')).toBe(sort));
    expect(last().get('dir')).toBe(first);
    // A space the person has typed is not taken away.
    expect(screen.getByTestId(`${name}-search`)).toHaveValue('north ');
    expect(window.location.hash).toMatch(/^#billing&/);
    expect(chosen(name)).toEqual(DRAFT);
    expect(window.location.hash).toContain(`${name}.sort=${sort}.${first}`);
    unmount();

    fetchWithAuth.mockClear();
    render(<Page lockedOrgId="org-9" />);
    await showRows();
    expect(draft()).toHaveAttribute('aria-pressed', 'true');
    // Read once, with everything.
    expect(asked()).toHaveLength(1);
    expect(Object.fromEntries(last())).toMatchObject({ orgId: 'org-9', status: 'draft', search: 'north', sort, dir: first });
  });

  it('leaves the choices of the other lists alone', async () => {
    at('#billing&other.status=sent&status=paid');
    render(<Page lockedOrgId="org-9" />);
    await showRows();
    expect(last().get('status')).toBeNull();
    fireEvent.click(draft());
    expect(address()).toMatch(new RegExp(`^#billing&other\\.status=sent&status=paid&${name}\\.filters=[\\w-]+$`));
    fireEvent.click(draft());
    expect(address()).toBe('#billing&other.status=sent&status=paid');
  });

  it('asks for nothing the address names wrongly', async () => {
    at(`#billing&${name}.status=nope&${name}.sort=nope.asc&${name}.from=soon`);
    render(<Page lockedOrgId="org-9" />);
    await showRows();
    for (const key of ['status', 'sort', 'dir', 'from']) expect(last().get(key), key).toBeNull();
  });

  it.each(['sideways', '', 'asc.more'])('does not ask for an order whose direction is "%s"', async (dir) => {
    at(`#billing&${name}.sort=${sort}.${dir}`);
    render(<Page lockedOrgId="org-9" />);
    await showRows();
    expect(last().get('sort')).toBeNull();
    expect(last().get('dir')).toBeNull();
  });

  it('cuts a search that is longer than the server takes, in the box and in the question', async () => {
    at(`#billing&${name}.q=${'a'.repeat(250)}`);
    render(<Page lockedOrgId="org-9" />);
    await showRows();
    expect(screen.getByTestId(`${name}-search`)).toHaveValue('a'.repeat(200));
    expect(last().get('search')).toBe('a'.repeat(200));
  });

  it('its own page does not read or write these keys', async () => {
    at(`#${name}.status=draft`);
    render(<Page />);
    await showRows();
    expect(last().get('status')).toBeNull();
    fireEvent.click(draft());
    expect(chosen()).toEqual(DRAFT);
    expect(window.location.hash).toContain(`${name}.status=draft`);
  });
});

it("the invoices of an organization's record keep their dates, and Clear takes every choice away", async () => {
  window.history.replaceState(null, '', '/organizations/org-9#billing&quotes.status=sent&invoices.from=2026-01-01&invoices.sort=due.asc');
  fetchWithAuth.mockImplementation(async (url: string) => json(url.startsWith('/invoices?') ? { data: [LISTS[0]!.row], total: 1 } : { data: [] }));
  render(<InvoicesPage lockedOrgId="org-9" />);
  await screen.findByTestId('invoices-table-row-r1');
  const last = () => String(fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/invoices?')).at(-1)![0]);
  expect(last()).toContain('from=2026-01-01');
  // The first day is shown in the bar, and is only one of the two.
  expect(screen.getByTestId('invoices-filter-active')).toHaveTextContent('Issued');
  fireEvent.change(screen.getByTestId('invoices-search'), { target: { value: 'N' } });
  await waitFor(() => expect(last()).toMatch(/from=2026-01-01.*search=N/));
  fireEvent.click(screen.getByTestId('invoices-filter-clear'));
  // The order is not a filter.
  expect(window.location.hash).toMatch(/^#billing&quotes\.status=sent&invoices\.sort=due\.asc(&invoices\.size=50)?$/);
});

it.each(['2026-13-45', '2026-02-30', '2026-1-1'])('%s in the address is no date, and is not asked for', async (day) => {
  window.history.replaceState(null, '', `/organizations/org-9#billing&invoices.from=${day}&invoices.to=${day}`);
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => json(url.startsWith('/invoices?') ? { data: [LISTS[0]!.row], total: 1 } : { data: [] }));
  render(<InvoicesPage lockedOrgId="org-9" />);
  await screen.findByTestId('invoices-table-row-r1');
  const query = new URLSearchParams(String(fetchWithAuth.mock.calls.find(([u]) => String(u).startsWith('/invoices?'))![0]).split('?')[1]);
  expect(query.get('from')).toBeNull();
  expect(query.get('to')).toBeNull();
});
