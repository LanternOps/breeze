import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import InvoicesPage from './InvoicesPage';
import { parseListHash } from '../shared/list';
import { fetchWithAuth } from '../../stores/auth';
import { requestCreate } from '../../lib/keyboard/createIntent';
import { useOrgStore } from '../../stores/orgStore';

const grants = vi.hoisted(() => ({ current: [] as { resource: string; action: string }[] }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  // usePermissions() (billing-RBAC UI gating) reads grants off the store; grant
  // the admin wildcard so every gated control renders and these tests exercise
  // full functionality.
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: grants.current } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload), blob: vi.fn() }) as unknown as Response;

const ORGS = [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex' }];
const INVOICES = [
  {
    id: 'inv-1', invoiceNumber: 'INV-0001', orgId: 'org-1', siteId: null, status: 'overdue',
    currencyCode: 'USD', issueDate: '2026-05-01', dueDate: '2026-05-31', sentAt: null, subtotal: '100.00',
    taxRate: '0.000', taxTotal: '0.00', total: '100.00', amountPaid: '0.00', balance: '100.00',
    billToName: 'Acme', notes: null, termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-05-01T00:00:00Z',
  },
  {
    id: 'inv-2', invoiceNumber: null, orgId: 'org-2', siteId: null, status: 'draft',
    currencyCode: 'USD', issueDate: null, dueDate: null, sentAt: null, subtotal: '0.00',
    taxRate: null, taxTotal: '0.00', total: '0.00', amountPaid: '0.00', balance: '0.00',
    billToName: null, notes: null, termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z',
  },
];

const TOTALS = {
  totalCount: 2, openCount: 1, overdueCount: 1, draftCount: 1,
  outstanding: [{ currencyCode: 'USD', amount: '100.00' }], fallbackCurrencyCode: 'USD',
};

function wireDefault() {
  fetchMock.mockImplementation(async (input: string) => {
    if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
    if (input.startsWith('/invoices/totals')) return json({ data: TOTALS });
    if (input.startsWith('/invoices')) return json({ data: INVOICES });
    if (input.startsWith('/orgs/sites')) return json({ data: [] });
    return json({}, false, 404);
  });
}

const listQueries = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/invoices?')).map((url) => Object.fromEntries(new URLSearchParams(url.split('?')[1])));
const lastQuery = () => listQueries().at(-1)!;
/** The one status that the address names. */
const chosenStatus = (hashPrefix?: string) => {
  const conditions = parseListHash(window.location.hash, { hashPrefix }).filter?.conditions as Array<{ value: unknown }> | undefined;
  return conditions?.length === 1 ? conditions[0]!.value : undefined;
};

describe('InvoicesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    grants.current = [{ resource: '*', action: '*' }];
    window.location.hash = '';
  });

  it('a void invoice shows no open balance, in the table and on the phone card', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/invoices/totals')) return json({ data: TOTALS });
      if (input.startsWith('/invoices')) return json({ data: [{ ...INVOICES[0], status: 'void', total: '120.00', balance: '95.00' }] });
      return json({ data: [] });
    });
    render(<InvoicesPage />);
    expect((await screen.findAllByText('INV-0001')).length).toBeGreaterThan(0);
    expect(screen.queryByText('$95.00')).toBeNull();
    expect(screen.getAllByText('$120.00').length).toBeGreaterThan(0);
  });

  it('opens the new-invoice dialog when it arrives with a "c then i" create intent', async () => {
    sessionStorage.clear();
    requestCreate('invoice');
    wireDefault();
    render(<InvoicesPage />);
    expect(await screen.findByTestId('invoices-assemble-dialog')).toBeInTheDocument();
  });

  it('renders invoice rows with status badge and currency totals', async () => {
    wireDefault();
    render(<InvoicesPage />);
    await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());

    const row = screen.getByTestId('invoices-table-row-inv-1');
    expect(within(row).getByText('INV-0001')).toBeInTheDocument();
    expect(within(row).getByRole('link', { name: 'Acme Corp' })).toHaveAttribute('href', '/organizations/org-1');
    expect(screen.getByTestId('invoices-heading')).toHaveTextContent('Invoices');
    // Total + balance both render $100.00 in this row.
    expect(within(row).getAllByText('$100.00')).toHaveLength(2);
    // Overdue badge label + restrained overdue cue (red dot indicator + due tone),
    // replacing the old full-row red tint.
    expect(within(screen.getByTestId('invoices-table')).getByTestId('invoices-status-inv-1')).toHaveTextContent('Overdue');
    expect(row.querySelector('.bg-destructive')).not.toBeNull();
  });

  it('exposes a focusable link to the invoice detail (desktop table + mobile card)', async () => {
    wireDefault();
    render(<InvoicesPage />);
    await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());

    const link = within(screen.getByTestId('invoices-table')).getByTestId('invoices-row-link-inv-1');
    expect(link.tagName).toBe('A');
    expect(link).toHaveAttribute('href', '/billing/invoices/inv-1');
    expect(link).toHaveTextContent('INV-0001');
    expect(link.getAttribute('tabindex')).not.toBe('-1');

    const cardLink = within(screen.getByTestId('invoices-cards')).getByTestId('invoices-row-link-inv-1');
    expect(cardLink.tagName).toBe('A');
    expect(cardLink).toHaveAttribute('href', '/billing/invoices/inv-1');
  });

  it('an unnumbered draft row has a link that says what it is, without a second DRAFT chip', async () => {
    wireDefault();
    render(<InvoicesPage />);
    await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());

    // inv-2 has invoiceNumber === null. The Status column already carries the Draft
    // pill, so the Number column has plain words rather than a second chip. They are
    // the one link to the record: a dash would be too small to hit.
    const link = within(screen.getByTestId('invoices-table')).getByTestId('invoices-row-link-inv-2');
    expect(link).toHaveTextContent(/^Draft invoice$/);
    expect(within(link).queryByText('Draft')).not.toBeInTheDocument();
    expect(link).toHaveAccessibleName('Draft invoice');
    // The Status column still communicates draft state.
    expect(within(screen.getByTestId('invoices-table')).getByTestId('invoices-status-inv-2')).toHaveTextContent('Draft');
  });

  it('the phone card has the same link for a draft without a number', async () => {
    // The stacked mobile card renders its own anchor with
    // the same unnumbered-draft treatment as the desktop row — assert it here so
    // the two surfaces can't drift.
    wireDefault();
    render(<InvoicesPage />);
    await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());

    const cardLink = within(screen.getByTestId('invoices-cards')).getByTestId('invoices-row-link-inv-2');
    expect(cardLink.tagName).toBe('A');
    expect(cardLink).toHaveAttribute('href', '/billing/invoices/inv-2');
    expect(cardLink).toHaveTextContent(/^Draft invoice$/);
    expect(within(cardLink).queryByText('Draft')).not.toBeInTheDocument();
    // The number names the link of an issued invoice.
    const numbered = within(screen.getByTestId('invoices-cards')).getByTestId('invoices-row-link-inv-1');
    expect(numbered).not.toHaveTextContent('Draft');
    expect(numbered).not.toHaveAttribute('aria-label');
  });

  it('writes filter selections to the URL hash (no org filter — the header switcher owns org scoping)', async () => {
    wireDefault();
    render(<InvoicesPage />);
    await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Overdue', pressed: false }));
    expect(chosenStatus()).toBe('overdue');
    await waitFor(() => expect(lastQuery()).toMatchObject({ status: 'overdue' }));

    expect(window.location.hash).not.toContain('orgId=');
  });

  it('surfaces a Drafts shortcut that filters to drafts', async () => {
    wireDefault();
    render(<InvoicesPage />);
    await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());
    const drafts = screen.getByTestId('invoices-drafts-card');
    expect(drafts).toHaveTextContent('Drafts');
    fireEvent.click(drafts);
    expect(chosenStatus()).toBe('draft');
    await waitFor(() => expect(lastQuery()).toMatchObject({ status: 'draft' }));
  });

  it('teaches on a genuinely empty list, and offers the first invoice', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/invoices')) return json({ data: [] });
      return json({}, false, 404);
    });
    render(<InvoicesPage />);
    await waitFor(() => expect(screen.getByTestId('invoices-empty')).toBeInTheDocument());
    expect(screen.getByText('No invoices yet')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('invoices-empty-new'));
    expect(screen.getByTestId('invoices-assemble-dialog')).toBeInTheDocument();
  });

  it('shows the filtered-empty state (not the teaching empty) when a filter returns nothing', async () => {
    window.location.hash = '#status=void';
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/invoices')) return json({ data: [] });
      return json({}, false, 404);
    });
    render(<InvoicesPage />);

    await screen.findByText('No invoices match');
    // The first-run teaching empty must NOT be shown — that reads as data loss.
    expect(screen.queryByTestId('invoices-empty')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('invoices-state-clear-filters'));
    expect(await screen.findByTestId('invoices-empty')).toBeInTheDocument();
  });

  // The address is read before the first request, so the whole list is never asked for first.
  it('a link with a status asks once, for that status', async () => {
    wireDefault();
    window.location.hash = '#status=overdue';
    render(<InvoicesPage />);
    await screen.findByTestId('invoices-table-row-inv-1');
    expect(listQueries()).toEqual([expect.objectContaining({ status: 'overdue' })]);
    expect(screen.getByTestId('invoices-overdue-card')).toHaveAttribute('aria-pressed', 'true');
  });

  it('fetches the list exactly once when there is no hash', async () => {
    wireDefault();
    render(<InvoicesPage />);
    await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());

    const listCalls = fetchMock.mock.calls.filter(([input]) => String(input).startsWith('/invoices?'));
    expect(listCalls).toHaveLength(1);
  });

  it('shows a Clear control once a filter is active and resets all filters', async () => {
    wireDefault();
    render(<InvoicesPage />);
    await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());
    expect(screen.queryByTestId('invoices-filter-clear')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('invoices-overdue-card'));
    fireEvent.change(screen.getByTestId('invoices-search'), { target: { value: 'north' } });
    await waitFor(() => expect(lastQuery()).toMatchObject({ status: 'overdue', search: 'north' }));
    fireEvent.click(screen.getByTestId('invoices-filter-clear'));
    await waitFor(() => expect(lastQuery()).not.toHaveProperty('status'));
    expect(lastQuery()).not.toHaveProperty('search');
    expect(screen.getByTestId('invoices-search')).toHaveValue('');
    // On the whole address: jsdom gives '' for `hash` also with a '#' left over.
    expect(window.location.href).not.toContain('#');
  });

  it('assembles a draft and navigates to it', async () => {
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/orgs/sites')) return json({ data: [] });
      if (input.includes('/invoices/assemble') && opts?.method === 'POST') {
        return json({ data: { invoice: { id: 'inv-new' }, lines: [] } });
      }
      if (input.startsWith('/invoices')) return json({ data: INVOICES });
      return json({}, false, 404);
    });
    render(<InvoicesPage />);
    await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('invoices-assemble-open'));
    await waitFor(() => expect(screen.getByTestId('invoices-assemble-dialog')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('invoices-assemble-org'), { target: { value: 'org-1' } });
    fireEvent.change(screen.getByTestId('invoices-assemble-from'), { target: { value: '2026-05-01' } });
    fireEvent.change(screen.getByTestId('invoices-assemble-to'), { target: { value: '2026-05-31' } });
    fireEvent.click(screen.getByTestId('invoices-assemble-submit'));

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-new'));
  });

  it.each([[false], [true]])('asks for the sites of a customer, and offers them, only with sites:read: %s', async (mayReadSites) => {
    grants.current = [
      { resource: 'invoices', action: 'read' }, { resource: 'invoices', action: 'write' }, { resource: 'organizations', action: 'read' },
      ...(mayReadSites ? [{ resource: 'sites', action: 'read' }] : []),
    ];
    wireDefault();
    render(<InvoicesPage />);
    fireEvent.click(await screen.findByTestId('invoices-assemble-open'));
    for (const mode of ['assemble', 'blank']) {
      fireEvent.click(screen.getByTestId(`invoices-mode-${mode}`));
      fireEvent.change(screen.getByTestId('invoices-assemble-org'), { target: { value: mode === 'blank' ? 'org-1' : 'org-2' } });
      expect(screen.queryByTestId('invoices-assemble-site') !== null, mode).toBe(mayReadSites);
    }
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/orgs/sites'))).toHaveLength(mayReadSites ? 2 : 0);
  });

  it('keeps the focus on the button while it sends, sends once for two clicks, and can send again after a refusal', async () => {
    const answers: ((res: Response) => void)[] = [];
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.includes('/invoices/assemble') && opts?.method === 'POST') return new Promise<Response>((resolve) => { answers.push(resolve); });
      if (input.startsWith('/invoices')) return json({ data: INVOICES });
      return json({ data: [] });
    });
    render(<InvoicesPage />);
    fireEvent.click(await screen.findByTestId('invoices-assemble-open'));
    const submit = screen.getByTestId('invoices-assemble-submit');
    // Without a customer there is nothing to send.
    expect(submit).toBeDisabled();
    await screen.findByRole('option', { name: 'Acme Corp' });
    fireEvent.change(screen.getByTestId('invoices-assemble-org'), { target: { value: 'org-1' } });
    submit.focus();
    fireEvent.click(submit);
    await waitFor(() => expect(submit).toHaveAttribute('aria-disabled', 'true'));
    expect(submit).not.toBeDisabled();
    expect(submit).toHaveFocus();
    fireEvent.click(submit);
    expect(answers).toHaveLength(1);
    await act(async () => answers[0]!(json({ error: 'x' }, false, 500)));
    await waitFor(() => expect(submit).not.toHaveAttribute('aria-disabled'));
    expect(submit).toHaveFocus();
    fireEvent.click(submit);
    await waitFor(() => expect(answers).toHaveLength(2));
  });

  // Multi-currency wave 4 (#3776): an org whose currency changed leaves its
  // unbilled work stamped in the OLD currency. Assembly partitions those into
  // blockedByCurrency; when NOTHING is assemblable the API answers 409
  // ALL_BLOCKED_BY_CURRENCY and the dialog must offer "assemble in <old
  // currency>" instead of silently closing.
  describe('assemble blocked-by-currency recovery', () => {
    function wireAssemble(handler: (opts?: RequestInit) => Response) {
      fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
        if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
        if (input.startsWith('/orgs/sites')) return json({ data: [] });
        if (input.includes('/invoices/assemble') && opts?.method === 'POST') return handler(opts);
        if (input.startsWith('/invoices')) return json({ data: INVOICES });
        return json({}, false, 404);
      });
    }
    async function openAndFill() {
      render(<InvoicesPage />);
      await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('invoices-assemble-open'));
      await waitFor(() => expect(screen.getByTestId('invoices-assemble-dialog')).toBeInTheDocument());
      fireEvent.change(screen.getByTestId('invoices-assemble-org'), { target: { value: 'org-1' } });
      fireEvent.change(screen.getByTestId('invoices-assemble-from'), { target: { value: '2026-05-01' } });
      fireEvent.change(screen.getByTestId('invoices-assemble-to'), { target: { value: '2026-05-31' } });
    }
    const assembleBodies = () =>
      fetchMock.mock.calls
        .filter(([url, init]) => String(url).includes('/invoices/assemble') && init?.method === 'POST')
        .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);

    it('sends no currencyCode by default (organization default) and the override when chosen', async () => {
      wireAssemble(() => json({ data: { invoice: { id: 'inv-new' }, lines: [], blockedByCurrency: [] } }));
      await openAndFill();
      const select = screen.getByTestId('invoices-assemble-currency');
      expect(select).toHaveValue('');
      fireEvent.click(screen.getByTestId('invoices-assemble-submit'));
      await waitFor(() => expect(assembleBodies()).toHaveLength(1));
      expect(assembleBodies()[0]).not.toHaveProperty('currencyCode');
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
    });

    it('on 409 ALL_BLOCKED_BY_CURRENCY keeps the dialog open and offers to assemble in the blocked currency', async () => {
      let calls = 0;
      wireAssemble(() => {
        calls += 1;
        if (calls === 1) {
          return json({
            error: 'All unbilled work is in EUR; this draft is in USD',
            code: 'ALL_BLOCKED_BY_CURRENCY',
            details: { blockedByCurrency: [{ currencyCode: 'EUR', count: 2, amount: '250.00' }] },
          }, false, 409);
        }
        return json({ data: { invoice: { id: 'inv-eur' }, lines: [], blockedByCurrency: [] } });
      });
      await openAndFill();
      fireEvent.click(screen.getByTestId('invoices-assemble-submit'));

      const panel = await screen.findByTestId('invoices-assemble-blocked');
      expect(panel).toHaveTextContent('EUR');
      // The server's explanation was toasted by runAction; the dialog stays mounted.
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
      expect(screen.getByTestId('invoices-assemble-dialog')).toBeInTheDocument();
      expect(navigateTo).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('invoices-assemble-in-EUR'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-eur'));
      const bodies = assembleBodies();
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).not.toHaveProperty('currencyCode');
      expect(bodies[1]).toMatchObject({ currencyCode: 'EUR', from: '2026-05-01', to: '2026-05-31' });
    });

    it('warns about partially blocked groups before navigating on success', async () => {
      wireAssemble(() => json({
        data: { invoice: { id: 'inv-new' }, lines: [], blockedByCurrency: [{ currencyCode: 'EUR', count: 3, amount: '90.00' }] },
      }));
      await openAndFill();
      fireEvent.click(screen.getByTestId('invoices-assemble-submit'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-new'));
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning', message: expect.stringContaining('EUR'),
      }));
    });

    it('warns that entries are held for the block hours, then still opens the draft', async () => {
      wireAssemble(() => json({
        data: { invoice: { id: 'inv-new' }, lines: [], blockedByCurrency: [], heldForHourBlock: { count: 2, hours: 1.5 } },
      }));
      await openAndFill();
      fireEvent.click(screen.getByTestId('invoices-assemble-submit'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-new'));
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning',
        message: expect.stringMatching(/2 time entries \(1\.5 hours\) are held for this organization's block hours/),
      }));
    });

    it('says nothing when nothing is held', async () => {
      wireAssemble(() => json({
        data: { invoice: { id: 'inv-new' }, lines: [], blockedByCurrency: [], heldForHourBlock: { count: 0, hours: 0 } },
      }));
      await openAndFill();
      fireEvent.click(screen.getByTestId('invoices-assemble-submit'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalled());
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
    });

    it('on 409 NOTHING_TO_INVOICE with held hours, explains why instead of leaving a bare error', async () => {
      wireAssemble(() => json({
        error: 'No unbilled billable work in range', code: 'NOTHING_TO_INVOICE',
        details: { heldForHourBlock: { count: 1, hours: 1 } },
      }, false, 409));
      await openAndFill();
      fireEvent.click(screen.getByTestId('invoices-assemble-submit'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning', message: expect.stringContaining('1 time entry (1 hours) is held'),
      })));
      expect(navigateTo).not.toHaveBeenCalled();
    });
  });

  it('renders the access-denied state (not the retryable error) on a 403', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/invoices')) return json({ error: 'forbidden' }, false, 403);
      return json({}, false, 404);
    });
    render(<InvoicesPage />);

    await waitFor(() => expect(screen.getByTestId('access-denied')).toBeInTheDocument());
    expect(screen.getByText('Access denied')).toBeInTheDocument();
    expect(screen.getByText("You don't have permission to view invoices.")).toBeInTheDocument();
    // The generic data-load-failure UI must NOT appear for a 403.
    expect(screen.queryByTestId('invoices-error')).not.toBeInTheDocument();
    expect(screen.queryByText('Try again')).not.toBeInTheDocument();
  });

  describe('lockedOrgId (embedded in the organization record)', () => {
    beforeEach(() => {
      // The store points at a DIFFERENT org than the lock, proving the embed
      // never falls back to the ambient switcher scope.
      useOrgStore.setState({ currentOrgId: 'org-2' });
    });

    afterEach(() => {
      useOrgStore.setState({ currentOrgId: null });
    });

    it('fetches with the locked org, not the store-selected org', async () => {
      wireDefault();
      render(<InvoicesPage lockedOrgId="org-1" />);
      await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());
      const listCall = fetchMock.mock.calls.find(([url]) => String(url).startsWith('/invoices?') || String(url) === '/invoices');
      expect(String(listCall?.[0])).toContain('orgId=org-1');
    });

    it('hides the organization column', async () => {
      wireDefault();
      render(<InvoicesPage lockedOrgId="org-1" />);
      await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());
      expect(screen.queryByText('Organization')).not.toBeInTheDocument();
    });

    it('pre-fills the create-invoice dialog with the locked org, not the store org, and disables the picker', async () => {
      wireDefault();
      render(<InvoicesPage lockedOrgId="org-1" />);
      await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('invoices-assemble-open'));
      const orgSelect = screen.getByTestId('invoices-assemble-org') as HTMLSelectElement;
      expect(orgSelect.value).toBe('org-1');
      expect(orgSelect).toBeDisabled();
    });

    it('keeps its filter beside the tab of the host page', async () => {
      wireDefault();
      window.location.hash = '#billing';
      render(<InvoicesPage lockedOrgId="org-1" />);
      await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('invoices-overdue-card'));
      expect(window.location.hash).toMatch(/^#billing&invoices\.filters=[\w-]+$/);
      expect(chosenStatus('invoices')).toBe('overdue');
    });

    it('demotes the page title to an h2 instead of duplicating the host page\'s own h1', async () => {
      wireDefault();
      render(<InvoicesPage lockedOrgId="org-1" />);
      await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());
      expect(screen.queryByRole('heading', { level: 1, name: 'Invoices' })).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 2, name: 'Invoices' })).toBeInTheDocument();
    });

    // The org list is a single, server-default-sized page — a partner with
    // more orgs than that page holds can lock to one outside it (#5110 review).
    it('fetches the locked org directly and shows it in the create dialog when it falls outside the default org-list page', async () => {
      fetchMock.mockImplementation(async (input: string) => {
        // Deliberately excludes 'org-3' — the locked org — from the paginated list.
        if (input.startsWith('/orgs/organizations?')) return json({ data: ORGS });
        if (input === '/orgs/organizations/org-3') return json({ id: 'org-3', name: 'Off-Page Org' });
        if (input.startsWith('/invoices')) return json({ data: [] });
        return json({}, false, 404);
      });
      render(<InvoicesPage lockedOrgId="org-3" />);
      await waitFor(() => expect(screen.getByTestId('invoices-empty')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('invoices-assemble-open'));
      const orgSelect = screen.getByTestId('invoices-assemble-org') as HTMLSelectElement;
      await waitFor(() => expect(orgSelect.value).toBe('org-3'));
      expect(within(orgSelect).getByText('Off-Page Org')).toBeInTheDocument();
    });
  });

  describe('Export billables (M5)', () => {
    it('shows an Export billables button that opens BillablesExportCard in a dialog', async () => {
      wireDefault();
      render(<InvoicesPage />);
      await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('invoices-export-billables-open'));
      expect(await screen.findByTestId('billables-export-card')).toBeInTheDocument();
    });

    it('hides the Export billables button when the page is locked to one org', async () => {
      wireDefault();
      render(<InvoicesPage lockedOrgId="org-1" />);
      await waitFor(() => expect(screen.getByTestId('invoices-table')).toBeInTheDocument());
      expect(screen.queryByTestId('invoices-export-billables-open')).not.toBeInTheDocument();
    });
  });
});
