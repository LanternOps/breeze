import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PsaConnectionsPage from './PsaConnectionsPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  resolveApiOrigin: vi.fn(() => 'https://example.test'),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: {} }),
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }),
}));
const orgStore = vi.hoisted(() => ({ organizations: [], currentOrgId: null as string | null }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) => selector(orgStore),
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
// The connection list above has a status filter of its own.
const statusFilter = () => within(screen.getByTestId('psa-tickets')).getByRole('combobox', { name: 'Status' });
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
  orgStore.currentOrgId = null;
  tickets = Array.from({ length: 60 }, (_, i) => ticket(i + 1, i === 59 ? 'failed' : 'created'));
  fetchMock.mockReset().mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/psa/tickets')) return answerTickets(url);
    return json({ data: [{ id: 'c1', provider: 'connectwise', name: 'CW Prod', status: 'active' }] });
  });
});

describe('PSA alert tickets with more than one page', () => {
  it('counts all tickets, not the ones on the page, and leads to the older ones', async () => {
    render(<PsaConnectionsPage />);
    await screen.findByText('CW-1');
    expect(screen.getByText('60 tickets')).toBeInTheDocument();
    expect(screen.queryByText(/of 25 tickets/)).toBeNull();
    fireEvent.click(screen.getByTestId('psa-tickets-pager-last'));
    expect(await screen.findByText('CW-60')).toBeInTheDocument();
    expect(screen.queryByText('CW-1')).toBeNull();
  });

  it('says that the search looks at this page only', async () => {
    render(<PsaConnectionsPage />);
    await screen.findByText('CW-1');
    fireEvent.change(screen.getByPlaceholderText('Search this page'), { target: { value: 'CW-60' } });
    expect(screen.getByText('0 of 25 tickets on this page')).toBeInTheDocument();
    expect(screen.getByText(/No ticket on this page matches your search/)).toBeInTheDocument();
  });

  it('filters on the status over all tickets, also one that this page does not hold', async () => {
    render(<PsaConnectionsPage />);
    await screen.findByText('CW-1');
    fireEvent.click(screen.getByTestId('psa-tickets-pager-next'));
    await screen.findByText('CW-26');
    const filter = statusFilter();
    const options = within(filter).getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual(['All statuses', 'Created', 'Failed']);
    fireEvent.change(filter, { target: { value: 'failed' } });
    expect(await screen.findByText('CW-60')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('CW-26')).toBeNull());
    expect(screen.getByText('1 of 1 tickets')).toBeInTheDocument();
    expect(ticketReads().at(-1)).toMatch(/page=1&.*createState=failed/);
  });

  it('keeps the chosen status in the list, and says no match, when its last ticket is gone', async () => {
    render(<PsaConnectionsPage />);
    await screen.findByText('CW-1');
    tickets = tickets.filter((row) => row.createState !== 'failed');
    fireEvent.change(statusFilter(), { target: { value: 'failed' } });
    expect(await screen.findByText('No tickets match your search or filters.')).toBeInTheDocument();
    expect(statusFilter()).toHaveValue('failed');
  });

  it('drops the tickets of the former organization, and a late answer for it', async () => {
    const { rerender } = render(<PsaConnectionsPage />);
    await screen.findByText('CW-1');
    let answerLate!: () => void;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (/tickets\?page=2/.test(String(input))) await new Promise<void>((resolve) => { answerLate = resolve; });
      return base(input, init);
    });
    fireEvent.click(screen.getByTestId('psa-tickets-pager-next'));
    await waitFor(() => expect(answerLate).toBeDefined());
    const former = tickets;
    tickets = [ticket(900)];
    orgStore.currentOrgId = 'org-2';
    rerender(<PsaConnectionsPage embedded />);
    expect(await screen.findByText('CW-900')).toBeInTheDocument();
    tickets = former;
    answerLate();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText('CW-900')).toBeInTheDocument();
    expect(screen.queryByText('CW-26')).toBeNull();
  });
});

describe('PSA alert tickets when something changes', () => {
  it('leads back to the last page when the tickets beyond it are gone', async () => {
    tickets = tickets.slice(0, 26);
    render(<PsaConnectionsPage />);
    await screen.findByText('CW-1');
    tickets = tickets.slice(0, 25);
    fireEvent.click(screen.getByTestId('psa-tickets-pager-next'));
    await waitFor(() => expect(ticketReads().filter((url) => url.includes('page=1&'))).toHaveLength(2));
    expect(await screen.findByText('CW-25')).toBeInTheDocument();
    expect(screen.queryByText('No PSA tickets')).toBeNull();
  });

  it.each([
    ['the total is smaller', 25],
    ['the total still counts them', 26],
  ])('never says that nothing matches while it goes back from a page without rows (%s)', async (_case, total) => {
    tickets = tickets.slice(0, 26);
    render(<PsaConnectionsPage />);
    await screen.findByText('CW-1');
    const base = fetchMock.getMockImplementation()!;
    const waiting: Array<() => void> = [];
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (/tickets\?page=2/.test(url)) return json({ data: [], pagination: { total }, counts: { created: total } });
      if (/tickets\?page=1&/.test(url)) await new Promise<void>((resolve) => { waiting.push(resolve); });
      return base(input, init);
    });
    const emptyTexts: string[] = [];
    const seen = new MutationObserver(() => {
      if (screen.queryByText('No PSA tickets')) emptyTexts.push('No PSA tickets');
      if (screen.queryByText(/matches? your search/)) emptyTexts.push('no match');
    });
    seen.observe(document.body, { subtree: true, childList: true, characterData: true });
    fireEvent.click(screen.getByTestId('psa-tickets-pager-next'));
    await waitFor(() => expect(waiting).toHaveLength(1));
    // The skeleton is drawn after a short wait; the list itself is gone at once.
    expect(screen.queryByTestId('psa-tickets')).toBeNull();
    expect(await screen.findByTestId('psa-tickets-loading')).toBeInTheDocument();
    await act(async () => { waiting.forEach((answer) => answer()); });
    expect(await screen.findByText('CW-25')).toBeInTheDocument();
    seen.disconnect();
    expect(emptyTexts).toEqual([]);
  });

  it('keeps the page and the status after a connection was paused, and reads the tickets again once', async () => {
    render(<PsaConnectionsPage />);
    await screen.findByText('CW-1');
    fireEvent.change(statusFilter(), { target: { value: 'created' } });
    await screen.findByText('59 tickets');
    fireEvent.click(screen.getByTestId('psa-tickets-pager-next'));
    await screen.findByText('CW-26');
    const before = ticketReads().length;
    fireEvent.click(screen.getByRole('button', { name: /^pause$/i }));
    await waitFor(() => expect(ticketReads()).toHaveLength(before + 1));
    expect(ticketReads().at(-1)).toMatch(/page=2&.*createState=created/);
    expect(statusFilter()).toHaveValue('created');
    expect(screen.getByText('CW-26')).toBeInTheDocument();
  });

  it('marks the former rows while the tickets of another status are read', async () => {
    render(<PsaConnectionsPage />);
    const table = (await screen.findByText('CW-1')).closest('[aria-busy]')!;
    expect(table).toHaveAttribute('aria-busy', 'false');
    fireEvent.change(statusFilter(), { target: { value: 'failed' } });
    expect(table).toHaveAttribute('aria-busy', 'true');
    await screen.findByText('CW-60');
    expect(table).toHaveAttribute('aria-busy', 'false');
  });
});

describe('PSA alert tickets on one page', () => {
  it('shows no pager and searches all of them', async () => {
    tickets = tickets.slice(0, 3);
    render(<PsaConnectionsPage />);
    await screen.findByText('CW-1');
    expect(screen.queryByTestId('psa-tickets-pager-range')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Search tickets'), { target: { value: 'CW-2' } });
    expect(screen.getByText('1 of 3 tickets')).toBeInTheDocument();
  });
});
