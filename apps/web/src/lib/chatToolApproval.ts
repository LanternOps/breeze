import type { AiApprovalOutcome } from '@breeze/shared';
import { showToast } from '../components/shared/Toast';
import { fetchWithAuth } from '../stores/auth';
import { alreadyDecidedOutcome } from '../stores/processStreamEvent';
import { announcingDecision } from './approvalsChanged';
import { ActionError, runAction } from './runAction';

/**
 * The approval-security policy refused an approve from chat. The request is
 * still pending; the person can finish it on the Approvals page, where the
 * stronger verification the policy asks for is available.
 */
export interface ChatApprovalPolicyRefusal {
  /** The pending approval request to open on the Approvals page. */
  approvalRequestId: string;
  /** The decide core's error token (e.g. `step_up_required`). */
  code: string;
}

export type ChatToolDecisionResult =
  | { kind: 'decided' }
  /** #9431: decided elsewhere first; the card shows that outcome. */
  | { kind: 'already_decided'; outcome: AiApprovalOutcome }
  | { kind: 'policy_refused'; refusal: ChatApprovalPolicyRefusal }
  /** Any other failure. Already shown as a toast (or handled by the sign-in redirect). */
  | { kind: 'failed' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The approval-policy refusals the Approvals page can satisfy. */
const POLICY_REFUSAL_CODES: ReadonlySet<string> = new Set(['step_up_required', 'reauth_required', 'MFA_REQUIRED']);

/** The Approvals page entry for one approval request. */
export function approvalsPageHref(approvalRequestId: string): string {
  return `/approvals#approval-${encodeURIComponent(approvalRequestId)}`;
}

/**
 * A refused approve the person can finish on the Approvals page: a 4xx
 * approval-policy refusal that names the pending approval request. Null for
 * anything else, including a server fault, which is not something to finish
 * elsewhere.
 */
export function chatApprovalPolicyRefusal(status: number, body: unknown): ChatApprovalPolicyRefusal | null {
  if (status < 400 || status >= 500 || !body || typeof body !== 'object') return null;
  const { approvalRequestId, code, error } = body as Record<string, unknown>;
  if (typeof approvalRequestId !== 'string' || !UUID_RE.test(approvalRequestId)) return null;
  // `error` carries the token (e.g. `step_up_required`); the session-MFA body carries it in `code`.
  const token = [error, code].find((t): t is string => typeof t === 'string' && POLICY_REFUSAL_CODES.has(t));
  if (!token) return null;
  return { approvalRequestId, code: token };
}

/**
 * Approve or deny a pending tool execution from a chat card
 * (`POST .../sessions/:id/approve/:executionId`). Goes through `runAction`:
 * an unexpected failure is toasted once; an already-decided card and a policy
 * refusal are returned for the card to show instead, with no toast.
 */
export async function decideChatToolExecution(
  path: string,
  approved: boolean,
  errorFallback: string,
): Promise<ChatToolDecisionResult> {
  const expected = (status: number, body: unknown) =>
    alreadyDecidedOutcome(status, body) !== null || chatApprovalPolicyRefusal(status, body) !== null;
  try {
    await announcingDecision(runAction({
      request: () => fetchWithAuth(path, { method: 'POST', body: JSON.stringify({ approved }) }),
      errorFallback,
      // The chat routes never answer a policy refusal with a 401, so a 401 is
      // an expired session and keeps runAction's sign-in handling.
      suppressErrorToast: (status, _code, body) => expected(status, body),
    }));
    return { kind: 'decided' };
  } catch (err) {
    if (err instanceof ActionError) {
      const outcome = alreadyDecidedOutcome(err.status, err.body);
      if (outcome) return { kind: 'already_decided', outcome };
      const refusal = chatApprovalPolicyRefusal(err.status, err.body);
      if (refusal) return { kind: 'policy_refused', refusal };
      return { kind: 'failed' };
    }
    console.error('[AI] Approval failed:', err);
    showToast({ type: 'error', message: errorFallback });
    return { kind: 'failed' };
  }
}

export type ChatPlanDecisionResult =
  | { kind: 'decided' }
  | { kind: 'policy_refused'; refusal: ChatApprovalPolicyRefusal }
  /** Any other failure. Already shown as a toast (or handled by the sign-in redirect). */
  | { kind: 'failed' };

/**
 * Approve or reject an action plan from its chat card
 * (`POST .../sessions/:id/approve-plan`). Goes through `runAction`: an
 * unexpected failure is toasted once; a policy refusal is returned for the
 * card to show instead, with no toast.
 */
export async function decideChatPlan(
  path: string,
  approved: boolean,
  errorFallback: string,
): Promise<ChatPlanDecisionResult> {
  try {
    await announcingDecision(runAction({
      request: () => fetchWithAuth(path, { method: 'POST', body: JSON.stringify({ approved }) }),
      errorFallback,
      // The plan route never answers a policy refusal with a 401, so a 401 is
      // an expired session and keeps runAction's sign-in handling.
      suppressErrorToast: (status, _code, body) => chatApprovalPolicyRefusal(status, body) !== null,
    }));
    return { kind: 'decided' };
  } catch (err) {
    if (err instanceof ActionError) {
      const refusal = chatApprovalPolicyRefusal(err.status, err.body);
      return refusal ? { kind: 'policy_refused', refusal } : { kind: 'failed' };
    }
    console.error('[AI] Plan approval failed:', err);
    showToast({ type: 'error', message: errorFallback });
    return { kind: 'failed' };
  }
}
