/**
 * AI auto mode, wave 1 (#11990): storing what the action reviewer answered.
 * Each function is one short system transaction, so nothing is held open
 * across the reviewer's model call.
 */
import { and, count, eq, gte, isNull } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { aiSessions } from '../../db/schema';
import { ACTION_REVIEW_REASON_MAX, aiActionReviews } from '../../db/schema/aiActionReviews';
import type { DecidedCall } from './subject';
import type { ActionReviewInput, ActionReviewOutcome } from './types';

/** Reviews stored since `since`, over every partner: the job's daily cap. */
export async function countReviewsSince(since: Date): Promise<number> {
  const [row] = await withSystemDbAccessContext(
    () => db.select({ n: count() }).from(aiActionReviews).where(gte(aiActionReviews.createdAt, since)),
    'aiActionReview.countSince',
  );
  return row?.n ?? 0;
}

/** At most 300 characters, counted as Postgres counts them, and no NUL (which Postgres refuses). */
const storedReason = (reason: string) => [...reason.replaceAll('\u0000', '')].slice(0, ACTION_REVIEW_REASON_MAX).join('');

/**
 * False when nothing was stored: the call already has a review, or its
 * conversation is gone. The session is locked before the insert, because the
 * model call takes seconds and transcript retention may empty the session
 * meanwhile: a reason written after that would outlive the conversation.
 * Retention takes `FOR UPDATE SKIP LOCKED`, so one of the two sees the other.
 */
export async function saveReview(
  call: Pick<DecidedCall, 'executionId' | 'sessionId' | 'humanDecision' | 'decidedAt'>,
  input: Pick<ActionReviewInput, 'toolName' | 'action'>,
  outcome: ActionReviewOutcome,
): Promise<boolean> {
  return withSystemDbAccessContext(async () => {
    const [session] = await db.select({ orgId: aiSessions.orgId }).from(aiSessions)
      .where(and(eq(aiSessions.id, call.sessionId), isNull(aiSessions.transcriptPurgedAt)))
      .for('key share');
    if (!session) return false;
    const stored = await db.insert(aiActionReviews).values({
      orgId: session.orgId,
      sessionId: call.sessionId,
      executionId: call.executionId,
      toolName: input.toolName.slice(0, 100),
      action: input.action?.slice(0, 100) ?? null,
      latencyMs: Math.max(0, Math.round(outcome.latencyMs)),
      humanDecision: call.humanDecision,
      decidedAt: call.decidedAt,
      ...(outcome.kind === 'failed' ? { failedCause: outcome.cause } : {
        eligible: outcome.eligible,
        riskFloor: outcome.riskFloor,
        modelRisk: outcome.modelRisk,
        finalRisk: outcome.finalRisk,
        authorizationLevel: outcome.authorization,
        wouldClear: outcome.wouldClear,
        askRule: outcome.askRule,
        reason: storedReason(outcome.reason),
        model: outcome.model,
        promptVersion: outcome.promptVersion,
      }),
    }).onConflictDoNothing({ target: aiActionReviews.executionId }).returning({ id: aiActionReviews.id });
    return stored.length === 1;
  }, 'aiActionReview.save');
}
