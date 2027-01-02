import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import QuotesPage from './QuotesPage';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { confirmLeave } from '../../../lib/unsavedWork';
import { CREATE_INTENT_STORAGE_KEY, requestCreate } from '../../../lib/keyboard/createIntent';

vi.mock('../../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
const showToast = vi.fn();
vi.mock('../../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload), blob: vi.fn() }) as unknown as Response;

const ORGS = [{ id: 'org-1', name: 'Acme Corp' }];
const QUOTES = [
  {
    id: 'q-1', quoteNumber: 'Q-0001', partnerId: 'p-1', orgId: 'org-1', siteId: null, status: 'draft',
    currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '0.00', taxRate: null, taxTotal: '0.00',
    total: '150.00', oneTimeTotal: '100.00', monthlyRecurringTotal: '50.00', annualRecurringTotal: '0.00',
    billToName: null, introNotes: null, terms: null, termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null, convertedAt: null,
    convertedInvoiceId: null, sentAt: null, viewedAt: null, createdBy: null,
    createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
];

describe('QuotesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('opens the create dialog when it arrives with a "c then q" create intent', async () => {
    sessionStorage.clear();
    requestCreate('quote');
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ data: [] });
      return json({}, false, 404);
    });
    render(<QuotesPage />);
    expect(await screen.findByTestId('quotes-create-dialog')).toBeInTheDocument();
    expect(sessionStorage.getItem(CREATE_INTENT_STORAGE_KEY)).toBeNull();
  });

  it('an org-record embed ignores the create intent', async () => {
    sessionStorage.clear();
    requestCreate('quote');
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ data: [] });
      return json({}, false, 404);
    });
    render(<QuotesPage lockedOrgId="org-1" />);
    await waitFor(() => expect(screen.getByTestId('quotes-empty')).toBeInTheDocument());
    expect(screen.queryByTestId('quotes-create-dialog')).toBeNull();
    sessionStorage.clear();
  });

  it('renders the empty state without crashing', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ data: [] });
      return json({}, false, 404);
    });
    render(<QuotesPage />);
    await waitFor(() => expect(screen.getByTestId('quotes-empty')).toBeInTheDocument());
    expect(screen.getByText('No quotes yet')).toBeInTheDocument();
  });

  it('shows the filtered-empty state (not the teaching empty) when an active filter returns nothing', async () => {
    // The page seeds its filter from the URL hash on mount.
    window.location.hash = '#status=declined';
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ data: [] });
      return json({}, false, 404);
    });
    render(<QuotesPage />);

    await screen.findByText('No quotes match');
    expect(screen.getByTestId('quotes-state-clear-filters')).toBeInTheDocument();
    // The first-run teaching empty must NOT be shown — that reads as data loss.
    expect(screen.queryByTestId('quotes-empty')).not.toBeInTheDocument();
  });

  it('Clear filters resets the hash with no bare-# residue', async () => {
    window.location.hash = '#status=declined';
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ data: [] });
      return json({}, false, 404);
    });
    render(<QuotesPage />);

    fireEvent.click(await screen.findByTestId('quotes-state-clear-filters'));
    expect(window.location.href).not.toContain('#');
    // With no active filter left, the teaching empty returns.
    await waitFor(() => expect(screen.getByTestId('quotes-empty')).toBeInTheDocument());
  });

  it('renders quote rows with status badge and currency total', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ data: QUOTES });
      return json({}, false, 404);
    });
    render(<QuotesPage />);
    await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());

    const row = screen.getByTestId('quotes-table-row-q-1');
    expect(within(row).getByText('Q-0001')).toBeInTheDocument();
    expect(within(row).getByRole('link', { name: 'Acme Corp' })).toHaveAttribute('href', '/organizations/org-1');
    expect(screen.getByTestId('quotes-heading')).toHaveTextContent('Quotes');
    expect(within(row).getByText('$150.00')).toBeInTheDocument();
    expect(within(screen.getByTestId('quotes-table')).getByTestId('quotes-status-q-1')).toHaveTextContent('Draft');
  });

  it('formats the bulk-send zero-total warning in the quote currency', async () => {
    const zeroEuroQuote = {
      ...QUOTES[0],
      currencyCode: 'EUR',
      total: '0.00',
      oneTimeTotal: '0.00',
      monthlyRecurringTotal: '0.00',
    };
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ data: [zeroEuroQuote] });
      return json({}, false, 404);
    });
    render(<QuotesPage />);
    await screen.findByTestId('quotes-table');

    fireEvent.click(screen.getByTestId('quotes-table-select-q-1'));
    fireEvent.click(await screen.findByTestId('quotes-bulk-action-send'));

    const review = await screen.findByTestId('quotes-bulk-send-review');
    expect(within(review).getByText('€0.00')).toHaveAttribute(
      'title',
      expect.stringContaining('€0.00'),
    );
  });

  it('exposes a focusable link to the quote detail so keyboard users can open it', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ data: QUOTES });
      return json({}, false, 404);
    });
    render(<QuotesPage />);
    await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());

    const link = within(screen.getByTestId('quotes-table')).getByTestId('quotes-row-link-q-1');
    expect(link.tagName).toBe('A');
    expect(link).toHaveAttribute('href', '/billing/quotes/q-1');
    expect(link).toHaveTextContent('Q-0001');
    // A native anchor is focusable; it must never be removed from the tab order.
    expect(link.getAttribute('tabindex')).not.toBe('-1');
  });

  it('an unnumbered draft row has a link that says what it is, without a second DRAFT chip', async () => {
    const draft = { ...QUOTES[0], id: 'q-draft', quoteNumber: null };
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ data: [draft] });
      return json({}, false, 404);
    });
    render(<QuotesPage />);
    await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());

    const link = within(screen.getByTestId('quotes-table')).getByTestId('quotes-row-link-q-draft');
    // The Status column already carries the Draft pill, so the Number column shows
    // plain words rather than a second "DRAFT" chip. They are the one link to the
    // record: a dash would be too small to hit.
    expect(link).toHaveTextContent(/^Draft quote$/);
    expect(within(link).queryByText('Draft')).not.toBeInTheDocument();
    expect(link).toHaveAccessibleName('Draft quote');
    // The Status column still communicates draft state.
    expect(within(screen.getByTestId('quotes-table')).getByTestId('quotes-status-q-draft')).toHaveTextContent('Draft');
  });

  it('forgets a title typed in the create dialog once it is cancelled', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ data: QUOTES });
      return json({}, false, 404);
    });
    render(<QuotesPage />);
    await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('quotes-create-open'));
    fireEvent.change(await screen.findByTestId('quotes-create-title'), { target: { value: 'Office move' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    fireEvent.click(screen.getByTestId('quotes-create-open'));
    expect(await screen.findByTestId('quotes-create-title')).toHaveValue('');
  });

  it('asks before what was chosen in the create dialog is lost, stays while it creates, and lets the new quote open', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1' });
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    let create!: (answer: Response) => void;
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Promise<Response>((resolve) => { create = resolve; });
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/orgs/sites')) return json({ data: [{ id: 'site-1', name: 'Head office' }] });
      if (input.startsWith('/quotes')) return json({ data: QUOTES });
      return json({}, false, 404);
    });
    try {
      render(<QuotesPage />);
      await screen.findByTestId('quotes-table');
      const panel = () => screen.getByTestId('quotes-create-dialog').closest('[role="dialog"]')!;
      const leave = [
        () => fireEvent.keyDown(panel(), { key: 'Escape' }),
        () => fireEvent.click(panel().parentElement!),
        () => fireEvent.click(within(panel() as HTMLElement).getByRole('button', { name: 'Cancel' })),
      ];
      // The organization it opens with was chosen by nobody: no question.
      for (const go of leave) {
        fireEvent.click(screen.getByTestId('quotes-create-open'));
        expect(screen.getByTestId('quotes-create-org')).toHaveValue('org-1');
        expect(confirmLeave()).toBe(true);
        go();
        expect(screen.queryByTestId('quotes-create-dialog')).toBeNull();
      }
      fireEvent.click(screen.getByTestId('quotes-create-open'));
      await screen.findByRole('option', { name: 'Head office' });
      fireEvent.change(screen.getByTestId('quotes-create-site'), { target: { value: 'site-1' } });
      for (const go of leave) {
        go();
        fireEvent.keyDown(screen.getByTestId('settings-discard-dialog'), { key: 'Escape' });
        await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
        expect(screen.getByTestId('quotes-create-site')).toHaveValue('site-1');
      }
      expect(confirmLeave()).toBe(false);
      expect(ask).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByTestId('quotes-create-submit'));
      for (const go of leave) go();
      expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
      expect(screen.getByTestId('quotes-create-dialog')).toBeInTheDocument();
      // `navigateTo` asks `confirmLeave`: the quote is created, nothing is left to lose.
      const free: boolean[] = [];
      navigateTo.mockImplementation(() => { free.push(confirmLeave()); });
      await act(async () => { create(json({ data: { id: 'q-new' } })); });
      await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/q-new'));
      expect(free).toEqual([true]);
    } finally {
      navigateTo.mockReset();
      ask.mockRestore();
      useOrgStore.setState({ currentOrgId: null });
    }
  });

  // Hover reveals nothing on a touch screen, and a narrow window scrolls the last column away.
  it('shows Duplicate at rest and keeps it in view beside a scrolled table', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ data: QUOTES });
      return json({}, false, 404);
    });
    render(<QuotesPage />);
    const duplicate = within(await screen.findByTestId('quotes-table')).getByTestId('quotes-duplicate-q-1');
    expect(duplicate).not.toHaveClass('opacity-0');
    expect(duplicate).toHaveClass('pointer-coarse:h-11');
    expect(duplicate.closest('td')).toHaveClass('sticky', 'right-0');
  });

  it('the row Duplicate action clones the quote and lands in the new draft', async () => {
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input === '/quotes/q-1/clone') return json({ data: { id: 'q-new' } });
      if (input.startsWith('/quotes')) return json({ data: QUOTES });
      void init;
      return json({}, false, 404);
    });
    render(<QuotesPage />);
    await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());

    fireEvent.click(within(screen.getByTestId('quotes-table')).getByTestId('quotes-duplicate-q-1'));

    // The whole point of duplicating is to edit the new draft immediately.
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/q-new'));
    const cloneCall = fetchMock.mock.calls.find((c) => String(c[0]) === '/quotes/q-1/clone');
    expect(cloneCall).toBeTruthy();
    expect((cloneCall![1] as RequestInit).method).toBe('POST');
  });

  it.each([
    ['the organization was switched', () => { act(() => { useOrgStore.setState({ currentOrgId: 'org-2' }); }); }],
    ['the organization was switched there and back', () => {
      act(() => { useOrgStore.setState({ currentOrgId: 'org-2' }); });
      act(() => { useOrgStore.setState({ currentOrgId: null }); });
    }],
    ['the page was left', (unmount: () => void) => unmount()],
  ])('Duplicate answered after %s: says so and does not go to the new draft', async (_what, leave) => {
    useOrgStore.setState({ currentOrgId: null });
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input === '/quotes/q-1/clone') return new Promise<Response>((r) => { answer = r; });
      if (input.startsWith('/quotes')) return json({ data: QUOTES });
      return json({}, false, 404);
    });
    const { unmount } = render(<QuotesPage />);
    fireEvent.click(within(await screen.findByTestId('quotes-table')).getByTestId('quotes-duplicate-q-1'));
    await waitFor(() => expect(answer).toBeDefined());
    leave(unmount);
    await act(async () => {
      answer(json({ data: { id: 'q-new' } }));
      await new Promise((r) => { setTimeout(r, 20); });
    });
    expect(navigateTo).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Draft quote created' }));
    useOrgStore.setState({ currentOrgId: null });
  });

  it('create dialog with a "start from" source makes confirm CLONE the source, not create blank', async () => {
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/orgs/sites')) return json({ data: [] });
      if (input === '/quotes/q-1/clone') return json({ data: { id: 'q-cloned' } });
      if (input === '/quotes' && init?.method === 'POST') return json({ data: { id: 'q-created' } });
      if (input.startsWith('/quotes')) return json({ data: QUOTES });
      return json({}, false, 404);
    });
    render(<QuotesPage />);
    await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('quotes-create-open'));
    fireEvent.change(await screen.findByTestId('quotes-create-org'), { target: { value: 'org-1' } });
    fireEvent.click(screen.getByTestId('quotes-create-source-trigger'));
    fireEvent.click(await screen.findByTestId('quotes-create-source-option-q-1'));
    fireEvent.click(screen.getByTestId('quotes-create-submit'));

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/q-cloned'));
    const cloneCall = fetchMock.mock.calls.find((c) => String(c[0]) === '/quotes/q-1/clone');
    expect(cloneCall).toBeTruthy();
    expect((cloneCall![1] as RequestInit).method).toBe('POST');
    // Retargeted to the chosen org; blank title omitted (fall back to source).
    expect(JSON.parse((cloneCall![1] as RequestInit).body as string)).toEqual({ orgId: 'org-1' });
    // The blank-create endpoint must NOT have been hit.
    expect(fetchMock.mock.calls.some(
      (c) => String(c[0]) === '/quotes' && (c[1] as RequestInit | undefined)?.method === 'POST',
    )).toBe(false);
  });

  it('create dialog without a source calls createQuote (no clone)', async () => {
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/orgs/sites')) return json({ data: [] });
      if (input === '/quotes' && init?.method === 'POST') return json({ data: { id: 'q-created' } });
      if (input.startsWith('/quotes')) return json({ data: QUOTES });
      return json({}, false, 404);
    });
    render(<QuotesPage />);
    await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('quotes-create-open'));
    fireEvent.change(await screen.findByTestId('quotes-create-org'), { target: { value: 'org-1' } });
    fireEvent.click(screen.getByTestId('quotes-create-submit'));

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/q-created'));
    const createCall = fetchMock.mock.calls.find(
      (c) => String(c[0]) === '/quotes' && (c[1] as RequestInit | undefined)?.method === 'POST',
    );
    expect(createCall).toBeTruthy();
    // No hardcoded currencyCode (#3200): the create omits it so the server
    // defaults the new quote to the partner's currency, not always 'USD'.
    expect(JSON.parse((createCall![1] as RequestInit).body as string)).toEqual({ orgId: 'org-1' });
    // No clone endpoint involved in a blank create.
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/clone'))).toBe(false);
  });

  it('renders the access-denied state (not the retryable error) on a 403', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
      if (input.startsWith('/quotes')) return json({ error: 'forbidden' }, false, 403);
      return json({}, false, 404);
    });
    render(<QuotesPage />);

    await waitFor(() => expect(screen.getByTestId('access-denied')).toBeInTheDocument());
    expect(screen.getByText('Access denied')).toBeInTheDocument();
    expect(screen.getByText("You don't have permission to view quotes.")).toBeInTheDocument();
    // The generic data-load-failure UI must NOT appear for a 403.
    expect(screen.queryByTestId('quotes-error')).not.toBeInTheDocument();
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
      fetchMock.mockImplementation(async (input: string) => {
        if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
        if (input.startsWith('/quotes')) return json({ data: QUOTES });
        return json({}, false, 404);
      });
      render(<QuotesPage lockedOrgId="org-1" />);
      await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());
      const listCall = fetchMock.mock.calls.find(([url]) => String(url).startsWith('/quotes?'));
      expect(String(listCall?.[0])).toContain('orgId=org-1');
    });

    it('hides the organization column', async () => {
      fetchMock.mockImplementation(async (input: string) => {
        if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
        if (input.startsWith('/quotes')) return json({ data: QUOTES });
        return json({}, false, 404);
      });
      render(<QuotesPage lockedOrgId="org-1" />);
      await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());
      expect(screen.queryByText('Organization')).not.toBeInTheDocument();
    });

    it('pre-fills the create-quote dialog with the locked org, not the store org, and disables the picker', async () => {
      fetchMock.mockImplementation(async (input: string) => {
        if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
        if (input.startsWith('/quotes')) return json({ data: QUOTES });
        return json({}, false, 404);
      });
      render(<QuotesPage lockedOrgId="org-1" />);
      await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('quotes-create-open'));
      const orgSelect = screen.getByTestId('quotes-create-org') as HTMLSelectElement;
      expect(orgSelect.value).toBe('org-1');
      expect(orgSelect).toBeDisabled();
    });

    it('keeps its filter beside the tab of the host page', async () => {
      fetchMock.mockImplementation(async (input: string) => {
        if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
        if (input.startsWith('/quotes')) return json({ data: QUOTES });
        return json({}, false, 404);
      });
      window.location.hash = '#billing';
      render(<QuotesPage lockedOrgId="org-1" />);
      await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('quotes-filter-quick-draft'));
      expect(window.location.hash).toMatch(/^#billing&quotes\.filters=[\w-]+$/);
    });

    it('demotes the page title to an h2 instead of duplicating the host page\'s own h1', async () => {
      fetchMock.mockImplementation(async (input: string) => {
        if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
        if (input.startsWith('/quotes')) return json({ data: QUOTES });
        return json({}, false, 404);
      });
      render(<QuotesPage lockedOrgId="org-1" />);
      await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());
      expect(screen.queryByRole('heading', { level: 1, name: 'Quotes' })).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 2, name: 'Quotes' })).toBeInTheDocument();
    });

    it('takes the name from the record: it reads no organizations, and the create dialog names the one', async () => {
      fetchMock.mockImplementation(async (input: string) => {
        if (input.startsWith('/orgs/organizations')) return json({ data: ORGS });
        if (input.startsWith('/quotes')) return json({ data: QUOTES });
        return json({}, false, 404);
      });
      render(<QuotesPage lockedOrgId="org-1" lockedOrgName="Name of the record" />);
      await waitFor(() => expect(screen.getByTestId('quotes-table')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('quotes-create-open'));
      const orgSelect = screen.getByTestId('quotes-create-org') as HTMLSelectElement;
      expect(orgSelect.value).toBe('org-1');
      expect(within(orgSelect).getByText('Name of the record')).toBeInTheDocument();
      expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/orgs/organizations'))).toEqual([]);
    });

    // The org list is a single, server-default-sized page — a partner with
    // more orgs than that page holds can lock to one outside it (#5110 review).
    it('fetches the locked org directly and shows it in the create dialog when it falls outside the default org-list page', async () => {
      fetchMock.mockImplementation(async (input: string) => {
        // Deliberately excludes 'org-3' — the locked org — from the paginated list.
        if (input.startsWith('/orgs/organizations?')) return json({ data: ORGS });
        if (input === '/orgs/organizations/org-3') return json({ id: 'org-3', name: 'Off-Page Org' });
        if (input.startsWith('/quotes')) return json({ data: [] });
        return json({}, false, 404);
      });
      render(<QuotesPage lockedOrgId="org-3" />);
      await waitFor(() => expect(screen.getByTestId('quotes-empty')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('quotes-create-open'));
      const orgSelect = screen.getByTestId('quotes-create-org') as HTMLSelectElement;
      await waitFor(() => expect(orgSelect.value).toBe('org-3'));
      expect(within(orgSelect).getByText('Off-Page Org')).toBeInTheDocument();
    });
  });
});
