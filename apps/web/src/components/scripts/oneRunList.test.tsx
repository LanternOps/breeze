/** The runs of a script and the runs of a device are one list, with one window and one stop question. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordOrgProvider } from '@/hooks/useRecordOrg';
import DeviceScriptHistory from '../devices/DeviceScriptHistory';
import ScriptExecutionsPage from './ScriptExecutionsPage';
import { useAuthStore } from '../../stores/auth';

const { fetchMock, toast } = vi.hoisted(() => ({ fetchMock: vi.fn(), toast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: fetchMock,
}));
vi.mock('../shared/Toast', () => ({ showToast: toast }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
type Row = Record<string, unknown> & { id: string };
const run = (id: string, over: Record<string, unknown> = {}): Row => ({
  id, scriptId: 's1', scriptName: 'Disk Cleanup', scriptIsSystem: false, scriptOrgId: 'o1', scriptPartnerId: null,
  status: 'completed', exitCode: 0, stdout: `output of ${id}`,
  startedAt: '2026-08-10T10:00:00.000Z', completedAt: '2026-08-10T10:01:05.000Z', createdAt: '2026-08-10T10:00:00.000Z', ...over,
});
const running = { status: 'running', completedAt: null, exitCode: null, stdout: '' };
let rows: Row[];
/** What only the record of a run has, by its id. */
let records: Record<string, Record<string, unknown>>;
let cancel: (id: string) => Response | Promise<Response>;
const onDevice = { deviceId: 'd1', deviceHostname: 'front-desk', deviceDisplayName: 'Front Desk', deviceStatus: 'online' };

beforeEach(() => {
  window.location.hash = '#scripts/view=all';
  toast.mockClear();
  useAuthStore.setState({
    user: { id: 'u1', permissions: ['read', 'execute'].map((action) => ({ resource: 'scripts', action })) }, preferencesUnread: false,
  } as never);
  rows = [run('a')];
  records = {};
  cancel = () => json({ success: true });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string) => {
    const url = String(input);
    if (url.endsWith('/cancel')) return cancel(url.split('/')[3]!);
    if (url.startsWith('/scripts/s1/executions?')) return json({ data: rows.map((row) => ({ ...row, ...onDevice })), pagination: { total: rows.length } });
    if (url === '/devices/d1/scripts?output=excerpt') return json({ data: rows });
    if (url.startsWith('/scripts/executions/')) {
      const id = url.split('/')[3]!;
      const row = rows.find((candidate) => candidate.id === id);
      return row || records[id] ? json({ ...(row ?? run(id)), ...onDevice, ...records[id] }) : json({ error: 'not found' }, 404);
    }
    if (url === '/scripts/s1') return json({ id: 's1', name: 'Disk Cleanup', language: 'bash', category: 'Care', osTypes: ['linux'], status: 'active' });
    return json({ data: [] });
  });
});
afterEach(() => { vi.useRealTimers(); });

const device = (highlight?: string, deviceId = 'd1', orgId = 'o1') => (
  <RecordOrgProvider value={orgId}>
    <DeviceScriptHistory deviceId={deviceId} deviceName="Front Desk" orgId={orgId} timezone="UTC" deviceStatus="online" highlightExecutionId={highlight} />
  </RecordOrgProvider>
);
const table = () => screen.getByRole('table');
const row = (id: string) => within(table()).getByTestId(new RegExp(`-table-row-${id}$`));
const showDevice = async (highlight?: string) => { const view = render(device(highlight)); await screen.findByRole('table'); return view; };
const showScript = async () => { window.location.hash = ''; render(<ScriptExecutionsPage scriptId="s1" />); await screen.findByRole('table'); };
const LISTS = [['the script page', showScript], ['the device', () => showDevice()]] as const;
const menuOf = (id: string) => {
  fireEvent.click(within(row(id)).getByRole('button', { name: /^Actions for/ }));
  return screen.getByRole('menu');
};
const choose = (id: string, name: string) => fireEvent.click(within(menuOf(id)).getByRole('menuitem', { name: new RegExp(`^${name}`) }));
const openRun = async (id: string) => {
  fireEvent.click(within(row(id)).getByRole('button', { name: /^View details/ }));
  return screen.findByRole('dialog');
};
const tick = (id: string) => fireEvent.click(within(row(id)).getByRole('checkbox'));
const cancels = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/cancel'));

describe('one list', () => {
  it.each(LISTS)('on %s a row offers View details, and Stop and Run again in its menu', async (_where, show) => {
    rows = [run('a', running)];
    await show();
    await waitFor(() => expect(within(menuOf('a')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Stop', 'Run again']));
    expect(within(row('a')).getByRole('button', { name: /^View details/ })).toBeInTheDocument();
  });

  it.each(LISTS)('on %s a run that waits says when it was requested and why it did not end well', async (_where, show) => {
    rows = [run('a', { ...running, status: 'queued', startedAt: null }), run('b', { status: 'failed', errorMessage: 'Access is denied', exitCode: 1 })];
    await show();
    expect(row('a')).toHaveTextContent('Requested');
    expect(row('b')).toHaveTextContent('Access is denied');
    expect(row('b')).toHaveTextContent(/1m 5s/);
  });

  it('the script page names the device, the device names the script, and neither repeats itself', async () => {
    await showDevice();
    expect(within(row('a')).getByRole('link', { name: 'Disk Cleanup' })).toHaveAttribute('href', '/scripts/s1');
    expect(screen.queryByRole('columnheader', { name: 'Device' })).toBeNull();
  });

  it('a run that waits for its device says until when, in the list of the device', async () => {
    rows = [run('a', { ...running, status: 'queued', startedAt: null, deliverBy: new Date(Date.now() + 3 * 86_400_000).toISOString() })];
    await showDevice();
    expect(row('a')).toHaveTextContent(/Expires/);
  });

  it('after a device moves to another organization nothing of the former one stays, and its late answer is dropped', async () => {
    const answer = fetchMock.getMockImplementation()!;
    let late!: () => void;
    fetchMock.mockImplementation(async (url: string, init?: { orgIdOverride?: string }) => {
      if (url === '/devices/d1/scripts?output=excerpt' && init?.orgIdOverride === 'o1') {
        await new Promise<void>((resolve) => { late = resolve; });
        return json({ data: [run('old', { scriptName: 'Old script' })] });
      }
      return answer(url, init);
    });
    const { rerender } = render(device());
    rerender(device(undefined, 'd1', 'o2'));
    await screen.findByRole('table');
    await act(async () => { late(); });
    expect(row('a')).toBeInTheDocument();
    expect(screen.queryByText('Old script')).toBeNull();
  });

  it.each(LISTS)('on %s an older answer that comes after a newer one is dropped', async (_where, show) => {
    rows = [run('a', running)];
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await show();
    const answer = fetchMock.getMockImplementation()!;
    const isList = (url: string) => url === '/devices/d1/scripts?output=excerpt' || url.startsWith('/scripts/s1/executions?');
    const late: Array<() => void> = [];
    fetchMock.mockImplementation(async (url: string, init?: never) => {
      const response = await answer(url, init);
      if (isList(url) && late.length === 0) await new Promise<void>((resolve) => { late.push(resolve); });
      return response;
    });
    // The poll asks, and its answer takes long.
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    expect(late).toHaveLength(1);
    // A stop reads the list again meanwhile, and that answer comes first.
    choose('a', 'Stop');
    const button = await screen.findByTestId('confirm-stop');
    rows = [run('a', { status: 'cancelled' })];
    fireEvent.click(button);
    await waitFor(() => expect(row('a')).toHaveTextContent('Cancelled'));
    await act(async () => { late[0]!(); });
    expect(row('a')).toHaveTextContent('Cancelled');
  });

  it.each(LISTS)('on %s a list that cannot be read after a stop is asked for now and then, not without end', async (_where, show) => {
    rows = [run('a', running)];
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await show();
    const answer = fetchMock.getMockImplementation()!;
    let reads = 0;
    fetchMock.mockImplementation(async (url: string, init?: never) => {
      if (url !== '/devices/d1/scripts?output=excerpt' && !url.startsWith('/scripts/s1/executions?')) return answer(url, init);
      reads += 1;
      return json({ error: 'x' }, 500);
    });
    choose('a', 'Stop');
    fireEvent.click(await screen.findByTestId('confirm-stop'));
    await waitFor(() => expect(reads).toBeGreaterThan(0));
    for (let i = 0; i < 12; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(reads).toBeLessThanOrEqual(5);
  });
});

describe('the Scripts tab of a device', () => {
  it('says that it refreshes, and takes one Refresh at a time', async () => {
    await showDevice();
    const answer = fetchMock.getMockImplementation()!;
    let go!: () => void;
    fetchMock.mockImplementation(async (url: string, init?: never) => {
      if (url === '/devices/d1/scripts?output=excerpt') await new Promise<void>((resolve) => { go = resolve; });
      return answer(url, init);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('button', { name: 'Refreshing...' })).toBeDisabled();
    await act(async () => { go(); });
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  });

  it('keeps the error on screen when the runs were never read, until Retry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async () => json({ error: 'x' }, 500));
    render(device());
    await screen.findByTestId('device-script-runs-state-error');
    const before = fetchMock.mock.calls.length;
    for (let i = 0; i < 25; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(fetchMock.mock.calls).toHaveLength(before);
    fetchMock.mockImplementation(answer);
    fireEvent.click(screen.getByTestId('device-script-runs-state-retry'));
    expect(await screen.findByRole('table')).toBeInTheDocument();
  });

  it('opens the run dialog of the script chosen last, whichever answer comes last', async () => {
    rows = [run('a'), run('b', { scriptId: 's2', scriptName: 'Patch Report' })];
    await showDevice();
    const answer = fetchMock.getMockImplementation()!;
    const answers: Record<string, () => void> = {};
    fetchMock.mockImplementation((url: string, init?: never) => {
      if (url !== '/scripts/s1' && url !== '/scripts/s2') return answer(url, init);
      const name = url === '/scripts/s1' ? 'Disk Cleanup' : 'Patch Report';
      return new Promise<Response>((resolve) => {
        answers[name] = () => resolve(json({ id: url.slice(9), name, language: 'bash', category: 'Care', osTypes: ['linux'], status: 'active' }));
      });
    });
    choose('a', 'Run again');
    await waitFor(() => expect(answers['Disk Cleanup']).toBeDefined());
    choose('b', 'Run again');
    await waitFor(() => expect(answers['Patch Report']).toBeDefined());
    await act(async () => { answers['Patch Report']!(); });
    expect(await screen.findByRole('dialog')).toHaveTextContent('Patch Report');
    await act(async () => { answers['Disk Cleanup']!(); });
    expect(screen.getByRole('dialog')).toHaveTextContent('Patch Report');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Disk Cleanup');
  });
});

describe('one stop question', () => {
  it.each(LISTS)('on %s it names the script and the device, says what happens, and starts on Cancel', async (_where, show) => {
    rows = [run('a', running)];
    await show();
    choose('a', 'Stop');
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('You are about to stop Disk Cleanup on Front Desk.');
    expect(dialog).toHaveTextContent('A run that the device has not received yet will not run.');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus());
  });

  it.each(LISTS)('on %s the details window asks the same', async (_where, show) => {
    rows = [run('a', running)];
    await show();
    fireEvent.click(within(await openRun('a')).getByRole('button', { name: 'Stop' }));
    const question = await screen.findByRole('dialog', { name: 'Stop this execution?' });
    expect(question).toHaveTextContent('You are about to stop Disk Cleanup on Front Desk.');
    fireEvent.click(within(question).getByTestId('confirm-force-stop'));
    fireEvent.click(within(question).getByTestId('confirm-force-stop'));
    await waitFor(() => expect(cancels()).toHaveLength(1));
    expect(JSON.parse(cancels()[0]![1].body)).toEqual({ graceSeconds: 0 });
  });
});

describe('the stop question on a low screen', () => {
  it('scrolls its text, and keeps Cancel and Stop outside of what scrolls', async () => {
    rows = [run('a', running)];
    await showDevice();
    choose('a', 'Stop');
    const stop = await screen.findByTestId('confirm-stop');
    const text = screen.getByRole('group', { name: 'Stop this execution?' });
    expect(text).toHaveClass('overflow-y-auto');
    expect(text).not.toContainElement(stop);
    expect(text).not.toContainElement(screen.getByRole('button', { name: 'Cancel' }));
  });
});

describe('several runs of a device', () => {
  beforeEach(() => {
    rows = [run('a', running), run('b', { ...running, status: 'queued', startedAt: null, scriptId: 's2', scriptName: 'Print Reset' }), run('c')];
  });
  const ask = async () => {
    tick('a');
    tick('b');
    fireEvent.click(screen.getByRole('button', { name: 'Stop runs' }));
    return screen.findByRole('dialog');
  };

  it('ticks only runs that can still be stopped', async () => {
    await showDevice();
    expect(within(row('c')).getByRole('checkbox')).toBeDisabled();
    expect(within(row('c')).getByRole('checkbox')).toHaveAttribute('title', 'This run has ended.');
  });

  it('asks one question with the number, the device and the scripts, and sends one request for each to the organization of the device', async () => {
    await showDevice();
    const dialog = await ask();
    expect(dialog).toHaveTextContent('Stop 2 runs?');
    expect(dialog).toHaveTextContent('Front Desk');
    expect(dialog).toHaveTextContent('Disk Cleanup, Print Reset');
    expect(dialog).toHaveTextContent('Running: 1. Waiting for the device: 1. Device offline: 0.');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus());
    fireEvent.click(screen.getByTestId('confirm-stop-runs'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Stopping runs on Front Desk: Stop requested for 2 runs.' }));
    expect(cancels().map(([url]) => url).sort()).toEqual(['/scripts/executions/a/cancel', '/scripts/executions/b/cancel']);
    expect(cancels().map(([, init]) => init.orgIdOverride)).toEqual(['o1', 'o1']);
  });

  it('says in one message how many did not stop, and why', async () => {
    cancel = (id) => (id === 'a' ? json({ success: true }) : json({ error: 'Device is locked' }, 500));
    await showDevice();
    await ask();
    fireEvent.click(screen.getByTestId('confirm-stop-runs'));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0]![0]).toMatchObject({ type: 'warning', message: expect.stringMatching(/Stop requested for 1 run\. 1 could not be stopped: /) });
  });

  it('is not offered without scripts:execute', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'scripts', action: 'read' }] } } as never);
    await showDevice();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});

describe('one details window', () => {
  it.each(LISTS)('on %s it has the parameters, the run context, the custom fields written and the output', async (_where, show) => {
    rows = [run('a', { parameters: { target: 'C:\\Temp', depth: 3, force: false }, runAs: 'system' })];
    records.a = { customFieldResult: { applied: ['disk_state'], rejected: [] } };
    await show();
    const dialog = await openRun('a');
    await waitFor(() => expect(dialog).toHaveTextContent('disk_state'));
    const parameters = within(dialog).getByTestId('execution-parameters');
    expect(parameters).toHaveTextContent('target');
    expect(parameters).toHaveTextContent('C:\\Temp');
    expect(parameters).toHaveTextContent('false');
    expect(within(dialog).getByTestId('run-context-chip')).toHaveTextContent('System');
    expect(dialog).toHaveTextContent('Front Desk');
    expect(dialog).toHaveTextContent('output of a');
  });

  it.each(LISTS)('on %s it leaves out what the answer does not have', async (_where, show) => {
    await show();
    const dialog = await openRun('a');
    await waitFor(() => expect(dialog).toHaveTextContent('output of a'));
    for (const id of ['execution-parameters', 'execution-expiry', 'ai-initiator-chip', 'exec-custom-fields-applied']) {
      expect(within(dialog).queryByTestId(id)).toBeNull();
    }
  });

  it('says who decided the run and until when it waits', async () => {
    rows = [run('a', { ...running, status: 'queued', startedAt: null, aiInitiatorKind: 'ai_agent', hasAiOrigin: true, deliverBy: new Date(Date.now() + 3 * 86_400_000).toISOString() })];
    await showDevice();
    const dialog = await openRun('a');
    expect(within(dialog).getByTestId('ai-initiator-chip')).toHaveTextContent('AI agent');
    expect(within(dialog).getByTestId('execution-expiry')).toHaveTextContent(/Expires/);
  });

  describe('a run that waited past its deadline', () => {
    const late = { ...running, status: 'queued', startedAt: null, deliverBy: new Date(Date.now() - 3_600_000).toISOString() };
    const NOT_IN_TIME = 'The device did not pick up this run in time.';

    it('reads as failed in the list and in the window, and both say that it was not picked up in time', async () => {
      rows = [run('a', late)];
      await showDevice();
      expect(row('a')).toHaveTextContent('Failed');
      expect(row('a')).toHaveTextContent(NOT_IN_TIME);
      const dialog = await openRun('a');
      expect(dialog).toHaveTextContent('Failed');
      expect(dialog).toHaveTextContent(NOT_IN_TIME);
      expect(dialog).not.toHaveTextContent('has not finished');
    });

    it('offers no Stop: not in its menu, not in the window, not for several', async () => {
      rows = [run('a', late), run('b', running)];
      await showDevice();
      expect(within(row('a')).getByRole('checkbox')).toBeDisabled();
      expect(within(row('b')).getByRole('checkbox')).toBeEnabled();
      expect(within(menuOf('a')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Run again']);
      const dialog = await openRun('a');
      expect(within(dialog).queryByTestId('cancel-execution')).toBeNull();
    });

    it('is what the server says once it confirmed the end, whatever the deadline was', async () => {
      rows = [run('a', { deliverBy: late.deliverBy })];
      await showDevice();
      expect(row('a')).toHaveTextContent('Completed');
      expect(row('a')).not.toHaveTextContent(NOT_IN_TIME);
      const dialog = await openRun('a');
      expect(dialog).toHaveTextContent('Script completed successfully');
      expect(dialog).not.toHaveTextContent(NOT_IN_TIME);
      expect(dialog).toHaveTextContent('output of a');
    });
  });

  it('keeps what the list of the device holds when the record cannot be read, and says that the output is missing', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: unknown) => (url.startsWith('/scripts/executions/') ? json({}, 500) : answer(url, init)));
    await showDevice();
    const dialog = await openRun('a');
    const notice = await within(dialog).findByTestId('execution-output-error');
    expect(dialog).toHaveTextContent('Front Desk');
    fetchMock.mockImplementation(answer);
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(dialog).toHaveTextContent('output of a'));
    expect(within(dialog).queryByTestId('execution-output-error')).toBeNull();
  });
});

describe('the link to one run of a device', () => {
  it('opens that run also when it is not among the newest 50, for the organization of the device', async () => {
    records.far = { stdout: 'output of far' };
    window.location.hash = '#scripts/far';
    await showDevice('far');
    expect(await screen.findByText('output of far')).toBeInTheDocument();
    const read = fetchMock.mock.calls.find(([url]) => url === '/scripts/executions/far')!;
    expect(read[1]).toMatchObject({ orgIdOverride: 'o1' });
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0]!);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toMatch(/^#scripts\/view=all(&|$)/);
  });

  it('does not open a run of another device, and says so', async () => {
    records.far = { deviceId: 'd2', stdout: 'output of far' };
    window.location.hash = '#scripts/far';
    await showDevice('far');
    expect(await screen.findByTestId('script-run-unread')).toHaveTextContent('The run of this link could not be opened.');
    expect(screen.queryByText('output of far')).toBeNull();
  });
});
