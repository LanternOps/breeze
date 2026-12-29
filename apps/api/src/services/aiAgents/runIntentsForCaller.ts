/**
 * Run-detail intents (`GET /ai/agents/runs/:runId` and the ticket work run
 * read), read under the CALLER's request context.
 *
 * The run's intents are read by `requesting_agent_run_id`, not
 * `run.intent_ids` (that column lists only PENDING intents; a decided or
 * expired one drops out). Two org predicates: the run's own org pins the read,
 * the caller's condition stays as defence-in-depth beside RLS.
 *
 * The run card decides a pending step inline, so each intent carries the
 * caller's OWN pending, unexpired approval row: its id (the decide endpoint's
 * handle), the card's label and the impact text the Approvals inbox shows for
 * that row. The join is on the caller's user id, so another approver's row is
 * never exposed (RLS on approval_requests is user-scoped too); a caller with
 * no row gets nulls.
 *
 * A joined row is returned only while the caller can still decide it: the
 * live-authorization rule every approvals read applies
 * (`isIntentRowLiveAuthorized`, `services/approvals/liveAuthorization.ts`),
 * run against the intent as it is now. A row that fails the rule, or whose
 * check fails, reads as no row: the three fields are null and the intent is
 * still listed. Only intents with a joined row are checked, one after another,
 * each in its own transaction so a failed check does not end the read. The
 * decide route re-checks everything.
 */
import { and, eq, gt, type SQL } from 'drizzle-orm';
import { db, withDbTransactionIfHeld } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { approvalRequests } from '../../db/schema/approvals';
import {
  isIntentRowLiveAuthorized,
  makeAgentDecideAuthorizer,
  makeOrgDecideAuthorizer,
} from '../approvals/liveAuthorization';
import type { RunTraceIntentRowInput } from './runTrace';

/** The intent columns the live-authorization rule reads (`LiveAuthzIntent`). */
const LIVE_AUTHZ_COLUMNS = {
  id: actionIntents.id,
  status: actionIntents.status,
  approvalScope: actionIntents.approvalScope,
  orgId: actionIntents.orgId,
  requestedByUserId: actionIntents.requestedByUserId,
  requestingAgentRunId: actionIntents.requestingAgentRunId,
  requestingFlowRunId: actionIntents.requestingFlowRunId,
  toolSourceToolId: actionIntents.toolSourceToolId,
  actionName: actionIntents.actionName,
  arguments: actionIntents.arguments,
  scopeKind: actionIntents.scopeKind,
  scopeDeviceId: actionIntents.scopeDeviceId,
  scopeTicketId: actionIntents.scopeTicketId,
};

export async function selectRunIntentsForCaller(args: {
  runId: string;
  runOrgId: string;
  userId: string;
  /** The caller's org condition (auth.orgCondition); undefined = none. */
  orgCondition: SQL | undefined;
  now?: Date;
}): Promise<RunTraceIntentRowInput[]> {
  const rows = await db
    .select({
      id: actionIntents.id,
      status: actionIntents.status,
      actionName: actionIntents.actionName,
      approvalScope: actionIntents.approvalScope,
      decidedVia: actionIntents.decidedVia,
      approvalRequestId: approvalRequests.id,
      actionLabel: approvalRequests.actionLabel,
      riskSummary: approvalRequests.riskSummary,
    })
    .from(actionIntents)
    .leftJoin(approvalRequests, and(
      eq(approvalRequests.intentId, actionIntents.id),
      eq(approvalRequests.userId, args.userId),
      eq(approvalRequests.status, 'pending'),
      gt(approvalRequests.expiresAt, args.now ?? new Date()),
    ))
    .where(and(
      eq(actionIntents.requestingAgentRunId, args.runId),
      eq(actionIntents.orgId, args.runOrgId),
      args.orgCondition,
    ));
  // One row per intent even if the join ever matched twice (first wins).
  const seen = new Set<string>();
  const intents = rows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });

  const orgDecideAuthorizer = makeOrgDecideAuthorizer(args.userId);
  const agentDecideAuthorizer = makeAgentDecideAuthorizer(args.userId);
  const result: RunTraceIntentRowInput[] = [];
  for (const row of intents) {
    if (!row.approvalRequestId) {
      result.push(row);
      continue;
    }
    let decidable = false;
    try {
      decidable = await withDbTransactionIfHeld(async () => {
        const [intent] = await db.select(LIVE_AUTHZ_COLUMNS).from(actionIntents)
          .where(eq(actionIntents.id, row.id)).limit(1);
        return isIntentRowLiveAuthorized(intent ?? null, args.userId, orgDecideAuthorizer, agentDecideAuthorizer);
      });
    } catch (error) {
      console.error('[runIntentsForCaller] could not check whether the caller can decide a pending step; its approval is not returned', {
        intentId: row.id, error,
      });
    }
    result.push(decidable ? row : { ...row, approvalRequestId: null, actionLabel: null, riskSummary: null });
  }
  return result;
}
