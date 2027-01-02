import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import TicketsPage from './TicketsPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { runLogoutHooks } from '@/stores/logoutHooks';
import { resetTypingCadence } from '@/lib/keyboard/bareKeyGuard';
import { filtersParam } from './ticketFilterBarTestHelpers';
import { jsonResponse as json, makeTicketDetail, setViewport } from './ticketRecordTestHelpers';

// The queue with the real ticket in it: the ticket's tab in the address, Back
// and Forward over it, and the page's one first-level heading.

vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => {} }) }));
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u-me', name: 'Me', permissions: [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }, { resource: 'tickets', action: 'manage' }] }, tokens: null, sessionGeneration: 1 };
  return {
    fetchAndApplyPreferences: vi.fn(async () => {}),
    fetchWithAuth: vi.fn(),
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((selector?: (s: unknown) => unknown) => (selector ? selector(state) : state), { subscribe: vi.fn(), getState: () => state }),
  };
});
vi.mock('./TicketPartsCard', () => ({ default: () => null }));
vi.mock('./TicketChecklistCard', () => ({ default: () => null }));
vi.mock('./TicketLinksCard', () => ({ default: () => null }));
vi.mock('./TicketEndpointPanel', () => ({ default: () => null }));
vi.mock('./useTicketEndpoint', () => ({ useTicketEndpoint: () => ({ state: { kind: 'loading' }, session: null, alerts: null }) }));
// Only the confirm button of the dialog: the merge itself, and its answer.
vi.mock('./MergeTicketDialog', () => ({
  default: ({ source, onMerged }: { source: { id: string }; onMerged: (s: { id: string; internalNumber: string | null }) => void }) => (
    <button data-testid="merge-now" onClick={() => {
      void fetchWithAuth(`/tickets/${source.id}/merge`, { method: 'POST' }).then(() => onMerged({ id: 'tk-2', internalNumber: 'T-1002' }));
    }} />
  ),
}));
vi.mock('./InboundReviewQueue', () => ({ default: () => null }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../../lib/ticketConfigApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ticketConfigApi')>()), fetchTicketConfig: vi.fn().mockResolvedValue(null),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const COMMENT = {
  id: 'c1', userId: 'u', portalUserId: null, authorName: 'Tech', authorType: 'internal', commentType: 'comment' as const,
  content: 'On it', isPublic: true, oldValue: null, newValue: null, createdAt: '2026-06-01T11:00:00Z',
};
const UUID = '33333333-3333-4333-8333-333333333333';
const TICKETS = [
  makeTicketDetail({ id: 'tk-1', internalNumber: 'T-1001', subject: 'Printer', comments: [COMMENT] }),
  makeTicketDetail({ id: 'tk-2', internalNumber: 'T-1002', subject: 'VPN' }),
  makeTicketDetail({ id: UUID, internalNumber: 'T-1003', subject: 'Laptop' }),
];
const fetchMock = vi.mocked(fetchWithAuth);
let refuse: Record<string, number> = {};
let writes: Array<(r: Response) => Promise<void>> = [];
const listUrls = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/tickets?'));
const detailReads = (id: string) => fetchMock.mock.calls.filter(([url]) => String(url) === `/tickets/${id}`).length;

const go = (hash: string) => act(() => {
  window.location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});
const press = (key: string) => { resetTypingCadence(); fireEvent.keyDown(document.body, { key }); };
const address = () => window.location.pathname + window.location.hash;
const detailsTab = () => screen.getByTestId('ticket-workbench-tab-details');
const shows = (tab: 'conversation' | 'details') => {
  expect(screen.getByTestId(`ticket-workbench-tab-${tab}`)).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByTestId('ticket-workbench-rail').hidden).toBe(tab !== 'details');
  expect(screen.getByTestId('ticket-workbench-conversation').hidden).toBe(tab === 'details');
};
const subject = (text: string) => waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent(text));

const originalMatchMedia = window.matchMedia;
beforeAll(() => {
  // eslint-disable-next-line no-new-func -- our own committed file: the script every page loads before the router
  new Function(readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8'))();
});
beforeEach(() => {
  vi.clearAllMocks();
  runLogoutHooks();
  refuse = {};
  writes = [];
  setViewport(false);
  window.localStorage.clear();
  history.pushState({ index: 1, scrollX: 0, scrollY: 0 }, '', '/tickets');
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'PATCH' || init?.method === 'DELETE' || url.endsWith('/merge')) {
      return new Promise<Response>((resolve) => { writes.push((r) => act(async () => resolve(r))); });
    }
    if (url === '/tickets/stats') return json({ data: { open: 3, unassigned: 3, mine: 0, breached: 0 } });
    if (url.startsWith('/tickets?')) return json({ data: TICKETS });
    if (url === '/ticket-categories' || url === '/users') return json({ data: [] });
    const id = /^\/tickets\/([^/?]+)$/.exec(url)?.[1];
    if (id && refuse[id]) return json({ error: 'refused' }, refuse[id]);
    if (id) return json({ data: TICKETS.find((t) => t.id === id) });
    return json({ success: true });
  });
});
afterEach(() => { window.matchMedia = originalMatchMedia; history.replaceState(null, '', '/tickets'); });

describe('the tab of the open ticket is in the address', () => {
  it('Details is written, and a reload opens it again', async () => {
    window.location.hash = '#T-1001&sort=due';
    const { unmount } = render(<TicketsPage />);
    await subject('Printer');
    shows('conversation');
    fireEvent.click(detailsTab());
    expect(window.location.hash).toBe('#T-1001&tab=details&sort=due');
    shows('details');
    unmount();
    render(<TicketsPage />);
    await subject('Printer');
    shows('details');
    expect(window.location.hash).toBe('#T-1001&tab=details&sort=due');
  });

  it('a press on the open tab writes nothing: a link to a comment keeps its comment', async () => {
    window.location.hash = '#T-1001&comment=c1';
    render(<TicketsPage />);
    await subject('Printer');
    const length = history.length;
    fireEvent.click(screen.getByTestId('ticket-workbench-tab-conversation'));
    expect(window.location.hash).toBe('#T-1001&comment=c1');
    expect(history.length).toBe(length);
  });

  it('a link to a comment opens the conversation, also over the open Details and beside tab=details', async () => {
    window.location.hash = '#T-1001&tab=details';
    render(<TicketsPage />);
    await subject('Printer');
    shows('details');
    go('#T-1001&tab=details&comment=c1');
    await waitFor(() => shows('conversation'));
    expect(screen.getByTestId('ticket-comment-c1')).toHaveAttribute('data-focused', 'true');
    // The comment does not hold the tab.
    fireEvent.click(detailsTab());
    shows('details');
    expect(window.location.hash).toBe('#T-1001&tab=details');
  });

  it('another ticket starts at the conversation: by j, by a row, and by a link', async () => {
    window.location.hash = '#T-1001&tab=details';
    render(<TicketsPage />);
    await subject('Printer');
    await waitFor(() => expect(screen.getByTestId('ticket-focus-next')).not.toHaveAttribute('aria-disabled'));
    press('j');
    await subject('VPN');
    shows('conversation');
    expect(window.location.hash).toBe('#T-1002');
    fireEvent.click(detailsTab());
    go('#T-1001');
    await subject('Printer');
    shows('conversation');
  });

  it('a tab key without a ticket opens no ticket and leaves the address', async () => {
    window.location.hash = '#tab=details';
    render(<TicketsPage />);
    fireEvent.click(await screen.findByTestId('ticket-row-tk-2'));
    await subject('VPN');
    shows('conversation');
    expect(window.location.hash).toBe('#T-1002');
  });

  it('a wide screen ignores the tab and does not remove it', async () => {
    setViewport(true);
    window.location.hash = '#T-1001&tab=details';
    const { unmount } = render(<TicketsPage />);
    await subject('Printer');
    expect(screen.queryByTestId('ticket-workbench-tabs')).toBeNull();
    expect(screen.getByTestId('ticket-workbench-conversation')).toBeVisible();
    expect(screen.getByTestId('ticket-workbench-rail')).toBeVisible();
    const length = history.length;
    // What brings the conversation up on a narrow screen writes nothing here.
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    expect(await screen.findByTestId('ticket-workbench-resolve-form')).toBeVisible();
    expect(window.location.hash).toBe('#T-1001&tab=details');
    expect(history.length).toBe(length);
    unmount();
  });

  it('the resolve form brings up the conversation from Details', async () => {
    window.location.hash = '#T-1001&tab=details';
    render(<TicketsPage />);
    await subject('Printer');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    expect(await screen.findByTestId('ticket-workbench-resolve-form')).toBeVisible();
    shows('conversation');
    expect(window.location.hash).toBe('#T-1001');
  });

  it('the reply being written survives the tab, Back and Forward, and the ticket is not read again', async () => {
    window.location.hash = '#T-1001';
    render(<TicketsPage />);
    await subject('Printer');
    const input = screen.getByTestId('ticket-composer-input');
    fireEvent.change(input, { target: { value: 'Half a reply' } });
    const before = detailReads('tk-1');
    fireEvent.click(detailsTab());
    history.back();
    await waitFor(() => shows('conversation'));
    history.forward();
    await waitFor(() => shows('details'));
    expect(screen.getByTestId('ticket-composer-input')).toBe(input);
    expect(input).toHaveValue('Half a reply');
    expect(detailReads('tk-1')).toBe(before);
  });
});

describe('Back over the tabs', () => {
  it('from Details returns to the conversation, then to the board', async () => {
    render(<TicketsPage />);
    fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
    await subject('Printer');
    fireEvent.click(detailsTab());
    history.back();
    await waitFor(() => shows('conversation'));
    expect(address()).toBe('/tickets#T-1001');
    history.back();
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    expect(address()).toBe('/tickets');
  });

  it.each(['Escape', 'the button'])('%s leaves the ticket from Details at once, to the board it was opened from', async (way) => {
    const view = `#queue=unassigned&sort=due&${filtersParam({ priority: 'high' })}&q=vpn`;
    window.location.hash = view;
    render(<TicketsPage />);
    fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
    await subject('Printer');
    const length = history.length;
    const reads = listUrls().length;
    fireEvent.click(detailsTab());
    fireEvent.click(screen.getByTestId('ticket-workbench-tab-conversation'));
    fireEvent.click(detailsTab());
    expect(history.length).toBe(length + 3);
    if (way === 'Escape') press('Escape');
    else fireEvent.click(screen.getByTestId('ticket-focus-back'));
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    expect(window.location.hash).toBe(view);
    expect(listUrls()).toHaveLength(reads);
    history.forward();
    await subject('Printer');
    shows('conversation');
  });

  it('Esc after Details and then j goes to the board at once', async () => {
    render(<TicketsPage />);
    fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
    await subject('Printer');
    fireEvent.click(detailsTab());
    press('j');
    await subject('VPN');
    press('Escape');
    await waitFor(() => expect(address()).toBe('/tickets'));
    expect(screen.queryByTestId('tickets-focus')).toBeNull();
  });

  it('a reload on Details still knows the way to the board', async () => {
    window.location.hash = '#sort=due';
    const { unmount } = render(<TicketsPage />);
    fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
    await subject('Printer');
    fireEvent.click(detailsTab());
    unmount();
    render(<TicketsPage />);
    await subject('Printer');
    shows('details');
    press('Escape');
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    expect(window.location.hash).toBe('#sort=due');
    history.forward();
    await subject('Printer');
    shows('conversation');
  });

  it('a ticket opened by a link goes back to the queue in place, and keeps no tab', async () => {
    window.location.hash = '#T-1001&tab=details&sort=due';
    render(<TicketsPage />);
    await subject('Printer');
    press('Escape');
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    expect(window.location.hash).toBe('#sort=due');
  });

  it('a link over the board: Back from Details keeps the view that the queue had', async () => {
    window.location.hash = '#sort=due&q=vpn';
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-1');
    go('#T-1001');
    await subject('Printer');
    fireEvent.click(detailsTab());
    press('Escape');
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    await waitFor(() => expect(window.location.hash).toBe('#sort=due&q=vpn'));
  });

  it('on /tickets/[id], Details moves to the address of the queue and Back returns to the conversation', async () => {
    history.replaceState({ index: 1, scrollX: 0, scrollY: 0 }, '', '/tickets/tk-1');
    render(<TicketsPage routeTicketId="tk-1" />);
    await subject('Printer');
    fireEvent.click(detailsTab());
    shows('details');
    expect(address()).toBe('/tickets#tk-1&tab=details');
    history.back();
    await waitFor(() => shows('conversation'));
    expect(address()).toBe('/tickets#tk-1');
  });

  it('A then B, A then A: a link opened over Details shows the ticket it names', async () => {
    window.location.hash = '#T-1001&tab=details';
    render(<TicketsPage />);
    await subject('Printer');
    go('#T-1002');
    await subject('VPN');
    shows('conversation');
    fireEvent.click(detailsTab());
    go('#T-1002');
    await waitFor(() => shows('conversation'));
    await subject('VPN');
  });
});

describe('every link form, with and without the tab', () => {
  const FORMS: Array<[string, string, string]> = [
    ['a ticket number', 'T-1001', 'Printer'],
    ['a ticket id', UUID, 'Laptop'],
    ['a queue', 'T-1001&queue=mine', 'Printer'],
    ['a sort', 'T-1001&sort=due', 'Printer'],
    ['a filter', `T-1001&${filtersParam({ priority: 'high' })}`, 'Printer'],
    ['a search', 'T-1001&q=vpn', 'Printer'],
    ['Show merged', 'T-1001&merged=1', 'Printer'],
    ['an old type filter', 'T-1001&type=problem', 'Printer'],
    ['an old quick filter', 'T-1001&unreadReplies=1', 'Printer'],
    ['a filter that cannot be read', 'T-1001&filters=garbage', 'Printer'],
  ];
  it.each(FORMS)('%s: the same ticket and the same list request', async (_name, hash, text) => {
    const requests: string[][] = [];
    for (const form of [hash, `${hash}&tab=details`]) {
      fetchMock.mockClear();
      history.replaceState({ index: 1, scrollX: 0, scrollY: 0 }, '', `/tickets#${form}`);
      const { unmount } = render(<TicketsPage />);
      await subject(text);
      shows(form === hash ? 'conversation' : 'details');
      if (!hash.includes('garbage')) await waitFor(() => expect(listUrls().length).toBeGreaterThan(0));
      requests.push(listUrls());
      unmount();
    }
    expect(requests[1]).toEqual(requests[0]);
  });
});

describe('one first-level heading', () => {
  const headings = () => screen.getAllByRole('heading', { level: 1, hidden: true }).map((h) => h.textContent);

  it('is the queue on the board, and the subject in focus', async () => {
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-1');
    expect(headings()).toEqual(['Tickets']);
    fireEvent.click(screen.getByTestId('ticket-row-tk-1'));
    await subject('Printer');
    expect(headings()).toEqual(['Printer']);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('ticket-workbench-subject')));
  });

  it('is there while a ticket number is still looked up, and for one that is not shown', async () => {
    window.location.hash = '#T-9';
    render(<TicketsPage />);
    expect(headings()).toEqual(['Ticket T-9']);
    await screen.findByTestId('tickets-deeplink-not-found');
    expect(headings()).toEqual(['Ticket']);
  });

  it('a ticket the person may not open says so, inside the queue', async () => {
    refuse = { [UUID]: 403 };
    window.location.hash = `#${UUID}`;
    render(<TicketsPage />);
    expect(await screen.findByTestId('ticket-workbench-forbidden')).toHaveTextContent('Access denied');
    expect(within(screen.getByTestId('tickets-focus')).getByTestId('ticket-focus-back')).toBeInTheDocument();
    expect(headings()).toEqual(['Ticket']);
  });
});

describe('an answer for a ticket that is no longer open', () => {
  const openRow = async (id: string, text: string) => { fireEvent.click(await screen.findByTestId(`ticket-row-${id}`)); await subject(text); };

  it('a change saved for A leaves B open when B is not in the list', async () => {
    // B was opened by its number, so only the page's hold keeps it on screen.
    const other = makeTicketDetail({ id: 'tk-8', internalNumber: 'T-1008', subject: 'Scanner' });
    const usual = fetchMock.getMockImplementation()!;
    let lookups = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/tickets/tk-8') return json({ data: other });
      if (url.startsWith('/tickets?') && url.includes('T-1008')) { lookups += 1; return json({ data: [other] }); }
      return usual(input, init);
    });
    render(<TicketsPage />);
    await openRow('tk-1', 'Printer');
    fireEvent.change(screen.getByTestId('ticket-workbench-priority'), { target: { value: 'urgent' } });
    go('#T-1008');
    await subject('Scanner');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    fireEvent.change(await screen.findByTestId('ticket-workbench-resolve-note'), { target: { value: 'Half a note' } });
    const before = lookups;
    await writes[0]!(json({ data: {} }));
    expect(screen.getByTestId('ticket-workbench-resolve-note')).toHaveValue('Half a note');
    expect(lookups).toBe(before);
  });

  it.each([
    ['deleted', async () => {
      fireEvent.click(screen.getByTestId('ticket-workbench-more'));
      fireEvent.click(await screen.findByTestId('ticket-delete-button'));
      fireEvent.click(await screen.findByTestId('ticket-delete-confirm'));
    }],
    ['merged', async () => {
      fireEvent.click(screen.getByTestId('ticket-workbench-more'));
      fireEvent.click(await screen.findByTestId('ticket-merge-open'));
      fireEvent.click(await screen.findByTestId('merge-now'));
    }],
  ])('A %s after the board and B were opened: B stays', async (_what, act_) => {
    render(<TicketsPage />);
    await openRow('tk-1', 'Printer');
    await act_();
    await waitFor(() => expect(writes).toHaveLength(1));
    history.back();
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    await openRow(UUID, 'Laptop');
    await writes[0]!(json({ success: true }));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('Laptop');
    expect(address()).toBe('/tickets#T-1003');
  });
});

describe('Back never walks through the tickets seen', () => {
  const fromBoardToDetails = async () => {
    fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
    await subject('Printer');
    fireEvent.click(detailsTab());
    shows('details');
  };
  const backIsBoard = async (at = '/tickets') => {
    history.back();
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    expect(address()).toBe(at);
  };

  it.each<[string, () => void | Promise<void>]>([
    ['j', () => press('j')],
    ['Next', () => { fireEvent.click(screen.getByTestId('ticket-focus-next')); }],
    ['a click on a row', () => { fireEvent.click(screen.getByTestId('ticket-row-tk-2')); }],
    ['a merge', async () => {
      fireEvent.click(screen.getByTestId('ticket-workbench-more'));
      fireEvent.click(await screen.findByTestId('ticket-merge-open'));
      fireEvent.click(await screen.findByTestId('merge-now'));
      await waitFor(() => expect(writes).toHaveLength(1));
      await writes[0]!(json({ success: true }));
    }],
  ])('%s from Details of A: B is open, and Back is the board', async (_way, open) => {
    render(<TicketsPage />);
    await fromBoardToDetails();
    await open();
    await subject('VPN');
    await waitFor(() => expect(address()).toBe('/tickets#T-1002'));
    shows('conversation');
    await subject('VPN');
    await backIsBoard();
  });

  it('after several changes of the tab, and several tickets faster than the browser goes back', async () => {
    render(<TicketsPage />);
    await fromBoardToDetails();
    fireEvent.click(screen.getByTestId('ticket-workbench-tab-conversation'));
    fireEvent.click(detailsTab());
    press('j');
    press('j');
    await subject('Laptop');
    await waitFor(() => expect(address()).toBe('/tickets#T-1003'));
    await backIsBoard();
  });

  it('a tab pressed on the next ticket before the browser has gone back is kept', async () => {
    render(<TicketsPage />);
    await fromBoardToDetails();
    press('j');
    fireEvent.click(await screen.findByTestId('ticket-workbench-tab-details'));
    await waitFor(() => expect(address()).toBe('/tickets#T-1002&tab=details'));
    await subject('VPN');
    shows('details');
    history.back();
    await waitFor(() => shows('conversation'));
    await subject('VPN');
    await backIsBoard();
  });

  it('Esc pressed before the browser has gone back leads to the board', async () => {
    render(<TicketsPage />);
    await fromBoardToDetails();
    press('j');
    press('Escape');
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    await waitFor(() => expect(address()).toBe('/tickets'));
  });

  it('a ticket opened by a link, Details, Esc: Back does not open it again', async () => {
    window.location.hash = '#sort=due';
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-1');
    go('#T-1001');
    await subject('Printer');
    fireEvent.click(detailsTab());
    press('Escape');
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    await waitFor(() => expect(address()).toBe('/tickets#sort=due'));
    const seen: string[] = [];
    const note = () => { seen.push(window.location.hash); };
    window.addEventListener('hashchange', note);
    history.back();
    await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
    window.removeEventListener('hashchange', note);
    expect(screen.queryByTestId('tickets-focus')).toBeNull();
    expect(address()).toBe('/tickets#sort=due');
    expect(seen).toEqual([]);
  });

  describe('more changes of the tab than the browser keeps entries', () => {
    const manySteps = async () => {
      render(<TicketsPage />);
      await fromBoardToDetails();
      history.replaceState({ ...history.state, breezeTicketsTabSteps: history.length + 5 }, '');
    };
    it('Esc closes the ticket', async () => {
      await manySteps();
      press('Escape');
      await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
      expect(address()).toBe('/tickets');
    });
    it('the button closes the ticket', async () => {
      await manySteps();
      fireEvent.click(screen.getByTestId('ticket-focus-back'));
      await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
      expect(address()).toBe('/tickets');
    });
    it('j opens the next ticket in place', async () => {
      await manySteps();
      press('j');
      await subject('VPN');
      expect(address()).toBe('/tickets#T-1002');
      press('Escape');
      await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    });
  });
});

describe('a ticket closed and opened again while it is deleted or merged', () => {
  const again = async (start: () => Promise<void>) => {
    render(<TicketsPage />);
    fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
    await subject('Printer');
    fireEvent.click(screen.getByTestId('ticket-workbench-more'));
    await start();
    await waitFor(() => expect(writes).toHaveLength(1));
    history.back();
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    fireEvent.click(screen.getByTestId('ticket-row-tk-1'));
    await subject('Printer');
    await writes[0]!(json({ success: true }));
  };
  it('deleted: the ticket closes', async () => {
    await again(async () => {
      fireEvent.click(await screen.findByTestId('ticket-delete-button'));
      fireEvent.click(await screen.findByTestId('ticket-delete-confirm'));
    });
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    expect(address()).toBe('/tickets');
  });
  it('merged: the page moves to the surviving ticket', async () => {
    await again(async () => {
      fireEvent.click(await screen.findByTestId('ticket-merge-open'));
      fireEvent.click(await screen.findByTestId('merge-now'));
    });
    await subject('VPN');
    expect(address()).toBe('/tickets#T-1002');
  });
});

it('Assign to me that fails when the next ticket is open names the ticket', async () => {
  const usual = fetchMock.getMockImplementation()!;
  let answer!: (r: Response) => void;
  fetchMock.mockImplementation(async (input, init) => (String(input).endsWith('/assign') ? new Promise<Response>((r) => { answer = r; }) : usual(input, init)));
  render(<TicketsPage />);
  fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
  await subject('Printer');
  press('a');
  await waitFor(() => expect(answer).toBeDefined());
  press('j');
  await subject('VPN');
  await act(async () => answer(json({ error: 'Not now' }, 409)));
  expect(vi.mocked(showToast)).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Ticket T-1001: Not now' }));
});

describe('going back while another step is under way', () => {
  const openDetails = async () => {
    window.location.hash = '#sort=due';
    render(<TicketsPage />);
    fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
    await subject('Printer');
    fireEvent.click(detailsTab());
    shows('details');
  };
  const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 80)); });
  const board = () => {
    expect(screen.queryByTestId('tickets-focus')).toBeNull();
    expect(address()).toBe('/tickets#sort=due');
  };

  it.each([
    ['Esc, Esc', ['Escape', 'Escape']],
    ['Esc, j', ['Escape', 'j']],
    ['j, Esc, Esc', ['j', 'Escape', 'Escape']],
    ['j, Esc, j', ['j', 'Escape', 'j']],
  ])('%s from Details ends on the board, one step per entry', async (_keys, keys) => {
    // Entries before the board: a step too many would land there.
    history.replaceState(null, '', '/tickets#type=problem');
    for (let i = 0; i < 4; i += 1) history.pushState(null, '', '/tickets#type=problem');
    history.pushState(null, '', '/tickets');
    await openDetails();
    for (const key of keys) press(key);
    await waitFor(board, { timeout: 3000 });
    // A step too many would come later.
    await settled();
    board();
  });

  const notGoingBack = () => {
    const spies = [vi.spyOn(history, 'go').mockImplementation(() => {}), vi.spyOn(history, 'back').mockImplementation(() => {})];
    return () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
  };

  it('a browser that does not go back: the next ticket opens in place, Esc closes it, and the board writes its address at once', async () => {
    await openDetails();
    const went = notGoingBack();
    press('j');
    await subject('VPN');
    await waitFor(() => expect(address()).toBe('/tickets#T-1002&sort=due'), { timeout: 3000 });
    expect(went()).toBe(1);
    press('Escape');
    await waitFor(board);
    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'vpn' } });
    await waitFor(() => expect(address()).toBe('/tickets#sort=due&q=vpn'));
    expect(went()).toBe(1);
    vi.mocked(history.go).mockRestore();
    vi.mocked(history.back).mockRestore();
  });

  it('a browser that does not go back: Esc closes the ticket all the same', async () => {
    await openDetails();
    const went = notGoingBack();
    press('Escape');
    await waitFor(board, { timeout: 3000 });
    expect(went()).toBe(1);
    vi.mocked(history.go).mockRestore();
    vi.mocked(history.back).mockRestore();
  });
});

it('a ticket resolved while it was closed and opened again says so once', async () => {
  const usual = fetchMock.getMockImplementation()!;
  let answer!: (r: Response) => void;
  fetchMock.mockImplementation(async (input, init) => (String(input).endsWith('/status') && init?.method === 'POST' ? new Promise<Response>((r) => { answer = r; }) : usual(input, init)));
  render(<TicketsPage />);
  fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
  await subject('Printer');
  fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
  fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), { target: { value: 'Done' } });
  fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));
  await waitFor(() => expect(answer).toBeDefined());
  history.back();
  await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
  fireEvent.click(screen.getByTestId('ticket-row-tk-1'));
  await subject('Printer');
  vi.mocked(showToast).mockClear();
  await act(async () => answer(json({ success: true })));
  // The offer of the next ticket says it, as when the ticket had stayed open.
  expect(await screen.findByTestId('ticket-next-offer')).toBeInTheDocument();
  expect(vi.mocked(showToast)).not.toHaveBeenCalled();
});

describe('keyboard focus after the control that had it is gone', () => {
  const openA = async () => {
    render(<TicketsPage />);
    fireEvent.click(await screen.findByTestId('ticket-row-tk-1'));
    await subject('Printer');
  };
  /** As the browser does: what is chosen in a menu has focus. */
  const choose = async (testId: string) => {
    screen.getByTestId('ticket-workbench-more').focus();
    fireEvent.click(screen.getByTestId('ticket-workbench-more'));
    fireEvent.click(await screen.findByTestId(testId));
  };
  const remove = async () => {
    await choose('ticket-delete-button');
    const confirm = await screen.findByTestId('ticket-delete-confirm');
    confirm.focus();
    fireEvent.click(confirm);
    await waitFor(() => expect(writes).toHaveLength(1));
  };
  /** The list as the server has it from now on. */
  const listNow = (rows: typeof TICKETS) => {
    const usual = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('/tickets?') ? json({ data: rows }) : usual(input, init)));
  };
  const reconciled = async (before: number) => {
    await waitFor(() => expect(listUrls().length).toBeGreaterThan(before));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  };

  it.each(['Escape', 'Enter'])('%s in the subject field: the button that opened it', async (key) => {
    await openA();
    const button = screen.getByTestId('ticket-workbench-subject-edit-btn');
    button.focus();
    fireEvent.click(button);
    const field = screen.getByTestId('ticket-workbench-subject-edit');
    expect(field).toHaveFocus();
    fireEvent.keyDown(field, { key });
    expect(screen.getByTestId('ticket-workbench-subject-edit-btn')).toHaveFocus();
    expect(writes).toHaveLength(0);
    expect(screen.getByTestId('tickets-focus')).toBeInTheDocument();
  });

  it('leaving the subject field for another control stays there', async () => {
    await openA();
    fireEvent.click(screen.getByTestId('ticket-workbench-subject-edit-btn'));
    act(() => screen.getByTestId('ticket-workbench-more').focus());
    expect(screen.queryByTestId('ticket-workbench-subject-edit')).toBeNull();
    expect(screen.getByTestId('ticket-workbench-more')).toHaveFocus();
  });

  it('a merge: the heading of the ticket shown then', async () => {
    await openA();
    await choose('ticket-merge-open');
    const merge = await screen.findByTestId('merge-now');
    merge.focus();
    fireEvent.click(merge);
    await waitFor(() => expect(writes).toHaveLength(1));
    await writes[0]!(json({ success: true }));
    await subject('VPN');
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveFocus());
  });

  it.each([
    ['from the conversation', false],
    ['from Details', true],
  ])('a delete, %s: the next row, also once the list is read again', async (_from, details) => {
    await openA();
    if (details) fireEvent.click(detailsTab());
    await remove();
    listNow(TICKETS.slice(1));
    const before = listUrls().length;
    await writes[0]!(json({ success: true }));
    await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('ticket-row-tk-2')).toHaveFocus());
    expect(screen.queryByTestId('ticket-row-tk-1')).toBeNull();
    await reconciled(before);
    expect(screen.getByTestId('ticket-row-tk-2')).toHaveFocus();
  });

  it('a delete of the last row: the one that is last now', async () => {
    render(<TicketsPage />);
    fireEvent.click(await screen.findByTestId(`ticket-row-${UUID}`));
    await subject('Laptop');
    await remove();
    listNow(TICKETS.slice(0, 2));
    await writes[0]!(json({ success: true }));
    await waitFor(() => expect(screen.getByTestId('ticket-row-tk-2')).toHaveFocus());
  });

  it('a delete of the only ticket: the heading of the queue', async () => {
    listNow(TICKETS.slice(0, 1));
    await openA();
    await remove();
    listNow([]);
    const before = listUrls().length;
    await writes[0]!(json({ success: true }));
    await waitFor(() => expect(screen.getByTestId('tickets-heading')).toHaveFocus());
    await reconciled(before);
    expect(screen.getByTestId('tickets-heading')).toHaveFocus();
  });

  it('a delete that is refused leaves the queue as it is: Esc goes back to the row', async () => {
    await openA();
    await remove();
    await writes[0]!(json({ error: 'no' }, 409));
    history.back();
    await waitFor(() => expect(screen.getByTestId('ticket-row-tk-1')).toHaveFocus());
  });
});

describe('a link by number that the list does not answer shows what a link by id shows', () => {
  const answerSearch = (answer: (url: URL) => Response) => {
    const usual = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://x');
      return url.pathname === '/tickets' && url.searchParams.has('search') ? answer(url) : usual(input, init);
    });
  };
  const wayBack = (testId: string) => expect(screen.getByTestId(testId)).toHaveAttribute('href', '/tickets');

  it('one that does not exist, or that the server does not name', async () => {
    refuse = { [UUID]: 404 };
    window.location.hash = `#${UUID}`;
    const byId = render(<TicketsPage />);
    const known = await screen.findByTestId('ticket-workbench-not-found');
    const words = known.textContent!;
    byId.unmount();
    answerSearch(() => json({ data: [] }));
    window.location.hash = '#T-9';
    render(<TicketsPage />);
    const state = await screen.findByTestId('tickets-deeplink-not-found');
    // The same words; only the number, which the link itself holds, is added.
    expect(state.textContent).toBe(words.replace('It may have', 'Ticket T-9: It may have'));
    wayBack('tickets-deeplink-not-found-home');
    expect(within(state).getByRole('link')).toHaveTextContent('Back to queue');
  });

  it('one that may not be opened: a refused look-up is no access', async () => {
    answerSearch(() => json({ error: 'secret reason' }, 403));
    window.location.hash = '#T-9';
    render(<TicketsPage />);
    expect(await screen.findByTestId('tickets-deeplink-forbidden')).toHaveTextContent('Access denied');
    wayBack('tickets-deeplink-forbidden-action');
    expect(screen.getByTestId('tickets-focus')).not.toHaveTextContent('secret reason');
  });

  it('the same when the list is refused too', async () => {
    const usual = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('/tickets?') ? json({ error: 'no' }, 403) : usual(input, init)));
    window.location.hash = '#T-9';
    render(<TicketsPage />);
    await screen.findByTestId('tickets-deeplink-forbidden');
    wayBack('tickets-deeplink-forbidden-action');
  });

  it('Retry after a refusal looks the number up again', async () => {
    answerSearch(() => json({ error: 'no' }, 403));
    window.location.hash = '#T-9';
    render(<TicketsPage />);
    await screen.findByTestId('tickets-deeplink-forbidden');
    answerSearch(() => json({ data: [] }));
    fireEvent.click(screen.getByTestId('tickets-deeplink-forbidden-retry'));
    await screen.findByTestId('tickets-deeplink-not-found');
  });

  it('a merged one opens and says where it went', async () => {
    const merged = makeTicketDetail({ id: 'tk-m', internalNumber: 'T-9', subject: 'Printer again', status: 'closed', mergedIntoTicketId: 'tk-2', mergedAt: '2026-06-01T11:00:00Z' });
    const usual = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input) === '/tickets/tk-m' ? json({ data: merged }) : usual(input, init)));
    // The server leaves merged tickets out unless it is asked for them.
    answerSearch((url) => json({ data: url.searchParams.get('showMerged') === 'true' ? [merged] : [] }));
    window.location.hash = '#T-9';
    render(<TicketsPage />);
    await subject('Printer again');
    expect(screen.getByTestId('ticket-merged-banner')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-merged-banner-link')).toHaveAttribute('href', '/tickets/tk-2');
  });
});
