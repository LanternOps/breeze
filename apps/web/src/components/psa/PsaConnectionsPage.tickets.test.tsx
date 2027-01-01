import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeListFilter } from '../shared/list/useListHashState';
import PsaConnectionsPage from './PsaConnectionsPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { psaRow, psaRowAction } from './psaListTestKit';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const ticket = (n: number, createState = 'created') => ({
  id: `m-${n}`,
  title: `Ticket ${n}`,
  connectionId: 'c1',
  alertId: `alert-${n}`,
  createState,
  externalTicketNumber: `CW-${n}`,
  externalTicketUrl: null,
  syncedAt: '2026-11-02T10:00:00.000Z',
  raw: { externalTicketId: String(n) },
});

let tickets: ReturnType<typeof ticket>[];
const table = () => screen.getByTestId('psa-tickets-table');
/** The ticket numbers of the page on screen. */
const shown = () => within(table()).getAllByText(/^CW-\d+$/).map((cell) => cell.textContent);
const search = () => screen.getByTestId('psa-tickets-filter-search');
const openStatusFilter = async () => {
  fireEvent.click(screen.getByTestId('psa-tickets-filter-add'));
  fireEvent.click(within(screen.getByTestId('psa-tickets-filter-fields')).getByRole('button', { name: /Status/ }));
};
/** Opens the page at a link that names a page of 25 tickets, and a status. */
const open = (keys: Record<string, string> = {}, state?: string) => {
  const hash = new URLSearchParams({ 'tickets.size': '25', ...keys });
  if (state) hash.set('tickets.filters', encodeListFilter({ operator: 'AND', conditions: [{ field: 'createState', operator: 'equals', value: state }] })!);
  window.history.replaceState(null, '', `/integrations#psa&${hash}`);
  return render(<PsaConnectionsPage embedded />);
};
const ticketReads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/psa/tickets'));

/** GET /psa/tickets as the route answers it: one page, the total of the filter, the counts of all states. */
function answerTickets(url: string) {
  const query = new URLSearchParams(url.split('?')[1]);
  const page = Number(query.get('page') ?? 1);
  const limit = Number(query.get('limit') ?? 50);
  const state = query.get('createState');
  const rows = tickets.filter((row) => !state || state.split(',').includes(row.createState));
  const counts: Record<string, number> = {};
  for (const row of tickets) counts[row.createState] = (counts[row.createState] ?? 0) + 1;
  return json({
    data: rows.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, total: rows.length },
    ...(query.get('includeCounts') === 'true' ? { counts } : {}),
  });
}

beforeEach(() => {
  window.localStorage.clear();
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [], organizationsLoaded: true } as never);
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  tickets = Array.from({ length: 60 }, (_, i) => ticket(i + 1, i === 59 ? 'failed' : 'created'));
  fetchMock.mockReset().mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/psa/tickets')) return answerTickets(url);
    return json({ data: [{ id: 'c1', provider: 'connectwise', name: 'CW Prod', status: 'active' }] });
  });
});

describe('PSA alert tickets with more than one page', () => {
  it('counts all tickets, not the ones on the page, and leads to the older ones', async () => {
    open();
    await psaRow('CW-1');
    expect(screen.getByTestId('psa-tickets-pager-range')).toHaveTextContent('60');
    fireEvent.click(screen.getByTestId('psa-tickets-pager-last'));
    expect(await psaRow('CW-60')).toBeInTheDocument();
    expect(shown()).not.toContain('CW-1');
    expect(window.location.hash).toContain('tickets.page=3');
  });

  it('reads 200 a page in two requests, because one holds 100 at most', async () => {
    tickets = Array.from({ length: 130 }, (_, i) => ticket(i + 1));
    open({ 'tickets.size': '200' });
    await psaRow('CW-130');
    expect(shown()).toHaveLength(130);
    expect(ticketReads()).toEqual([
      '/psa/tickets?page=1&limit=100&includeCounts=true',
      '/psa/tickets?page=2&limit=100&includeCounts=true',
    ]);
  });

  it('says that the search looks at this page only', async () => {
    open();
    await psaRow('CW-1');
    expect(search()).toHaveAccessibleName('Search this page');
    fireEvent.change(search(), { target: { value: 'CW-2' } });
    expect(screen.getByTestId('psa-tickets-found')).toHaveTextContent('7 of 25 tickets on this page');
    expect(shown()).toHaveLength(7);
    fireEvent.change(search(), { target: { value: 'CW-60' } });
    expect(screen.getByTestId('psa-tickets-found')).toHaveTextContent('0 of 25 tickets on this page');
    expect(screen.getByTestId('psa-tickets-none-on-page')).toHaveTextContent(/No ticket on this page matches your search. Tickets on other pages are not searched/);
    // The way to the other pages stays.
    fireEvent.click(screen.getByTestId('psa-tickets-pager-last'));
    expect(await psaRow('CW-60')).toBeInTheDocument();
  });

  it('says how many match only while the page that was counted is the one on screen', async () => {
    open();
    await psaRow('CW-1');
    fireEvent.change(search(), { target: { value: 'CW-2' } });
    expect(screen.getByTestId('psa-tickets-found')).toHaveTextContent('7 of 25 tickets on this page');
    const base = fetchMock.getMockImplementation()!;
    let answer!: () => void;
    let status = 200;
    fetchMock.mockImplementation(async (input, init) => {
      if (!String(input).startsWith('/psa/tickets')) return base(input, init);
      await new Promise<void>((resolve) => { answer = resolve; });
      return status === 200 ? base(input, init) : json({ error: 'boom' }, status);
    });
    fireEvent.click(screen.getByTestId('psa-tickets-pager-next'));
    await waitFor(() => expect(answer).toBeDefined());
    expect(screen.queryByTestId('psa-tickets-found')).toBeNull();
    await act(async () => { answer(); });
    // CW-26 to CW-50: only CW-26 to CW-29 hold "CW-2".
    await waitFor(() => expect(screen.getByTestId('psa-tickets-found')).toHaveTextContent('4 of 25 tickets on this page'));

    status = 500;
    fireEvent.click(screen.getByTestId('psa-tickets-pager-last'));
    await waitFor(() => expect(ticketReads().at(-1)).toMatch(/page=3&/));
    await act(async () => { answer(); });
    expect(await screen.findByTestId('psa-tickets-state-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('psa-tickets-found')).toBeNull();
  });

  it('offers no order, because it has one page only', async () => {
    open();
    await psaRow('CW-1');
    expect(within(table()).getAllByRole('columnheader').some((header) => within(header).queryByRole('button') !== null)).toBe(false);
  });

  it('filters on the status over all tickets, also one that this page does not hold', async () => {
    open({ 'tickets.page': '2' });
    await psaRow('CW-26');
    await openStatusFilter();
    await waitFor(() => expect(ticketReads().at(-1)).toMatch(/page=1&.*createState=created$/));
    expect(screen.getByTestId('psa-tickets-filter')).toHaveTextContent('Created');
  });

  it('opens a link with a status with its tickets of all pages', async () => {
    open({}, 'failed');
    await psaRow('CW-60');
    expect(shown()).toEqual(['CW-60']);
    expect(ticketReads()).toEqual(['/psa/tickets?page=1&limit=25&includeCounts=true&createState=failed']);
  });

  it('asks for nothing when a link names a status that the server does not take', async () => {
    open({}, 'no_such_state');
    expect(await screen.findByTestId('psa-tickets-state-unreadable')).toBeInTheDocument();
    expect(ticketReads()).toEqual([]);
  });

  it('keeps the chosen status, and says no match, when its last ticket is gone', async () => {
    tickets = tickets.filter((row) => row.createState !== 'failed');
    open({}, 'failed');
    expect(await screen.findByTestId('psa-tickets-state-no-match')).toHaveTextContent('No tickets match');
    expect(screen.queryByTestId('psa-tickets-empty')).toBeNull();
    expect(screen.getByTestId('psa-tickets-filter')).toHaveTextContent('Failed');
  });

  it('drops the tickets, the page and the search of the former organization, and a late answer for it', async () => {
    open();
    await psaRow('CW-1');
    fireEvent.change(search(), { target: { value: 'CW-' } });
    let answerLate!: () => void;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (/tickets\?page=2/.test(String(input))) {
        const late = await base(input, init);
        await new Promise<void>((resolve) => { answerLate = resolve; });
        return late;
      }
      return base(input, init);
    });
    fireEvent.click(screen.getByTestId('psa-tickets-pager-next'));
    await waitFor(() => expect(answerLate).toBeDefined());
    tickets = [ticket(900)];
    act(() => useOrgStore.setState({ currentOrgId: 'org-2', allOrgs: false } as never));
    await psaRow('CW-900');
    expect(search()).toHaveValue('');
    expect(ticketReads().at(-1)).toMatch(/page=1&/);
    await act(async () => { answerLate(); });
    expect(shown()).toEqual(['CW-900']);
  });
});

describe('the two lists inside the PSA tab of Integrations', () => {
  it('keep the tab and each other in the address, and follow Back', async () => {
    window.history.replaceState(null, '', '/integrations#psa&tickets.size=25');
    render(<PsaConnectionsPage embedded />);
    await psaRow('CW-1');
    fireEvent.click(screen.getByTestId('psa-tickets-pager-next'));
    await psaRow('CW-26');
    fireEvent.change(screen.getByTestId('psa-connections-filter-search'), { target: { value: 'prod' } });
    await waitFor(() => expect(window.location.hash).toContain('connections.q=prod'));
    expect(window.location.hash).toMatch(/^#psa&/);
    expect(window.location.hash).toContain('tickets.page=2');

    act(() => {
      window.history.replaceState(null, '', '/integrations#psa&tickets.size=25');
      window.dispatchEvent(new PopStateEvent('popstate'));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await psaRow('CW-1');
    expect(screen.getByTestId('psa-connections-filter-search')).toHaveValue('');
  });
});

describe('PSA alert tickets when something changes', () => {
  it('leads back to the last page when the tickets beyond it are gone', async () => {
    tickets = tickets.slice(0, 26);
    open();
    await psaRow('CW-1');
    tickets = tickets.slice(0, 25);
    const emptyTexts: string[] = [];
    const seen = new MutationObserver(() => {
      if (screen.queryByText('No PSA tickets') || screen.queryByText(/matches? your search|No tickets match/)) emptyTexts.push('empty');
    });
    seen.observe(document.body, { subtree: true, childList: true, characterData: true });
    fireEvent.click(screen.getByTestId('psa-tickets-pager-next'));
    await waitFor(() => expect(ticketReads().filter((url) => url.includes('page=1&'))).toHaveLength(2));
    await waitFor(() => expect(window.location.hash).not.toContain('tickets.page=2'));
    await psaRow('CW-25');
    seen.disconnect();
    expect(emptyTexts).toEqual([]);
  });

  it('keeps the page and the status after a connection was paused, and reads the tickets again once', async () => {
    open({ 'tickets.page': '2' }, 'created');
    await psaRow('CW-26');
    const before = ticketReads().length;
    fireEvent.click(psaRowAction(await psaRow('CW Prod'), 'Pause')!);
    await waitFor(() => expect(ticketReads()).toHaveLength(before + 1));
    expect(ticketReads().at(-1)).toMatch(/page=2&.*createState=created/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ticketReads()).toHaveLength(before + 1);
    expect(shown()).toContain('CW-26');
  });
});

describe('PSA alert tickets on one page', () => {
  it('searches all of them, and says so', async () => {
    tickets = tickets.slice(0, 3);
    open();
    await psaRow('CW-1');
    expect(search()).toHaveAccessibleName('Search tickets');
    fireEvent.change(search(), { target: { value: 'CW-2' } });
    expect(screen.getByTestId('psa-tickets-found')).toHaveTextContent('1 of 3 tickets');
    expect(shown()).toEqual(['CW-2']);
    fireEvent.change(search(), { target: { value: 'zzz' } });
    fireEvent.click(screen.getByTestId('psa-tickets-no-match-clear-filters'));
    expect(shown()).toHaveLength(3);
  });
});
