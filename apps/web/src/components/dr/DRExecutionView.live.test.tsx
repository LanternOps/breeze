import '@/lib/i18n';
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DRExecutionView from './DRExecutionView';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const org = vi.hoisted(() => ({ id: 'org-1' }));
vi.mock('@/hooks/useOrgScope', () => {
  const scope = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: org.id, org: null, error: null });
  return { useOrgScope: scope, getOrgScope: scope, orgScopeKey: () => org.id };
});
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { id: 'user-me', permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../shared/Dialog', () => ({
  Dialog: ({ open, title, children }: { open: boolean; title: string; children: ReactNode }) =>
    (open ? <div role="dialog" aria-label={title}>{children}</div> : null),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const PLAN = '11111111-1111-4111-8111-111111111111';
const execution = (extra: Record<string, unknown> = {}) => ({
  id: 'e-1', planId: PLAN, executionType: 'failover', status: 'running', startedAt: '2026-03-31T10:00:00.000Z', completedAt: null,
  initiatedBy: null, createdAt: '2026-03-31T10:00:00.000Z', plan: { id: PLAN, name: 'Head office', status: 'active' }, groupsRecorded: true,
  groups: [{ id: 'g-1', name: 'One', sequence: 0, devices: ['d-1', 'd-gone'], estimatedDurationMinutes: 90 }],
  results: { groupResults: [{ groupId: 'g-1', status: 'running', devices: [
    { deviceId: 'd-1', status: 'completed', recoveryId: 'rec-1', recoveryStatus: 'created' },
  ] }] },
  ...extra,
});

let run: () => Response | Promise<Response>;
let cancel: () => Response | Promise<Response>;
let reissue: () => Response | Promise<Response>;
let options: () => Response;
const reads = () => fetchMock.mock.calls.filter(([url]) => String(url) === '/dr/executions/e-1').length;
const lost = () => Promise.reject(new TypeError('Failed to fetch'));
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const hideTab = (hidden: boolean) => act(async () => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
});

beforeEach(() => {
  vi.clearAllMocks();
  org.id = 'org-1';
  run = () => json({ data: execution() });
  cancel = () => json({ id: 'rec-1', status: 'failed' });
  reissue = () => json({ code: 'CODE-1' });
  options = () => json({
    data: [{ id: 'd-1', hostname: 'srv-01', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }],
    page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' },
  });
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/dr/executions/e-1') return run();
    if (url === '/dr/executions/e-2') return json({ data: execution({ id: 'e-2', results: {} }) });
    if (url.endsWith('/cancel')) return cancel();
    if (url.endsWith('/reissue-code')) return reissue();
    if (url.startsWith('/devices/options')) return options();
    return json({}, 404);
  });
});
afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, 'hidden');
});

let view: ReturnType<typeof render>;
const openView = async (onUpdated?: () => void) => {
  view = render(<DRExecutionView open executionId="e-1" onClose={() => {}} onUpdated={onUpdated} />);
  await screen.findByTestId('dr-execution-status');
};

describe('the plan of an open execution', () => {
  it('leads to that plan', async () => {
    await openView();
    expect(screen.getByRole('link', { name: 'Head office' })).toHaveAttribute('href', `#plan=${PLAN}`);
  });

  it('is text that says so once the plan is archived, or gone', async () => {
    run = () => json({ data: execution({ plan: { id: PLAN, name: 'Head office', status: 'archived' } }) });
    await openView();
    expect(screen.getByText('Head office (archived)')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Head office/ })).toBeNull();
    run = () => json({ data: execution({ plan: null }) });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('11111111 (no longer available)')).toBeInTheDocument();
  });
});

describe('the devices of an open execution', () => {
  it('links the ones that are there, and says so of one that is not', async () => {
    await openView();
    expect(await screen.findByRole('link', { name: 'srv-01' })).toHaveAttribute('href', '/devices/d-1');
    expect(screen.getByText('d-gone')).toBeInTheDocument();
    expect(screen.getByText('Removed, or not accessible to you')).toBeInTheDocument();
  });

  it('does not call a device removed whose name could not be read', async () => {
    options = () => json({}, 500);
    await openView();
    expect(await screen.findAllByText('Name could not be loaded')).toHaveLength(2);
    expect(screen.queryByText(/Removed/)).toBeNull();
  });

  it('writes estimate and progress as words of the page', async () => {
    await openView();
    expect(screen.getByText(/Estimated: 1 hr 30 min/)).toBeInTheDocument();
    expect(screen.getByText('50% complete')).toBeInTheDocument();
  });
});

describe('reading a running execution again', () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });

  it('sends one read at a time', async () => {
    await openView();
    let answer!: (response: Response) => void;
    run = () => new Promise<Response>((resolve) => { answer = resolve; });
    await pass(5100);
    expect(reads()).toBe(2);
    await pass(15_000);
    expect(reads()).toBe(2);
    await act(async () => answer(json({ data: execution() })));
    run = () => json({ data: execution() });
    await pass(5100);
    expect(reads()).toBe(3);
  });

  it('takes a read that never answers as failed, and goes on', async () => {
    await openView();
    run = () => new Promise<Response>(() => {});
    await pass(5100);
    expect(reads()).toBe(2);
    run = () => json({ data: execution({ status: 'completed' }) });
    await pass(36_000);
    expect(screen.getByTestId('dr-execution-status')).toHaveTextContent('Completed');
  });

  it('says that it gave up when no read answered at all', async () => {
    await openView();
    run = () => new Promise<Response>(() => {});
    await pass(110_000);
    expect(reads()).toBe(4);
    expect(screen.getByTestId('dr-execution-stale')).toHaveTextContent(/Automatic refresh has stopped/);
  });

  it('tells the list only when the run has changed, and stops once it has ended', async () => {
    const onUpdated = vi.fn();
    await openView(onUpdated);
    await pass(5100);
    expect(reads()).toBe(2);
    expect(onUpdated).not.toHaveBeenCalled();
    run = () => json({ data: execution({ status: 'completed' }) });
    await pass(5100);
    expect(screen.getByTestId('dr-execution-status')).toHaveTextContent('Completed');
    expect(onUpdated).toHaveBeenCalledTimes(1);
    const asked = reads();
    await pass(15_000);
    expect(reads()).toBe(asked);
  });

  it('waits while the browser tab is hidden, and reads at once when it is back', async () => {
    await openView();
    await hideTab(true);
    await pass(30_000);
    expect(reads()).toBe(1);
    await hideTab(false);
    expect(reads()).toBe(2);
  });

  it('gives up after three failures, says so with the time of the data, and goes on after Retry', async () => {
    await openView();
    run = () => json({}, 503);
    await pass(5100);
    const stale = await screen.findByTestId('dr-execution-stale');
    expect(stale).toHaveTextContent(/You see the data of .*\d/);
    expect(stale).not.toHaveTextContent(/Automatic refresh has stopped/);
    await pass(5100);
    await pass(5100);
    expect(reads()).toBe(4);
    expect(stale).toHaveTextContent(/Automatic refresh has stopped/);
    await pass(20_000);
    expect(reads()).toBe(4);
    run = () => json({ data: execution() });
    await act(async () => fireEvent.click(within(stale).getByRole('button', { name: 'Retry' })));
    await waitFor(() => expect(screen.queryByTestId('dr-execution-stale')).toBeNull());
    await pass(5100);
    expect(reads()).toBe(6);
  });
});

describe('a recovery action that got no answer', () => {
  const confirmCancel = async () => {
    fireEvent.click(await screen.findByTestId('dr-device-cancel-recovery'));
    fireEvent.click(screen.getByTestId('dr-cancel-recovery-confirm'));
  };

  it('does not call the cancellation failed, and reads the run again', async () => {
    cancel = lost;
    await openView();
    await confirmCancel();
    expect(await screen.findByText(/not known whether the recovery was cancelled/)).toBeInTheDocument();
    expect(reads()).toBe(2);
    expect(showToast).not.toHaveBeenCalled();
    expect(screen.queryByText('Could not cancel the recovery')).toBeNull();
  });

  it('says so as a message when the view was closed meanwhile', async () => {
    let fail!: (reason: unknown) => void;
    cancel = () => new Promise<Response>((_resolve, reject) => { fail = reject; });
    await openView();
    await confirmCancel();
    await waitFor(() => expect(fail).toBeDefined());
    view.rerender(<DRExecutionView open={false} executionId={null} onClose={() => {}} />);
    await act(async () => fail(new TypeError('Failed to fetch')));
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/not known whether the recovery was cancelled/) });
  });

  it('says that the code shown before may no longer work', async () => {
    await openView();
    fireEvent.click(await screen.findByTestId('dr-device-reissue-code'));
    expect(await screen.findByText('CODE-1')).toBeInTheDocument();
    reissue = lost;
    await waitFor(() => expect(screen.getByTestId('dr-device-reissue-code')).toBeEnabled());
    fireEvent.click(screen.getByTestId('dr-device-reissue-code'));
    expect(await screen.findByText(/earlier code may no longer work/)).toBeInTheDocument();
    expect(screen.queryByText('CODE-1')).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });

  it.each([
    ['done', () => json({ id: 'rec-1', status: 'failed' })],
    ['refused', () => json({ error: 'Not now' }, 409)],
  ])('shows no message once another organization is chosen: %s', async (_case, response) => {
    let answer!: (response: Response) => void;
    cancel = () => new Promise<Response>((resolve) => { answer = resolve; });
    await openView();
    await confirmCancel();
    await waitFor(() => expect(answer).toBeDefined());
    org.id = 'org-2';
    await act(async () => answer(response()));
    expect(showToast).not.toHaveBeenCalled();
    expect(reads()).toBe(1);
  });
});

describe('an abort', () => {
  let answer!: (response: Response) => void;
  const abort = async (onUpdated?: () => void) => {
    await openView(onUpdated);
    const other = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).endsWith('/abort')
      ? new Promise<Response>((resolve) => { answer = resolve; }) : other(input, init)));
    fireEvent.click(screen.getByRole('button', { name: 'Abort execution' }));
    fireEvent.click(screen.getByTestId('dr-abort-confirm'));
  };

  it('is told to the list also when the view is closed before the run was read again', async () => {
    const onUpdated = vi.fn();
    await abort(onUpdated);
    let reread!: (response: Response) => void;
    run = () => new Promise<Response>((resolve) => { reread = resolve; });
    await act(async () => answer(json({})));
    view.rerender(<DRExecutionView open={false} executionId={null} onClose={() => {}} onUpdated={onUpdated} />);
    await act(async () => reread(json({ data: execution({ status: 'aborted' }) })));
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });

  it('says nothing once another organization is chosen', async () => {
    await abort();
    org.id = 'org-2';
    await act(async () => answer(json({})));
    expect(showToast).not.toHaveBeenCalled();
    expect(reads()).toBe(1);
  });
});

describe('a cancellation whose answer does not hold the cancelled recovery', () => {
  it.each([
    ['cut off', () => ({ ok: true, status: 200, statusText: '', json: () => Promise.reject(new SyntaxError('Unexpected end of JSON input')) }) as unknown as Response],
    ['empty', () => json({})],
    ['of another recovery', () => json({ id: 'rec-2', status: 'failed' })],
    ['still open', () => json({ id: 'rec-1', status: 'created' })],
  ])('is not known: %s', async (_case, response) => {
    cancel = response;
    await openView();
    fireEvent.click(await screen.findByTestId('dr-device-cancel-recovery'));
    fireEvent.click(screen.getByTestId('dr-cancel-recovery-confirm'));
    expect(await screen.findByText(/not known whether the recovery was cancelled/)).toBeInTheDocument();
    expect(showToast).not.toHaveBeenCalled();
    expect(reads()).toBe(2);
  });
});

describe('a recovery code on screen', () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
  const recovery = (recoveryStatus: string) => execution({ results: { groupResults: [{ groupId: 'g-1', status: 'running', devices: [
    { deviceId: 'd-1', status: 'running', recoveryId: 'rec-1', recoveryStatus },
  ] }] } });
  const askForCode = async () => fireEvent.click(await screen.findByTestId('dr-device-reissue-code'));
  const showCode = async () => {
    await openView();
    await askForCode();
    expect(await screen.findByText('CODE-1')).toBeInTheDocument();
  };

  it('goes away with a cancellation that is not known', async () => {
    cancel = lost;
    await showCode();
    await waitFor(() => expect(screen.getByTestId('dr-device-cancel-recovery')).toBeEnabled());
    fireEvent.click(screen.getByTestId('dr-device-cancel-recovery'));
    fireEvent.click(screen.getByTestId('dr-cancel-recovery-confirm'));
    await screen.findByText(/not known whether the recovery was cancelled/);
    expect(screen.queryByText('CODE-1')).toBeNull();
  });

  it.each(['cancel', 'reissue'])('goes away, and the run is read again, when the server refuses because the recovery has moved on: %s', async (action) => {
    cancel = () => json({ error: 'invalid_state' }, 409);
    await showCode();
    reissue = cancel;
    const before = reads();
    if (action === 'cancel') {
      await waitFor(() => expect(screen.getByTestId('dr-device-cancel-recovery')).toBeEnabled());
      fireEvent.click(screen.getByTestId('dr-device-cancel-recovery'));
      fireEvent.click(screen.getByTestId('dr-cancel-recovery-confirm'));
    } else {
      await waitFor(() => expect(screen.getByTestId('dr-device-reissue-code')).toBeEnabled());
      await askForCode();
    }
    await waitFor(() => expect(reads()).toBe(before + 1));
    expect(screen.queryByText('CODE-1')).toBeNull();
  });

  it.each(['failed', 'restoring'])('goes away for good once the recovery no longer waits for it: %s', async (status) => {
    await showCode();
    run = () => json({ data: recovery(status) });
    await pass(5100);
    expect(screen.queryByText('CODE-1')).toBeNull();
    run = () => json({ data: recovery('created') });
    await pass(5100);
    expect(screen.queryByText('CODE-1')).toBeNull();
  });

  // The times of the answer, so that a clock that is wrong here neither hides nor keeps it.
  it('goes away at the end of its validity', async () => {
    reissue = () => json({ code: 'CODE-1', updatedAt: '2020-01-01T00:00:00.000Z', codeExpiresAt: '2020-01-01T00:15:00.000Z' });
    await showCode();
    await pass(14 * 60_000);
    expect(screen.getByText('CODE-1')).toBeInTheDocument();
    await pass(61_000);
    expect(screen.queryByText('CODE-1')).toBeNull();
  });

  it.each(['closed', 'on another execution'])('is dropped when it comes after the view was %s', async (what) => {
    let answer!: (response: Response) => void;
    reissue = () => new Promise<Response>((resolve) => { answer = resolve; });
    await openView();
    await askForCode();
    await waitFor(() => expect(answer).toBeDefined());
    view.rerender(what === 'closed'
      ? <DRExecutionView open={false} executionId={null} onClose={() => {}} />
      : <DRExecutionView open executionId="e-2" onClose={() => {}} />);
    if (what === 'closed') view.rerender(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    await act(async () => answer(json({ code: 'CODE-1' })));
    view.rerender(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    await screen.findByTestId('dr-device-reissue-code');
    expect(screen.queryByText('CODE-1')).toBeNull();
  });

  it('does not come back with the execution after another one was shown', async () => {
    await showCode();
    view.rerender(<DRExecutionView open executionId="e-2" onClose={() => {}} />);
    view.rerender(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    await screen.findByTestId('dr-device-reissue-code');
    expect(screen.queryByText('CODE-1')).toBeNull();
  });

  it('is written to no storage, no address and no log', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const stored = vi.spyOn(Storage.prototype, 'setItem');
    try {
      await showCode();
      await pass(5100);
      const written = [...logs, stored].flatMap((spy) => spy.mock.calls as unknown[][]);
      expect(JSON.stringify([written, window.location.href, document.cookie])).not.toContain('CODE-1');
    } finally {
      for (const spy of [...logs, stored]) spy.mockRestore();
    }
  });
});

describe('the times of an execution', () => {
  it('says that a running one still runs, not that its end is unreported', async () => {
    await openView();
    const line = screen.getByText(/^Completed:/);
    expect(line).toHaveTextContent('Completed: Still running');
    expect(line).not.toHaveTextContent('Not reported');
  });

  it('says that a waiting one has not begun', async () => {
    run = () => json({ data: execution({ status: 'pending', startedAt: null }) });
    await openView();
    expect(screen.getByText(/^Started:/)).toHaveTextContent('Started: Not started yet');
    expect(screen.queryByText(/^Completed:/)).toBeNull();
    expect(screen.getAllByText('Not started yet')).toHaveLength(2);
  });

  it('does not say that a waiting one is running when it has a start', async () => {
    run = () => json({ data: execution({ status: 'pending' }) });
    await openView();
    expect(screen.queryByText(/Still running/)).toBeNull();
    expect(screen.queryByText(/^Completed:/)).toBeNull();
  });
});
