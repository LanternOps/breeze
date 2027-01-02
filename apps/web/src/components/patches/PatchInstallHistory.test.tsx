import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { i18n } from '@/lib/i18n';
import { patchOperationFilterFields } from './patchHistory';
import { encodeListFilter } from '../shared/list/useListHashState';
import PatchInstallHistory from './PatchInstallHistory';
import { fetchWithAuth } from '../../stores/auth';
import { arriveAt, historySettled, onPhone } from '../shared/historyTestKit';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: null }),
}));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const table = async () => within(await screen.findByTestId('patch-history-table'));
const openOperation = async (name = 'Install') => {
  fireEvent.click((await table()).getByRole('button', { name }));
  return within(await screen.findByTestId('patch-history-drawer'));
};

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState({}, '', '/devices/device-1#patches');
});

function entry(result: Record<string, unknown>) {
  return {
    id: 'cmd-1',
    type: 'install_patches',
    status: 'completed',
    createdAt: '2026-09-02T14:00:00Z',
    completedAt: '2026-09-02T14:05:00Z',
    result,
  };
}

async function renderHistory(result: Record<string, unknown>) {
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ history: [entry(result)], total: 1 }),
  } as unknown as Response);
  render(<PatchInstallHistory deviceId="device-1" />);
  await openOperation();
}

describe('PatchInstallHistory restore-point badge (#4759)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the restore-point badge when the stored result carries an outcome', async () => {
    await renderHistory({
      installedCount: 2,
      failedCount: 0,
      restorePoint: {
        status: 'created',
        requestId: 'r-1',
        attemptedAt: '2026-09-02T14:03:00Z',
        durationMs: 900,
      },
    });
    const badge = await screen.findByTestId('restore-point-badge');
    expect(badge.textContent).toMatch(/restore point creation confirmed/i);
  });

  it('renders nothing for a result without an outcome (agent that predates #4609)', async () => {
    await renderHistory({ installedCount: 2, failedCount: 0 });
    await waitFor(() => expect(screen.getByText('2', { selector: 'dd' })).toBeTruthy());
    expect(screen.queryByTestId('restore-point-badge')).toBeNull();
  });
});

describe('PatchInstallHistory cancelled operations', () => {
  const showCancelled = async (result?: Record<string, unknown>) => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ history: [{ ...entry({}), status: 'cancelled', result }], total: 1 }),
    } as unknown as Response);
    render(<PatchInstallHistory deviceId="device-1" />);
    await openOperation();
    return screen.getByTestId('patch-history-table-row-cmd-1');
  };
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads Cancelled, not Pending, and says why when every patch was left out', async () => {
    const row = await showCancelled({ status: 'cancelled', reason: 'all_patches_left_out_by_decision' });
    expect(row.textContent).toContain('Cancelled');
    expect(row.textContent).not.toContain('Pending');
    expect(await screen.findByText(/Every update that would have been installed was declined or deferred/)).toBeTruthy();
    expect(screen.queryByText('No detailed patch results available.')).toBeNull();
  });

  it('says that no reason was recorded', async () => {
    await showCancelled(undefined);
    expect(await screen.findByText('No reason was recorded.')).toBeTruthy();
  });

  it('shows the code of a reason that has no sentence yet', async () => {
    await showCancelled({ reason: 'a_reason_of_a_newer_server' });
    expect(await screen.findByText(/has no text here yet: a_reason_of_a_newer_server/)).toBeTruthy();
  });
});

describe('PatchInstallHistory on the shared list', () => {
  const answer = (history: unknown[], total = history.length) => ({ ok: true, status: 200, json: async () => ({ history, total }) }) as unknown as Response;
  const requests = () => fetchMock.mock.calls.map(([url]) => String(url));
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it.each([
    ['sent', 'Sent to the device'],
    ['pending', 'Pending'],
    ['a_newer_state', 'Unknown (a_newer_state)'],
  ])('an operation in the state %s reads "%s"', async (status, words) => {
    fetchMock.mockResolvedValue(answer([{ ...entry({}), status, completedAt: null }]));
    render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    const row = screen.getByTestId('patch-history-table-row-cmd-1');
    expect(within(row).getByText(words)).toBeTruthy();
    expect(row.textContent).not.toContain('Running');
  });

  it('says why it cannot be sorted, and offers the choice of columns', async () => {
    fetchMock.mockResolvedValue(answer([entry({})]));
    render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    expect(screen.getAllByText(/The newest operations come first/).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('patch-history-table-sort-status')).toBeNull();
    expect(screen.getByRole('button', { name: /columns/i })).toBeTruthy();
  });

  it('keeps the filter and the open operation in the address, for a reload', async () => {
    fetchMock.mockResolvedValue(answer([entry({ installedCount: 4 })]));
    const first = render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    fireEvent.click(screen.getByRole('button', { name: 'Failed or no answer' }));
    await waitFor(() => expect(requests().at(-1)).toBe('/devices/device-1/patches/history?limit=50&offset=0&status=failed'));
    await openOperation();
    expect(window.location.hash).toMatch(/^#patches&/);
    expect(window.location.hash).toContain('history.open=cmd-1');

    first.unmount();
    fetchMock.mockClear();
    render(<PatchInstallHistory deviceId="device-1" />);
    expect(await within(await screen.findByTestId('patch-history-drawer')).findByText('4')).toBeTruthy();
    expect(requests()).toEqual(['/devices/device-1/patches/history?limit=50&offset=0&status=failed']);
  });

  it('Back closes the open operation', async () => {
    fetchMock.mockResolvedValue(answer([entry({})]));
    render(<PatchInstallHistory deviceId="device-1" />);
    await openOperation();
    window.history.back();
    await waitFor(() => expect(screen.queryByTestId('patch-history-drawer')).toBeNull());
    expect(window.location.hash).toMatch(/^#patches/);
    expect(window.location.hash).not.toContain('history.open');
  });

  it('closing an operation leaves no second step for Back', async () => {
    fetchMock.mockResolvedValue(answer([entry({})]));
    const back = vi.spyOn(window.history, 'back');
    render(<PatchInstallHistory deviceId="device-1" />);
    const drawer = await openOperation();
    fireEvent.click(drawer.getByRole('button', { name: /close/i }));
    await waitFor(() => expect(window.location.hash).not.toContain('history.open'));
    expect(back).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('patch-history-drawer')).toBeNull();
  });

  it.each([
    ['patch_scan', { installedCount: 90, pendingCount: 3 }, '3'],
    ['install_patches', { installedCount: 2, failedCount: 1 }, '3'],
  ])('%s with %o is about %s patches', async (type, result, count) => {
    fetchMock.mockResolvedValue(answer([{ ...entry(result), type }]));
    render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    expect(within(screen.getByTestId('patch-history-table-row-cmd-1')).getByText(count)).toBeTruthy();
  });

  it('a rollback does not say that it installed something', async () => {
    fetchMock.mockResolvedValue(answer([{ ...entry({ installedCount: 2, results: [{ id: 'p', title: 'Old update', status: 'completed' }] }), type: 'rollback_patches' }]));
    render(<PatchInstallHistory deviceId="device-1" />);
    const drawer = await openOperation('Rollback');
    expect(drawer.getAllByText('Rolled back').length).toBeGreaterThan(1);
    expect(drawer.queryByText('Installed')).toBeNull();
  });

  it('says so when the operation of a link is not among those read', async () => {
    window.history.replaceState({}, '', '/devices/device-1#patches&history.open=cmd-9');
    fetchMock.mockResolvedValue(answer([entry({})]));
    render(<PatchInstallHistory deviceId="device-1" />);
    expect(await screen.findByTestId('patch-history-not-found')).toBeTruthy();
  });

  it('reads a page of 200 in the two parts that the server gives', async () => {
    window.history.replaceState({}, '', '/devices/device-1#patches&history.size=200');
    fetchMock.mockImplementation(async (url) => answer([{ ...entry({}), id: String(url).includes('offset=0') ? 'a' : 'b' }], 150));
    render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    expect(requests()).toEqual([
      '/devices/device-1/patches/history?limit=100&offset=0',
      '/devices/device-1/patches/history?limit=100&offset=100',
    ]);
    expect(screen.getByTestId('patch-history-table-row-a')).toBeTruthy();
    expect(screen.getByTestId('patch-history-table-row-b')).toBeTruthy();
  });

  it('lists the updates of an operation, the failed ones first', async () => {
    fetchMock.mockResolvedValue(answer([entry({
      results: [{ id: 'p1', title: 'Good update', status: 'installed' }, { id: 'p2', title: 'Bad update KB5001234', status: 'failed', errorMessage: 'disk full' }],
    })]));
    render(<PatchInstallHistory deviceId="device-1" />);
    await openOperation();
    const updates = await screen.findByTestId('patch-history-updates-table');
    const rows = within(updates).getAllByRole('row').slice(1);
    expect(rows[0]!.textContent).toContain('Bad update');
    expect(rows[0]!.textContent).toContain('disk full');
    expect(rows[0]!.textContent).toContain('KB5001234');
    expect(rows[1]!.textContent).toContain('Good update');
  });

  it('shows nothing of another device after the device changed', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).includes('device-1') ? answer([entry({})]) : new Promise<Response>(() => {})));
    const view = render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    view.rerender(<PatchInstallHistory deviceId="device-2" />);
    await waitFor(() => expect(screen.queryByTestId('patch-history-table-row-cmd-1')).toBeNull());
  });
});

describe('PatchInstallHistory while it is read again', () => {
  const answer = (history: unknown[], total = history.length, status = 200) => ({ ok: status < 400, status, json: async () => ({ history, total }) }) as unknown as Response;
  const running = { ...entry({ installedCount: 7 }), status: 'sent', completedAt: null };
  const requests = () => fetchMock.mock.calls.map(([url]) => String(url));
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  beforeEach(() => {
    fetchMock.mockReset();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('an operation that was sent to the device is read again until it ends', async () => {
    fetchMock.mockResolvedValue(answer([running]));
    render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    fetchMock.mockResolvedValue(answer([entry({})]));
    await wait(30_000);
    expect(requests()).toHaveLength(2);
    expect(within(screen.getByTestId('patch-history-table-row-cmd-1')).getByText('Completed')).toBeTruthy();
    await wait(90_000);
    expect(requests()).toHaveLength(2);
  });

  it('nothing is read while the browser tab is hidden, and one read at a time when it is back', async () => {
    fetchMock.mockResolvedValue(answer([running]));
    render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await wait(120_000);
    expect(requests()).toHaveLength(1);
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    visibility.mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await wait(120_000);
    expect(requests()).toHaveLength(2);
    visibility.mockRestore();
  });

  it('a refusal closes the open operation and is not asked again and again', async () => {
    fetchMock.mockResolvedValue(answer([running]));
    render(<PatchInstallHistory deviceId="device-1" />);
    await openOperation();
    fetchMock.mockResolvedValue(answer([], 0, 403));
    await wait(30_000);
    expect(await screen.findByTestId('patch-history-state-forbidden')).toBeTruthy();
    expect(screen.queryByTestId('patch-history-drawer')).toBeNull();
    const asked = requests().length;
    await wait(90_000);
    expect(requests()).toHaveLength(asked);
  });

  it('a page that could not be read stays the page asked for, and nothing says that its rows were kept', async () => {
    fetchMock.mockImplementation(async (url) => (String(url).includes('offset=0') ? answer([running], 120) : answer([], 0, 500)));
    render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByTestId('patch-history-state-error')).toBeTruthy();
    expect(screen.queryByTestId('patch-history-stale')).toBeNull();
    // The list's own Retry reads this page again; a second button would not.
    expect(screen.queryByTestId('patch-history-refresh')).toBeNull();
    await wait(60_000);
    expect(window.location.hash).toContain('history.page=2');
    fetchMock.mockResolvedValue(answer([entry({})], 120));
    fireEvent.click(screen.getByTestId('patch-history-state-retry'));
    await table();
    expect(requests().at(-1)).toContain('offset=50');
    expect(screen.getByTestId('patch-history-refresh')).toBeTruthy();
  });
});

describe('PatchInstallHistory: an open operation that left the list', () => {
  const answer = (history: unknown[], total = history.length, status = 200) => ({ ok: status < 400, status, json: async () => ({ history, total }) }) as unknown as Response;
  const pending = { ...entry({}), status: 'pending', completedAt: null };
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const FILTERED = `/devices/device-1#patches&history.filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'pending' }] })}`;
  const open = async () => {
    window.history.replaceState({}, '', FILTERED);
    fetchMock.mockResolvedValue(answer([pending]));
    const view = render(<PatchInstallHistory deviceId="device-1" />);
    await openOperation();
    return view;
  };
  const drawer = () => within(screen.getByTestId('patch-history-drawer'));
  beforeEach(() => {
    fetchMock.mockReset();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('is read without the filter, and shows that it ended', async () => {
    await open();
    fetchMock.mockImplementation(async (url) => (String(url).includes('status=pending') ? answer([]) : answer([entry({ installedCount: 7 })])));
    await wait(30_000);
    await waitFor(() => expect(drawer().getByText('Completed', { selector: 'span' })).toBeTruthy());
    expect(drawer().queryByText('Pending')).toBeNull();
    expect(screen.queryByTestId('patch-history-last-known')).toBeNull();
    const asked = fetchMock.mock.calls.length;
    await wait(120_000);
    expect(fetchMock.mock.calls.length).toBe(asked);
  });

  it('is read again and again while it runs, although the list has no row that does', async () => {
    await open();
    let now: unknown = { ...pending, status: 'sent' };
    fetchMock.mockImplementation(async (url) => (String(url).includes('status=pending') ? answer([]) : answer([now])));
    await wait(30_000);
    await waitFor(() => expect(drawer().getByText('Sent to the device')).toBeTruthy());
    now = entry({});
    await wait(30_000);
    await waitFor(() => expect(drawer().getByText('Completed', { selector: 'span' })).toBeTruthy());
  });

  it('that cannot be read says that this is its last known state, with Retry', async () => {
    await open();
    fetchMock.mockImplementation(async (url) => (String(url).includes('status=pending') ? answer([]) : answer([], 0, 500)));
    await wait(30_000);
    const notice = await screen.findByTestId('patch-history-last-known');
    expect(notice).toHaveTextContent('last known state');
    expect(drawer().getByText('Pending')).toBeTruthy();
    fetchMock.mockImplementation(async (url) => (String(url).includes('status=pending') ? answer([]) : answer([entry({})])));
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(drawer().getByText('Completed', { selector: 'span' })).toBeTruthy());
    expect(screen.queryByTestId('patch-history-last-known')).toBeNull();
  });

  it('is never shown for another device', async () => {
    const view = await open();
    fetchMock.mockResolvedValue(answer([]));
    view.rerender(<PatchInstallHistory deviceId="device-2" />);
    expect(await screen.findByTestId('patch-history-not-found')).toBeTruthy();
    expect(drawer().queryByText('Pending')).toBeNull();
  });
});

describe('PatchInstallHistory: a page of 200 that changes while it is read', () => {
  const answer = (history: unknown[], total: number) => ({ ok: true, status: 200, json: async () => ({ history, total }) }) as unknown as Response;
  const row = (id: string) => ({ ...entry({}), id });
  /** Each page is two answers: [rows, total] of the first and of the second part. */
  const pages = (...reads: Array<[string[], number]>) => {
    let n = 0;
    fetchMock.mockImplementation(async () => { const [ids, total] = reads[Math.min(n, reads.length - 1)]!; n += 1; return answer(ids.map(row), total); });
  };
  beforeEach(() => {
    fetchMock.mockReset();
    window.history.replaceState({}, '', '/devices/device-1#patches&history.size=200');
  });

  it('is read once more when an operation started between its parts', async () => {
    pages([['a', 'b'], 150], [['b', 'c'], 151], [['x', 'a', 'b'], 151], [['c'], 151]);
    render(<PatchInstallHistory deviceId="device-1" />);
    await waitFor(() => expect(screen.getByTestId('patch-history-table-row-x')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(screen.queryByTestId('patch-history-changed')).toBeNull();
  });

  it('says that the history changed when the second try does not fit either, and Refresh reads it again', async () => {
    pages([['a'], 150], [['b'], 149], [['a'], 149], [['a'], 149], [['a'], 149], [['b'], 149]);
    render(<PatchInstallHistory deviceId="device-1" />);
    expect(await screen.findByTestId('patch-history-changed')).toHaveTextContent('changed while it was read');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    fireEvent.click(screen.getByTestId('patch-history-refresh'));
    await waitFor(() => expect(screen.queryByTestId('patch-history-changed')).toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});

describe('PatchInstallHistory names what the device and the server said', () => {
  const answer = (history: unknown[]) => ({ ok: true, status: 200, json: async () => ({ history, total: history.length }) }) as unknown as Response;
  const show = async (over: Record<string, unknown>, name = 'Install') => {
    fetchMock.mockResolvedValue(answer([{ ...entry({}), ...over }]));
    render(<PatchInstallHistory deviceId="device-1" />);
    return openOperation(name);
  };
  const updates = async () => within(await screen.findByTestId('patch-history-updates-table')).getAllByRole('row').slice(1).map((r) => r.textContent ?? '');
  beforeEach(() => { fetchMock.mockReset(); });

  it.each([
    [{ status: 'timeout', error: 'Server-side timeout', timedOutBy: 'server' }, 'No answer in time'],
    [{ status: 'timeout', reason: 'not_delivered_before_deadline', clock: 'delivery' }, 'Not delivered'],
    [{ status: 'timeout', reason: 'delivery_refused' }, 'Not delivered'],
    [{ status: 'timeout', reason: 'operator_marked_failed' }, 'Marked as failed'],
    [{ status: 'failed', error: '1 patch operations failed' }, 'Failed'],
  ])('an operation stored as failed with %o reads "%s"', async (result, words) => {
    const drawer = await show({ status: 'failed', result });
    expect(drawer.getByText(words, { selector: 'span' })).toBeTruthy();
    expect(drawer.queryByText(/what it did is not known/) !== null).toBe(words === 'No answer in time');
  });

  it('a rolled back update says so', async () => {
    await show({ type: 'rollback_patches', result: { rolledBackCount: 1, results: [{ id: 'p', title: 'Update A', status: 'rolled_back' }] } }, 'Rollback');
    expect((await updates())[0]).toContain('Rolled back');
  });

  it('a skipped update says why, in words for each reason the agent knows', async () => {
    const reasons = ['already_current', 'already_installed', 'not_offered', 'version_held', 'version_unreadable'];
    await show({ result: { installedCount: 0, stdout: { skippedCount: 6 }, results: [
      ...reasons.map((skipReason) => ({ id: skipReason, title: skipReason, status: 'skipped', skipReason, message: 'agent words' })),
      { id: 'later', title: 'later', status: 'skipped', skipReason: 'later_reason', message: 'agent words' },
    ] } });
    const rows = await updates();
    expect(rows).toHaveLength(6);
    for (const text of rows) expect(text).toContain('Skipped');
    expect(rows.filter((text) => text.includes('agent words'))).toHaveLength(1);
    expect(rows.find((text) => text.startsWith('version_held'))).toContain('is held');
  });

  it('a download says which updates came and which did not', async () => {
    await show({ type: 'download_patches', result: { failedCount: 1, stdout: { downloadedCount: 1 }, results: [
      { patchId: 'update-1', success: true, message: '' }, { patchId: 'update-2', success: false, message: 'disk full' },
    ] } }, 'Download');
    const rows = await updates();
    expect(rows[0]).toMatch(/update-2.*Failed/);
    expect(rows[0]).toContain('disk full');
    expect(rows[1]).toMatch(/update-1.*Downloaded/);
  });

  it('a scan that did not cover everything says so', async () => {
    await show({ type: 'patch_scan', result: { pendingCount: 2, stdout: { warning: 'winget is missing' } } }, 'Scan');
    expect(await screen.findByTestId('patch-history-scan-warning')).toHaveTextContent('winget is missing');
  });

  it('offers no filter for a word that the server does not store, and says what "failed" finds', () => {
    const status = patchOperationFilterFields(i18n.getFixedT('en', 'patches')).find((field) => field.key === 'status')!;
    expect(status.enumValues).toEqual(['completed', 'failed', 'pending']);
    expect(status.enumLabels?.failed).toBe('Failed or no answer');
  });
});

describe('PatchInstallHistory pagination (#14189)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gives the previous and next page buttons accessible names', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ history: [entry({ installedCount: 1, failedCount: 0 })], total: 60 }),
    } as unknown as Response);
    render(<PatchInstallHistory deviceId="device-1" />);

    expect(await screen.findByRole('button', { name: 'Previous page' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeTruthy();
  });
});

describe('PatchInstallHistory reads that fail', () => {
  const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
  const good = () => Promise.resolve(answer({ data: { history: [entry({ installedCount: 1 })], total: 1 } }));
  const FAULTS: [string, () => Promise<Response>][] = [
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve(answer({}, 500))],
    ['an answer without a list', () => Promise.resolve(answer({ data: {} }))],
  ];
  beforeEach(() => {
    fetchMock.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each(FAULTS)('%s is not "no operations", and Retry reads again', async (_name, fault) => {
    fetchMock.mockImplementation(fault);
    render(<PatchInstallHistory deviceId="device-1" />);
    expect(await screen.findByTestId('patch-history-state-error')).toBeTruthy();
    expect(screen.queryByTestId('patch-history-empty')).toBeNull();
    fetchMock.mockImplementation(good);
    fireEvent.click(screen.getByTestId('patch-history-state-retry'));
    expect(await table()).toBeTruthy();
  });

  it.each(FAULTS)('%s at a refresh keeps the rows under a notice', async (_name, fault) => {
    fetchMock.mockImplementation(good);
    render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    fetchMock.mockImplementation(fault);
    fireEvent.click(screen.getByTestId('patch-history-refresh'));
    expect(await screen.findByTestId('patch-history-stale')).toBeTruthy();
    expect(screen.getByTestId('patch-history-table-row-cmd-1')).toBeTruthy();
  });

  it('a Retry of that notice that fails too keeps the rows, the open operation and the Refresh button', async () => {
    fetchMock.mockImplementation(good);
    render(<PatchInstallHistory deviceId="device-1" />);
    const row = (await table()).getByTestId('patch-history-table-row-cmd-1');
    fireEvent.click(within(row).getAllByRole('button')[0]!);
    await screen.findByTestId('patch-history-drawer');
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    fireEvent.click(screen.getByTestId('patch-history-refresh'));
    const retry = await screen.findByTestId('patch-history-stale-retry');
    const before = fetchMock.mock.calls.length;
    fireEvent.click(retry);
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getByTestId('patch-history-refresh')).toBeEnabled());
    expect(screen.getByTestId('patch-history-table-row-cmd-1')).toBeTruthy();
    expect(screen.getByTestId('patch-history-drawer')).toBeTruthy();
    expect(screen.getAllByTestId('patch-history-stale')).toHaveLength(1);

    fetchMock.mockImplementation(good);
    fireEvent.click(screen.getByTestId('patch-history-stale-retry'));
    await waitFor(() => expect(screen.queryByTestId('patch-history-stale')).toBeNull());
  });

  it('a refusal takes the rows away and offers no Retry', async () => {
    fetchMock.mockImplementation(good);
    render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    fetchMock.mockResolvedValue(answer({}, 403));
    fireEvent.click(screen.getByTestId('patch-history-refresh'));
    expect(await screen.findByTestId('patch-history-state-forbidden')).toBeTruthy();
    expect(screen.queryByTestId('patch-history-table-row-cmd-1')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a filter without a match is not "no operations", and can be cleared', async () => {
    fetchMock.mockImplementation((url) => (String(url).includes('status=')
      ? Promise.resolve(answer({ data: { history: [], total: 0 } })) : good()));
    render(<PatchInstallHistory deviceId="device-1" />);
    await table();
    fireEvent.click(screen.getByRole('button', { name: 'Failed or no answer' }));
    fireEvent.click(await screen.findByTestId('patch-history-state-clear-filters'));
    expect(await table()).toBeTruthy();
    expect(screen.queryByTestId('patch-history-empty')).toBeNull();
  });

  it('no operations still says so', async () => {
    fetchMock.mockResolvedValue(answer({ data: { history: [], total: 0 } }));
    render(<PatchInstallHistory deviceId="device-1" />);
    expect(await screen.findByTestId('patch-history-empty')).toBeTruthy();
  });
});

// The drawer covers the page, and its entry is that of the list: one step, not two.
describe('on a phone', () => {
  let wide: () => void;
  beforeEach(() => {
    wide = onPhone();
    arriveAt('/devices/device-1#patches');
  });
  afterEach(() => wide());

  it.each([
    ['the close button', () => { fireEvent.click(within(screen.getByTestId('patch-history-drawer')).getByRole('button', { name: /close/i })); }],
    ['Escape', () => { fireEvent.keyDown(screen.getByTestId('patch-history-drawer'), { key: 'Escape' }); }],
    ['Back', () => { window.history.back(); }],
  ])('%s closes it and ends on the list; the next Back leaves the page', async (_name, leave) => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ history: [entry({})], total: 1 }) } as unknown as Response);
    render(<PatchInstallHistory deviceId="device-1" />);
    await openOperation();
    await screen.findByTestId('patch-history-drawer');
    await historySettled();
    leave();
    await historySettled();
    expect(screen.queryByTestId('patch-history-drawer')).toBeNull();
    expect(window.location.href).toContain('/devices/device-1#patches');
    window.history.back();
    await historySettled();
    expect(window.location.pathname).toBe('/before');
  });
});
