import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// What the invoice, quote and contract lists ask for, show and offer. Written
// down on the hand-drawn tables, before they moved to the shared list: only the
// controls in `LISTS` may differ between the two.

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', async (original) => ({
  ...await original<object>(), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));
const showToast = vi.fn();
vi.mock('../../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

import { useAuthStore } from '../../../stores/auth';
import { ContractsList } from '../../contracts/ContractsList';
import { InvoicesPage } from '../InvoicesPage';
import { QuotesPage } from '../quotes/QuotesPage';

const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
const common = { orgId: 'org-1', createdAt: '2026-01-05T12:00:00Z' };
const invoice = (id: string, over: object) => ({ ...common, id, invoiceNumber: `INV-${id}`, status: 'sent', sentAt: '2026-01-06T12:00:00Z', currencyCode: 'USD', total: '100.00', balance: '40.00', amountPaid: '60.00', depositDue: null, issueDate: '2026-01-06', dueDate: '2026-02-06', ...over });
const quote = (id: string, over: object) => ({ ...common, id, quoteNumber: `Q-${id}`, title: null, status: 'sent', currencyCode: 'USD', total: '100.00', oneTimeTotal: '100.00', monthlyRecurringTotal: '0.00', annualRecurringTotal: '0.00', depositType: 'none', ...over });
const contract = (id: string, over: object) => ({ ...common, id, name: `Contract ${id}`, status: 'active', currencyCode: 'USD', intervalMonths: 1, startDate: '2026-01-06', nextBillingAt: '2026-02-06', estimatedPeriodValue: '100.00', ...over });

const LISTS = [
  {
    name: 'invoices', Page: InvoicesPage,
    table: 'invoices-table', row: (id: string) => `invoices-table-row-${id}`, select: (id: string) => `invoices-table-select-${id}`, link: (id: string) => `invoices-row-link-${id}`,
    record: '/billing/invoices/',
    statuses: ['draft', 'sent', 'partially_paid', 'paid', 'overdue', 'void', 'refunded', 'open', 'issued_not_emailed'],
    columns: ['Number', 'Organization', 'Issued', 'Due', 'Total', 'Balance', 'Status'],
    sorts: ['issued', 'due', 'total', 'balance'],
    rows: [invoice('a', { status: 'draft', currencyCode: 'EUR', total: '1234.50', balance: '1234.50', issueDate: null, dueDate: null, sentAt: null }), invoice('b', {})],
    cells: { a: ['INV-a', 'Acme Corp', '€1,234.50', 'Draft'], b: ['INV-b', '$100.00', '$40.00', 'Sent'] },
    bulk: {
      'invoices:send': ['issue', 'void'], 'invoices:write': ['delete'], 'invoices:read': [], 'accounting:manage': [],
      'invoices:write accounting:manage': ['quickbooks', 'delete'], '*:*': ['issue', 'void', 'quickbooks', 'delete'],
    } as Record<string, string[]>,
    posts: [
      { action: 'issue', confirm: 'invoices-bulk-issue-confirm', path: '/invoices/bulk-issue' },
      { action: 'delete', confirm: 'invoices-bulk-delete-confirm', path: '/invoices/bulk-delete' },
    ],
  },
  {
    name: 'quotes', Page: QuotesPage,
    table: 'quotes-table', row: (id: string) => `quotes-table-row-${id}`, select: (id: string) => `quotes-table-select-${id}`, link: (id: string) => `quotes-row-link-${id}`,
    record: '/billing/quotes/',
    statuses: ['draft', 'sent', 'viewed', 'accepted', 'declined', 'expired', 'converted', 'superseded', 'awaiting'],
    columns: ['Number', 'Organization', 'Status', 'Total', 'Created'],
    sorts: ['created', 'total'],
    rows: [quote('a', { status: 'draft', currencyCode: 'EUR', total: '1234.50', title: 'Office move', monthlyRecurringTotal: '50.00' }), quote('b', {})],
    cells: { a: ['Q-a', 'Office move', 'Acme Corp', 'Draft', '€1,234.50', 'first period'], b: ['Q-b', 'Sent', '$100.00'] },
    bulk: { 'quotes:send': ['send'], 'quotes:write': ['delete'], 'quotes:read': [], '*:*': ['send', 'delete'] } as Record<string, string[]>,
    posts: [
      { action: 'send', confirm: 'quotes-bulk-send-confirm', path: '/quotes/bulk-send' },
      { action: 'delete', confirm: 'quotes-bulk-delete-confirm', path: '/quotes/bulk-delete' },
    ],
  },
  {
    name: 'contracts', Page: ContractsList,
    table: 'contracts-table', row: (id: string) => `contracts-table-row-${id}`, select: (id: string) => `contracts-table-select-${id}`, link: (id: string) => `contract-row-link-${id}`,
    record: '/contracts/',
    statuses: ['draft', 'active', 'paused', 'cancelled', 'expired'],
    columns: ['Name', 'Organization', 'Status', 'Start date', 'Cadence', 'Next bill', 'Est. / period'],
    sorts: ['name', 'org', 'status', 'start', 'estimate'],
    rows: [contract('a', { status: 'draft', currencyCode: 'EUR', estimatedPeriodValue: '1234.50', intervalMonths: 3, nextBillingAt: null }), contract('b', {})],
    cells: { a: ['Contract a', 'Acme Corp', 'Draft', 'Quarterly', '€1,234.50'], b: ['Contract b', 'Active', 'Monthly', '$100.00'] },
    bulk: { 'contracts:manage': ['cancel'], 'contracts:write': ['delete'], 'contracts:read': [], '*:*': ['cancel', 'delete'] } as Record<string, string[]>,
    posts: [
      { action: 'cancel', confirm: 'contracts-bulk-cancel-confirm', path: '/contracts/bulk-cancel' },
      { action: 'delete', confirm: 'contracts-bulk-delete-confirm', path: '/contracts/bulk-delete' },
    ],
  },
];

const signIn = (grants: string) => useAuthStore.setState({
  user: { id: 'u1', permissions: grants.split(' ').map((g) => { const [resource, action] = g.split(':'); return { resource, action }; }) } as never,
  preferencesUnread: false,
});
const caps = { connect: true, mapping: true, customerImport: true, invoicePush: true, paymentPull: true, paymentPush: true };
const PROVIDERS = { data: [{ id: 'quickbooks', displayName: 'QuickBooks', configured: true, capabilities: caps }], activeConnection: { provider: 'quickbooks', status: 'connected' } };

afterEach(() => { useAuthStore.setState({ user: null }); window.localStorage.clear(); });

describe.each(LISTS)('the list of $name', (list) => {
  const { name, Page } = list;
  const asked = () => fetchWithAuth.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith(`/${name}?`)).map((u) => Object.fromEntries(new URLSearchParams(u.split('?')[1])));
  const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST').map(([url, init]) => ({ url, body: JSON.parse(String((init as RequestInit).body)) }));
  const at = (url: string) => window.history.replaceState(null, '', url);
  const shown = async () => { await screen.findByTestId(list.row('a')); };
  const tickBoth = () => { for (const id of ['a', 'b']) fireEvent.click(screen.getByTestId(list.select(id))); };

  beforeEach(() => {
    vi.clearAllMocks();
    at(`/billing/${name}`);
    signIn('*:*');
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({ data: { total: 2, succeeded: 1, skipped: 1, failed: 0, skippedReasons: {} } });
      if (url.startsWith(`/${name}?`)) return json({ data: list.rows, total: 2 });
      if (url.startsWith('/orgs/organizations')) return json({ data: [{ id: 'org-1', name: 'Acme Corp' }] });
      if (url === '/accounting/providers') return json(PROVIDERS);
      return json({ data: [] });
    });
  });

  it('is read once, whole, with its count, and names no organization of its own', async () => {
    render(<Page />);
    await shown();
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({ includeTotal: 'true' });
    for (const key of ['orgId', 'status', 'from', 'to', 'search', 'sort', 'dir', 'cursor']) expect(asked()[0], key).not.toHaveProperty(key);
    // What the server gives without a limit; the shared list names its page size.
    expect(asked()[0]).toMatchObject({ limit: '50' });
  });

  it("in an organization's record it asks for that organization and has no column for it", async () => {
    at('/organizations/org-9#billing');
    render(<Page lockedOrgId="org-9" />);
    await shown();
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({ orgId: 'org-9', includeTotal: 'true' });
    expect(within(screen.getByTestId(list.table)).queryByText('Organization')).toBeNull();
    expect(window.location.hash).toMatch(/^#billing(&|$)/);
  });

  it('has these columns, and orders by the ones that the server orders', async () => {
    render(<Page />);
    await shown();
    const heads = within(screen.getByTestId(list.table)).getAllByRole('columnheader');
    expect(heads.map((h) => h.textContent).filter((text) => text && !/actions/i.test(text))).toEqual(list.columns);
    expect(heads.filter((h) => h.hasAttribute('aria-sort'))).toHaveLength(list.sorts.length);
  });

  it('shows each amount in the currency of its record, and links the record', async () => {
    render(<Page />);
    await shown();
    await waitFor(() => expect(screen.getByTestId(list.row('a'))).toHaveTextContent('Acme Corp'));
    for (const [id, texts] of Object.entries(list.cells)) {
      for (const text of texts) expect(screen.getByTestId(list.row(id)), text).toHaveTextContent(text);
      expect(within(screen.getByTestId(list.row(id))).getByTestId(list.link(id))).toHaveAttribute('href', `${list.record}${id}`);
    }
  });

  it.each(list.statuses)('a link with status=%s opens those records', async (status) => {
    at(`/billing/${name}#status=${status}`);
    render(<Page />);
    await shown();
    // "Sent" asks for the rows that say so; an invoice issued without an email says "Issued".
    const param = name === 'invoices' && status === 'sent' ? 'issued_emailed' : status;
    await waitFor(() => expect(asked().at(-1)).toMatchObject({ status: param }));
  });

  it('a status that the list does not know narrows nothing', async () => {
    at(`/billing/${name}#status=nope`);
    render(<Page />);
    await shown();
    expect(asked().at(-1)).not.toHaveProperty('status');
  });

  it("a link into an organization's record keeps its status, its search and its order", async () => {
    at(`/organizations/org-9#billing&${name}.status=draft&${name}.q=north&${name}.sort=${list.sorts[0]}.desc&other.status=paid`);
    render(<Page lockedOrgId="org-9" />);
    await shown();
    await waitFor(() => expect(asked().at(-1)).toMatchObject({ orgId: 'org-9', status: 'draft', search: 'north', sort: list.sorts[0], dir: 'desc' }));
    expect(window.location.hash).toMatch(/^#billing&/);
    expect(window.location.hash).toContain('other.status=paid');
  });

  it.each(Object.entries(list.bulk))('with %s a selection offers %j', async (grants, offered) => {
    signIn(grants);
    render(<Page />);
    await shown();
    tickBoth();
    await waitFor(() => expect(screen.queryAllByTestId(new RegExp(`^${name}-bulk-action-`)).map((b) => b.dataset.testid!.replace(/^.*-action-/, ''))).toEqual(offered));
  });

  it.each(list.posts)('$action sends the whole mixed selection after the question, and says what was skipped', async ({ action, confirm, path }) => {
    render(<Page />);
    await shown();
    tickBoth();
    fireEvent.click(await screen.findByTestId(`${name}-bulk-action-${action}`));
    const button = await screen.findByTestId(confirm);
    expect(posts()).toEqual([]);
    const before = asked().length;
    fireEvent.click(button);
    await waitFor(() => expect(posts()).toEqual([{ url: path, body: { ids: ['a', 'b'] } }]));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('1 skipped') })));
    await waitFor(() => expect(asked().length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getByTestId(list.select('a'))).not.toBeChecked());
  });
});

describe('only the invoices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    signIn('*:*');
    fetchWithAuth.mockImplementation(async (url: string) => json(url.startsWith('/invoices?') ? { data: LISTS[0]!.rows, total: 2 } : { data: [] }));
  });
  const last = () => Object.fromEntries(new URLSearchParams(String(fetchWithAuth.mock.calls.map(([u]) => u).filter((u) => String(u).startsWith('/invoices?')).at(-1)).split('?')[1]));

  it.each([
    ['#from=2026-01-01', { from: '2026-01-01' }],
    ['#to=2026-03-31', { to: '2026-03-31' }],
    ['#status=paid&from=2026-01-01&to=2026-03-31', { status: 'paid', from: '2026-01-01', to: '2026-03-31' }],
  ])('a link with %s opens the invoices of those days', async (hash, query) => {
    window.history.replaceState(null, '', `/billing/invoices${hash}`);
    render(<InvoicesPage />);
    await screen.findByTestId(LISTS[0]!.row('a'));
    await waitFor(() => expect(last()).toMatchObject(query));
    for (const key of ['status', 'from', 'to']) if (!(key in query)) expect(last()).not.toHaveProperty(key);
  });
});

describe('only the quotes', () => {
  it.each([['quotes:write', true], ['quotes:read', false], ['quotes:send', false]])('with %s, Duplicate is on every row: %s', async (grants, offered) => {
    window.history.replaceState(null, '', '/billing/quotes');
    signIn(grants);
    fetchWithAuth.mockImplementation(async (url: string) => json(url.startsWith('/quotes?') ? { data: LISTS[1]!.rows, total: 2 } : { data: [] }));
    render(<QuotesPage />);
    const row = await screen.findByTestId(LISTS[1]!.row('b'));
    expect(within(row).queryAllByTestId('quotes-duplicate-b')).toHaveLength(offered ? 1 : 0);
  });
});
