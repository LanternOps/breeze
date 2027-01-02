// A running OS cleanup is cancelled from the panel, and its result speaks in names.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import SystemCleanupPanel from './SystemCleanupPanel';
import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(body) }) as unknown as Response;

const action = (over: Record<string, unknown>) => ({
  description: '', os: 'windows', available: true, estimateKnown: false, riskFlags: [], affectsVolumes: [], ...over,
});
const catalog = {
  catalogVersion: 1, volumesBefore: [],
  actions: [
    action({ id: 'win_dism', label: 'Component store cleanup' }),
    action({ id: 'win_cleanmgr', label: 'Disk Cleanup', subActions: [{ id: 'win_cleanmgr:thumbnails', label: 'Thumbnails', estimateKnown: false, riskFlags: [] }] }),
  ],
};
const RUNNING = { cleanupRunId: 'run-1', status: 'running', error: null, freedBytes: 0, actions: [], volumes: [], cancellation: null };

let run: Record<string, unknown>;
let cancelAnswer: () => Promise<Response>;
const cancels = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/run/run-1/cancel'));
const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(2_000); });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  run = RUNNING;
  cancelAnswer = async () => json({ success: true, data: { cleanupRunId: 'run-1', status: 'failed' } });
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/cancel')) return cancelAnswer();
    if (init?.method === 'POST') return json({ success: true, data: url.endsWith('/list') ? { commandId: 'cmd-1' } : { cleanupRunId: 'run-1' } }, 202);
    if (url.includes('/list/')) return json({ data: { status: 'completed', catalog } });
    return json({ data: run });
  });
});
afterEach(() => { vi.useRealTimers(); });

const start = async () => {
  render(<SystemCleanupPanel deviceId="dev-1" />);
  fireEvent.click(screen.getByTestId('system-cleanup-check'));
  fireEvent.click(await screen.findByTestId('system-cleanup-check-win_dism'));
  fireEvent.click(screen.getByTestId('system-cleanup-run'));
  fireEvent.click(await screen.findByTestId('system-cleanup-confirm'));
  return screen.findByTestId('system-cleanup-cancel');
};

describe('SystemCleanupPanel — cancel', () => {
  it('asks once, and says "being cancelled" until the device answered what it still did', async () => {
    const button = await start();
    let arrive!: (response: Response) => void;
    cancelAnswer = () => new Promise((resolve) => { arrive = resolve; });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(cancels()).toHaveLength(1);
    expect(cancels()[0]![1]).toMatchObject({ method: 'POST' });
    run = { ...RUNNING, status: 'failed', error: 'cancelled_by_operator', cancellation: 'waiting' };
    await act(async () => arrive(json({ success: true, data: {} })));
    const status = screen.getByTestId('system-cleanup-running');
    expect(status).toHaveTextContent('Being cancelled');
    expect(screen.queryByTestId('system-cleanup-cancel')).toBeNull();
    await waitFor(() => expect(status).toHaveFocus());

    await poll();
    expect(screen.getByTestId('system-cleanup-running')).toHaveTextContent('Being cancelled');
    expect(screen.queryByTestId('system-cleanup-error')).toBeNull();
    expect(screen.queryByTestId('system-cleanup-result')).toBeNull();
    expect(screen.getByTestId('system-cleanup-run')).toBeDisabled();

    run = {
      ...run, cancellation: 'answered',
      lateResult: { freedBytes: 1024, volumes: [], actions: [{ id: 'win_dism', status: 'completed' }, { id: 'win_cleanmgr:thumbnails', status: 'not_started' }] },
    };
    await poll();
    const result = screen.getByTestId('system-cleanup-result');
    await waitFor(() => expect(result).toHaveFocus());
    expect(result).toHaveTextContent('Cancelled. The device had started already and reported what it still did:');
    expect(result).toHaveTextContent('Freed 1.00 KB');
    expect(result).toHaveTextContent('Component store cleanup: completed');
    expect(screen.queryByTestId('system-cleanup-running')).toBeNull();
    expect(screen.queryByText(/cancelled_by_operator/)).toBeNull();
    expect(screen.getByTestId('system-cleanup-run')).toBeEnabled();
  });

  it.each([
    ['before_start', 'Cancelled before the device started. Nothing was cleaned up.'],
    ['no_answer', 'Cancelled, but the device did not report what it still did.'],
    ['failed', 'Cancelled. The device reported an error, so what it still did is not known.'],
    ['unreadable', 'Cancelled. The device answered, but its answer could not be read.'],
  ])('says how it ended: %s', async (cancellation, text) => {
    fireEvent.click(await start());
    run = { ...RUNNING, status: 'failed', error: 'cancelled_by_operator', cancellation };
    await poll();
    expect(screen.getByTestId('system-cleanup-result')).toHaveTextContent(text);
    expect(screen.getByTestId('system-cleanup-result')).not.toHaveTextContent('Freed');
    expect(screen.queryByTestId('system-cleanup-error')).toBeNull();
  });

  it('shows the result when the run finished before the cancel arrived', async () => {
    const button = await start();
    cancelAnswer = async () => json({ success: false, error: 'not_running', status: 'executed' }, 409);
    run = { ...RUNNING, status: 'executed', freedBytes: 2048, actions: [{ id: 'win_dism', status: 'completed' }] };
    fireEvent.click(button);
    await poll();
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(screen.getByTestId('system-cleanup-result')).toHaveTextContent('Freed 2.00 KB');
  });

  it.each([
    ['a lost one', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a gateway error', async () => json({}, 502)],
  ])('goes on asking after %s', async (_name, broken) => {
    fireEvent.click(await start());
    run = { ...RUNNING, status: 'failed', error: 'cancelled_by_operator', cancellation: 'waiting' };
    const answers = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).endsWith('/run/run-1') ? broken() : answers(input, init)));
    await poll();
    expect(screen.getByTestId('system-cleanup-running')).toHaveTextContent('Being cancelled');
    expect(screen.queryByTestId('system-cleanup-error')).toBeNull();
    fetchMock.mockImplementation(answers);
    run = { ...run, cancellation: 'no_answer' };
    await poll();
    expect(screen.getByTestId('system-cleanup-result')).toBeInTheDocument();
  });

  it('a cancel without an answer can be tried again while the run goes on', async () => {
    const button = await start();
    cancelAnswer = () => Promise.reject(new TypeError('Failed to fetch'));
    fireEvent.click(button);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The cancel request was not confirmed. If it arrived, this panel shows it shortly.' })));
    fireEvent.click(await screen.findByTestId('system-cleanup-cancel'));
    expect(cancels()).toHaveLength(2);
  });
});

describe('SystemCleanupPanel — names in the result', () => {
  it('names actions and parts of actions as the list did, and keeps an id that the list does not know', async () => {
    await start();
    run = { ...RUNNING, status: 'executed', actions: [
      { id: 'win_dism', status: 'completed' }, { id: 'win_cleanmgr:thumbnails', status: 'failed', error: 'denied' }, { id: 'win_new', status: 'completed' },
    ] };
    await poll();
    expect(screen.getByTestId('system-cleanup-result-win_dism')).toHaveTextContent('Component store cleanup: completed');
    expect(screen.getByTestId('system-cleanup-result-win_cleanmgr:thumbnails')).toHaveTextContent('Thumbnails: failed — denied');
    expect(screen.getByTestId('system-cleanup-result-win_new')).toHaveTextContent('win_new: completed');
  });
});

describe('SystemCleanupPanel — where the focus is', () => {
  /** As a person does: the button has the focus when the question opens. */
  const startByKeyboard = async () => {
    render(<SystemCleanupPanel deviceId="dev-1" />);
    fireEvent.click(screen.getByTestId('system-cleanup-check'));
    fireEvent.click(await screen.findByTestId('system-cleanup-check-win_dism'));
    screen.getByTestId('system-cleanup-run').focus();
    fireEvent.click(screen.getByTestId('system-cleanup-run'));
    fireEvent.click(await screen.findByTestId('system-cleanup-confirm'));
    return screen.findByTestId('system-cleanup-running');
  };
  const done = { ...RUNNING, status: 'executed', freedBytes: 1024, volumes: [{ mount: 'C:', freeBefore: 0, freeAfter: 1024 }, { mount: '/', freeBefore: 0, freeAfter: 0 }] };

  it('goes to the line that says that it runs, then to the result', async () => {
    const line = await startByKeyboard();
    await waitFor(() => expect(line).toHaveFocus());
    run = done;
    await poll();
    await waitFor(() => expect(screen.getByTestId('system-cleanup-result')).toHaveFocus());
  });

  it('stays where the person put it meanwhile', async () => {
    const line = await startByKeyboard();
    await waitFor(() => expect(line).toHaveFocus());
    const elsewhere = document.body.appendChild(document.createElement('input'));
    elsewhere.focus();
    await poll();
    run = done;
    await poll();
    expect(screen.getByTestId('system-cleanup-result')).toBeInTheDocument();
    expect(elsewhere).toHaveFocus();
    elsewhere.remove();
  });

  it('names a drive with one colon', async () => {
    await startByKeyboard();
    run = done;
    await poll();
    expect(screen.getByTestId('system-cleanup-volume-C:')).toHaveTextContent(/^C: 1\.00 KB freed$/);
    expect(screen.getByTestId('system-cleanup-volume-/')).toHaveTextContent(/^\/: 0 B freed$/);
  });
});
