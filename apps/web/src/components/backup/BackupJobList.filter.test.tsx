// The backup job list on the shared filter bar (#14892).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import BackupJobList from './BackupJobList';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { replaceUrl } from '../../lib/replaceUrl';
import { parseListHash } from '../shared/list/useListHashState';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const job = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'manual', deviceId: `device-${id}`, configId: 'c-1', deviceName: `Device ${id}`, configName: 'Nightly', status: 'completed',
  startedAt: '2026-04-01T00:00:00.000Z', completedAt: '2026-04-01T00:05:00.000Z', createdAt: '2026-04-01T00:00:00.000Z',
  errorCount: 0, errorLog: null, ...over,
});
const running = { status: 'running', completedAt: null };
const queued = { status: 'queued', startedAt: null, completedAt: null };
const JOBS = [
  job('run', running),
  job('bad', { status: 'failed', errorLog: 'boom' }),
  job('ok', { configName: 'Weekly' }),
  job('worse', { status: 'failed', configName: 'Weekly' }),
];

type Entry = FilterConditionGroup['conditions'][number];
const and = (...conditions: Entry[]): FilterConditionGroup => ({ operator: 'AND', conditions });
const status = (value: string): Entry => ({ field: 'status', operator: 'equals', value });
const config = (value: string): Entry => ({ field: 'config', operator: 'equals', value });
const device = (value: string): Entry => ({ field: 'device', operator: 'equals', value });
const link = (...conditions: Entry[]) => `filters=${encodeListFilter(and(...conditions))}`;

let rows: Record<string, unknown>[] = JOBS;
const serve = () =>
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/backup/jobs') return json({ data: rows });
    const found = rows.find((r) => url === `/backup/jobs/${r.id}`);
    return found ? json(found) : json({ error: 'Not found' }, 404);
  });

const shown = () => screen.queryAllByTestId(/^backup-jobs-table-row-/).map((el) => el.getAttribute('data-testid')!.replace('backup-jobs-table-row-', ''));
const settled = (...ids: string[]) => waitFor(() => expect(shown()).toEqual(ids));
const linked = () => parseListHash(window.location.hash).filter;
const follow = (hash: string) => act(async () => {
  const oldURL = window.location.href;
  window.history.pushState({}, '', `${window.location.pathname}#${hash}`);
  window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: window.location.href }));
});
const press = (testId: string) => fireEvent.click(screen.getByTestId(testId));
const type = (text: string) => fireEvent.change(screen.getByTestId('backup-job-search'), { target: { value: text } });

beforeEach(() => {
  vi.clearAllMocks();
  rows = JOBS;
  serve();
  window.location.hash = '';
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: 'devices', action: 'execute' }] },
  } as never);
});
afterEach(() => {
  vi.useRealTimers();
  window.location.hash = '';
});

describe('the bar', () => {
  it('is the shared one, with nothing of its own beside it', async () => {
    render(<BackupJobList />);
    await settled('run', 'bad', 'ok', 'worse');
    expect(screen.getByTestId('backup-job-filter')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-job-config-filter')).toBeNull();
    for (const id of ['failed', 'partial', 'running']) expect(screen.getByTestId(`backup-job-filter-quick-${id}`)).toBeInTheDocument();
    // Drawing it changes no address of its own.
    expect(linked()).toBeNull();
  });

  it('narrows by a quick filter, and a reload shows the same rows', async () => {
    const { unmount } = render(<BackupJobList />);
    await settled('run', 'bad', 'ok', 'worse');
    press('backup-job-filter-quick-failed');
    await settled('bad', 'worse');
    expect(linked()).toEqual(and(status('failed')));
    unmount();
    render(<BackupJobList />);
    await settled('bad', 'worse');
    expect(screen.getByTestId('backup-job-filter-chip-status')).toHaveTextContent('Status is Failed');
  });

  it('waits for a choice of the configuration, and drawing its editor changes nothing', async () => {
    render(<BackupJobList />);
    await settled('run', 'bad', 'ok', 'worse');
    press('backup-job-filter-add');
    press('backup-job-filter-field-config');
    const select = await screen.findByTestId('backup-job-config-filter');
    expect(select).toHaveValue('');
    expect([...select.querySelectorAll('option:not([disabled])')].map((o) => o.textContent)).toEqual(['Nightly', 'Weekly']);
    expect(linked()).toBeNull();
    expect(shown()).toHaveLength(4);
    fireEvent.change(select, { target: { value: 'Weekly' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await settled('ok', 'worse');
    expect(linked()).toEqual(and(config('Weekly')));
  });

  it('opens the editor of a linked configuration without changing the filter, also when no job has it now', async () => {
    window.location.hash = link(config('Retired'));
    render(<BackupJobList />);
    fireEvent.click(await screen.findByRole('button', { name: /^Config is Retired/ }));
    expect(await screen.findByTestId('backup-job-config-filter')).toHaveValue('Retired');
    expect(linked()).toEqual(and(config('Retired')));
    expect(await screen.findByTestId('backup-jobs-state-no-match')).toBeInTheDocument();
  });

  describe('the device', () => {
    const ID = '11111111-1111-4111-8111-111111111111';
    const chip = () => screen.getByTestId('backup-job-filter-chip-device');

    it('is chosen by name, and the bar and the editor show the name, never the id', async () => {
      rows = [job('a', { deviceId: ID, deviceName: 'Front desk', deviceHostname: 'pc-7' }), job('b', { deviceName: 'Front desk 2', configName: 'Front desk' })];
      render(<BackupJobList />);
      await settled('a', 'b');
      press('backup-job-filter-add');
      press('backup-job-filter-field-device');
      const select = await screen.findByTestId('backup-job-device-filter');
      expect(select).toHaveValue('');
      expect([...select.querySelectorAll('option:not([disabled])')].map((o) => o.textContent)).toEqual(['Front desk (pc-7)', 'Front desk 2']);
      expect(linked()).toBeNull();
      fireEvent.change(select, { target: { value: ID } });
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
      await settled('a');
      expect(linked()).toEqual(and(device(ID)));
      expect(chip()).toHaveTextContent('Device is Front desk (pc-7)');
      expect(screen.getByTestId('backup-job-filter')).not.toHaveTextContent(ID.slice(0, 8));
    });

    it('of a link that has no jobs is an unknown device, in the bar and in its editor', async () => {
      window.location.hash = link(device(ID));
      render(<BackupJobList />);
      expect(await screen.findByTestId('backup-jobs-state-no-match')).toBeInTheDocument();
      expect(chip()).toHaveTextContent('Device is Unknown device');
      fireEvent.click(screen.getByRole('button', { name: /^Device is/ }));
      const select = await screen.findByTestId('backup-job-device-filter');
      expect(select).toHaveValue(ID);
      expect(select).toHaveDisplayValue('Unknown device');
      expect(linked()).toEqual(and(device(ID)));
    });

    it('whose jobs carry no name is an unknown device', async () => {
      rows = [job('a', { deviceId: ID, deviceName: null })];
      window.location.hash = link(device(ID));
      render(<BackupJobList />);
      await settled('a');
      expect(chip()).toHaveTextContent('Device is Unknown device');
    });

    it.each([
      ['while the jobs are read', () => new Promise<Response>(() => {})],
      ['when they could not be read', async () => json({ error: 'x' }, 500)],
    ])('is not called unknown %s', async (_when, answer) => {
      fetchMock.mockImplementation(answer);
      window.location.hash = link(device(ID));
      render(<BackupJobList />);
      await act(async () => {});
      expect(chip()).toHaveTextContent('Device is …');
    });
  });

  it('Clear empties the status, the configuration and the search, and keeps the job, the tab and the sort', async () => {
    window.location.hash = 'overview&class=failed&config=Weekly&q=worse&job=bad&sort=device.asc';
    render(<BackupJobList />);
    await settled('worse');
    press('backup-job-filter-clear');
    await waitFor(() => expect(shown()).toHaveLength(4));
    expect(window.location.hash).toMatch(/^#overview&/);
    expect(window.location.hash).toContain('job=bad');
    expect(window.location.hash).toContain('sort=device.asc');
    expect(window.location.hash).not.toMatch(/class|config|filters|q=/);
    expect(await screen.findByTestId('backup-job-details')).toHaveTextContent('Device bad');
  });

  it('an empty list offers Clear for a search alone', async () => {
    render(<BackupJobList />);
    await settled('run', 'bad', 'ok', 'worse');
    type('nobody');
    fireEvent.click(await screen.findByTestId('backup-jobs-state-clear-filters'));
    await waitFor(() => expect(shown()).toHaveLength(4));
    expect(screen.getByTestId('backup-job-search')).toHaveValue('');
  });

  it('says that there are no jobs also when a link brings a filter or a search', async () => {
    rows = [];
    window.location.hash = 'class=failed&q=a';
    render(<BackupJobList />);
    expect(await screen.findByTestId('backup-jobs-state-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-jobs-state-no-match')).toBeNull();
  });

  it('says that there are no jobs, not that none match, in a list without a filter', async () => {
    rows = [];
    render(<BackupJobList />);
    expect(await screen.findByTestId('backup-jobs-state-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-jobs-state-no-match')).toBeNull();
  });
});

describe('links', () => {
  it.each([
    ['class=failed', ['bad', 'worse'], and(status('failed'))],
    ['config=Weekly', ['ok', 'worse'], and(config('Weekly'))],
    ['class=failed&config=Weekly', ['worse'], and(status('failed'), config('Weekly'))],
    ['overview&class=running&q=run', ['run'], and(status('running'))],
    [link(status('failed'), config('Nightly')), ['bad'], and(status('failed'), config('Nightly'))],
  ])('%s opens its rows and has one form after that', async (hash, ids, filter) => {
    window.location.hash = hash;
    render(<BackupJobList />);
    await settled(...ids);
    expect(linked()).toEqual(filter);
    expect(window.location.hash).not.toMatch(/class=|config=/);
  });

  it.each(['class=exploded', 'filters=broken', link({ field: 'hostname', operator: 'equals', value: 'a' })])('%s holds the list and says so', async (hash) => {
    window.location.hash = hash;
    render(<BackupJobList />);
    expect(await screen.findByTestId('backup-jobs-state-unreadable')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {});
    expect(shown()).toEqual([]);
    expect(window.location.hash).toContain('filters=');
    press('backup-jobs-state-clear-filters');
    await waitFor(() => expect(shown()).toHaveLength(4));
  });

  it.each(['status', 'config'].flatMap((field) => [
    [field, 'no value', {}],
    ...[7, true, {}, 'running'].map((value) => [field, JSON.stringify(value), { value }]),
  ] as Array<[string, string, object]>))('%s in %s holds the list', async (field, _name, value) => {
    window.location.hash = link({ field, operator: 'in', ...value } as never);
    render(<BackupJobList />);
    expect(await screen.findByTestId('backup-jobs-state-unreadable')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByTestId('backup-jobs-state-unreadable')).toBeInTheDocument();
    expect(shown()).toEqual([]);
  });

  // Chromium calls the listeners on window in the order they were added, capture
  // or not; jsdom calls those of the capture phase first. The outcome may hang on neither.
  it.each(['as added', 'last first'])('a job link keeps the list whatever the order of the hash listeners (%s)', async (order) => {
    type Listener = (event: Event) => void;
    const listeners: Listener[] = [];
    const { addEventListener: add, removeEventListener: remove } = window;
    const run: Listener = (event) => (order === 'as added' ? [...listeners] : [...listeners].reverse()).forEach((listener) => listener(event));
    add.call(window, 'hashchange', run);
    window.addEventListener = ((name: string, fn: Listener, options?: boolean) =>
      name === 'hashchange' ? void listeners.push(fn) : add.call(window, name, fn, options)) as never;
    window.removeEventListener = ((name: string, fn: Listener, options?: boolean) =>
      name === 'hashchange' ? void listeners.splice(listeners.indexOf(fn), 1) : remove.call(window, name, fn, options)) as never;
    try {
      window.location.hash = 'overview&class=running&q=run&sort=device.desc';
      const { unmount } = render(<BackupJobList />);
      await settled('run');
      expect(listeners.length).toBeGreaterThan(0);
      await follow('overview&job=run');
      expect(await screen.findByTestId('backup-job-details')).toHaveTextContent('Device run');
      expect(shown()).toEqual(['run']);
      expect(screen.getByTestId('backup-job-filter-chip-status')).toHaveTextContent('Running');
      expect(screen.getByTestId('backup-job-search')).toHaveValue('run');
      expect(linked()).toEqual(and(status('running')));
      // The list and the question read one state: a job on screen can be stopped.
      fireEvent.click(within(screen.getByTestId('backup-jobs-table-row-run')).getByRole('button', { name: 'Stop' }));
      expect(await screen.findByTestId('backup-jobs-stop-dialog')).toBeInTheDocument();
      unmount();
    } finally {
      window.addEventListener = add;
      window.removeEventListener = remove;
      window.removeEventListener('hashchange', run);
    }
  });

  it('names in Advanced what of a damaged filter cannot be read', async () => {
    const raw = encodeListFilter({ operator: 'AND', conditions: [status('failed'), { field: 'config', operator: 'nonsense', value: 'x' } as never] });
    window.location.hash = `filters=${raw}`;
    render(<BackupJobList />);
    await screen.findByTestId('backup-jobs-state-unreadable');
    press('backup-job-filter-advanced');
    expect(await screen.findByTestId('backup-job-filter-advanced-panel')).toHaveTextContent(/Config/);
  });

  it('a link to another job over an open one keeps the filter, the search and the sort; so does the same link again', async () => {
    window.location.hash = 'overview&job=bad&class=failed&q=device&sort=device.desc';
    render(<BackupJobList />);
    expect(await screen.findByTestId('backup-job-details')).toHaveTextContent('Device bad');
    for (const id of ['worse', 'bad', 'bad']) {
      await follow(`overview&job=${id}`);
      expect(await screen.findByTestId('backup-job-details')).toHaveTextContent(`Device ${id}`);
      await settled('worse', 'bad');
      expect(linked()).toEqual(and(status('failed')));
      expect(screen.getByTestId('backup-job-search')).toHaveValue('device');
    }
  });

  it('Back shows the list as that entry had it, not with the filter of the page one came from', async () => {
    window.location.hash = 'job=ok';
    render(<BackupJobList />);
    await settled('run', 'bad', 'ok', 'worse');
    // The address names nothing of the list, as after a press on the tab.
    act(() => replaceUrl('#job=ok'));
    await follow('class=failed');
    await settled('bad', 'worse');
    act(() => window.history.back());
    await settled('run', 'bad', 'ok', 'worse');
    expect(linked()).toBeNull();
  });

  it('a link to another filter replaces the one on screen', async () => {
    window.location.hash = 'class=failed&q=worse';
    render(<BackupJobList />);
    await settled('worse');
    await follow('config=Weekly');
    await settled('ok', 'worse');
    expect(linked()).toEqual(and(config('Weekly')));
  });

  it('a job that is not in the list is said to be missing, over the filtered rows', async () => {
    window.location.hash = 'job=gone&class=failed';
    render(<BackupJobList />);
    expect(await screen.findByTestId('backup-linked-job-not-found')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-job-details')).toBeNull();
    expect(shown()).toEqual(['bad', 'worse']);
  });

  it('an older request for the details that fails does not close the job that was opened again', async () => {
    const answers: Array<(r: Response) => void> = [];
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') return json({ data: rows });
      if (url === '/backup/jobs/bad') return new Promise<Response>((resolve) => { answers.push(resolve); });
      return json(rows.find((r) => url.endsWith(`/${r.id}`)));
    });
    window.location.hash = 'job=bad';
    render(<BackupJobList />);
    await waitFor(() => expect(answers).toHaveLength(1));
    await follow('job=ok');
    await follow('job=bad');
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => answers[0]!(json({ error: 'late' }, 500)));
    expect(window.location.hash).toContain('job=bad');
    expect(screen.queryByText('late')).toBeNull();
  });

  describe('details that are asked for twice', () => {
    const answers: Array<(r: Response) => void> = [];
    beforeEach(() => {
      answers.length = 0;
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/jobs') return json({ data: rows });
        if (url === '/backup/jobs/bad') return new Promise<Response>((resolve) => { answers.push(resolve); });
        return json(rows.find((r) => url.endsWith(`/${r.id}`)));
      });
    });
    const viewDetails = () => fireEvent.click(within(screen.getByTestId('backup-jobs-table-row-bad')).getByRole('button', { name: 'View details' }));
    const close = () => fireEvent.click(within(screen.getByTestId('backup-job-details')).getByRole('button', { name: /close/i }));
    const flush = async () => { for (let i = 0; i < 5; i += 1) await act(async () => {}); };

    it.each(['the button', 'links'])('ask twice, not without end, and say why both failed (%s)', async (by) => {
      if (by === 'links') window.location.hash = 'job=bad';
      render(<BackupJobList />);
      await settled('run', 'bad', 'ok', 'worse');
      if (by === 'links') {
        await waitFor(() => expect(answers).toHaveLength(1));
        await follow('job=ok');
        await follow('job=bad');
      } else {
        viewDetails();
        await screen.findByTestId('backup-job-details');
        close();
        viewDetails();
      }
      await waitFor(() => expect(answers).toHaveLength(2));
      await act(async () => answers[0]!(json({ error: 'first' }, 500)));
      await flush();
      expect(answers).toHaveLength(2);
      await act(async () => answers[1]!(json({ error: 'The job is gone' }, 500)));
      await flush();
      expect(answers).toHaveLength(2);
      expect(screen.queryByTestId('backup-job-details')).toBeNull();
      expect(screen.getByText('The job is gone')).toBeInTheDocument();
    });

    it('keep what the first request brought when the second fails', async () => {
      render(<BackupJobList />);
      await settled('run', 'bad', 'ok', 'worse');
      viewDetails();
      await screen.findByTestId('backup-job-details');
      close();
      viewDetails();
      await waitFor(() => expect(answers).toHaveLength(2));
      await act(async () => answers[0]!(json(JOBS[1])));
      await act(async () => answers[1]!(json({ error: 'late' }, 500)));
      await flush();
      expect(screen.getByTestId('backup-job-details')).toHaveTextContent('boom');
      expect(screen.queryByText('late')).toBeNull();
    });

    it('show nothing when they fail after the panel was closed', async () => {
      render(<BackupJobList />);
      await settled('run', 'bad', 'ok', 'worse');
      viewDetails();
      await screen.findByTestId('backup-job-details');
      close();
      await act(async () => answers[0]!(json({ error: 'late' }, 500)));
      await flush();
      expect(answers).toHaveLength(1);
      expect(screen.queryByText('late')).toBeNull();
      expect(screen.queryByTestId('backup-job-details')).toBeNull();
    });
  });

  it('details that fail late do not close the job opened since', async () => {
    let failFirst!: (r: Response) => void;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') return json({ data: rows });
      if (url === '/backup/jobs/bad') return new Promise<Response>((resolve) => { failFirst = resolve; });
      return json(rows.find((r) => url.endsWith(`/${r.id}`)));
    });
    window.location.hash = 'job=bad';
    render(<BackupJobList />);
    expect(await screen.findByTestId('backup-job-details')).toHaveTextContent('Device bad');
    await follow('job=ok');
    await waitFor(() => expect(screen.getByTestId('backup-job-details')).toHaveTextContent('Device ok'));
    await act(async () => failFirst(json({ error: 'late' }, 500)));
    expect(screen.getByTestId('backup-job-details')).toHaveTextContent('Device ok');
    expect(window.location.hash).toContain('job=ok');
    expect(screen.queryByText('late')).toBeNull();
  });
});

describe('a list that is read again', () => {
  const tick = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('keeps a running job up to date under a filter, and lets it leave when its status changes', async () => {
    vi.useFakeTimers();
    rows = [job('run', { ...running, totalSize: 1000, transferredSize: 250 }), job('other', running), job('bad', { status: 'failed' })];
    window.location.hash = 'class=running';
    render(<BackupJobList />);
    await tick(0);
    expect(shown()).toEqual(['run', 'other']);
    expect(screen.getByTestId('backup-jobs-table-row-run')).toHaveTextContent('25%');
    rows = [job('run', { ...running, totalSize: 1000, transferredSize: 500 }), job('other', running), job('bad', { status: 'failed' })];
    await tick(5000);
    expect(screen.getByTestId('backup-jobs-table-row-run')).toHaveTextContent('50%');
    // One is done, and one that had failed runs again.
    rows = [job('run'), job('other', running), job('bad', running)];
    await tick(5000);
    expect(shown()).toEqual(['other', 'bad']);
  });

  it('never replaces a newer answer with an older one', async () => {
    vi.useFakeTimers();
    const answers: Array<(r: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answers.push(resolve); }));
    render(<BackupJobList />);
    await act(async () => answers[0]!(json({ data: [job('run', running)] })));
    await tick(5000);
    await tick(5000);
    expect(answers).toHaveLength(3);
    await act(async () => answers[2]!(json({ data: [job('run')] })));
    expect(screen.getByTestId('backup-jobs-table-row-run')).toHaveTextContent('Completed');
    await act(async () => answers[1]!(json({ data: [job('run', running)] })));
    expect(screen.getByTestId('backup-jobs-table-row-run')).toHaveTextContent('Completed');
  });

  it('an older read that fails after a newer one succeeded says nothing', async () => {
    const answers: Array<(r: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answers.push(resolve); }));
    const { rerender } = render(<BackupJobList readAgain={1} />);
    rerender(<BackupJobList readAgain={2} />);
    await act(async () => answers[1]!(json({ data: JOBS })));
    await settled('run', 'bad', 'ok', 'worse');
    await act(async () => answers[0]!(json({ error: 'old trouble' }, 500)));
    await act(async () => {});
    expect(screen.queryByText('old trouble')).toBeNull();
    expect(screen.queryByText('Failed to fetch backup jobs')).toBeNull();
    expect(shown()).toHaveLength(4);
  });

  it('takes a slow answer while a newer one is still on its way', async () => {
    vi.useFakeTimers();
    const answers: Array<(r: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answers.push(resolve); }));
    render(<BackupJobList />);
    await act(async () => answers[0]!(json({ data: [job('run', running)] })));
    await tick(10_000);
    await act(async () => answers[1]!(json({ data: [job('run', running), job('new', running)] })));
    expect(shown()).toEqual(['run', 'new']);
  });
});

describe('acting on the rows', () => {
  it('a ticked job that left the filtered list is not stopped with the rest', async () => {
    rows = [job('run', queued), job('other', queued), job('third', queued)];
    window.location.hash = 'class=queued';
    const { rerender } = render(<BackupJobList readAgain={1} />);
    await settled('run', 'other', 'third');
    for (const id of ['run', 'other', 'third']) press(`backup-jobs-table-select-${id}`);
    // It can still be stopped, so only the list keeps it out.
    rows = [job('run', running), job('other', queued), job('third', queued)];
    rerender(<BackupJobList readAgain={2} />);
    await settled('other', 'third');
    press('backup-jobs-bulk-action-stop');
    fireEvent.click(await screen.findByTestId('backup-jobs-stop-confirm'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/backup/jobs/bulk')).toBe(true));
    const [, init] = fetchMock.mock.calls.find(([url]) => url === '/backup/jobs/bulk')!;
    expect(JSON.parse(String(init!.body))).toEqual({ action: 'cancel', ids: ['other', 'third'] });
  });

  it('a tick does not survive a change of the filter or the search', async () => {
    render(<BackupJobList />);
    await settled('run', 'bad', 'ok', 'worse');
    press('backup-jobs-table-select-run');
    expect(screen.getByTestId('backup-jobs-bulk')).toBeInTheDocument();
    press('backup-job-filter-quick-running');
    await settled('run');
    expect(screen.queryByTestId('backup-jobs-bulk')).toBeNull();
    press('backup-jobs-table-select-run');
    type('device');
    await waitFor(() => expect(screen.queryByTestId('backup-jobs-bulk')).toBeNull());
  });

  it('a question that is open when the list changes goes away', async () => {
    render(<BackupJobList />);
    await settled('run', 'bad', 'ok', 'worse');
    fireEvent.click(within(screen.getByTestId('backup-jobs-table-row-run')).getByRole('button', { name: 'Stop' }));
    expect(await screen.findByTestId('backup-jobs-stop-dialog')).toBeInTheDocument();
    // The job is in the new list too: the question goes because the list is another one.
    await follow('class=running');
    await settled('run');
    expect(screen.queryByTestId('backup-jobs-stop-dialog')).toBeNull();
  });

  it('an open question about a job that left the filtered list goes away', async () => {
    rows = [job('wait', queued), job('wait2', queued)];
    window.location.hash = 'class=queued';
    const { rerender } = render(<BackupJobList readAgain={1} />);
    await settled('wait', 'wait2');
    fireEvent.click(within(screen.getByTestId('backup-jobs-table-row-wait')).getByRole('button', { name: 'Stop' }));
    expect(await screen.findByTestId('backup-jobs-stop-dialog')).toBeInTheDocument();
    rows = [job('wait', running), rows[1]!];
    rerender(<BackupJobList readAgain={2} />);
    await settled('wait2');
    await waitFor(() => expect(screen.queryByTestId('backup-jobs-stop-dialog')).toBeNull());
  });

  it('an open question about several jobs keeps those that are still in the list', async () => {
    rows = [job('run', running), job('other', running), job('third', running)];
    const { rerender } = render(<BackupJobList readAgain={1} />);
    await settled('run', 'other', 'third');
    for (const id of ['run', 'other', 'third']) press(`backup-jobs-table-select-${id}`);
    press('backup-jobs-bulk-action-stop');
    await screen.findByTestId('backup-jobs-stop-dialog');
    rows = [job('run'), job('other', running), job('third', running)];
    rerender(<BackupJobList readAgain={2} />);
    await waitFor(() => expect(screen.getByTestId('backup-jobs-table-row-run')).toHaveTextContent('Completed'));
    fireEvent.click(screen.getByTestId('backup-jobs-stop-confirm'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/backup/jobs/bulk')).toBe(true));
    const [, init] = fetchMock.mock.calls.find(([url]) => url === '/backup/jobs/bulk')!;
    expect(JSON.parse(String(init!.body))).toEqual({ action: 'cancel', ids: ['other', 'third'] });
  });

  it('a Stop goes to the job that was pressed, also when the list was read again meanwhile', async () => {
    const { rerender } = render(<BackupJobList readAgain={1} />);
    await settled('run', 'bad', 'ok', 'worse');
    fireEvent.click(within(screen.getByTestId('backup-jobs-table-row-run')).getByRole('button', { name: 'Stop' }));
    rows = [job('newest', running), ...JOBS];
    rerender(<BackupJobList readAgain={2} />);
    await settled('newest', 'run', 'bad', 'ok', 'worse');
    fireEvent.click(await screen.findByTestId('backup-jobs-stop-confirm'));
    await waitFor(() => expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/backup/jobs/run/cancel'));
  });
});

describe('a list that could not be read', () => {
  it.each([
    ['answers 500', async () => json({ error: 'no' }, 500)],
    ['gets no answer', async () => { throw new TypeError('Failed to fetch'); }],
  ])('a refusal stays when the next read %s, and closes an open question', async (_name, next) => {
    const { rerender } = render(<BackupJobList readAgain={1} />);
    await settled('run', 'bad', 'ok', 'worse');
    fireEvent.click(within(screen.getByTestId('backup-jobs-table-row-run')).getByRole('button', { name: 'Stop' }));
    await screen.findByTestId('backup-jobs-stop-dialog');
    fetchMock.mockImplementation(async () => json({ error: 'no' }, 403));
    rerender(<BackupJobList readAgain={2} />);
    await screen.findByTestId('backup-jobs-state-forbidden');
    expect(screen.queryByTestId('backup-jobs-stop-dialog')).toBeNull();
    const before = fetchMock.mock.calls.length;
    fetchMock.mockImplementation(next as never);
    rerender(<BackupJobList readAgain={3} />);
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
    await act(async () => {});
    expect(screen.getByTestId('backup-jobs-state-forbidden')).toBeInTheDocument();
    expect(shown()).toEqual([]);
  });

  it('a refusal of a later read hides the rows and the open job; the next good read brings them back', async () => {
    window.location.hash = 'job=bad';
    const { rerender } = render(<BackupJobList readAgain={1} />);
    expect(await screen.findByTestId('backup-job-details')).toBeInTheDocument();
    fetchMock.mockImplementation(async () => json({ error: 'no' }, 403));
    rerender(<BackupJobList readAgain={2} />);
    expect(await screen.findByTestId('backup-jobs-state-forbidden')).toBeInTheDocument();
    expect(shown()).toEqual([]);
    expect(screen.queryByTestId('backup-job-details')).toBeNull();
    serve();
    rerender(<BackupJobList readAgain={3} />);
    await settled('run', 'bad', 'ok', 'worse');
  });

  it.each([[403, 'forbidden'], [400, 'error']])('%i offers no Retry', async (code, state) => {
    fetchMock.mockImplementation(async () => json({ error: 'no' }, code));
    render(<BackupJobList />);
    expect(await screen.findByTestId(`backup-jobs-state-${state}`)).toBeInTheDocument();
    expect(screen.queryByTestId('backup-jobs-state-retry')).toBeNull();
  });

  it.each([[400, 'Choose one organization', false], [500, 'The store is away', true]])('%i says the reason of the server', async (code, reason, retry) => {
    fetchMock.mockImplementation(async () => json({ error: reason }, code));
    render(<BackupJobList />);
    expect(await screen.findByTestId('backup-jobs-state-error')).toHaveTextContent(reason);
    expect(screen.queryByTestId('backup-jobs-state-retry') !== null).toBe(retry);
  });

  it('a time limit of the database is a failed read with Retry, and no advice to narrow a filter that is not sent', async () => {
    fetchMock.mockImplementation(async () => json({ error: 'The query took too long', code: 'DB_STATEMENT_TIMEOUT' }, 503));
    render(<BackupJobList />);
    expect(await screen.findByTestId('backup-jobs-state-error')).toHaveTextContent('The query took too long');
    expect(screen.getByTestId('backup-jobs-state-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-jobs-state-timeout')).toBeNull();
    expect(document.body).not.toHaveTextContent(/narrow the filter/i);
  });

  it.each([[403, null], [500, 'The store is away']] as const)('%i is shown while a filter that cannot be read holds the list', async (code, reason) => {
    fetchMock.mockImplementation(async () => json({ error: reason ?? 'no' }, code));
    window.location.hash = 'class=exploded';
    render(<BackupJobList />);
    const said = await screen.findByTestId('backup-jobs-held-error');
    if (reason) expect(said).toHaveTextContent(reason);
    expect(screen.getByTestId('backup-jobs-state-unreadable')).toBeInTheDocument();
    expect(within(said).queryByRole('button') !== null).toBe(code === 500);
    serve();
    if (code === 500) {
      fireEvent.click(within(said).getByRole('button'));
      await waitFor(() => expect(screen.queryByTestId('backup-jobs-held-error')).toBeNull());
    }
  });

  it.each(['details', 'list'])('shows both when the list and the details failed (%s first)', async (first) => {
    const { rerender } = render(<BackupJobList readAgain={1} />);
    await settled('run', 'bad', 'ok', 'worse');
    fetchMock.mockImplementation(async (input) => json({ error: String(input) === '/backup/jobs' ? 'list trouble' : 'details trouble' }, 500));
    const details = async () => {
      fireEvent.click(within(screen.getByTestId('backup-jobs-table-row-bad')).getByRole('button', { name: 'View details' }));
      await screen.findByText('details trouble');
    };
    if (first === 'details') await details();
    rerender(<BackupJobList readAgain={2} />);
    await screen.findByText('list trouble');
    if (first === 'list') await details();
    expect(screen.getByText('list trouble')).toBeInTheDocument();
    expect(screen.getByText('details trouble')).toBeInTheDocument();
  });

  it('a failed read keeps the bar and what was typed, and Retry reads it again', async () => {
    fetchMock.mockImplementation(async () => json({ error: 'no' }, 500));
    render(<BackupJobList />);
    await screen.findByTestId('backup-jobs-state-error');
    type('worse');
    serve();
    press('backup-jobs-state-retry');
    await settled('worse');
    expect(screen.getByTestId('backup-job-search')).toHaveValue('worse');
  });
});
