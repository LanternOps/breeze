import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SessionHistory from './SessionHistory';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const claims = vi.hoisted(() => ({ scope: 'organization' as string | null }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims }),
  getJwtClaims: () => claims,
}));

const fetchMock = vi.mocked(fetchWithAuth);

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  deviceId: `device-${id}`,
  userId: 'user-1',
  type: 'terminal',
  status: 'disconnected',
  startedAt: '2026-02-08T10:00:00.000Z',
  durationSeconds: 60,
  bytesTransferred: null,
  createdAt: '2026-02-08T10:00:00.000Z',
  device: { hostname: `host-${id}`, osType: 'linux' },
  user: { name: 'Alex', email: 'alex@example.com' },
  ...over,
});
const answer = (rows: unknown[], total = rows.length, stats: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({
    data: rows,
    pagination: { page: 1, limit: 25, total },
    stats: { totalSessions: total, totalDurationSeconds: 7200, avgDurationSeconds: 90, totalBytesTransferred: 2048, ...stats },
  }));
const lastQuery = () => new URL(String(fetchMock.mock.calls.at(-1)![0]), 'http://x').searchParams;

beforeEach(() => {
  window.history.replaceState(null, '', window.location.pathname);
  fetchMock.mockReset();
  claims.scope = 'organization';
});
afterEach(() => vi.useRealTimers());

describe('SessionHistory in the address', () => {
  afterEach(() => { window.location.hash = ''; });

  it('opens a link with its filters and page, in one request', async () => {
    window.location.hash = '#q=desk&page=2&type=desktop&date=week';
    fetchMock.mockImplementation(async () => answer([row('a')], 60));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(lastQuery())).toMatchObject({ search: 'desk', page: '2', type: 'desktop', startDate: expect.any(String) });
    expect(screen.getByRole('searchbox')).toHaveValue('desk');
  });

  it('writes filters and page, and starts at page 1 after another filter', async () => {
    fetchMock.mockImplementation(async () => answer([row('a')], 60));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    fireEvent.click(screen.getByTestId('session-history-pager-next'));
    await waitFor(() => expect(window.location.hash).toBe('#page=2'));
    fireEvent.change(screen.getByLabelText('Session type'), { target: { value: 'terminal' } });
    await waitFor(() => expect(window.location.hash).toBe('#type=terminal'));
    await waitFor(() => expect(lastQuery().get('page')).toBe('1'));
  });

  it('shows the user a link filters by, who can be the only one in the list', async () => {
    claims.scope = 'system';
    window.location.hash = '#user=0a1b2c3d-0000-4000-8000-000000000001';
    fetchMock.mockImplementation(async () => answer([row('a', { userId: '0a1b2c3d-0000-4000-8000-000000000001' })]));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    expect(lastQuery().get('userId')).toBe('0a1b2c3d-0000-4000-8000-000000000001');
    const select = screen.getByLabelText('User');
    expect(select).toHaveValue('0a1b2c3d-0000-4000-8000-000000000001');
    fireEvent.change(select, { target: { value: 'all' } });
    await waitFor(() => expect(window.location.hash).toBe(''));
  });

  it('filters by status and sorts on the server, and keeps both in the address', async () => {
    fetchMock.mockImplementation(async () => answer([row('a')], 60));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'failed' } });
    await waitFor(() => expect(lastQuery().get('status')).toBe('failed'));
    fireEvent.click(await screen.findByRole('button', { name: 'Sort by Duration' }));
    await waitFor(() => expect(Object.fromEntries(lastQuery())).toMatchObject({ status: 'failed', sort: 'duration', dir: 'desc' }));
    expect(window.location.hash).toBe('#sort=duration.desc&status=failed');
    fireEvent.click(await screen.findByRole('button', { name: 'Sort by Duration, Descending' }));
    await waitFor(() => expect(lastQuery().get('dir')).toBe('asc'));
    fireEvent.click(await screen.findByRole('button', { name: 'Sort by Device' }));
    await waitFor(() => expect(Object.fromEntries(lastQuery())).toMatchObject({ sort: 'device', dir: 'asc' }));
  });

  it('opens a link with its sort and status', async () => {
    window.location.hash = '#sort=started.asc&status=disconnected';
    fetchMock.mockImplementation(async () => answer([row('a')]));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(lastQuery())).toMatchObject({ sort: 'started', dir: 'asc', status: 'disconnected' });
  });

  it('names the organization of the device when all organizations are shown', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
    fetchMock.mockImplementation(async () => answer([row('a', { device: { hostname: 'host-a', osType: 'linux', orgId: 'org-1', orgName: 'Contoso' } })]));
    render(<SessionHistory />);
    expect(await screen.findByText('Contoso')).toBeInTheDocument();
  });

  it('ignores what no filter has', async () => {
    window.location.hash = '#type=nonsense&status=active&sort=color.asc&date=soon&page=x';
    fetchMock.mockImplementation(async () => answer([row('a')]));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    expect(Object.fromEntries(lastQuery())).toEqual({ limit: '25', page: '1' });
  });

  it('gives no duration without a session', async () => {
    fetchMock.mockImplementation(async () => answer([], 0, { totalDurationSeconds: 0, avgDurationSeconds: 0 }));
    render(<SessionHistory />);
    const stats = await screen.findByTestId('session-stats');
    expect(stats).not.toHaveTextContent('<1s');
    expect(stats).toHaveTextContent('Total DurationNone');
    expect(stats).toHaveTextContent('Average Duration—Not applicable');
    expect(stats).toHaveTextContent('Data TransferredNone');
  });
});

describe('SessionHistory and the organization in the header', () => {
  it('reads the list again from its first page when another organization is chosen', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a' });
    fetchMock.mockImplementation(async () => answer([row('a')], 60));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    await waitFor(() => expect(lastQuery().get('page')).toBe('2'));

    fetchMock.mockImplementation(async () => answer([row('b')]));
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
    await screen.findByText('host-b');
    expect(lastQuery().get('page')).toBe('1');
    expect(screen.queryByText('host-a')).toBeNull();
    expect(window.location.hash).toBe('');
  });

  it('keeps the page of a link when the first organization arrives after the page', async () => {
    window.location.hash = '#page=2&type=desktop';
    useOrgStore.setState({ currentOrgId: null });
    fetchMock.mockImplementation(async () => answer([row('a')], 60));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    act(() => useOrgStore.setState({ currentOrgId: 'org-a' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await screen.findByText('host-a');
    expect(Object.fromEntries(lastQuery())).toMatchObject({ type: 'desktop', page: '2' });
    expect(window.location.hash).toBe('#page=2&type=desktop');
  });
});

describe('SessionHistory when the sessions cannot be read', () => {
  it.each([
    ['a refused read', () => Promise.resolve(new Response(JSON.stringify({ error: 'The database is busy.' }), { status: 500 }))],
    ['a lost connection', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('%s: an error with Retry, no totals and no "no sessions"', async (_name, respond) => {
    fetchMock.mockImplementationOnce(respond as never);
    render(<SessionHistory />);
    await screen.findByTestId('session-history-error');
    expect(screen.queryByText('No Sessions')).toBeNull();
    expect(screen.queryByTestId('session-stats')).toBeNull();

    fetchMock.mockResolvedValueOnce(answer([row('a')]));
    fireEvent.click(screen.getByTestId('session-history-error-retry'));
    expect(await screen.findByText('host-a')).toBeInTheDocument();
    expect(screen.getByTestId('session-stats')).toBeInTheDocument();
  });

  it('a refusal says so and offers no Retry', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Access denied' }), { status: 403 }));
    render(<SessionHistory />);
    expect(await screen.findByTestId('session-history-error')).toHaveTextContent('Access denied');
    expect(screen.queryByTestId('session-history-error-retry')).toBeNull();
  });
});

describe('SessionHistory totals and filters cover every session', () => {
  it('shows the totals of the server, not of the rows on the page', async () => {
    fetchMock.mockResolvedValue(answer([row('a')], 340));
    render(<SessionHistory />);
    const stats = await screen.findByTestId('session-stats');
    expect(stats).toHaveTextContent('340');
    expect(stats).toHaveTextContent('2h 0m');
    expect(stats).toHaveTextContent('1m 30s');
    expect(stats).toHaveTextContent('2.0 KB');
  });

  it('asks the server for the next page', async () => {
    fetchMock.mockResolvedValueOnce(answer([row('a')], 60));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    fetchMock.mockResolvedValueOnce(answer([row('b')], 60));
    fireEvent.click(screen.getByTestId('session-history-pager-next'));
    expect(await screen.findByText('host-b')).toBeInTheDocument();
    expect(lastQuery().get('page')).toBe('2');
    expect(screen.queryByText('host-a')).toBeNull();
  });

  it('sends the search and the type, from page 1', async () => {
    fetchMock.mockImplementation(async () => answer([row('a')], 60));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    fireEvent.click(screen.getByTestId('session-history-pager-next'));
    await waitFor(() => expect(lastQuery().get('page')).toBe('2'));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: ' desk ' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Session type' }), { target: { value: 'desktop' } });
    await waitFor(() => expect(lastQuery().get('search')).toBe('desk'));
    expect(lastQuery().get('type')).toBe('desktop');
    expect(lastQuery().get('page')).toBe('1');
  });

  it('a late answer to an older filter does not replace the newer one', async () => {
    const slow = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(slow.promise);
    render(<SessionHistory />);
    fetchMock.mockResolvedValueOnce(answer([row('new')]));
    fireEvent.change(screen.getByRole('combobox', { name: 'Session type' }), { target: { value: 'desktop' } });
    await screen.findByText('host-new');
    slow.resolve(answer([row('old')]));
    await Promise.resolve();
    await new Promise((done) => setTimeout(done, 0));
    expect(screen.queryByText('host-old')).toBeNull();
    expect(screen.getByText('host-new')).toBeInTheDocument();
  });

  it('tells "nothing matches" from "no sessions"', async () => {
    fetchMock.mockImplementation(async () => answer([]));
    render(<SessionHistory />);
    await screen.findByText('No Sessions');
    fireEvent.change(screen.getByRole('combobox', { name: 'Session type' }), { target: { value: 'desktop' } });
    fireEvent.click(await screen.findByTestId('session-history-no-match-clear-filters'));
    await screen.findByText('No Sessions');
    expect(lastQuery().get('type')).toBeNull();
  });
});

describe('SessionHistory says whose sessions it lists', () => {
  it('your own ended sessions, without a user filter', async () => {
    fetchMock.mockResolvedValue(answer([row('a')]));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    expect(screen.getByText('Your own remote sessions that have ended')).toBeInTheDocument();
    expect(screen.queryByText(/audit log/i)).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'User' })).toBeNull();
  });

  it('for a platform account, the ended sessions of all users with a user filter that stays', async () => {
    claims.scope = 'system';
    fetchMock.mockImplementation(async () => answer([row('a'), row('b', { userId: 'user-2', user: { name: 'Kim', email: 'kim@example.com' } })]));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    expect(screen.getByText('Ended remote sessions of all users')).toBeInTheDocument();
    fetchMock.mockImplementation(async () => answer([row('b', { userId: 'user-2', user: { name: 'Kim', email: 'kim@example.com' } })]));
    fireEvent.change(screen.getByRole('combobox', { name: 'User' }), { target: { value: 'user-2' } });
    await waitFor(() => expect(lastQuery().get('userId')).toBe('user-2'));
    await screen.findByText('host-b');
    expect(within(screen.getByRole('combobox', { name: 'User' })).getByRole('option', { name: 'Alex' })).toBeInTheDocument();
  });
});

describe('SessionHistory dates are those of the viewer', () => {
  // The suite runs in the zone the runner has, so the days are built from local parts.
  const at = (days: number, hour: number) => {
    const date = new Date();
    date.setDate(date.getDate() + days);
    date.setHours(hour, 5, 0, 0);
    return date.toISOString();
  };

  it('"Today" and "Yesterday" are the local days', async () => {
    fetchMock.mockResolvedValue(answer([row('t', { startedAt: at(0, 0) }), row('y', { startedAt: at(-1, 23) }), row('b', { startedAt: at(-2, 23) })]));
    render(<SessionHistory />);
    expect((await screen.findByText('host-t')).closest('tr')).toHaveTextContent('Today');
    expect(screen.getByText('host-y').closest('tr')).toHaveTextContent('Yesterday');
    expect(screen.getByText('host-b').closest('tr')).not.toHaveTextContent(/Today|Yesterday/);
  });

  it('the day filters ask for local midnight', async () => {
    fetchMock.mockImplementation(async () => answer([row('a')]));
    render(<SessionHistory />);
    await screen.findByText('host-a');
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const before = new Date(midnight);
    before.setDate(before.getDate() - 1);

    fireEvent.change(screen.getByRole('combobox', { name: 'Date range' }), { target: { value: 'today' } });
    await waitFor(() => expect(lastQuery().get('startDate')).toBe(midnight.toISOString()));
    expect(lastQuery().get('endDate')).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Date range' }), { target: { value: 'yesterday' } });
    await waitFor(() => expect(lastQuery().get('startDate')).toBe(before.toISOString()));
    expect(new Date(lastQuery().get('endDate')!).getTime()).toBe(midnight.getTime() - 1);
  });
});

// Rows and sums as `GET /remote/sessions/history` sends them: a row's bytes are
// null for 0 bytes and for no count alike, and the sum and the average of the
// durations are 0, not null, when no session has one.
describe('SessionHistory says why a value is missing', () => {
  const cells = async (over: Record<string, unknown>, stats: Record<string, unknown> = {}) => {
    fetchMock.mockImplementation(async () => answer([row('a', { bytesTransferred: 2048, ...over })], 1, { totalBytesTransferred: 2048, ...stats }));
    render(<SessionHistory />);
    const line = (await screen.findByText('host-a')).closest('tr')!;
    return [...line.querySelectorAll('td')].map((cell) => cell.textContent);
  };

  it('no duration was reported, and the bytes of a row without them are unknown', async () => {
    const line = await cells({ durationSeconds: null, bytesTransferred: null }, { totalDurationSeconds: 0, avgDurationSeconds: 0, totalBytesTransferred: null });
    expect(line.slice(4, 6)).toEqual(['—Not reported', 'Unknown']);
    expect(screen.getByTestId('session-stats')).toHaveTextContent('Total Duration<1sAverage Duration<1sData Transferred—Not reported');
  });

  it('a session of 0 bytes: the row cannot tell, and the total is 0 B', async () => {
    const line = await cells({ durationSeconds: 0, bytesTransferred: null }, { totalDurationSeconds: 0, avgDurationSeconds: 0, totalBytesTransferred: 0 });
    expect(line.slice(4, 6)).toEqual(['<1s', 'Unknown']);
    expect(screen.getByTestId('session-stats')).toHaveTextContent('Data Transferred0 B');
  });

  it('a start it cannot read is unknown', async () => {
    expect((await cells({ startedAt: 'not-a-date' }))[3]).toBe('Unknown');
  });

  it('a user whose record did not come is unknown, in the row and in the user filter', async () => {
    claims.scope = 'system';
    fetchMock.mockImplementation(async () => answer([row('a', { user: { name: null, email: null } }), row('b', { userId: 'user-2' })]));
    render(<SessionHistory />);
    const line = (await screen.findByText('host-a')).closest('tr')!;
    expect(line.querySelectorAll('td')[2]!.textContent).toBe('Unknown');
    const options = [...screen.getByLabelText('User').querySelectorAll('option')].map((o) => o.textContent);
    expect(options).toEqual(['All Users', 'Unknown user', 'Alex']);
  });
});
