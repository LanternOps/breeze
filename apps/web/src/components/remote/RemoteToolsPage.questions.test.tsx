import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RemoteToolsPage from './RemoteToolsPage';
import { fetchWithAuth, handleSessionExpired } from '@/stores/auth';
import { showToast } from '@/components/shared/Toast';

/** What Remote Tools asks before an action on the device, and what it says after it. */

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
}));
vi.mock('@/hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: false, subscribe: vi.fn(), send: vi.fn() }),
}));
vi.mock('./ConnectDesktopButton', () => ({ default: () => <button type="button">connect</button> }));
vi.mock('./RemoteTerminal', () => ({ default: () => <div /> }));
vi.mock('@/components/shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/shared/Toast')>()),
  showToast: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
const pathOf = (url: unknown) => decodeURIComponent(new URL(String(url), 'http://x').pathname);
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => pathOf(url));
const reads = (end: string) => fetchMock.mock.calls.filter(([url, init]) => !init?.method && pathOf(url).endsWith(end)).length;
const toasts = () => vi.mocked(showToast).mock.calls.map(([toast]) => toast);

const calc = { pid: 7, name: 'calc.exe', user: 'sam', cpuPercent: 1, memoryMb: 1 };
const spooler = { name: 'Spooler', displayName: 'Print Spooler', status: 'running', startType: 'auto', account: 'x' };
const backup = { path: '\\Backup', name: 'Backup', state: 'ready', triggers: [], actions: [] };

/** What the device holds now, and how it answers a change. */
let device: { processes: unknown[]; services: unknown[]; tasks: unknown[] };
let onPost: (path: string) => Response | Promise<Response>;
/** How the device answers for process 7 alone. */
let onCheck: () => Response | Promise<Response>;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(showToast).mockClear();
  device = { processes: [calc], services: [spooler], tasks: [backup] };
  onPost = () => answer({ success: true });
  onCheck = () => answer({ data: calc });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, init) => {
    const path = pathOf(url);
    if (init?.method === 'POST') return onPost(path);
    if (path === '/devices/device-1') return answer({ hostname: 'host-1', osType: 'windows' });
    const list = (['processes', 'services', 'tasks'] as const).find((name) => path.endsWith(`/${name}`));
    if (list) return answer({ data: device[list], meta: { total: device[list].length } });
    if (path.endsWith('/processes/7')) return onCheck();
    if (path.endsWith('/tasks/\\Backup')) return answer({ data: device.tasks[0] });
    return answer({ data: [] });
  });
});

afterEach(() => {
  cleanup();
  window.location.hash = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const open = async (tab: string, text: string) => {
  window.location.hash = `#${tab}`;
  render(<RemoteToolsPage deviceId="device-1" deviceName="host-1" deviceOs="windows" />);
  await screen.findByTestId('remote-device-line');
  return (await screen.findByText(text)).closest('tr')!;
};
const confirm = (dialog: HTMLElement) => fireEvent.click(within(dialog).getByTestId('device-question-confirm'));

const asking = [
  {
    what: 'ending a process', tab: 'processes', text: 'calc.exe', button: 'Kill Process', list: '/processes',
    title: 'Kill this process?', says: [/calc\.exe/, /PID 7/, /host-1/, /unsaved work/i], sent: '/processes/7/kill',
    after: () => { device.processes = []; }, told: /calc\.exe \(PID 7\) was told to end/,
  },
  {
    what: 'stopping a service', tab: 'services', text: 'Print Spooler', button: 'Stop Service', list: '/services',
    title: 'Stop this service?', says: [/Print Spooler/, /host-1/, /until it is started again/], sent: '/services/Spooler/stop',
    after: () => { device.services = [{ ...spooler, status: 'stopped' }]; }, told: /Print Spooler was stopped/,
  },
  {
    what: 'restarting a service', tab: 'services', text: 'Print Spooler', button: 'Restart Service', list: '/services',
    title: 'Restart this service?', says: [/Print Spooler/, /host-1/, /interrupted/], sent: '/services/Spooler/restart',
    after: () => {}, told: /Print Spooler was restarted/,
  },
  {
    what: 'running a task', tab: 'tasks', text: 'Backup', button: 'Run now', list: '/tasks',
    title: 'Run this task now?', says: [/Backup/, /host-1/, /outside its schedule/], sent: '/tasks/\\Backup/run',
    after: () => { device.tasks = [{ ...backup, state: 'running' }]; }, told: /Backup was started/,
  },
  {
    what: 'disabling a task', tab: 'tasks', text: 'Backup', button: 'Disable', list: '/tasks',
    title: 'Disable this task?', says: [/Backup/, /host-1/, /until it is enabled again/], sent: '/tasks/\\Backup/disable',
    after: () => { device.tasks = [{ ...backup, state: 'disabled' }]; }, told: /Backup was disabled/,
  },
];

describe('RemoteToolsPage asks before a risky action', () => {
  it.each(asking)('$what: names the object and the device, and says what will happen', async ({ tab, text, button, title, says, sent }) => {
    const row = await open(tab, text);
    fireEvent.click(within(row).getByTitle(button));
    const dialog = await screen.findByRole('dialog', { name: title });
    for (const part of says) expect(dialog).toHaveTextContent(part);
    expect(posts()).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posts()).toEqual([]);
    fireEvent.click(within(row).getByTitle(button));
    confirm(await screen.findByRole('dialog', { name: title }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toMatch(new RegExp(`${sent.replace(/\\/g, '\\\\')}$`));
  });

  it.each(asking)('$what: says that it worked, and the question stays until the list is read again', async ({ tab, text, button, title, list, after, told }) => {
    const row = await open(tab, text);
    let release: () => void = () => {};
    onPost = () => { after(); return answer({ success: true }); };
    const serve = fetchMock.getMockImplementation()!;
    const before = reads(list);
    fetchMock.mockImplementation(async (url, init) => {
      const reply = await serve(url, init);
      if (!init?.method && pathOf(url).endsWith(list)) await new Promise<void>((resolve) => { release = resolve; });
      return reply;
    });
    fireEvent.click(within(row).getByTitle(button));
    confirm(await screen.findByRole('dialog', { name: title }));
    await waitFor(() => expect(reads(list)).toBe(before + 1));
    expect(screen.getByRole('dialog', { name: title })).toBeInTheDocument();
    await act(async () => { release(); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ type: 'success', message: expect.stringMatching(told) });
    expect(reads(list)).toBe(before + 1);
  });

  it.each(asking)('$what: a refusal shows the reason of the device in the question', async ({ tab, text, button, title }) => {
    onPost = () => answer({ error: 'Blocked by local rule 12.', code: 'AGENT_EXECUTION_FAILED' }, 500);
    const row = await open(tab, text);
    fireEvent.click(within(row).getByTitle(button));
    const dialog = await screen.findByRole('dialog', { name: title });
    confirm(dialog);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Blocked by local rule 12.');
    expect(toasts()).toEqual([expect.objectContaining({ type: 'error', message: 'Blocked by local rule 12.' })]);
    // It can be tried again from here, or left.
    onPost = () => answer({ success: true });
    confirm(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a second press sends nothing twice', async () => {
    let release: (response: Response) => void = () => {};
    onPost = () => new Promise((resolve) => { release = resolve; });
    const row = await open('services', 'Print Spooler');
    fireEvent.click(within(row).getByTitle('Stop Service'));
    const dialog = await screen.findByRole('dialog', { name: 'Stop this service?' });
    confirm(dialog);
    confirm(dialog);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(posts()).toHaveLength(1));
    await act(async () => { release(answer({ success: true })); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts()).toHaveLength(1);
  });

  it('says what a restart of the Breeze agent does to the device', async () => {
    device.services = [{ ...spooler, name: 'BreezeAgent', displayName: 'Breeze Agent' }];
    const row = await open('services', 'Breeze Agent');
    fireEvent.click(within(row).getByTitle('Restart Service'));
    const dialog = await screen.findByRole('dialog', { name: 'Restart this service?' });
    expect(dialog).toHaveTextContent(/host-1/);
    expect(dialog).toHaveTextContent(/disconnected from Breeze for a short time/);
    confirm(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(toasts()).toEqual([expect.objectContaining({ type: 'success', message: expect.stringMatching(/agent is restarting/) })]);
  });
});

describe('RemoteToolsPage does not ask before a harmless action', () => {
  it('starting a service: at once, and says so', async () => {
    device.services = [{ ...spooler, status: 'stopped' }];
    const row = await open('services', 'Print Spooler');
    fireEvent.click(within(row).getByTitle('Start Service'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(toasts()).toEqual([{ type: 'success', message: 'Print Spooler was started.' }]));
    expect(posts()).toHaveLength(1);
  });

  it('enabling a task: at once, and says so', async () => {
    device.tasks = [{ ...backup, state: 'disabled' }];
    const row = await open('tasks', 'Backup');
    fireEvent.click(within(row).getByTitle('Enable'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(toasts()).toEqual([{ type: 'success', message: 'Backup was enabled.' }]));
    expect(posts()).toHaveLength(1);
  });
});

describe('RemoteToolsPage and a process that is gone', () => {
  // What the API answers when the agent says "process not found: process does not exist".
  it.each([
    ['process not found: process does not exist', 'PATH_NOT_FOUND', 404],
    ['failed to terminate process 7 (calc.exe): os: process already finished', 'AGENT_EXECUTION_FAILED', 500],
    ['failed to terminate process 7 (calc.exe): no such process', 'AGENT_EXECUTION_FAILED', 500],
  ])('"%s" is not an error', async (error, code, status) => {
    onPost = () => { device.processes = []; return answer({ error, code }, status); };
    const row = await open('processes', 'calc.exe');
    fireEvent.click(within(row).getByTitle('Kill Process'));
    confirm(await screen.findByRole('dialog', { name: 'Kill this process?' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(toasts()).toEqual([{ type: 'success', message: 'calc.exe (PID 7) had already ended.' }]);
    expect(screen.queryByText('calc.exe')).toBeNull();
  });

  it('a device that is not found stays an error', async () => {
    onPost = () => answer({ error: 'Device not found or access denied' }, 404);
    const row = await open('processes', 'calc.exe');
    fireEvent.click(within(row).getByTitle('Kill Process'));
    confirm(await screen.findByRole('dialog', { name: 'Kill this process?' }));
    await waitFor(() => expect(toasts()).toEqual([expect.objectContaining({ type: 'error' })]));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  const refreshWith = async (processes: unknown[]) => {
    device.processes = processes;
    const before = reads('/processes');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', hidden: true }));
    await waitFor(() => expect(reads('/processes')).toBe(before + 1));
    await act(async () => {});
  };

  it('the question keeps the process it was opened for when the list is read again without it', async () => {
    const row = await open('processes', 'calc.exe');
    fireEvent.click(within(row).getByTitle('Kill Process'));
    await refreshWith([]);
    expect(screen.getByRole('dialog')).toHaveTextContent(/calc\.exe.*PID 7/);
  });

  describe('reads the process from the device just before it sends the command', () => {
    // The list in the browser still shows calc.exe in all of these.
    const kill = async () => {
      const row = await open('processes', 'calc.exe');
      fireEvent.click(within(row).getByTitle('Kill Process'));
      const before = reads('/processes');
      confirm(await screen.findByRole('dialog'));
      return before;
    };

    it.each([
      ['the number belongs to another process now', () => answer({ data: { ...calc, name: 'lsass.exe' } })],
      ['the process is gone', () => answer({ error: 'process not found: process does not exist', code: 'PATH_NOT_FOUND' }, 404)],
    ])('%s: sends nothing, says so and reads the list again', async (_case, check) => {
      onCheck = () => { device.processes = []; return check(); };
      const before = await kill();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(posts()).toEqual([]);
      expect(toasts()).toEqual([{ type: 'success', message: 'calc.exe (PID 7) had already ended.' }]);
      expect(reads('/processes')).toBe(before + 1);
      expect(screen.queryByText('calc.exe')).toBeNull();
    });

    it.each([
      ['the device is offline', () => answer({ error: 'Device unreachable', code: 'DEVICE_UNREACHABLE' }, 503)],
      ['there is no answer', () => { throw new TypeError('Failed to fetch'); }],
      ['the answer is not JSON', () => new Response('<html>', { status: 500 })],
      ['the answer names no process', () => answer({ data: {} })],
      ['the device itself is not found', () => answer({ error: 'Device not found or access denied' }, 404)],
    ])('%s: sends nothing, and the question stays and says that it could not be checked', async (_case, check) => {
      onCheck = check;
      await kill();
      expect(await screen.findByRole('alert')).toHaveTextContent(/could not be checked.*nothing was sent/i);
      expect(screen.getByRole('dialog', { name: 'Kill this process?' })).toBeInTheDocument();
      expect(posts()).toEqual([]);
      // A second try that can be checked goes through.
      onCheck = () => answer({ data: calc });
      confirm(screen.getByRole('dialog'));
      await waitFor(() => expect(posts()).toEqual(['/system-tools/devices/device-1/processes/7/kill']));
    });

    it('an expired session goes to the sign-in, without a reason in the question', async () => {
      onCheck = () => answer({ error: 'Unauthorized' }, 401);
      await kill();
      await waitFor(() => expect(handleSessionExpired).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(posts()).toEqual([]);
    });

    it('sends nothing before that answer came', async () => {
      let release: () => void = () => {};
      onCheck = () => new Promise<Response>((resolve) => { release = () => resolve(answer({ data: calc })); });
      await kill();
      await waitFor(() => expect(reads('/processes/7')).toBe(1));
      expect(posts()).toEqual([]);
      await act(async () => { release(); });
      await waitFor(() => expect(posts()).toHaveLength(1));
    });
  });
});

it('an older answer for a list never replaces a newer one', async () => {
  const waiting: Array<(response: Response) => void> = [];
  const serve = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url, init) => (pathOf(url).endsWith('/processes')
    ? new Promise<Response>((resolve) => { waiting.push(resolve); }) : serve(url, init)));
  window.location.hash = '#processes';
  render(<RemoteToolsPage deviceId="device-1" deviceName="host-1" deviceOs="windows" />);
  await waitFor(() => expect(waiting).toHaveLength(1));
  await screen.findByTestId('remote-device-line');
  fireEvent.click(screen.getByRole('button', { name: 'Services' }));
  fireEvent.click(screen.getByRole('button', { name: 'Processes' }));
  await waitFor(() => expect(waiting).toHaveLength(2));
  await act(async () => { waiting[1]!(answer({ data: [{ ...calc, name: 'newer.exe' }] })); });
  await screen.findByText('newer.exe');
  await act(async () => { waiting[0]!(answer({ data: [{ ...calc, name: 'older.exe' }] })); });
  expect(screen.queryByText('older.exe')).toBeNull();
  expect(screen.getByText('newer.exe')).toBeInTheDocument();
});

describe('the keyboard keeps its place after an action', () => {
  const press = (button: HTMLElement) => { button.focus(); fireEvent.click(button); };

  it('on the service whose stop button is now off', async () => {
    const row = await open('services', 'Print Spooler');
    onPost = () => { device.services = [{ ...spooler, status: 'stopped' }]; return answer({ success: true }); };
    press(within(row).getByTitle('Stop Service'));
    confirm(await screen.findByRole('dialog'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Print Spooler' })).toHaveFocus());
  });

  it('on the service that was started', async () => {
    device.services = [{ ...spooler, status: 'stopped' }];
    const row = await open('services', 'Print Spooler');
    onPost = () => { device.services = [spooler]; return answer({ success: true }); };
    press(within(row).getByTitle('Start Service'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Print Spooler' })).toHaveFocus());
  });

  it('on the search when the process is gone', async () => {
    const row = await open('processes', 'calc.exe');
    onPost = () => { device.processes = []; return answer({ success: true }); };
    press(within(row).getByTitle('Kill Process'));
    confirm(await screen.findByRole('dialog'));
    await waitFor(() => expect(screen.getByRole('searchbox')).toHaveFocus());
  });

  it('on the task that was run or enabled from its panel', async () => {
    // The panel has no buttons while it is read again.
    const serve = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (!init?.method && pathOf(url).endsWith('/tasks/\\Backup')) await new Promise((resolve) => setTimeout(resolve, 30));
      return serve(url, init);
    });
    await open('tasks', 'Backup');
    onPost = () => { device.tasks = [{ ...backup, state: 'disabled' }]; return answer({ success: true }); };
    fireEvent.click(screen.getByRole('button', { name: 'Backup' }));
    press(await within(await screen.findByTestId('task-detail')).findByRole('button', { name: 'Run' }));
    confirm(await screen.findByRole('dialog'));
    const name = within(screen.getByRole('table')).getByRole('button', { name: 'Backup' });
    await waitFor(() => expect(name).toHaveFocus());
    press(await within(screen.getByTestId('task-detail')).findByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(name).toHaveFocus());
  });
});

it('a second start does not free the first service while it is still being started', async () => {
  const other = { ...spooler, name: 'Other', displayName: 'Other Service', status: 'stopped' };
  device.services = [{ ...spooler, status: 'stopped' }, other];
  const row = await open('services', 'Print Spooler');
  onPost = () => new Promise<Response>(() => {});
  fireEvent.click(within(row).getByTitle('Start Service'));
  fireEvent.click(within(screen.getByText('Other Service').closest('tr')!).getByTitle('Start Service'));
  await waitFor(() => expect(posts()).toHaveLength(2));
  expect(screen.queryByTitle('Start Service')).toBeNull();
});

describe('a device that could not be read', () => {
  it.each(asking)('$what: the question says "this device", never the placeholder', async ({ tab, text, button, title }) => {
    const serve = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) => (pathOf(url) === '/devices/device-1'
      ? Promise.resolve(answer({ error: 'Database is busy.' }, 500)) : serve(url, init)));
    window.location.hash = `#${tab}`;
    render(<RemoteToolsPage deviceId="device-1" deviceName="Loading device..." deviceOs="windows" />);
    await screen.findByTestId('remote-tools-device-error');
    fireEvent.click(within((await screen.findByText(text)).closest('tr')!).getByTitle(button));
    const dialog = await screen.findByRole('dialog', { name: title });
    expect(dialog).toHaveTextContent('this device');
    expect(dialog).not.toHaveTextContent('Loading');
  });
});
