/**
 * AI auto mode, wave 1 (#11990): when a review that got no answer is asked
 * again. A pure leaf: the job, the store, the query and the report share it.
 */
import type { ActionReviewOutcome } from './types';

type FailedCause = Extract<ActionReviewOutcome, { kind: 'failed' }>['cause'];

/** Refused before any model was asked: no cost, no latency, no model to name. */
export const NOT_ASKED = ['no_model', 'budget'] as const satisfies readonly FailedCause[];
/** May go better another day. `unreadable` is an answer, and final. */
export const TEMPORARY_FAILURES = [...NOT_ASKED, 'timeout', 'provider'] as const satisfies readonly FailedCause[];

export const REVIEW_MAX_ATTEMPTS = 3;
/**
 * A day between two attempts at one call, so an outage takes one of them and
 * not all three. It is also why a call is tried once per UTC day at most,
 * which countModelCallsSince relies on.
 */
export const REVIEW_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/** True when a model was asked, whether it answered or not. */
export const modelWasAsked = (cause: FailedCause | null): boolean => cause === null || !(NOT_ASKED as readonly string[]).includes(cause);

export const isTemporary = (cause: FailedCause | null): boolean => cause !== null && (TEMPORARY_FAILURES as readonly string[]).includes(cause);

export const REVIEW_KEY_PREFIX = 'ai-action-review:';

/** One budget key per attempt: a reservation is spent once, so a reused key can only be refused. */
export const reviewKey = (call: { executionId: string; attempt: number }): string => `${REVIEW_KEY_PREFIX}${call.executionId}:${call.attempt}`;
