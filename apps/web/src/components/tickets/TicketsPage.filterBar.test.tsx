import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { chooseBulk } from './ticketBulkTestHelpers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition } from '@breeze/shared';
import TicketsPage from './TicketsPage';
import { fetchWithAuth } from '../../stores/auth';
import type { TicketSummary } from './ticketConfig';
import { addFilter, chip, chooseInChip, clearFilterBar, filterBy, filtersParam, quick, removeChip } from './ticketFilterBarTestHelpers';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { announceTicketRepliesArrived } from '@/lib/notificationsChanged';
import { resetTypingCadence } from '@/lib/keyboard/bareKeyGuard';
import { showToast } from '../shared/Toast';

// The ticket queue on the shared filter bar (F3): what the address holds, what
// is asked for, and that nothing acts on rows that are not the filter's.

vi.mock('../../stores/ticketSessionStore', async () => {
  const { create } = await import('zustand');
  return { useTicketSessionStore: create(() => ({ repliesRead: null, carried: null, pageTicketId: null })) };
});
const auth = vi.hoisted(() => ({ permissions: [] as Array<{ resource: string; action: string }> | undefined, scope: 'partner', canManagePartnerWide: true }));
vi.mock('../../stores/auth', () => {
  const state = () => ({ user: { id: 'user-1', permissions: auth.permissions, canManagePartnerWide: auth.canManagePartnerWide } });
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
type Workbench = { ticketId: string; focusCommentId?: string | null; onChanged?: () => void; onTicketPatched?: (id: string, patch: Partial<TicketSummary>) => void };
let workbench: Workbench | null = null;
vi.mock('./TicketWorkbench', () => ({
  default: (p: Workbench) => { workbench = p; return <div data-testid="ticket-workbench-mock" data-comment={p.focusCommentId ?? ''}>{p.ticketId}</div>; },
}));
vi.mock('./InboundReviewQueue', () => ({ default: () => <div data-testid="inbound-review-queue-mock" /> }));

const HARDWARE = '11111111-1111-4111-8111-111111111111';
const OLD_CATEGORY = '44444444-4444-4444-8444-444444444444';
const SAM = '22222222-2222-4222-8222-222222222222';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) => ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const ticket = (n: number, over: Partial<TicketSummary> = {}): TicketSummary => ({
  id: `tk-${n}`, internalNumber: `T-${n}`, subject: `Ticket ${n}`, status: 'open', priority: 'normal', source: 'portal',
  orgId: 'org-1', orgName: 'Contoso', deviceId: null, deviceHostname: null, assignedTo: null, assigneeName: null, categoryId: null,
  dueDate: null, slaBreachedAt: null, firstResponseAt: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...over,
});

let list: (url: string) => Response | Promise<Response>;
let probe: () => Response | Promise<Response>;
const listUrls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/tickets?'));
const lastQuery = () => listUrls().at(-1)!.replace('/tickets?', '').replace(/&page=.*/, '');
const hash = () => window.location.hash;
const open = (at: string) => { history.pushState(null, '', at); return render(<TicketsPage />); };
const board = () => screen.findByTestId('ticket-row-tk-1');
const go = (to: string) => act(() => { window.location.hash = to; window.dispatchEvent(new HashChangeEvent('hashchange')); });
/** Tabs that do not fit are in the More menu. */
const chooseTab = (id: string) => {
  if (!screen.queryByTestId(`tickets-tab-${id}`)) fireEvent.click(screen.getByTestId('tickets-tab-more'));
  fireEvent.click(screen.getByTestId(`tickets-tab-${id}`));
};
const is = (field: string, value: unknown) => ({ field, operator: 'equals', value }) as FilterCondition;
const press = (key: string) => { resetTypingCadence(); fireEvent.keyDown(document.body, { key }); };
const assigned = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.endsWith('/assign'));
const never = () => new Promise<Response>(() => {});
const tick = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  history.pushState(null, '', '/tickets');
  auth.permissions = [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }, { resource: 'tickets', action: 'manage' }];
  auth.scope = 'partner';
  auth.canManagePartnerWide = true;
  list = () => json({ data: [ticket(1), ticket(2)], pagination: { total: 2 } });
  probe = () => json({ pagination: { total: 0 } });
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/tickets/stats') return json({ data: { open: 2, unassigned: 0, mine: 0, breached: 0 } });
    if (url.startsWith('/tickets?')) return list(url);
    if (url.startsWith('/ticket-config/email-inbound')) return probe();
    if (url.endsWith('/assign')) return json({ data: {} });
    if (url === '/ticket-categories') return json({ data: [{ id: HARDWARE, name: 'Hardware' }, { id: OLD_CATEGORY, name: 'Fax', isActive: false }] });
    if (url === '/users') return json({ data: [{ id: SAM, name: 'Sam', email: 'sam@example.com' }] });
    return json({ error: 'x' }, 404);
  });
});

describe('on a phone', () => {
  it('the order and Show merged are behind the Filters button, and the list keeps room for more than two tickets', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), addEventListener: () => {}, removeEventListener: () => {} }));
    try {
      open('/tickets');
      await board();
      expect(screen.queryByTestId('ticket-sort')).toBeNull();
      expect(screen.queryByTestId('ticket-list-show-merged')).toBeNull();
      expect(screen.getByTestId('tickets-queue-scroll').closest('.rounded-lg')).toHaveClass('max-sm:min-h-[80dvh]');

      fireEvent.click(screen.getByTestId('tickets-filter-bar-filters'));
      fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'due' } });
      await waitFor(() => expect(lastQuery()).toContain('sort=due'));
      fireEvent.click(screen.getByTestId('ticket-list-show-merged'));
      await waitFor(() => expect(lastQuery()).toContain('Merged=true'));
      // Still open after the answers, with what was chosen.
      expect(screen.getByTestId('ticket-sort')).toHaveValue('due');
      expect(screen.getByTestId('ticket-list-show-merged')).toBeChecked();
      expect(screen.getByTestId('tickets-filter-bar-filters')).toHaveTextContent('Filters (1 active)');
      // The list ends below the window: the bar for the selection does not.
      fireEvent.click(screen.getByTestId('tickets-select-all-header'));
      expect(screen.getByTestId('tickets-bulk-bar')).toHaveClass('max-sm:fixed');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('the filter is in the address', () => {
  it('priority, category, assignee and search survive a reload', async () => {
    open('/tickets');
    await board();
    filterBy('priority', 'high');
    filterBy('category', HARDWARE);
    filterBy('assignee', SAM);
    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'paper jam' } });
    const wanted = `statusGroup=open&search=paper+jam&priority=high&categoryId=${HARDWARE}&assignee=${SAM}`;
    await waitFor(() => expect(lastQuery()).toBe(wanted));
    expect(hash()).toBe(`#${filtersParam({ priority: 'high', category: HARDWARE, assignee: SAM })}&q=paper%20jam`);

    cleanup();
    fetchMock.mockClear();
    render(<TicketsPage />);
    await board();
    expect(listUrls()).toHaveLength(1);
    expect(lastQuery()).toBe(wanted);
    expect(screen.getByTestId('tickets-search-input')).toHaveValue('paper jam');
    await waitFor(() => expect(chip('category')).toHaveTextContent('Category is Hardware'));
    expect(chip('assignee')).toHaveTextContent('Assignee is Sam');
    expect(chip('priority')).toHaveTextContent('Priority is High');
  });

  it('a filter change clears the bulk selection', async () => {
    open('/tickets');
    await board();
    fireEvent.click(screen.getByTestId('ticket-select-tk-1'));
    expect(screen.getByTestId('tickets-bulk-bar')).toBeInTheDocument();
    fireEvent.click(quick('wantsPerson'));
    await waitFor(() => expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull());
  });

  it('Clear keeps the queue tab, the sort, Show merged, an unknown key and the open ticket', async () => {
    open(`/tickets#T-1&queue=closed&sort=due&${filtersParam({ priority: 'high' })}&q=vpn&merged=1&x=1`);
    await board();
    clearFilterBar();
    expect(hash()).toBe('#T-1&queue=closed&sort=due&merged=1&x=1');
    await waitFor(() => expect(lastQuery()).toBe('statusGroup=closed&sort=due&showMerged=true'));
    expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-1');
    expect(screen.getByTestId('tickets-search-input')).toHaveValue('');
  });

  it('two changes in one go both stay, also with a search still being typed', async () => {
    open('/tickets');
    await board();
    act(() => {
      fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'vpn' } });
      fireEvent.click(quick('imported'));
      fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'due' } });
    });
    expect(hash()).toBe(`#sort=due&${filtersParam({ imported: true })}&q=vpn`);
    await waitFor(() => expect(lastQuery()).toBe('statusGroup=open&search=vpn&sort=due&imported=true'));
  });

  it('a link that arrives while a search is being typed wins over it', async () => {
    open('/tickets');
    await board();
    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'vpn' } });
    go('#type=change');
    expect(screen.getByTestId('tickets-search-input')).toHaveValue('');
    await tick(350);
    expect(hash()).toBe(`#${filtersParam({ type: 'change' })}`);
    expect(listUrls().some((u) => u.includes('search='))).toBe(false);
  });

  it('a ticket opened while a search is being typed: Back shows that search', async () => {
    open('/tickets');
    await board();
    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'vpn' } });
    fireEvent.click(screen.getByTestId('ticket-row-tk-1'));
    expect(hash()).toBe('#T-1&q=vpn');
    act(() => history.back());
    await waitFor(() => expect(hash()).toBe('#q=vpn'));
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    expect(screen.getByTestId('tickets-search-input')).toHaveValue('vpn');
  });
});

describe('the names of categories and assignees', () => {
  it('drawing the bar and its editors changes nothing', async () => {
    const at = `#${filtersParam({ category: UNKNOWN, priority: 'high' })}`;
    open(`/tickets${at}`);
    await board();
    const asked = listUrls().length;
    for (const field of ['category', 'priority']) {
      fireEvent.click(chip(field)!);
      expect(screen.getByTestId(`tickets-filter-bar-chip-${field}-editor`)).toBeInTheDocument();
      fireEvent.click(chip(field)!);
    }
    addFilter('assignee');
    await tick(20);
    expect(hash()).toBe(at);
    expect(listUrls()).toHaveLength(asked);
  });

  it('an id without a name is said to have none, and filters all the same', async () => {
    open(`/tickets#${filtersParam({ category: UNKNOWN })}`);
    await board();
    expect(lastQuery()).toBe(`statusGroup=open&categoryId=${UNKNOWN}`);
    expect(chip('category')).toHaveTextContent('Category: name not known');
    fireEvent.click(chip('category')!);
    expect(screen.getByTestId('tickets-filter-category')).toHaveValue(UNKNOWN);
  });

  it('a category no longer in use has its name, and is no choice for a new filter', async () => {
    open(`/tickets#${filtersParam({ category: OLD_CATEGORY })}`);
    await board();
    await waitFor(() => expect(chip('category')).toHaveTextContent('Category is Fax'));
    removeChip('category');
    addFilter('category');
    const options = Array.from(screen.getByTestId('tickets-filter-category').querySelectorAll('option:not(:disabled)'));
    expect(options.map((o) => o.textContent)).toEqual(['Hardware']);
  });

  it('an assignee asks for a name first, and nothing is applied without one', async () => {
    open('/tickets');
    await board();
    addFilter('assignee');
    fireEvent.click(screen.getByTestId('tickets-filter-bar-chip-assignee-apply'));
    expect(hash()).toBe('');
    addFilter('assignee');
    chooseInChip('assignee', SAM);
    expect(hash()).toBe(`#${filtersParam({ assignee: SAM })}`);
  });
});

describe('a filter that cannot be read or sent holds the list', () => {
  it.each([
    ['a cut-off filter', 'filters=eyJvcGVy'],
    ['unread replies that cannot be read', 'unreadReplies=yes'],
    ['waiting for a technician that cannot be read', 'waitingForTechnician=true'],
    ['"wants a person" that cannot be read', 'wantsPerson=on'],
    ['a field tickets do not have', `filters=${encodeListFilter({ operator: 'AND', conditions: [is('osType', 'windows')] })}`],
    ['any of several', `filters=${encodeListFilter({ operator: 'OR', conditions: [is('unreadReplies', true), is('wantsPerson', true)] })}`],
  ])('%s: nothing is asked for, and the page says so instead of showing an empty queue', async (_name, at) => {
    open(`/tickets#${at}`);
    expect(await screen.findByTestId('tickets-filter-held')).toBeInTheDocument();
    await tick(20);
    expect(listUrls()).toEqual([]);
    for (const id of ['tickets-empty', 'tickets-queue-empty', 'tickets-queue-loading', 'tickets-pager-range', 'tickets-select-all-header']) {
      expect(screen.queryByTestId(id), id).toBeNull();
    }
    fireEvent.click(screen.getByTestId('tickets-filter-held-clear'));
    await board();
    expect(hash()).toBe('');
  });

  it('an assignee on Mine: the chip says why, and nothing is asked for', async () => {
    open(`/tickets#queue=mine&${filtersParam({ assignee: SAM })}`);
    await screen.findByTestId('tickets-assignee-held');
    expect(screen.getByTestId('tickets-filter-bar-reasons')).toHaveTextContent('Tab already filters by assignee');
    expect(listUrls()).toEqual([]);
    chooseTab('open');
    await board();
    expect(lastQuery()).toBe(`statusGroup=open&assignee=${SAM}`);
  });

  it.each([['mine', 'me'], ['unassigned', 'unassigned']])('an assignee on %s: the page says that the tab chooses it, and removes only that', async (queue, who) => {
    open(`/tickets#queue=${queue}&${filtersParam({ priority: 'high', assignee: SAM })}&q=vpn`);
    const held = await screen.findByTestId('tickets-assignee-held');
    expect(held).toHaveTextContent('This tab already chooses the assignee');
    expect(held).not.toHaveTextContent('link');
    expect(screen.queryByTestId('tickets-filter-held')).toBeNull();
    fireEvent.click(screen.getByTestId('tickets-assignee-held-remove'));
    await board();
    expect(hash()).toBe(`#queue=${queue}&${filtersParam({ priority: 'high' })}&q=vpn`);
    expect(lastQuery()).toBe(`statusGroup=open&assignee=${who}&search=vpn&priority=high`);
  });

  it('an assignee that is the only condition leaves no filter; beside one that cannot be sent the general text stays', async () => {
    open(`/tickets#queue=mine&${filtersParam({ assignee: SAM })}`);
    fireEvent.click(await screen.findByTestId('tickets-assignee-held-remove'));
    await board();
    expect(hash()).toBe('#queue=mine');
    go(`#queue=mine&${filtersParam({ assignee: SAM, osType: 'windows' })}`);
    expect(await screen.findByTestId('tickets-filter-held')).toBeInTheDocument();
    expect(screen.queryByTestId('tickets-assignee-held')).toBeNull();
  });

  it('a one-click filter chosen over a filter that cannot be read takes its place', async () => {
    open('/tickets#filters=garbage');
    await screen.findByTestId('tickets-filter-held');
    fireEvent.click(quick('imported'));
    await board();
    expect(hash()).toBe(`#${filtersParam({ imported: true })}`);
    expect(lastQuery()).toBe('statusGroup=open&imported=true');
  });

  it('the rows of the list before are gone: they do not come back when the filter is let go', async () => {
    open('/tickets');
    await board();
    go('#filters=garbage');
    await screen.findByTestId('tickets-filter-held');
    list = never;
    fireEvent.click(screen.getByTestId('tickets-filter-held-clear'));
    await screen.findByTestId('tickets-queue-loading');
    expect(screen.queryByTestId('ticket-row-tk-1')).toBeNull();
  });

  it('no tab shows a count while the filter cannot be read', async () => {
    open('/tickets');
    await waitFor(() => expect(screen.getByTestId('tickets-tab-mine')).toHaveTextContent('0'));
    go('#filters=garbage');
    expect(screen.getByTestId('tickets-tab-mine').textContent).not.toMatch(/\d/);
  });

  it('a link to a ticket opens the ticket, also under a filter that holds the list', async () => {
    list = (url) => json({ data: url.includes('search=T-7') ? [ticket(7)] : [ticket(1)] });
    open('/tickets#T-7&filters=garbage&comment=c9');
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-7'));
    expect(screen.getByTestId('ticket-workbench-mock')).toHaveAttribute('data-comment', 'c9');
    expect(listUrls()).toEqual(['/tickets?search=T-7&showMerged=true&limit=100']);
  });

  it('an answer for the list before never fills a held one, and its selection and questions go', async () => {
    open('/tickets');
    await board();
    fireEvent.click(screen.getByTestId('ticket-select-tk-1'));
    fireEvent.click(screen.getByTestId('tickets-bulk-delete'));
    await screen.findByTestId('tickets-bulk-delete-dialog');
    let release!: () => void;
    list = () => new Promise((r) => { release = () => r(json({ data: [ticket(1)] })); });
    go(`#${filtersParam({ priority: 'high' })}`);
    await waitFor(() => expect(release).toBeDefined());
    expect(screen.queryByTestId('tickets-bulk-delete-dialog')).toBeNull();
    go('#filters=garbage');
    await act(async () => release());
    expect(screen.getByTestId('tickets-filter-held')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-row-tk-1')).toBeNull();
    expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull();
  });

  it('an answer without a list is an error, not an empty queue', async () => {
    list = () => json({});
    open('/tickets#unreadReplies=1');
    expect(await screen.findByTestId('tickets-error')).toBeInTheDocument();
    expect(screen.queryByTestId('tickets-queue-empty')).toBeNull();
  });
});

describe('the rows and numbers belong to the filter on screen', () => {
  it('an older answer never replaces a newer one', async () => {
    open('/tickets');
    await board();
    const waiting = new Map<string, () => void>();
    list = (url) => new Promise((r) => waiting.set(url.includes('priority=low') ? 'old' : 'new', () => r(json({ data: [url.includes('priority=low') ? ticket(5) : ticket(6)] }))));
    addFilter('priority');
    await waitFor(() => expect(waiting.has('old')).toBe(true));
    removeChip('priority');
    fireEvent.click(quick('imported'));
    await waitFor(() => expect(waiting.has('new')).toBe(true));
    await act(async () => waiting.get('new')!());
    await screen.findByTestId('ticket-row-tk-6');
    await act(async () => waiting.get('old')!());
    expect(screen.getByTestId('ticket-row-tk-6')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-row-tk-5')).toBeNull();
  });

  it('the total of the list before is not shown for a new filter, but stays over a page turn', async () => {
    list = () => json({ data: Array.from({ length: 100 }, (_, i) => ticket(i + 1)), pagination: { total: 250 } });
    open('/tickets');
    await board();
    expect(screen.getByTestId('tickets-pager-range')).toHaveTextContent('250');
    list = () => new Promise(() => {});
    fireEvent.click(screen.getByTestId('tickets-pager-next'));
    expect(screen.getByTestId('tickets-pager-range')).toHaveTextContent('250');
    fireEvent.click(quick('unreadReplies'));
    expect(screen.getByTestId('tickets-pager-range')).not.toHaveTextContent('250');
  });

  it('a row opens its own ticket, also when the list was read again under the pointer', async () => {
    open('/tickets#unreadReplies=1');
    const row = await screen.findByTestId('ticket-row-tk-2');
    list = () => json({ data: [ticket(3), ticket(2), ticket(1)] });
    act(() => announceTicketRepliesArrived({ 'tk-2': 1 }));
    await screen.findByTestId('ticket-row-tk-3');
    fireEvent.click(row);
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-2'));
  });

  it('a filter that leaves out the open ticket does not close it', async () => {
    open('/tickets#T-1');
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-1'));
    list = () => json({ data: [ticket(2)] });
    go(`#T-1&${filtersParam({ priority: 'high' })}`);
    await waitFor(() => expect(lastQuery()).toContain('priority=high'));
    await tick(20);
    expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-1');
  });
});

describe('the keys act on a row that is on screen', () => {
  const activeRow = async () => {
    open('/tickets');
    await board();
    press('j');
    press('a');
    await waitFor(() => expect(assigned()).toEqual(['/tickets/tk-1/assign']));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Ticket T-1 assigned to you' })));
    fetchMock.mockClear();
  };
  /** Every key that acts on the active row, with nothing done. */
  const nothing = async () => {
    const at = hash();
    const said = screen.getByTestId('tickets-queue-announcer').textContent;
    for (const key of ['a', 'Enter', 'r', 'n', 'e', 'x', 'j', 'a']) press(key);
    await tick(20);
    expect(assigned()).toEqual([]);
    expect(screen.getByTestId('tickets-queue-announcer').textContent).toBe(said);
    expect(hash()).toBe(at);
    expect(screen.queryByTestId('tickets-focus')).toBeNull();
  };

  it.each([
    ['who may only read', [{ resource: 'tickets', action: 'read' }]],
    ['whose permissions are still loading', undefined],
  ])('`a` assigns nothing for a person %s', async (_name, permissions) => {
    auth.permissions = permissions;
    open('/tickets');
    await board();
    press('j');
    press('a');
    await tick(20);
    expect(assigned()).toEqual([]);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('nothing when the read of a filter failed', async () => {
    await activeRow();
    list = () => json({ error: 'x' }, 500);
    fireEvent.click(quick('imported'));
    await screen.findByTestId('tickets-error');
    await nothing();
  });

  it('nothing when the same list could not be read again', async () => {
    list = () => json({ data: [ticket(1), ticket(2)] });
    await activeRow();
    list = () => json({ error: 'x' }, 500);
    act(() => announceTicketRepliesArrived({ 'tk-1': 1 }));
    await screen.findByTestId('tickets-error');
    await nothing();
  });

  it('nothing when the read of a tab failed', async () => {
    await activeRow();
    list = () => json({ error: 'x' }, 500);
    chooseTab('unassigned');
    await screen.findByTestId('tickets-error');
    await nothing();
    // Read again, and no row has come yet.
    list = never;
    fireEvent.click(screen.getByTestId('tickets-error-retry'));
    await nothing();
  });

  it.each(['review', 'archived'])('nothing on the %s tab', async (queue) => {
    await activeRow();
    go(`#queue=${queue}`);
    await screen.findByTestId(`tickets-${queue}-pane`);
    await nothing();
  });

  it('nothing while the filter holds the list', async () => {
    await activeRow();
    go('#filters=garbage');
    await screen.findByTestId('tickets-filter-held');
    await nothing();
  });
});

describe('a selection and a question belong to the list they were made over', () => {
  it('a new search clears the selection', async () => {
    open('/tickets');
    await board();
    fireEvent.click(screen.getByTestId('ticket-select-tk-1'));
    expect(screen.getByTestId('tickets-bulk-bar')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'vpn' } });
    await waitFor(() => expect(lastQuery()).toContain('search=vpn'));
    await board();
    expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull();
  });

  it('the question about open steps goes when another view is shown', async () => {
    list = () => json({ data: [ticket(1, { checklist: { done: 0, total: 2 } })] });
    open('/tickets');
    await board();
    fireEvent.click(screen.getByTestId('ticket-select-tk-1'));
    chooseBulk('status', 'closed');
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    await screen.findByTestId('tickets-bulk-question');
    go('#sort=due');
    await waitFor(() => expect(screen.queryByTestId('tickets-bulk-question')).toBeNull());
  });

  it('a condition that waits for its value does not move to another tab', async () => {
    open('/tickets');
    await board();
    addFilter('category');
    expect(chip('category')).toBeInTheDocument();
    chooseTab('closed');
    expect(chip('category')).toBeNull();
    chooseTab('open');
    expect(chip('category')).toBeNull();
  });

  it('the place in the list is not shown over another list', async () => {
    open('/tickets#T-1');
    const place = () => screen.getByTestId('tickets-focus').textContent;
    await waitFor(() => expect(place()).toContain('1 of 2'));
    list = never;
    go(`#T-1&${filtersParam({ priority: 'high' })}`);
    expect(place()).not.toContain('1 of 2');
  });

  it.each([
    ['a filter', `#${filtersParam({ priority: 'high' })}`, true],
    ['a search alone', '#q=vpn', true],
    ['neither', '#queue=closed', false],
  ])('the empty list offers Clear for %s', async (_name, at, offered) => {
    list = () => json({ data: [] });
    open(`/tickets${at}`);
    await screen.findByTestId('tickets-queue-empty');
    expect(screen.queryByTestId('tickets-filters-clear') !== null).toBe(offered);
    if (!offered) return;
    fireEvent.click(screen.getByTestId('tickets-filters-clear'));
    await waitFor(() => expect(hash()).toBe(''));
  });
});

it.each([
  ['unreadReplies', 'Unread replies'],
  ['waitingForTechnician', 'Waiting for technician'],
  ['wantsPerson', 'Wants a person'],
  ['imported', 'Imported only'],
] as const)('the one-click filter %s is called "%s"', async (id, label) => {
  open('/tickets');
  await board();
  expect(quick(id)).toHaveTextContent(label);
  fireEvent.click(quick(id));
  await waitFor(() => expect(lastQuery()).toBe(`statusGroup=open&${id}=true`));
  expect(chip(id)).toHaveTextContent(label);
});

describe('a ticket link that arrives over a filtered queue', () => {
  const view = `#queue=mine&sort=due&${filtersParam({ priority: 'high' })}&q=vpn&merged=1`;

  it('going back shows the queue as it was left', async () => {
    open(`/tickets${view}`);
    await board();
    go('#T-2&comment=c1');
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-2'));
    fireEvent.click(screen.getByTestId('ticket-focus-next'));
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await waitFor(() => expect(hash()).toBe(view));
    await waitFor(() => expect(lastQuery()).toBe('statusGroup=open&assignee=me&search=vpn&priority=high&sort=due&showMerged=true'));
  });

  const openA = async () => {
    open(`/tickets${view}`);
    fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
    await screen.findByTestId('ticket-workbench-mock');
  };
  const link = async (n: number) => {
    go(`#T-${n}&comment=c1`);
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent(`tk-${n}`));
    await waitFor(() => expect(hash()).toBe(`#T-${n}&queue=mine&comment=c1`));
  };
  it.each([
    ['another ticket', [2]],
    ['the same ticket', [1]],
    ['another ticket and then a third', [2, 3]],
    ['another ticket and then the first', [2, 1]],
  ])('also with a ticket open: a link to %s', async (_name, links) => {
    list = () => json({ data: [ticket(1), ticket(2), ticket(3)] });
    await openA();
    for (const n of links) await link(n);
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await waitFor(() => expect(hash()).toBe(view));
    expect(screen.queryByTestId('tickets-focus')).toBeNull();
  });

  it('going back shows the search as it was typed when the link arrived', async () => {
    open('/tickets');
    await board();
    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'vpn' } });
    go('#T-2');
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-2'));
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await waitFor(() => expect(hash()).toBe('#q=vpn'));
  });

  const step = async (by: 1 | -1, to: string) => {
    act(() => history.go(by));
    await waitFor(() => expect(hash()).toBe(to));
    await tick(20);
  };
  it.each(['mine', 'open'])('Back and Forward over ticket links keep the view each was opened over (%s)', async (queue) => {
    const at = `${queue === 'mine' ? '#queue=mine&' : '#'}sort=due&q=vpn`;
    const over = (n: number) => `#T-${n}&queue=${queue}`;
    list = () => json({ data: [ticket(1), ticket(2), ticket(3)] });
    open(`/tickets${at}`);
    await board();
    for (const n of [2, 3]) {
      go(`#T-${n}`);
      await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent(`tk-${n}`));
      await tick(20);
      if (queue === 'mine') expect(hash()).toBe(over(n));
    }
    const second = queue === 'mine' ? over(2) : '#T-2';
    await step(-1, second);
    await step(-1, at);
    await step(1, second);
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await waitFor(() => expect(hash()).toBe(at));
    expect(screen.queryByTestId('tickets-focus')).toBeNull();
  });

  it('Back to a ticket that was opened over no filter does not take the filter it was left for', async () => {
    open('/tickets#T-1');
    await screen.findByTestId('ticket-workbench-mock');
    go('#type=incident');
    await waitFor(() => expect(lastQuery()).toContain('ticketType=incident'));
    await step(-1, '#T-1');
    fireEvent.click(await screen.findByTestId('ticket-focus-back'));
    await waitFor(() => expect(hash()).toBe(''));
  });

  it('a reload keeps the view behind a ticket link', async () => {
    open(`/tickets${view}`);
    await board();
    await link(2);
    cleanup();
    render(<TicketsPage />);
    fireEvent.click(await screen.findByTestId('ticket-focus-back'));
    await waitFor(() => expect(hash()).toBe(view));
  });

  it('a view that was left for another does not come back', async () => {
    open(`/tickets${view}`);
    await board();
    go('#T-2');
    await screen.findByTestId('ticket-workbench-mock');
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await waitFor(() => expect(hash()).toBe(view));
    clearFilterBar();
    go('#queue=mine');
    go('#T-2');
    fireEvent.click(await screen.findByTestId('ticket-focus-back'));
    await waitFor(() => expect(hash()).toBe('#queue=mine'));
  });

  it('a link that names a filter of its own goes back to that one', async () => {
    open(`/tickets${view}`);
    await board();
    go(`#T-2&${filtersParam({ priority: 'low' })}`);
    fireEvent.click(await screen.findByTestId('ticket-focus-back'));
    await waitFor(() => expect(hash()).toBe(`#queue=mine&${filtersParam({ priority: 'low' })}`));
  });

  it('"View in Closed" shows Closed, and going back stays there', async () => {
    open('/tickets#queue=unassigned');
    fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
    await screen.findByTestId('ticket-workbench-mock');
    list = (url) => json({ data: url.includes('closed') ? [ticket(1, { status: 'closed' })] : [ticket(2)] });
    act(() => workbench!.onTicketPatched!('tk-1', { status: 'closed' }));
    act(() => workbench!.onChanged!());
    fireEvent.click(await screen.findByTestId('tickets-moved-to-closed-view'));
    await waitFor(() => expect(lastQuery()).toContain('statusGroup=closed'));
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await tick(20);
    expect(hash()).toBe('#queue=closed');
    expect(screen.queryByTestId('tickets-focus')).toBeNull();
  });
});

describe('the queue tab is in the address', () => {
  it.each([
    ['mine', 'statusGroup=open&assignee=me'],
    ['unassigned', 'statusGroup=open&assignee=unassigned'],
    ['open', 'statusGroup=open'],
    ['breaching', 'statusGroup=open&slaState=breaching'],
    ['closed', 'statusGroup=closed&sort=newest'],
    ['archived', 'deleted=only'],
  ])('#queue=%s opens that tab with one request', async (queue, query) => {
    open(`/tickets#queue=${queue}`);
    await waitFor(() => expect(listUrls()).toHaveLength(1));
    expect(lastQuery()).toBe(query);
    expect(hash()).toBe(`#queue=${queue}`);
  });

  it('a hash without it opens Open and stays as it is', async () => {
    open('/tickets');
    await board();
    expect(lastQuery()).toBe('statusGroup=open');
    expect(hash()).toBe('');
  });

  it('a choice of a tab is written, and a sidebar link keeps the tab', async () => {
    open('/tickets');
    await board();
    chooseTab('mine');
    expect(hash()).toBe('#queue=mine');
    go('#type=incident');
    await waitFor(() => expect(lastQuery()).toBe('statusGroup=open&assignee=me&ticketType=incident'));
    expect(hash()).toBe(`#queue=mine&${filtersParam({ type: 'incident' })}`);
    chooseTab('open');
    expect(hash()).toBe(`#queue=open&${filtersParam({ type: 'incident' })}`);
  });

  it('waits for the probe before it shows the review queue, without the filter bar', async () => {
    let answer!: (r: Response) => void;
    probe = () => new Promise((r) => { answer = r; });
    open('/tickets#queue=review');
    await waitFor(() => expect(answer).toBeDefined());
    expect(screen.queryByTestId('tickets-review-pane')).toBeNull();
    expect(listUrls()).toEqual([]);
    await act(async () => answer(json({ pagination: { total: 1 } })));
    expect(await screen.findByTestId('tickets-review-pane')).toBeInTheDocument();
    expect(screen.queryByTestId('tickets-filter-bar')).toBeNull();
  });

  it('review and archived open the open queue for a person who does not have them', async () => {
    probe = () => json({ error: 'no' }, 403);
    open('/tickets#queue=review');
    await board();
    expect(lastQuery()).toBe('statusGroup=open');
    cleanup();
    fetchMock.mockClear();
    auth.permissions = [];
    open('/tickets#queue=archived');
    await board();
    expect(listUrls().map((u) => u.includes('deleted'))).toEqual([false]);
  });

  it('a review link opens the open queue for a person of one organization, without a probe', async () => {
    auth.scope = 'organization';
    probe = never;
    open('/tickets#queue=review');
    await board();
    expect(lastQuery()).toBe('statusGroup=open');
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('email-inbound'))).toBe(false);
  });

  it('archived without known permissions is asked for, and a refusal is shown without Retry', async () => {
    auth.permissions = undefined;
    list = () => json({ error: 'no' }, 403);
    open('/tickets#queue=archived');
    expect(await screen.findByTestId('tickets-archived-error')).toHaveTextContent('Access denied');
    expect(screen.queryByText('No archived tickets.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(listUrls().map((u) => u.includes('deleted=only'))).toEqual([true]);
  });

  it.each([
    ['an error', () => json({ error: 'x' }, 500)],
    ['no connection', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('a review link whose probe got %s opens the review queue, which says what is wrong itself', async (_name, answer) => {
    probe = answer;
    open('/tickets#queue=review');
    expect(await screen.findByTestId('tickets-review-pane')).toBeInTheDocument();
    expect(listUrls()).toEqual([]);
  });

  it('a tab the page left for a ticket link does not come back with the next link', async () => {
    open('/tickets#queue=archived');
    await screen.findByTestId('tickets-archived-pane');
    go('#T-1');
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-1'));
    go('#type=incident');
    await waitFor(() => expect(lastQuery()).toBe('statusGroup=open&ticketType=incident'));
  });

  it.each(['review', 'archived'])('a link to a ticket opens it, also from the %s tab', async (queue) => {
    open(`/tickets#queue=${queue}`);
    await waitFor(() => expect(screen.getByTestId(`tickets-${queue}-pane`)).toBeInTheDocument());
    go('#T-1&comment=c1');
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-1'));
    fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await board();
    expect(hash()).toBe('');
    expect(screen.queryByTestId(`tickets-${queue}-pane`)).toBeNull();
  });
});

describe('what could not be read', () => {
  it('names are read by the page itself, and read again under another organization', async () => {
    const { unmount } = open(`/tickets#${filtersParam({ category: HARDWARE })}`);
    await waitFor(() => expect(chip('category')).toHaveTextContent('Category is Hardware'));
    const reads = () => fetchMock.mock.calls.filter(([u]) => u === '/ticket-categories' || u === '/users').length;
    expect(reads()).toBe(2);
    // The header mounts the page again when the organization changes.
    unmount();
    render(<TicketsPage />);
    await waitFor(() => expect(reads()).toBe(4));
  });

  it('text typed before the permissions arrive stays', async () => {
    auth.permissions = undefined;
    const { rerender } = open('/tickets#queue=archived');
    const box = screen.getByTestId('tickets-search-input');
    fireEvent.change(box, { target: { value: 'vpn' } });
    auth.permissions = [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'manage' }];
    rerender(<TicketsPage />);
    expect(screen.getByTestId('tickets-search-input')).toBe(box);
    expect(box).toHaveValue('vpn');
    await waitFor(() => expect(lastQuery()).toBe('deleted=only&search=vpn'));
  });

  it('a refusal hides the rows, never the bar, and goes when the same filter is read again', async () => {
    list = (url) => (url.includes('priority=low') ? json({ error: 'no' }, 403) : json({ data: [ticket(1)] }));
    open('/tickets');
    await board();
    addFilter('priority');
    await screen.findByTestId('tickets-error');
    expect(screen.queryByTestId('ticket-row-tk-1')).toBeNull();
    expect(chip('priority')).toHaveTextContent('Priority is Low');
    removeChip('priority');
    await board();
    expect(screen.queryByTestId('tickets-error')).toBeNull();
    list = () => json({ data: [ticket(4)] });
    addFilter('priority');
    await screen.findByTestId('ticket-row-tk-4');
    expect(screen.queryByTestId('tickets-error')).toBeNull();
  });

  it('a linked ticket opens when the list cannot be read and the permissions are not known', async () => {
    auth.permissions = undefined;
    list = (url) => (url.includes('search=T-7') ? json({ data: [ticket(7)] }) : json({ error: 'x' }, 500));
    open('/tickets#T-7&queue=archived&comment=c2');
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-7'));
    expect(screen.getByTestId('ticket-workbench-mock')).toHaveAttribute('data-comment', 'c2');
  });

  it('when neither the list nor the ticket can be read, that is an error, not a missing ticket', async () => {
    list = () => json({ error: 'x' }, 500);
    open('/tickets#T-7');
    await screen.findByTestId('tickets-focus-error');
    await tick(20);
    expect(screen.getByTestId('tickets-focus-error')).toBeInTheDocument();
    expect(screen.queryByTestId('tickets-deeplink-not-found')).toBeNull();
    list = (url) => json({ data: url.includes('search=') ? [ticket(7)] : [] });
    fireEvent.click(screen.getByTestId('tickets-focus-error-retry'));
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-7'));
  });

  it.each([['429', () => json({ error: 'x' }, 429)], ['500', () => json({ error: 'x' }, 500)], ['an answer without a list', () => json({})]])(
    'a linked ticket whose look-up failed (%s) says so, with Retry',
    async (_name, answer) => {
      list = (url) => (url.includes('search=') ? answer() : json({ data: [ticket(1)] }));
      open('/tickets#T-7');
      const failed = await screen.findByTestId('tickets-lookup-failed');
      expect(failed).toHaveTextContent('Ticket T-7 could not be loaded.');
      expect(screen.queryByTestId('tickets-deeplink-not-found')).toBeNull();
      const lists = listUrls().filter((u) => !u.includes('search=')).length;
      list = () => json({ data: [ticket(7)] });
      fireEvent.click(screen.getByTestId('tickets-lookup-failed-retry'));
      await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-7'));
      expect(listUrls().filter((u) => !u.includes('search='))).toHaveLength(lists);
    },
  );

  it('Retry after both failed shows that it loads, not the failure before', async () => {
    list = () => json({ error: 'x' }, 500);
    open('/tickets#T-7');
    await screen.findByTestId('tickets-focus-error');
    await tick(20);
    list = never;
    fireEvent.click(screen.getByTestId('tickets-focus-error-retry'));
    expect(await screen.findByTestId('tickets-focus-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('tickets-lookup-failed')).toBeNull();
  });

  it('the open ticket stays when a link takes it to another tab whose list cannot be read', async () => {
    open('/tickets#T-1&queue=mine');
    await screen.findByTestId('ticket-workbench-mock');
    const pane = screen.getByTestId('ticket-workbench-mock');
    list = () => json({ error: 'x' }, 500);
    go('#T-1&queue=closed');
    await waitFor(() => expect(lastQuery()).not.toContain('assignee=me'));
    await tick(30);
    expect(screen.getByTestId('ticket-workbench-mock')).toBe(pane);
  });

  it('a number the server does not know is not found', async () => {
    open('/tickets#T-7');
    expect(await screen.findByTestId('tickets-deeplink-not-found')).toHaveTextContent('Ticket T-7: It may have been deleted');
    expect(screen.queryByTestId('tickets-lookup-failed')).toBeNull();
  });

  it('a tab shows its count only while the press shows as many: not under a filter or a search', async () => {
    open('/tickets');
    await board();
    const openTab = () => screen.getByTestId('tickets-tab-mine').textContent;
    await waitFor(() => expect(openTab()).toMatch(/0$/));
    fireEvent.click(quick('imported'));
    expect(openTab()).not.toMatch(/\d/);
    removeChip('imported');
    expect(openTab()).toMatch(/0$/);
    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'vpn' } });
    expect(openTab()).not.toMatch(/\d/);
  });
});

describe('what an empty or failed queue says (F16, F17)', () => {
  it('an open tab without tickets says that none is open, and leads to the closed ones', async () => {
    list = (url) => json({ data: url.includes('statusGroup=open') ? [] : [ticket(1, { status: 'closed' })] });
    open('/tickets');
    const empty = await screen.findByTestId('tickets-empty');
    expect(empty).toHaveTextContent('No open tickets');
    expect(empty).not.toHaveTextContent('No tickets yet');
    fireEvent.click(screen.getByRole('button', { name: 'View closed tickets' }));
    await board();
    expect(hash()).toContain('queue=closed');
  });

  it.each([
    ['partner', true, true],
    ['partner', false, false],
    ['organization', true, false],
  ])('an empty queue names email as a way in; %s scope, all organizations %s: link to its settings %s', async (scope, allOrganizations, offered) => {
    auth.scope = scope;
    auth.canManagePartnerWide = allOrganizations;
    list = () => json({ data: [] });
    open('/tickets');
    const empty = await screen.findByTestId('tickets-empty');
    expect(empty).toHaveTextContent('New ones arrive by email, from the customer portal');
    const link = screen.queryByRole('link', { name: 'Set up email-to-ticket' });
    expect(link?.getAttribute('href') ?? null).toBe(offered ? '/settings/ticketing#email' : null);
    expect(screen.getByTestId('tickets-empty-settings')).toHaveAttribute('href', '/settings/ticketing');
  });

  it('a filter over the archive without a match is not an empty archive, and Clear shows the rows', async () => {
    list = (url) => json({ data: url.includes('search=vpn') ? [] : [ticket(1)] });
    open('/tickets#queue=archived&q=vpn');
    fireEvent.click(await screen.findByTestId('tickets-archived-no-match-clear-filters'));
    expect(await screen.findByTestId('ticket-archived-row-tk-1')).toBeInTheDocument();
  });

  it('an empty archive under a search never reads "No archived tickets"', async () => {
    list = () => json({ data: [] });
    open('/tickets#queue=archived&q=vpn');
    expect(await screen.findByText('No tickets match')).toBeInTheDocument();
    expect(screen.queryByText('No archived tickets.')).toBeNull();
  });

  it('a refused list is no access, without Retry, and not an empty queue', async () => {
    list = () => json({ error: 'no' }, 403);
    open('/tickets');
    expect(await screen.findByTestId('tickets-error')).toHaveTextContent('Access denied');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
  });

  it.each([
    ['a 500', () => json({ error: 'x' }, 500)],
    ['no network', () => Promise.reject(new Error('offline'))],
  ])('%s says that the tickets failed to load, and Retry reads the list again', async (_name, answer) => {
    list = answer;
    open('/tickets');
    expect(await screen.findByText('Tickets failed to load.')).toBeInTheDocument();
    expect(screen.queryByText('offline')).toBeNull();
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
    const before = listUrls().length;
    list = () => json({ data: [ticket(1)] });
    fireEvent.click(screen.getByTestId('tickets-error-retry'));
    await board();
    expect(listUrls()).toHaveLength(before + 1);
    expect(screen.queryByTestId('tickets-error')).toBeNull();
  });
});

describe('what the queue offers', () => {
  it.each([
    ['tickets:write', [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }], true],
    ['the read permission alone', [{ resource: 'tickets', action: 'read' }], false],
    ['permissions not loaded yet', undefined, false],
  ])('%s: New ticket, the tick boxes and the bulk bar', async (_name, permissions, offered) => {
    auth.permissions = permissions;
    open('/tickets');
    await board();
    expect(screen.queryByTestId('tickets-create-button') !== null).toBe(offered);
    expect(screen.queryByTestId('ticket-select-tk-1') !== null).toBe(offered);
    expect(screen.queryByTestId('tickets-select-all-header') !== null).toBe(offered);
    press('j');
    press('x');
    await tick(20);
    expect(screen.queryByTestId('tickets-bulk-bar') !== null).toBe(offered);
  });

  it.each([
    ['tickets:write', [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }], true],
    ['the read permission alone', [{ resource: 'tickets', action: 'read' }], false],
  ])('%s: New ticket in an empty queue', async (_name, permissions, offered) => {
    auth.permissions = permissions;
    list = () => json({ data: [], pagination: { total: 0 } });
    open('/tickets');
    await screen.findByTestId('tickets-empty');
    expect(screen.queryByTestId('tickets-empty-create') !== null).toBe(offered);
    expect(screen.getByTestId('tickets-empty-closed')).toBeInTheDocument();
  });
});

describe('status and device', () => {
  const DEVICE = '55555555-5555-4555-8555-555555555555';
  beforeEach(() => { auth.permissions!.push({ resource: 'devices', action: 'read' }); });

  it('narrows the tab to one status', async () => {
    open('/tickets');
    await board();
    filterBy('status', 'pending');
    await waitFor(() => expect(lastQuery()).toBe('statusGroup=open&status=pending'));
    expect(chip('status')).toHaveTextContent('Status is Pending');
  });

  it('offers only the statuses of the tab', async () => {
    open('/tickets#queue=closed');
    await board();
    addFilter('status');
    fireEvent.click(chip('status')!);
    const choices = [...screen.getByTestId<HTMLSelectElement>('value-enum-select').options].map((o) => o.text);
    expect(choices).toEqual(['Resolved', 'Closed']);
  });

  it('narrows unread replies on an open tab to the resolved tickets it lists', async () => {
    open(`/tickets#${filtersParam({ unreadReplies: true })}`);
    await board();
    addFilter('status');
    fireEvent.click(chip('status')!);
    const choices = [...screen.getByTestId<HTMLSelectElement>('value-enum-select').options].map((o) => o.text);
    expect(choices).toContain('Resolved');
    go(`#${filtersParam({ unreadReplies: true, status: 'resolved' })}`);
    await waitFor(() => expect(lastQuery()).toBe('statusGroup=open&status=resolved&unreadReplies=true'));
    expect(screen.queryByText('This tab has no tickets with that status')).toBeNull();
  });

  it('a link whose device is no id can be corrected from the device list', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith('/devices/options')) return base(input, init);
      if (url.includes('WS-OLD')) return json({ error: 'Invalid includeIds' }, 400);
      return json({ data: [{ id: DEVICE, hostname: 'WS-01', displayName: null, status: 'online', osType: 'windows', orgId: 'org-1', siteId: 's-1' }], page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } });
    });
    open(`/tickets#${filtersParam({ device: 'WS-OLD' })}`);
    await waitFor(() => expect(chip('device')).toBeInTheDocument());
    fireEvent.click(chip('device')!);
    fireEvent.click(await screen.findByRole('radio', { name: /WS-01/ }));
    fireEvent.click(screen.getByTestId('tickets-filter-bar-chip-device-apply'));
    await waitFor(() => expect(lastQuery()).toBe(`statusGroup=open&deviceId=${DEVICE}`));
  });

  it('on a tab without that status, loads nothing and offers to remove only the status', async () => {
    open(`/tickets#${filtersParam({ status: 'pending', priority: 'high' })}`);
    await board();
    fetchMock.mockClear();
    chooseTab('closed');
    expect(await screen.findByText('This tab has no tickets with that status')).toBeInTheDocument();
    expect(listUrls()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove status filter' }));
    await waitFor(() => expect(lastQuery()).toBe('statusGroup=closed&sort=newest&priority=high'));
  });

  it('finds a device by name and lists its tickets', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('/devices/options')
      ? json({ data: [{ id: DEVICE, hostname: 'WS-01', displayName: null, status: 'online', osType: 'windows', orgId: 'org-1', siteId: 's-1' }], page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } })
      : base(input, init)));
    open('/tickets');
    await board();
    addFilter('device');
    fireEvent.click(await screen.findByRole('radio', { name: /WS-01/ }));
    fireEvent.click(screen.getByTestId('tickets-filter-bar-chip-device-apply'));
    await waitFor(() => expect(lastQuery()).toBe(`statusGroup=open&deviceId=${DEVICE}`));
    expect(chip('device')).toHaveTextContent('Device is WS-01');
  });

  it('with two conditions in the way, takes them away one by one and keeps the rest', async () => {
    open(`/tickets#${filtersParam({ status: 'pending', assignee: SAM, priority: 'high' })}`);
    await board();
    history.pushState(null, '', `/tickets#queue=mine&${filtersParam({ status: 'closed', assignee: SAM, priority: 'high' })}`);
    fireEvent(window, new HashChangeEvent('hashchange'));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove assignee filter' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove status filter' }));
    await waitFor(() => expect(lastQuery()).toContain('priority=high'));
    expect(lastQuery()).not.toMatch(/status=closed|assignee=2222/);
  });

  it('does not offer the device to a person who may not read devices', async () => {
    auth.permissions = [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }];
    open('/tickets');
    await board();
    expect(() => addFilter('device')).toThrow();
  });

  it('a link to a device without a ticket here still names the device', async () => {
    list = () => json({ data: [], pagination: { total: 0 } });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('/devices/options') && String(input).includes(DEVICE)
      ? json({ data: [{ id: DEVICE, hostname: 'WS-01', displayName: null, status: 'online', osType: 'windows', orgId: 'org-1', siteId: 's-1' }], page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } })
      : base(input, init)));
    open(`/tickets#${filtersParam({ device: DEVICE })}`);
    await waitFor(() => expect(chip('device')).toHaveTextContent('Device is WS-01'));
  });

  it('a link to a device filter names the device from its tickets', async () => {
    list = () => json({ data: [ticket(1, { deviceId: DEVICE, deviceHostname: 'WS-01' })], pagination: { total: 1 } });
    open(`/tickets#${filtersParam({ device: DEVICE })}`);
    await board();
    expect(chip('device')).toHaveTextContent('Device is WS-01');
  });
});
