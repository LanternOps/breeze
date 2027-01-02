import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@/lib/i18n';
import OrgTicketsTab from './OrgTicketsTab';
import type { OrgFetch } from './orgRecordFetch';
import { encodeListFilter } from '@/components/shared/list/listFilterCodec';
import { useOrgStore } from '@/stores/orgStore';
import type { TicketSummary } from '../../tickets/ticketConfig';
import { giveTabsRoom } from '../../../testUtils/tabWidths';

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
const refused = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !refused.has(`${r}:${a}`) }) }));

// Ticket config is fetched via the ambient module cache, not orgFetch (see
// OrgTicketsTab's docblock) — stub it so no real fetchWithAuth call happens.
vi.mock('@/lib/ticketConfigApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ticketConfigApi')>();
  return { ...actual, fetchTicketConfig: vi.fn().mockResolvedValue(null) };
});

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth }));

const CATEGORY = '33333333-2222-4333-8444-555566667777';
const PERSON = '44444444-2222-4333-8444-555566667777';
const DEVICE = '55555555-2222-4333-8444-555566667777';
const ORG_ID = 'org-record-1';
const OTHER_ORG_ID = 'org-record-2';

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function ticket(overrides: Partial<TicketSummary> = {}): TicketSummary {
  return {
    id: 't-1',
    internalNumber: 'T-1',
    subject: 'Printer is down',
    status: 'open',
    priority: 'normal',
    source: 'manual',
    orgId: ORG_ID,
    orgName: 'Acme',
    deviceId: null,
    deviceHostname: null,
    assignedTo: null,
    assigneeName: null,
    categoryId: null,
    dueDate: null,
    slaBreachedAt: null,
    firstResponseAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** The query of the newest request. */
const lastQuery = (orgFetch: OrgFetch) =>
  new URLSearchParams(String((orgFetch as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]).split('?')[1]);

giveTabsRoom();

describe('OrgTicketsTab', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/organizations/o1#tickets');
    useOrgStore.setState({ currentOrgId: ORG_ID } as never);
    refused.clear();
    fetchWithAuth.mockReset();
    fetchWithAuth.mockImplementation(async (path: string) =>
      path === '/ticket-categories' ? json({ data: [{ id: CATEGORY, name: 'Hardware' }] }) : path === '/users' ? json({ data: [{ id: PERSON, name: 'Tess Tech', email: 't@example.com' }] }) : json({}, 404));
  });

  describe('filters', () => {
    const serve = () => vi.fn(async () => json({ data: [ticket()], pagination: { total: 1 } })) as unknown as OrgFetch;
    const eq = (field: string, value: unknown) => ({ field, operator: 'equals' as const, value: value as string });
    const at = (tail: string, ...conditions: ReturnType<typeof eq>[]) => {
      const filters = encodeListFilter({ operator: 'AND', conditions });
      window.history.replaceState(null, '', `/organizations/o1#tickets&tickets.filters=${encodeURIComponent(filters!)}${tail}`);
    };
    const calls = (f: OrgFetch) => (f as unknown as ReturnType<typeof vi.fn>).mock.calls;

    it('asks the server for the priority, category and assignee the address names, in one request', async () => {
      at('&tickets.status=closed', eq('priority', 'urgent'), eq('category', CATEGORY), eq('assignee', PERSON));
      const orgFetch = serve();
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await screen.findByText('Printer is down');
      expect(calls(orgFetch)).toHaveLength(1);
      const query = lastQuery(orgFetch);
      expect(Object.fromEntries(query)).toMatchObject({ statusGroup: 'closed', priority: 'urgent', categoryId: CATEGORY, assignee: PERSON, page: '1' });
      expect(await screen.findByText(/Hardware/)).toBeInTheDocument();
      expect(await screen.findByText(/Tess Tech/)).toBeInTheDocument();
    });

    it('a filter chosen here goes to the address, asks from the first page, and stands after a reload', async () => {
      window.history.replaceState(null, '', '/organizations/o1#tickets&tickets.page=2');
      const orgFetch = vi.fn(async () => json({ data: [ticket()], pagination: { total: 137 } })) as unknown as OrgFetch;
      const { unmount } = render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await screen.findByText('Printer is down');
      await userEvent.click(screen.getByTestId('tickets-filter-bar-quick-unreadReplies'));
      await waitFor(() => expect(lastQuery(orgFetch).get('unreadReplies')).toBe('true'));
      expect(lastQuery(orgFetch).get('page')).toBe('1');
      expect(window.location.hash).toMatch(/^#tickets&/);
      unmount();
      const again = serve();
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={again} />);
      await screen.findByText('Printer is down');
      expect(calls(again)).toHaveLength(1);
      expect(lastQuery(again).get('unreadReplies')).toBe('true');
    });

    it('under All every status can be asked for', async () => {
      at('&tickets.status=all', eq('status', 'resolved'));
      const orgFetch = serve();
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await screen.findByText('Printer is down');
      expect(lastQuery(orgFetch).get('status')).toBe('resolved');
      expect(lastQuery(orgFetch).get('statusGroup')).toBeNull();
      expect(lastQuery(orgFetch).get('deleted')).toBeNull();
    });

    it('a status the chosen tab does not list holds the list and can be taken away', async () => {
      at('', eq('status', 'resolved'), eq('priority', 'high'));
      const orgFetch = serve();
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      const remove = await screen.findByTestId('tickets-status-held-remove');
      expect(calls(orgFetch)).toHaveLength(0);
      await userEvent.click(remove);
      await screen.findByText('Printer is down');
      expect(lastQuery(orgFetch).get('status')).toBeNull();
      expect(lastQuery(orgFetch).get('priority')).toBe('high');
    });

    it('a filter that cannot be read shows no tickets until it is cleared', async () => {
      window.history.replaceState(null, '', '/organizations/o1#tickets&tickets.filters=nonsense');
      const orgFetch = serve();
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await userEvent.click(await screen.findByTestId('org-tickets-filter-held-clear'));
      await screen.findByText('Printer is down');
      expect(calls(orgFetch)).toHaveLength(1);
    });

    it('sorts, shows merged tickets, and keeps both in the address', async () => {
      const orgFetch = serve();
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await screen.findByText('Printer is down');
      // The order each tab has by itself is the one the select shows.
      expect(screen.getByTestId('ticket-sort')).toHaveValue('triage');
      await userEvent.click(screen.getByTestId('org-tickets-tab-closed'));
      expect(screen.getByTestId('ticket-sort')).toHaveValue('newest');
      await waitFor(() => expect(lastQuery(orgFetch).get('sort')).toBe('newest'));
      await userEvent.selectOptions(screen.getByTestId('ticket-sort'), 'updated');
      await waitFor(() => expect(lastQuery(orgFetch).get('sort')).toBe('updated'));
      await userEvent.click(screen.getByTestId('ticket-list-show-merged'));
      await waitFor(() => expect(lastQuery(orgFetch).get('showMerged')).toBe('true'));
      expect(window.location.hash).toContain('tickets.sort=updated');
      expect(window.location.hash).toContain('tickets.merged=1');
    });

    describe.each([['this organization', ORG_ID], ['another organization', OTHER_ORG_ID], ['every organization', null]])('devices, with %s chosen at the top', (_what, chosen) => {
      const option = { id: DEVICE, hostname: 'front-desk', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null };
      const deviceReads = () => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/devices/options?')).map((url) => new URLSearchParams(url.split('?')[1]));
      beforeEach(() => {
        useOrgStore.setState({ currentOrgId: chosen } as never);
        const others = fetchWithAuth.getMockImplementation()!;
        fetchWithAuth.mockImplementation(async (path: string) => {
          if (!path.startsWith('/devices/options?')) return others(path);
          const ours = new URLSearchParams(path.split('?')[1]).get('orgId') === ORG_ID;
          const data = ours ? [option] : [{ ...option, id: PERSON, hostname: 'somebody-elses' }];
          return json({ data, page: { hasMore: false, nextCursor: null, total: 1, limit: 50 } });
        });
      });

      it('offers the devices of the record', async () => {
        const orgFetch = serve();
        render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
        await screen.findByText('Printer is down');
        await userEvent.click(screen.getByTestId('tickets-filter-bar-add'));
        await userEvent.click(await screen.findByTestId('tickets-filter-bar-field-device'));
        expect(await screen.findByText('front-desk')).toBeInTheDocument();
        expect(screen.queryByText('somebody-elses')).toBeNull();
        for (const read of deviceReads()) expect(read.get('orgId')).toBe(ORG_ID);
      });

      it('names the device a link brought, and asks for its tickets', async () => {
        at('', eq('device', DEVICE));
        const orgFetch = serve();
        render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
        await screen.findByText('Printer is down');
        expect(lastQuery(orgFetch).get('deviceId')).toBe(DEVICE);
        await waitFor(() => expect(screen.getByTestId('tickets-filter-bar-active')).toHaveTextContent('front-desk'));
        await userEvent.click(screen.getByTestId('tickets-filter-bar-chip-device'));
        await waitFor(() => expect(deviceReads().some((read) => read.get('limit') === '50')).toBe(true));
        for (const read of deviceReads()) expect(read.get('orgId')).toBe(ORG_ID);
      });
    });

    it('without users:read the users are not asked for and no assignee is offered', async () => {
      refused.add('users:read');
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={serve()} />);
      await screen.findByText('Printer is down');
      await userEvent.click(screen.getByTestId('tickets-filter-bar-add'));
      expect(await screen.findByTestId('tickets-filter-bar-field-category')).toBeInTheDocument();
      expect(screen.queryByTestId('tickets-filter-bar-field-assignee')).toBeNull();
      expect(fetchWithAuth.mock.calls.map(([url]) => url)).not.toContain('/users');
    });

    it('under Closed the triage order is asked for as the order of the server, without a name', async () => {
      window.history.replaceState(null, '', '/organizations/o1#tickets&tickets.status=closed&tickets.sort=triage');
      const orgFetch = serve();
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await screen.findByText('Printer is down');
      expect(screen.getByTestId('ticket-sort')).toHaveValue('triage');
      expect(lastQuery(orgFetch).get('statusGroup')).toBe('closed');
      expect(lastQuery(orgFetch).get('sort')).toBeNull();
    });
  });

  describe('more tickets than one page', () => {
    const paged = () =>
      vi.fn(async (path: string) => {
        const page = new URLSearchParams(path.split('?')[1]).get('page') ?? '1';
        return json({ data: [ticket({ id: `t-${page}`, subject: `Ticket of page ${page}` })], pagination: { page: Number(page), limit: 50, total: 137 } });
      }) as unknown as OrgFetch;

    it('every page can be opened, and a reload opens the same one', async () => {
      const orgFetch = paged();
      const { unmount } = render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await screen.findByText('Ticket of page 1');
      expect(screen.getByTestId('org-tickets-pager-range')).toHaveTextContent('137');
      await userEvent.click(screen.getByTestId('org-tickets-pager-page-3'));
      await screen.findByText('Ticket of page 3');
      unmount();
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={paged()} />);
      expect(await screen.findByText('Ticket of page 3')).toBeTruthy();
    });

    it('another status or search starts at the first page', async () => {
      window.history.replaceState(null, '', '/organizations/o1#tickets&tickets.page=3');
      const orgFetch = paged();
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await screen.findByText('Ticket of page 3');
      await userEvent.click(screen.getByTestId('org-tickets-tab-all'));
      await screen.findByText('Ticket of page 1');
      expect(window.location.hash).toBe('#tickets&tickets.status=all');
    });

    it('a page past the end goes to the last one, not to "no tickets"', async () => {
      window.history.replaceState(null, '', '/organizations/o1#tickets&tickets.page=9');
      const orgFetch = vi.fn(async (path: string) =>
        json(path.includes('page=9') ? { data: [], pagination: { total: 60 } } : { data: [ticket()], pagination: { total: 60 } }),
      ) as unknown as OrgFetch;
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await screen.findByText('Printer is down');
      expect(lastQuery(orgFetch).get('page')).toBe('2');
    });
  });

  it('the search asks the server, stays in the address, and is there after a reload with the status', async () => {
    const orgFetch = vi.fn(async () => json({ data: [ticket()], pagination: { total: 1 } })) as unknown as OrgFetch;
    const { unmount } = render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await screen.findByText('Printer is down');
    await userEvent.click(screen.getByTestId('org-tickets-tab-closed'));
    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'printer' } });
    fireEvent.keyDown(screen.getByTestId('tickets-search-input'), { key: 'Enter' });
    await waitFor(() => expect(lastQuery(orgFetch).get('search')).toBe('printer'));
    expect(lastQuery(orgFetch).get('statusGroup')).toBe('closed');
    unmount();

    const again = vi.fn(async () => json({ data: [ticket()], pagination: { total: 1 } })) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={again} />);
    await screen.findByText('Printer is down');
    expect(screen.getByTestId('tickets-search-input')).toHaveValue('printer');
    expect(screen.getByTestId('org-tickets-tab-closed')).toHaveAttribute('aria-selected', 'true');
    // Read once, with both: not first without them.
    expect((again as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    expect(lastQuery(again).get('search')).toBe('printer');
  });

  it('keeps a space the person typed, and offers Clear when nothing matches', async () => {
    const orgFetch = vi.fn(async (path: string) =>
      json(path.includes('search=') ? { data: [], pagination: { total: 0 } } : { data: [ticket()], pagination: { total: 1 } }),
    ) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await screen.findByText('Printer is down');
    const box = screen.getByTestId('tickets-search-input');
    fireEvent.change(box, { target: { value: 'printer ' } });
    await waitFor(() => expect(lastQuery(orgFetch).get('search')).toBe('printer'));
    expect(box).toHaveValue('printer ');
    await userEvent.click(await screen.findByTestId('tickets-filters-clear'));
    expect(await screen.findByText('Printer is down')).toBeTruthy();
    expect(box).toHaveValue('');
  });

  it('a new search and Clear each ask once, for the first page of what they show', async () => {
    window.history.replaceState(null, '', '/organizations/o1#tickets&tickets.page=2&tickets.q=printer');
    const orgFetch = vi.fn(async () => json({ data: [ticket()], pagination: { total: 137 } })) as unknown as OrgFetch;
    const count = () => (orgFetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await screen.findByText('Printer is down');
    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'printer on fire' } });
    await waitFor(() => expect(lastQuery(orgFetch).get('search')).toBe('printer on fire'));
    expect(lastQuery(orgFetch).get('page')).toBe('1');
    expect(count()).toBe(2);
    await userEvent.click(screen.getByTestId('tickets-filter-bar-quick-unreadReplies'));
    await waitFor(() => expect(count()).toBe(3));
    await userEvent.click(screen.getByTestId('tickets-filter-bar-clear'));
    await waitFor(() => expect(lastQuery(orgFetch).get('unreadReplies')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('tickets-search-input')).toHaveValue(''));
    await waitFor(() => expect(lastQuery(orgFetch).get('search')).toBeNull());
    expect(count()).toBe(4);
  });

  it('never asks for more than the 200 characters the server takes, typed or from the address', async () => {
    window.history.replaceState(null, '', `/organizations/o1#tickets&tickets.q=${'a'.repeat(250)}`);
    const orgFetch = vi.fn(async () => json({ data: [ticket()], pagination: { total: 1 } })) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await screen.findByText('Printer is down');
    expect(lastQuery(orgFetch).get('search')).toBe('a'.repeat(200));
    const box = screen.getByTestId('tickets-search-input');
    // What stands in the box is what was searched.
    expect(box).toHaveValue('a'.repeat(200));
    fireEvent.change(box, { target: { value: 'b'.repeat(230) } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(lastQuery(orgFetch).get('search')).toBe('b'.repeat(200)));
  });

  it('requests the record org, not the ambient one — the URL orgFetch is called with', async () => {
    const orgFetch = vi.fn(async () => json({ data: [ticket()] })) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await waitFor(() => expect(screen.getByText('Printer is down')).toBeTruthy());
    // makeOrgFetch(orgId) is the production wiring; here we assert the tab
    // calls through the SAME orgFetch it was given (never a bare fetchWithAuth),
    // which is what carries the pin — see OrganizationRecordPage's orgFetch prop.
    const calls = (orgFetch as unknown as ReturnType<typeof vi.fn>).mock.calls as [string][];
    expect(calls.some(([path]) => path.startsWith('/tickets?'))).toBe(true);
    // Never silently reaches for a different org's id.
    expect(calls.every(([path]) => !path.includes(OTHER_ORG_ID))).toBe(true);
  });

  it('shows the empty state when the org has no tickets in the selected status group', async () => {
    const orgFetch = vi.fn(async () => json({ data: [] })) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await waitFor(() => expect(screen.getByTestId('tickets-queue-empty')).toBeTruthy());
  });

  it('shows a retryable error, not the empty state, when the load fails', async () => {
    const orgFetch = vi.fn(async () => json({}, 500)) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await waitFor(() => expect(screen.getByTestId('org-tickets-error')).toBeTruthy());
    expect(screen.queryByTestId('tickets-queue-empty')).toBeNull();
  });

  it('shows a non-retryable forbidden state on a 403 — never the generic failure message', async () => {
    const orgFetch = vi.fn(async () => json({ error: 'forbidden' }, 403)) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await waitFor(() => expect(screen.getByTestId('org-tickets-forbidden')).toBeTruthy());
    expect(screen.queryByTestId('org-tickets-error')).toBeNull();
    // A 403 can never succeed on retry, so no retry button is offered.
    expect(screen.queryByRole('button', { name: /retry|try again/i })).toBeNull();
  });

  it('drops a rejection from an already-superseded request instead of clobbering the newer result', async () => {
    // The FIRST call (fired by the initial mount) rejects, but only after the
    // SECOND call (fired by clicking "closed") has already resolved — proving
    // the stale rejection is dropped by useLatest rather than overwriting the
    // fresh, successful state with an error.
    let call = 0;
    const orgFetch = vi.fn((path: string) => {
      call += 1;
      if (call === 1) {
        return new Promise<Response>((_resolve, reject) => {
          setTimeout(() => reject(new Error('stale network failure')), 20);
        });
      }
      return Promise.resolve(json({ data: [ticket({ id: 't-2', subject: 'Closed ticket' })] }));
    }) as unknown as OrgFetch;

    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await userEvent.click(screen.getByTestId('org-tickets-tab-closed'));
    await screen.findByText('Closed ticket');
    // Give the first (stale) call's delayed rejection a chance to land.
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.queryByTestId('org-tickets-error')).toBeNull();
    expect(screen.getByText('Closed ticket')).toBeTruthy();
  });

  it('re-fetches the selected status group when the tab changes', async () => {
    const orgFetch = vi.fn(async () => json({ data: [] })) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await waitFor(() => expect(orgFetch).toHaveBeenCalled());
    await userEvent.click(screen.getByTestId('org-tickets-tab-closed'));
    await waitFor(() =>
      expect((orgFetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some((call) => String(call[0]).includes('statusGroup=closed'))).toBe(true),
    );
  });

  it('links New ticket to the create form pre-scoped to this org via #orgId=', async () => {
    const orgFetch = vi.fn(async () => json({ data: [] })) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    const link = await screen.findByTestId('org-tickets-new');
    expect(link.getAttribute('href')).toBe(`/tickets/new#orgId=${ORG_ID}`);
  });

  it.each([
    ['external', false],
    ['off', false],
    ['native', true],
  ] as const)('service management %s: offers New ticket: %s', async (mode, offered) => {
    const orgFetch = vi.fn(async () => json({ data: [ticket()] })) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} mode={mode} />);
    await screen.findByText('Printer is down');
    expect(screen.queryByTestId('org-tickets-new') !== null).toBe(offered);
  });

  it('navigates to the full ticket page on select', async () => {
    const orgFetch = vi.fn(async () => json({ data: [ticket()] })) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    const row = await screen.findByText('Printer is down');
    await userEvent.click(row);
    expect(navigateTo).toHaveBeenCalledWith('/tickets/t-1');
  });

  it('hides the redundant per-row org name — the record page already names this one org', async () => {
    const orgFetch = vi.fn(async () => json({ data: [ticket({ orgName: 'Acme Dental' })] })) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    await screen.findByText('Printer is down');
    expect(screen.queryByText('Acme Dental')).toBeNull();
  });

  it('moves between the statuses with the keyboard, and the list carries the name of its tab', async () => {
    const orgFetch = vi.fn(async () => json({ data: [] })) as unknown as OrgFetch;
    render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
    const tabOf = (id: string) => screen.getByTestId(`org-tickets-tab-${id}`);
    expect(screen.getByRole('tablist', { name: 'Status' })).toBeInTheDocument();
    expect(tabOf('open')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: 'Open' })).toBeInTheDocument();
    fireEvent.keyDown(tabOf('open'), { key: 'End' });
    expect(tabOf('closed')).toHaveFocus();
    await waitFor(() => expect(screen.getByRole('tabpanel', { name: 'Closed' })).toBeInTheDocument());
    await waitFor(() => expect(lastQuery(orgFetch).get('statusGroup')).toBe('closed'));
    expect(window.location.hash).toContain('tickets.status=closed');
    fireEvent.keyDown(tabOf('closed'), { key: 'ArrowRight' });
    await waitFor(() => expect(tabOf('open')).toHaveAttribute('aria-selected', 'true'));
    expect(tabOf('open')).toHaveFocus();
  });
});
