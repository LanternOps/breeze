import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, pgTable, smallint, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import type { ActionAuthorization, ActionReviewOutcome, ActionRisk, AskRule } from '../../services/aiActionReview/types';
import { aiSessions, aiToolExecutions } from './ai';
import { organizations } from './orgs';

/**
 * AI auto mode, wave 1 (#11990): what the action reviewer would have answered
 * for a tool call a person had already decided
 * (migrations/2027-02-27-100000-ai-action-reviews.sql).
 *
 * Tenancy shape 1 on the SESSION's org. A record, not configuration, so there
 * is no partner-wide form. Nothing reads it on the request path: only
 * jobs/aiActionReviewShadow.ts writes it and
 * scripts/ai-action-review-report.ts reads it.
 *
 * One row per execution. `failed_cause` is set when the review failed, and
 * then every verdict column is null (`ai_action_reviews_outcome_chk`); `model`
 * and `prompt_version` say who was asked, null when nobody was. A failure that
 * may pass is asked again (services/aiActionReview/attempts.ts) and the later
 * attempt takes the row over.
 */

export const ACTION_RISKS = ['low', 'medium', 'high', 'critical'] as const satisfies readonly ActionRisk[];
export const ACTION_AUTHORIZATIONS = ['explicit', 'implied', 'none'] as const satisfies readonly ActionAuthorization[];
export const ACTION_ASK_RULES = [
  'no_effect_entry', 'always_asks', 'many_targets', 'unresolved_target', 'risk', 'authorization', 'not_undoable',
] as const satisfies readonly AskRule[];
export type ActionReviewFailure = Extract<ActionReviewOutcome, { kind: 'failed' }>['cause'];
export const ACTION_REVIEW_FAILURES = [
  'no_model', 'budget', 'timeout', 'provider', 'unreadable',
] as const satisfies readonly ActionReviewFailure[];
export const HUMAN_DECISIONS = ['approved', 'rejected', 'expired'] as const;
export type HumanDecision = (typeof HUMAN_DECISIONS)[number];
export const ACTION_REVIEW_REASON_MAX = 300;

const oneOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '));

export const aiActionReviews = pgTable('ai_action_reviews', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  // Composite FK (session_id, org_id) below: the row can only name a session of its own org.
  sessionId: uuid('session_id').notNull(),
  executionId: uuid('execution_id').notNull().references(() => aiToolExecutions.id, { onDelete: 'cascade' }),
  toolName: varchar('tool_name', { length: 100 }).notNull(),
  /** A reviewed action's name, or null: see `storedAction` in services/aiActionReview/store.ts. */
  action: varchar('action', { length: 100 }),
  eligible: boolean('eligible'),
  riskFloor: text('risk_floor').$type<ActionRisk>(),
  modelRisk: text('model_risk').$type<ActionRisk>(),
  finalRisk: text('final_risk').$type<ActionRisk>(),
  authorizationLevel: text('authorization_level').$type<ActionAuthorization>(),
  wouldClear: boolean('would_clear'),
  /** Null = nothing in code asked. */
  askRule: text('ask_rule').$type<AskRule>(),
  /** The reviewer's sentence. Transcript retention clears it with the conversation. */
  reason: text('reason'),
  failedCause: text('failed_cause').$type<ActionReviewFailure>(),
  model: text('model'),
  promptVersion: text('prompt_version'),
  /** Of the last attempt; 0 when no model was asked. */
  latencyMs: integer('latency_ms').notNull(),
  /** Of the earlier attempts that reached a model. */
  earlierLatenciesMs: integer('earlier_latencies_ms').array().notNull().default(sql`'{}'::integer[]`),
  attempts: smallint('attempts').notNull().default(1),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  humanDecision: text('human_decision').$type<HumanDecision>().notNull(),
  decidedAt: timestamp('decided_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  // DEFERRABLE INITIALLY IMMEDIATE in the migration (Drizzle cannot say it).
  sessionOrgFk: foreignKey({
    name: 'ai_action_reviews_session_org_fk',
    columns: [t.sessionId, t.orgId],
    foreignColumns: [aiSessions.id, aiSessions.orgId],
  }).onUpdate('cascade').onDelete('cascade'),
  executionUq: uniqueIndex('ai_action_reviews_execution_uq').on(t.executionId),
  sessionIdx: index('ai_action_reviews_session_idx').on(t.sessionId),
  orgIdx: index('ai_action_reviews_org_idx').on(t.orgId, t.createdAt),
  lastAttemptAtIdx: index('ai_action_reviews_last_attempt_at_idx').on(t.lastAttemptAt),
  riskChk: check('ai_action_reviews_risk_chk', sql`
    (${t.riskFloor} IS NULL OR ${t.riskFloor} IN (${oneOf(ACTION_RISKS)}))
    AND (${t.modelRisk} IS NULL OR ${t.modelRisk} IN (${oneOf(ACTION_RISKS)}))
    AND (${t.finalRisk} IS NULL OR ${t.finalRisk} IN (${oneOf(ACTION_RISKS)}))`),
  authorizationChk: check('ai_action_reviews_authorization_chk',
    sql`${t.authorizationLevel} IS NULL OR ${t.authorizationLevel} IN (${oneOf(ACTION_AUTHORIZATIONS)})`),
  askRuleChk: check('ai_action_reviews_ask_rule_chk',
    sql`${t.askRule} IS NULL OR ${t.askRule} IN (${oneOf(ACTION_ASK_RULES)})`),
  failedCauseChk: check('ai_action_reviews_failed_cause_chk',
    sql`${t.failedCause} IS NULL OR ${t.failedCause} IN (${oneOf(ACTION_REVIEW_FAILURES)})`),
  humanDecisionChk: check('ai_action_reviews_human_decision_chk',
    sql`${t.humanDecision} IN (${oneOf(HUMAN_DECISIONS)})`),
  reasonChk: check('ai_action_reviews_reason_chk',
    sql`${t.reason} IS NULL OR char_length(${t.reason}) <= ${sql.raw(String(ACTION_REVIEW_REASON_MAX))}`),
  latencyChk: check('ai_action_reviews_latency_chk', sql`${t.latencyMs} >= 0`),
  attemptsChk: check('ai_action_reviews_attempts_chk', sql`${t.attempts} >= 1`),
  outcomeChk: check('ai_action_reviews_outcome_chk', sql`
    (${t.failedCause} IS NULL AND num_nulls(${t.eligible}, ${t.riskFloor}, ${t.modelRisk}, ${t.finalRisk},
      ${t.authorizationLevel}, ${t.wouldClear}, ${t.model}, ${t.promptVersion}) = 0)
    OR (${t.failedCause} IS NOT NULL AND num_nonnulls(${t.eligible}, ${t.riskFloor}, ${t.modelRisk}, ${t.finalRisk},
      ${t.authorizationLevel}, ${t.wouldClear}, ${t.askRule}, ${t.reason}) = 0)`),
}));
