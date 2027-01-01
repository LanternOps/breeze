/** Tool Catalog W4 (#5219) B3 — run timeline page. */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ getFlowRun: vi.fn(), getFlowRunStep: vi.fn(), cancelFlowRun: vi.fn(), getFlow: vi.fn(), startFlowRun: vi.fn() }));
vi.mock('./api', () => api);
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
const gate = vi.hoisted(() => ({ value: { enabled: true, loaded: true } }));
vi.mock('../../stores/featuresStore', () => ({ useFlowsGate: () => gate.value }));
const orgs = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (sel?: (s: unknown) => unknown) => {
    return sel ? sel(orgs.value) : orgs.value;
  },
}));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({
    user: { id: 'me' },
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'organization', orgId: 'org-1' }))}.x` },
  }),
}));
const perms = vi.hoisted(() => ({ write: true }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => r === 'automations' && a === 'write' && perms.write }),
}));

import { ActionError } from '@/lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { runLogoutHooks } from '../../stores/logoutHooks';
import FlowRunPage from './FlowRunPage';

const step = (over: Record<string, unknown>) => ({
  id: 'row', stepId: 'list', itemIndex: null, attempt: 1, tool: 'query_devices', toolSource: 'core', tier: 1,
  status: 'completed', outputTruncated: false, bodiesPruned: false, errorCode: null, error: null,
  startedAt: '2026-10-20T02:00:00.000Z', finishedAt: '2026-10-20T02:00:02.000Z', durationMs: 2000,
  approvalMode: 'none', actionIntentId: null, approvedByUserId: null, aiUsage: null, ...over,
});

function runDetail(over: Record<string, unknown> = {}) {
  return {
    id: 'run-1', flowId: 'f1', flowName: 'Nightly offline report', orgId: 'org-1', definitionVersion: 3,
    triggerKind: 'manual', triggeredVia: 'ui', status: 'running', errorCode: null, currentStepId: 'each',
    createdAt: '2026-10-20T02:00:00.000Z', startedAt: '2026-10-20T02:00:00.000Z', finishedAt: null,
    triggerPayload: null, inputs: {}, error: null, preApprovalsHonored: false, chainDepth: 0, publicationSeq: 4,
    wakeAt: null, bodiesPrunedAt: null, aiTokensUsed: 0, parentAgentRunId: null,
    definition: {
      version: 1, name: 'Nightly offline report', trigger: { type: 'manual' }, inputs: [],
      steps: [
        { id: 'list', tool: 'query_devices', input: {}, approval: 'default', onFailure: 'stop', timeoutSec: 60 },
        { id: 'each', tool: 'manage_tags', input: {}, forEach: { items: 'steps.list.items', as: 'item', maxItems: 100, concurrency: 1 }, approval: 'default', onFailure: 'stop', timeoutSec: 60 },
        { id: 'final', tool: 'manage_tickets', input: {}, approval: 'default', onFailure: 'stop', timeoutSec: 60 },
      ],
    },
    steps: [
      step({ id: 'row-list', stepId: 'list' }),
      step({ id: 'row-i0', stepId: 'each', itemIndex: 0 }),
      step({ id: 'row-i1', stepId: 'each', itemIndex: 1 }),
      step({ id: 'row-i2', stepId: 'each', itemIndex: 2, status: 'running', finishedAt: null, durationMs: null }),
    ],
    ...over,
  };
}

const flowAnswer = (over: Record<string, unknown> = {}) => ({
  flow: {
    id: 'f1', name: 'Nightly offline report', orgId: 'org-1', ownerScope: 'organization', status: 'enabled',
    definition: { version: 1, name: 'Nightly offline report', trigger: { type: 'manual' }, inputs: [], steps: [] },
    ...over,
  },
  validation: {},
});

/** Opens More and presses Cancel run. */
async function askToCancel(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByTestId('flow-run-more'));
  await user.click(await screen.findByTestId('flow-run-cancel'));
}

/** Presses Cancel run and says yes to the question. */
async function cancelRun() {
  const user = userEvent.setup();
  await askToCancel(user);
  await user.click(await screen.findByTestId('flow-run-cancel-confirm'));
}

describe('FlowRunPage', () => {
  beforeEach(() => {
    api.getFlowRun.mockReset();
    api.getFlowRunStep.mockReset();
    api.cancelFlowRun.mockReset();
    api.getFlow.mockReset();
    api.getFlow.mockResolvedValue(flowAnswer());
    api.startFlowRun.mockReset();
    navigateTo.mockReset();
    window.history.replaceState(null, '', '/flows/runs/run-1');
    perms.write = true;
    orgs.value = { organizations: [{ id: 'org-1', name: 'Acme Corp', status: 'active' }], currentOrgId: null, organizationsLoaded: true };
    api.getFlowRun.mockResolvedValue(runDetail());
  });

  it('header links the flow and shows status, version and org', async () => {
    render(<FlowRunPage runId="run-1" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Nightly offline report' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Nightly offline report' })).toHaveAttribute('href', '/flows/f1');
    expect(screen.getByTestId('flow-run-status')).toHaveTextContent(/Running$/);
    expect(screen.getByTestId('flow-run-org').textContent).toContain('Acme Corp');
    expect(screen.getByTestId('flow-run-version').textContent).toBe('Revision 3 (publication 4)');
  });

  it('the way up: all flows, the flow, and the list of its runs', async () => {
    render(<FlowRunPage runId="run-1" />);
    await screen.findByTestId('flow-run-status');
    const links = within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getAllByRole('link');
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Flows', '/flows'], ['Nightly offline report', '/flows/f1'], ['Runs', '/flows/f1#runs'],
    ]);
  });

  it('one failed read keeps the run on the screen and says so, until one works again', async () => {
    api.cancelFlowRun.mockResolvedValue({ status: 'running' });
    render(<FlowRunPage runId="run-1" />);
    await screen.findByTestId('flow-run-status');
    api.getFlowRun.mockRejectedValueOnce(new ActionError('boom', 500));
    await cancelRun();
    expect(await screen.findByTestId('flow-run-refresh-failed')).toBeTruthy();
    expect(screen.getByTestId('flow-run-status').textContent).toContain('Running');
    await userEvent.setup().click(screen.getByTestId('flow-run-refresh-retry'));
    await waitFor(() => expect(screen.queryByTestId('flow-run-refresh-failed')).toBeNull());
  });

  it('a question about one run never passes to the next one', async () => {
    const { rerender } = render(<FlowRunPage runId="run-1" />);
    await askToCancel(userEvent.setup());
    await screen.findByTestId('flow-run-cancel-question');
    api.getFlowRun.mockResolvedValue(runDetail({ id: 'run-2', flowName: 'Other flow' }));
    rerender(<FlowRunPage runId="run-2" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Other flow' })).toBeTruthy();
    expect(screen.queryByTestId('flow-run-cancel-question')).toBeNull();
  });

  it('timeline greys an unreached step and nests three for-each items', async () => {
    render(<FlowRunPage runId="run-1" />);
    const unreached = await screen.findByTestId('flow-run-step-final');
    expect(unreached.getAttribute('data-reached')).toBe('false');
    expect(screen.getByTestId('flow-run-step-list').getAttribute('data-reached')).toBe('true');
    const group = screen.getByTestId('flow-run-step-each');
    expect(group.querySelectorAll('[data-testid^="flow-run-item-"]').length).toBe(3);
  });

  it('shows the agent run link and AI tokens used', async () => {
    api.getFlowRun.mockResolvedValue(runDetail({ parentAgentRunId: 'ar-9', aiTokensUsed: 1234, triggerKind: 'tool', triggeredVia: 'ai_agent' }));
    render(<FlowRunPage runId="run-1" />);
    const link = await screen.findByTestId('flow-run-agent-run-link');
    expect(link.getAttribute('href')).toBe('/ai-agents/runs/ar-9');
    expect(screen.getByTestId('flow-run-agent-run').textContent).toContain('Started by an AI agent run');
    expect(screen.getByTestId('flow-run-ai-tokens').textContent).toContain('1234');
  });

  it('hides agent run and tokens when absent', async () => {
    render(<FlowRunPage runId="run-1" />);
    await screen.findByTestId('flow-run-page');
    expect(screen.queryByTestId('flow-run-agent-run')).toBeNull();
    expect(screen.queryByTestId('flow-run-ai-tokens')).toBeNull();
  });

  const REQUEST = '0a0a0a0a-1111-4111-8111-111111111111';
  const OTHER_REQUEST = '0b0b0b0b-1111-4111-8111-111111111111';

  it('a run that waits for approval opens that request, not the one an earlier step had', async () => {
    api.getFlowRun.mockResolvedValue(runDetail({
      status: 'awaiting_approval',
      steps: [
        step({ id: 'row-list', stepId: 'list', approvalMode: 'intent', actionIntentId: OTHER_REQUEST }),
        step({ id: 'row-i0', stepId: 'each', itemIndex: 0, status: 'awaiting_approval', approvalMode: 'intent', actionIntentId: REQUEST }),
      ],
    }));
    render(<FlowRunPage runId="run-1" />);
    const link = await screen.findByTestId('flow-run-approvals-link');
    expect(link.getAttribute('href')).toBe(`/approvals#intent-${REQUEST}`);
    expect(link.textContent).toBe('Open the request');
  });

  it('without the id of the request, the link says that it opens the approvals', async () => {
    api.getFlowRun.mockResolvedValue(runDetail({ status: 'awaiting_approval' }));
    render(<FlowRunPage runId="run-1" />);
    const link = await screen.findByTestId('flow-run-approvals-link');
    expect(link.getAttribute('href')).toBe('/approvals');
    expect(link.textContent).toBe('Open Action approvals');
  });

  it('waiting shows the wake time; queued says Queued; unknown_outcome explains', async () => {
    api.getFlowRun.mockResolvedValue(runDetail({ status: 'waiting', wakeAt: '2026-10-20T03:00:00.000Z' }));
    const { unmount } = render(<FlowRunPage runId="run-1" />);
    expect((await screen.findByTestId('flow-run-wake')).textContent).toMatch(/Waiting until/);
    unmount();
    api.getFlowRun.mockResolvedValue(runDetail({ status: 'queued', steps: [] }));
    const second = render(<FlowRunPage runId="run-1" />);
    expect((await screen.findByTestId('flow-run-queued')).textContent).toMatch(/Queued/);
    second.unmount();
    api.getFlowRun.mockResolvedValue(runDetail({
      status: 'failed', errorCode: 'unknown_outcome', finishedAt: '2026-10-20T02:05:00.000Z',
      steps: [step({ id: 'row-list', stepId: 'list', status: 'unknown_outcome', errorCode: 'unknown_outcome' })],
    }));
    render(<FlowRunPage runId="run-1" />);
    expect((await screen.findByTestId('flow-run-unknown-outcome')).textContent).toMatch(/may have run/);
  });

  it('Cancel asks first: which steps are done, which one is under way and which have not started yet', async () => {
    api.cancelFlowRun.mockResolvedValue({ status: 'cancelled' });
    render(<FlowRunPage runId="run-1" />);
    const user = userEvent.setup();
    await askToCancel(user);
    const question = await screen.findByTestId('flow-run-cancel-question');
    expect(api.cancelFlowRun).not.toHaveBeenCalled();
    expect(question.textContent).toContain('Nightly offline report');
    expect(question.textContent).toContain('Acme Corp');
    const steps = (part: string) => within(within(question).getByTestId(`flow-run-cancel-${part}`)).queryAllByRole('listitem').map((li) => li.textContent);
    expect(steps('done')).toEqual(['list Completed']);
    expect(steps('under-way')).toEqual(['each']);
    expect(steps('not-started')).toEqual(['final']);
    expect(question.textContent).toContain('may still finish');
    expect(within(question).getByText('Not started yet')).toBeTruthy();
    expect(question.textContent).toContain('A step may start or finish before the run stops.');
    await user.click(screen.getByTestId('flow-run-cancel-confirm'));
    expect(api.cancelFlowRun).toHaveBeenCalledWith('run-1');
    await waitFor(() => expect(api.getFlowRun).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('flow-run-cancel-question')).toBeNull());
  });

  it('a queued run: nothing is done, and no step has started', async () => {
    api.getFlowRun.mockResolvedValue(runDetail({ status: 'queued', startedAt: null, currentStepId: null, steps: [] }));
    render(<FlowRunPage runId="run-1" />);
    await askToCancel(userEvent.setup());
    const question = await screen.findByTestId('flow-run-cancel-question');
    expect(within(question).getByTestId('flow-run-cancel-done').textContent).toContain('None');
    expect(within(question).queryByTestId('flow-run-cancel-under-way')).toBeNull();
    expect(within(question).getByTestId('flow-run-cancel-not-started').textContent).toMatch(/list.*each.*final/);
  });

  it('a run that waits for approval: the request is withdrawn with it', async () => {
    api.getFlowRun.mockResolvedValue(runDetail({
      status: 'awaiting_approval', currentStepId: 'final',
      steps: [step({ id: 'a', stepId: 'list' }), step({ id: 'b', stepId: 'each', itemIndex: 0 }), step({ id: 'c', stepId: 'final', status: 'awaiting_approval' })],
    }));
    render(<FlowRunPage runId="run-1" />);
    await askToCancel(userEvent.setup());
    const question = await screen.findByTestId('flow-run-cancel-question');
    expect(within(question).getByTestId('flow-run-cancel-done').textContent).toMatch(/list.*each/);
    expect(within(question).getByTestId('flow-run-cancel-under-way').textContent).toContain('If its approval request is still open, it is withdrawn');
    expect(within(question).getByTestId('flow-run-cancel-under-way').textContent).toContain('approved already may still finish');
    expect(question.textContent).not.toContain('What this step is doing now');
  });

  it('says how each step that is over ended: a failed or skipped step does not read as done', async () => {
    api.getFlowRun.mockResolvedValue(runDetail({
      status: 'running', currentStepId: 'final',
      steps: [
        step({ id: 'a', stepId: 'list', status: 'skipped' }),
        step({ id: 'b1', stepId: 'each', itemIndex: 0, status: 'failed' }),
        step({ id: 'b2', stepId: 'each', itemIndex: 0, attempt: 2 }),
        step({ id: 'b3', stepId: 'each', itemIndex: 1, status: 'failed' }),
      ],
    }));
    render(<FlowRunPage runId="run-1" />);
    await askToCancel(userEvent.setup());
    const done = await screen.findByTestId('flow-run-cancel-done');
    expect(within(done).getByText('Already over')).toBeTruthy();
    expect(within(done).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['list Skipped', 'each Failed']);
  });

  it('a wait that has not ended is under way, and a step that had no items is not one that will not start', async () => {
    const { definition } = runDetail();
    api.getFlowRun.mockResolvedValue(runDetail({
      status: 'waiting', wakeAt: '2026-10-20T03:00:00.000Z', currentStepId: 'final',
      definition: { ...definition, steps: [definition.steps[1], { ...definition.steps[0], id: 'pause', tool: 'wait' }, definition.steps[2]] },
      // The server writes the row of a wait as completed when the wait begins.
      steps: [step({ id: 'w', stepId: 'pause', tool: 'wait' })],
    }));
    render(<FlowRunPage runId="run-1" />);
    await askToCancel(userEvent.setup());
    const part = async (name: string) => within(await screen.findByTestId(`flow-run-cancel-${name}`)).getAllByRole('listitem').map((li) => li.textContent);
    expect(await part('done')).toEqual(['each']);
    expect(await part('under-way')).toEqual(['pause']);
    expect(await part('not-started')).toEqual(['final']);
  });

  it('a step that starts while the question is open is under way in it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<FlowRunPage runId="run-1" />);
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await askToCancel(user);
      expect((await screen.findByTestId('flow-run-cancel-not-started')).textContent).toContain('final');
      api.getFlowRun.mockResolvedValue(runDetail({
        currentStepId: 'final',
        steps: [step({ id: 'a', stepId: 'list' }), step({ id: 'b', stepId: 'each', itemIndex: 0 }), step({ id: 'c', stepId: 'final', status: 'running', finishedAt: null })],
      }));
      await vi.advanceTimersByTimeAsync(3_500);
      await waitFor(() => expect(screen.getByTestId('flow-run-cancel-under-way').textContent).toContain('final'));
      expect(screen.getByTestId('flow-run-cancel-not-started').textContent).not.toContain('final');
      expect(api.cancelFlowRun).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a cancel that the running step has yet to notice is a request, until the run is cancelled', async () => {
    api.cancelFlowRun.mockResolvedValue({ status: 'running' });
    render(<FlowRunPage runId="run-1" />);
    await cancelRun();
    expect((await screen.findByTestId('flow-run-cancel-requested')).textContent).toContain('Cancellation requested');
    expect(screen.getByTestId('flow-run-status')).toHaveTextContent(/Running$/);
    const user = userEvent.setup();
    await user.click(screen.getByTestId('flow-run-more'));
    const button = await screen.findByTestId('flow-run-cancel');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button.textContent).toContain('Cancellation requested');
    await user.click(button);
    expect(screen.queryByTestId('flow-run-cancel-question')).toBeNull();
    api.getFlowRun.mockResolvedValue(runDetail({ status: 'cancelled', finishedAt: '2026-10-20T02:05:00.000Z' }));
    await waitFor(() => expect(screen.getByTestId('flow-run-status').textContent).toMatch(/Cancelled$/), { timeout: 5_000 });
    expect(screen.queryByTestId('flow-run-cancel-requested')).toBeNull();
  });

  it('the question of a long run scrolls in itself, so its buttons stay on a short screen', async () => {
    const { definition } = runDetail();
    api.getFlowRun.mockResolvedValue(runDetail({
      status: 'queued', currentStepId: null, steps: [],
      definition: { ...definition, steps: Array.from({ length: 20 }, (_, i) => ({ ...definition.steps[0], id: `step_${i + 1}` })) },
    }));
    render(<FlowRunPage runId="run-1" />);
    await askToCancel(userEvent.setup());
    const question = await screen.findByTestId('flow-run-cancel-question');
    expect(within(question).getAllByRole('listitem')).toHaveLength(20);
    // Measured in a browser at 390 x 600: without these the buttons were below the screen.
    expect(screen.getByRole('dialog')).toHaveClass('flex', 'flex-col', 'max-h-full');
    expect(question).toHaveClass('min-h-0', 'overflow-y-auto');
    expect(question).toHaveAttribute('tabindex', '0');
    expect(question.contains(screen.getByTestId('flow-run-cancel-confirm'))).toBe(false);
    expect(question.querySelector('ul')?.className).not.toContain('overflow');
  });

  it('a No to the question cancels nothing', async () => {
    render(<FlowRunPage runId="run-1" />);
    const user = userEvent.setup();
    await askToCancel(user);
    await screen.findByTestId('flow-run-cancel-question');
    await user.click(screen.getByRole('button', { name: 'Keep the run' }));
    expect(screen.queryByTestId('flow-run-cancel-question')).toBeNull();
    expect(api.cancelFlowRun).not.toHaveBeenCalled();
  });

  it('a cancel that fails keeps the question open, to try again', async () => {
    api.cancelFlowRun.mockRejectedValueOnce(new ActionError('boom', 500));
    render(<FlowRunPage runId="run-1" />);
    await cancelRun();
    await waitFor(() => expect(screen.getByTestId('flow-run-cancel-confirm')).toHaveAttribute('aria-disabled', 'false'));
    api.cancelFlowRun.mockResolvedValue({ status: 'cancelled' });
    await userEvent.setup().click(screen.getByTestId('flow-run-cancel-confirm'));
    expect(api.cancelFlowRun).toHaveBeenCalledTimes(2);
  });

  const failedRun = (over: Record<string, unknown> = {}) =>
    runDetail({ status: 'failed', errorCode: 'step_failed', finishedAt: '2026-10-20T02:05:00.000Z', ...over });

  it.each(['failed', 'cancelled', 'expired'])('a %s run is started again as a new run, through the question of Run now', async (status) => {
    api.getFlowRun.mockResolvedValue(failedRun({ status }));
    api.startFlowRun.mockResolvedValue({ runId: 'run-2' });
    render(<FlowRunPage runId="run-1" />);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('flow-run-again'));
    expect(screen.getByTestId('flow-run-again-hint').textContent).toContain('new run');
    expect(api.startFlowRun).not.toHaveBeenCalled();
    await screen.findByTestId('flow-run-dialog');
    await user.click(screen.getByTestId('flow-run-submit'));
    expect(api.startFlowRun).toHaveBeenCalledWith('f1', { inputs: {} });
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/flows/runs/run-2'));
  });

  const partnerFlow = () => flowAnswer({ orgId: null, ownerScope: 'partner' });
  const twoOrgs = [{ id: 'org-1', name: 'Acme Corp', status: 'active' }, { id: 'org-2', name: 'Beta', status: 'active' }];

  it('a flow of all organizations starts again in the organization of the old run, not the one in the header', async () => {
    orgs.value = { organizations: twoOrgs, currentOrgId: 'org-2', organizationsLoaded: true };
    api.getFlowRun.mockResolvedValue(failedRun());
    api.getFlow.mockResolvedValue(partnerFlow());
    api.startFlowRun.mockResolvedValue({ runId: 'run-2' });
    render(<FlowRunPage runId="run-1" />);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('flow-run-again'));
    expect(await screen.findByRole('combobox', { name: 'Organization' })).toHaveValue('org-1');
    expect(screen.queryByTestId('flow-run-org-unavailable')).toBeNull();
    await user.click(screen.getByTestId('flow-run-submit'));
    expect(api.startFlowRun).toHaveBeenCalledWith('f1', { orgId: 'org-1', inputs: {} });
  });

  it.each([
    ['suspended', [{ ...twoOrgs[0], status: 'suspended' }, twoOrgs[1]]],
    ['not in reach', [twoOrgs[1]]],
  ])('an organization that is %s is not replaced by another one: the person chooses', async (_name, organizations) => {
    orgs.value = { organizations, currentOrgId: 'org-2', organizationsLoaded: true };
    api.getFlowRun.mockResolvedValue(failedRun());
    api.getFlow.mockResolvedValue(partnerFlow());
    api.startFlowRun.mockResolvedValue({ runId: 'run-2' });
    render(<FlowRunPage runId="run-1" />);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('flow-run-again'));
    expect(await screen.findByRole('combobox', { name: 'Organization' })).toHaveValue('');
    expect(screen.getByTestId('flow-run-org-unavailable').textContent).toContain('not available');
    await user.click(screen.getByTestId('flow-run-submit'));
    expect(screen.getByTestId('flow-run-error-org')).toBeTruthy();
    expect(api.startFlowRun).not.toHaveBeenCalled();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Organization' }), 'org-2');
    await user.click(screen.getByTestId('flow-run-submit'));
    expect(api.startFlowRun).toHaveBeenCalledWith('f1', { orgId: 'org-2', inputs: {} });
  });

  it('Start, Escape while it is sent, and Start again make one run', async () => {
    let answer: (value: unknown) => void = () => {};
    api.startFlowRun.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    api.getFlowRun.mockResolvedValue(failedRun());
    render(<FlowRunPage runId="run-1" />);
    const user = userEvent.setup();
    const button = await screen.findByTestId('flow-run-again');
    await user.click(button);
    await user.click(await screen.findByTestId('flow-run-submit'));
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('flow-run-dialog')).toBeTruthy();
    expect(button).toBeDisabled();
    button.click();
    await user.click(screen.getByTestId('flow-run-submit'));
    expect(api.startFlowRun).toHaveBeenCalledTimes(1);
    answer({ runId: 'run-2' });
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/flows/runs/run-2'));
  });

  it.each([
    ['is not enabled', { status: 'disabled' }, 'not enabled'],
    ['starts only by its trigger', { definition: { version: 1, trigger: { type: 'schedule', cron: '0 9 * * *', timezone: 'UTC' }, inputs: [], steps: [] } }, 'does not run manually'],
  ])('a flow that %s offers no new run and says why', async (_name, over, reason) => {
    api.getFlowRun.mockResolvedValue(failedRun());
    api.getFlow.mockResolvedValue(flowAnswer(over));
    render(<FlowRunPage runId="run-1" />);
    expect((await screen.findByTestId('flow-run-again-refused')).textContent).toContain(reason);
    expect(screen.queryByTestId('flow-run-again')).toBeNull();
  });

  it('offers no new run without automations.write, nor for a run that is active or completed', async () => {
    perms.write = false;
    api.getFlowRun.mockResolvedValue(failedRun());
    const first = render(<FlowRunPage runId="run-1" />);
    await screen.findByTestId('flow-run-status');
    first.unmount();
    perms.write = true;
    for (const status of ['running', 'completed']) {
      api.getFlowRun.mockResolvedValue(runDetail({ status }));
      const { unmount } = render(<FlowRunPage runId="run-1" />);
      await screen.findByTestId('flow-run-status');
      unmount();
    }
    expect(api.getFlow).not.toHaveBeenCalled();
  });

  it('a flow that could not be read says so and is read again', async () => {
    api.getFlowRun.mockResolvedValue(failedRun());
    api.getFlow.mockRejectedValueOnce(new ActionError('boom', 500));
    render(<FlowRunPage runId="run-1" />);
    await userEvent.setup().click(await screen.findByTestId('flow-run-again-retry'));
    expect(await screen.findByTestId('flow-run-again')).toBeTruthy();
  });

  it('a link with a step in it opens that step, and a new read of the run does not close it', async () => {
    window.history.replaceState(null, '', '/flows/runs/run-1#step=row-i1');
    api.cancelFlowRun.mockResolvedValue({ status: 'cancelled' });
    api.getFlowRunStep.mockResolvedValue(step({ id: 'row-i1', renderedInput: {}, output: { count: 7 } }));
    render(<FlowRunPage runId="run-1" />);
    expect((await screen.findByTestId('flow-run-step-body-row-i1')).textContent).toContain('"count": 7');
    expect(screen.getByTestId('flow-run-step-toggle-row-i0')).toHaveAttribute('aria-expanded', 'false');
    await cancelRun();
    await waitFor(() => expect(api.getFlowRun).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('flow-run-step-toggle-row-i1')).toHaveAttribute('aria-expanded', 'true');
  });

  it('no Cancel for a terminal run', async () => {
    api.getFlowRun.mockResolvedValue(runDetail({ status: 'completed', finishedAt: '2026-10-20T02:05:00.000Z' }));
    render(<FlowRunPage runId="run-1" />);
    await screen.findByTestId('flow-run-status');
    // Cancel is the only entry of the menu: without it there is no menu.
    expect(screen.queryByTestId('flow-run-more')).toBeNull();
  });

  it('expanding a step fetches its body once', async () => {
    api.getFlowRunStep.mockResolvedValue(step({ id: 'row-list', renderedInput: { a: 1 }, output: { count: 7 }, outputTruncated: true }));
    render(<FlowRunPage runId="run-1" />);
    const toggle = await screen.findByTestId('flow-run-step-toggle-row-list');
    const user = userEvent.setup();
    await user.click(toggle);
    const body = await screen.findByTestId('flow-run-step-body-row-list');
    expect(body.textContent).toContain('"count": 7');
    expect(screen.getByTestId('flow-run-step-truncated-row-list')).toBeTruthy();
    await user.click(toggle); // collapse
    await user.click(toggle); // re-expand
    expect(api.getFlowRunStep).toHaveBeenCalledTimes(1);
    expect(api.getFlowRunStep).toHaveBeenCalledWith('run-1', 'row-list');
  });

  it('says details are not available (not "retention") when a reader\'s view is redacted', async () => {
    api.getFlowRun.mockResolvedValue(
      runDetail({ inputs: null, triggerPayload: null, bodiesPrunedAt: null, steps: [step({ id: 'row-list', stepId: 'list', bodiesPruned: true })] }),
    );
    render(<FlowRunPage runId="run-1" />);
    await userEvent.setup().click(await screen.findByTestId('flow-run-step-toggle-row-list'));
    const note = await screen.findByTestId('flow-run-step-pruned-row-list');
    expect(note.textContent).toBe("Step details aren't available with your access.");
    expect(note.textContent).not.toMatch(/retention/i);
    expect(api.getFlowRunStep).not.toHaveBeenCalled();
  });

  it('says retention removed the details when the run has bodiesPrunedAt', async () => {
    api.getFlowRun.mockResolvedValue(
      runDetail({ bodiesPrunedAt: '2026-10-21T00:00:00.000Z', steps: [step({ id: 'row-list', stepId: 'list', bodiesPruned: true })] }),
    );
    render(<FlowRunPage runId="run-1" />);
    await userEvent.setup().click(await screen.findByTestId('flow-run-step-toggle-row-list'));
    expect((await screen.findByTestId('flow-run-step-pruned-row-list')).textContent).toMatch(/retention/i);
  });

  it('hides Cancel without automations.write', async () => {
    perms.write = false;
    render(<FlowRunPage runId="run-1" />);
    await screen.findByTestId('flow-run-status');
    // Cancel is the only entry of the menu: without it there is no menu.
    expect(screen.queryByTestId('flow-run-more')).toBeNull();
  });

  it('a 409 already_terminal on cancel refetches the run', async () => {
    api.cancelFlowRun.mockRejectedValue(new ActionError('x', 409, undefined, { error: 'already_terminal' }));
    render(<FlowRunPage runId="run-1" />);
    await screen.findByTestId('flow-run-more');
    expect(api.getFlowRun).toHaveBeenCalledTimes(1);
    await cancelRun();
    await waitFor(() => expect(api.getFlowRun).toHaveBeenCalledTimes(2));
  });

  it('shows the not-found state when the run 404s', async () => {
    api.getFlowRun.mockRejectedValue(new ActionError('missing', 404));
    render(<FlowRunPage runId="run-1" />);
    expect(await screen.findByTestId('flow-run-not-found')).toBeTruthy();
    expect(screen.queryByTestId('flow-run-error')).toBeNull();
    expect(screen.queryByTestId('flow-run-error-action')).toBeNull();
    expect(screen.getByTestId('flow-run-not-found-home').getAttribute('href')).toBe('/flows');
  });

  it.each([
    ['a server fault', new ActionError('boom', 500)],
    ['a network error', new TypeError('Failed to fetch')],
  ])('%s says that the run could not be loaded, and Retry reads it again', async (_name, failure) => {
    const answer = api.getFlowRun.getMockImplementation()!;
    api.getFlowRun.mockRejectedValue(failure);
    render(<FlowRunPage runId="run-1" />);
    expect((await screen.findByTestId('flow-run-error')).textContent).toContain('Could not load this run.');
    expect(screen.queryByTestId('flow-run-not-found')).toBeNull();
    api.getFlowRun.mockImplementation(answer);
    await userEvent.setup().click(screen.getByTestId('flow-run-error-action'));
    expect(await screen.findByTestId('flow-run-status')).toBeTruthy();
    expect(screen.queryByTestId('flow-run-error')).toBeNull();
  });

  it('a run that is refused after it was shown goes from the screen', async () => {
    render(<FlowRunPage runId="run-1" />);
    await screen.findByTestId('flow-run-status');
    api.getFlowRun.mockRejectedValue(new ActionError('no', 403));
    api.cancelFlowRun.mockRejectedValue(new ActionError('x', 409, undefined, { error: 'already_terminal' }));
    await cancelRun();
    expect(await screen.findByTestId('flow-run-forbidden')).toBeTruthy();
    expect(screen.queryByTestId('flow-run-status')).toBeNull();
  });

  it('a refusal says that access is missing, without Retry', async () => {
    api.getFlowRun.mockRejectedValue(new ActionError('no', 403));
    render(<FlowRunPage runId="run-1" />);
    expect(await screen.findByTestId('flow-run-forbidden')).toBeTruthy();
    expect(screen.queryByTestId('flow-run-forbidden-retry')).toBeNull();
    expect(screen.queryByTestId('flow-run-error')).toBeNull();
  });

  describe('live reads', () => {
    beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
    afterEach(() => { vi.useRealTimers(); });

    it('reads the run each 3 seconds until it ends, and never after', async () => {
      render(<FlowRunPage runId="run-1" />);
      await screen.findByTestId('flow-run-status');
      expect(api.getFlowRun.mock.calls).toEqual([['run-1']]);
      api.getFlowRun.mockResolvedValue(runDetail({ status: 'completed', finishedAt: '2026-10-20T02:05:00.000Z' }));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(api.getFlowRun).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(screen.getByTestId('flow-run-status').textContent).toContain('Completed'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(api.getFlowRun).toHaveBeenCalledTimes(2);
    });

    it('three failed reads stop the updates: the run stays, with the time of its last read, and Retry goes on', async () => {
      render(<FlowRunPage runId="run-1" />);
      await screen.findByTestId('flow-run-status');
      api.getFlowRun.mockRejectedValue(new ActionError('boom', 500));
      await vi.advanceTimersByTimeAsync(9_000);
      const notice = await screen.findByTestId('flow-run-paused');
      expect(notice.textContent).toContain('Live updates paused.');
      expect(notice.textContent).toMatch(/Last updated .*\d/);
      expect(screen.getByTestId('flow-run-status').textContent).toContain('Running');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(api.getFlowRun).toHaveBeenCalledTimes(4);
      api.getFlowRun.mockResolvedValue(runDetail());
      await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByTestId('flow-run-retry'));
      await waitFor(() => expect(screen.queryByTestId('flow-run-paused')).toBeNull());
      expect(api.getFlowRun).toHaveBeenCalledTimes(5);
    });

    it.each([[404, 'flow-run-not-found'], [403, 'flow-run-forbidden']])(
      'a run refused with %i while the question is open stays away, and its question too, when the server then has a fault',
      async (status, state) => {
        render(<FlowRunPage runId="run-1" />);
        await askToCancel(userEvent.setup({ advanceTimers: vi.advanceTimersByTime }));
        await screen.findByTestId('flow-run-cancel-question');
        api.getFlowRun.mockRejectedValueOnce(new ActionError('no', status)).mockRejectedValue(new ActionError('boom', 500));
        await act(() => vi.advanceTimersByTimeAsync(3_000));
        expect(screen.getByTestId(state)).toBeTruthy();
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(screen.getByTestId(state)).toBeTruthy();
        expect(screen.queryByTestId('flow-run-page')).toBeNull();
        expect(screen.queryByTestId('flow-run-cancel-question')).toBeNull();
      },
    );

    it('reads a change of the state out, and says nothing when the run is first shown', async () => {
      render(<FlowRunPage runId="run-1" />);
      await screen.findByTestId('flow-run-status');
      expect(document.querySelector('[data-status-change]')).toBeEmptyDOMElement();
      api.getFlowRun.mockResolvedValue(runDetail({ status: 'completed', finishedAt: '2026-10-20T02:05:00.000Z' }));
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(document.querySelector('[data-status-change]')).toHaveTextContent(/^Completed$/);
    });
  });

  it('an organization that the lookup does not know is named by its id', async () => {
    orgs.value = { ...orgs.value, organizations: [] };
    render(<FlowRunPage runId="run-1" />);
    expect(await screen.findByTestId('flow-run-org')).toHaveTextContent('org-1');
    expect(screen.queryByTestId('flow-run-scope-line')).toBeNull();
  });

  describe('a person limited to certain sites', () => {
    const me = (siteRestricted: unknown, ok = true) =>
      vi.mocked(fetchWithAuth).mockResolvedValue({ ok, json: async () => ({ id: 'me', siteRestricted }) } as Response);
    const asked = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => url === '/users/me').length;
    beforeEach(() => {
      vi.mocked(fetchWithAuth).mockReset();
      runLogoutHooks(); // the limit is kept for the session
    });

    it('is offered no Cancel: the server refuses it', async () => {
      me(true);
      render(<FlowRunPage runId="run-1" />);
      await screen.findByTestId('flow-run-status');
      await waitFor(() => expect(screen.queryByTestId('flow-run-more')).toBeNull());
    });

    it('is offered no Start again either', async () => {
      me(true);
      api.getFlowRun.mockResolvedValue(runDetail({ status: 'failed' }));
      render(<FlowRunPage runId="run-1" />);
      await screen.findByTestId('flow-run-status');
      await act(() => new Promise((resolve) => { setTimeout(resolve, 50); }));
      expect(screen.queryByTestId('flow-run-again')).toBeNull();
    });

    it.each([['is not limited', false, true], ['cannot be asked about', undefined, false]])(
      'a person who %s keeps the actions', async (_who, limited, ok) => {
        me(limited, ok);
        render(<FlowRunPage runId="run-1" />);
        await waitFor(() => expect(asked()).toBe(1));
        await act(async () => {});
        expect(await screen.findByTestId('flow-run-more')).toBeTruthy();
      },
    );

    it('is asked about once, also when another run is opened', async () => {
      me(true);
      const first = render(<FlowRunPage runId="run-1" />);
      await waitFor(() => expect(asked()).toBe(1));
      first.unmount();
      render(<FlowRunPage runId="run-1" />);
      await screen.findByTestId('flow-run-status');
      expect(screen.queryByTestId('flow-run-more')).toBeNull();
      expect(asked()).toBe(1);
    });
  });

  it('an unreached step in an active run reads Pending', async () => {
    render(<FlowRunPage runId="run-1" />);
    expect((await screen.findByTestId('flow-run-step-final')).textContent).toContain('Pending');
  });
});
