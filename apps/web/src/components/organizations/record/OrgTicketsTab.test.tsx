import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@/lib/i18n';
import OrgTicketsTab from './OrgTicketsTab';
import type { OrgFetch } from './orgRecordFetch';
import { encodeListFilter } from '@/components/shared/list/listFilterCodec';
import { useOrgStore } from '@/stores/orgStore';
import type { TicketSummary } from '../../tickets/ticketConfig';
import { parseQueueHash } from '../../tickets/ticketsPageHash';
import { useAuthStore } from '@/stores/auth';
import { giveTabsRoom } from '../../../testUtils/tabWidths';

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', () => ({ showToast: toast }));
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

  describe('the actions of a row', () => {
    type Send = (path: string, init?: RequestInit) => Promise<Response>;
    const calls = (f: OrgFetch) => (f as unknown as ReturnType<typeof vi.fn>).mock.calls as [string, RequestInit?][];
    const reads = (f: OrgFetch) => calls(f).filter(([, init]) => !init?.method);
    const sent = (f: OrgFetch) => calls(f).filter(([, init]) => init?.method);
    const row = (n: number, over: Partial<TicketSummary> = {}) => ticket({ id: `t-${n}`, internalNumber: `T-${n}`, subject: `Subject ${n}`, ...over });
    const many = (count: number) => Array.from({ length: count }, (_, i) => row(i + 1));
    /** GET /tickets over `rows` as the server answers it, a page at a time; `rows` changes as the actions do. */
    let rows: TicketSummary[];
    const list: Send = async (path) => {
      const q = new URLSearchParams(path.split('?')[1]);
      const page = Number(q.get('page') ?? 1);
      const closed = (tk: TicketSummary) => tk.status === 'resolved' || tk.status === 'closed';
      const hits = rows.filter((tk) =>
        (q.get('statusGroup') !== 'open' || !closed(tk)) && (q.get('statusGroup') !== 'closed' || closed(tk)) && (!q.get('status') || tk.status === q.get('status')));
      return json({ data: hits.slice((page - 1) * 50, page * 50), pagination: { page, limit: 50, total: hits.length } });
    };
    const accept: Send = async (path, init) => {
      const id = path.split('/')[2]!;
      if (init?.method === 'DELETE') rows = rows.filter((tk) => tk.id !== id);
      else rows = rows.map((tk) => (tk.id === id ? { ...tk, assignedTo: 'me', assigneeName: 'Test Tech' } : tk));
      return json({ data: {} });
    };
    const server = (act_: Send = accept, read: Send = list) =>
      vi.fn((path: string, init?: RequestInit) => (init?.method ? act_(path, init) : read(path))) as unknown as OrgFetch;
    /** A promise that the test answers. */
    const held = () => {
      let answer!: (res: Response) => void;
      const promise = new Promise<Response>((resolve) => { answer = resolve; });
      return { promise, answer: (res: Response) => act(async () => answer(res)) };
    };
    const menu = (n: number) => screen.getByTestId(`ticket-row-menu-t-${n}`);
    const openMenu = async (n: number) => userEvent.click(await screen.findByTestId(`ticket-row-menu-t-${n}`));
    const items = () => screen.getAllByRole('menuitem').map((item) => item.textContent);
    const assign = async (n: number) => {
      await openMenu(n);
      await userEvent.click(screen.getByTestId(`org-ticket-assign-t-${n}`));
    };
    const remove = async (n: number) => {
      await openMenu(n);
      await userEvent.click(screen.getByTestId(`org-ticket-delete-t-${n}`));
      await userEvent.click(await screen.findByTestId('org-ticket-delete-confirm'));
    };
    const at = (tail: string) => window.history.replaceState(null, '', `/organizations/o1#tickets${tail}`);

    beforeEach(() => {
      toast.mockReset();
      rows = many(3);
      useAuthStore.setState({ user: { id: 'me', name: 'Test Tech' } as never });
    });

    it('offers what a row of the Tickets page does, without the organization that the record already is', async () => {
      rows = [row(1, { deviceId: DEVICE, deviceHostname: 'front-desk' })];
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={server()} />);
      await openMenu(1);
      expect(items()).toEqual(['Open ticket', 'Reply', 'Assign to me', 'Resolve', 'Open device front-desk', 'Delete ticket']);
      expect(screen.getByTestId('org-ticket-open-t-1')).toHaveAttribute('href', '/tickets/t-1');
      expect(parseQueueHash(new URL(screen.getByTestId('org-ticket-reply-t-1').getAttribute('href')!, 'http://x').hash).action).toBe('reply');
      expect(parseQueueHash(new URL(screen.getByTestId('org-ticket-resolve-t-1').getAttribute('href')!, 'http://x').hash).action).toBe('resolve');
    });

    it('offers only what the person and the ticket allow', async () => {
      rows = [row(1, { status: 'closed' }), row(2, { status: 'closed', mergedIntoTicketId: 't-1' } as Partial<TicketSummary>)];
      at('&tickets.status=closed&tickets.merged=1');
      const { unmount } = render(<OrgTicketsTab orgId={ORG_ID} orgFetch={server()} />);
      await openMenu(1);
      expect(items()).toEqual(['Open ticket', 'Reply', 'Assign to me', 'Delete ticket']);
      await userEvent.keyboard('{Escape}');
      await openMenu(2);
      expect(items()).toEqual(['Open ticket']);
      unmount();
      refused.add('tickets:write').add('tickets:manage');
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={server()} />);
      await openMenu(1);
      expect(items()).toEqual(['Open ticket']);
    });

    it('has no menu, and says no due date, where the tickets are kept in another system', async () => {
      at('&tickets.sort=due');
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={server()} mode="external" />);
      await screen.findByText('Subject 1');
      expect(screen.queryByTestId('ticket-row-menu-t-1')).toBeNull();
      expect(screen.queryByTestId('ticket-due-t-1')).toBeNull();
      expect(screen.queryByRole('heading')).toBeNull();
    });

    it('assigns through the organization of the record, changes the row in place and reads the list again without a loading state', async () => {
      const again = held();
      const changed = vi.fn();
      let asked = 0;
      const orgFetch = server(accept, (path) => (++asked === 1 ? list(path) : again.promise));
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} onChanged={changed} />);
      await assign(2);
      expect(await within(screen.getByTestId('ticket-row-t-2')).findByText('Test Tech')).toBeInTheDocument();
      expect(sent(orgFetch)).toEqual([['/tickets/t-2/assign', { method: 'POST', body: JSON.stringify({ assigneeId: 'me' }) }]]);
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('T-2') }));
      expect(changed).toHaveBeenCalledTimes(1);
      expect(reads(orgFetch)).toHaveLength(2);
      expect(screen.queryByTestId('tickets-queue-loading')).toBeNull();
      expect(menu(2)).toHaveFocus();
      await again.answer(json({ data: [row(1), row(2, { assignedTo: 'me', assigneeName: 'Test Tech', subject: 'Read again' })], pagination: { total: 2 } }));
      expect(screen.getByText('Read again')).toBeInTheDocument();
      expect(menu(2)).toHaveFocus();
    });

    it('leaves the row as it was when the server refuses the assignment', async () => {
      const orgFetch = server(async () => json({ error: 'No' }, 403));
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await assign(1);
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(within(screen.getByTestId('ticket-row-t-1')).queryByText('Test Tech')).toBeNull();
      expect(reads(orgFetch)).toHaveLength(1);
    });

    it('gives the focus to the next row when the list read again no longer holds the ticket', async () => {
      const orgFetch = server(async (path, init) => {
        const answer = await accept(path, init);
        rows = rows.filter((tk) => tk.id !== 't-2');
        return answer;
      });
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await assign(2);
      await waitFor(() => expect(screen.queryByText('Subject 2')).toBeNull());
      expect(screen.getByTestId('ticket-row-t-3')).toHaveFocus();
    });

    it('asks before it deletes, names the ticket, and the next row takes the focus', async () => {
      const orgFetch = server();
      const changed = vi.fn();
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} onChanged={changed} />);
      await openMenu(2);
      await userEvent.click(screen.getByTestId('org-ticket-delete-t-2'));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('T-2');
      expect(dialog).toHaveTextContent('Subject 2');
      expect(sent(orgFetch)).toHaveLength(0);
      await userEvent.click(screen.getByTestId('org-ticket-delete-confirm'));
      await waitFor(() => expect(screen.queryByTestId('ticket-row-t-2')).toBeNull());
      expect(sent(orgFetch)).toEqual([['/tickets/t-2', { method: 'DELETE' }]]);
      expect(screen.getByTestId('ticket-row-t-3')).toHaveFocus();
      await waitFor(() => expect(reads(orgFetch)).toHaveLength(2));
      expect(changed).toHaveBeenCalledTimes(1);
    });

    it('gives the focus to the heading of the list when the only ticket was deleted', async () => {
      rows = many(1);
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={server()} />);
      await remove(1);
      expect(await screen.findByTestId('tickets-queue-empty')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Tickets' })).toHaveFocus();
    });

    it('goes one page back after the last ticket of the last page was deleted, and never says that there are none', async () => {
      rows = many(51);
      at('&tickets.page=2');
      const before = held();
      const orgFetch = server(accept, (path) => (path.includes('page=1') ? before.promise : list(path)));
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await remove(51);
      await waitFor(() => expect(lastQuery(orgFetch).get('page')).toBe('1'));
      expect(screen.queryByTestId('tickets-queue-empty')).toBeNull();
      await before.answer(await list('/tickets?page=1&statusGroup=open'));
      expect(screen.getByText('Subject 50')).toBeInTheDocument();
      expect(window.location.hash).not.toContain('tickets.page');
      expect(screen.getByRole('heading', { name: 'Tickets' })).toHaveFocus();
    });

    it('reads the list again when it is not known whether the ticket was deleted', async () => {
      const orgFetch = server(async () => json({ error: 'No' }, 409));
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await remove(1);
      await waitFor(() => expect(reads(orgFetch)).toHaveLength(2));
      expect(screen.getByText('Subject 1')).toBeInTheDocument();
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    it('a read from before the deletion does not bring the ticket back, also while a search is typed', async () => {
      const early = held();
      const gone = held();
      let asked = 0;
      const orgFetch = server(() => gone.promise, (path) => (++asked === 2 ? early.promise : list(path)));
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await remove(2);
      await userEvent.selectOptions(screen.getByTestId('ticket-sort'), 'updated');
      await waitFor(() => expect(reads(orgFetch)).toHaveLength(2));
      fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'Sub' } });
      const old = many(3);
      rows = [row(1), row(3)];
      await gone.answer(json({ data: {} }));
      await waitFor(() => expect(screen.queryByText('Subject 2')).toBeNull());
      await early.answer(json({ data: old, pagination: { total: 3 } }));
      expect(screen.queryByText('Subject 2')).toBeNull();
      await waitFor(() => expect(lastQuery(orgFetch).get('search')).toBe('Sub'));
      expect(await screen.findByText('Subject 3')).toBeInTheDocument();
    });

    it('reads what is chosen now, not what was chosen when the action was sent', async () => {
      const gone = held();
      const orgFetch = server(() => gone.promise);
      rows = [...many(2), row(9, { status: 'closed' })];
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await remove(1);
      await userEvent.click(screen.getByTestId('org-tickets-tab-closed'));
      await screen.findByText('Subject 9');
      await gone.answer(json({ data: {} }));
      await waitFor(() => expect(reads(orgFetch)).toHaveLength(3));
      expect(lastQuery(orgFetch).get('statusGroup')).toBe('closed');
      expect(screen.getByText('Subject 9')).toBeInTheDocument();
    });

    it('keeps the rows when the read after an action fails, says that they are not fresh, and reads again on request', async () => {
      let asked = 0;
      const orgFetch = server(accept, async (path) => (++asked === 2 ? json({}, 500) : list(path)));
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await assign(1);
      const retry = await screen.findByTestId('org-tickets-stale-retry');
      expect(screen.getByText('Subject 1')).toBeInTheDocument();
      expect(screen.queryByTestId('org-tickets-error')).toBeNull();
      await userEvent.click(retry);
      await waitFor(() => expect(screen.queryByTestId('org-tickets-stale')).toBeNull());
      expect(reads(orgFetch)).toHaveLength(3);
      await waitFor(() => expect(screen.getByRole('heading', { name: 'Tickets' })).toHaveFocus());
    });

    it('says nothing about fresh rows while a filter holds the list and no row is shown', async () => {
      let asked = 0;
      const orgFetch = server(accept, async (path) => (++asked === 2 ? json({}, 500) : list(path)));
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await assign(1);
      await screen.findByTestId('org-tickets-stale');
      act(() => {
        at('&tickets.filters=nonsense');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      expect(await screen.findByTestId('org-tickets-filter-held')).toBeInTheDocument();
      expect(screen.queryByTestId('org-tickets-stale')).toBeNull();
    });

    it('says that the tickets could not be read, not that they are old, when the rows on screen are of another list', async () => {
      const gone = held();
      const slow = held();
      let asked = 0;
      const orgFetch = server(() => gone.promise, (path) => (++asked === 1 ? list(path) : asked === 2 ? slow.promise : Promise.resolve(json({}, 500))));
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await remove(1);
      await userEvent.click(screen.getByTestId('org-tickets-tab-closed'));
      await gone.answer(json({ data: {} }));
      expect(await screen.findByTestId('org-tickets-error')).toBeInTheDocument();
      expect(screen.queryByTestId('org-tickets-stale')).toBeNull();
    });

    it('gives the focus to the heading when the list may not be read any more', async () => {
      let asked = 0;
      const orgFetch = server(accept, async (path) => (++asked === 2 ? json({}, 403) : list(path)));
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={orgFetch} />);
      await assign(1);
      expect(await screen.findByTestId('org-tickets-forbidden')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Tickets' })).toHaveFocus();
    });

    it('does not offer a deletion again that is on its way', async () => {
      const gone = held();
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={server(() => gone.promise)} />);
      await remove(1);
      await openMenu(1);
      expect(screen.queryByTestId('org-ticket-delete-t-1')).toBeNull();
      expect(screen.getByTestId('org-ticket-open-t-1')).toBeInTheDocument();
    });

    it('nothing of the organization before stays when another one is shown', async () => {
      const gone = held();
      const { rerender } = render(<OrgTicketsTab orgId={ORG_ID} orgFetch={server(() => gone.promise)} />);
      await remove(1);
      const other = held();
      const otherFetch = server(accept, () => other.promise);
      rerender(<OrgTicketsTab orgId={OTHER_ORG_ID} orgFetch={otherFetch} />);
      expect(screen.queryByText('Subject 2')).toBeNull();
      await other.answer(json({ data: [row(8)], pagination: { total: 1 } }));
      await gone.answer(json({ data: {} }));
      expect(screen.getByText('Subject 8')).toBeInTheDocument();
      expect(reads(otherFetch)).toHaveLength(1);
    });

    it('says the due date on each row while the list is sorted by it', async () => {
      rows = [row(1, { dueDate: '2026-03-05T00:00:00.000Z' }), row(2)];
      render(<OrgTicketsTab orgId={ORG_ID} orgFetch={server()} />);
      await screen.findByText('Subject 1');
      expect(screen.queryByTestId('ticket-due-t-1')).toBeNull();
      await userEvent.selectOptions(screen.getByTestId('ticket-sort'), 'due');
      expect(screen.getByTestId('ticket-due-t-1')).toHaveTextContent(/2026/);
      expect(screen.getByTestId('ticket-due-t-2')).toHaveTextContent('No due date');
    });
  });
});
