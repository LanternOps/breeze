import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let viewerPermissions: Array<{ resource: string; action: string }> = [];
/** A token of a partner user: the header links an organization only for one who may open it. */
const PARTNER_TOKEN = `h.${btoa(JSON.stringify({ scope: 'partner' }))}.s`;
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  // W07 R2b: the accounts panel reads the viewer's id to decide who may reveal.
  useAuthStore: (sel: (s: { user: { id: string; permissions: unknown } | null; tokens: { accessToken: string } }) => unknown) =>
    sel({ user: { id: 'u-viewer', permissions: viewerPermissions }, tokens: { accessToken: PARTNER_TOKEN } }),
}));

import OperatorTaskDetail from './OperatorTaskDetail';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import {
  AI_OPERATOR_TASK_NEXT_ACTIONS,
  AI_OPERATOR_TASK_STATES,
  type AiOperatorTaskDto,
  type AiOperatorTaskNextAction,
  type AiOperatorTaskState,
} from '@breeze/shared';

// jsdom has no layout: without a width the tab strip puts its tabs behind "More".
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1000 });

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = 200): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

function buildTask(overrides: Partial<AiOperatorTaskDto> = {}): AiOperatorTaskDto {
  return {
    schemaVersion: 1,
    id: 'task-1',
    orgId: 'org-1',
    agent: { id: 'agent-1', kind: 'operator', name: 'Ops Agent' },
    workflowKey: 'disk_cleanup',
    workflowVersion: 1,
    mode: 'live',
    originKind: 'alert',
    objective: 'Free up disk space on WKS-01.',
    target: { deviceId: 'device-1', label: 'WKS-01', detachedAt: null, detachedReason: null },
    state: 'running',
    phase: 'execute',
    waitReason: null,
    waitDependency: null,
    nextAction: 'in_progress',
    revision: 1,
    attemptOrdinal: 1,
    currentStepKey: 'clear-temp',
    deadlineAt: '2026-09-10T00:00:00.000Z',
    nextWakeAt: null,
    outcome: null,
    outcomeDetail: null,
    handoffSummary: null,
    accountingRootTaskId: null,
    successorOfTaskId: null,
    createdAt: '2026-09-07T00:00:00.000Z',
    updatedAt: '2026-09-07T01:00:00.000Z',
    wisp: null,
    operations: [
      {
        operationKey: 'clear-temp',
        attemptOrdinal: 1,
        intentId: 'intent-1',
        dispatchState: 'dispatched',
        resultState: 'succeeded',
        executionRef: { kind: 'script_execution', id: 'exec-1' },
        dispatchedAt: '2026-09-07T00:30:00.000Z',
        resultAt: '2026-09-07T00:31:00.000Z',
      },
    ],
    runs: [
      { id: 'run-1', status: 'completed', attemptOrdinal: 1, promptVersion: 'v1', resolvedModel: 'sonnet' },
    ],
    // Wave E2 (#6167) additive graph projections — not rendered yet.
    targets: [],
    steps: [],
    events: [],
    ...overrides,
  };
}

describe('OperatorTaskDetail', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows a loading state then renders the task', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask() }));
    render(<OperatorTaskDetail taskId="task-1" />);
    expect(screen.getByTestId('operator-task-loading')).toBeInTheDocument();

    await waitFor(() => expect(screen.getByTestId('operator-task-state')).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith('/ai/operator/tasks/task-1');
    expect(screen.getByRole('heading', { level: 1, name: 'Free up disk space on WKS-01.' })).toBeInTheDocument();
    expect(screen.getByTestId('operator-task-target')).toHaveTextContent('WKS-01');
    expect(screen.getByTestId('operator-task-next-action')).toBeInTheDocument();
  });

  it('renders operations and runs, each with a keyed testid', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask() }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await waitFor(() => expect(screen.getByTestId('operator-task-operation-clear-temp')).toBeInTheDocument());
    expect(screen.getByTestId('operator-task-run-run-1')).toBeInTheDocument();
    expect(screen.getByTestId('operator-task-run-run-1')).toHaveAttribute('href', '/ai-agents/runs/run-1');
  });

  it('shows "no target device" and empty operations/runs sections when the task has neither', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        data: buildTask({
          target: { deviceId: null, label: null, detachedAt: null, detachedReason: null },
          operations: [],
          runs: [],
        }),
      }),
    );
    render(<OperatorTaskDetail taskId="task-1" />);
    await waitFor(() => expect(screen.getByTestId('operator-task-operations-empty')).toBeInTheDocument());
    expect(screen.getByTestId('operator-task-target').textContent?.trim()).not.toBe('');
    expect(screen.getByTestId('operator-task-runs-empty')).toBeInTheDocument();
  });

  it('renders outcome and handoff summary when present', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        data: buildTask({
          state: 'handed_off',
          outcome: 'unresolved',
          outcomeDetail: 'Could not clear enough space automatically.',
          handoffSummary: 'Needs a human to expand the volume.',
        }),
      }),
    );
    render(<OperatorTaskDetail taskId="task-1" />);
    await waitFor(() => expect(screen.getByTestId('operator-task-outcome')).toBeInTheDocument());
    expect(screen.getByTestId('operator-task-outcome')).toHaveTextContent('Could not clear enough space automatically.');
    expect(screen.getByTestId('operator-task-outcome')).toHaveTextContent('Needs a human to expand the volume.');
  });

  it('shows a not-found state on 404', async () => {
    fetchMock.mockResolvedValueOnce(json({}, false, 404));
    render(<OperatorTaskDetail taskId="missing" />);
    await waitFor(() => expect(screen.getByTestId('operator-task-not-found')).toBeInTheDocument());
    expect(screen.getByTestId('operator-task-not-found-home')).toHaveAttribute('href', '/operator');
  });

  it('a refusal is neither gone nor a failed load, and has a way back', async () => {
    fetchMock.mockResolvedValueOnce(json({}, false, 403));
    render(<OperatorTaskDetail taskId="task-1" />);
    expect(await screen.findByTestId('operator-task-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('operator-task-error')).toBeNull();
    expect(screen.getByTestId('operator-task-forbidden-action')).toHaveAttribute('href', '/operator');
  });

  it('is headed by the objective with its state, under the list of tasks', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask() }));
    render(<OperatorTaskDetail taskId="task-1" />);
    const header = await screen.findByTestId('operator-task-header');
    expect(within(header).getByRole('heading', { level: 1 })).toHaveTextContent('Free up disk space on WKS-01.');
    expect(within(header).getByTestId('operator-task-state')).toHaveTextContent('Running');
    for (const text of ['Handled by Ops Agent', 'WKS-01', 'Alert', 'Execute', 'In progress']) expect(header).toHaveTextContent(text);
    expect(screen.getByRole('link', { name: 'AI Tasks' })).toHaveAttribute('href', '/operator');
  });

  it('shows an error state with a retry button on a non-ok, non-404 response', async () => {
    fetchMock.mockResolvedValueOnce(json({}, false, 500));
    render(<OperatorTaskDetail taskId="task-1" />);
    await waitFor(() => expect(screen.getByTestId('operator-task-error')).toBeInTheDocument());
    fetchMock.mockResolvedValueOnce(json({ data: buildTask() }));
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByTestId('operator-task-state')).toBeInTheDocument();
  });

  it('shows an error state when the fetch throws', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    render(<OperatorTaskDetail taskId="task-1" />);
    await waitFor(() => expect(screen.getByTestId('operator-task-error')).toBeInTheDocument());
  });

  it('renders every task state without throwing', async () => {
    for (const state of AI_OPERATOR_TASK_STATES as readonly AiOperatorTaskState[]) {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(json({ data: buildTask({ state }) }));
      const { unmount } = render(<OperatorTaskDetail taskId="task-1" />);
      await waitFor(() => expect(screen.getByTestId('operator-task-state')).toBeInTheDocument());
      expect(screen.getByTestId('operator-task-state').textContent).toBeTruthy();
      unmount();
    }
  });

  it('renders a non-empty label for every nextAction value without throwing', async () => {
    for (const nextAction of AI_OPERATOR_TASK_NEXT_ACTIONS as readonly AiOperatorTaskNextAction[]) {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(json({ data: buildTask({ nextAction }) }));
      const { unmount } = render(<OperatorTaskDetail taskId="task-1" />);
      await waitFor(() => expect(screen.getByTestId('operator-task-next-action')).toBeInTheDocument());
      expect(screen.getByTestId('operator-task-next-action').textContent?.trim()).not.toBe('');
      unmount();
    }
  });
});

describe('OperatorTaskDetail approve-in-Approvals link (#10134)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });
  const INTENT = '3f2a1b9c-0000-4000-8000-0000000000aa';
  const planRow = (over: Record<string, unknown>) => ({
    id: 'p1', taskId: 'task-1', planRevision: 1, effectSetDigest: 'd', effectCount: 1, intentId: INTENT,
    state: 'pending', approvedByUserId: null, approvedAt: null, supersededByRevision: null,
    createdAt: '2026-09-07T00:00:00.000Z', effects: [], ...over,
  });

  it('links the next action to the approval card', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ nextAction: 'approve_in_inbox', plan: [planRow({})] as never }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    const link = await screen.findByRole('link', { name: 'Approve in Action approvals' });
    expect(link).toHaveAttribute('href', `/approvals#intent-${INTENT}`);
  });

  it('links to the Approvals page when the payload carries no pending intent id', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ nextAction: 'approve_in_inbox', plan: [planRow({ intentId: null })] as never }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    const link = await screen.findByRole('link', { name: 'Approve in Action approvals' });
    expect(link).toHaveAttribute('href', '/approvals');
  });

  it('ignores superseded plan revisions when picking the intent', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ nextAction: 'approve_in_inbox', plan: [planRow({ state: 'superseded', intentId: 'old' }), planRow({ id: 'p2', planRevision: 2 })] as never }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    const link = await screen.findByRole('link', { name: 'Approve in Action approvals' });
    expect(link).toHaveAttribute('href', `/approvals#intent-${INTENT}`);
  });

  it('uses the wait dependency intent for single-operation approvals (no plan)', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ nextAction: 'approve_in_inbox', waitDependency: { kind: 'intent', id: INTENT }, plan: [] }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    const link = await screen.findByRole('link', { name: 'Approve in Action approvals' });
    expect(link).toHaveAttribute('href', `/approvals#intent-${INTENT}`);
  });

  it('other next actions stay plain text', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ nextAction: 'in_progress' }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    const cell = await screen.findByTestId('operator-task-next-action');
    expect(cell.querySelector('a')).toBeNull();
  });
});

// Wisp W07 (#9920) — "Wisp for <user>" provenance on the task's origin grid.
describe('OperatorTaskDetail Wisp provenance', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  const WISP = {
    grantId: '7d0c1e2f-0000-4000-8000-000000000001',
    grantorUserId: '3f2a1b9c-0000-4000-8000-000000000002',
    grantorName: 'Todd',
    depth: 1 as const,
    requestedByRunId: '9a8b7c6d-0000-4000-8000-000000000003',
  };

  it('renders "Wisp for Todd" when task.wisp is set', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: { ...buildTask(), wisp: WISP } }));
    render(<OperatorTaskDetail taskId="task-1" />);

    await waitFor(() => expect(screen.getByTestId('operator-task-wisp')).toBeInTheDocument());
    expect(screen.getByTestId('operator-task-wisp')).toHaveTextContent('Wisp for Todd');
  });

  it('renders nothing wisp-related when task.wisp is null', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: { ...buildTask(), wisp: null } }));
    render(<OperatorTaskDetail taskId="task-1" />);

    await waitFor(() => expect(screen.getByTestId('operator-task-state')).toBeInTheDocument());
    expect(screen.queryByTestId('operator-task-wisp')).toBeNull();
    expect(screen.queryByText(/Wisp for/)).toBeNull();
  });
});

/**
 * W06 R1b Task 21 — MOUNT proof: the steps, plan and timeline panels render
 * THROUGH the task page component, with the selected panel in `#panel=`.
 */
describe('OperatorTaskDetail panels (W06 R1b)', () => {
  const identityTask = (overrides: Partial<AiOperatorTaskDto> = {}) => buildTask({
    workflowKey: 'identity_offboarding',
    objective: 'Offboard Dana Smith',
    target: { deviceId: null, label: null, detachedAt: null, detachedReason: null },
    targets: [{
      id: 'tg-1', targetKind: 'contact', deviceId: null, ticketId: null, contactId: 'c-1', label: 'Dana Smith',
      ordinal: 0, state: 'active', detachedAt: null, detachedReason: null, accounts: [],
    }],
    currentStepKey: 'effects',
    state: 'waiting',
    waitReason: 'approval',
    steps: [{
      id: 's-1', stepKey: 'effects', stepKind: 'effect', targetId: null, attemptOrdinal: 0, state: 'waiting',
      planRevision: 1, expectedCriterion: null, dependency: { kind: 'intent', id: 'i-1' }, detail: null,
      startedAt: '2026-10-20T10:00:00.000Z', settledAt: null,
    }],
    events: [{
      id: 'e-1', transitionSeq: 1, eventType: 'task_admitted', actorKind: 'user', actorUserId: 'u-1',
      stepKey: 'intake', targetId: null, detail: 'admitted', createdAt: '2026-10-20T09:00:00.000Z',
    }],
    plan: [{
      id: 'a-1', taskId: 'task-1', planRevision: 1, effectSetDigest: 'd'.repeat(64), effectCount: 1, intentId: 'i-1',
      state: 'pending', approvedByUserId: null, approvedAt: null, supersededByRevision: null,
      createdAt: '2026-10-20T10:00:00.000Z',
      effects: [{
        ordinal: 0, toolName: 'm365_disable_user', provider: 'm365', targetLabel: 'Dana Smith',
        principalLabel: 'dana@example.com', rendering: 'Block sign-in for dana@example.com',
        idempotencyClass: 'idempotent', operationState: null, noop: false,
      }],
    }],
    ...overrides,
  });

  beforeEach(() => {
    fetchMock.mockReset();
    window.location.hash = '';
  });

  it('defaults to the steps panel', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: identityTask() }));
    render(<OperatorTaskDetail taskId="task-1" />);
    expect(await screen.findByTestId('task-steps')).toBeInTheDocument();
    expect(screen.getByTestId('task-step-effects')).toHaveTextContent('Waiting for approval of the plan.');
  });

  it('names a device without a stored name by a word, and its runs by number, never by an id', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: {
      ...identityTask(),
      target: { deviceId: 'device-9', label: null, detachedAt: null, detachedReason: null },
      // Newest first, as the server sends them.
      runs: [{ id: 'run-b', status: 'completed' }, { id: 'run-a', status: 'failed' }],
    } }));
    const { container } = render(<OperatorTaskDetail taskId="task-1" />);
    expect(await screen.findByRole('link', { name: 'Device' })).toHaveAttribute('href', '/devices/device-9');
    expect(screen.getByTestId('operator-task-run-run-b')).toHaveTextContent('Run 2');
    expect(screen.getByTestId('operator-task-run-run-a')).toHaveTextContent('Run 1');
    expect(container).not.toHaveTextContent(/device-9|run-a|run-b/);
  });

  it('has the objective as its page title, the shared tab strip, and says a run status in words', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: { ...identityTask(), runs: [{ id: 'run-1', status: 'awaiting_approval' }] } }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await screen.findByTestId('task-steps');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(identityTask().objective);
    expect(screen.getByTestId('operator-task-run-run-1')).toHaveTextContent('Awaiting approval');
    fireEvent.keyDown(screen.getByTestId('task-panel-tab-steps'), { key: 'ArrowRight' });
    expect(window.location.hash).toBe('#panel=plan');
    expect(screen.getByTestId('task-panel-tab-plan')).toHaveAttribute('aria-controls', screen.getByRole('tabpanel').id);
  });

  it('#panel=plan renders the plan panel through the page', async () => {
    window.location.hash = 'panel=plan';
    fetchMock.mockResolvedValueOnce(json({ data: identityTask() }));
    render(<OperatorTaskDetail taskId="task-1" />);
    expect(await screen.findByTestId('task-plan')).toBeInTheDocument();
    expect(screen.getByTestId('task-plan-effect-0')).toHaveTextContent('Not started / unknown');
  });

  it('#panel=events renders the timeline through the page, and switching writes the hash', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: identityTask() }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await screen.findByTestId('task-steps');
    fireEvent.click(screen.getByTestId('task-panel-tab-events'));
    expect(await screen.findByTestId('task-events')).toBeInTheDocument();
    expect(screen.getByTestId('task-event-1')).toBeInTheDocument();
    expect(window.location.hash).toBe('#panel=events');
  });

  it('names a contact target when the task has no device target', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: identityTask() }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await screen.findByTestId('task-steps');
    expect(screen.getByTestId('operator-task-target')).toHaveTextContent('Dana Smith');
  });

  it('shows a requester-access hand-off verbatim and offers no resume, re-plan or cancel control', async () => {
    const detail = 'requester access lost: target tg-1 (contact) detached: org_merged';
    const summary = 'The person who delegated this task no longer has the access it needs (target tg-1 (contact) detached: org_merged). The task was paused before taking further action.';
    fetchMock.mockResolvedValueOnce(json({ data: identityTask({
      state: 'handed_off', nextAction: 'handed_off', outcome: 'unresolved', outcomeDetail: detail, handoffSummary: summary,
    }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    const outcome = await screen.findByTestId('operator-task-outcome');
    expect(outcome).toHaveTextContent(detail);
    expect(outcome).toHaveTextContent(summary);
    expect(screen.queryByRole('button', { name: /resume|re-?plan|cancel|stop/i })).toBeNull();
  });

  it('a server without the plan field reads "not sent", not "nothing proposed"', async () => {
    window.location.hash = 'panel=plan';
    const task = identityTask();
    delete (task as { plan?: unknown }).plan;
    fetchMock.mockResolvedValueOnce(json({ data: task }));
    render(<OperatorTaskDetail taskId="task-1" />);
    expect(await screen.findByTestId('task-plan-unavailable')).toBeInTheDocument();
  });
});

// W07 R2b (Task 19 case 8): the created-accounts panel is MOUNTED in the task
// page behind `#panel=accounts`, and only for a task that has accounts.
describe('OperatorTaskDetail — accounts panel (W07 R2b)', () => {
  const accounts: NonNullable<AiOperatorTaskDto['accounts']> = [{
    provider: 'm365', principalLabel: 'priya@customer.example', externalId: 'cccccccc-0000-4000-8000-000000000001',
    credentialState: 'expired', intentId: 'i-create', revealableByUserId: null, revealableByName: null, revealExpiresAt: null,
  }];
  const onboardingTask = (overrides: Partial<AiOperatorTaskDto> = {}) => buildTask({
    workflowKey: 'identity_onboarding', objective: 'Onboard Priya Patel',
    target: { deviceId: null, label: null, detachedAt: null, detachedReason: null },
    plan: [], accounts, ...overrides,
  });

  beforeEach(() => {
    fetchMock.mockReset();
    window.location.hash = '';
  });

  it('#panel=accounts renders task-accounts through the page; the hash round-trips and the other panels still render', async () => {
    window.location.hash = 'panel=accounts';
    fetchMock.mockResolvedValueOnce(json({ data: onboardingTask() }));
    render(<OperatorTaskDetail taskId="task-1" />);
    expect(await screen.findByTestId('task-accounts')).toBeInTheDocument();
    expect(screen.getByTestId('task-account-credential-m365')).toHaveTextContent('Do not create a second account.');
    fireEvent.click(screen.getByTestId('task-panel-tab-plan'));
    expect(await screen.findByTestId('task-plan-empty')).toBeInTheDocument();
    expect(window.location.hash).toBe('#panel=plan');
    fireEvent.click(screen.getByTestId('task-panel-tab-accounts'));
    expect(await screen.findByTestId('task-accounts')).toBeInTheDocument();
    expect(window.location.hash).toBe('#panel=accounts');
  });

  it('a task with no accounts grows no accounts tab, and #panel=accounts falls back to the steps', async () => {
    window.location.hash = 'panel=accounts';
    fetchMock.mockResolvedValueOnce(json({ data: onboardingTask({ workflowKey: 'service_recovery', accounts: [] }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    expect(await screen.findByTestId('task-steps-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('task-panel-tab-accounts')).toBeNull();
    expect(screen.queryByTestId('task-accounts')).toBeNull();
  });
});

describe('OperatorTaskDetail records', () => {
  beforeEach(() => { fetchMock.mockReset(); });
  afterEach(() => { viewerPermissions = []; });
  const TICKET = {
    id: 'tg-1', targetKind: 'ticket' as const, deviceId: null, ticketId: 'ti-1', contactId: null, label: 'T-1042 New printer',
    ordinal: 1, state: 'active' as const, detachedAt: null, detachedReason: null, accounts: [],
  };

  it('links the device, the agent and the ticket', async () => {
    viewerPermissions = [{ resource: 'tickets', action: 'read' }];
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ targets: [TICKET] }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    const target = await screen.findByTestId('operator-task-target');
    expect(within(target).getByRole('link', { name: 'WKS-01' })).toHaveAttribute('href', '/devices/device-1');
    expect(screen.getByRole('link', { name: 'Handled by Ops Agent' })).toHaveAttribute('href', '/settings/ai-agents#agent=agent-1');
    expect(within(screen.getByTestId('operator-task-ticket')).getByRole('link', { name: 'T-1042 New printer' })).toHaveAttribute('href', '/tickets/ti-1');
  });

  it('offers no ticket link to a viewer who may not read tickets', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ targets: [TICKET] }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await screen.findByTestId('operator-task-target');
    expect(screen.queryByTestId('operator-task-ticket')).not.toBeInTheDocument();
  });
});

describe('OperatorTaskDetail live updates', () => {
  beforeEach(() => { fetchMock.mockReset(); vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });
  const settle = () => act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
  const tick = async () => { await act(async () => { vi.advanceTimersByTime(10_000); }); await settle(); };

  it('reads a change of the state out, and says nothing when the task is first shown', async () => {
    fetchMock.mockResolvedValue(json({ data: buildTask({ state: 'running' }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await settle();
    expect(document.querySelector('[data-status-change]')).toBeEmptyDOMElement();
    fetchMock.mockResolvedValue(json({ data: buildTask({ state: 'completed' }) }));
    await tick();
    expect(document.querySelector('[data-status-change]')).toHaveTextContent(/^Completed$/);
  });

  it('reads the task again until it is finished, without blanking the page', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ state: 'running' }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await settle();
    let answer!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    await tick();
    // A slow update is left to finish: the next tick does not start another.
    await tick();
    expect(screen.getByTestId('operator-task-state')).toHaveTextContent('Running');
    answer(json({ data: buildTask({ state: 'completed' }) }));
    await settle();
    expect(screen.getByTestId('operator-task-state')).toHaveTextContent('Completed');
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('says that the task is gone and stops reading', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ state: 'running' }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await settle();
    fetchMock.mockResolvedValueOnce(json({}, false, 404));
    await tick();
    expect(screen.getByTestId('operator-task-not-found')).toBeInTheDocument();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a task that is refused when it is read again goes from the screen, and is not read again', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ state: 'running' }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await settle();
    fetchMock.mockResolvedValueOnce(json({}, false, 403));
    await tick();
    expect(screen.getByTestId('operator-task-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('operator-task-state')).toBeNull();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the open panel when the task is read again', async () => {
    window.location.hash = 'panel=events';
    fetchMock.mockResolvedValue(json({ data: buildTask({ state: 'running' }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await settle();
    expect(screen.getByTestId('task-panel-tab-events')).toHaveAttribute('aria-selected', 'true');
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('task-panel-tab-events')).toHaveAttribute('aria-selected', 'true');
    expect(window.location.hash).toBe('#panel=events');
    window.location.hash = '';
  });

  it('does not read while the browser tab is hidden', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ state: 'waiting' }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await settle();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('says how old the record is when an update fails', async () => {
    vi.setSystemTime(new Date('2026-10-20T12:00:00.000Z'));
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ state: 'running' }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    await settle();
    fetchMock.mockResolvedValueOnce(json({}, false, 500));
    await tick();
    expect(screen.getByTestId('operator-task-state')).toBeInTheDocument();
    expect(screen.getByTestId('operator-task-refresh-failed')).toHaveTextContent('2026');
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ state: 'running' }) }));
    fireEvent.click(screen.getByTestId('operator-task-refresh-retry'));
    await settle();
    expect(screen.queryByTestId('operator-task-refresh-failed')).not.toBeInTheDocument();
  });
});

describe('OperatorTaskDetail organization', () => {
  it('names and links the organization of the task, and never shows its id', async () => {
    viewerPermissions = [{ resource: 'organizations', action: 'read' }];
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Acme' }] as never, organizationsLoaded: true });
    fetchMock.mockResolvedValueOnce(json({ data: buildTask() }));
    const { unmount } = render(<OperatorTaskDetail taskId="task-1" />);
    expect(await screen.findByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-1');
    unmount();
    fetchMock.mockResolvedValueOnce(json({ data: buildTask({ orgId: 'org-9' }) }));
    render(<OperatorTaskDetail taskId="task-1" />);
    expect(await screen.findByTestId('operator-task-org')).toHaveTextContent('Organization');
    expect(screen.getByTestId('operator-task-org')).not.toHaveTextContent('org-9');
  });
});
