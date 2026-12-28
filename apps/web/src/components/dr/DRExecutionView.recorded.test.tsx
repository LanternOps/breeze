import '@/lib/i18n';
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DRExecutionView from './DRExecutionView';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { id: 'user-me', permissions: [{ resource: '*', action: '*' }] } }),
  apiGetMfaEnrollmentOptions: vi.fn(async () => ({ success: true, options: { allowedMethods: {}, phoneConfigured: false } })),
}));
vi.mock('../shared/Dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const deviceOptions = {
  data: [{ id: 'd-1', hostname: 'srv-01', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }],
  page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' },
};

const execution = (id: string, extra: Record<string, unknown> = {}) => ({
  id, executionType: 'failover', status: 'completed', startedAt: '2026-03-31T10:00:00.000Z', completedAt: '2026-03-31T10:10:00.000Z',
  initiatedBy: null, createdAt: '2026-03-31T10:00:00.000Z', plan: { id: 'plan-1', name: `Plan of ${id}` },
  groupsRecorded: true, groups: [], results: {}, ...extra,
});
const group = (id: string, sequence = 0) => ({ id, name: `Group ${id}`, sequence, devices: ['d-1'], estimatedDurationMinutes: 10 });

function serve(routes: Record<string, () => Response | Promise<Response>>) {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/devices/options')) return json(deviceOptions);
    return routes[url]?.() ?? json({}, 404);
  });
}

const groupStatus = (name: string) =>
  within(screen.getByText(new RegExp(name)).closest('article')!).getByTestId('dr-group-status').textContent;
const deviceStatus = (name: string) =>
  within(screen.getByText(new RegExp(name)).closest('article')!).getByTestId('dr-device-status').textContent;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('an execution shows what was recorded for it (#14917 F3)', () => {
  it('says so when no groups were recorded', async () => {
    serve({ '/dr/executions/e-1': () => json({ data: execution('e-1', { groupsRecorded: false }) }) });
    render(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    expect(await screen.findByTestId('dr-execution-groups-not-recorded')).toBeInTheDocument();
    expect(screen.queryByRole('article')).toBeNull();
  });

  it('never gives a group or device without a result the status of the run', async () => {
    serve({
      '/dr/executions/e-1': () => json({
        data: execution('e-1', {
          groups: [group('one'), group('two', 1)],
          results: { groupResults: [{ groupId: 'one', status: 'completed', devices: [{ id: 'd-1', status: 'on hold' }] }] },
        }),
      }),
    });
    render(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    await screen.findByText(/Group one/);
    expect(groupStatus('Group one')).toBe('Completed');
    expect(deviceStatus('Group one')).toContain('No result recorded');
    expect(groupStatus('Group two')).toBe('No result recorded');
    expect(deviceStatus('Group two')).toContain('No result recorded');
  });
});

describe('a run that ended early (#14917 F4)', () => {
  it.each(['aborted', 'failed'])('shows the group under way as stopped and the later one as not run (%s)', async (status) => {
    serve({
      '/dr/executions/e-1': () => json({
        data: execution('e-1', {
          status,
          groups: [group('one'), group('two', 1)],
          results: {
            groupResults: [
              { groupId: 'one', status: 'running', devices: [{ id: 'd-1', status: 'running' }] },
              { groupId: 'two', status: 'pending', devices: [{ id: 'd-1', status: 'pending' }] },
            ],
          },
        }),
      }),
    });
    const { container } = render(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    await screen.findByText(/Group one/);
    expect(groupStatus('Group one')).toBe('Stopped');
    expect(deviceStatus('Group one')).toContain('Stopped');
    expect(groupStatus('Group two')).toBe('Not run');
    expect(screen.getAllByText(/Work already sent to a device may go on/)).toHaveLength(1);
    expect(container.querySelector('article .animate-spin')).toBeNull();
  });

  const send = (key: string, groupId: string, deviceId: string) => ({ [key]: [{ groupId, groupName: groupId, deviceId, commandId: 'c-1', recoveryId: 'r-1' }] });
  it.each<[string, Record<string, unknown>, string, string]>([
    ['a command was recorded for the device', send('queuedCommands', 'one', 'd-1'), 'Unknown, may have started', 'Not run'],
    ['a recovery was recorded for the device', send('queuedRecoveries', 'one', 'd-1'), 'Unknown, may have started', 'Not run'],
    ['the group was the one being sent', { activeGroupId: 'one' }, 'Unknown, may have started', 'Not run'],
    ['the server could not send it', { activeGroupId: 'one', failedDispatches: [{ groupId: 'one', groupName: 'one', deviceId: 'd-1', error: 'device offline' }] }, 'Failed', 'Not run'],
    ['the whole group was refused before it was sent', { activeGroupId: 'one', failedDispatches: [{ groupId: 'one', groupName: 'one', error: 'no command type' }] }, 'Not run', 'Not run'],
    ['nothing was sent', {}, 'Not run', 'Not run'],
  ])('says of a stopped run that a device may have started unless it is certain: %s', async (_case, recorded, first, later) => {
    serve({
      '/dr/executions/e-1': () => json({
        data: execution('e-1', {
          status: 'aborted',
          groups: [group('one'), group('two', 1)],
          results: {
            ...recorded,
            groupResults: ['one', 'two'].map((id) => ({ groupId: id, status: 'pending', devices: [{ id: 'd-1', status: 'pending' }] })),
          },
        }),
      }),
    });
    render(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    await screen.findByText(/Group one/);
    expect(deviceStatus('Group one')).toContain(first);
    if (first !== 'Not run') expect(groupStatus('Group one')).toBe(first);
    expect(deviceStatus('Group two')).toContain(later);
    expect(groupStatus('Group two')).toBe(later);
    expect(screen.queryAllByText(/device may have received it/)).toHaveLength(first.startsWith('Unknown') ? 1 : 0);
  });

  it('goes on showing a running group in a run that is under way', async () => {
    serve({
      '/dr/executions/e-1': () => json({
        data: execution('e-1', {
          status: 'running', completedAt: null, groups: [group('one')],
          results: { groupResults: [{ groupId: 'one', status: 'running', devices: [{ id: 'd-1', status: 'running' }] }] },
        }),
      }),
    });
    render(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    await screen.findByText(/Group one/);
    expect(groupStatus('Group one')).toBe('Running');
  });
});

describe('opening another execution (#14917 F5)', () => {
  it('drops the first one at once, and shows an error with Retry when the new one cannot be read', async () => {
    let broken = true;
    let answer!: (response: Response) => void;
    serve({
      '/dr/executions/e-1': () => json({ data: execution('e-1') }),
      '/dr/executions/e-2': () => (broken ? new Promise<Response>((resolve) => { answer = resolve; }) : json({ data: execution('e-2') })),
    });
    const view = render(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    expect(await screen.findByText('Plan of e-1')).toBeInTheDocument();

    view.rerender(<DRExecutionView open executionId="e-2" onClose={() => {}} />);
    expect(screen.queryByText('Plan of e-1')).toBeNull();
    await act(async () => answer(json({}, 500)));
    expect(await screen.findByText('This execution could not be loaded.')).toBeInTheDocument();
    expect(screen.queryByText('Plan of e-1')).toBeNull();

    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Plan of e-2')).toBeInTheDocument();
  });

  it('ignores a late answer for the execution that was left', async () => {
    let answerFirst!: (response: Response) => void;
    serve({
      '/dr/executions/e-1': () => new Promise<Response>((resolve) => { answerFirst = resolve; }),
      '/dr/executions/e-2': () => json({ data: execution('e-2') }),
    });
    const view = render(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    view.rerender(<DRExecutionView open executionId="e-2" onClose={() => {}} />);
    expect(await screen.findByText('Plan of e-2')).toBeInTheDocument();
    await act(async () => answerFirst(json({ data: execution('e-1') })));
    expect(screen.getByText('Plan of e-2')).toBeInTheDocument();
  });

  it('never lets an older answer of the same execution replace a newer one', async () => {
    const pending: Array<(response: Response) => void> = [];
    let hold = false;
    serve({ '/dr/executions/e-1': () => (hold ? new Promise<Response>((resolve) => { pending.push(resolve); }) : json({ data: execution('e-1') })) });
    render(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    await screen.findByText('Plan of e-1');
    hold = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await act(async () => pending[1]!(json({ data: execution('e-1', { status: 'aborted' }) })));
    await act(async () => pending[0]!(json({ data: execution('e-1', { status: 'running' }) })));
    expect(screen.getByTestId('dr-execution-status')).toHaveTextContent('Aborted');
  });

  it('keeps the execution and says it is not current when a refresh fails', async () => {
    let broken = false;
    serve({ '/dr/executions/e-1': () => (broken ? json({}, 500) : json({ data: execution('e-1') })) });
    render(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    await screen.findByText('Plan of e-1');
    broken = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('dr-execution-stale')).toBeInTheDocument();
    expect(screen.getByText('Plan of e-1')).toBeInTheDocument();
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('dr-execution-stale')).toBeNull());
  });
});
