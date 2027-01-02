import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import TicketsPage from './TicketsPage';
import { fetchWithAuth } from '../../stores/auth';
import type { TicketSummary } from './ticketConfig';
import { showToast } from '../shared/Toast';

// What a row of the queue offers without opening the ticket, and that the
// archive shows a ticket as the queue does.

vi.mock('../../stores/ticketSessionStore', async () => {
  const { create } = await import('zustand');
  return { useTicketSessionStore: create(() => ({ repliesRead: null, carried: null, pageTicketId: null })) };
});
const auth = vi.hoisted(() => ({ permissions: [] as Array<{ resource: string; action: string }> | undefined, scope: 'partner' }));
vi.mock('../../stores/auth', () => {
  const state = () => ({ user: { id: 'user-1', name: 'Todd', permissions: auth.permissions } });
  return {
    fetchAndApplyPreferences: vi.fn(async () => {}),
    fetchWithAuth: vi.fn(),
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state()) : state()), { getState: state }),
  };
});
vi.mock('../../lib/ticketConfigApi', async (orig) => ({ ...(await orig<object>()), fetchTicketConfig: vi.fn().mockResolvedValue(null) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: auth.scope, orgId: null, partnerId: 'p-1' });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved', claims: claims() }), loginPathWithNext: () => '/login' };
});
type Workbench = { ticketId: string; resolveRequestToken?: number; composeRequest?: { mode: string; token: number }; onReady?: (id: string) => void };
let workbench: Workbench | null = null;
vi.mock('./TicketWorkbench', () => ({ default: (p: Workbench) => { workbench = p; return <div data-testid="ticket-workbench-mock">{p.ticketId}</div>; } }));
vi.mock('./InboundReviewQueue', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) => ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const ticket = (n: number, over: Partial<TicketSummary> = {}): TicketSummary => ({
  id: `tk-${n}`, internalNumber: `T-${n}`, subject: `Ticket ${n}`, status: 'open', priority: 'normal', source: 'portal',
  orgId: 'org-1', orgName: 'Contoso', deviceId: 'dev-1', deviceHostname: 'WS-01', assignedTo: null, assigneeName: null, categoryId: null,
  dueDate: null, slaBreachedAt: null, firstResponseAt: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...over,
});
let rows: TicketSummary[];
const WRITE = { resource: 'tickets', action: 'write' };
const MANAGE = { resource: 'tickets', action: 'manage' };
const RECORDS = [{ resource: 'organizations', action: 'read' }, { resource: 'devices', action: 'read' }];
const calls = (method: string) => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === method).map(([u]) => String(u));

beforeEach(() => {
  vi.clearAllMocks();
  workbench = null;
  window.localStorage.clear();
  history.pushState(null, '', '/tickets');
  auth.permissions = [WRITE, MANAGE, ...RECORDS];
  auth.scope = 'partner';
  rows = [ticket(1), ticket(2)];
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if ((init as RequestInit | undefined)?.method === 'DELETE') { rows = rows.filter((r) => !url.endsWith(r.id)); return json({ data: {} }); }
    if (url === '/tickets/stats') return json({ data: { open: 2, unassigned: 0, mine: 0, breached: 0 } });
    if (url.startsWith('/tickets?')) return json({ data: rows, pagination: { total: rows.length } });
    if (url.endsWith('/assign')) return json({ data: {} });
    if (url === '/ticket-categories' || url === '/users') return json({ data: [] });
    return json({ error: 'x' }, 404);
  });
});

async function openMenu(id = 'tk-1') {
  render(<TicketsPage />);
  fireEvent.click(await screen.findByTestId(`ticket-row-menu-${id}`));
  return screen.getByRole('menu');
}
const names = (menu: HTMLElement) => within(menu).getAllByRole('menuitem').map((i) => i.textContent);
const pick = (menu: HTMLElement, name: string) => fireEvent.click(within(menu).getByRole('menuitem', { name }));

describe('the row menu', () => {
  it('names its ticket and holds what can be done with it', async () => {
    const menu = await openMenu();
    expect(screen.getByTestId('ticket-row-menu-tk-1')).toHaveAccessibleName(/T-1/);
    expect(names(menu)).toEqual(['Open ticket', 'Reply', 'Assign to me', 'Resolve', 'Open organization Contoso', 'Open device WS-01', 'Delete ticket']);
  });

  it('opens the organization and the device of the row', async () => {
    const menu = await openMenu();
    expect(within(menu).getByRole('menuitem', { name: 'Open organization Contoso' })).toHaveAttribute('href', '/organizations/org-1');
    expect(within(menu).getByRole('menuitem', { name: 'Open device WS-01' })).toHaveAttribute('href', '/devices/dev-1');
  });

  it('offers only what the person and the ticket allow', async () => {
    auth.permissions = [{ resource: 'tickets', action: 'read' }];
    expect(names(await openMenu())).toEqual(['Open ticket']);
  });

  it('does not link to an organization record for a sign-in of one organization, which cannot open it', async () => {
    auth.permissions = RECORDS;
    auth.scope = 'organization';
    expect(names(await openMenu())).toEqual(['Open ticket', 'Open device WS-01']);
  });

  it('keeps the queue shortcuts away while it is open', async () => {
    const menu = await openMenu();
    fireEvent.keyDown(within(menu).getAllByRole('menuitem')[0]!, { key: 'r' });
    expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull();
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('leaves a ticket that was opened while it was being deleted', async () => {
    const base = fetchMock.getMockImplementation()!;
    let answer = () => {};
    const held = new Promise<void>((resolve) => { answer = resolve; });
    fetchMock.mockImplementation(async (input, init) => { if ((init as RequestInit | undefined)?.method === 'DELETE') await held; return base(input, init); });
    pick(await openMenu(), 'Delete ticket');
    fireEvent.click(screen.getByTestId('tickets-row-delete-confirm'));
    fireEvent.click(screen.getByTestId('ticket-row-menu-tk-1'));
    expect(names(screen.getByRole('menu'))).not.toContain('Delete ticket');
    pick(screen.getByRole('menu'), 'Open ticket');
    expect(await screen.findByTestId('ticket-workbench-mock')).toHaveTextContent('tk-1');
    await act(async () => { answer(); });
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull());
  });

  it.each([
    ['somebody else deleted it before', 404, { error: 'Ticket not found' }, 'error', /Ticket not found/],
    ['the answer is lost', 502, null, 'warning', 'No answer came back, so it is not known whether the ticket was deleted. The list is loaded again.'],
  ])('reads the list again when %s', async (_why, status, body, type, message) => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if ((init as RequestInit | undefined)?.method !== 'DELETE') return base(input, init);
      rows = [ticket(2)];
      return json(body, status);
    });
    pick(await openMenu(), 'Delete ticket');
    fireEvent.click(screen.getByTestId('tickets-row-delete-confirm'));
    await waitFor(() => expect(screen.queryByTestId('ticket-row-tk-1')).toBeNull());
    expect(screen.getByTestId('ticket-row-tk-2')).toBeInTheDocument();
    expect(calls('DELETE')).toEqual(['/tickets/tk-1']);
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast)).toEqual([
      expect.objectContaining({ type, message: typeof message === 'string' ? message : expect.stringMatching(message) }),
    ]);
  });

  it('gives the focus to the heading once the last row is deleted', async () => {
    rows = [ticket(1)];
    pick(await openMenu(), 'Delete ticket');
    fireEvent.click(screen.getByTestId('tickets-row-delete-confirm'));
    await waitFor(() => expect(screen.getByTestId('tickets-heading')).toHaveFocus());
  });

  it('does not offer to take a ticket that is already mine, or to resolve a closed one', async () => {
    auth.permissions = [WRITE, ...RECORDS];
    rows = [ticket(1, { assignedTo: 'user-1', status: 'closed', deviceId: null, deviceHostname: null })];
    expect(names(await openMenu())).toEqual(['Open ticket', 'Reply', 'Open organization Contoso']);
  });

  it('a merged ticket is read-only', async () => {
    rows = [ticket(1, { mergedIntoTicketId: 'tk-9', deviceId: null })];
    expect(names(await openMenu())).toEqual(['Open ticket', 'Open organization Contoso']);
  });

  it('assigns the row to me and says so, and does not open the ticket', async () => {
    pick(await openMenu('tk-2'), 'Assign to me');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Ticket T-2 assigned to you' }));
    expect(calls('POST')).toEqual(['/tickets/tk-2/assign']);
    expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull();
  });

  it('shows the status that the server gave a new ticket with its assignee, before the list is read again', async () => {
    rows = [ticket(1), ticket(2, { status: 'new' })];
    const menu = await openMenu('tk-2');
    expect(screen.getByTestId('ticket-status-chip-tk-2')).toHaveTextContent('New');
    fetchMock.mockImplementation(async (input) => (String(input).endsWith('/assign') ? json({ data: { status: 'open' } }) : new Promise<Response>(() => {})));
    pick(menu, 'Assign to me');
    // "Open" is the usual status, which the queue does not name.
    await waitFor(() => expect(screen.queryByTestId('ticket-status-chip-tk-2')).toBeNull());
    expect(screen.getByTestId('ticket-row-tk-2')).toBeInTheDocument();
  });

  it('Reply opens the ticket with the reply under the cursor; Resolve opens its question', async () => {
    pick(await openMenu('tk-2'), 'Reply');
    expect(await screen.findByTestId('ticket-workbench-mock')).toHaveTextContent('tk-2');
    act(() => workbench!.onReady!('tk-2'));
    expect(workbench!.composeRequest).toMatchObject({ mode: 'reply', token: 1 });
    act(() => { fireEvent.click(screen.getByTestId('ticket-focus-back')); });
    // The board is in the page all along: it can be used once Back has arrived.
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull());
    fireEvent.click(await screen.findByTestId('ticket-row-menu-tk-1'));
    pick(screen.getByRole('menu'), 'Resolve');
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-1'));
    act(() => workbench!.onReady!('tk-1'));
    expect(workbench!.resolveRequestToken).toBe(1);
  });

  it('asks with the number and the subject before it deletes, and deletes that ticket once', async () => {
    pick(await openMenu(), 'Delete ticket');
    const dialog = screen.getByTestId('tickets-row-delete-dialog');
    expect(dialog).toHaveTextContent('Delete ticket T-1?');
    expect(dialog).toHaveTextContent('Ticket 1');
    expect(calls('DELETE')).toEqual([]);
    const confirm = screen.getByTestId('tickets-row-delete-confirm');
    // Both land before the dialog can close.
    act(() => {
      confirm.click();
      expect(confirm).toBeInTheDocument();
      confirm.click();
    });
    await waitFor(() => expect(screen.queryByTestId('ticket-row-tk-1')).toBeNull());
    expect(calls('DELETE')).toEqual(['/tickets/tk-1']);
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Ticket deleted' });
    expect(screen.getByTestId('ticket-row-tk-2')).toHaveFocus();
  });

  it('costs one tab stop beside the active row only', async () => {
    render(<TicketsPage />);
    expect(await screen.findByTestId('ticket-row-menu-tk-1')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('ticket-row-menu-tk-2')).toHaveAttribute('tabindex', '-1');
  });
});

describe('a link that asks for an action on the ticket (the row menus of other pages)', () => {
  const ID = '33333333-3333-4333-8333-333333333333';
  const open = (address: string) => {
    history.pushState(null, '', address);
    return render(<TicketsPage routeTicketId={address.startsWith('/tickets/') ? ID : undefined} />);
  };

  it('do=reply puts the reply under the cursor once the ticket is there, and leaves the address', async () => {
    rows = [ticket(1, { id: ID })];
    open(`/tickets/${ID}#do=reply`);
    expect(await screen.findByTestId('ticket-workbench-mock')).toHaveTextContent(ID);
    expect(workbench!.composeRequest).toMatchObject({ token: 0 });
    act(() => workbench!.onReady!(ID));
    expect(workbench!.composeRequest).toMatchObject({ mode: 'reply', token: 1 });
    // A reload, or a copied address, does not ask again.
    expect(window.location.pathname + window.location.hash).toBe(`/tickets/${ID}`);
  });

  it('do=resolve opens the question of Resolve, also for a ticket named by its number', async () => {
    open('/tickets#T-2&do=resolve');
    expect(await screen.findByTestId('ticket-workbench-mock')).toHaveTextContent('tk-2');
    act(() => workbench!.onReady!('tk-2'));
    expect(workbench!.resolveRequestToken).toBe(1);
    expect(window.location.hash).toBe('#T-2');
  });

  it('waits until it is known what the person may do', async () => {
    auth.permissions = undefined;
    const view = open('/tickets#T-2&do=reply');
    await screen.findByTestId('ticket-workbench-mock');
    act(() => workbench!.onReady!('tk-2'));
    expect(workbench!.composeRequest).toMatchObject({ token: 0 });
    auth.permissions = [WRITE];
    view.rerender(<TicketsPage />);
    await waitFor(() => expect(workbench!.composeRequest).toMatchObject({ mode: 'reply', token: 1 }));
  });

  it('works for the ticket that is open already', async () => {
    open('/tickets#T-2');
    await screen.findByTestId('ticket-workbench-mock');
    act(() => workbench!.onReady!('tk-2'));
    act(() => { window.location.hash = '#T-2&do=reply'; });
    await waitFor(() => expect(workbench!.composeRequest).toMatchObject({ mode: 'reply', token: 1 }));
  });

  it('waits for a ticket that is shown again after another one', async () => {
    open('/tickets#T-1');
    await screen.findByTestId('ticket-workbench-mock');
    act(() => workbench!.onReady!('tk-1'));
    act(() => { window.location.hash = '#T-2'; });
    await waitFor(() => expect(workbench!.ticketId).toBe('tk-2'));
    // T-2 never loaded; T-1 is loading again.
    act(() => { window.location.hash = '#T-1&do=resolve'; });
    await waitFor(() => expect(window.location.hash).toBe('#T-1'));
    expect(workbench!.resolveRequestToken).toBe(0);
    act(() => workbench!.onReady!('tk-1'));
    expect(workbench!.resolveRequestToken).toBe(1);
  });

  it('without a ticket it asks for nothing, also not of the ticket opened next', async () => {
    open('/tickets#do=resolve');
    fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
    await screen.findByTestId('ticket-workbench-mock');
    act(() => workbench!.onReady!('tk-1'));
    expect(workbench!.resolveRequestToken).toBe(0);
    expect(window.location.hash).toBe('#T-1');
  });
});

describe('the due date in a row', () => {
  beforeEach(() => { rows = [ticket(1, { dueDate: '2026-07-04T00:00:00.000Z' }), ticket(2)]; });

  it('is there while the tickets are sorted by it, and says when there is none', async () => {
    history.pushState(null, '', '/tickets#sort=due');
    render(<TicketsPage />);
    expect(await screen.findByTestId('ticket-due-tk-1')).toHaveTextContent(/^Due .*4.*2026|^Due .*2026.*4/);
    expect(screen.getByTestId('ticket-due-tk-2')).toHaveTextContent('No due date');
  });

  it('goes with another sort', async () => {
    history.pushState(null, '', '/tickets#sort=due');
    render(<TicketsPage />);
    await screen.findByTestId('ticket-due-tk-1');
    fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'newest' } });
    await waitFor(() => expect(screen.queryByTestId('ticket-due-tk-1')).toBeNull());
  });

  it('is there in the archive too', async () => {
    history.pushState(null, '', '/tickets#queue=archived&sort=due');
    render(<TicketsPage />);
    expect(await screen.findByTestId('ticket-due-tk-1')).toHaveTextContent('2026');
  });
});

it('the search box says that it looks at the number and the subject', async () => {
  render(<TicketsPage />);
  const box = await screen.findByTestId('tickets-search-input');
  expect(box).toHaveAttribute('placeholder', 'Search by number or subject');
  expect(box).toHaveAccessibleName('Search by number or subject');
});

describe('the archive', () => {
  it('shows a ticket as the queue does: requester, device and only the marks that are not the default', async () => {
    rows = [ticket(1, { priority: 'urgent', submitterName: 'Dana', deletedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() })];
    history.pushState(null, '', '/tickets#queue=archived');
    render(<TicketsPage />);
    const row = await screen.findByTestId('ticket-archived-row-tk-1');
    expect(within(row).getByTestId('ticket-row-meta-tk-1')).toHaveTextContent('Contoso·Dana·WS-01');
    expect(within(row).getByTestId('ticket-priority-chip-tk-1')).toHaveTextContent('Urgent');
    expect(within(row).queryByTestId('ticket-status-chip-tk-1')).toBeNull();
    expect(row).toHaveTextContent('deleted 3 days ago');
  });
});
