import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { chooseBulk } from './ticketBulkTestHelpers';
import type { BulkField } from './ticketBulkChange';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import TicketsPage from './TicketsPage';
import { fetchWithAuth } from '../../stores/auth';
import type { TicketSummary } from './ticketConfig';
import { quick, removeChip } from './ticketFilterBarTestHelpers';
import { resetTypingCadence } from '@/lib/keyboard/bareKeyGuard';

vi.mock('../../stores/ticketSessionStore', async () => {
  const { create } = await import('zustand');
  return { useTicketSessionStore: create(() => ({ repliesRead: null })) };
});
const user = { id: 'user-1', permissions: [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }, { resource: 'tickets', action: 'manage' }] };
vi.mock('../../stores/auth', () => ({
  fetchAndApplyPreferences: vi.fn(async () => {}),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel({ user }) : { user }), { getState: () => ({ user }) }),
}));
vi.mock('../../lib/ticketConfigApi', async (orig) => ({ ...(await orig<object>()), fetchTicketConfig: vi.fn().mockResolvedValue(null) }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/authScope', () => {
  const claims = { scope: 'partner', orgId: null, partnerId: 'p-1' };
  return { getJwtClaims: () => claims, useJwtClaims: () => ({ status: 'resolved', claims }), loginPathWithNext: () => '/login' };
});
type Workbench = { ticketId: string; onChanged?: () => void; onTicketPatched?: (id: string, patch: Partial<TicketSummary>) => void };
const unmounted = vi.fn();
let workbench: Workbench | null = null;
vi.mock('./TicketWorkbench', () => ({
  default: (props: Workbench) => {
    workbench = props;
    useEffect(() => () => unmounted(props.ticketId), [props.ticketId]);
    return <div data-testid="ticket-workbench-mock">{props.ticketId}</div>;
  },
}));
vi.mock('./InboundReviewQueue', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;

/** `n` counts from 1 over the whole list. */
const ticket = (n: number, over: Partial<TicketSummary> = {}): TicketSummary => ({
  id: `tk-${n}`, internalNumber: `T-${n}`, subject: `Ticket ${n}`, status: 'open', priority: 'normal', source: 'portal',
  orgId: 'org-1', orgName: 'Contoso', deviceId: null, deviceHostname: null, assignedTo: null, assigneeName: null, categoryId: null,
  dueDate: null, slaBreachedAt: null, firstResponseAt: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...over,
});

let total: number;
let rowOf: (n: number) => TicketSummary;
let bulk: () => Promise<Response>;
/** Set to hold a list answer back until the test lets it go. */
let gate: ((url: string) => Promise<void> | undefined) | null;

const listUrls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/tickets?'));
const lastParams = () => new URLSearchParams(listUrls().at(-1)!.split('?')[1]);
const bulkBodies = () => fetchMock.mock.calls.filter(([u]) => u === '/tickets/bulk').map(([, o]) => JSON.parse(String(o!.body)));
const listed = (n: number) => screen.findByTestId(`ticket-select-tk-${n}`);
/** The people are read on their own; the bar lists them once they are there. */
const peopleRead = async () => {
  fireEvent.change(screen.getByTestId('tickets-bulk-field'), { target: { value: 'assignee' } });
  await screen.findByRole('option', { name: 'Dana' });
};

beforeEach(() => {
  vi.clearAllMocks();
  resetTypingCadence();
  history.replaceState(null, '', '/tickets');
  total = 250;
  rowOf = (n) => ticket(n);
  gate = null;
  workbench = null;
  bulk = async () => json({ data: { updated: 1, skipped: 0, failed: 0, total: 1 } });
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/tickets/bulk') return bulk();
    if (url === '/tickets/stats') return json({ data: { open: 3, unassigned: 1, mine: 0, breached: 1 } });
    if (url.startsWith('/tickets?')) {
      const p = new URLSearchParams(url.split('?')[1]);
      const [page, limit, count] = [Number(p.get('page') ?? 1), Number(p.get('limit') ?? 50), total];
      const from = (page - 1) * limit;
      const data = Array.from({ length: Math.max(0, Math.min(limit, count - from)) }, (_, i) => rowOf(from + i + 1));
      await gate?.(url);
      return json({ data, pagination: { page, limit, total: count } });
    }
    if (url === '/users') return json({ data: [{ id: 'u-2', name: 'Dana', email: 'dana@example.com' }] });
    if (url === '/ticket-categories') return json({ data: [] });
    return json({ error: 'x' }, 403);
  });
});

describe('the ticket queue has numbered pages (F1)', () => {
  it('opens with one request for page 1 and says how many tickets there are', async () => {
    render(<TicketsPage />);
    await listed(1);
    expect(listUrls()).toHaveLength(1);
    expect(lastParams().get('page')).toBe('1');
    expect(lastParams().get('limit')).toBe('100');
    expect(screen.getByTestId('tickets-pager-range')).toHaveTextContent('250');
  });

  it('reaches the last ticket, with one request per page', async () => {
    render(<TicketsPage />);
    await listed(1);
    fireEvent.click(screen.getByTestId('tickets-pager-last'));
    await listed(250);
    expect(listUrls()).toHaveLength(2);
    expect(lastParams().get('page')).toBe('3');
    expect(screen.queryByTestId('ticket-select-tk-1')).toBeNull();
  });

  it('a page size starts again at page 1', async () => {
    render(<TicketsPage />);
    await listed(1);
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    await listed(101);
    fireEvent.change(screen.getByTestId('tickets-pager-size'), { target: { value: '25' } });
    await listed(1);
    expect(listUrls()).toHaveLength(3);
    expect(Object.fromEntries(lastParams())).toMatchObject({ page: '1', limit: '25' });
  });

  it.each([
    ['a filter', () => fireEvent.click(quick('imported')), 'imported'],
    ['the sort', () => fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'newest' } }), 'sort'],
    ['the search', () => fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'printer' } }), 'search'],
    ['a queue tab', () => fireEvent.click(screen.getByTestId('tickets-tab-mine')), 'assignee'],
  ])('%s starts again at page 1, with one request', async (_name, change, param) => {
    render(<TicketsPage />);
    await listed(1);
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    await listed(101);
    change();
    await listed(1);
    expect(listUrls()).toHaveLength(3);
    expect(lastParams().get(param)).toBeTruthy();
    expect(lastParams().get('page')).toBe('1');
  });

  it('a filter taken back does not bring the old page back', async () => {
    render(<TicketsPage />);
    await listed(1);
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    await listed(101);
    fireEvent.click(quick('imported'));
    await listed(1);
    removeChip('imported');
    await waitFor(() => expect(listUrls()).toHaveLength(4));
    expect(lastParams().get('page')).toBe('1');
  });

  it('an answer that comes late for an earlier page never replaces the present one', async () => {
    render(<TicketsPage />);
    await listed(1);
    let release!: () => void;
    gate = (url) => (url.includes('page=2&') ? new Promise<void>((r) => { release = r; }) : undefined);
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    fireEvent.click(screen.getByTestId('tickets-pager-last'));
    await listed(201);
    await act(async () => { release(); });
    expect(screen.getByTestId('ticket-select-tk-201')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-select-tk-101')).toBeNull();
  });

  it('a live update reads the page the person is on again, once; the open ticket stays open', async () => {
    render(<TicketsPage />);
    await listed(1);
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    await listed(101);
    fireEvent.click(screen.getByTestId('ticket-row-tk-103'));
    await screen.findByTestId('ticket-workbench-mock');
    expect(screen.getByTestId('ticket-focus-position')).toHaveTextContent('103 of 250');
    // The list shrank meanwhile: the ticket is no longer on page 2, nor is there one.
    total = 90;
    act(() => workbench!.onChanged!());
    await waitFor(() => expect(listUrls()).toHaveLength(3));
    expect(new URLSearchParams(listUrls()[2].split('?')[1]).get('page')).toBe('2');
    await waitFor(() => expect(lastParams().get('page')).toBe('1'));
    expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-103');
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
  });

  it('j and k work on the page shown, and Next at its end says why it stops', async () => {
    render(<TicketsPage />);
    await listed(1);
    fireEvent.keyDown(document.body, { key: 'j' });
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    await listed(101);
    resetTypingCadence();
    fireEvent.keyDown(document.body, { key: 'j' });
    expect(document.activeElement?.id).toContain('tk-101');
    fireEvent.click(screen.getByTestId('ticket-row-tk-200'));
    const next = await screen.findByTestId('ticket-focus-next');
    expect(next).toHaveAttribute('aria-disabled', 'true');
    expect(next).toHaveAttribute('title', 'This is the last ticket on this page');
  });
});

describe('the page is in the address (rule 12)', () => {
  it('a turned page and its size are in the address, and a reload shows the same tickets', async () => {
    const first = render(<TicketsPage />);
    await listed(1);
    fireEvent.change(screen.getByTestId('tickets-pager-size'), { target: { value: '25' } });
    await waitFor(() => expect(lastParams().get('limit')).toBe('25'));
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    await listed(26);
    expect(window.location.hash).toBe('#queue=open&page=2&size=25');
    first.unmount();
    render(<TicketsPage />);
    await listed(26);
    expect(Object.fromEntries(lastParams())).toMatchObject({ page: '2', limit: '25' });
  });

  it('another queue tab takes the page out of the address', async () => {
    history.pushState(null, '', '/tickets#page=2');
    render(<TicketsPage />);
    await listed(101);
    fireEvent.click(screen.getByTestId('tickets-tab-mine'));
    await listed(1);
    expect(window.location.hash).toBe('#queue=mine');
  });

  it('a search typed just before a ticket is opened does not keep the page of the list before it', async () => {
    history.pushState(null, '', '/tickets#page=2');
    render(<TicketsPage />);
    await listed(101);
    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'printer' } });
    fireEvent.click(screen.getByTestId('ticket-row-tk-103'));
    await screen.findByTestId('ticket-workbench-mock');
    await waitFor(() => expect(lastParams().get('search')).toBe('printer'));
    expect(lastParams().get('page')).toBe('1');
  });

  it('opening a ticket and going back keeps the page', async () => {
    history.pushState(null, '', '/tickets#page=2');
    render(<TicketsPage />);
    await listed(101);
    fireEvent.click(screen.getByTestId('ticket-row-tk-103'));
    await screen.findByTestId('ticket-workbench-mock');
    expect(window.location.hash).toBe('#T-103&queue=open&page=2');
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull());
    expect(window.location.hash).toBe('#queue=open&page=2');
    expect(listUrls()).toHaveLength(1);
  });

  it('Back after "View in Closed" shows the page of the tab it was opened from', async () => {
    render(<TicketsPage />);
    await listed(1);
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    fireEvent.click((await listed(103)).closest('li')!.querySelector('[role="option"]')!);
    await screen.findByTestId('ticket-workbench-mock');
    // What "View in Closed" writes over the open ticket.
    act(() => { history.replaceState(history.state, '', '/tickets#T-103&queue=closed'); window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await waitFor(() => expect(lastParams().get('statusGroup')).toBe('closed'));
    act(() => { history.back(); });
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull());
    await waitFor(() => expect(Object.fromEntries(lastParams())).toMatchObject({ statusGroup: 'open', page: '2' }));
  });

  it('a link to one ticket over page 3 of the archive closes onto page 1 of the open queue', async () => {
    history.pushState(null, '', '/tickets#queue=archived&page=3');
    render(<TicketsPage />);
    await screen.findByTestId('ticket-archived-row-tk-201');
    act(() => { window.location.hash = '#T-1'; });
    await screen.findByTestId('ticket-workbench-mock');
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull());
    await listed(1);
    expect(lastParams().get('deleted')).toBeNull();
    expect(lastParams().get('page')).toBe('1');
  });

  it('a link that comes while a search is typed closes onto page 1 of that search', async () => {
    history.pushState(null, '', '/tickets#page=3');
    render(<TicketsPage />);
    await listed(201);
    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'printer' } });
    act(() => { window.location.hash = '#T-1'; });
    await screen.findByTestId('ticket-workbench-mock');
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await waitFor(() => expect(lastParams().get('search')).toBe('printer'));
    expect(window.location.hash).toBe('#q=printer');
  });

  it('a letter typed and taken back before it was searched for keeps the page', async () => {
    history.pushState(null, '', '/tickets#page=3');
    render(<TicketsPage />);
    await listed(201);
    const box = screen.getByTestId('tickets-search-input');
    fireEvent.change(box, { target: { value: 'a' } });
    fireEvent.change(box, { target: { value: '' } });
    expect(window.location.hash).toBe('#queue=open&page=3');
    expect(listUrls()).toHaveLength(1);
  });

  it('a link to one ticket over page 2 gives page 2 back when it is closed', async () => {
    history.pushState(null, '', '/tickets#page=2');
    render(<TicketsPage />);
    await listed(101);
    act(() => { window.location.hash = '#T-1'; });
    await screen.findByTestId('ticket-workbench-mock');
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull());
    await listed(101);
    expect(window.location.hash).toBe('#queue=open&page=2');
  });

  it('a page past the end of the list becomes its last page, and the list is never called empty', async () => {
    history.pushState(null, '', '/tickets#page=9');
    render(<TicketsPage />);
    await listed(201);
    expect(window.location.hash).toBe('#queue=open&page=3');
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
  });
});

describe('selection over pages (F6, F12, F14)', () => {
  const selectAll = () => fireEvent.click(screen.getByTestId('tickets-select-all-header'));

  it('Select all covers the tickets shown and says so; a page change adds none and drops none', async () => {
    total = 120;
    render(<TicketsPage />);
    await listed(1);
    expect(screen.getByTestId('tickets-select-all-header')).toHaveTextContent('Select all 100 shown');
    selectAll();
    expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('100 selected');
    expect(screen.queryByTestId('tickets-bulk-off-page')).toBeNull();
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    await listed(101);
    expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('100 selected');
    expect(screen.getByTestId('tickets-bulk-off-page')).toHaveTextContent('100 not on this page');
    expect(screen.getByTestId('tickets-bulk-select-all')).toHaveTextContent('Select all 20 shown');
  });

  it('Apply says what is missing, and that at most 100 tickets go in one request', async () => {
    total = 120;
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    const apply = () => screen.getByTestId('tickets-bulk-apply');
    expect(apply()).toBeDisabled();
    expect(apply()).toHaveAttribute('title', 'Choose a field and its new value first.');
    selectAll();
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    await listed(101);
    selectAll();
    chooseBulk('status', 'pending');
    expect(apply()).toBeDisabled();
    expect(apply()).toHaveAttribute('title', 'At most 100 tickets can be changed at once.');
    expect(screen.getByTestId('tickets-bulk-delete')).toBeDisabled();
  });

  it('while the rows are those of another page, nothing can be selected and no bulk action starts', async () => {
    render(<TicketsPage />);
    fireEvent.click(await listed(3));
    chooseBulk('status', 'pending');
    let release!: () => void;
    gate = (url) => (url.includes('page=2&') ? new Promise<void>((r) => { release = r; }) : undefined);
    resetTypingCadence();
    fireEvent.keyDown(document.body, { key: 'j' });
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    // The rows of page 1 are still there.
    const offs = ['tickets-select-all-header', 'tickets-bulk-select-all', 'tickets-bulk-apply', 'tickets-bulk-delete', 'ticket-select-tk-1'];
    for (const id of offs) {
      expect(screen.getByTestId(id)).toBeDisabled();
      expect(screen.getByTestId(id)).toHaveAttribute('title', 'The list is still loading.');
    }
    resetTypingCadence();
    fireEvent.keyDown(document.body, { key: 'x' });
    expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('1 selected');
    expect(screen.getByTestId('tickets-queue-announcer')).toHaveTextContent('The list is still loading.');
    await act(async () => { release(); });
    await listed(101);
    for (const id of offs.slice(0, 4)) expect(screen.getByTestId(id)).toBeEnabled();
    selectAll();
    expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('101 selected');
  });

  it.each([
    ['a filter', () => fireEvent.click(quick('imported'))],
    ['the sort', () => fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'newest' } })],
    ['a queue tab', () => fireEvent.click(screen.getByTestId('tickets-tab-mine'))],
    // Also before the debounced read starts.
    ['the search', () => fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'printer' } })],
  ])('nothing can be selected while %s loads', async (_name, change) => {
    render(<TicketsPage />);
    await listed(1);
    let release!: () => void;
    gate = () => new Promise<void>((r) => { release = r; });
    change();
    expect(screen.getByTestId('tickets-select-all-header')).toBeDisabled();
    expect(screen.getByTestId('ticket-select-tk-1')).toBeDisabled();
    await waitFor(() => expect(release).toBeDefined());
    await act(async () => { release(); });
    await waitFor(() => expect(screen.getByTestId('tickets-select-all-header')).toBeEnabled());
  });

  it('a live update of the same page leaves the boxes on', async () => {
    render(<TicketsPage />);
    await listed(1);
    fireEvent.click(screen.getByTestId('ticket-row-tk-1'));
    await screen.findByTestId('ticket-workbench-mock');
    gate = () => new Promise<void>(() => {});
    act(() => workbench!.onChanged!());
    await waitFor(() => expect(listUrls()).toHaveLength(2));
    expect(screen.getByTestId('ticket-select-tk-1')).toBeEnabled();
  });

  it('Delete names how many are not on this page, and deletes what it named, not the present selection', async () => {
    total = 120;
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    fireEvent.click(await listed(2));
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    fireEvent.click(await listed(101));
    fireEvent.click(screen.getByTestId('tickets-bulk-delete'));
    const dialog = await screen.findByTestId('tickets-bulk-delete-dialog');
    expect(dialog).toHaveTextContent('Delete 3 tickets?');
    expect(dialog).toHaveTextContent('2 of them are not on this page.');
    fireEvent.click(await listed(102));
    fireEvent.click(await listed(101));
    fireEvent.click(screen.getByTestId('tickets-bulk-delete-confirm'));
    await waitFor(() => expect(bulkBodies()).toEqual([{ ticketIds: ['tk-1', 'tk-2', 'tk-101'], action: 'delete' }]));
  });

  it('a question about one ticket that is on another page says so', async () => {
    total = 120;
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    await listed(101);
    fireEvent.click(screen.getByTestId('tickets-bulk-delete'));
    const dialog = await screen.findByTestId('tickets-bulk-delete-dialog');
    expect(dialog).toHaveTextContent('Delete 1 ticket?');
    expect(dialog).toHaveTextContent('It is not on this page.');
  });

  it('sends 100 tickets, and nothing for 101', async () => {
    total = 120;
    render(<TicketsPage />);
    await listed(1);
    selectAll();
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    fireEvent.click(await listed(101));
    chooseBulk('status', 'pending');
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    fireEvent.click(screen.getByTestId('tickets-bulk-delete'));
    expect(screen.queryByTestId('tickets-bulk-delete-dialog')).toBeNull();
    expect(bulkBodies()).toEqual([]);
    fireEvent.click(await listed(101));
    fireEvent.click(screen.getByTestId('tickets-bulk-delete'));
    expect(await screen.findByTestId('tickets-bulk-delete-dialog')).toHaveTextContent('100 of them are not on this page.');
    fireEvent.click(screen.getByTestId('tickets-bulk-delete-confirm'));
    await waitFor(() => expect(bulkBodies()).toHaveLength(1));
    expect(bulkBodies()[0].ticketIds).toHaveLength(100);
  });

  it.each(['ticket-list-show-merged', ...['imported', 'wantsPerson', 'unreadReplies', 'waitingForTechnician'].map((id) => `tickets-filter-bar-quick-${id}`)])(
    'the filter %s clears the selection, like every other filter', async (testId) => {
      render(<TicketsPage />);
      fireEvent.click(await listed(1));
      fireEvent.click(screen.getByTestId(testId));
      await waitFor(() => expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull());
    });

  it('the sort, the page size and a tab keep the selection', async () => {
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'newest' } });
    fireEvent.change(screen.getByTestId('tickets-pager-size'), { target: { value: '25' } });
    fireEvent.click(screen.getByTestId('tickets-tab-mine'));
    await waitFor(() => expect(lastParams().get('assignee')).toBe('me'));
    expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('1 selected');
  });

  it('closing asks when tickets have open checklist steps, also those on another page', async () => {
    total = 120;
    rowOf = (n) => ticket(n, { checklist: n === 1 ? { done: 1, total: 3 } : n === 2 ? { done: 2, total: 2 } : null });
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    fireEvent.click(await listed(2));
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    fireEvent.click(await listed(101));
    chooseBulk('status', 'closed');
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    const dialog = await screen.findByTestId('tickets-bulk-question');
    expect(dialog).toHaveTextContent('Close 3 tickets?');
    expect(dialog).toHaveTextContent('1 of them has open checklist steps.');
    expect(dialog).toHaveTextContent('2 of them are not on this page.');
    expect(bulkBodies()).toEqual([]);
    fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));
    await waitFor(() => expect(bulkBodies()).toEqual([{ ticketIds: ['tk-1', 'tk-2', 'tk-101'], action: 'status', status: 'closed' }]));
  });

  it.each<[BulkField, string, string, object]>([
    ['status', 'pending', 'Set the status of 2 tickets to Pending?', { action: 'status', status: 'pending' }],
    ['status', 'closed', 'Close 2 tickets?', { action: 'status', status: 'closed' }],
    ['assignee', 'u-2', 'Assign 2 tickets to Dana?', { action: 'assign', assigneeId: 'u-2' }],
    ['assignee', 'unassign', 'Unassign 2 tickets?', { action: 'assign', assigneeId: null }],
  ])('a change of several tickets (%s: %s) asks with their number and the new value', async (field, value, question, body) => {
    rowOf = (n) => ticket(n, { assignedTo: 'user-1', assigneeName: 'Kim' });
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    fireEvent.click(await listed(2));
    if (value === 'u-2') await peopleRead();
    chooseBulk(field, value);
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    expect(await screen.findByTestId('tickets-bulk-question')).toHaveTextContent(question);
    expect(screen.getByTestId('tickets-bulk-question')).not.toHaveTextContent('checklist');
    expect(bulkBodies()).toEqual([]);
    fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));
    await waitFor(() => expect(bulkBodies()).toEqual([{ ticketIds: ['tk-1', 'tk-2'], ...body }]));
  });

  it('a change that is not confirmed is not sent, and the selection stays', async () => {
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    chooseBulk('status', 'pending');
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    await screen.findByTestId('tickets-bulk-question');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('tickets-bulk-question')).toBeNull());
    expect(bulkBodies()).toEqual([]);
    expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('1 selected');
  });

  it('the result says in words why tickets were not changed, also for a merged ticket and a person who may not work on it', async () => {
    bulk = async () => json({ data: { updated: 1, skipped: 4, failed: 0, total: 5, skippedReasons: { TICKET_MERGED: 1, ASSIGNEE_NOT_ELIGIBLE: 2, SOMETHING_NEW: 1 } } });
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    chooseBulk('status', 'pending');
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(showToast.mock.calls[0]![0].message).toBe('Status: 1 updated, 4 skipped — 1 merged into another ticket, 2 assignee may not work on the ticket, 1 other errors');
  });

  it('two quick presses send one request; without an answer the selection stays and the list is read again', async () => {
    bulk = async () => { throw new TypeError('Failed to fetch'); };
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    chooseBulk('status', 'pending');
    act(() => { const b = screen.getByTestId('tickets-bulk-apply'); b.click(); b.click(); });
    act(() => { const b = screen.getByTestId('tickets-bulk-question-confirm'); b.click(); b.click(); });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('not known') })));
    expect(bulkBodies()).toHaveLength(1);
    await waitFor(() => expect(listUrls()).toHaveLength(2));
    expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('1 selected');
  });

  it('a page changed while the request runs: the page shown is read again afterwards', async () => {
    let answer!: () => void;
    bulk = () => new Promise((r) => { answer = () => r(json({ data: { updated: 1, skipped: 0, failed: 0, total: 1 } })); });
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    chooseBulk('status', 'pending');
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    await listed(101);
    await act(async () => { answer(); });
    await waitFor(() => expect(listUrls()).toHaveLength(3));
    expect(lastParams().get('page')).toBe('2');
  });

  it('while a request runs, Apply and Delete are off and say why; ticks made meanwhile stay', async () => {
    let answer!: () => void;
    bulk = () => new Promise((r) => { answer = () => r(json({ data: { updated: 1, skipped: 0, failed: 0, total: 1 } })); });
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    chooseBulk('status', 'pending');
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));
    for (const id of ['tickets-bulk-apply', 'tickets-bulk-delete']) {
      expect(screen.getByTestId(id)).toBeDisabled();
      expect(screen.getByTestId(id)).toHaveAttribute('title', 'The last change is still running.');
    }
    fireEvent.click(await listed(2));
    await act(async () => { answer(); });
    await waitFor(() => expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('1 selected'));
    expect(screen.getByTestId('ticket-select-tk-2')).toBeChecked();
    expect(screen.getByTestId('tickets-bulk-delete')).toBeEnabled();
  });

  describe('tickets that a bulk change leaves out', () => {
    const tickAndChoose = async (count: number, field: BulkField, value: string) => {
      render(<TicketsPage />);
      for (let n = 1; n <= count; n += 1) fireEvent.click(await listed(n));
      if (field === 'assignee') await peopleRead();
      chooseBulk(field, value);
      fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    };

    it.each<[BulkField, string, Partial<TicketSummary>, string]>([
      ['status', 'pending', { status: 'pending' as const }, 'Set the status of 1 ticket to Pending?'],
      ['assignee', 'u-2', { assignedTo: 'u-2', assigneeName: 'Dana' }, 'Assign 1 ticket to Dana?'],
      ['assignee', 'unassign', { assignedTo: null }, 'Unassign 1 ticket?'],
    ])('%s %s: those that have the value already are not counted or sent', async (field, value, same, question) => {
      rowOf = (n) => ticket(n, n <= 2 ? same : { assignedTo: 'user-1', assigneeName: 'Kim' });
      await tickAndChoose(3, field, value);
      const dialog = await screen.findByTestId('tickets-bulk-question');
      expect(dialog).toHaveTextContent(question);
      expect(dialog).toHaveTextContent('2 more tickets have this value already and stay as they are.');
      fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));
      await waitFor(() => expect(bulkBodies().map((b) => b.ticketIds)).toEqual([['tk-3']]));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: `${field === 'status' ? 'Status' : 'Assignee'}: 1 updated, 2 skipped — 2 had this value already` }));
      expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull();
    });

    it('sends nothing when every ticket has the value already, and says so', async () => {
      await tickAndChoose(2, 'status', 'open');
      expect(showToast).toHaveBeenCalledWith({ type: 'info', message: 'The 2 tickets have this value already. Nothing was changed.' });
      expect(screen.queryByTestId('tickets-bulk-question')).toBeNull();
      expect(bulkBodies()).toEqual([]);
      expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('2 selected');
    });

    it('a ticket with a status of the team\'s own is not taken for a plain Open one', async () => {
      rowOf = (n) => ticket(n, { statusName: 'Waiting for parts' });
      await tickAndChoose(1, 'status', 'open');
      expect(await screen.findByTestId('tickets-bulk-question')).toHaveTextContent('Set the status of 1 ticket to Open?');
    });

    it('merged tickets are left out of a deletion, with their number and the reason', async () => {
      history.replaceState(null, '', '/tickets#merged=1');
      rowOf = (n) => ticket(n, n <= 2 ? { mergedIntoTicketId: 'tk-9' } : {});
      render(<TicketsPage />);
      for (const n of [1, 2, 3]) fireEvent.click(await listed(n));
      fireEvent.click(screen.getByTestId('tickets-bulk-delete'));
      const dialog = await screen.findByTestId('tickets-bulk-delete-dialog');
      expect(dialog).toHaveTextContent('Delete 1 ticket?');
      expect(dialog).toHaveTextContent('2 merged tickets are left out, because a merged ticket cannot be restored.');
      fireEvent.click(screen.getByTestId('tickets-bulk-delete-confirm'));
      await waitFor(() => expect(bulkBodies()).toEqual([{ ticketIds: ['tk-3'], action: 'delete' }]));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: '1 deleted, 2 skipped — 2 merged into another ticket' }));
    });

    it('only merged tickets: nothing is deleted, and it says why', async () => {
      rowOf = (n) => ticket(n, { mergedIntoTicketId: 'tk-9' });
      render(<TicketsPage />);
      fireEvent.click(await listed(1));
      fireEvent.click(screen.getByTestId('tickets-bulk-delete'));
      expect(showToast).toHaveBeenCalledWith({ type: 'info', message: 'Nothing was deleted: a merged ticket cannot be restored, so it is left out.' });
      expect(screen.queryByTestId('tickets-bulk-delete-dialog')).toBeNull();
    });
  });

  it('a bulk answer does not close a ticket opened meanwhile, also when it leaves the list', async () => {
    let answer!: () => void;
    bulk = () => new Promise((r) => { answer = () => r(json({ data: { updated: 1, skipped: 0, failed: 0, total: 1 } })); });
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    chooseBulk('status', 'pending');
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));
    fireEvent.click(screen.getByTestId('ticket-row-tk-1'));
    await screen.findByTestId('ticket-workbench-mock');
    rowOf = (n) => ticket(n + 1);
    await act(async () => { answer(); });
    await waitFor(() => expect(listUrls()).toHaveLength(2));
    // With more than one page, "not in this view" would be a guess.
    await waitFor(() => expect(screen.getByTestId('tickets-left-view')).toHaveTextContent('Ticket T-1 is not on this page.'));
    expect(unmounted).not.toHaveBeenCalled();
  });

  it('closing asks about steps added in the open ticket, before the list is read again', async () => {
    render(<TicketsPage />);
    await listed(1);
    fireEvent.click(screen.getByTestId('ticket-row-tk-1'));
    await screen.findByTestId('ticket-workbench-mock');
    act(() => workbench!.onTicketPatched!('tk-1', { checklist: { done: 0, total: 2 } }));
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    fireEvent.click(await listed(1));
    chooseBulk('status', 'closed');
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    expect(await screen.findByTestId('tickets-bulk-question')).toHaveTextContent('1 of them has open checklist steps.');
  });

  it('a page of some gateway with status 200 is no answer', async () => {
    bulk = async () => json(null);
    render(<TicketsPage />);
    fireEvent.click(await listed(1));
    chooseBulk('status', 'pending');
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('not known') })));
    expect(showToast).toHaveBeenCalledTimes(1);
  });
});
