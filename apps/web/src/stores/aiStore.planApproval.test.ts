/**
 * Approving an action plan applies the organization's approval policy. When
 * the policy refuses the approve, the plan card stays pending and links to
 * the plan's approval request on the Approvals page, with no toast.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('./orgStore', () => ({ useOrgStore: { getState: () => ({ currentOrgId: null }) } }));
vi.mock('../components/shared/Toast', () => ({ showToast: vi.fn() }));

import { showToast } from '../components/shared/Toast';
import { fetchWithAuth } from './auth';
import { useAiStore } from './aiStore';
import { useWorkspaceStore } from './workspaceStore';

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const REQ = '11111111-2222-4333-8444-555555555555';

const jsonResponse = (payload: unknown, status: number): Response =>
  ({ ok: status >= 200 && status < 300, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const plan = () => ({
  planId: 'plan-1',
  steps: [{ toolName: 'manage_alerts', input: { action: 'acknowledge' }, reasoning: 'r', status: 'pending' as const }],
});

describe('aiStore plan approval', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAiStore.setState({
      sessionId: 'session-1',
      messages: [],
      isStreaming: false,
      error: null,
      pendingPlan: plan(),
      activePlan: null,
    });
  });

  it('an approve the approval policy refuses keeps the plan pending and links it to Approvals, with no toast', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ error: 'step_up_required', requiredLevel: 2, approvalRequestId: REQ }, 403));

    await useAiStore.getState().approvePlan(true);

    const state = useAiStore.getState();
    expect(state.pendingPlan).toMatchObject({
      planId: 'plan-1',
      policyRefusal: { approvalRequestId: REQ, code: 'step_up_required' },
    });
    expect(state.activePlan).toBeNull();
    expect(state.error).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('an approved plan becomes the active plan', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ success: true, approved: true }, 200));

    await useAiStore.getState().approvePlan(true);

    expect(useAiStore.getState().pendingPlan).toBeNull();
    expect(useAiStore.getState().activePlan).toMatchObject({ planId: 'plan-1', status: 'executing' });
  });

  it('any other refusal is toasted once and leaves the plan card up', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ error: 'The plan approval is no longer pending' }, 409));

    await useAiStore.getState().approvePlan(true);

    expect(showToast).toHaveBeenCalledTimes(1);
    expect(useAiStore.getState().pendingPlan).toMatchObject({ planId: 'plan-1' });
    expect(useAiStore.getState().pendingPlan?.policyRefusal).toBeUndefined();
  });
});

describe('workspaceStore plan approval', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkspaceStore.setState({
      tabs: [{
        id: 'tab-1',
        sessionId: 'session-1',
        messages: [],
        pendingPlan: plan(),
        activePlan: null,
        hasApprovalPending: true,
        error: null,
      } as never],
    } as never);
  });

  it('an approve the approval policy refuses keeps the plan pending and links it to Approvals, with no toast', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ error: 'step_up_required', requiredLevel: 2, approvalRequestId: REQ }, 403));

    await useWorkspaceStore.getState().approvePlan('tab-1', true);

    const tab = useWorkspaceStore.getState().tabs.find((t) => t.id === 'tab-1')!;
    expect(tab.pendingPlan).toMatchObject({ planId: 'plan-1', policyRefusal: { approvalRequestId: REQ, code: 'step_up_required' } });
    expect(tab.activePlan).toBeNull();
    expect(tab.error ?? null).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });
});
