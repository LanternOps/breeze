import '@/lib/i18n';
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DRExecutionView from './DRExecutionView';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const state = vi.hoisted(() => ({ permissions: [{ resource: '*', action: '*' }] }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  apiGetMfaEnrollmentOptions: vi.fn(async () => ({ success: true, options: { allowedMethods: {}, phoneConfigured: false } })),
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { id: 'user-me', permissions: state.permissions } }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../shared/Dialog', () => ({
  Dialog: ({ open, title, children }: { open: boolean; title: string; children: ReactNode }) =>
    (open ? <div role="dialog" aria-label={title}>{children}</div> : null),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const execution = (extra: Record<string, unknown> = {}) => ({
  id: 'e-1', executionType: 'failover', status: 'running', startedAt: '2026-03-31T10:00:00.000Z', completedAt: null,
  initiatedBy: 'user-ann', createdAt: '2026-03-31T10:00:00.000Z', plan: { id: 'plan-1', name: 'Head office' }, groupsRecorded: true,
  groups: [
    { id: 'g-1', name: 'One', sequence: 0, devices: ['d-1', 'd-2'], estimatedDurationMinutes: null },
    { id: 'g-2', name: 'Two', sequence: 1, devices: ['d-2'], estimatedDurationMinutes: null },
  ],
  results: { groupResults: [{ groupId: 'g-1', status: 'running', devices: [{ deviceId: 'd-1', status: 'running', recoveryId: 'rec-1', recoveryStatus: 'created' }] }] },
  ...extra,
});

let run: Record<string, unknown>;
let abort: () => Response;
let reissue: () => Response | Promise<Response>;
/** Whether the run can be read, and the status that refuses it (0: none). */
let readable = true;
let refuse = 0;
let view: ReturnType<typeof render>;
const aborts = () => fetchMock.mock.calls.filter(([url]) => String(url) === '/dr/executions/e-1/abort');
beforeEach(() => {
  vi.clearAllMocks();
  state.permissions = [{ resource: '*', action: '*' }];
  run = execution();
  readable = true;
  refuse = 0;
  reissue = () => json({ code: 'CODE-1' });
  abort = () => { run = execution({ status: 'aborted' }); return json({ data: run }); };
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/dr/executions/e-1' && !readable) throw new TypeError('Failed to fetch');
    if (url === '/dr/executions/e-1') return refuse ? json({}, refuse) : json({ data: run });
    if (url === '/backup/bmr/recoveries/rec-1/reissue-code') return reissue();
    if (url === '/backup/bmr/recoveries/rec-1/cancel') return json({});
    if (url === '/dr/executions/e-1/abort') return abort();
    if (url === '/users/user-ann') return json({ id: 'user-ann', name: 'Ann Example' });
    if (url.startsWith('/devices/options')) {
      return json({
        data: [{ id: 'd-1', hostname: 'srv-01', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }],
        page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' },
      });
    }
    return json({}, 404);
  });
});

const openView = async () => {
  view = render(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
  await screen.findByText('Head office');
};
const askAbort = async () => {
  await openView();
  fireEvent.click(screen.getByRole('button', { name: 'Abort execution' }));
  return within(screen.getByTestId('dr-abort-dialog').closest('[role="dialog"]') as HTMLElement);
};

describe('aborting an execution', () => {
  it.each([['failover', 'Failover'], ['rehearsal', 'Rehearsal']])('names the plan, the devices and the %s, and says what goes on', async (type, label) => {
    run = execution({ executionType: type });
    const question = await askAbort();
    expect(question.getByText(new RegExp(`${label}.*Head office.*2 devices`))).toBeInTheDocument();
    expect(question.getByText(/already started goes on/)).toBeInTheDocument();
    expect(aborts()).toHaveLength(0);
  });

  it('does not state a number of devices that was never recorded', async () => {
    run = execution({ groups: [], groupsRecorded: false });
    const question = await askAbort();
    expect(question.getByText(/number of its devices was not recorded/)).toBeInTheDocument();
    expect(question.queryByText(/0 devices/)).toBeNull();
  });

  it('says that it worked and shows the run as aborted', async () => {
    const question = await askAbort();
    fireEvent.click(question.getByRole('button', { name: 'Abort execution' }));
    await waitFor(() => expect(screen.getByTestId('dr-execution-status')).toHaveTextContent('Aborted'));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('Head office') }));
    expect(aborts()).toEqual([['/dr/executions/e-1/abort', { method: 'POST' }]]);
    expect(screen.queryByTestId('dr-abort-dialog')).toBeNull();
  });

  it('gives the reason of a refusal in the question, not behind it', async () => {
    abort = () => json({ error: 'Cannot abort execution in completed state' }, 400);
    const question = await askAbort();
    fireEvent.click(question.getByRole('button', { name: 'Abort execution' }));
    expect(await question.findByRole('alert')).toHaveTextContent('Cannot abort execution in completed state');
  });
});

describe('an abort that got no answer', () => {
  const lost = () => { throw new TypeError('Failed to fetch'); };
  const confirm = (name: string) => fireEvent.click(within(screen.getByTestId('dr-abort-dialog').closest('[role="dialog"]') as HTMLElement).getByRole('button', { name }));

  it('reads the run first: one that is aborted counts as done', async () => {
    abort = () => { run = execution({ status: 'aborted' }); return lost(); };
    await askAbort();
    confirm('Abort execution');
    await waitFor(() => expect(screen.queryByTestId('dr-abort-dialog')).toBeNull());
    expect(screen.getByTestId('dr-execution-status')).toHaveTextContent('Aborted');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('offers it again when the run is still under way', async () => {
    abort = lost;
    const question = await askAbort();
    confirm('Abort execution');
    expect(await question.findByRole('alert')).toHaveTextContent(/No answer came.*still running/);
    expect(question.getByRole('button', { name: 'Abort execution' })).toBeEnabled();
  });

  it('only checks again while it is not known', async () => {
    abort = () => { run = execution({ status: 'aborted' }); readable = false; return lost(); };
    const question = await askAbort();
    confirm('Abort execution');
    expect(await question.findByRole('alert')).toHaveTextContent(/not known whether the execution was aborted/);
    expect(question.queryByRole('button', { name: 'Abort execution' })).toBeNull();
    readable = true;
    confirm('Check again');
    await waitFor(() => expect(screen.queryByTestId('dr-abort-dialog')).toBeNull());
    expect(aborts()).toHaveLength(1);
  });
});

describe('an execution that may no longer be seen', () => {
  const refresh = () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

  it.each([[403, 'forbidden'], [404, 'gone']])('shows nothing of it after a refresh that answers %s', async (status) => {
    await openView();
    fireEvent.click(await screen.findByTestId('dr-device-reissue-code'));
    expect(await screen.findByTestId('dr-device-recovery-code')).toHaveTextContent('CODE-1');
    fireEvent.click(screen.getByRole('button', { name: 'Abort execution' }));
    expect(screen.getByTestId('dr-abort-dialog')).toBeInTheDocument();

    refuse = status;
    refresh();
    expect(await screen.findByTestId('dr-execution-load-failed')).toBeInTheDocument();
    for (const gone of ['Head office', 'srv-01', 'CODE-1']) expect(screen.queryByText(gone)).toBeNull();
    expect(screen.queryByTestId('dr-abort-dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /Abort|Cancel recovery|Reissue/ })).toBeNull();
  });

  it('closes the question about a recovery', async () => {
    await openView();
    fireEvent.click(await screen.findByTestId('dr-device-cancel-recovery'));
    refuse = 403;
    refresh();
    await waitFor(() => expect(screen.queryByTestId('dr-cancel-recovery-dialog')).toBeNull());
  });

  it('never shows a code that is answered afterwards, also not when access comes back', async () => {
    let answer!: (response: Response) => void;
    reissue = () => new Promise<Response>((resolve) => { answer = resolve; });
    await openView();
    fireEvent.click(await screen.findByTestId('dr-device-reissue-code'));
    await waitFor(() => expect(answer).toBeDefined());
    refuse = 403;
    refresh();
    await screen.findByTestId('dr-execution-load-failed');
    await act(async () => answer(json({ code: 'CODE-1' })));
    refuse = 0;
    view.rerender(<DRExecutionView open={false} executionId="e-1" onClose={() => {}} />);
    view.rerender(<DRExecutionView open executionId="e-1" onClose={() => {}} />);
    await screen.findByText('Head office');
    expect(screen.queryByText('CODE-1')).toBeNull();
  });

  it('keeps it after a refresh that failed for another reason', async () => {
    await openView();
    refuse = 500;
    refresh();
    expect(await screen.findByTestId('dr-execution-stale')).toBeInTheDocument();
    expect(screen.getByText('Head office')).toBeInTheDocument();
  });
});

it('cancels a recovery with a body the server accepts', async () => {
  await openView();
  fireEvent.click(await screen.findByTestId('dr-device-cancel-recovery'));
  fireEvent.click(screen.getByTestId('dr-cancel-recovery-confirm'));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/backup/bmr/recoveries/rec-1/cancel', { method: 'POST', body: '{}' }));
});

describe('the open execution', () => {
  it('names type, status, person and devices, each device with its record', async () => {
    await openView();
    expect(screen.getByText('Failover')).toBeInTheDocument();
    expect(screen.getByTestId('dr-execution-status')).toHaveTextContent('Running');
    expect(await screen.findByText('Ann Example')).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'srv-01' })).toHaveAttribute('href', '/devices/d-1');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('says which run a recovery belongs to before it is cancelled', async () => {
    await openView();
    fireEvent.click(await screen.findByTestId('dr-device-cancel-recovery'));
    expect(screen.getByTestId('dr-cancel-recovery-dialog')).toHaveTextContent(/Failover.*Head office.*1 device/);
  });

  it.each([
    ['devices:read', [], []],
    ['devices:execute', ['devices:execute'], ['Abort execution']],
    ['backup:write', ['backup:write'], ['Cancel recovery']],
    ['both', ['devices:execute', 'backup:write'], ['Abort execution', 'Reissue code', 'Cancel recovery']],
  ])('offers only what %s allows', async (_name, extra, offered) => {
    state.permissions = ['devices:read', ...extra].map((entry) => {
      const [resource, action] = entry.split(':');
      return { resource: resource!, action: action! };
    });
    await openView();
    await screen.findByTestId('dr-device-recovery');
    for (const name of ['Abort execution', 'Reissue code', 'Cancel recovery']) {
      expect(screen.queryAllByRole('button', { name })).toHaveLength((offered as string[]).includes(name) ? 1 : 0);
    }
  });
});
