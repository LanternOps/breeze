import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@/lib/i18n';
import AutomationRunHistory, { type AutomationRun } from './AutomationRunHistory';
import type { Permission } from '@/stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';

const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));
const { showToastMock } = vi.hoisted(() => ({ showToastMock: vi.fn() }));
const { navigateToMock } = vi.hoisted(() => ({ navigateToMock: vi.fn() }));

vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: fetchWithAuthMock };
});
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));

// The cancel-run route (POST /automations/runs/:runId/cancel,
// apps/api/src/routes/automations.ts) is gated on requireAutomationWrite
// (automations:write) — NOT scripts:execute, which gates the sibling
// execution-level cancel route. See the matching comment in
// AutomationRunHistory.tsx.
const withAutomationsWrite: Permission[] = [{ resource: 'automations', action: 'write' }];

function makeRun(overrides: Partial<AutomationRun> = {}): AutomationRun {
  return {
    id: 'run-1',
    automationId: 'auto-1',
    automationName: 'Nightly patch',
    triggeredBy: 'manual',
    startedAt: '2026-07-08T00:00:00.000Z',
    completedAt: undefined,
    status: 'running',
    devicesTotal: 4,
    devicesSuccess: 1,
    devicesFailed: 1,
    devicesSkipped: 0,
    deviceResults: [],
    logs: [],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

describe('Cancel run affordance', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    showToastMock.mockReset();
    navigateToMock.mockReset();
  });

  it('offers Cancel run on a running run with automations:write', () => {
    render(<AutomationRunHistory runs={[makeRun()]} isOpen onClose={() => {}} permissions={withAutomationsWrite} />);
    expect(screen.getByTestId('cancel-run')).toBeInTheDocument();
  });

  it('is absent for a non-running run', () => {
    render(<AutomationRunHistory runs={[makeRun({ status: 'success' })]} isOpen onClose={() => {}} permissions={withAutomationsWrite} />);
    expect(screen.queryByTestId('cancel-run')).toBeNull();
  });

  it('is hidden without automations:write', () => {
    render(<AutomationRunHistory runs={[makeRun()]} isOpen onClose={() => {}} permissions={[]} />);
    expect(screen.queryByTestId('cancel-run')).toBeNull();
  });

  it('is hidden with only scripts:execute — the two permissions are not interchangeable', () => {
    render(
      <AutomationRunHistory
        runs={[makeRun()]}
        isOpen
        onClose={() => {}}
        permissions={[{ resource: 'scripts', action: 'execute' }]}
      />,
    );
    expect(screen.queryByTestId('cancel-run')).toBeNull();
  });

  it('is hidden for a partner-owned run without partner-wide management, with a tooltip explaining why', () => {
    render(
      <AutomationRunHistory
        runs={[makeRun({ ownerScope: 'partner' })]}
        isOpen
        onClose={() => {}}
        permissions={withAutomationsWrite}
        canManagePartnerWide={false}
      />,
    );
    expect(screen.queryByTestId('cancel-run')).toBeNull();
    expect(screen.getByTestId('cancel-run-partner-tooltip')).toBeInTheDocument();
  });

  it('is offered for a partner-owned run when the caller can manage partner-wide state', () => {
    render(
      <AutomationRunHistory
        runs={[makeRun({ ownerScope: 'partner' })]}
        isOpen
        onClose={() => {}}
        permissions={withAutomationsWrite}
        canManagePartnerWide={true}
      />,
    );
    expect(screen.getByTestId('cancel-run')).toBeInTheDocument();
  });

  it('surfaces uncancellable actions rather than claiming the run stopped', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({
        success: true,
        run: { id: 'run-1', status: 'cancelled' },
        executionsStopped: 3,
        uncancellableActions: [{ actionIndex: 0, actionType: 'execute_command', reason: 'no_execution_row' }],
      }),
    );
    const user = userEvent.setup();
    render(<AutomationRunHistory runs={[makeRun()]} isOpen onClose={() => {}} permissions={withAutomationsWrite} />);

    await user.click(screen.getByTestId('cancel-run'));
    await user.click(screen.getByTestId('confirm-cancel-run'));

    await waitFor(() => {
      expect(screen.getByText(/could not be stopped/i)).toBeInTheDocument();
    });
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/automations/runs/run-1/cancel', expect.objectContaining({ method: 'POST' }));
  });

  it('Escape closes nothing while the cancel is being sent, so what could not be stopped is still shown', async () => {
    let answer!: (r: Response) => void;
    fetchWithAuthMock.mockImplementation(() => new Promise<Response>((done) => { answer = done; }));
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<AutomationRunHistory runs={[makeRun()]} isOpen onClose={onClose} permissions={withAutomationsWrite} />);
    await user.click(screen.getByTestId('cancel-run'));
    await user.click(screen.getByTestId('confirm-cancel-run'));
    await user.keyboard('{Escape}{Escape}');
    expect(screen.getByTestId('confirm-cancel-run')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    answer(jsonResponse({ executionsStopped: 1, uncancellableActions: [{ type: 'send_notification' }] }));
    expect(await screen.findByTestId('uncancellable-actions')).toBeInTheDocument();
  });

  it('renders no uncancellable-actions banner when the cancel fully succeeded', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({ success: true, run: { id: 'run-1', status: 'cancelled' }, executionsStopped: 4, uncancellableActions: [] }),
    );
    const user = userEvent.setup();
    render(<AutomationRunHistory runs={[makeRun()]} isOpen onClose={() => {}} permissions={withAutomationsWrite} />);

    await user.click(screen.getByTestId('cancel-run'));
    await user.click(screen.getByTestId('confirm-cancel-run'));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(screen.queryByTestId('uncancellable-actions')).toBeNull();
  });

  it('calls onRunCancelled with the run id after a successful cancel, so the host page can refresh', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({ success: true, run: { id: 'run-1', status: 'cancelled' }, executionsStopped: 4, uncancellableActions: [] }),
    );
    const onRunCancelled = vi.fn();
    const user = userEvent.setup();
    render(
      <AutomationRunHistory
        runs={[makeRun()]}
        isOpen
        onClose={() => {}}
        permissions={withAutomationsWrite}
        onRunCancelled={onRunCancelled}
      />,
    );

    await user.click(screen.getByTestId('cancel-run'));
    await user.click(screen.getByTestId('confirm-cancel-run'));

    await waitFor(() => expect(onRunCancelled).toHaveBeenCalledWith('run-1'));
  });

  it('a 403 partner-wide denial surfaces a toast rather than a silent no-op', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({ error: 'Managing partner-wide state requires full partner org access (orgAccess must be "all")' }, 403),
    );
    const user = userEvent.setup();
    render(<AutomationRunHistory runs={[makeRun()]} isOpen onClose={() => {}} permissions={withAutomationsWrite} />);

    await user.click(screen.getByTestId('cancel-run'));
    await user.click(screen.getByTestId('confirm-cancel-run'));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
  });

  it('a 401 redirects to login rather than silently no-opping', async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ error: 'Unauthorized' }, 401));
    const user = userEvent.setup();
    render(<AutomationRunHistory runs={[makeRun()]} isOpen onClose={() => {}} permissions={withAutomationsWrite} />);

    await user.click(screen.getByTestId('cancel-run'));
    await user.click(screen.getByTestId('confirm-cancel-run'));

    await waitFor(() => {
      expect(navigateToMock).toHaveBeenCalledWith('/login', { replace: true });
    });
    // A 401 is session-expiry, not a normal error — no redundant toast on
    // top of the redirect (runAction's own documented contract).
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it('shows a real success toast naming the stopped-execution count, not a raw i18n key (sweep 2026-09-08 row 18)', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({ success: true, run: { id: 'run-1', status: 'cancelled' }, executionsStopped: 3, uncancellableActions: [] }),
    );
    const user = userEvent.setup();
    render(<AutomationRunHistory runs={[makeRun()]} isOpen onClose={() => {}} permissions={withAutomationsWrite} />);

    await user.click(screen.getByTestId('cancel-run'));
    await user.click(screen.getByTestId('confirm-cancel-run'));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: expect.stringContaining('3') }),
      );
    });
    const [{ message }] = showToastMock.mock.calls.find(([call]) => call.type === 'success')!;
    expect(message).not.toContain('automationRunHistory.actions.cancelRunSuccess');
  });

  it('renders devicesCancelled separately from succeeded and failed', () => {
    render(
      <AutomationRunHistory
        runs={[makeRun({ status: 'cancelled', devicesCancelled: 2, devicesSuccess: 1, devicesFailed: 1 })]}
        isOpen
        onClose={() => {}}
        permissions={withAutomationsWrite}
      />,
    );
    expect(screen.getByText(/2 cancelled/i)).toBeInTheDocument();
  });
});

describe('what Cancel run answers, and how a cancelled run is shown', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    showToastMock.mockReset();
  });
  const cancel = async (answer: object) => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ success: true, uncancellableActions: [], ...answer }));
    const user = userEvent.setup();
    render(<AutomationRunHistory runs={[makeRun()]} isOpen onClose={() => {}} permissions={withAutomationsWrite} />);
    await user.click(screen.getByTestId('cancel-run'));
    await user.click(screen.getByTestId('confirm-cancel-run'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalled());
    return showToastMock.mock.calls[0]![0].message as string;
  };

  it('stop requests on their way are said to be requested, and no "0 stopped"', async () => {
    expect(await cancel({ executionsStopped: 0, executionsRequested: 2 })).toBe('Run cancelled. Stop requested for 2 runs.');
  });

  it('tells stopped, requested, already stopping and not confirmed apart', async () => {
    expect(await cancel({ executionsStopped: 3, executionsRequested: 1, executions: { alreadyCancelling: 2, failed: 1 } }))
      .toBe('Run cancelled. 3 stopped. Stop requested for 1 run. 2 were already being stopped. 1 not confirmed as stopped.');
  });

  it('with nothing left to stop says only that the run is cancelled', async () => {
    expect(await cancel({ executionsStopped: 0, executionsRequested: 0 })).toBe('Run cancelled.');
  });

  it('the status filter finds cancelled runs', async () => {
    const user = userEvent.setup();
    render(<AutomationRunHistory runs={[makeRun({ status: 'cancelled' }), makeRun({ id: 'run-2', status: 'success' })]} isOpen onClose={() => {}} />);
    await user.selectOptions(screen.getByDisplayValue('All Status'), 'Cancelled');
    expect(screen.getAllByTestId('run-status').map((chip) => chip.textContent)).toEqual(['Cancelled']);
  });

  it('a cancelled device says Cancelled, and a script that is asked to stop says that it waits for the device', async () => {
    const user = userEvent.setup();
    const run = makeRun({
      status: 'cancelled',
      deviceResults: [
        { deviceId: 'd1', deviceName: 'PC-1', status: 'cancelled' },
        { deviceId: 'd2', deviceName: 'PC-2', status: 'running', scriptResults: [{ executionId: 'e1', scriptId: 's1', status: 'cancelling' }] },
      ],
    });
    render(<AutomationRunHistory runs={[run]} isOpen onClose={() => {}} />);
    await user.click(screen.getByTestId('run-status'));
    const [first, second] = screen.getAllByTestId('device-result-row');
    expect(within(first!).getByRole('img', { name: 'Cancelled' })).toBeInTheDocument();
    await user.click(within(second!).getByTestId('script-output-toggle'));
    expect(within(second!).getByTestId('script-awaiting')).toHaveTextContent('Stop requested');
  });
});

describe('what could not be stopped', () => {
  const started = { a: '2026-07-08T00:00:00.000Z', b: '2026-07-09T00:00:00.000Z' };
  const when = (iso: string) => formatDateTime(new Date(iso), { timeZone: 'UTC' });
  let cancelled: Set<string>;
  let left: Record<string, number>;
  beforeEach(() => {
    cancelled = new Set();
    left = { a: 2, b: 1 };
    showToastMock.mockReset();
    fetchWithAuthMock.mockReset().mockImplementation(async (url: string) => {
      const id = /^\/automations\/runs\/(\w+)\/cancel$/.exec(url)?.[1];
      if (id) {
        if (left[id]! < 0) return jsonResponse({ error: 'No' }, 500);
        cancelled.add(id);
        return jsonResponse({ success: true, uncancellableActions: Array.from({ length: left[id]! }, (_, actionIndex) => ({ actionIndex, actionType: 'execute_command', reason: '' })) });
      }
      return jsonResponse({
        data: (['b', 'a'] as const).map((run) => ({ id: run, status: cancelled.has(run) ? 'cancelled' : 'running', triggeredBy: 'manual', startedAt: started[run], devicesTargeted: 1 })),
        pagination: { page: 1, limit: 20, total: 2 },
      });
    });
  });
  const scrollIntoView = Element.prototype.scrollIntoView;
  afterEach(() => { Element.prototype.scrollIntoView = scrollIntoView; });
  const show = async () => {
    const user = userEvent.setup();
    render(<AutomationRunHistory source={{ kind: 'automation', id: 'auto-1' }} isOpen onClose={() => {}} permissions={withAutomationsWrite} timezone="UTC" />);
    await screen.findAllByTestId('cancel-run');
    /** Cancels the last run of the list that still can be. */
    const cancel = async () => {
      const before = showToastMock.mock.calls.length;
      await user.click(screen.getAllByTestId('cancel-run').at(-1)!);
      await user.click(screen.getByTestId('confirm-cancel-run'));
      await waitFor(() => expect(showToastMock.mock.calls.length).toBeGreaterThan(before));
      await waitFor(() => expect(screen.queryByTestId('confirm-cancel-run')).toBeNull());
    };
    return { user, cancel };
  };

  it('stays above the list, with the run it is about, when the filter takes the run away', async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = function scrollIntoView() { scrolled(this); };
    const { user, cancel } = await show();
    await user.selectOptions(screen.getByDisplayValue('All Status'), 'Running');
    await cancel();
    await waitFor(() => expect(screen.getAllByTestId('run-status')).toHaveLength(1));
    const notice = screen.getByTestId('uncancellable-actions');
    expect(notice).toHaveTextContent(`Run started ${when(started.a)}: 2 actions could not be stopped and may still be running on their own.`);
    expect(notice.compareDocumentPosition(screen.getByTestId('run-status')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The run can have been far down the list.
    expect(scrolled).toHaveBeenCalledWith(notice);
    await user.click(within(notice).getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('uncancellable-actions')).toBeNull();
  });

  it('gives way to that of the next run that is cancelled', async () => {
    const { cancel } = await show();
    await cancel();
    expect(screen.getByTestId('uncancellable-actions')).toHaveTextContent(when(started.a));
    await cancel();
    expect(screen.getByTestId('uncancellable-actions')).toHaveTextContent(`Run started ${when(started.b)}: 1 action could not be stopped and may still be running on its own.`);
  });

  it('goes when the next run stops whole, and stays when the next one could not be cancelled', async () => {
    left.b = -1;
    const { cancel } = await show();
    await cancel();
    await cancel();
    expect(screen.getByTestId('uncancellable-actions')).toHaveTextContent(when(started.a));
    left.b = 0;
    await cancel();
    expect(screen.queryByTestId('uncancellable-actions')).toBeNull();
  });
});
