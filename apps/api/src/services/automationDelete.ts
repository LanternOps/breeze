/**
 * Deleting a Job (an `automations` row): the one function both delete paths
 * use, DELETE /automations/:id and the assistant's `manage_automations`. The
 * callers decide whether the caller may delete the Job; this decides what goes
 * with it.
 *
 * A Job that was moved to Flows and moved back leaves its flow `enabled`: the
 * flow keeps what it had already started, and only the conversion ledger row
 * stops it from starting anything new (createFlowRun). That ledger row goes
 * with the Job (ON DELETE CASCADE), and with it the reconciler's way to find
 * the flow (flowRunReconciler clause f). So the flow is turned off here, in the
 * transaction that deletes the Job. The flow itself stays, with its runs and
 * versions, and can be enabled again as an ordinary flow.
 *
 * What this never touches:
 *  - a Job that still runs as a flow (`converted_to_flow_id` set): nothing is
 *    deleted and nothing is turned off. The flow is the live one, and the Job
 *    is read-only until it is moved back;
 *  - the draft of a Job that was only compared so far: a draft starts nothing.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, runAfterDbContextCommit, withDbTransaction } from '../db';
import { automationRuns, automations, flowAutomationConversions, flows } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { requestLikeFromSnapshot, writeAuditEvent, type AuditEventInput } from './auditEvents';
import { disableFlow, LIVE_FLOW_STATUSES } from './flows/disable';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from './partnerWideAccess';

/** A flow the delete turned off, as the caller names it to the user. */
export interface DisabledJobFlow {
  id: string;
  name: string;
}

/** Said to a caller who is limited to sites or devices, when a flow of the Job is still on. */
export const JOB_FLOW_STILL_ON_MESSAGE =
  'A flow made from this job is still on, and it runs for the whole organization. Someone with access to the whole organization has to disable that flow first.';

export type DeleteAutomationResult =
  | { deleted: true; disabledFlows: DisabledJobFlow[] }
  /**
   * Nothing changed. Without `refused`: the Job was moved to Flows, or deleted,
   * since the caller read it. With it: a flow of the Job is still on, and the
   * caller may not turn a flow off (limited to sites or devices).
   */
  | { deleted: false; refused?: 'delegation_scope_restricted' };

/** The live flows of the Job's earlier moves, each locked, in id order. */
async function liveFlowsOf(automationId: string) {
  return db
    .select({ id: flows.id, name: flows.name, conversionId: flowAutomationConversions.id })
    .from(flowAutomationConversions)
    .innerJoin(flows, eq(flows.id, flowAutomationConversions.flowId))
    .where(and(eq(flowAutomationConversions.automationId, automationId), inArray(flows.status, [...LIVE_FLOW_STATUSES])))
    .orderBy(flows.id)
    .for('update', { of: flows });
}

/**
 * Delete the Job, its run history and what would still run of it, in one
 * transaction (a savepoint of the caller's). Locks in the order the conversion
 * writers use (switch.ts, revert.ts): the Job, then the flow. A flow that
 * cannot be turned off fails the whole delete, so a Job never goes while
 * something of it keeps running.
 *
 * A run that is working at that moment is not told to stop: it goes on to its
 * next pause. Runs that had not started, wait, or wait for an approval end with
 * the flow, as they do whenever a flow is disabled.
 */
export async function deleteAutomation(auth: AuthContext, automationId: string): Promise<DeleteAutomationResult> {
  const audits: AuditEventInput[] = [];
  const result = await withDbTransaction(async (): Promise<DeleteAutomationResult> => {
    // Read again under the lock: a move to Flows that committed since the caller
    // read the Job leaves the Job and its run history in place (#10685).
    const [job] = await db
      .select({ id: automations.id, orgId: automations.orgId })
      .from(automations)
      .where(and(eq(automations.id, automationId), isNull(automations.convertedToFlowId)))
      .for('update')
      .limit(1);
    if (!job) return { deleted: false };
    // Both callers answer this before they get here; nothing is deleted if one ever does not.
    if (job.orgId === null && !canManagePartnerWidePolicies(auth)) throw new Error(PARTNER_WIDE_WRITE_DENIED_MESSAGE);

    const disabledFlows: DisabledJobFlow[] = [];
    for (const flow of await liveFlowsOf(automationId)) {
      const off = await disableFlow(auth, flow.id, {
        letWorkingRunsFinish: true,
        auditDetails: { reason: 'job_deleted', automationId, conversionId: flow.conversionId },
        onAudit: (event) => { audits.push(event); },
      });
      // Refused before its first write, and for every flow alike, so nothing was changed.
      if (!off.ok && off.error === 'delegation_scope_restricted') return { deleted: false, refused: off.error };
      if (!off.ok) throw new Error(`flow ${flow.id} of the deleted automation ${automationId} was not disabled: ${off.error}`);
      disabledFlows.push({ id: flow.id, name: flow.name });
    }

    await db.delete(automationRuns).where(eq(automationRuns.automationId, automationId));
    const gone = await db.delete(automations).where(eq(automations.id, automationId)).returning({ id: automations.id });
    // Locked above, so it is there: no row means that the caller may read it but not delete it.
    if (gone.length === 0) throw new Error(`automation ${automationId} was not deleted`);
    return { deleted: true, disabledFlows };
  });

  for (const event of audits) {
    runAfterDbContextCommit('automations.delete.flow_audit', () => { writeAuditEvent(requestLikeFromSnapshot({}), event); });
  }
  return result;
}
