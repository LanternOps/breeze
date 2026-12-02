/**
 * Wisp autonomy ladder: shared vocabulary (#12956).
 *
 * A grant sets how far Wisp may act on what its assessments find. The ladder
 * has four ordered levels:
 *  - `record_only`: every proposed fix is recorded, none is sent to anyone;
 *  - `ask`: every proposed fix becomes an approval card for a person (default);
 *  - `act_within_policy`: Breeze's policy may accept a fix for an operation
 *    that has earned trust in the org; anything else goes to a person;
 *  - `full_auto`: Breeze's policy may accept every fix on the qualified list
 *    that the grantor could do alone; anything else goes to a person.
 * A person sets the level; Wisp can never raise its own.
 * A level that is not built cannot be selected: only
 * `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS` is accepted from a person.
 *
 * A proposal that is stored is exactly one `action_intents` row, identified by
 * its run and its ordinal in that run. Proposals past the per-run row ceiling,
 * and proposals hit by a fault, store nothing. A proposal nobody may accept
 * (Record only, or refused) is stored already terminal (`cancelled`), and its
 * `error_code` says why: `wisp_record_only`, or `wisp_refused:<refusal code>`.
 */

export const ASSESSMENT_AUTONOMY_LEVELS = ['record_only', 'ask', 'act_within_policy', 'full_auto'] as const;
export type AssessmentAutonomyLevel = (typeof ASSESSMENT_AUTONOMY_LEVELS)[number];

export const ASSESSMENT_AUTONOMY_RANK: Readonly<Record<AssessmentAutonomyLevel, 0 | 1 | 2 | 3>> = Object.freeze({
  record_only: 0,
  ask: 1,
  act_within_policy: 2,
  full_auto: 3,
});

/** The levels a person may choose. Widened only when a level is built. */
export const ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS = ['record_only', 'ask'] as const satisfies readonly AssessmentAutonomyLevel[];
export type SelectableAssessmentAutonomyLevel = (typeof ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS)[number];

const LEVEL_SET: ReadonlySet<unknown> = new Set(ASSESSMENT_AUTONOMY_LEVELS);
const SELECTABLE_SET: ReadonlySet<unknown> = new Set(ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS);

/** True only for a level a person may choose today. */
export function isSelectableAssessmentAutonomyLevel(value: unknown): value is SelectableAssessmentAutonomyLevel {
  return SELECTABLE_SET.has(value);
}

/**
 * Reads a stored or untrusted level. A value outside the four levels (a corrupt
 * snapshot or row) reads as `record_only`, never higher.
 */
export function toAssessmentAutonomyLevel(value: unknown): AssessmentAutonomyLevel {
  return LEVEL_SET.has(value) ? (value as AssessmentAutonomyLevel) : 'record_only';
}

/** The terms the assessment autonomy resolver can name as the one that limited a level. */
export const ASSESSMENT_AUTONOMY_TERMS = [
  'agent_policy',
  'grant_revision',
  'grant_live',
  'admission',
  'operation',
  'rollout_flag',
  'not_built',
] as const;
export type AssessmentAutonomyTermName = (typeof ASSESSMENT_AUTONOMY_TERMS)[number];

/** The lower of two levels. Every term that limits autonomy combines this way. */
export function minAutonomyLevel(a: AssessmentAutonomyLevel, b: AssessmentAutonomyLevel): AssessmentAutonomyLevel {
  return ASSESSMENT_AUTONOMY_RANK[b] < ASSESSMENT_AUTONOMY_RANK[a] ? b : a;
}

/** Maximum length of the resolver's machine-readable reason for a level. */
export const ASSESSMENT_AUTONOMY_REASON_MAX = 200;

/** Reserved prefix of a proposal's idempotency key. No other caller may use it. */
export const WISP_PROPOSAL_IDEMPOTENCY_PREFIX = 'wisp-proposal:';

/**
 * The one identity of a proposal: its run and its zero-based ordinal in that
 * run's proposed actions. Every outcome (card, Record only, refused) uses it.
 */
export function wispProposalIdempotencyKey(runId: string, ordinal: number): string {
  if (!runId) throw new Error('wispProposalIdempotencyKey: runId is required');
  if (!Number.isInteger(ordinal) || ordinal < 0) {
    throw new Error(`wispProposalIdempotencyKey: ordinal must be a non-negative integer, got ${ordinal}`);
  }
  return `${WISP_PROPOSAL_IDEMPOTENCY_PREFIX}${runId}:${ordinal}`;
}

/**
 * Why a proposal was stored closed instead of being sent. Each code is a
 * deterministic outcome for that proposal; a transient fault stores nothing.
 * `standing_instruction_unverified` fails closed: the standing-instruction
 * check could not run, so the proposal is refused rather than sent.
 * `create_refused` is the reserved catch-all for a refusal not named here.
 */
export const WISP_PROPOSAL_REFUSAL_CODES = [
  'propose_cap',
  'concern_not_in_org',
  'tier_not_proposable',
  'tool_blocked',
  'not_tier3',
  'unknown_arguments',
  'outside_ceiling',
  'standing_instruction',
  'standing_instruction_unverified',
  'target_unresolved',
  'target_indirect',
  'target_not_in_org',
  'target_outside_reach',
  'scope_argument_mismatch',
  'agent_policy_denied',
  'effect_unpinnable',
  'script_not_runnable',
  'create_refused',
] as const;
export type WispProposalRefusalCode = (typeof WISP_PROPOSAL_REFUSAL_CODES)[number];

const REFUSAL_CODE_SET: ReadonlySet<string> = new Set(WISP_PROPOSAL_REFUSAL_CODES);

/** `error_code` of a proposal recorded at Record only. */
export const WISP_RECORD_ONLY_ERROR_CODE = 'wisp_record_only';
/** `error_code` prefix of a refused proposal; the refusal code follows it. */
export const WISP_REFUSED_ERROR_PREFIX = 'wisp_refused:';

export function wispRefusedErrorCode(code: WispProposalRefusalCode): string {
  return `${WISP_REFUSED_ERROR_PREFIX}${code}`;
}

export type WispClosedErrorCode =
  | { kind: 'record_only' }
  | { kind: 'refused'; code: WispProposalRefusalCode };

/**
 * Reads a closed proposal's `error_code`. A refusal code this build does not
 * know reads as `create_refused`, so a newer writer never breaks an older
 * reader. Any other error code, or none, is not a closed proposal: `null`.
 */
export function parseWispClosedErrorCode(errorCode: string | null): WispClosedErrorCode | null {
  if (errorCode === WISP_RECORD_ONLY_ERROR_CODE) return { kind: 'record_only' };
  if (errorCode?.startsWith(WISP_REFUSED_ERROR_PREFIX)) {
    const suffix = errorCode.slice(WISP_REFUSED_ERROR_PREFIX.length);
    return {
      kind: 'refused',
      code: REFUSAL_CODE_SET.has(suffix) ? (suffix as WispProposalRefusalCode) : 'create_refused',
    };
  }
  return null;
}

/**
 * W02 (#12956, wave map C7): whether a Wisp attempt was sent, written once in
 * its terminal transition out of `executing` (`action_intents.wisp_dispatch`).
 *  - `not_dispatched`: affirmative evidence that nothing reached the device;
 *  - `dispatched`: the agent accepted and reported on the command;
 *  - `indeterminate`: anything else that may have acted. Never adverse, never
 *    evidence of a fix.
 */
export const WISP_DISPATCH_DISPOSITIONS = ['not_dispatched', 'dispatched', 'indeterminate'] as const;
export type WispDispatchDisposition = (typeof WISP_DISPATCH_DISPOSITIONS)[number];

/**
 * W02 (C7): a released Wisp attempt's verdict, from its fix watch, written
 * once (`action_intents.wisp_verification`). Only `held` earns evidence;
 * `did_not_hold` is adverse; `unknown` is neither.
 */
export const WISP_VERIFICATION_VERDICTS = ['held', 'did_not_hold', 'unknown'] as const;
export type WispVerificationVerdict = (typeof WISP_VERIFICATION_VERDICTS)[number];

const VERDICT_SET: ReadonlySet<unknown> = new Set(WISP_VERIFICATION_VERDICTS);

/**
 * W02 (C8): what a `done` card says about whether the fix held. `checking`
 * while the watch runs; `not_checked` for an operation Wisp does not watch.
 */
export const PROPOSAL_VERIFICATION_STATES = ['checking', 'held', 'did_not_hold', 'unknown', 'not_checked'] as const;
export type ProposalVerification = (typeof PROPOSAL_VERIFICATION_STATES)[number];

/** W02 (C8): the operation keys whose released attempts Wisp verifies with a fix watch. */
export const WISP_WATCHABLE_OP_KEYS = ['manage_services:restart'] as const;
export type WispWatchableOpKey = (typeof WISP_WATCHABLE_OP_KEYS)[number];

const WATCHABLE_SET: ReadonlySet<unknown> = new Set(WISP_WATCHABLE_OP_KEYS);

/** True only for an exact watchable operation key (`canonicalPolicyKey` output). */
export function isWispWatchableOpKey(value: unknown): value is WispWatchableOpKey {
  return WATCHABLE_SET.has(value);
}

/**
 * W02 (C7, stale approval): a service restart is refused at release, before
 * anything is sent, when monitoring does not show the service stopped now.
 * The intent ends `failed` with one of these codes and `not_dispatched`.
 *  - running: a fresh check shows the service running;
 *  - unconfirmed: no fresh check, or only `error`/`not_found`.
 */
export const WISP_SERVICE_RUNNING_ERROR_CODE = 'wisp_service_running';
export const WISP_SERVICE_UNCONFIRMED_ERROR_CODE = 'wisp_service_unconfirmed';

/** W02 (C8): why a proposal in state `not_run` was not run. */
export type WispNotRunReason = 'service_running' | 'unconfirmed';

/** The not-run reason an intent's `error_code` names, or `null` for any other code. */
export function wispNotRunReason(errorCode: string | null): WispNotRunReason | null {
  if (errorCode === WISP_SERVICE_RUNNING_ERROR_CODE) return 'service_running';
  if (errorCode === WISP_SERVICE_UNCONFIRMED_ERROR_CODE) return 'unconfirmed';
  return null;
}

/**
 * What a concern card shows about the proposal linked to it. `not_run` (W02):
 * approved, then refused at release because monitoring did not show the
 * service stopped; nothing was sent.
 */
export const CONCERN_PROPOSAL_STATES = [
  'would_do',
  'refused',
  'awaiting_approval',
  'accepted',
  'done',
  'failed',
  'not_run',
  'declined',
  'expired',
  'withdrawn',
] as const;
export type ConcernProposalState = (typeof CONCERN_PROPOSAL_STATES)[number];

/**
 * Derives the card state from the linked intent. A closed proposal is
 * recognised by its `error_code` on a `cancelled` intent; any other cancelled
 * intent was withdrawn. A `failed` intent with a not-run code is `not_run`;
 * any other failure is `failed`. A status this build does not know also reads
 * as `withdrawn`, which offers no action.
 */
export function deriveConcernProposalState(intent: { status: string; errorCode: string | null }): ConcernProposalState {
  switch (intent.status) {
    case 'cancelled': {
      const closed = parseWispClosedErrorCode(intent.errorCode);
      if (closed?.kind === 'record_only') return 'would_do';
      if (closed?.kind === 'refused') return 'refused';
      return 'withdrawn';
    }
    case 'pending_approval':
      return 'awaiting_approval';
    case 'approved':
    case 'executing':
      return 'accepted';
    case 'completed':
      return 'done';
    case 'failed':
      return wispNotRunReason(intent.errorCode) ? 'not_run' : 'failed';
    case 'rejected':
      return 'declined';
    case 'expired':
      return 'expired';
    default:
      return 'withdrawn';
  }
}

/**
 * W02 (C8): the verification a card shows. `null` unless the proposal is
 * `done`. The intent's written verdict (`wisp_verification`) wins; a value
 * this build does not know reads as `unknown`, never `held`. With no verdict,
 * the intent's fix watch decides: `pending`/`watching` → `checking`, any other
 * watch state → `unknown` (a watch that ended without a written verdict proves
 * nothing). With no watch: `not_checked` for an operation Wisp does not watch,
 * else `unknown` (the watch it should have had is missing).
 *
 * `watchState` is the raw `ai_agent_fix_watches.state` (`pending`, `watching`,
 * `recurred`, `held_qualified`, `inconclusive`, `cancelled`), or `null` with no
 * watch. `watchable` is `isWispWatchableOpKey(opKey)` for the intent.
 */
export function deriveProposalVerification(input: {
  state: ConcernProposalState;
  verdict: string | null;
  watchState: string | null;
  watchable: boolean;
}): ProposalVerification | null {
  if (input.state !== 'done') return null;
  if (input.verdict !== null) {
    return VERDICT_SET.has(input.verdict) ? (input.verdict as WispVerificationVerdict) : 'unknown';
  }
  if (input.watchState === 'pending' || input.watchState === 'watching') return 'checking';
  if (input.watchState !== null) return 'unknown';
  return input.watchable ? 'unknown' : 'not_checked';
}

/** The proposal linked to a concern, as the concern wire carries it. */
export interface ConcernProposal {
  intentId: string;
  state: ConcernProposalState;
  /** The intent's `action_name`. */
  actionName: string;
  /**
   * The intent's server-built `target_summary`: the audit signature (or, on a
   * refused row, the resolved device's name or a fixed placeholder). Not
   * written for a person; a card shows `actionLabel`.
   */
  targetSummary: string;
  /**
   * #12978: the action in a person's words. The label of the intent's approval
   * request when it has one (exactly what the approvals page shows), else
   * `buildActionLabel` over the stored action name and arguments. `null` only
   * from an older API that did not send it; a reader then falls back to
   * `targetSummary`.
   */
  actionLabel: string | null;
  /**
   * Who decided it: `'policy'` when Breeze's automation decided (policy, or an
   * automated approval lane); `'person'` when a person did (even if that user
   * was since deleted); `null` while undecided or when nobody decided
   * (expired, withdrawn, closed).
   */
  decidedBy: 'person' | 'policy' | null;
  /** The refusal code when `state` is `refused`, else `null`. */
  refusal: WispProposalRefusalCode | null;
  /** `status_changed_at`, else `created_at`, as ISO 8601. */
  at: string;
  /**
   * W02: whether the fix held, by `deriveProposalVerification`. Non-null only
   * when `state` is `done`. `null` also from an older API that did not send it.
   */
  verification: ProposalVerification | null;
  /**
   * W02: why an approved restart was not run (`wispNotRunReason` of the
   * intent's `error_code`). Non-null only when `state` is `not_run`. `null`
   * also from an older API, or a reason this build does not know.
   */
  notRun: WispNotRunReason | null;
}
