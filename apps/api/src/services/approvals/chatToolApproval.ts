/**
 * The decision behind the chat approve routes
 * (`POST /ai/sessions/:id/approve/:executionId` and the script-builder twin).
 *
 * Rule: approving a tool execution from chat meets the same approval-security
 * policy as approving it on the Approvals page. The Tier 2 per-step chat flow
 * writes the execution row and a linked `approval_requests` row for the same
 * pending action, so an approve here is decided by the decide core
 * (`decideApprovalRequest`) on that linked row: the core evaluates the policy
 * (the session partner's and the row org's partner's, stricter wins), records
 * the achieved assurance, and mirrors the decision onto the execution. There
 * is no second place that evaluates the policy.
 *
 * A deny needs no factor and no policy (a technician must always be able to
 * refuse), so it keeps the direct write in `rejectChatToolExecution`, which
 * also works for an execution with no linked request.
 */
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db';
import { aiToolExecutions, approvalRequests } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import {
  CHAT_DECISION_REASON,
  loadSelfDecidableExecution,
  rejectChatToolExecution,
} from '../aiAgent';

export type ChatToolDecision =
  /** Decided as asked. */
  | { outcome: 'decided' }
  /**
   * Not decidable from this route: missing, another session's, another user's,
   * intent-backed, or no longer pending. The route answers with its existing
   * responses (pending via Approvals, already decided, or a generic 404).
   */
  | { outcome: 'not_decidable' }
  /**
   * The approve was refused and nothing was decided. `httpStatus` and `body`
   * are the decide core's own answer (the same status and error code
   * `POST /approvals/:id/approve` gives for the same request), plus the
   * `approvalRequestId` the client links to on the Approvals page.
   */
  | { outcome: 'refused'; httpStatus: number; body: Record<string, unknown> };

/** Refusal for an execution that has no approval request to decide. */
export const APPROVAL_REQUEST_MISSING_BODY = Object.freeze({
  error: 'This action cannot be approved here.',
  code: 'approval_request_missing',
});

export async function decideChatToolExecution(input: {
  executionId: string;
  approved: boolean;
  auth: AuthContext;
  /** The session named in the route: the execution must belong to it. */
  sessionId: string;
}): Promise<ChatToolDecision> {
  const { executionId, approved, auth, sessionId } = input;

  if (!approved) {
    return (await rejectChatToolExecution(executionId, auth, sessionId))
      ? { outcome: 'decided' }
      : { outcome: 'not_decidable' };
  }

  // The same pre-checks the deny runs: pending, not intent-backed, this
  // session's, and the caller owns the session.
  const execution = await loadSelfDecidableExecution(executionId, auth, sessionId);
  if (!execution) return { outcome: 'not_decidable' };

  // The linked approval request is the caller's own row (the chat flow writes
  // it for the session owner). Newest first, in case a retry wrote two.
  const linked = await db
    .select({ id: approvalRequests.id, status: approvalRequests.status })
    .from(approvalRequests)
    .where(and(eq(approvalRequests.executionId, executionId), eq(approvalRequests.userId, auth.user.id)))
    .orderBy(desc(approvalRequests.createdAt));
  const pending = linked.find((row) => row.status === 'pending');
  if (!pending) {
    // A request that exists but is no longer pending was decided or expired
    // elsewhere; the route explains that from the execution's own state.
    // With no request at all the approve cannot be checked against the
    // policy, so it is refused rather than decided without it.
    return linked.length > 0
      ? { outcome: 'not_decidable' }
      : { outcome: 'refused', httpStatus: 409, body: { ...APPROVAL_REQUEST_MISSING_BODY } };
  }

  // Loaded on first approve: the decide core's import graph is large, and the
  // route modules that import this file load on every request path.
  const { decideApprovalRequest } = await import('./decideApprovalRequest');
  const result = await decideApprovalRequest({
    auth,
    id: pending.id,
    status: 'approved',
    reason: CHAT_DECISION_REASON,
  });

  if (result.httpStatus === 200) {
    // The core reports success once the request is approved; it mirrors onto
    // the execution only while the execution is still pending. Report the
    // execution's own outcome, so a card is never told "approved" for a call
    // that a timeout or a stop closed first.
    const [after] = await db
      .select({ status: aiToolExecutions.status })
      .from(aiToolExecutions)
      .where(eq(aiToolExecutions.id, executionId))
      .limit(1);
    // The agent may already have moved an approved call on to running.
    return after && APPROVED_EXECUTION_STATUSES.has(after.status)
      ? { outcome: 'decided' }
      : { outcome: 'not_decidable' };
  }

  // Already decided, expired or gone between the read above and the decide.
  if (result.httpStatus === 404 || result.httpStatus === 409 || result.httpStatus === 410) {
    return { outcome: 'not_decidable' };
  }

  // The token is in `error` (e.g. `step_up_required`) or, for the session-MFA
  // body, in `code` (`MFA_REQUIRED`).
  const code = [result.body.error, result.body.code]
    .find((token): token is string => typeof token === 'string' && POLICY_REFUSAL_CODES.has(token));
  if (code) {
    // A policy refusal: the request is still pending and can be finished on
    // the Approvals page, which can collect the verification the policy asks
    // for. Same error code as the Approvals page; never a 401, because the
    // chat clients read a 401 as an expired session.
    return {
      outcome: 'refused',
      httpStatus: result.httpStatus === 401 ? 403 : result.httpStatus,
      body: { ...result.body, approvalRequestId: pending.id },
    };
  }

  // A failed decide transaction (5xx) or a failed policy read (the core's 401
  // `assertion_failed`; chat sends no proof that could fail) is a server
  // fault, not something to finish elsewhere: the core's own code, as a
  // retryable server error. Any other refusal (e.g. 403
  // `human_decision_required`) is returned as the core gave it.
  if (result.httpStatus >= 500 || result.httpStatus === 401) {
    return {
      outcome: 'refused',
      httpStatus: result.httpStatus >= 500 ? result.httpStatus : 503,
      body: { ...result.body, retryable: true },
    };
  }
  return { outcome: 'refused', httpStatus: result.httpStatus, body: result.body };
}

/** Execution states that mean the approve took effect. */
const APPROVED_EXECUTION_STATUSES: ReadonlySet<string> = new Set(['approved', 'executing', 'completed', 'failed']);

/**
 * Decide-core refusals of an approve that the approval-security policy makes
 * and that the Approvals page can satisfy (a registered approver device, a
 * fresh second factor, a re-authentication).
 */
const POLICY_REFUSAL_CODES: ReadonlySet<string> = new Set(['step_up_required', 'reauth_required', 'MFA_REQUIRED']);
