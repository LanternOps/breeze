/**
 * The prior run's state a continuation seed is rendered from (#11085
 * troubleshoot, #4176 W05 ticket_work): its summary, its stored outcome, and
 * each action intent it requested, oldest first, with the approval card's
 * label. Moved out of wisp/troubleshootContinuation.ts so both continuation
 * launchers read the same way. No grant or admission check lives here: the
 * caller has already decided the run may be continued.
 *
 * One short system context. The intents are pinned to the prior run's own
 * org, so a run id never pulls another org's intents into a seed.
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { aiAgentRuns } from '../../db/schema/aiAgents';
import { approvalRequests } from '../../db/schema/approvals';
import type { ContinuationStep } from './troubleshootProfile';

/** The seed lists at most this many of the prior run's steps (runs propose at most 3). */
export const SEED_STEP_LIMIT = 20;

export type RunContinuationStep = ContinuationStep & { intentId: string };

export type RunContinuationState = {
  orgId: string | null;
  summary: string | null;
  outcome: unknown;
  steps: RunContinuationStep[];
};

export async function loadRunContinuationSteps(priorRunId: string): Promise<RunContinuationState> {
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const [run] = await db
      .select({ orgId: aiAgentRuns.orgId, summary: aiAgentRuns.summary, outcome: aiAgentRuns.outcome })
      .from(aiAgentRuns)
      .where(eq(aiAgentRuns.id, priorRunId))
      .limit(1);
    if (!run) return { orgId: null, summary: null, outcome: null, steps: [] };
    const intents = await db
      .select({
        id: actionIntents.id,
        status: actionIntents.status,
        actionName: actionIntents.actionName,
        result: actionIntents.result,
        errorCode: actionIntents.errorCode,
      })
      .from(actionIntents)
      .where(and(eq(actionIntents.requestingAgentRunId, priorRunId), eq(actionIntents.orgId, run.orgId)))
      .orderBy(asc(actionIntents.createdAt))
      .limit(SEED_STEP_LIMIT);
    const labels = intents.length > 0
      ? await db
        .select({ intentId: approvalRequests.intentId, actionLabel: approvalRequests.actionLabel })
        .from(approvalRequests)
        .where(inArray(approvalRequests.intentId, intents.map((i) => i.id)))
      : [];
    const labelOf = new Map(labels.map((l) => [l.intentId, l.actionLabel]));
    return {
      orgId: run.orgId,
      summary: run.summary,
      outcome: run.outcome,
      steps: intents.map((i): RunContinuationStep => ({
        intentId: i.id,
        label: labelOf.get(i.id) ?? i.actionName,
        status: i.status,
        result: i.result,
        errorCode: i.errorCode,
      })),
    };
  }));
}
