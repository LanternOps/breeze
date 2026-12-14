/**
 * Wisp autonomy ladder W03b (#12956; plan D11; wave map C8): when a Wisp
 * surface (the concern card, the activity history) may still direct a person
 * to review a proposal. Both read the same two SQL terms over `action_intents`
 * so they can never disagree, and both use DATABASE time (`clock_timestamp()`),
 * never the API clock.
 *
 *  - `effectiveIntentStatusSql`: a `pending_approval` intent past its
 *    decide-by deadline (`COALESCE(approval_expires_at, expires_at)`, the
 *    expiry reaper's own term) reads as `expired`, the status the reaper is
 *    about to write. Between the deadline and the reaper nothing offers an
 *    approval nobody can decide any more.
 *  - `intentReviewOpenSql`: the intent is pending and inside that deadline,
 *    AND some person's approval request for it is live
 *    (`liveApprovalRequestSql`: `pending` and unexpired). The concern card
 *    reads the request term with its labels, after the intent read, so the
 *    intent read never waits on `approval_requests`.
 *    A pending intent with no live request (none fanned out, or every request
 *    expired by a policy decision) offers no review.
 */
import { sql } from 'drizzle-orm';
import { actionIntents } from '../../db/schema/actionIntents';
import { approvalRequests } from '../../db/schema/approvals';

const DECIDE_BY = sql`COALESCE(${actionIntents.approvalExpiresAt}, ${actionIntents.expiresAt})`;

export const effectiveIntentStatusSql = sql<string>`(CASE
  WHEN ${actionIntents.status} = 'pending_approval' AND ${DECIDE_BY} <= clock_timestamp()
  THEN 'expired' ELSE ${actionIntents.status} END)`;

/** An `approval_requests` row a person can still decide: pending and unexpired. */
export const liveApprovalRequestSql = sql<boolean>`(
  ${approvalRequests.status} = 'pending' AND ${approvalRequests.expiresAt} > clock_timestamp())`;

export const intentReviewOpenSql = sql<boolean>`(
  ${actionIntents.status} = 'pending_approval'
  AND ${DECIDE_BY} > clock_timestamp()
  AND EXISTS (
    SELECT 1 FROM ${approvalRequests}
     WHERE ${approvalRequests.intentId} = ${actionIntents.id}
       AND ${liveApprovalRequestSql}))`;
