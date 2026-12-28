import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../components/shared/Toast', () => ({ showToast: vi.fn() }));

import { showToast } from '../components/shared/Toast';
import { fetchWithAuth } from '../stores/auth';
import { approvalsPageHref, chatApprovalPolicyRefusal, decideChatPlan, decideChatToolExecution } from './chatToolApproval';

const fetchMock = vi.mocked(fetchWithAuth);
const REQ = '11111111-2222-4333-8444-555555555555';
const PATH = '/ai/sessions/s1/approve/e1';

const json = (payload: unknown, status: number): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('decideChatToolExecution', () => {
  it('posts the decision and reports it decided', async () => {
    fetchMock.mockResolvedValueOnce(json({ success: true, approved: true }, 200));

    await expect(decideChatToolExecution(PATH, true, 'fallback')).resolves.toEqual({ kind: 'decided' });
    expect(fetchMock).toHaveBeenCalledWith(PATH, { method: 'POST', body: JSON.stringify({ approved: true }) });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('returns a policy refusal for the card to show, without a toast', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'step_up_required', requiredLevel: 2, approvalRequestId: REQ }, 403));

    await expect(decideChatToolExecution(PATH, true, 'fallback')).resolves.toEqual({
      kind: 'policy_refused',
      refusal: { approvalRequestId: REQ, code: 'step_up_required' },
    });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('toasts a server fault instead of sending the person to Approvals', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'decide_failed', retryable: true, approvalRequestId: REQ }, 500));

    await expect(decideChatToolExecution(PATH, true, 'fallback')).resolves.toEqual({ kind: 'failed' });
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('leaves a 401 to the sign-in handling: no toast, no policy refusal', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Unauthorized' }, 401));

    await expect(decideChatToolExecution(PATH, true, 'fallback')).resolves.toEqual({ kind: 'failed' });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('returns an already-decided outcome without a toast (#9431)', async () => {
    fetchMock.mockResolvedValueOnce(json({ code: 'approval_already_decided', outcome: 'expired' }, 409));

    await expect(decideChatToolExecution(PATH, true, 'fallback')).resolves.toEqual({ kind: 'already_decided', outcome: 'expired' });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('toasts any other failure once', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Execution not found or already processed' }, 404));

    await expect(decideChatToolExecution(PATH, true, 'fallback')).resolves.toEqual({ kind: 'failed' });
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('toasts a network failure once', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await expect(decideChatToolExecution(PATH, false, 'fallback')).resolves.toEqual({ kind: 'failed' });
    expect(showToast).toHaveBeenCalledTimes(1);
  });
});

describe('chatApprovalPolicyRefusal', () => {
  it('needs an error status and a well-formed approval request id', () => {
    expect(chatApprovalPolicyRefusal(200, { approvalRequestId: REQ })).toBeNull();
    expect(chatApprovalPolicyRefusal(403, { error: 'step_up_required' })).toBeNull();
    expect(chatApprovalPolicyRefusal(403, { error: 'x', approvalRequestId: '../../evil' })).toBeNull();
    expect(chatApprovalPolicyRefusal(403, { error: 'human_decision_required', approvalRequestId: REQ })).toBeNull();
    expect(chatApprovalPolicyRefusal(503, { error: 'step_up_required', approvalRequestId: REQ })).toBeNull();
    expect(chatApprovalPolicyRefusal(403, { error: 'step_up_required', approvalRequestId: REQ })).toEqual({ approvalRequestId: REQ, code: 'step_up_required' });
    expect(chatApprovalPolicyRefusal(403, { error: 'MFA required', code: 'MFA_REQUIRED', approvalRequestId: REQ })).toEqual({ approvalRequestId: REQ, code: 'MFA_REQUIRED' });
  });
});

describe('decideChatPlan', () => {
  const PLAN_PATH = '/ai/sessions/s1/approve-plan';

  it('posts the decision and reports it decided', async () => {
    fetchMock.mockResolvedValueOnce(json({ success: true, approved: true }, 200));

    await expect(decideChatPlan(PLAN_PATH, true, 'fallback')).resolves.toEqual({ kind: 'decided' });
    expect(fetchMock).toHaveBeenCalledWith(PLAN_PATH, { method: 'POST', body: JSON.stringify({ approved: true }) });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('returns a policy refusal for the card to show, without a toast', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'step_up_required', requiredLevel: 2, approvalRequestId: REQ }, 403));

    await expect(decideChatPlan(PLAN_PATH, true, 'fallback')).resolves.toEqual({
      kind: 'policy_refused',
      refusal: { approvalRequestId: REQ, code: 'step_up_required' },
    });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('toasts any other failure once', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'The plan approval is no longer pending' }, 409));

    await expect(decideChatPlan(PLAN_PATH, true, 'fallback')).resolves.toEqual({ kind: 'failed' });
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('toasts a transport failure once', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('network down'));

    await expect(decideChatPlan(PLAN_PATH, false, 'fallback')).resolves.toEqual({ kind: 'failed' });
    expect(showToast).toHaveBeenCalledTimes(1);
  });
});

describe('approvalsPageHref', () => {
  it('links to the request on the Approvals page', () => {
    expect(approvalsPageHref(REQ)).toBe(`/approvals#approval-${REQ}`);
  });
});
