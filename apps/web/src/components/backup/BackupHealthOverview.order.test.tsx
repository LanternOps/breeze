import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BackupHealthOverview from './BackupHealthOverview';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const res = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', headers: new Headers(), json: async () => payload }) as unknown as Response;

type Row = { key: string; name: string; errorsCount: number; health?: string; deviceId?: string };
const full = (o: Row) => ({
  source: 'breeze', providerKey: null, providerLabel: null, orgId: 'org-1', orgName: 'Acme', siteId: 's1', deviceId: o.key,
  computerName: null, osType: 'server', accountType: 'endpoint', status: 'completed', health: 'healthy', recency: 'under_24h',
  covered: true, stale: false, lastSuccessAt: null, lastSessionAt: null, selectedBytes: null, usedBytes: null, dataSources: [],
  history28d: [], agentOnline: true, ...o,
});
const summary = {
  endpoints: { total: 10, covered: 6, uncovered: 4 }, providerOnly: 0, m365Accounts: 0,
  byStatus: { completed: 6 }, byHealth: { healthy: 6, warning: 0, critical: 0, unknown: 0 },
  byRecency: { under_24h: 6, under_48h: 0, over_48h: 0, never: 0 },
};

/** 450 machines: the higher the number, the fewer the faults. */
const FLEET: Row[] = Array.from({ length: 450 }, (_, i) => ({ key: `d${i + 1}`, name: `PC-${String(i + 1).padStart(3, '0')}`, errorsCount: 450 - i }));
const askedOf = (url: unknown) => Object.fromEntries(new URLSearchParams(String(url).split('?')[1]));
/** A chosen order is saved for the person as well, with a request of its own. */
const reads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/backup/health/devices?')).map(([url]) => askedOf(url));

/** A server that sorts: 200 rows at a time, and a cursor that belongs to one order. */
const sorting = (fleet = FLEET) => async (url: unknown): Promise<Response> => {
  const { sort, order, cursor, orgId } = askedOf(url);
  const by = `${sort}.${order}`;
  if (cursor && !cursor.startsWith(`${by}@`)) return res({ error: 'The cursor belongs to another order', code: 'cursor_order_mismatch' }, 400);
  const sorted = [...fleet].sort((a, b) => (sort === 'errors' ? a.errorsCount - b.errorsCount : a.name.localeCompare(b.name)) * (order === 'desc' ? -1 : 1));
  const from = cursor ? Number(cursor.split('@')[1]) : 0;
  const next = from + 200 < sorted.length ? `${by}@${from + 200}` : null;
  return res({ data: { rows: sorted.slice(from, from + 200).map((r) => full({ ...r, name: orgId === 'org-2' ? `B-${r.name}` : r.name })), summary, nextCursor: next, orderedBy: { sort, order } } });
};
/** The server before: it knows no `sort`, so it answers in its own order and names none. */
const older = async (url: unknown): Promise<Response> => {
  const from = Number(askedOf(url).cursor ?? 0);
  return res({ data: { rows: FLEET.slice(from, from + 200).map(full), summary, nextCursor: from + 200 < FLEET.length ? String(from + 200) : null } });
};

const names = () => within(screen.getByTestId('backup-health-table')).getAllByTestId(/^backup-health-device-link-/).map((el) => el.textContent);
const hash = () => decodeURIComponent(window.location.hash);
const sortBy = (id: string) => fireEvent.click(screen.getByTestId(`backup-health-table-sort-${id}`));
/** The next request is answered by hand. */
const held = () => {
  let answer!: (r: Response) => void;
  fetchMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  return (r: Response) => act(async () => answer(r));
};
const signIn = (lists?: object) => useAuthStore.setState({ user: { id: 'u1', permissions: [], preferences: { lists } } as never, preferencesUnread: false } as never);

beforeEach(() => {
  fetchMock.mockReset();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/backup');
  signIn();
  fetchMock.mockImplementation(sorting());
});
afterEach(() => useAuthStore.setState({ user: null } as never));

describe('Backup health: the server sorts the list', () => {
  it('sorts by a click on a head while only a part is loaded, over all rows and not over the part', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    expect(screen.getByTestId('backup-health-load-more')).toBeInTheDocument();
    sortBy('errors');
    // The machine with the fewest faults was not among the rows that were loaded.
    await waitFor(() => expect(names()[0]).toBe('PC-450'));
    expect(reads().at(-1)).toMatchObject({ sort: 'errors', order: 'asc' });
    expect(reads().at(-1)).not.toHaveProperty('cursor');
    expect(hash()).toContain('health.sort=errors.asc');
    sortBy('errors');
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    expect(hash()).toContain('health.sort=errors.desc');
    expect(reads()).toHaveLength(3);
  });

  it('says how much is loaded, and nothing about a sort that has to wait', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    expect(await screen.findByTestId('backup-health-cut')).toHaveTextContent('Not everything is loaded yet (rows so far: 200).');
    expect(screen.getByTestId('backup-health-cut')).not.toHaveTextContent('sorted');
    expect(screen.queryByTestId('backup-health-table-sort-disabled-status')).toBeNull();
  });

  it('starts at the first page in another order, and the page is in the address', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    fireEvent.click(screen.getByTestId('backup-health-pager-next'));
    expect(hash()).toContain('health.page=2');
    expect(names()[0]).toBe('PC-051');
    sortBy('errors');
    await waitFor(() => expect(names()[0]).toBe('PC-450'));
    expect(hash()).not.toContain('health.page=2');
  });

  it('opens a link in its order and on its page, with one read for each part it needs', async () => {
    window.history.replaceState(null, '', '/backup#health.sort=errors.asc&health.page=5&health.size=50');
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-250'));
    expect(reads().map(({ sort, order, cursor }) => [sort, order, cursor])).toEqual([['errors', 'asc', undefined], ['errors', 'asc', 'errors.asc@200']]);
  });

  it('reads the list once for a person who keeps an order of their own', async () => {
    signIn({ 'backup-health': { v: 1, columns: [], pageSize: 50, sort: { key: 'errors', dir: 'asc' } } });
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-450'));
    expect(reads()).toHaveLength(1);
    expect(screen.queryByTestId('backup-health-order-applied')).toBeNull();
  });

  it('goes on in the chosen order with "Load more"', async () => {
    window.history.replaceState(null, '', '/backup#health.sort=errors.asc&health.size=200');
    render(<BackupHealthOverview orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('backup-health-load-more'));
    await waitFor(() => expect(reads().at(-1)).toMatchObject({ cursor: 'errors.asc@200', sort: 'errors' }));
    await waitFor(() => expect(screen.getByTestId('backup-health-pager-range')).toHaveTextContent('400'));
    expect(names()[0]).toBe('PC-450');
  });

  it('keeps the rows while the other order is read, and shows only the newest order', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    const first = held();
    sortBy('errors');
    expect(names()[0]).toBe('PC-001');
    expect(screen.getByTestId('backup-health-load-more')).toBeDisabled();
    const second = held();
    sortBy('device');
    sortBy('device');
    await second(await sorting()('/x?sort=device&order=asc'));
    await waitFor(() => expect(names()[0]).toBe('PC-450'));
    expect(hash()).toContain('device.desc');
    // The oldest answer comes last: its rows would begin with another machine.
    await first(res({ data: { rows: [full({ key: 'late', name: 'LATE', errorsCount: 0 })], summary, nextCursor: null, orderedBy: { sort: 'errors', order: 'asc' } } }));
    expect(names()[0]).toBe('PC-450');
  });

  it('shows the error and no row in a wrong order when the read of an order fails', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    fetchMock.mockResolvedValueOnce(res({}, 500));
    sortBy('errors');
    const failed = await screen.findByTestId('backup-health-error');
    expect(screen.queryByText('PC-001')).toBeNull();
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(names()[0]).toBe('PC-450'));
  });

  it('starts at page one also when that happens while a link to a later page is being read', async () => {
    window.history.replaceState(null, '', '/backup#health.page=5');
    fetchMock.mockImplementationOnce(sorting());
    fetchMock.mockResolvedValueOnce(res({ error: 'The cursor belongs to another order', code: 'cursor_order_mismatch' }, 400));
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    expect(reads()).toHaveLength(3);
    expect(hash()).not.toContain('health.page');
  });

  it('starts again at page one when the server refuses the cursor as one of another order', async () => {
    window.history.replaceState(null, '', '/backup#health.page=4&health.size=50');
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-151'));
    fetchMock.mockResolvedValueOnce(res({ error: 'The cursor belongs to another order', code: 'cursor_order_mismatch' }, 400));
    fetchMock.mockClear();
    fireEvent.click(screen.getByTestId('backup-health-load-more'));
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    expect(reads().map((r) => r.cursor)).toEqual(['device.asc@200', undefined]);
    expect(hash()).not.toContain('health.page=4');
    expect(screen.queryByTestId('backup-health-error')).toBeNull();
  });

  it('shows another refusal of a page as an error', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    fetchMock.mockResolvedValueOnce(res({ error: 'Invalid cursor' }, 400));
    fireEvent.click(screen.getByTestId('backup-health-load-more'));
    expect(await screen.findByTestId('backup-health-error')).toBeInTheDocument();
    expect(names()[0]).toBe('PC-001');
  });

  it('drops the late order of the organization before', async () => {
    const { rerender } = render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    const late = held();
    sortBy('errors');
    rerender(<BackupHealthOverview orgId="org-2" />);
    await waitFor(() => expect(names()[0]).toBe('B-PC-450'));
    await late(await sorting()('/x?sort=errors&order=asc'));
    expect(names()[0]).toBe('B-PC-450');
  });

  it('follows the order of the address on Back', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    act(() => {
      window.history.replaceState(null, '', '/backup#health.sort=errors.asc');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(names()[0]).toBe('PC-450'));
  });
});

describe('Backup health with a server that does not sort', () => {
  beforeEach(() => { fetchMock.mockImplementation(older); });

  it('offers no sort before everything is loaded, then sorts here without another read', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    expect(await screen.findByTestId('backup-health-cut')).toHaveTextContent('The rows can be sorted once all are loaded.');
    expect(screen.getByTestId('backup-health-table-sort-disabled-errors')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('backup-health-load-more'));
    await waitFor(() => expect(reads()).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId('backup-health-load-more')).toBeEnabled());
    fireEvent.click(screen.getByTestId('backup-health-load-more'));
    await waitFor(() => expect(screen.queryByTestId('backup-health-cut')).toBeNull());
    sortBy('errors');
    expect(names()[0]).toBe('PC-450');
    await act(async () => {});
    expect(reads()).toHaveLength(3);
  });

  it('starts at page one when the server is updated while the page is open, and claims no complete list', async () => {
    signIn({ 'backup-health': { v: 1, columns: [], pageSize: 50, sort: { key: 'errors', dir: 'asc' } } });
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    // The new server does not take the cursor of the old one.
    fetchMock.mockImplementation(sorting());
    fireEvent.click(screen.getByTestId('backup-health-load-more'));
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    await waitFor(() => expect(screen.getByTestId('backup-health-cut')).toHaveTextContent('Not everything is loaded yet (rows so far: 200).'));
    expect(screen.getByTestId('backup-health-cut')).not.toHaveTextContent('sorted');
    expect(screen.queryByTestId('backup-health-order-applied')).toBeNull();
    sortBy('errors');
    await waitFor(() => expect(names()[0]).toBe('PC-450'));
  });

  it('goes on through a list that the server gives without an order, with the cursor of that list', async () => {
    window.history.replaceState(null, '', '/backup#health.sort=errors.asc&health.size=50');
    render(<BackupHealthOverview orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('backup-health-load-more'));
    await waitFor(() => expect(screen.getByTestId('backup-health-cut')).toHaveTextContent('400'));
    expect(reads().map((r) => [Boolean(r.sort), r.cursor])).toEqual([[true, undefined], [true, '200']]);
  });

  it('shows no row of the former order when the server is updated during a read and the order changes before the answer', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).startsWith('/backup/health') ? res({ data: { rows: FLEET.slice(0, 200).map(full), summary, nextCursor: null } }) : res({})));
    const view = render(<BackupHealthOverview orgId="org-1" readAgain={0} />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    const late = held();
    view.rerender(<BackupHealthOverview orgId="org-1" readAgain={1} />);
    fetchMock.mockImplementation(sorting());
    sortBy('errors');
    expect(reads().at(-1)).toMatchObject({ sort: 'device' });
    const next = held();
    await late(await sorting()('/x?sort=device&order=asc'));
    expect(reads().at(-1)).toMatchObject({ sort: 'errors', order: 'asc' });
    // Until the right answer is there, the rows are the ones that were sorted here.
    expect(names()[0]).toBe('PC-200');
    await next(await sorting()('/x?sort=errors&order=asc'));
    expect(names()[0]).toBe('PC-450');
    expect(reads()).toHaveLength(3);
  });
});

describe('Backup health: a match that lies far behind in a long list', () => {
  const answer = (rows: Row[], nextCursor: string | null) => res({ data: { rows: rows.map(full), summary, nextCursor, barFilters: true } });
  const late: Row = { key: 'late', name: 'LATE', errorsCount: 0 };
  const open = () => {
    window.history.replaceState(null, '', '/backup#health.health=critical');
    return render(<BackupHealthOverview orgId="org-1" />);
  };

  it('goes on reading until a device is found, and says meanwhile that it is still looking', async () => {
    fetchMock.mockResolvedValueOnce(answer([], 'c1')).mockResolvedValueOnce(answer([], 'c2'));
    const last = held();
    open();
    expect(await screen.findByTestId('backup-health-looking')).toHaveTextContent('Still looking for matching devices');
    expect(screen.queryByText('No devices match these filters.')).toBeNull();
    await last(answer([late], null));
    expect(names()).toEqual(['LATE']);
    expect(reads().map((r) => r.cursor)).toEqual([undefined, 'c1', 'c2']);
    expect(screen.queryByTestId('backup-health-looking')).toBeNull();
  });

  it('says that no device matches once the list is at its end', async () => {
    fetchMock.mockResolvedValueOnce(answer([], 'c1')).mockResolvedValueOnce(answer([], null));
    open();
    expect(await screen.findByText('No devices match these filters.')).toBeInTheDocument();
    expect(reads()).toHaveLength(2);
    expect(screen.queryByTestId('backup-health-looking')).toBeNull();
    expect(screen.queryByTestId('backup-health-cut')).toBeNull();
  });

  it('offers Retry when a read on the way fails, and goes on where it stopped', async () => {
    fetchMock.mockResolvedValueOnce(answer([], 'c1')).mockResolvedValueOnce(res({}, 500));
    open();
    const failed = await screen.findByTestId('backup-health-error');
    expect(screen.queryByText('No devices match these filters.')).toBeNull();
    // The counts of the first answer stay.
    expect(screen.getByTestId('backup-health-coverage')).toHaveTextContent('6 of 10');
    expect(screen.queryByTestId('backup-health-cut')).toBeNull();
    fetchMock.mockResolvedValueOnce(answer([late], null));
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(names()).toEqual(['LATE']));
    expect(reads().map((r) => r.cursor)).toEqual([undefined, 'c1', 'c1']);
    expect(screen.queryByTestId('backup-health-error')).toBeNull();
  });

  it('keeps the rows that were found when a later page of the same link fails', async () => {
    window.history.replaceState(null, '', '/backup#health.page=5&health.size=50');
    fetchMock.mockImplementationOnce(sorting()).mockResolvedValueOnce(res({}, 500));
    render(<BackupHealthOverview orgId="org-1" />);
    const failed = await screen.findByTestId('backup-health-error');
    expect(screen.getByTestId('backup-health-cut')).toHaveTextContent('rows so far: 200');
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('backup-health-cut')).toHaveTextContent('rows so far: 400'));
    expect(reads().map((r) => r.cursor)).toEqual([undefined, 'device.asc@200', 'device.asc@200']);
  });

  it('"Load more" goes on to the next device that matches', async () => {
    fetchMock.mockResolvedValueOnce(answer([{ ...late, key: 'first', name: 'FIRST' }], 'c1'));
    open();
    const more = await screen.findByTestId('backup-health-load-more');
    fetchMock.mockResolvedValueOnce(answer([], 'c2')).mockResolvedValueOnce(answer([late], null));
    fireEvent.click(more);
    await waitFor(() => expect(names()).toEqual(['FIRST', 'LATE']));
  });

  it('stops looking when another filter is chosen', async () => {
    fetchMock.mockResolvedValueOnce(answer([], 'c1'));
    const old = held();
    open();
    await screen.findByTestId('backup-health-looking');
    fetchMock.mockResolvedValueOnce(answer([late], null));
    fireEvent.change(screen.getByTestId('backup-health-filter-health'), { target: { value: 'warning' } });
    await waitFor(() => expect(names()).toEqual(['LATE']));
    await old(answer([], 'c9'));
    expect(reads()).toHaveLength(3);
    expect(names()).toEqual(['LATE']);
    expect(screen.queryByTestId('backup-health-looking')).toBeNull();
  });

  it('stops looking when the page is left', async () => {
    fetchMock.mockResolvedValueOnce(answer([], 'c1'));
    const old = held();
    const view = open();
    await screen.findByTestId('backup-health-looking');
    view.unmount();
    await old(answer([], 'c2'));
    expect(reads()).toHaveLength(2);
  });

  it('does not ask for the same place again and again when a server gives one cursor twice', async () => {
    fetchMock.mockImplementation(async () => answer([], 'c1'));
    open();
    expect(await screen.findByTestId('backup-health-error')).toBeInTheDocument();
    expect(reads()).toHaveLength(2);
  });
});

describe('Backup health and the person who is signed in', () => {
  const as = (id: string | null) => act(async () => useAuthStore.setState({ user: id && { id, permissions: [{ resource: 'devices', action: 'execute' }] } } as never));
  const rowsShown = () => screen.queryAllByTestId(/^backup-health-device-link-/);

  it('shows the rows and the ticks of one person to nobody else', async () => {
    await as('u1');
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    fireEvent.click(screen.getByTestId('backup-health-table-row-d1').querySelector('input[type="checkbox"]')!);
    expect(screen.getByTestId('backup-health-bulk')).toBeInTheDocument();
    const answer = held();
    await as('u2');
    expect(rowsShown()).toHaveLength(0);
    expect(screen.queryByTestId('backup-health-coverage')).toBeNull();
    expect(reads()).toHaveLength(2);
    await answer(await sorting()('/x?sort=device&order=asc&orgId=org-2'));
    expect(names()[0]).toBe('B-PC-001');
    expect(screen.queryByTestId('backup-health-bulk')).toBeNull();
  });

  it('drops an answer that comes after the person changed', async () => {
    const late = held();
    render(<BackupHealthOverview orgId="org-1" />);
    const answer = held();
    await as('u2');
    await late(await sorting()('/x?sort=device&order=asc'));
    expect(rowsShown()).toHaveLength(0);
    await answer(await sorting()('/x?sort=device&order=asc&orgId=org-2'));
    expect(names()[0]).toBe('B-PC-001');
  });

  it('shows nothing and asks for nothing while nobody is signed in', async () => {
    render(<BackupHealthOverview orgId="org-1" />);
    await waitFor(() => expect(names()[0]).toBe('PC-001'));
    await as(null);
    expect(rowsShown()).toHaveLength(0);
    expect(reads()).toHaveLength(1);
  });

  it('reads once, and keeps the page of the address, on a page that the server drew without a person', async () => {
    window.history.replaceState(null, '', '/backup#health.page=2&health.size=50');
    const signedIn = useAuthStore.getState();
    useAuthStore.setState(useAuthStore.getInitialState(), true);
    const html = renderToString(<BackupHealthOverview orgId="org-1" />);
    useAuthStore.setState(signedIn, true);
    const container = document.body.appendChild(document.createElement('div'));
    container.innerHTML = html;
    render(<BackupHealthOverview orgId="org-1" />, { container, hydrate: true });
    await waitFor(() => expect(names()[0]).toBe('PC-051'));
    expect(reads()).toHaveLength(1);
  });
});
