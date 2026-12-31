/**
 * Disabling a flow (Tool Catalog W04, #5219), kept apart from versions.ts so
 * that a caller which only turns a flow off (services/automationDelete.ts, and
 * through it the assistant's fleet tools) does not load the validator, the tool
 * registry and the publishing path. Writes run in the CALLER's DB context, as
 * in versions.ts, which re-exports what its own callers use from here.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { FlowStatus } from '@breeze/shared';
import { db } from '../../db';
import { sqlTimestamptz } from '../../db/sqlValues';
import { actionIntents, flowRuns, flows, type FlowRow } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { publishIntentTerminalOutbox } from '../aiOperator/taskOutbox';
import { requestLikeFromSnapshot, writeAuditEvent, type AuditEventInput } from '../auditEvents';
import { canManagePartnerWidePolicies } from '../partnerWideAccess';
import { captureException } from '../sentry';
import { canMutateOrgWideGovernance } from '../siteCeilingAccess';

/** Options of `disableFlow`. */
export interface DisableFlowOptions {
  /**
   * Leave the runs that are working at this moment alone: they are not asked
   * to stop, and go on to their next pause (a wait, an approval, the end).
   * There they end `flow_disabled`, as every run of a disabled flow does. For
   * the delete of the Job the flow was moved from (services/automationDelete.ts).
   */
  letWorkingRunsFinish?: boolean;
  /** Extra `flow.disable` audit details (the bulk route's `batchId`, #7947). The service's own keys win. */
  auditDetails?: Record<string, unknown>;
  /** As `EnableFlowOptions.onAudit` (versions.ts), for the `flow.disable` event. */
  onAudit?: (event: AuditEventInput) => void;
}

export type DisableFlowResult =
  | { ok: true; cancelledRuns: number }
  | { ok: false; error: 'flow_not_found' | 'not_enabled' | 'partner_wide_forbidden' | 'delegation_scope_restricted' };

/** The statuses of a flow that may start runs, or may again once its pause is lifted. */
export const LIVE_FLOW_STATUSES: readonly FlowStatus[] = ['enabled', 'paused'];

/** The audit of a change to a flow's own state; never fails the change. */
export function auditFlowState(
  action: 'flow.enable' | 'flow.disable' | 'flow.pause' | 'flow.archive' | 'flow.unarchive',
  row: Pick<FlowRow, 'id' | 'name' | 'orgId' | 'partnerId'>,
  actor: { id: string; email: string } | null,
  details: Record<string, unknown>,
  onAudit?: (event: AuditEventInput) => void,
): void {
  try {
    const event: AuditEventInput = {
      orgId: row.orgId,
      ...(row.orgId ? {} : { partnerId: row.partnerId }),
      ...(actor ? { actorId: actor.id, actorEmail: actor.email } : { actorType: 'system' as const }),
      action,
      resourceType: 'flow',
      resourceId: row.id,
      resourceName: row.name,
      result: 'success',
      details,
    };
    if (onAudit) onAudit(event);
    else writeAuditEvent(requestLikeFromSnapshot({}), event);
  } catch (err) {
    console.error('[flows] audit write failed', err);
    captureException(err, undefined,
      { ...(row.orgId ? { org_id: row.orgId } : {}), flow_id: row.id, flow_site: 'flows.audit' },
      { fingerprint: ['flow', 'flows.audit'] });
  }
}

/** Same answer for "absent" and "an org token looking at a partner-wide row it can read but never write". */
export function partnerWideReach(row: FlowRow, auth: AuthContext): 'ok' | 'not_found' | 'forbidden' {
  if (row.orgId) return 'ok';
  if (auth.scope !== 'partner' && auth.scope !== 'system') return 'not_found';
  return canManagePartnerWidePolicies(auth) ? 'ok' : 'forbidden';
}

// ── disable ────────────────────────────────────────────────────────────────

/**
 * Stop the flow and its runs. Queued and waiting runs end `cancelled`
 * (`flow_disabled`) now; awaiting-approval runs get `cancel_requested_at`
 * and then their open intents are cancelled the way `cancelActionIntent`
 * cancels one (CAS `pending_approval|approved → cancelled` plus the
 * `intent_cancelled` outbox row, whose consumer wakes the run); running runs
 * get `cancel_requested_at` and stop at their next checkpoint, unless the
 * caller lets them finish (`letWorkingRunsFinish`). One transaction, the
 * caller's. A flow works across its whole organization, so a caller limited to
 * sites or devices is refused, as at enable.
 */
export async function disableFlow(auth: AuthContext, flowId: string, opts: DisableFlowOptions = {}): Promise<DisableFlowResult> {
  const [row] = await db.select().from(flows).where(eq(flows.id, flowId)).limit(1);
  if (!row) return { ok: false, error: 'flow_not_found' };
  const reach = partnerWideReach(row, auth);
  if (reach === 'not_found') return { ok: false, error: 'flow_not_found' };
  if (!LIVE_FLOW_STATUSES.includes(row.status)) return { ok: false, error: 'not_enabled' };
  if (reach === 'forbidden') return { ok: false, error: 'partner_wide_forbidden' };
  if (!canMutateOrgWideGovernance(auth)) return { ok: false, error: 'delegation_scope_restricted' };

  const now = new Date();
  const [flipped] = await db
    .update(flows)
    .set({ status: 'disabled', enabledPublicationSeq: null, pausedReason: null, updatedAt: now })
    .where(and(eq(flows.id, flowId), inArray(flows.status, [...LIVE_FLOW_STATUSES])))
    .returning({ id: flows.id });
  if (!flipped) return { ok: false, error: 'not_enabled' };

  const cancelled = await db
    .update(flowRuns)
    .set({
      status: 'cancelled',
      errorCode: 'flow_disabled',
      error: 'The flow was disabled.',
      finishedAt: now,
      wakeAt: null,
      leaseToken: null,
      leaseExpiresAt: null,
      cancelRequestedAt: now,
      updatedAt: now,
    })
    .where(and(eq(flowRuns.flowId, flowId), inArray(flowRuns.status, ['queued', 'waiting'])))
    .returning({ id: flowRuns.id });

  // cancel_requested_at FIRST, so the wake that the intent cancel triggers
  // finds the run already marked and ends it cancelled.
  const parked = await db
    .update(flowRuns)
    .set({ cancelRequestedAt: sql`COALESCE(${flowRuns.cancelRequestedAt}, ${sqlTimestamptz(now)})`, updatedAt: now })
    .where(and(eq(flowRuns.flowId, flowId), eq(flowRuns.status, 'awaiting_approval')))
    .returning({ id: flowRuns.id });

  const cancelledIntents = await cancelOpenFlowRunIntents(parked.map((r) => r.id));

  const running = opts.letWorkingRunsFinish ? [] : await db
    .update(flowRuns)
    .set({ cancelRequestedAt: sql`COALESCE(${flowRuns.cancelRequestedAt}, ${sqlTimestamptz(now)})`, updatedAt: now })
    .where(and(eq(flowRuns.flowId, flowId), eq(flowRuns.status, 'running')))
    .returning({ id: flowRuns.id });

  auditFlowState('flow.disable', row, auth.user, {
    ...opts.auditDetails,
    previousStatus: row.status,
    publicationSeq: row.enabledPublicationSeq,
    cancelledRuns: cancelled.length,
    cancelRequestedRuns: parked.length + running.length,
    cancelledIntents,
  }, opts.onAudit);
  return { ok: true, cancelledRuns: cancelled.length };
}

// ── parked-run intent cancellation ─────────────────────────────────────────

/**
 * Cancel the open intents of parked runs the way `cancelActionIntent` cancels
 * one: CAS `pending_approval | approved → cancelled` plus the
 * `intent_cancelled` terminal outbox row, whose consumer wakes the run. The
 * caller sets `cancel_requested_at` on the runs FIRST (same transaction), so
 * the wake ends each run `cancelled`, never `drift`. Runs on the ambient
 * `db` — the caller's transaction (disableFlow, runService.cancelFlowRun).
 * Returns how many intents were cancelled.
 */
export async function cancelOpenFlowRunIntents(runIds: readonly string[]): Promise<number> {
  if (runIds.length === 0) return 0;
  // Flow intents are never task-linked; the predicate keeps it that way, so
  // the aiOperator operation lock order never applies here.
  const intents = await db
    .update(actionIntents)
    .set({ status: 'cancelled' })
    .where(and(
      inArray(actionIntents.requestingFlowRunId, [...runIds]),
      inArray(actionIntents.status, ['pending_approval', 'approved']),
      isNull(actionIntents.taskId),
    ))
    .returning({ id: actionIntents.id, orgId: actionIntents.orgId, requestingFlowRunId: actionIntents.requestingFlowRunId });
  for (const intent of intents) {
    await publishIntentTerminalOutbox(
      db,
      { id: intent.id, orgId: intent.orgId, taskId: null, requestingFlowRunId: intent.requestingFlowRunId },
      'intent_cancelled',
    );
  }
  return intents.length;
}
