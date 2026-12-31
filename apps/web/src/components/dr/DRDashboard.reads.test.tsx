import '@/lib/i18n';
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DRDashboard from './DRDashboard';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('@/hooks/useOrgScope', () => {
  const scope = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null });
  return { useOrgScope: scope, getOrgScope: scope };
});
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign((select: (s: unknown) => unknown) => select({ user: { id: 'user-me', permissions: [{ resource: '*', action: '*' }] } }), {
    getState: () => ({ user: { id: 'user-me', permissions: [{ resource: '*', action: '*' }] }, updateUser: () => {} }),
  }),
}));
// The phone cards repeat the rows of the table; DRDashboard.lists.test.tsx covers them.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('./DRPlanEditor', () => ({ default: () => null }));
vi.mock('./DRExecutionView', () => ({ default: () => null }));
vi.mock('../shared/Dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const plan = (id: string) => ({
  id, name: `Plan ${id}`, description: null, status: 'active', rpoTargetMinutes: 15, rtoTargetMinutes: 60,
  createdAt: '2026-03-29T00:00:00.000Z', updatedAt: '2026-03-29T00:00:00.000Z',
});
const execution = (id: string, status = 'completed') => ({
  id, planId: `plan-of-${id}`, executionType: 'rehearsal', status, startedAt: null, completedAt: null, initiatedBy: null,
  createdAt: '2026-03-29T00:00:00.000Z',
});
const page = (hasMore: boolean, nextCursor: string | null = null) => ({ hasMore, nextCursor });

let answers: Record<string, () => Response | Promise<Response>>;
const calls = (url: string) => fetchMock.mock.calls.filter(([input]) => String(input) === url).length;

const NO_PLANS = /No recovery plans yet/;
const NO_EXECUTIONS = 'No DR executions have been launched yet.';

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  answers = {
    '/dr/plans': () => json({ data: [plan('p-1')] }),
    '/dr/plans/p-1': () => json({ data: { groups: [{ id: 'g-1', devices: ['d-1'] }, { id: 'g-2', devices: ['d-1', 'd-2'] }] } }),
    '/dr/executions?limit=100': () => json({ data: [execution('e-1')], page: page(false) }),
  };
  fetchMock.mockImplementation(async (input) => answers[String(input)]?.() ?? json({}, 404));
});
afterEach(() => vi.useRealTimers());

const executionsTable = () => within(screen.getByRole('table', { name: 'Executions' }));
const openExecutions = async () => fireEvent.click(await screen.findByRole('tab', { name: 'Executions' }));

describe('a read that failed is not an empty list (#14917 F7)', () => {
  it('says the plans could not be loaded, still shows the executions, and reads again on Retry', async () => {
    answers['/dr/plans'] = () => json({}, 500);
    render(<DRDashboard />);
    await screen.findByTestId('dr-plans-load-failed');
    expect(screen.queryByText(NO_PLANS)).toBeNull();
    await openExecutions();
    expect(screen.getByText('Rehearsal')).toBeInTheDocument();
    expect(screen.queryByTestId('dr-executions-load-failed')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Plans' }));

    answers['/dr/plans'] = () => json({ data: [] });
    fireEvent.click(within(screen.getByTestId('dr-plans-load-failed')).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(NO_PLANS)).toBeInTheDocument();
  });

  it('says the executions could not be loaded', async () => {
    answers['/dr/executions?limit=100'] = () => Promise.reject(new TypeError('offline'));
    render(<DRDashboard />);
    await openExecutions();
    expect(screen.getByTestId('dr-executions-load-failed')).toBeInTheDocument();
    expect(screen.queryByText(NO_EXECUTIONS)).toBeNull();
  });
});

describe('the group count (#14917 F8)', () => {
  it('is a number only for a plan whose groups were read, and can be read again', async () => {
    answers['/dr/plans'] = () => json({ data: [plan('p-1'), plan('p-2')] });
    render(<DRDashboard />);
    const count = (name: string) => within(screen.getByText(name).closest('tr')!).getByTestId('dr-plan-group-count');
    const failed = await screen.findByTestId('dr-plan-groups-failed');
    expect(failed).toHaveTextContent('The groups of some plans could not be read.');
    expect(count('Plan p-1')).toHaveTextContent('2');
    expect(count('Plan p-2')).toHaveTextContent('—');
    expect(count('Plan p-2')).not.toHaveTextContent('0');

    answers['/dr/plans/p-2'] = () => json({ data: { groups: [] } });
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(count('Plan p-2')).toHaveTextContent('0'));
    expect(screen.queryByTestId('dr-plan-groups-failed')).toBeNull();
  });

  it('is not called unreadable while it is still being read', async () => {
    answers['/dr/plans/p-1'] = () => new Promise<Response>(() => {});
    answers['/dr/plans'] = () => json({ data: [plan('p-1')] });
    render(<DRDashboard />);
    await screen.findByText('Plan p-1');
    expect(screen.queryByTestId('dr-plan-groups-failed')).toBeNull();
    expect(screen.getByTestId('dr-plan-group-count')).not.toHaveTextContent('0');
  });
});

describe('a read whose answer never ends', () => {
  const halfWay = () => ({ ...json({}), json: () => new Promise(() => {}) }) as unknown as Response;
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('shows the other group counts at once, and calls that one unread after a while', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers['/dr/plans'] = () => json({ data: [plan('p-1'), plan('p-2')] });
    answers['/dr/plans/p-2'] = halfWay;
    render(<DRDashboard />);
    const count = (name: string) => within(screen.getByText(name).closest('tr')!).getByTestId('dr-plan-group-count');
    await screen.findByText('Plan p-1');
    await waitFor(() => expect(count('Plan p-1')).toHaveTextContent('2'));
    expect(count('Plan p-2')).toHaveTextContent('Loading…');
    await pass(31_000);
    expect(count('Plan p-2')).toHaveTextContent('—');
    expect(screen.getByTestId('dr-plan-groups-failed')).toBeInTheDocument();
  });

  it('gives the button for older executions back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers['/dr/executions?limit=100'] = () => json({ data: [execution('e-2')], page: page(true, 'c-1') });
    answers['/dr/executions?limit=100&cursor=c-1'] = halfWay;
    render(<DRDashboard />);
    await openExecutions();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await pass(31_000);
    const failed = screen.getByTestId('dr-executions-more-failed');
    expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled();
    answers['/dr/executions?limit=100&cursor=c-1'] = () => json({ data: [execution('e-1')], page: page(false) });
    await act(async () => fireEvent.click(within(failed).getByRole('button', { name: 'Retry' })));
    expect(screen.getAllByText('Rehearsal')).toHaveLength(2);
  });
});

describe('an execution that has not begun or not ended', () => {
  it('does not call its times unreported in the list', async () => {
    answers['/dr/executions?limit=100'] = () => json({ data: [execution('e-1', 'pending')], page: page(false) });
    render(<DRDashboard />);
    await openExecutions();
    const row = within(executionsTable().getByTestId('dr-executions-table-row-e-1'));
    expect(row.getAllByText('Not started yet')).toHaveLength(2);
    expect(row.queryByText('Not reported')).toBeNull();
  });
});

describe('the automatic refresh (#14917 F13)', () => {
  it('says when it fails, keeps the last data, and goes on trying', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers['/dr/executions?limit=100'] = () => json({ data: [execution('e-1', 'running')], page: page(false) });
    render(<DRDashboard />);
    await openExecutions();
    expect(executionsTable().getByText('Running')).toBeInTheDocument();

    answers['/dr/executions?limit=100'] = () => json({}, 503);
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    expect(await screen.findByTestId('dr-executions-stale')).toHaveTextContent(/could not be refreshed/);
    expect(executionsTable().getByText('Running')).toBeInTheDocument();

    answers['/dr/executions?limit=100'] = () => json({ data: [execution('e-1')], page: page(false) });
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    await waitFor(() => expect(screen.queryByTestId('dr-executions-stale')).toBeNull());
    expect(executionsTable().getByText('Completed')).toBeInTheDocument();
  });
});

describe('reading a running execution again', () => {
  const LIST = '/dr/executions?limit=100';
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers[LIST] = () => json({ data: [execution('e-1', 'running')], page: page(false) });
    render(<DRDashboard />);
    await openExecutions();
    await screen.findByRole('table', { name: 'Executions' });
  });

  it('sends one read at a time', async () => {
    let answer!: (response: Response) => void;
    answers[LIST] = () => new Promise<Response>((resolve) => { answer = resolve; });
    await pass(20_000);
    expect(calls(LIST)).toBe(2);
    await act(async () => answer(json({ data: [execution('e-1')], page: page(false) })));
    await pass(20_000);
    expect(calls(LIST)).toBe(2);
  });

  it('waits while the browser tab is hidden', async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      await pass(20_000);
      expect(calls(LIST)).toBe(1);
    } finally {
      Reflect.deleteProperty(document, 'hidden');
    }
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(calls(LIST)).toBe(2);
  });

  it('gives up after three failures and says so, and a refresh that works starts it again', async () => {
    answers[LIST] = () => json({}, 503);
    await pass(5100);
    await pass(5100);
    expect(screen.getByTestId('dr-executions-stale')).not.toHaveTextContent(/Automatic refresh has stopped/);
    await pass(5100);
    expect(screen.getByTestId('dr-executions-stale')).toHaveTextContent(/Automatic refresh has stopped/);
    await pass(20_000);
    expect(calls(LIST)).toBe(4);
    answers[LIST] = () => json({ data: [execution('e-1', 'running')], page: page(false) });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
    expect(screen.queryByTestId('dr-executions-stale')).toBeNull();
    await pass(5100);
    expect(calls(LIST)).toBe(6);
  });
});

describe('more executions than one page (#14917 F12)', () => {
  it('reads one older part once, however often it is asked for', async () => {
    answers['/dr/executions?limit=100'] = () => json({ data: [execution('e-3')], page: page(true, 'c-2') });
    answers['/dr/executions?limit=100&cursor=c-2'] = () => new Promise<Response>(() => {});
    render(<DRDashboard />);
    await openExecutions();
    const button = screen.getByRole('button', { name: 'Load more' });
    act(() => { button.click(); button.click(); });
    expect(calls('/dr/executions?limit=100&cursor=c-2')).toBe(1);
  });

  it('says only the newest are shown and loads the older ones', async () => {
    answers['/dr/executions?limit=100'] = () => json({ data: [execution('e-3'), execution('e-2')], page: page(true, 'c-2') });
    let broken = true;
    answers['/dr/executions?limit=100&cursor=c-2'] = () => (broken ? json({}, 500) : json({ data: [execution('e-1')], page: page(false) }));
    render(<DRDashboard />);
    await openExecutions();
    expect(screen.getByText('Showing the newest 2 executions.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    const failed = await screen.findByTestId('dr-executions-more-failed');
    expect(screen.getAllByText('Rehearsal')).toHaveLength(2);
    broken = false;
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getAllByText('Rehearsal')).toHaveLength(3));
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(screen.queryByText(/Showing the newest/)).toBeNull();
    expect(calls('/dr/executions?limit=100&cursor=c-2')).toBe(2);
  });

  it('does not call a history empty that was searched only in part, and goes on from there', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers['/dr/executions?limit=100'] = () => json({ data: [], page: page(true, 'c-1') });
    answers['/dr/executions?limit=100&cursor=c-1'] = () => json({ data: [], page: page(true, 'c-2') });
    answers['/dr/executions?limit=100&cursor=c-2'] = () => json({ data: [execution('e-1', 'running')], page: page(true, 'c-3') });
    render(<DRDashboard />);
    await openExecutions();
    const partly = /No executions found in the part searched so far/;
    expect(screen.getByText(partly)).toBeInTheDocument();
    expect(screen.queryByText(NO_EXECUTIONS)).toBeNull();
    expect(screen.queryByText(/Showing the newest/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText(/Nothing more found in this part/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Rehearsal')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing more found in this part/)).toBeNull();

    // The refresh reads the newest part again, and ends before the row shown.
    answers['/dr/executions/e-1'] = () => json({ data: execution('e-1', 'running') });
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    expect(calls('/dr/executions?limit=100')).toBeGreaterThan(1);
    expect(screen.getByText('Rehearsal')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load more' })).toBeInTheDocument();
  });

  describe('a running execution that a refresh no longer returns', () => {
    const withOlderRunning = async () => {
      if (!vi.isFakeTimers()) vi.useFakeTimers({ shouldAdvanceTime: true });
      answers['/dr/executions?limit=100'] = () => json({ data: [], page: page(true, 'c-1') });
      answers['/dr/executions?limit=100&cursor=c-1'] = () => json({ data: [execution('e-1', 'running')], page: page(true, 'c-2') });
      render(<DRDashboard />);
      await openExecutions();
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      await screen.findByRole('table', { name: 'Executions' });
      expect(executionsTable().getByText('Running')).toBeInTheDocument();
    };
    const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(5100); });

    it('is read on its own, so its end is shown and the page stops asking', async () => {
      await withOlderRunning();
      answers['/dr/executions/e-1'] = () => json({ data: { ...execution('e-1', 'failed'), groups: [], results: {} } });
      await poll();
      expect(await executionsTable().findByText('Failed')).toBeInTheDocument();
      const asked = calls('/dr/executions?limit=100');
      await poll();
      expect(calls('/dr/executions?limit=100')).toBe(asked);
    });

    it('makes the refresh a failed one while it cannot be read: the time stays, and it gives up after three', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(2026, 5, 1, 9, 15) });
      await withOlderRunning();
      vi.setSystemTime(new Date(2026, 5, 1, 13, 45));
      answers['/dr/executions/e-1'] = () => json({}, 500);
      await poll();
      const stale = screen.getByTestId('dr-executions-stale');
      expect(stale).toHaveTextContent(/0?9:1\d AM/);
      expect(stale).not.toHaveTextContent(/Automatic refresh has stopped/);
      expect(executionsTable().getByText('Running')).toBeInTheDocument();
      await poll();
      await poll();
      expect(stale).toHaveTextContent(/Automatic refresh has stopped/);
      const asked = calls('/dr/executions/e-1');
      await poll();
      expect(calls('/dr/executions/e-1')).toBe(asked);
      answers['/dr/executions/e-1'] = () => json({ data: execution('e-1', 'running') });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
      expect(screen.queryByTestId('dr-executions-stale')).toBeNull();
    });

    it('keeps the end that was reached when an automatic refresh stops searching before it', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      answers['/dr/executions?limit=100'] = () => json({ data: [execution('e-1', 'running')], page: page(true, 'c-1') });
      answers['/dr/executions?limit=100&cursor=c-1'] = () => json({ data: [], page: page(false) });
      render(<DRDashboard />);
      await openExecutions();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load more' })));
      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
      await poll();
      expect(calls('/dr/executions?limit=100')).toBe(2);
      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
      expect(screen.getByRole('button', { name: 'Load more' })).toBeInTheDocument();
    });

    it('is not asked for once it is no longer in the list', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      answers['/dr/executions?limit=100'] = () => json({ data: [execution('e-1', 'running')], page: page(false) });
      render(<DRDashboard />);
      await openExecutions();
      // A hundred newer ones came, which do not meet the row that was there.
      answers['/dr/executions?limit=100'] = () => json({
        data: Array.from({ length: 100 }, (_, i) => execution(`n-${i}`)), page: page(true, 'c-1'),
      });
      await poll();
      expect(calls('/dr/executions/e-1')).toBe(0);
      expect(screen.queryByTestId('dr-executions-stale')).toBeNull();
    });

    it('fails the refresh also when its answer never ends', async () => {
      await withOlderRunning();
      answers['/dr/executions/e-1'] = () => ({ ...json({}), json: () => new Promise(() => {}) }) as unknown as Response;
      await poll();
      expect(screen.queryByTestId('dr-executions-stale')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(screen.getByTestId('dr-executions-stale')).toBeInTheDocument();
    });

    it('goes away when it may no longer be seen, and stays when it only could not be read', async () => {
      await withOlderRunning();
      answers['/dr/executions/e-1'] = () => json({}, 500);
      await poll();
      expect(executionsTable().getByText('Running')).toBeInTheDocument();
      answers['/dr/executions/e-1'] = () => json({}, 404);
      await poll();
      await waitFor(() => expect(screen.queryByRole('table', { name: 'Executions' })).toBeNull());
    });
  });
});
