/**
 * Auto mode — one review: one short model call, then the code's decision
 * (spec: AI Auto mode §3.2). In wave 1 the caller only records the outcome.
 *
 * The call follows the resolve, check, reserve, call, settle sequence of
 * wisp/instructionExtractor.ts: sessionless, never retried, on the `ai_agents`
 * triage role, billed whenever the provider answered. No answer is a
 * `failed` outcome with its cause, never a verdict and never a throw: for the
 * gate that will use this, no answer means the card.
 *
 * Two things to know:
 *  - The spend lands on `ctx.orgId`. Nothing in the billing path lets the
 *    platform carry a call made for a customer's org, so the trial's cost is
 *    the org's until that exists.
 *  - The egress label is the instruction extractor's. A label of its own
 *    (`one_shot_ai_action_review`) needs a migration, because
 *    `llm_egress_events.surface` has a CHECK (db/schema/llmEgressEvents.ts).
 */
import { APIConnectionTimeoutError, APIError, APIUserAbortError } from '@anthropic-ai/sdk';
import { runOutsideDbContext } from '../../db';
import {
  isAiBudgetLockTimeout,
  markAiBudgetReservationIndeterminate,
  releaseUnusedAiBudgetReservation,
  reserveAiBudget,
} from '../aiBudgetReservations';
import { checkBudgetDetailed } from '../aiCostTracker';
import {
  anthropicClientFor,
  attemptsOf,
  createMessage,
  dispatchCause,
  type MessageAttempt,
  type MessageOutcome,
  type MessagesBody,
} from '../aiModels/connectionFactory';
import { messagesUsage, messagesUsageAfterDispatchError } from '../aiModels/invocationUsage';
import { resolveModel, type ResolvedModel } from '../aiModels/resolveModel';
import { safeErrorMessage } from '../aiModels/safeDbError';
import { settleInvocation } from '../aiModels/settleInvocation';
import { turnBindingFrom } from '../aiModels/turnBinding';
import { LlmUnavailableError } from '../llm/llmConfigResolver';
import { captureException } from '../sentry';
import { decideCall } from './decide';
import { ACTION_REVIEW_PROMPT_VERSION, buildActionReviewPrompt, parseReviewerAnswer } from './prompt';
import type { ActionReviewInput, ActionReviewOutcome } from './types';

/** The answer is about 100 tokens; the rest is room for a model that thinks before it answers. */
export const ACTION_REVIEW_MAX_OUTPUT_TOKENS = 2_000;
export const ACTION_REVIEW_TIMEOUT_MS = 20_000;
/**
 * The most one review may hold of the org's budget while it runs. Without a
 * ceiling `reserveAiBudget` holds everything that is left, and a chat turn
 * starting in the same moment would be refused. It covers the longest prompt
 * on the dearest offered model.
 */
export const ACTION_REVIEW_MAX_HOLD_CENTS = 20;
const SOURCE_REF_PREFIX = 'ai_action_review:';

type ReviewContext = { partnerId: string; orgId: string; idempotencyKey: string };
type FailedCause = Extract<ActionReviewOutcome, { kind: 'failed' }>['cause'];
const failed = (cause: FailedCause, latencyMs = 0): ActionReviewOutcome => ({ kind: 'failed', cause, latencyMs });

/** Ids and causes only: the message, the names and the arguments are the customer's. */
function report(ctx: ReviewContext, what: string, error: unknown): void {
  const message = `ai action review: ${what}: ${safeErrorMessage(error)}`;
  console.error(`[aiActionReview] ${what}`, { idempotencyKey: ctx.idempotencyKey, orgId: ctx.orgId, error: safeErrorMessage(error) });
  captureException(new Error(message), undefined, { org_id: ctx.orgId, idempotency_key: ctx.idempotencyKey });
}

function isTimeout(error: unknown): boolean {
  if (error instanceof APIConnectionTimeoutError || error instanceof APIUserAbortError) return true;
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/** Resolves the model and its client; null = there is none to ask. */
async function openModel(ctx: ReviewContext): Promise<{ resolved: ResolvedModel; client: ReturnType<typeof anthropicClientFor> } | null> {
  try {
    const resolved = await resolveModel({
      partnerId: ctx.partnerId, orgId: ctx.orgId, surface: 'ai_agents', role: 'triage',
      maxTokens: ACTION_REVIEW_MAX_OUTPUT_TOKENS, transport: 'messages_api',
    });
    if (!resolved.ok) return null;
    return { resolved, client: anthropicClientFor(resolved, { surface: 'one_shot_wisp_instruction_extract', orgId: ctx.orgId }) };
  } catch (error) {
    if (!(error instanceof LlmUnavailableError)) report(ctx, 'the model could not be resolved', error);
    return null;
  }
}

/** Takes the budget for one call; null = there is none, or it could not be established. */
async function reserve(ctx: ReviewContext, resolved: ResolvedModel): Promise<string | null> {
  try {
    // reserveAiBudget enforces the caps, not prepaid credits or the plan gate.
    if (await checkBudgetDetailed(ctx.orgId, resolved.funding)) return null;
    const reservation = await reserveAiBudget({
      orgId: ctx.orgId, idempotencyKey: ctx.idempotencyKey, billingSource: resolved.funding,
      binding: turnBindingFrom(resolved), maxHoldCents: ACTION_REVIEW_MAX_HOLD_CENTS,
    });
    return reservation.kind === 'denied' ? null : reservation.reservationId;
  } catch (error) {
    if (!isAiBudgetLockTimeout(error)) report(ctx, 'the budget could not be reserved', error);
    return null;
  }
}

/** What to do with a hold once the call is over. None of these throws. */
function holdFor(ctx: ReviewContext, resolved: ResolvedModel, reservationId: string) {
  const { orgId } = ctx;
  const keep = () => markAiBudgetReservationIndeterminate({ orgId, reservationId })
    .catch((error: unknown) => report(ctx, 'the reservation could not be kept as indeterminate', error));
  return {
    /** The request may have been processed. */
    keep,
    /** The provider answered with an error: nothing billable ran. */
    release: () => releaseUnusedAiBudgetReservation({ orgId, reservationId })
      .catch((error: unknown) => report(ctx, 'the reservation could not be released', error)),
    settle: async (attempts: MessageAttempt[], dispatchFailed: boolean): Promise<void> => {
      try {
        const binding = turnBindingFrom(resolved);
        const { usage, outcome } = dispatchFailed ? messagesUsageAfterDispatchError(binding, attempts) : messagesUsage(binding, attempts);
        const settled = await settleInvocation({
          binding, orgId, userId: null, sessionId: null, agentRunId: null,
          sourceRef: `${SOURCE_REF_PREFIX}${ctx.idempotencyKey}`, usage, outcome, reservationId,
        });
        if (settled.unrecorded) await keep();
      } catch (error) {
        report(ctx, 'the settlement failed', error);
        await keep();
      }
    },
  };
}

async function review(input: ActionReviewInput, ctx: ReviewContext): Promise<ActionReviewOutcome> {
  // Built first, so nothing between reserving and sending can throw.
  const prompt = buildActionReviewPrompt(input);
  const body: MessagesBody = {
    max_tokens: ACTION_REVIEW_MAX_OUTPUT_TOKENS, system: prompt.system, messages: [{ role: 'user', content: prompt.user }],
  };
  const model = await openModel(ctx);
  if (!model) return failed('no_model');
  const { resolved, client } = model;
  const reservationId = await reserve(ctx, resolved);
  if (!reservationId) return failed('budget');
  const hold = holdFor(ctx, resolved, reservationId);

  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  let outcome: MessageOutcome;
  try {
    outcome = await createMessage(client, resolved, body, { signal: AbortSignal.timeout(ACTION_REVIEW_TIMEOUT_MS), maxRetries: 0 });
  } catch (error) {
    const latencyMs = elapsed();
    const completed = attemptsOf(error);
    const cause = dispatchCause(error);
    // A refused first attempt completed before its fallback failed: it was billed.
    if (completed.length > 0) await hold.settle(completed, true);
    else if (cause instanceof APIError && typeof cause.status === 'number') await hold.release();
    else await hold.keep();
    console.warn('[aiActionReview] the model call failed', { idempotencyKey: ctx.idempotencyKey, orgId: ctx.orgId, error: safeErrorMessage(cause) });
    return failed(isTimeout(cause) ? 'timeout' : 'provider', latencyMs);
  }
  const latencyMs = elapsed();
  await hold.settle(outcome.attempts, false);

  const { content, stop_reason: stopReason } = outcome.message;
  const text = content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  const answer = parseReviewerAnswer({ text, stopReason });
  if (!answer) {
    console.warn('[aiActionReview] the answer could not be read', { idempotencyKey: ctx.idempotencyKey, orgId: ctx.orgId, stopReason });
    return failed(stopReason === 'refusal' ? 'provider' : 'unreadable', latencyMs);
  }
  const { eligible, riskFloor, finalRisk, wouldClear, askRule } = decideCall(input, answer);
  return {
    kind: 'reviewed', eligible, riskFloor, modelRisk: answer.risk, finalRisk, authorization: answer.authorization, wouldClear, askRule,
    reason: answer.reason, model: outcome.attempts.at(-1)?.wireModel ?? resolved.wireModel, promptVersion: ACTION_REVIEW_PROMPT_VERSION, latencyMs,
  };
}

/** Reviews one call. Never throws for a model, a budget or an unreadable answer. */
export function reviewAction(input: ActionReviewInput, ctx: ReviewContext): Promise<ActionReviewOutcome> {
  return runOutsideDbContext(() => review(input, ctx));
}
