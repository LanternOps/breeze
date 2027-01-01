import '@/lib/i18n';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceScriptHistory from './DeviceScriptHistory';
import { fetchWithAuth } from '../../stores/auth';
import { openDetails } from '../scripts/runListKit';

vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: vi.fn() };
});
// jsdom applies no CSS: with the phone cards each row would be there twice.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const LIST = '/devices/device-1/scripts?output=excerpt';
const record = (id: string) => `/scripts/executions/${id}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const run = (over: Record<string, unknown> = {}) => ({
  id: 'run-1', scriptId: 'script-1', scriptName: 'Collect Inventory', status: 'completed', exitCode: 0,
  excerpt: 'last line', startedAt: '2026-02-08T00:00:00.000Z', completedAt: '2026-02-08T00:00:03.000Z', ...over,
});
const running = { status: 'running', exitCode: null, completedAt: null, excerpt: '' };

let listed: ReturnType<typeof run>[];
let answers: Record<string, () => Response | Promise<Response>>;
const calls = (url: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([input]) => String(input) === url).length;
const pass = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const hide = (hidden: boolean) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
};

async function show(props: { highlightExecutionId?: string } = {}) {
  render(<DeviceScriptHistory deviceId="device-1" deviceName="Front Desk" {...props} />);
  await pass();
}
async function open(id = 'run-1') {
  await openDetails(id);
  await pass();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  window.location.hash = '#scripts/view=all';
  listed = [run()];
  answers = { [record('run-1')]: () => json({ deviceId: 'device-1', id: 'run-1', status: 'completed', stdout: 'first\nlast line', stderr: 'warned' }) };
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(async (input) => {
    const url = String(input);
    return url === LIST ? json({ data: listed }) : (answers[url]?.() ?? json({}, 404));
  });
});
afterEach(() => {
  delete (document as { visibilityState?: string }).visibilityState;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('DeviceScriptHistory output', () => {
  it('shows the excerpt the API sends', async () => {
    window.location.hash = '#scripts/view=latest';
    await show();
    expect(screen.getByText('last line')).toBeInTheDocument();
  });

  it('reads the full output when a run opens, and copies all of it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    const stdout = `first\n${'x'.repeat(100_000)}\nlast line`;
    let answer!: (response: Response) => void;
    answers[record('run-1')] = () => new Promise((resolve) => { answer = resolve; });
    await show();
    await open();
    expect(screen.getByTestId('execution-output-loading')).toBeInTheDocument();
    expect(screen.queryByText('No output')).toBeNull();

    answer(json({ deviceId: 'device-1', id: 'run-1', status: 'completed', stdout, stderr: '' }));
    await pass();
    expect(screen.queryByTestId('execution-output-loading')).toBeNull();
    fireEvent.click(screen.getByTitle('Copy to clipboard'));
    await pass();
    expect(writeText).toHaveBeenCalledWith(stdout);
    vi.unstubAllGlobals();
  });

  it('keeps the fields of the row that the record lacks', async () => {
    listed = [run({ aiInitiatorKind: 'ai_agent', hasAiOrigin: true })];
    await show();
    await open();
    expect(screen.getByText('warned')).toBeInTheDocument();
    expect(screen.getAllByTestId('ai-initiator-chip')).toHaveLength(2);
  });

  it.each<[string, () => Response]>([
    ['403', () => json({ error: 'Access denied' }, 403)],
    ['404', () => json({ error: 'Execution not found' }, 404)],
    ['a network error', () => { throw new TypeError('Failed to fetch'); }],
  ])('offers Retry after %s, and never says "No output"', async (_what, fail) => {
    const succeed = answers[record('run-1')]!;
    answers[record('run-1')] = fail;
    await show();
    await open();
    expect(screen.getByTestId('execution-output-error')).toBeInTheDocument();
    expect(screen.queryByText('No output')).toBeNull();

    answers[record('run-1')] = succeed;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await pass();
    expect(screen.queryByTestId('execution-output-error')).toBeNull();
    expect(screen.getByText('warned')).toBeInTheDocument();
  });

  it('reads again when the run ends, and polls in between leave the output alone', async () => {
    listed = [run(running)];
    answers[record('run-1')] = () => json({ deviceId: 'device-1', id: 'run-1', status: 'running', stdout: 'partial', stderr: '' });
    await show();
    await open();
    expect(screen.getByTestId('execution-output-waiting')).toBeInTheDocument();
    await pass(6000);
    expect(screen.getByText('partial')).toBeInTheDocument();
    expect(calls(record('run-1'))).toBe(1);

    listed = [run()];
    answers[record('run-1')] = () => json({ deviceId: 'device-1', id: 'run-1', status: 'completed', stdout: 'all of it', stderr: '' });
    await pass(2000);
    expect(screen.getByText('all of it')).toBeInTheDocument();
    expect(screen.queryByTestId('execution-output-waiting')).toBeNull();
    await pass(30_000);
    expect(calls(record('run-1'))).toBe(2);
  });

  it('ignores a late answer for a run that is no longer open', async () => {
    listed = [run(), run({ id: 'run-2', scriptName: 'Other' })];
    let late!: (response: Response) => void;
    answers[record('run-1')] = () => new Promise((resolve) => { late = resolve; });
    answers[record('run-2')] = () => json({ deviceId: 'device-1', id: 'run-2', status: 'completed', stdout: 'output of run 2', stderr: '' });
    await show();
    await open();
    fireEvent.click(screen.getByText('Close'));
    await open('run-2');
    late(json({ deviceId: 'device-1', id: 'run-1', status: 'completed', stdout: 'output of run 1', stderr: '' }));
    await pass();
    expect(screen.getByText('output of run 2')).toBeInTheDocument();
    expect(screen.queryByText('output of run 1')).toBeNull();
  });

  it('reads the output of a run that the page opens by itself', async () => {
    await show({ highlightExecutionId: 'run-1' });
    expect(screen.getByText('Execution Details')).toBeInTheDocument();
    expect(screen.getByText('warned')).toBeInTheDocument();
  });

  it('finds the end of a run that newer runs pushed off the list, one read at a time', async () => {
    listed = [run(running)];
    answers[record('run-1')] = () => json({ deviceId: 'device-1', id: 'run-1', status: 'running', stdout: '', stderr: '' });
    await show();
    await open();

    listed = [run({ ...running, id: 'run-51', scriptName: 'Newer' })];
    let slow!: (response: Response) => void;
    answers[record('run-1')] = () => new Promise((resolve) => { slow = resolve; });
    await pass(8000);
    expect(calls(record('run-1'))).toBe(2);
    slow(json({ deviceId: 'device-1', id: 'run-1', status: 'completed', stdout: 'ended unseen', stderr: '' }));
    await pass();
    expect(screen.getByText('ended unseen')).toBeInTheDocument();
    await pass(8000);
    expect(calls(record('run-1'))).toBe(2);
  });

  it('does not poll in a hidden tab, and catches up when it is shown', async () => {
    await show();
    act(() => hide(true));
    await pass(60_000);
    expect(calls(LIST)).toBe(1);
    act(() => hide(false));
    await pass();
    expect(calls(LIST)).toBe(2);
  });
});
