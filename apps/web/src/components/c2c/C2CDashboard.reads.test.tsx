import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const scope = vi.hoisted(() => ({ orgId: 'org-1' }));
vi.mock('@/hooks/useOrgScope', () => {
  const read = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: scope.orgId, org: null, error: null });
  return { useOrgScope: read, getOrgScope: read };
});
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

import C2CDashboard from './C2CDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { answer, CONFIG, CONNECTION, deferred, item, itemParams, JOB, openTab, type Deferred, findCell, getCell } from './c2cTestApi';

const fetchMock = vi.mocked(fetchWithAuth);
type Handler = (url: string) => Response | Promise<Response>;
let handlers: Record<'connections' | 'configs' | 'jobs' | 'items', Handler>;

const calls = (path: string) => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.split('?')[0] === path);

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/c2c');
  scope.orgId = 'org-1';
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
  handlers = {
    connections: () => answer({ data: [CONNECTION] }),
    configs: () => answer({ data: [CONFIG] }),
    jobs: () => answer({ data: [JOB] }),
    items: () => answer({ data: [item('a')], total: 1, limit: 50, offset: 0 }),
  };
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    const path = url.split('?')[0]!.replace('/c2c/', '') as keyof typeof handlers;
    return handlers[path] ? handlers[path](url) : answer({ error: 'no such route' }, 404);
  });
});

async function openItems() {
  render(<C2CDashboard />);
  await findCell('Head office mail');
  openTab('items');
  await findCell('Item a');
}
const searchBox = () => screen.getByPlaceholderText('Search items...') as HTMLInputElement;

describe('Cloud Backup: the page stays while you search', () => {
  it('keeps the box, its text and its focus while the search is read, and only the table is busy', async () => {
    await openItems();
    const box = searchBox();
    box.focus();
    const slow = deferred<Response>();
    handlers.items = () => slow.promise;

    fireEvent.change(box, { target: { value: 'inv' } });
    await waitFor(() => expect(calls('/c2c/items').some((url) => itemParams(url).get('search') === 'inv')).toBe(true));

    expect(searchBox()).toBe(box);
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe('inv');
    expect(getCell('Item a')).toBeTruthy();
    expect(screen.getByTestId('c2c-items-list').getAttribute('aria-busy')).toBe('true');

    await act(async () => slow.resolve(answer({ data: [item('b')], total: 1 })));
    expect(getCell('Item b')).toBeTruthy();
    expect(document.activeElement).toBe(box);
    expect(screen.getByTestId('c2c-items-list').getAttribute('aria-busy')).toBe('false');
  });

  it('waits for a pause in typing and does not read the other lists again', async () => {
    await openItems();
    const before = calls('/c2c/items').length;
    for (const value of ['i', 'in', 'inv']) fireEvent.change(searchBox(), { target: { value } });
    expect(calls('/c2c/items')).toHaveLength(before);
    await waitFor(() => expect(calls('/c2c/items')).toHaveLength(before + 1));
    expect(itemParams(calls('/c2c/items').at(-1)!).get('search')).toBe('inv');

    fireEvent.change(screen.getByDisplayValue('All types'), { target: { value: 'file' } });
    await waitFor(() => expect(itemParams(calls('/c2c/items').at(-1)!).get('itemType')).toBe('file'));
    for (const path of ['/c2c/connections', '/c2c/configs', '/c2c/jobs']) expect(calls(path)).toHaveLength(1);
  });

  it('never lets an older answer replace a newer one', async () => {
    await openItems();
    const answers: Record<string, Deferred<Response>> = { email: deferred(), file: deferred() };
    handlers.items = (url) => answers[itemParams(url).get('itemType')!]!.promise;
    const type = screen.getByDisplayValue('All types');
    fireEvent.change(type, { target: { value: 'email' } });
    fireEvent.change(type, { target: { value: 'file' } });
    await waitFor(() => expect(itemParams(calls('/c2c/items').at(-1)!).get('itemType')).toBe('file'));

    await act(async () => answers.file!.resolve(answer({ data: [item('newer')], total: 1 })));
    await act(async () => answers.email!.resolve(answer({ data: [item('older')], total: 1 })));
    expect(getCell('Item newer')).toBeTruthy();
    expect(screen.queryByText('Item older')).toBeNull();
  });

  it('starts at the first page when a filter is chosen again that was left on a later page', async () => {
    handlers.items = (url) => answer({ data: [item(`${itemParams(url).get('itemType') ?? 'all'}-${itemParams(url).get('offset') ?? 0}`)], total: 150 });
    render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('items');
    await findCell('Item all-0');
    const type = screen.getByDisplayValue('All types');
    fireEvent.change(type, { target: { value: 'email' } });
    await findCell('Item email-0');
    fireEvent.click(screen.getByTestId('c2c-items-pager-page-3'));
    await findCell('Item email-100');
    fireEvent.change(type, { target: { value: 'file' } });
    await findCell('Item file-0');
    fireEvent.change(type, { target: { value: 'email' } });
    await findCell('Item email-0');
    expect(screen.queryByText('Item email-100')).toBeNull();
  });

  it('says that the user filter needs the whole address', async () => {
    await openItems();
    const box = screen.getByPlaceholderText('Whole email address of the user');
    const hint = document.getElementById(box.closest('[aria-describedby]')!.getAttribute('aria-describedby')!);
    expect(hint?.textContent).toBe('The user filter finds only the whole address, not a part of it.');
  });

  it('reads for the organization the page shows, and starts anew for another one', async () => {
    const view = render(<C2CDashboard />);
    await findCell('Head office mail');
    for (const [, options] of fetchMock.mock.calls) expect(options).toMatchObject({ orgIdOverride: 'org-1' });

    fetchMock.mockClear();
    handlers.connections = () => answer({ data: [{ ...CONNECTION, id: 'conn-9', displayName: 'Branch mail' }] });
    scope.orgId = 'org-2';
    view.rerender(<C2CDashboard />);
    expect(screen.queryByText('Head office mail')).toBeNull();
    await findCell('Branch mail');
    for (const [, options] of fetchMock.mock.calls) expect(options).toMatchObject({ orgIdOverride: 'org-2' });
  });
});

describe('Cloud Backup: rows of an earlier search', () => {
  it('keeps the range of the rows that are shown when the next page fails, and says that they are older', async () => {
    const page = Array.from({ length: 50 }, (_, i) => item(`p${i}`));
    handlers.items = (url) => (itemParams(url).get('offset') ? answer({ error: 'away' }, 500) : answer({ data: page, total: 120 }));
    render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('items');
    await findCell('Item p0');
    const pager = () => screen.getByTestId('c2c-items-pager-range');
    const next = () => fireEvent.click(screen.getByTestId('c2c-items-pager-next'));
    expect(pager().textContent).toMatch(/1\D+50\D+120/);
    next();
    const error = await screen.findByTestId('c2c-items-error');
    expect(pager().textContent).toMatch(/1\D+50\D+120/);
    expect(pager().textContent).not.toContain('51');
    expect(screen.getByTestId('c2c-items-older').textContent).toContain('earlier search');
    expect(error).toBeTruthy();
    // Next asks for the page that failed once more.
    const before = calls('/c2c/items').length;
    next();
    await waitFor(() => expect(calls('/c2c/items')).toHaveLength(before + 1));
    expect(itemParams(calls('/c2c/items').at(-1)!).get('offset')).toBe('50');
  });
});

describe('Cloud Backup: a read that gets no answer', () => {
  it('ends after 30 seconds with an error and Retry', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation((_url, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal!.reason));
      }));
      render(<C2CDashboard />);
      await act(async () => vi.advanceTimersByTimeAsync(29_000));
      expect(screen.queryByTestId('c2c-connections-error')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(within(screen.getByTestId('c2c-connections-error')).getByRole('button')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Cloud Backup: the way to the items dialog', () => {
  it('does not promise a restore', async () => {
    await openItems();
    fireEvent.click(screen.getByRole('button', { name: 'Browse items' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Restore Selected/ })).toBeNull();
  });
});

describe('Cloud Backup: a read that failed', () => {
  const TABS = [
    ['connections', /No connections configured yet/, 'Failed to load connections', 'Head office mail'],
    ['configs', /No backup configs yet/, 'Failed to load configs', 'Nightly mail'],
    ['jobs', /No sync jobs have run yet/, 'Failed to load jobs', 'job-1111'],
    ['items', /No items found/, 'Failed to load items', 'Item a'],
  ] as const;

  it.each(TABS)('%s: shows the error with Retry in its own tab, no empty text, and is gone after a good read', async (tab, empty, title, row) => {
    const good = handlers[tab];
    handlers[tab] = () => answer({ error: 'The database is away' }, 500);
    render(<C2CDashboard />);
    await waitFor(() => expect(calls('/c2c/items').length).toBeGreaterThan(0));
    openTab(tab);

    const error = await screen.findByTestId(`c2c-${tab}-error`);
    expect(error.textContent).toContain(title);
    expect(error.textContent).toContain('The database is away');
    expect(screen.queryByText(empty)).toBeNull();

    openTab(tab === 'connections' ? 'jobs' : 'connections');
    expect(screen.queryByText('The database is away')).toBeNull();

    openTab(tab);
    handlers[tab] = good;
    fireEvent.click(screen.getByTestId(`c2c-${tab}-error-retry`));
    expect(await findCell(row)).toBeTruthy();
    expect(screen.queryByTestId(`c2c-${tab}-error`)).toBeNull();
  });

  it('keeps the rows that were read before, with the error above them', async () => {
    await openItems();
    handlers.items = () => answer({ error: 'The database is away' }, 500);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const error = await screen.findByTestId('c2c-items-error');
    const row = getCell('Item a');
    expect(error.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    handlers.items = () => answer({ data: [item('b')], total: 1 });
    fireEvent.click(screen.getByTestId('c2c-items-error-retry'));
    await findCell('Item b');
    expect(screen.queryByTestId('c2c-items-error')).toBeNull();
  });

  it('shows no empty text beside the error when the earlier answer was empty', async () => {
    handlers.items = () => answer({ data: [], total: 0 });
    render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('items');
    await screen.findByText(/No items found/);
    handlers.items = () => answer(null, 502);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByTestId('c2c-items-error');
    expect(screen.queryByText(/No items found/)).toBeNull();
  });

  it('takes the rows away when the read is refused', async () => {
    await openItems();
    handlers.items = () => answer({ error: 'Forbidden' }, 403);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByText('Item a')).toBeNull());
  });

  it('counts an answer without a list as a failed read, not as an empty list', async () => {
    handlers.connections = () => answer({ hello: 'gateway' });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<C2CDashboard />);
    expect(await screen.findByTestId('c2c-connections-error')).toBeTruthy();
  });
});

describe('Cloud Backup: where a list ends', () => {
  it('pages the items, and a new filter starts at the first page', async () => {
    handlers.items = (url) => {
      const offset = Number(itemParams(url).get('offset') ?? 0);
      return answer({ data: [item(`at-${offset}`)], total: 120, limit: 50, offset });
    };
    render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('items');
    await findCell('Item at-0');
    expect(screen.getByTestId('c2c-items-pager-range').textContent).toBe('1–50 of 120');

    fireEvent.click(screen.getByTestId('c2c-items-pager-next'));
    await findCell('Item at-50');
    expect(screen.getByTestId('c2c-items-pager-range').textContent).toBe('51–100 of 120');

    fireEvent.change(screen.getByDisplayValue('All types'), { target: { value: 'file' } });
    await findCell('Item at-0');
    expect(itemParams(calls('/c2c/items').at(-1)!).get('offset')).toBeNull();
  });

  it('says that the jobs end at their limit, only when they do', async () => {
    handlers.jobs = () => answer({ data: Array.from({ length: 100 }, (_, i) => ({ ...JOB, id: `job-${i}` })) });
    const view = render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('jobs');
    expect((await screen.findByTestId('c2c-jobs-limit')).textContent).toBe('This list shows at most the newest 100 jobs. There can be older ones.');
    // The missing older jobs would make any other order wrong.
    expect(within(screen.getByRole('table')).queryAllByRole('button')).toEqual([]);
    view.unmount();

    window.history.replaceState(null, '', '/c2c');
    handlers.jobs = () => answer({ data: [JOB] });
    render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('jobs');
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(screen.queryByTestId('c2c-jobs-limit')).toBeNull();
  });
});
