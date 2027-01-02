import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import AuditLogViewer from './AuditLogViewer';
import { fetchWithAuth } from '../../stores/auth';
import { tableScreen } from '../shared/history/tableScreen.testUtils';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: null }) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const SIZE = 25;

// Line 1 is the newest of the start; 101 and up came in later. The database keeps
// more digits than the answer has: half a millisecond is lost in it.
const storedAt = (n: number) => Date.parse('2026-10-01T12:00:00.000Z') + (n > 100 ? n - 100 : -n) * 1000 + 0.5;
const entry = (n: number) => ({
  id: `e${n}`,
  timestamp: new Date(storedAt(n)).toISOString(),
  user: { name: `Person ${n}`, email: '', role: 'user' },
  action: 'user.login',
  resource: 'Item',
  resourceType: 'user',
  details: '{}',
  changes: { before: {}, after: {} },
});
const respond = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

/** A trail of `size` lines, newest first, paged and counted as the API does it. */
let trail: number[] = [];
const answer = (url: string): Response => {
  const [path, search] = url.split('?');
  if (!path!.startsWith('/audit-logs')) return respond({ data: [] });
  const query = new URLSearchParams(search);
  const from = (Number(query.get('page')) - 1) * SIZE;
  const until = query.has('to') ? Date.parse(query.get('to')!) : Infinity;
  const found = trail.filter((n) => storedAt(n) <= until);
  // The search does not know `skipCount`.
  const total = query.get('skipCount') === 'true' && path !== '/audit-logs/search' ? -1 : found.length;
  return respond({
    data: found.slice(from, from + SIZE).map(entry),
    pagination: { total, totalPages: total < 0 ? -1 : Math.ceil(total / SIZE) },
  });
};
const range = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, i) => first + i);
const people = () => tableScreen.getAllByText(/^Person /).map((node) => Number(node.textContent!.slice(7)));
const listQueries = () => fetchMock.mock.calls
  .map(([url]) => String(url))
  .filter((url) => /^\/audit-logs(\/search)?\?/.test(url))
  .map((url) => new URLSearchParams(url.split('?')[1]));
const pagesRead = () => listQueries().map((query) => query.get('page'));
const more = () => screen.getByRole('button', { name: 'Load more' });

beforeEach(() => {
  window.history.replaceState(null, '', '/audit');
  trail = range(1, 60);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) => answer(String(url)));
});

describe('the audit trail loads more', () => {
  it('adds the next lines below the ones shown, until there are none', async () => {
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person 25');
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    expect(screen.getByTestId('audit-shown')).toHaveTextContent('Showing 25');

    fireEvent.click(more());
    await tableScreen.findByText('Person 50');
    expect(people()).toEqual(range(1, 50));
    expect(screen.getByTestId('audit-shown')).toHaveTextContent('Showing 50 of 60');

    fireEvent.click(more());
    await tableScreen.findByText('Person 60');
    expect(people()).toEqual(range(1, 60));
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(listQueries().map((query) => query.get('skipCount'))).toEqual(['true', null, 'true']);
  });

  it('reaches the oldest line also when new ones came in after the count', async () => {
    trail = range(1, 75);
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person 25');
    fireEvent.click(more());
    await tableScreen.findByText('Person 50');
    trail = [102, 101, ...trail];
    fireEvent.click(more());
    await tableScreen.findByText('Person 73');
    while (screen.queryByRole('button', { name: 'Load more' })) {
      const reads = listQueries().length;
      fireEvent.click(more());
      await waitFor(() => expect(listQueries().length).toBe(reads + 1));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Loading more…' })).toBeNull());
    }
    expect(people()).toEqual(range(1, 75));
    expect(screen.getByTestId('audit-shown')).toHaveTextContent('Showing 75 of 75');
  });

  it('puts no newer line below an older one', async () => {
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person 25');
    trail = [...range(101, 130).reverse(), ...trail];
    fireEvent.click(more());
    await waitFor(() => expect(people().length).toBeGreaterThan(25));
    expect(people()).toEqual(range(1, 50));
    const [first, second] = listQueries();
    expect(first!.has('to')).toBe(false);
    expect(second!.get('to')).toBe('2026-10-01T11:59:59.001Z');
  });

  it('keeps an earlier end that the person chose', async () => {
    trail = range(1, 60);
    window.history.replaceState(null, '', '/audit#range=custom&to=2026-09-30');
    fetchMock.mockImplementation(async () => respond({ data: range(1, 25).map(entry), pagination: { total: 60, totalPages: 3 } }));
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person 25');
    fireEvent.click(more());
    await waitFor(() => expect(listQueries()).toHaveLength(2));
    expect(listQueries()[1]!.get('to')).toBe(listQueries()[0]!.get('to'));
  });

  it('a text search is restored with three reads at most, a list with all of them, and both show each read as it comes', async () => {
    trail = range(1, 100);
    const waiting: (() => void)[] = [];
    const held = () => fetchMock.mockImplementation((url) => (String(url).startsWith('/audit-logs')
      ? new Promise((resolve) => { waiting.push(() => resolve(answer(String(url)))); })
      : Promise.resolve(answer(String(url)))));
    const next = async (reads: number) => {
      await waitFor(() => expect(waiting).toHaveLength(reads));
      await act(async () => { waiting[reads - 1]!(); });
    };
    held();
    window.history.replaceState(null, '', '/audit#q=x&page=20');
    const search = render(<AuditLogViewer />);
    await next(1);
    expect(people()).toEqual(range(1, 25));
    expect(screen.getByTestId('audit-load-more')).toHaveAttribute('aria-disabled', 'true');
    await next(2);
    expect(people()).toEqual(range(1, 50));
    await next(3);
    expect(people()).toEqual(range(1, 75));
    expect(waiting).toHaveLength(3);
    expect(screen.getByTestId('audit-load-more')).toHaveAttribute('aria-disabled', 'false');
    expect(window.location.hash).toBe('#q=x&page=3');

    search.unmount();
    waiting.length = 0;
    window.history.replaceState(null, '', '/audit#page=4');
    render(<AuditLogViewer />);
    for (const read of [1, 2, 3, 4]) {
      await next(read);
      expect(people()).toEqual(range(1, read * 25));
    }
  });

  it('a further read that fails keeps the lines and can be tried again', async () => {
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person 25');
    fetchMock.mockImplementationOnce(async () => respond({ error: 'boom' }, 500));
    fireEvent.click(more());
    expect(await screen.findByTestId('audit-more-error')).toBeInTheDocument();
    expect(people()).toEqual(range(1, 25));
    expect(screen.queryByTestId('audit-error')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await tableScreen.findByText('Person 50');
    expect(people()).toEqual(range(1, 50));
    expect(screen.queryByTestId('audit-more-error')).toBeNull();
  });

  it('an answer that comes after the page was left does not touch the address of the next one', async () => {
    window.history.replaceState(null, '', '/audit#q=printer');
    let finish!: () => void;
    fetchMock.mockImplementation((url) => new Promise((resolve) => { finish = () => resolve(answer(String(url))); }));
    const { unmount } = render(<AuditLogViewer />);
    await waitFor(() => expect(listQueries()).toHaveLength(1));
    unmount();
    window.history.replaceState(null, '', '/devices');
    await act(async () => { finish(); });
    expect(window.location.pathname + window.location.hash).toBe('/devices');
  });

  it('an empty list says that it loads while the next one is read, not that there is nothing', async () => {
    trail = [];
    window.history.replaceState(null, '', '/audit#q=printer');
    render(<AuditLogViewer />);
    await screen.findByTestId('audit-no-match');
    fetchMock.mockImplementation(() => new Promise(() => {}));
    act(() => { window.location.hash = '#q=scanner'; });
    expect(await screen.findByTestId('audit-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('audit-no-match')).toBeNull();
    expect(screen.queryByTestId('audit-empty')).toBeNull();
  });

  it('an uncounted trail that ends with a full read says so after the last press', async () => {
    trail = range(1, 25);
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person 25');
    fireEvent.click(more());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
    expect(people()).toEqual(range(1, 25));
    expect(screen.getByTestId('audit-shown')).toHaveTextContent('Showing 25 of 25');
    expect(window.location.hash).toBe('');
  });

  it('a reload shows as many lines as before, and Back does not step through them', async () => {
    const before = window.history.length;
    const first = render(<AuditLogViewer />);
    await tableScreen.findByText('Person 25');
    fireEvent.click(more());
    await tableScreen.findByText('Person 50');
    expect(window.location.hash).toBe('#page=2');
    expect(window.history.length).toBe(before);

    first.unmount();
    fetchMock.mockClear();
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person 50');
    expect(people()).toEqual(range(1, 50));
    expect(pagesRead()).toEqual(['1', '2']);
  });

  it('a late answer for more lines does not join another filter', async () => {
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person 25');
    let late!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { late = resolve; }));
    fireEvent.click(more());
    trail = [7];
    act(() => { window.location.hash = '#action=script'; });
    await waitFor(() => expect(people()).toEqual([7]));
    await act(async () => late(respond({ data: [entry(99)], pagination: { total: 60, totalPages: 3 } })));
    expect(people()).toEqual([7]);
  });
});

describe('the audit trail stays on screen while it is read', () => {
  const hold = () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    fetchMock.mockImplementation(async (url) => {
      if (String(url).startsWith('/audit-logs')) await gate;
      return answer(String(url));
    });
    return () => act(async () => finish());
  };

  it('shows Filters, Export and the column names before the first answer', async () => {
    const finish = hold();
    render(<AuditLogViewer />);
    await waitFor(() => expect(listQueries()).toHaveLength(1));
    expect(screen.getByRole('button', { name: /^Filters/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export Logs' })).toBeInTheDocument();
    expect(tableScreen.getByRole('columnheader', { name: /^Timestamp/ })).toBeInTheDocument();
    expect(screen.getByTestId('audit-loading')).toHaveTextContent('Loading');
    expect(screen.queryByTestId('audit-empty')).toBeNull();
    await finish();
    expect(await tableScreen.findByText('Person 1')).toBeInTheDocument();
    expect(screen.queryByTestId('audit-loading')).toBeNull();
  });

  it('keeps the filter panel and what is typed in it, and marks the lines as old', async () => {
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person 25');
    const finish = hold();
    act(() => { window.location.hash = '#action=script'; });
    await waitFor(() => expect(screen.getByTestId('audit-list')).toHaveAttribute('aria-busy', 'true'));
    expect(tableScreen.getByText('Person 1')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    fireEvent.change(await screen.findByTestId('audit-details-search'), { target: { value: 'printer' } });
    await finish();
    await waitFor(() => expect(screen.getByTestId('audit-list')).toHaveAttribute('aria-busy', 'false'));
    expect(screen.getByTestId('audit-details-search')).toHaveValue('printer');
  });

  it('Clear empties an open filter panel', async () => {
    window.history.replaceState(null, '', '/audit#q=printer');
    render(<AuditLogViewer />);
    await tableScreen.findByText('Person 1');
    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    expect(await screen.findByTestId('audit-details-search')).toHaveValue('printer');
    fireEvent.click(screen.getByTestId('audit-clear-filters'));
    await waitFor(() => expect(screen.getByTestId('audit-details-search')).toHaveValue(''));
  });

  it('never shows the lines of one organization on the record of another', async () => {
    const view = render(<AuditLogViewer orgId="o1" />);
    await tableScreen.findByText('Person 25');
    const finish = hold();
    view.rerender(<AuditLogViewer orgId="o2" />);
    expect(screen.queryByText('Person 1')).toBeNull();
    await finish();
  });
});

describe('the details of a line', () => {
  it('open in a dialog with the time as the list has it, and Escape closes them', async () => {
    render(<AuditLogViewer timezone="Asia/Tokyo" />);
    await tableScreen.findByText('Person 1');
    const row = tableScreen.getByText('Person 1').closest('tr')!;
    const time = within(row).getByText(/2026/).textContent!;
    const open = within(row).getByRole('button', { name: 'View details' });
    open.focus();
    fireEvent.click(open);
    const dialog = screen.getByRole('dialog', { name: 'Audit Log Detail' });
    expect(within(dialog).getByText((_, node) => node?.tagName === 'P' && node.textContent === `Timestamp: ${time}`)).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(open).toHaveFocus();
  });
});
