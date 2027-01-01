import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceTicketsTab from './DeviceTicketsTab';
import { useAuthStore } from '../../stores/auth';
import { parseQueueHash } from './ticketsPageHash';
import { invalidateTicketConfig } from '../../lib/ticketConfigApi';

const fetchWithAuth = vi.fn();
const navigateTo = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo }));
vi.mock('../shared/Toast', () => ({ showToast: toast }));

type Row = Record<string, unknown> & { id: string; status: string };
const ticket = (n: number, over: Record<string, unknown> = {}): Row => ({
  id: `t${n}`, internalNumber: `T-${n}`, subject: `Subject ${n}`, status: 'open', priority: 'normal',
  orgId: 'org-device', assignedTo: null, assigneeName: null, slaBreachedAt: null, firstResponseAt: null,
  createdAt: '2026-02-01T09:00:00.000Z', updatedAt: '2026-02-09T09:00:00.000Z', ...over,
});
const many = (count: number) => Array.from({ length: count }, (_, i) => ticket(i));

let stored: Row[];
const queryOf = (url: unknown) => new URLSearchParams(String(url).split('?')[1]);
const reads = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/tickets?'));
const lastQuery = () => queryOf(reads().at(-1)![0]);
const rowCount = () => screen.queryAllByTestId(/^device-ticket-row-/).length;
const signIn = (...granted: string[]) => useAuthStore.setState({
  user: { id: 'me', name: 'Test Tech', permissions: granted.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never,
});

/** GET /tickets as the server answers it: AND of the parameters, at most 100 rows a page. */
const list = async (url: unknown) => {
  const q = queryOf(url);
  const limit = Number(q.get('limit') ?? 50);
  const page = Number(q.get('page') ?? 1);
  const closed = ['resolved', 'closed'];
  const hits = stored.filter((row) =>
    (!q.get('status') || row.status === q.get('status'))
    && (q.get('statusGroup') !== 'open' || !closed.includes(row.status))
    && (q.get('statusGroup') !== 'closed' || closed.includes(row.status))
    && (!q.get('search') || String(row.subject).includes(q.get('search')!)));
  return Response.json({ data: hits.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: hits.length } });
};
const refuse = (status = 500) => Promise.resolve(Response.json({}, { status }));

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  signIn();
  stored = [];
  fetchWithAuth.mockImplementation((url: string) => (url.startsWith('/tickets?') ? list(url) : refuse(404)));
});

describe('whose tickets the tab reads', () => {
  // #11644: the tab is pinned to one device, so its request must carry the
  // device's own org, not the org switcher's ambient org, which would AND to
  // zero rows for a device in a different org.
  it('pins every tickets request to the device org, not the ambient switcher org', async () => {
    stored = many(130);
    window.location.hash = '#tickets&ticketRows=150';
    render(<DeviceTicketsTab deviceId="dev-1" orgId="org-device" />);
    await waitFor(() => expect(rowCount()).toBe(130));
    expect(reads().length).toBeGreaterThan(1);
    for (const [url, options] of reads()) {
      expect(queryOf(url).get('deviceId')).toBe('dev-1');
      expect(queryOf(url).get('sort')).toBe('newest');
      expect(options).toMatchObject({ orgIdOverride: 'org-device' });
    }
  });

  it('does not pin an org when the device org is unknown', async () => {
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await screen.findByTestId('device-tickets-empty');
    expect(reads()).toHaveLength(1);
    expect(reads()[0]![1]?.orgIdOverride).toBeUndefined();
  });

  it('drops the rows and the late answer of the device before', async () => {
    let late!: (r: Response) => void;
    fetchWithAuth.mockImplementation((url: string) => {
      if (!url.startsWith('/tickets?')) return refuse(404);
      return queryOf(url).get('deviceId') === 'dev-1' ? new Promise<Response>((done) => { late = done; }) : list(url);
    });
    stored = [ticket(2)];
    const { rerender } = render(<DeviceTicketsTab deviceId="dev-1" orgId="org-a" />);
    rerender(<DeviceTicketsTab deviceId="dev-2" orgId="org-b" />);
    await screen.findByText('Subject 2');
    await act(async () => late(Response.json({ data: [ticket(1)], pagination: { total: 1 } })));
    expect(screen.queryByText('Subject 1')).toBeNull();
    expect(screen.getByText('Subject 2')).toBeInTheDocument();
  });
});

describe('a read that is not wanted any more', () => {
  it('is stopped when the device moves to another organization', async () => {
    fetchWithAuth.mockImplementation((url: string) => (url.startsWith('/tickets?') ? new Promise(() => {}) : refuse(404)));
    const { rerender } = render(<DeviceTicketsTab deviceId="dev-1" orgId="org-a" />);
    const { signal } = reads()[0]![1] as { signal: AbortSignal };
    expect(signal.aborted).toBe(false);
    rerender(<DeviceTicketsTab deviceId="dev-1" orgId="org-b" />);
    expect(signal.aborted).toBe(true);
  });
});

describe('what a row shows', () => {
  it('leaves a click with a modifier key on the subject to the browser', async () => {
    stored = [ticket(1)];
    render(<DeviceTicketsTab deviceId="dev-1" />);
    const link = await screen.findByRole('link', { name: 'Subject 1' });
    fireEvent.click(link, { ctrlKey: true });
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(navigateTo.mock.calls).toEqual([['/tickets/t1']]);
  });

  it("uses the partner's own name of a priority", async () => {
    stored = [ticket(1, { priority: 'urgent' })];
    fetchWithAuth.mockImplementation((url: string) => (url.startsWith('/tickets?') ? list(url)
      : url === '/ticket-config' ? Promise.resolve(Response.json({ data: { statuses: [], priorities: { urgent: { label: 'P1' } } } })) : refuse(404)));
    render(<DeviceTicketsTab deviceId="dev-1" />);
    expect(await screen.findByText('P1')).toBeInTheDocument();
    invalidateTicketConfig();
  });

  it('shows the columns of the Tickets list, and its subject is a link to the ticket', async () => {
    stored = [ticket(7, {
      priority: 'urgent', status: 'pending', statusName: 'Waiting on vendor', assignedTo: 'u2', assigneeName: 'Test Owner',
      submitterName: 'Test Requester', slaBreachedAt: '2026-02-08T09:00:00.000Z', unreadReplies: 2, ticketType: 'change',
    })];
    render(<DeviceTicketsTab deviceId="dev-1" />);
    const row = within(await screen.findByTestId('device-ticket-row-t7'));
    expect(screen.getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['Ticket', 'Status', 'Priority', 'Assignee', 'SLA', 'Updated', 'Actions']);
    expect(row.getByText('T-7')).toBeInTheDocument();
    expect(row.getByRole('link', { name: 'Subject 7' })).toHaveAttribute('href', '/tickets/t7');
    expect(row.getByText('Waiting on vendor')).toBeInTheDocument();
    expect(row.getByText('Urgent')).toBeInTheDocument();
    expect(row.getByText('Test Owner')).toBeInTheDocument();
    expect(row.getByText('Test Requester')).toBeInTheDocument();
    expect(row.getByText('Breached')).toBeInTheDocument();
    expect(row.getByRole('img', { name: '2 unread replies' })).toBeInTheDocument();
    expect(row.getByText('2/9/2026')).toBeInTheDocument();
  });

  it('names the status and the priority also when they are the usual ones, and says that nobody has the ticket', async () => {
    stored = [ticket(1)];
    render(<DeviceTicketsTab deviceId="dev-1" />);
    const row = within(await screen.findByTestId('device-ticket-row-t1'));
    expect(row.getByText('Open')).toBeInTheDocument();
    expect(row.getByText('Normal')).toBeInTheDocument();
    expect(row.getByText('Unassigned')).toBeInTheDocument();
  });

  it('opens the ticket on a click beside the link', async () => {
    stored = [ticket(1)];
    render(<DeviceTicketsTab deviceId="dev-1" />);
    fireEvent.click(within(await screen.findByTestId('device-ticket-row-t1')).getByText('Open'));
    expect(navigateTo).toHaveBeenCalledWith('/tickets/t1');
  });
});

describe('how many tickets it shows', () => {
  it('says that older tickets are left out, and shows them on request', async () => {
    stored = many(63);
    render(<DeviceTicketsTab deviceId="dev-1" />);
    expect(await screen.findByText('The newest 50 of 63 tickets are shown.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(rowCount()).toBe(50);
    await waitFor(() => expect(rowCount()).toBe(63));
    expect(screen.queryByText(/The newest/)).toBeNull();
    expect(window.location.hash).toBe('#tickets&ticketRows=100');
  });

  it('keeps the tickets on the page when the older ones cannot be read, says so, and tries again on request', async () => {
    stored = many(63);
    render(<DeviceTicketsTab deviceId="dev-1" />);
    const showMore = await screen.findByRole('button', { name: 'Show more' });
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(() => refuse());
    fireEvent.click(showMore);
    expect(await screen.findByRole('alert')).toHaveTextContent('The older tickets could not be loaded.');
    expect(rowCount()).toBe(50);
    fetchWithAuth.mockImplementation(answer);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(rowCount()).toBe(63));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows what it could read when only a later page of an address fails', async () => {
    stored = many(130);
    window.location.hash = '#tickets&ticketRows=150';
    fetchWithAuth.mockImplementation((url: string) => (url.startsWith('/tickets?') && queryOf(url).get('page') !== '2' ? list(url) : refuse()));
    render(<DeviceTicketsTab deviceId="dev-1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The older tickets could not be loaded.');
    expect(rowCount()).toBe(100);
    expect(screen.getByText('The newest 100 of 130 tickets are shown.')).toBeInTheDocument();
  });
});

describe('tickets that move between the pages while they are read', () => {
  // The first draw does not know the address yet and asks for 50.
  const isFirstPage = (url: unknown) => queryOf(url).get('page') === '1' && queryOf(url).get('limit') === '100';
  /** Runs `change` after each answer for page 1, `times` times. */
  const changeAfterFirstPage = (change: () => void, times: number) => {
    let left = times;
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (!url.startsWith('/tickets?')) return refuse(404);
      const answer = await list(url);
      if (isFirstPage(url) && left-- > 0) change();
      return answer;
    });
  };
  const firstPages = () => reads().filter(([url]) => isFirstPage(url)).length;

  it('reads again when a ticket was deleted meanwhile, so that none is missing', async () => {
    stored = many(130);
    window.location.hash = '#tickets&ticketRows=150';
    changeAfterFirstPage(() => { stored = stored.slice(1); }, 1);
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await waitFor(() => expect(rowCount()).toBe(129));
    expect(screen.getByTestId('device-ticket-row-t100')).toBeInTheDocument();
    expect(screen.queryByTestId('device-ticket-row-t0')).toBeNull();
    expect(firstPages()).toBe(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reads again when a page repeats a ticket and the total stays the same', async () => {
    stored = many(130);
    window.location.hash = '#tickets&ticketRows=150';
    changeAfterFirstPage(() => {}, 0);
    let first = true;
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (!url.startsWith('/tickets?') || queryOf(url).get('page') !== '2' || !first) return answer(url);
      first = false;
      return Response.json({ data: [stored[99], ...stored.slice(101)], pagination: { total: 130 } });
    });
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await waitFor(() => expect(rowCount()).toBe(130));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stops after three reads, shows what there is, says that one may be missing, and tries again on request', async () => {
    stored = many(130);
    window.location.hash = '#tickets&ticketRows=150';
    changeAfterFirstPage(() => { stored = stored.slice(1); }, 3);
    render(<DeviceTicketsTab deviceId="dev-1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Tickets changed while the list was read. It may be incomplete.');
    expect(firstPages()).toBe(3);
    expect(rowCount()).toBeGreaterThan(100);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(rowCount()).toBe(127));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('the filters of the tab', () => {
  it.each([
    ['resolved', 'status', 'resolved'],
    ['group-open', 'statusGroup', 'open'],
    ['group-closed', 'statusGroup', 'closed'],
  ])('asks for %s and keeps it in the address', async (value, param, sent) => {
    stored = [ticket(1), ticket(2, { status: 'resolved' })];
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await waitFor(() => expect(rowCount()).toBe(2));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value } });
    await waitFor(() => expect(rowCount()).toBe(1));
    expect(lastQuery().get(param)).toBe(sent);
    expect(window.location.hash).toBe(`#tickets&ticketStatus=${value}`);
  });

  it('searches once the typing stops, and says how many match', async () => {
    stored = [...many(3), ...Array.from({ length: 60 }, (_, i) => ticket(100 + i, { subject: `Printer ${i}` }))];
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await screen.findByText('Subject 1');
    const box = screen.getByRole('textbox', { name: "Search this device's tickets" });
    for (const typed of ['Pri', 'Print', 'Printer']) fireEvent.change(box, { target: { value: typed } });
    expect(await screen.findByText('The newest 50 of 60 matching tickets are shown.')).toBeInTheDocument();
    expect(reads().map(([url]) => queryOf(url).get('search'))).toEqual([null, 'Printer']);
    expect(window.location.hash).toBe('#tickets&ticketSearch=Printer');
  });

  it('keeps a search in the address when the person leaves the box, or presses Enter, right after typing', async () => {
    stored = [ticket(1), ticket(2)];
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await screen.findByText('Subject 1');
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: 'Subject 2' } });
    fireEvent.blur(box);
    expect(window.location.hash).toBe('#tickets&ticketSearch=Subject%202');
    fireEvent.change(box, { target: { value: 'Subject 1' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(window.location.hash).toBe('#tickets&ticketSearch=Subject%201');
  });

  it('shows the same tickets again after a reload', async () => {
    stored = [ticket(1), ticket(2, { status: 'resolved', subject: 'Disk, full' }), ticket(3, { status: 'resolved' })];
    window.location.hash = '#tickets&ticketStatus=resolved&ticketSearch=Disk%2C%20full';
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await screen.findByText('Disk, full');
    expect(rowCount()).toBe(1);
    expect(screen.getByRole('textbox')).toHaveValue('Disk, full');
    expect(screen.getByLabelText('Status')).toHaveValue('resolved');
  });

  it('follows the address on Back', async () => {
    stored = [ticket(1), ticket(2, { status: 'resolved' })];
    window.location.hash = '#tickets&ticketStatus=resolved&ticketSearch=Subject';
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await waitFor(() => expect(rowCount()).toBe(1));
    act(() => {
      window.history.replaceState(null, '', '#tickets');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(rowCount()).toBe(2));
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('drops the late answer of the filter before', async () => {
    stored = [ticket(1), ticket(2, { status: 'resolved' })];
    let late!: (r: Response) => void;
    fetchWithAuth.mockImplementation((url: string) => {
      if (!url.startsWith('/tickets?')) return refuse(404);
      return queryOf(url).has('status') ? list(url) : new Promise<Response>((done) => { late = done; });
    });
    render(<DeviceTicketsTab deviceId="dev-1" />);
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'resolved' } });
    await screen.findByText('Subject 2');
    await act(async () => late(Response.json({ data: [ticket(1)], pagination: { total: 1 } })));
    expect(screen.queryByText('Subject 1')).toBeNull();
  });

  it('says that nothing matches, and offers all tickets again', async () => {
    stored = [ticket(1)];
    window.location.hash = '#tickets&ticketStatus=closed&ticketSearch=nothing';
    render(<DeviceTicketsTab deviceId="dev-1" />);
    expect(await screen.findByText('No tickets match')).toBeInTheDocument();
    expect(screen.queryByText('No tickets for this device.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await screen.findByText('Subject 1');
    expect(window.location.hash).toBe('#tickets');
  });
});

describe('when the tickets cannot be read', () => {
  it('offers another try', async () => {
    stored = [ticket(1)];
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(() => refuse());
    render(<DeviceTicketsTab deviceId="dev-1" />);
    expect(await screen.findByTestId('device-tickets-error')).toHaveTextContent('Tickets failed to load.');
    fetchWithAuth.mockImplementation(answer);
    fireEvent.click(screen.getByTestId('device-tickets-error-retry'));
    expect(await screen.findByText('Subject 1')).toBeInTheDocument();
  });

  it('offers no other try when the server refuses the person', async () => {
    fetchWithAuth.mockImplementation(() => refuse(403));
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await screen.findByTestId('device-tickets-error');
    expect(screen.queryByTestId('device-tickets-error-retry')).toBeNull();
  });
});

describe('the actions of a row', () => {
  const openMenu = async (id: string) => fireEvent.click(await screen.findByTestId(`device-ticket-menu-${id}`));
  const items = () => screen.getAllByRole('menuitem').map((item) => item.textContent);
  const answerPost = (response: () => Promise<Response>) => {
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method) return response();
      return url.startsWith('/tickets?') ? list(url) : refuse(404);
    });
  };

  it('offers only to open the ticket without a permission to change it', async () => {
    stored = [ticket(1)];
    signIn('tickets:read');
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await openMenu('t1');
    expect(items()).toEqual(['Open ticket']);
  });

  it('assigns the ticket to the person with the request of the Tickets list, for the device org', async () => {
    stored = [ticket(1)];
    signIn('tickets:write');
    answerPost(async () => {
      stored = [ticket(1, { assignedTo: 'me', assigneeName: 'Test Tech' })];
      return Response.json({ data: {} });
    });
    render(<DeviceTicketsTab deviceId="dev-1" orgId="org-device" />);
    await openMenu('t1');
    expect(items()).toEqual(['Open ticket', 'Reply', 'Assign to me', 'Resolve']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Assign to me' }));
    expect(await within(screen.getByTestId('device-ticket-row-t1')).findByText('Test Tech')).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledWith('/tickets/t1/assign', { method: 'POST', body: JSON.stringify({ assigneeId: 'me' }), orgIdOverride: 'org-device' });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('T-1') }));
    await openMenu('t1');
    expect(items()).toEqual(['Open ticket', 'Reply', 'Resolve']);
  });

  it('offers what a row of the Tickets page does: Reply, Resolve and the organization, which open in place', async () => {
    stored = [ticket(1, { orgName: 'Contoso', deviceId: 'dev-1', deviceHostname: 'WS-01' })];
    signIn('tickets:write', 'tickets:manage', 'organizations:read', 'devices:read');
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await openMenu('t1');
    // Not the device: the person is on it.
    expect(items()).toEqual(['Open ticket', 'Reply', 'Assign to me', 'Resolve', 'Open organization Contoso', 'Delete ticket']);
    const href = (name: string) => screen.getByRole('menuitem', { name }).getAttribute('href');
    expect(href('Open ticket')).toBe('/tickets/t1');
    expect(href('Reply')).toBe('/tickets/t1#do=reply');
    expect(href('Resolve')).toBe('/tickets/t1#do=resolve');
    expect(href('Open organization Contoso')).toBe('/organizations/org-device');
    // The ticket page reads exactly these.
    expect(parseQueueHash('do=reply').action).toBe('reply');
    expect(parseQueueHash('do=resolve').action).toBe('resolve');
  });

  it('offers no Resolve for a closed ticket, and only to read a merged one', async () => {
    stored = [ticket(1, { status: 'closed' }), ticket(2, { mergedIntoTicketId: 't9' })];
    signIn('tickets:write', 'tickets:manage');
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await openMenu('t1');
    expect(items()).toEqual(['Open ticket', 'Reply', 'Assign to me', 'Delete ticket']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await openMenu('t2');
    expect(items()).toEqual(['Open ticket']);
  });

  it('leaves the assignee as it was when the server refuses', async () => {
    stored = [ticket(1)];
    signIn('tickets:write');
    answerPost(() => refuse(409));
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await openMenu('t1');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Assign to me' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(within(screen.getByTestId('device-ticket-row-t1')).getByText('Unassigned')).toBeInTheDocument();
  });

  it('keeps the rows when the read after an action fails, says that they are not fresh, and reads again on request', async () => {
    stored = many(63);
    const answer = fetchWithAuth.getMockImplementation()!;
    signIn('tickets:write');
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await openMenu('t1');
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) => (init?.method ? Promise.resolve(Response.json({ data: {} })) : refuse()));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Assign to me' }));
    expect(await within(screen.getByTestId('device-ticket-row-t1')).findByText('Test Tech')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('The list could not be refreshed.');
    expect(rowCount()).toBe(50);
    fetchWithAuth.mockImplementation(answer);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(rowCount()).toBe(50);
  });

  it('says so too when every ticket of the device is on screen', async () => {
    stored = many(2);
    signIn('tickets:write');
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await openMenu('t1');
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) => (init?.method ? Promise.resolve(Response.json({ data: {} })) : refuse()));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Assign to me' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The list could not be refreshed.');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(rowCount()).toBe(2);
  });

  const assignOpens = async (id: string) => {
    await openMenu(id);
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) => (init?.method ? Promise.resolve(Response.json({ data: { status: 'open', statusId: 's1' } })) : refuse()));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Assign to me' }));
  };

  it('shows the status that the server gave a new ticket with its assignee, also when the list cannot be read again', async () => {
    stored = [ticket(1, { status: 'new', statusName: 'Inbox', statusColor: '#123456' })];
    signIn('tickets:write');
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await assignOpens('t1');
    const row = within(screen.getByTestId('device-ticket-row-t1'));
    expect(await row.findByText('Test Tech')).toBeInTheDocument();
    expect(row.getByTestId('ticket-status-chip-t1')).toHaveTextContent(/^Open$/);
  });

  it('keeps the own name of a status that the assignment did not change', async () => {
    stored = [ticket(1, { statusName: 'Working on it' })];
    signIn('tickets:write');
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await assignOpens('t1');
    expect(await within(screen.getByTestId('device-ticket-row-t1')).findByText('Test Tech')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-status-chip-t1')).toHaveTextContent('Working on it');
  });

  it('takes a ticket off the list when its new status is not the one chosen, and the next row takes the focus', async () => {
    stored = [ticket(1, { status: 'new' }), ticket(2, { status: 'new' })];
    window.location.hash = '#tickets&ticketStatus=new';
    signIn('tickets:write');
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await assignOpens('t1');
    await waitFor(() => expect(screen.queryByTestId('device-ticket-row-t1')).toBeNull());
    expect(screen.getByRole('link', { name: 'Subject 2' })).toHaveFocus();
  });

  it('keeps a ticket that was opened by its assignment under "All open"', async () => {
    stored = [ticket(1, { status: 'new' })];
    window.location.hash = '#tickets&ticketStatus=group-open';
    signIn('tickets:write');
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await assignOpens('t1');
    expect(await screen.findByText('Test Tech')).toBeInTheDocument();
  });

  it('asks before it deletes, names the ticket, and takes it off the list', async () => {
    stored = [ticket(1), ticket(2)];
    signIn('tickets:manage');
    answerPost(async () => {
      stored = [ticket(2)];
      return Response.json({ data: {} });
    });
    render(<DeviceTicketsTab deviceId="dev-1" orgId="org-device" />);
    await openMenu('t1');
    expect(items()).toEqual(['Open ticket', 'Delete ticket']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete ticket' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Delete ticket T-1?');
    expect(dialog).toHaveTextContent('Subject 1');
    expect(fetchWithAuth.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByTestId('device-ticket-delete-confirm'));
    await waitFor(() => expect(screen.queryByTestId('device-ticket-row-t1')).toBeNull());
    expect(fetchWithAuth).toHaveBeenCalledWith('/tickets/t1', { method: 'DELETE', orgIdOverride: 'org-device' });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.getByRole('link', { name: 'Subject 2' })).toHaveFocus();
  });

  it('keeps the ticket, and the tickets of the filter chosen meanwhile, when the server refuses to delete', async () => {
    stored = [ticket(1), ticket(2, { status: 'resolved' })];
    signIn('tickets:manage');
    let answerDelete!: (r: Response) => void;
    answerPost(() => new Promise((done) => { answerDelete = done; }));
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await openMenu('t1');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete ticket' }));
    fireEvent.click(await screen.findByTestId('device-ticket-delete-confirm'));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'resolved' } });
    await waitFor(() => expect(rowCount()).toBe(1));
    await act(async () => answerDelete(Response.json({ error: 'No' }, { status: 409 })));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(lastQuery().get('status')).toBe('resolved');
    expect(screen.getByText('Subject 2')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: '' } });
    expect(await screen.findByText('Subject 1')).toBeInTheDocument();
  });

  it('counts only the tickets of the filter chosen meanwhile when a ticket of another one is deleted', async () => {
    stored = [ticket(0), ...Array.from({ length: 51 }, (_, i) => ticket(i + 1, { status: 'resolved' }))];
    signIn('tickets:manage');
    let answerDelete!: (r: Response) => void;
    answerPost(() => new Promise((done) => { answerDelete = done; }));
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await openMenu('t0');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete ticket' }));
    fireEvent.click(await screen.findByTestId('device-ticket-delete-confirm'));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'resolved' } });
    await screen.findByText('The newest 50 of 51 matching tickets are shown.');
    const before = reads().length;
    fetchWithAuth.mockImplementation(() => refuse());
    await act(async () => answerDelete(Response.json({ success: true })));
    await waitFor(() => expect(reads().length).toBeGreaterThan(before));
    expect(screen.getByText('The newest 50 of 51 matching tickets are shown.')).toBeInTheDocument();
  });

  it('offers no change of a merged ticket', async () => {
    stored = [ticket(1, { mergedIntoTicketId: 't9' })];
    signIn('tickets:write', 'tickets:manage');
    render(<DeviceTicketsTab deviceId="dev-1" />);
    await openMenu('t1');
    expect(items()).toEqual(['Open ticket']);
  });
});
