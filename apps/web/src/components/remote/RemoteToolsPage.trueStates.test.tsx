import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RemoteToolsPage from './RemoteToolsPage';
import { fetchWithAuth } from '@/stores/auth';
import { showToast } from '@/components/shared/Toast';

// A partner's person with every right; what others see is in the *.readers.test.tsx files.
const signedIn = vi.hoisted(() => ({
  user: { permissions: [{ resource: '*', action: '*' }] },
  tokens: { accessToken: `x.${btoa('{"scope":"partner"}')}.x` },
}));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select(signedIn),
}));
vi.mock('@/hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: false, subscribe: vi.fn(), send: vi.fn() }),
}));
vi.mock('./ConnectDesktopButton', () => ({ default: () => <button type="button">connect</button> }));
vi.mock('./RemoteTerminal', () => ({ default: ({ deviceHostname }: { deviceHostname?: string }) => <div data-testid="remote-terminal-stub">{deviceHostname ?? 'no name yet'}</div> }));

vi.mock('@/components/shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/shared/Toast')>()),
  showToast: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const answer = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;
let handlers: Handler[] = [];
/** The first handler that answers wins; the device itself is a Windows machine. */
const on = (handler: Handler) => handlers.unshift(handler);
const requests = (part: string) =>
  fetchMock.mock.calls.map(([url, init]) => ({ url: new URL(String(url), 'http://x'), init })).filter(({ url }) => url.pathname.includes(part));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  handlers = [(url) => (url.pathname === '/devices/device-1' ? answer({ hostname: 'host-1', osType: 'windows' }) : answer({ data: [] }))];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (path, init) => {
    const url = new URL(String(path), 'http://x');
    for (const handler of handlers) {
      const response = await handler(url, init);
      if (response) return response;
    }
    throw new Error(`no answer for ${url.pathname}`);
  });
});

afterEach(() => {
  cleanup();
  window.location.hash = '';
  vi.restoreAllMocks();
});

const open = (tab: string) => {
  window.location.hash = `#${tab}`;
  return render(<RemoteToolsPage deviceId="device-1" deviceName="host-1" deviceOs="windows" />);
};

describe('RemoteToolsPage registry', () => {
  it.each(['keys', 'values'])('a session without a second factor that reads %s is told what to do', async (part) => {
    on((url) => (url.pathname.endsWith(`/registry/${part}`) ? answer({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403) : undefined));
    open('registry');
    await screen.findByTitle('New Key');
    if (part === 'keys') fireEvent.click(screen.getAllByRole('button').find((button) => button.className.includes('h-4 w-4'))!);
    expect(await screen.findByText(/Sign out and sign in again with your second factor/)).toBeInTheDocument();
    expect(screen.queryByText(/MFA required/)).toBeNull();
  });

  it('sends a 64-bit edit as text, with the value it started from', async () => {
    on((url) => (url.pathname.endsWith('/registry/values')
      ? answer({ data: [{ name: 'Counter', type: 'REG_QWORD', data: '9007199254740993', dataText: '9007199254740993', exact: true }] })
      : undefined));
    on((_url, init) => (init?.method === 'PUT' ? answer({ success: true }) : undefined));
    open('registry');
    await screen.findByText('Counter');
    fireEvent.click(screen.getByTitle('Edit'));
    fireEvent.change(screen.getByTestId('registry-number-input'), { target: { value: 'FFFFFFFFFFFFFFFF' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(requests('/registry/value').some(({ init }) => init?.method === 'PUT')).toBe(true));
    const put = requests('/registry/value').find(({ init }) => init?.method === 'PUT')!;
    expect(JSON.parse(String(put.init!.body))).toEqual({
      hive: 'HKEY_LOCAL_MACHINE',
      path: '',
      name: 'Counter',
      type: 'REG_QWORD',
      data: '18446744073709551615',
      expected: { type: 'REG_QWORD', data: '9007199254740993' },
    });
  });

  it.each([
    ['no answer in time', () => { throw new DOMException('Request timed out', 'TimeoutError'); }],
    ['an answer that the write is unverified', () => answer({ error: 'Outcome unverified', unverified: true }, 504)],
    // What the API answers for "agent restarted while command was running".
    ['an agent that stopped while it wrote', () => answer({ error: "The device didn't respond in time. The operation may have completed — refresh to verify before retrying.", code: 'AGENT_TIMEOUT', unverified: true }, 503)],
    ['a server error without a code of ours', () => answer({ error: 'Internal Server Error' }, 500)],
    ['a page from something in between', () => new Response('<html>Bad gateway</html>', { status: 502 })],
  ])('%s: says the value may be written, closes the dialog and reads the key again', async (_label, outcome) => {
    let held = 1;
    on((url) => (url.pathname.endsWith('/registry/values')
      ? answer({ data: [{ name: 'Flag', type: 'REG_DWORD', data: held, exact: true }] })
      : undefined));
    on((_url, init) => {
      if (init?.method !== 'PUT') return undefined;
      held = 2; // The device did write it.
      return outcome();
    });
    open('registry');
    await screen.findByText('Flag');
    fireEvent.click(screen.getByTitle('Edit'));
    fireEvent.change(screen.getByTestId('registry-number-input'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('0x00000002 (2)')).toBeInTheDocument();
    expect(screen.queryByTestId('registry-number-input')).toBeNull();
    expect(screen.getByTestId('registry-action-error')).toHaveTextContent(/not known.*may still/);
    expect(screen.queryByText(/Failed to save registry value/)).toBeNull();
    // The API may ask the device twice; the request must not give up before it.
    const put = requests('/registry/value').find(({ init }) => init?.method === 'PUT')!;
    expect(put.init!.signal).toBeInstanceOf(AbortSignal);
  });

  it('a server error with a code of ours did not happen: it is told as a failure', async () => {
    on((url) => (url.pathname.endsWith('/registry/values') ? answer({ data: [{ name: 'Flag', type: 'REG_DWORD', data: 1, exact: true }] }) : undefined));
    on((_url, init) => (init?.method === 'PUT' ? answer({ error: 'The agent refused.', code: 'agent_said_no' }, 500) : undefined));
    open('registry');
    await screen.findByText('Flag');
    fireEvent.click(screen.getByTitle('Edit'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByTestId('registry-action-error')).toHaveTextContent('The agent refused.');
    expect(screen.getByTestId('registry-number-input')).toBeInTheDocument();
  });

  it('deletes with the value that was shown, and says when the device holds another one', async () => {
    on((url) => (url.pathname.endsWith('/registry/values')
      ? answer({ data: [{ name: 'Counter', type: 'REG_QWORD', data: '9007199254740993', dataText: '9007199254740993', exact: true }] })
      : undefined));
    on((_url, init) => (init?.method === 'DELETE' ? answer({ error: 'changed', code: 'registry_value_changed' }, 409) : undefined));
    open('registry');
    await screen.findByText('Counter');
    fireEvent.click(screen.getByTitle('Delete'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    expect(await screen.findByTestId('registry-action-error')).toHaveTextContent(/Nothing was deleted/);
    const sent = requests('/registry/value').find(({ init }) => init?.method === 'DELETE')!;
    expect(JSON.parse(String(sent.init!.body))).toEqual({ expected: { type: 'REG_QWORD', data: '9007199254740993', exact: true } });
  });

  it('says why text was not saved that the device does not hold as plain text', async () => {
    on((url) => (url.pathname.endsWith('/registry/values') ? answer({ data: [{ name: 'Path', type: 'REG_SZ', data: 'a', exact: true }] }) : undefined));
    on((_url, init) => (init?.method === 'PUT' ? answer({ error: 'Not exact.', code: 'registry_value_not_exact' }, 409) : undefined));
    open('registry');
    await screen.findByText('Path');
    fireEvent.click(screen.getByTitle('Edit'));
    const before = requests('/registry/values').length;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByTestId('registry-action-error')).toHaveTextContent(/^This value could not be read exactly/);
    await waitFor(() => expect(requests('/registry/values').length).toBeGreaterThan(before));
  });

  it('a new key that is there already is not called created', async () => {
    vi.mocked(showToast).mockClear();
    on((_url, init) => (init?.method === 'POST' ? answer({ success: true, existed: true }) : undefined));
    open('registry');
    fireEvent.click(await screen.findByTitle('New Key'));
    fireEvent.change(screen.getByPlaceholderText('Enter key name'), { target: { value: 'Breeze' } });
    const before = requests('/registry/keys').length;
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByTestId('registry-action-error')).toHaveTextContent(/^A key with this name already exists/);
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast)).toEqual([expect.objectContaining({ type: 'error', message: expect.stringMatching(/already exists/) })]);
    await waitFor(() => expect(requests('/registry/keys').length).toBeGreaterThan(before));
  });

  it('says when the device did not list every value', async () => {
    on((url) => (url.pathname.endsWith('/registry/values')
      ? answer({ data: [{ name: 'Flag', type: 'REG_DWORD', data: 1, exact: true }], truncated: true })
      : undefined));
    open('registry');
    expect(await screen.findByTestId('registry-values-truncated')).toBeInTheDocument();
  });
});

const task = (name: string, over: Record<string, unknown> = {}) => ({
  path: `\\${name}`, name, state: 'ready', lastRunTime: '2026-01-02T03:00:00Z', lastRunResult: 0, triggers: [], actions: [], ...over,
});

describe('RemoteToolsPage scheduled tasks', () => {
  const list = (tasks: unknown[], meta: Record<string, unknown> = {}) =>
    on((url) => (url.pathname.endsWith('/tasks') ? answer({ data: tasks, meta: { total: tasks.length, ...meta } }) : undefined));
  const detail = (name: string, reply: () => Response | Promise<Response>) =>
    on((url) => (decodeURIComponent(url.pathname).endsWith(`/tasks/\\${name}`) ? reply() : undefined));
  const history = (name: string, reply: () => Response | Promise<Response>) =>
    on((url) => (decodeURIComponent(url.pathname).endsWith(`/tasks/\\${name}/history`) ? reply() : undefined));

  it('shows only what the device sent: no conditions or settings', async () => {
    list([task('Backup')]);
    detail('Backup', () => answer({ data: task('Backup', { actions: [{ type: 'comhandler' }] }) }));
    open('tasks');
    fireEvent.click(await screen.findByText('Backup'));
    const panel = await screen.findByTestId('task-detail');
    fireEvent.click(await within(panel).findByRole('button', { name: 'Actions' }));
    // Not "Start a program": the device named another kind of action.
    expect(within(panel).getByText('comhandler')).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Conditions' })).toBeNull();
    expect(within(panel).queryByRole('button', { name: 'Settings' })).toBeNull();
  });

  it('asks for all the device can list and says when that is not all', async () => {
    list([task('Backup')], { total: 500, truncated: true });
    open('tasks');
    await screen.findByText('Backup');
    expect(requests('/tasks')[0]!.url.searchParams.get('limit')).toBe('500');
    expect(screen.getByTestId('tasks-coverage')).toHaveTextContent('500');
  });

  it('says nothing about a cut list when it is whole', async () => {
    list([task('Backup')], { total: 1, truncated: true });
    open('tasks');
    await screen.findByText('Backup');
    expect(screen.queryByTestId('tasks-coverage')).toBeNull();
  });

  it('tells a result that was not sent from a task that never ran', async () => {
    list([task('NoResult', { lastRunResult: null }), task('NeverRan', { lastRunResult: null, lastRunTime: null }), task('Stopped', { lastRunResult: 267014 })]);
    open('tasks');
    const row = async (name: string) => (await screen.findByText(name)).closest('tr')!;
    expect(await row('NoResult')).toHaveTextContent('Not reported');
    expect(await row('NoResult')).not.toHaveTextContent('Never run');
    expect(await row('NeverRan')).toHaveTextContent('Never run');
    expect(await row('Stopped')).toHaveTextContent('Ended by a user');
  });

  it('takes the earlier task and its buttons away when the next one cannot be read', async () => {
    list([task('First'), task('Second')]);
    detail('First', () => answer({ data: task('First') }));
    detail('Second', () => answer({ error: 'Access is denied.' }, 500));
    open('tasks');
    fireEvent.click(await screen.findByText('First'));
    const panel = await screen.findByTestId('task-detail');
    await within(panel).findByRole('button', { name: 'Run' });
    fireEvent.click(screen.getByText('Second'));
    // At once, not only when the answer comes.
    expect(within(screen.getByTestId('task-detail')).queryByRole('button', { name: 'Run' })).toBeNull();
    const error = await screen.findByTestId('task-detail-error');
    expect(error).toHaveTextContent('Access is denied.');
    const after = screen.getByTestId('task-detail');
    expect(after).toHaveTextContent('Second');
    expect(after).not.toHaveTextContent('First');
    for (const name of ['Run', 'Enable', 'Disable']) expect(within(after).queryByRole('button', { name })).toBeNull();
    detail('Second', () => answer({ data: task('Second') }));
    fireEvent.click(screen.getByTestId('task-detail-error-retry'));
    expect(await within(screen.getByTestId('task-detail')).findByRole('button', { name: 'Run' })).toBeInTheDocument();
  });

  it('ignores the late answer for a task that is no longer chosen', async () => {
    let answerFirst: (response: Response) => void = () => {};
    list([task('First'), task('Second')]);
    detail('First', () => new Promise((resolve) => { answerFirst = resolve; }));
    detail('Second', () => answer({ data: task('Second') }));
    on((_url, init) => (init?.method === 'POST' ? answer({ success: true }) : undefined));
    open('tasks');
    fireEvent.click(await screen.findByText('First'));
    fireEvent.click(screen.getByText('Second'));
    const run = await within(await screen.findByTestId('task-detail')).findByRole('button', { name: 'Run' });
    await act(async () => { answerFirst(answer({ data: task('First') })); });
    expect(screen.getByTestId('task-detail')).not.toHaveTextContent('First');
    fireEvent.click(run);
    fireEvent.click(await screen.findByTestId('device-question-confirm'));
    await waitFor(() => expect(requests('/run')).toHaveLength(1));
    expect(decodeURIComponent(requests('/run')[0]!.url.pathname)).toContain('\\Second/run');
  });

  it('refuses a panel for another task than the one asked for', async () => {
    list([task('First')]);
    detail('First', () => answer({ data: task('Other') }));
    open('tasks');
    fireEvent.click(await screen.findByText('First'));
    await screen.findByTestId('task-detail-error');
    expect(within(screen.getByTestId('task-detail')).queryByRole('button', { name: 'Run' })).toBeNull();
  });

  it('says a history that cannot be read is not an empty one', async () => {
    list([task('First'), task('Second')]);
    detail('First', () => answer({ data: task('First') }));
    detail('Second', () => answer({ data: task('Second') }));
    history('First', () => answer({ data: [{ id: '1', eventId: 102, timestamp: '2026-01-02T03:00:00Z', level: 'info', message: 'first finished' }] }));
    history('Second', () => answer({ error: 'History is off.' }, 500));
    open('tasks');
    fireEvent.click(await screen.findByText('First'));
    fireEvent.click(await within(await screen.findByTestId('task-detail')).findByRole('button', { name: 'History' }));
    await screen.findByText('first finished');
    fireEvent.click(screen.getByText('Second'));
    fireEvent.click(await within(screen.getByTestId('task-detail')).findByRole('button', { name: 'History' }));
    expect(await screen.findByTestId('task-history-error')).toHaveTextContent('History is off.');
    expect(screen.queryByText('first finished')).toBeNull();
    expect(screen.queryByText('No history available')).toBeNull();
  });
});

describe('RemoteToolsPage event log', () => {
  const event = (recordId: number, over: Record<string, unknown> = {}) => ({
    recordId, timeCreated: '2026-01-02T03:00:00Z', level: 'error', source: 'Disk', eventId: 7, message: `event ${recordId}`, category: '', user: null, computer: '', ...over,
  });
  const events = (reply: (url: URL) => Response | Promise<Response>) =>
    on((url) => (url.pathname.endsWith('/events') ? reply(url) : undefined));
  const page = (rows: unknown[], meta: Record<string, unknown> = {}) => answer({ data: rows, meta: { hasMore: false, filterApplied: true, ...meta } });
  const lastQuery = () => requests('/events').at(-1)!.url.searchParams;
  const openFilters = () => fireEvent.click(screen.getByRole('button', { name: /Filters/ }));

  it('asks the device for every chosen level, the source, the event id and the dates', async () => {
    events(() => page([event(5)]));
    open('eventlog');
    await screen.findByText('event 5');
    openFilters();
    fireEvent.click(screen.getByRole('button', { name: 'Warning' }));
    fireEvent.click(screen.getByRole('button', { name: 'Error' }));
    await waitFor(() => expect(lastQuery().get('levels')).toBe('warning,error'));
    fireEvent.change(await screen.findByDisplayValue('All Sources'), { target: { value: 'Disk' } });
    await waitFor(() => expect(lastQuery().get('source')).toBe('Disk'));
    fireEvent.change(screen.getByPlaceholderText('e.g., 7036'), { target: { value: '7' } });
    await waitFor(() => expect(lastQuery().get('eventId')).toBe('7'));
    fireEvent.change(screen.getByDisplayValue('All Time'), { target: { value: '24h' } });
    await waitFor(() => expect(lastQuery().get('startTime')).toBeTruthy());
    const hours = (Date.now() - Date.parse(lastQuery().get('startTime')!)) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThan(24.1);
    expect(lastQuery().get('levels')).toBe('warning,error');
  });

  it('says how far back the list goes and loads older events from there', async () => {
    events((url) => (url.searchParams.has('beforeRecordId')
      ? page([event(3)])
      : page([event(5), event(4)], { hasMore: true })));
    open('eventlog');
    await screen.findByText('event 5');
    expect(screen.getByTestId('events-coverage')).toHaveTextContent(/2 events loaded/);
    fireEvent.click(screen.getByTestId('events-load-older'));
    await screen.findByText('event 3');
    expect(screen.getByText('event 5')).toBeInTheDocument();
    expect(lastQuery().get('beforeRecordId')).toBe('4');
    expect(screen.getByTestId('events-coverage')).toHaveTextContent(/3 events loaded/);
    expect(screen.queryByTestId('events-load-older')).toBeNull();
  });

  it('says that the text search covers the loaded events only, and does not ask again per letter', async () => {
    events(() => page([event(5)], { hasMore: true }));
    open('eventlog');
    await screen.findByText('event 5');
    const before = requests('/events').length;
    fireEvent.change(screen.getByPlaceholderText('Search events...'), { target: { value: 'nothing like it' } });
    expect(screen.getByTestId('events-coverage')).toHaveTextContent('The search looks only in the loaded events.');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(requests('/events')).toHaveLength(before);
  });

  it('says when the device did not use the filter', async () => {
    events(() => page([], { filterApplied: false }));
    open('eventlog');
    expect(await screen.findByTestId('events-filter-ignored')).toBeInTheDocument();
  });

  it('drops the events of the earlier log when the next one cannot be read', async () => {
    on((url) => (url.pathname.endsWith('/eventlogs') ? answer({ data: [{ name: 'System', displayName: 'System' }, { name: 'Setup', displayName: 'Setup' }] }) : undefined));
    events((url) => (url.pathname.includes('/Setup/') ? answer({ error: 'Log is locked.' }, 500) : page([event(5)])));
    open('eventlog');
    await screen.findByText('event 5');
    fireEvent.click(await screen.findByRole('button', { name: 'Setup' }));
    await screen.findByText('Log is locked.');
    expect(screen.queryByText('event 5')).toBeNull();
    expect(screen.queryByTestId('events-coverage')).toBeNull();
  });

  it('shows a verbose level as verbose and an unreadable one as unknown, with the word of the device', async () => {
    events(() => page([event(5, { level: 'verbose' }), event(4, { level: 'unknown', levelText: 'Fehler' })]));
    open('eventlog');
    expect((await screen.findByText('event 5')).closest('tr')).toHaveTextContent('Verbose');
    const row = screen.getByText('event 4').closest('tr')!;
    expect(row).toHaveTextContent('Unknown');
    expect(row).toHaveTextContent('Fehler');
    expect(row).not.toHaveTextContent('Information');
  });

  it('says when the details of an event cannot be read', async () => {
    events(() => page([event(5)]));
    on((url) => (url.pathname.endsWith('/events/5') ? answer({ error: 'Event not found.' }, 500) : undefined));
    open('eventlog');
    fireEvent.click(await screen.findByText('event 5'));
    expect(await screen.findByTestId('event-detail-error')).toHaveTextContent('Event not found.');
  });
});

describe('RemoteToolsPage services and processes', () => {
  it('shows a failed service as failed and an unreadable one as unknown', async () => {
    on((url) => (url.pathname.endsWith('/services') ? answer({ data: [
      { name: 'web', displayName: 'web unit', status: 'failed', startType: 'auto', account: '' },
      { name: 'odd', displayName: 'odd unit', status: 'unknown', startType: 'unknown', account: '' },
    ] }) : undefined));
    open('services');
    const web = (await screen.findByText('web unit')).closest('tr')!;
    expect(web).toHaveTextContent('Failed');
    const odd = screen.getByText('odd unit').closest('tr')!;
    expect(within(odd).getAllByText('Unknown')).toHaveLength(2);
    expect(odd).not.toHaveTextContent('Stopped');
    expect(odd).not.toHaveTextContent('Manual');
  });

  it('says nothing about dependencies the device did not send', async () => {
    on((url) => (url.pathname.endsWith('/services') ? answer({ data: [
      { name: 'web', displayName: 'web unit', status: 'running', startType: 'auto', account: '', dependencies: [] },
    ] }) : undefined));
    open('services');
    fireEvent.click(await screen.findByText('web unit'));
    await screen.findByTestId('service-startup-type');
    expect(screen.queryByText('Dependent Services')).toBeNull();
    expect(screen.queryByText('Dependencies')).toBeNull();
  });

  it('has no status for a process, because the device does not read it', async () => {
    on((url) => (url.pathname.endsWith('/processes') ? answer({ data: [{ pid: 7, name: 'job', user: 'u', cpuPercent: 0, memoryMb: 1, status: 'running' }] }) : undefined));
    open('processes');
    expect((await screen.findByText('job')).closest('tr')).not.toHaveTextContent('Running');
    expect(screen.queryByRole('columnheader', { name: 'Status' })).toBeNull();
  });
});

describe('RemoteToolsPage actions whose outcome is not known', () => {
  const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
  const confirm = () => fireEvent.click(screen.getByTestId('device-question-confirm'));
  const service = (action: string, status: string) => ({
    tab: 'services', list: '/services', sent: `/services/web/${action}`,
    rows: [{ name: 'web', displayName: 'web unit', status, startType: 'auto', account: '' }],
    act: async () => {
      const label = action[0]!.toUpperCase() + action.slice(1);
      fireEvent.click(within((await screen.findByText('web unit')).closest('tr')!).getByTitle(new RegExp(`^${label}`)));
      if (action !== 'start') confirm();
    },
  });
  const taskAction = (action: string, state: string) => ({
    tab: 'tasks', list: '/tasks', sent: `/${action}`, rows: [task('Backup', { state })],
    act: async () => {
      fireEvent.click(await screen.findByText('Backup'));
      fireEvent.click(await within(await screen.findByTestId('task-detail')).findByRole('button', { name: action[0]!.toUpperCase() + action.slice(1) }));
      if (action !== 'enable') confirm();
    },
  });
  const actions = {
    'ending a process': {
      tab: 'processes', list: '/processes', sent: '/processes/7/kill', rows: [{ pid: 7, name: 'job', user: 'u', cpuPercent: 0, memoryMb: 1 }],
      act: async () => {
        await screen.findByText('job');
        fireEvent.click(screen.getByTitle('Kill Process'));
        confirm();
      },
    },
    'starting a service': service('start', 'stopped'),
    'stopping a service': service('stop', 'running'),
    'restarting a service': service('restart', 'running'),
    'running a task': taskAction('run', 'ready'),
    'enabling a task': taskAction('enable', 'disabled'),
    'disabling a task': taskAction('disable', 'ready'),
  };
  const run = async (name: keyof typeof actions, outcome: () => Response) => {
    vi.mocked(showToast).mockClear();
    const { tab, list, sent, rows, act: start } = actions[name];
    on((url) => (url.pathname.endsWith(list) ? answer({ data: rows, meta: { total: 1 } }) : undefined));
    on((url) => (decodeURIComponent(url.pathname).endsWith('/tasks/\\Backup') ? answer({ data: rows[0] }) : undefined));
    on((url, init) => (!init?.method && url.pathname.endsWith('/processes/7') ? answer({ data: rows[0] }) : undefined));
    on((_url, init) => (init?.method === 'POST' ? outcome() : undefined));
    open(tab);
    await start();
    await waitFor(() => expect(requests(sent)).toHaveLength(1));
    const at = fetchMock.mock.calls.findIndex(([, init]) => init?.method === 'POST');
    await waitFor(() => expect(vi.mocked(showToast)).toHaveBeenCalled());
    const readAgain = () => fetchMock.mock.calls.slice(at).some(([url]) => new URL(String(url), 'http://x').pathname.endsWith(list));
    return { toasts: vi.mocked(showToast).mock.calls.map(([toast]) => toast), readAgain };
  };
  const names = Object.keys(actions) as Array<keyof typeof actions>;

  describe.each(names)('%s', (name) => {
    it.each([
      ['no answer in time', () => { throw new DOMException('Request timed out', 'TimeoutError'); }],
      ['an answer that says so', () => answer({ error: 'Device unreachable', code: 'DEVICE_UNREACHABLE', unverified: true }, 503)],
      ['an agent that stopped while it worked', () => answer({ error: 'x', code: 'AGENT_TIMEOUT', unverified: true }, 503)],
      ['a server error without a code of ours', () => answer({ error: 'Internal Server Error' }, 500)],
    ])('%s: says once that it is not known and may still happen', async (_label, outcome) => {
      const { toasts, readAgain } = await run(name, outcome);
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({ type: 'error', message: expect.stringMatching(/not known whether this was done.*may still/) });
      // The list is read again: it is what the message sends the technician to.
      await waitFor(() => expect(readAgain()).toBe(true));
      // Nothing is left on screen that repeats it with one click.
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('an answer of the device stays a failure', async () => {
      const { toasts } = await run(name, () => answer({ error: 'Access is denied.', code: 'AGENT_EXECUTION_FAILED' }, 500));
      expect(toasts).toHaveLength(1);
      expect(toasts[0]!.message).not.toMatch(/not known/);
    });
  });

  it.each(['running a task', 'enabling a task', 'disabling a task'] as const)('%s: reads the open panel again', async (name) => {
    await run(name, () => answer({ error: 'x', unverified: true }, 503));
    await waitFor(() => expect(requests('/tasks/').filter(({ url, init }) => !init?.method && decodeURIComponent(url.pathname).endsWith('\\Backup'))).toHaveLength(2));
  });
});

describe('RemoteToolsPage device', () => {
  it('names the device and its organization as links', async () => {
    on((url) => (url.pathname === '/devices/device-1'
      ? answer({ hostname: 'pc-9', displayName: 'Front desk', osType: 'windows', orgId: 'org-1', orgName: 'Contoso' })
      : undefined));
    open('processes');
    const org = await screen.findByRole('link', { name: 'Contoso' });
    expect(org).toHaveAttribute('href', '/organizations/org-1');
    const line = within(screen.getByTestId('remote-device-line'));
    expect(line.getByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/device-1');
    expect(line.getByText('pc-9')).toBeInTheDocument();
    expect(line.getByText('(Windows)')).toBeInTheDocument();
  });

  it('says that the device could not be read, and reads it again', async () => {
    let status = 500;
    on((url) => (url.pathname === '/devices/device-1' ? (status === 200 ? answer({ hostname: 'host-real', osType: 'linux' }) : answer({ error: 'Database is busy.' }, status)) : undefined));
    window.location.hash = '#processes';
    render(<RemoteToolsPage deviceId="device-1" deviceName="Loading..." deviceOs="windows" />);
    const error = await screen.findByTestId('remote-tools-device-error');
    expect(error).toHaveTextContent('Database is busy.');
    status = 200;
    fireEvent.click(screen.getByTestId('remote-tools-device-error-retry'));
    expect(await screen.findByRole('link', { name: 'host-real' })).toBeInTheDocument();
    expect(screen.queryByTestId('remote-tools-device-error')).toBeNull();
  });
});

describe('RemoteToolsPage while a list is read', () => {
  const never = () => new Promise<Response>(() => {});

  it.each([
    ['processes', '/processes', () => screen.getByTestId('processes-tiles')],
  ])('%s: shows no zeros', async (tab, path, counts) => {
    on((url) => (url.pathname.endsWith(path) ? never() : undefined));
    open(tab);
    await screen.findByTestId('remote-device-line');
    expect(counts()).not.toHaveTextContent('0');
    expect(screen.queryByText(/Showing 0/)).toBeNull();
  });

  it('services: no count at all', async () => {
    on((url) => (url.pathname.endsWith('/services') ? never() : undefined));
    open('services');
    await screen.findByTestId('remote-device-line');
    expect(screen.queryByText(/services on host-1/)).toBeNull();
    expect(screen.queryByText(/Showing 0/)).toBeNull();
  });

  it('tasks: no "0 tasks"', async () => {
    on((url) => (url.pathname.endsWith('/tasks') ? never() : undefined));
    open('tasks');
    await screen.findByTestId('remote-device-line');
    expect(screen.queryByText(/^0 task/)).toBeNull();
  });

  it('gives the terminal the name of the device only once it is read', async () => {
    let release!: (response: Response) => void;
    on((url) => (url.pathname === '/devices/device-1' ? new Promise<Response>((resolve) => { release = resolve; }) : undefined));
    window.location.hash = '#terminal';
    render(<RemoteToolsPage deviceId="device-1" deviceName="Loading device..." deviceOs="windows" />);
    expect(await screen.findByTestId('remote-terminal-stub')).toHaveTextContent('no name yet');
    release(answer({ hostname: 'host-real', osType: 'windows' }));
    await waitFor(() => expect(screen.getByTestId('remote-terminal-stub')).toHaveTextContent('host-real'));
  });
});

describe('RemoteToolsPage dialogs', () => {
  it('ending a process: a dialog that Escape closes', async () => {
    on((url) => (url.pathname.endsWith('/processes') ? answer({ data: [{ pid: 7, name: 'calc.exe', user: 'x', cpuPercent: 1, memoryMb: 1 }], meta: { total: 1 } }) : undefined));
    open('processes');
    fireEvent.click(await screen.findByTitle('Kill Process'));
    const dialog = await screen.findByRole('dialog', { name: 'Kill this process?' });
    expect(dialog).toHaveTextContent('calc.exe');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it.each([
    ['Spooler', 'Stop Service', 'Stop this service?'],
    ['BreezeAgent', 'Restart Service', 'Restart this service?'],
  ])('%s, %s: a dialog that Escape closes', async (name, action, title) => {
    on((url) => (url.pathname.endsWith('/services') ? answer({ data: [{ name, displayName: name, status: 'running', startType: 'auto', account: 'x' }], meta: { total: 1 } }) : undefined));
    open('services');
    fireEvent.click(await screen.findByTitle(action));
    const dialog = await screen.findByRole('dialog', { name: title });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('the details of an event: a dialog that Escape closes', async () => {
    on((url) => (url.pathname.endsWith('/eventlogs') ? answer({ data: [{ name: 'System', displayName: 'System' }] }) : undefined));
    on((url) => (url.pathname.endsWith('/events')
      ? answer({ data: [{ recordId: 5, timeCreated: '2026-05-02T10:00:00Z', level: 'error', source: 'disk', eventId: 11, message: 'Bad block', category: '', user: null, computer: 'pc' }], meta: { hasMore: false } }) : undefined));
    on((url) => (url.pathname.endsWith('/events/5') ? answer({ error: 'gone' }, 404) : undefined));
    open('eventlog');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(await screen.findByText('Bad block'));
    const dialog = await screen.findByRole('dialog', { name: 'Event details' });
    expect(within(dialog).getByText('Bad block')).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('RemoteToolsPage agent restart', () => {
  const agent = { name: 'BreezeAgent', displayName: 'Breeze Agent', status: 'running', startType: 'auto', account: 'x' };

  const restartAndWait = async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    open('services');
    fireEvent.click(await screen.findByTitle('Restart Service'));
    fireEvent.click(await screen.findByTestId('device-question-confirm'));
    await screen.findByText('Agent Restarting');
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
  };
  afterEach(() => vi.useRealTimers());

  it('says that it stopped waiting, and what to check', async () => {
    let restarted = false;
    on((url, init) => {
      if (init?.method === 'POST') { restarted = true; return answer({ success: true }); }
      if (url.pathname.endsWith('/services')) return restarted ? answer({ error: 'The device is offline.' }, 503) : answer({ data: [agent], meta: { total: 1 } });
      if (url.pathname === '/devices/device-1') return answer({ hostname: 'host-1', osType: 'windows', status: 'offline' });
      return undefined;
    });
    await restartAndWait();
    const notice = await screen.findByTestId('agent-restart-gave-up');
    expect(notice).toHaveTextContent('stopped waiting');
    expect(notice).toHaveTextContent('turned on');
    expect(notice).toHaveTextContent('did not report back');
    expect(screen.queryByText('Agent Restarting')).toBeNull();
  });

  it.each([
    ['was refused', () => answer({ error: 'Database is busy.' }, 500)],
    ['got no answer', () => { throw new TypeError('Failed to fetch'); }],
  ])('says that the status could not be read when every request for it %s', async (_case, status) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let restarted = false;
    on((url, init) => {
      if (init?.method === 'POST') { restarted = true; return answer({ success: true }); }
      if (url.pathname.endsWith('/services')) return restarted ? answer({ error: 'The device is offline.' }, 503) : answer({ data: [agent], meta: { total: 1 } });
      if (url.pathname === '/devices/device-1') return restarted ? status() : answer({ hostname: 'host-1', osType: 'windows', status: 'online' });
      return undefined;
    });
    await restartAndWait();
    const notice = await screen.findByTestId('agent-restart-gave-up');
    expect(notice).toHaveTextContent('status of the device could not be read');
    expect(notice).not.toHaveTextContent('did not report back');
  });

  it('takes the notice back once the device answers', async () => {
    let away = false;
    on((url, init) => {
      if (init?.method === 'POST') { away = true; return answer({ success: true }); }
      if (url.pathname.endsWith('/services')) return away ? answer({ error: 'The device is offline.' }, 503) : answer({ data: [agent], meta: { total: 1 } });
      if (url.pathname === '/devices/device-1') return answer({ hostname: 'host-1', osType: 'windows', status: 'offline' });
      return undefined;
    });
    await restartAndWait();
    await screen.findByTestId('agent-restart-gave-up');
    away = false;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByTestId('agent-restart-gave-up')).toBeNull());
  });
});

describe('RemoteToolsPage lists that are only a part', () => {
  const proc = { pid: 7, name: 'node', user: 'x', cpuPercent: 3, memoryMB: 10 };
  const service = { name: 'svc', displayName: 'Svc', status: 'running', startType: 'auto', account: 'x' };

  it('Processes says how many of all are listed, and the tiles claim no total', async () => {
    on((url) => (url.pathname.endsWith('/processes') ? answer({ data: [proc], meta: { total: 812 } }) : undefined));
    open('processes');
    expect(await screen.findByTestId('processes-coverage')).toHaveTextContent(/1 of 812/);
    expect(screen.getByTestId('processes-tiles')).toHaveTextContent('1 of 812');
    expect(screen.getByText('CPU of those listed')).toBeInTheDocument();
    expect(screen.getByText('Memory of those listed')).toBeInTheDocument();
    expect(screen.queryByText('Total CPU')).toBeNull();
    expect(screen.queryByText(/Showing 1 of 1/)).toBeNull();
  });

  it('Processes says nothing of the kind when the list is whole', async () => {
    on((url) => (url.pathname.endsWith('/processes') ? answer({ data: [proc], meta: { total: 1 } }) : undefined));
    open('processes');
    await screen.findByText('node');
    expect(screen.queryByTestId('processes-coverage')).toBeNull();
    expect(screen.getByText('Total CPU')).toBeInTheDocument();
  });

  it('Services says that the device has more, without a total it does not know', async () => {
    on((url) => (url.pathname.endsWith('/services') ? answer({ data: [service], meta: { total: 512 } }) : undefined));
    open('services');
    expect(await screen.findByTestId('services-coverage')).toHaveTextContent('The device has more services than the 1 listed here.');
    expect(screen.queryByText(/1 of 1 services/)).toBeNull();
  });

  it('Services shows its count when the list is whole', async () => {
    on((url) => (url.pathname.endsWith('/services') ? answer({ data: [service], meta: { total: 1 } }) : undefined));
    open('services');
    expect(await screen.findByText(/1 of 1 services/)).toBeInTheDocument();
    expect(screen.queryByTestId('services-coverage')).toBeNull();
  });
});
