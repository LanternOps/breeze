/**
 * AI auto mode, wave 1 (#11990): storing what the action reviewer answered.
 * Each function is one short system transaction, so nothing is held open
 * across the reviewer's model call.
 */
import { and, count, eq, gt, gte, inArray, isNull, like, lt, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { aiBudgetReservations, aiSessions } from '../../db/schema';
import { ACTION_REVIEW_REASON_MAX, aiActionReviews } from '../../db/schema/aiActionReviews';
import { NOT_ASKED, REVIEW_KEY_PREFIX, TEMPORARY_FAILURES, modelWasAsked } from './attempts';
import { effectEntryFor } from './effects';
import type { DecidedCall } from './subject';
import type { ActionReviewInput, ActionReviewOutcome } from './types';

/**
 * Model calls since `since`, over every partner: the job's daily cap. A row is
 * one of them at most, because its attempts are a day apart. A refusal asked
 * no model, so it is not counted.
 */
export async function countModelCallsSince(since: Date): Promise<number> {
  const rows = await withSystemDbAccessContext(
    () => db.select({ cause: aiActionReviews.failedCause, n: count() }).from(aiActionReviews)
      .where(gte(aiActionReviews.lastAttemptAt, since)).groupBy(aiActionReviews.failedCause),
    'aiActionReview.countSince',
  );
  return rows.filter((r) => modelWasAsked(r.cause)).reduce((sum, r) => sum + r.n, 0);
}

/**
 * Customers whose budget still carries the hold of a review that got no
 * answer (a timeout, a lost connection). Nobody knows whether that call was
 * billed, so the hold stays for a day; asking again meanwhile would add
 * another, and enough of them would refuse a person's chat.
 */
export async function orgsWithOpenHold(): Promise<string[]> {
  const rows = await withSystemDbAccessContext(
    () => db.selectDistinct({ orgId: aiBudgetReservations.orgId }).from(aiBudgetReservations).where(and(
      eq(aiBudgetReservations.status, 'indeterminate'),
      gt(aiBudgetReservations.expiresAt, sql`now()`),
      gt(aiBudgetReservations.reservedCostCents, '0'),
      like(aiBudgetReservations.idempotencyKey, `${REVIEW_KEY_PREFIX}%`),
    )),
    'aiActionReview.openHolds',
  );
  return rows.map((r) => r.orgId);
}

/** At most 300 characters, counted as Postgres counts them, and no NUL (which Postgres refuses). */
const storedReason = (reason: string) => [...reason.replaceAll('\u0000', '')].slice(0, ACTION_REVIEW_REASON_MAX).join('');

/**
 * The action, only when a reviewed effect names it. Any tool can take an
 * argument called `action`, and a tool of the customer's own may receive a
 * sentence in it, which would outlive the conversation here.
 */
const storedAction = ({ toolName, action }: Pick<ActionReviewInput, 'toolName' | 'action'>) =>
  (action !== null && effectEntryFor(toolName, action) ? action : null);

/** Every column an attempt decides, so that a later attempt leaves nothing of the earlier one. */
const outcomeColumns = (outcome: ActionReviewOutcome) => ({
  latencyMs: Math.max(0, Math.round(outcome.latencyMs)),
  model: outcome.model ?? null,
  promptVersion: outcome.promptVersion ?? null,
  ...(outcome.kind === 'failed' ? {
    failedCause: outcome.cause,
    eligible: null, riskFloor: null, modelRisk: null, finalRisk: null,
    authorizationLevel: null, wouldClear: null, askRule: null, reason: null,
  } : {
    failedCause: null,
    eligible: outcome.eligible, riskFloor: outcome.riskFloor, modelRisk: outcome.modelRisk, finalRisk: outcome.finalRisk,
    authorizationLevel: outcome.authorization, wouldClear: outcome.wouldClear, askRule: outcome.askRule,
    reason: storedReason(outcome.reason),
  }),
});

/**
 * Stores one attempt: a new row, or the row of the failure it follows. False
 * when nothing was stored: the call has a newer or a final review, or its
 * conversation is gone. The session is locked before the write, because the
 * model call takes seconds and transcript retention may empty the session
 * meanwhile: a reason written after that would outlive the conversation.
 * Retention takes `FOR UPDATE SKIP LOCKED`, so one of the two sees the other.
 */
export async function saveReview(
  call: Pick<DecidedCall, 'executionId' | 'sessionId' | 'humanDecision' | 'decidedAt' | 'attempt'>,
  input: Pick<ActionReviewInput, 'toolName' | 'action'>,
  outcome: ActionReviewOutcome,
): Promise<boolean> {
  return withSystemDbAccessContext(async () => {
    const [session] = await db.select({ orgId: aiSessions.orgId }).from(aiSessions)
      .where(and(eq(aiSessions.id, call.sessionId), isNull(aiSessions.transcriptPurgedAt)))
      .for('key share');
    if (!session) return false;
    const attempt = { ...outcomeColumns(outcome), attempts: call.attempt, lastAttemptAt: sql`now()` };
    const { latencyMs, earlierLatenciesMs, failedCause } = aiActionReviews;
    const stored = await db.insert(aiActionReviews).values({
      orgId: session.orgId,
      sessionId: call.sessionId,
      executionId: call.executionId,
      toolName: input.toolName.slice(0, 100),
      action: storedAction(input),
      humanDecision: call.humanDecision,
      decidedAt: call.decidedAt,
      ...attempt,
    }).onConflictDoUpdate({
      target: aiActionReviews.executionId,
      set: {
        ...attempt,
        earlierLatenciesMs: sql`CASE WHEN ${inArray(failedCause, [...NOT_ASKED])} THEN ${earlierLatenciesMs}
          ELSE array_append(${earlierLatenciesMs}, ${latencyMs}) END`,
      },
      setWhere: and(inArray(failedCause, [...TEMPORARY_FAILURES]), lt(aiActionReviews.attempts, call.attempt)),
    }).returning({ id: aiActionReviews.id });
    return stored.length === 1;
  }, 'aiActionReview.save');
}
