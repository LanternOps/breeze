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
 * Two lists name what a person may store:
 *  - selectable (`ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS`): chosen with no
 *    step-up and no flag;
 *  - built (`ASSESSMENT_AUTONOMY_BUILT_LEVELS`): may be stored on a grant.
 *    `act_within_policy` is built but is offered per request by the server
 *    (step-up, availability), not listed as selectable.
 * A level that is not built cannot be stored.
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

/** The levels chosen with no step-up and no flag. Widened only when a level is built and needs neither. */
export const ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS = ['record_only', 'ask'] as const satisfies readonly AssessmentAutonomyLevel[];
export type SelectableAssessmentAutonomyLevel = (typeof ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS)[number];

/**
 * W03b: the levels that may be stored on a grant. `act_within_policy` is
 * stored only when the server offers it for the request (step-up + availability).
 */
export const ASSESSMENT_AUTONOMY_BUILT_LEVELS = ['record_only', 'ask', 'act_within_policy'] as const satisfies readonly AssessmentAutonomyLevel[];
export type BuiltAssessmentAutonomyLevel = (typeof ASSESSMENT_AUTONOMY_BUILT_LEVELS)[number];

const LEVEL_SET: ReadonlySet<unknown> = new Set(ASSESSMENT_AUTONOMY_LEVELS);
const SELECTABLE_SET: ReadonlySet<unknown> = new Set(ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS);
const BUILT_SET: ReadonlySet<unknown> = new Set(ASSESSMENT_AUTONOMY_BUILT_LEVELS);

/** True for a level that is built (may be stored), whether or not it is selectable. */
export function isBuiltAssessmentAutonomyLevel(value: unknown): value is BuiltAssessmentAutonomyLevel {
  return BUILT_SET.has(value);
}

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

/**
 * W03b: the decision record of an unattended attempt, stored in
 * `action_intents.wisp_unattended_reason` (at most `WISP_UNATTENDED_REASON_MAX`
 * characters). `authorized` = Breeze's policy accepted the fix unattended.
 * `person:<why>` = handed to a person; `sample:<why>` = handed to a person as
 * part of the ask sample.
 */
export const WISP_UNATTENDED_AUTHORIZED = 'authorized';
export const WISP_UNATTENDED_PERSON_PREFIX = 'person:';
export const WISP_UNATTENDED_SAMPLE_PREFIX = 'sample:';
export const WISP_UNATTENDED_REASON_MAX = 200;

/**
 * W03b: every reason the unattended-eligibility function can give for handing
 * a proposal to a person (or withholding it), in the order it checks them.
 */
export const WISP_UNATTENDED_REFUSAL_REASONS = [
  'availability:off', 'availability:org_not_listed',
  'shape:not_assessment', 'shape:op_key', 'shape:tier', 'shape:not_supervised', 'shape:device_count',
  'shape:scope_mismatch', 'shape:service_name', 'shape:agent_service', 'shape:macos', 'shape:classification',
  'run:not_assessment', 'run:not_shadow', 'run:stopped', 'run:slot_used',
  'kill:engaged', 'kill:epoch_changed',
  'partner:wisp_off', 'agent:disabled', 'agent:changed',
  'policy:not_allowed', 'policy:service_not_listed',
  'grant:paused', 'grant:ended', 'grant:revision_changed', 'grant:level', 'grant:outside_ceiling',
  'standing:warn', 'standing:refuse',
  'promotion:none', 'promotion:revoked', 'promotion:baseline_replaced', 'promotion:adverse_after', 'promotion:changed',
  'blocked',
  'history:pending', 'history:unresolved', 'history:too_recent', 'history:ownership_changed',
  'device:repeat_24h',
  'cap:fleet_too_small', 'cap:fleet', 'cap:day',
  'device:gone', 'device:offline',
  'observation:none', 'observation:not_stopped', 'observation:stale', 'observation:future',
  'observation:auto_restart', 'observation:tie',
  'level:recorded',
] as const;
export type WispUnattendedRefusalReason = (typeof WISP_UNATTENDED_REFUSAL_REASONS)[number];
/** The plan's name (W03b Task 1) for {@link WISP_UNATTENDED_REFUSAL_REASONS}: the same array. */
export const WISP_UNATTENDED_REASONS = WISP_UNATTENDED_REFUSAL_REASONS;

/** W03b: reasons only the claim (the last check before sending) gives. */
export const WISP_CLAIM_REFUSAL_REASONS = [
  'claim:scope_mismatch', 'claim:org_mismatch', 'claim:not_claimed', 'lease_expired',
  'release:digest', 'release:tier', 'release:registry', 'release:guardrail', 'release:permission', 'release:other',
] as const;

/** W03b: why an authorised attempt was withdrawn before anything was sent. */
export type WispWithdrawalReason = WispUnattendedRefusalReason | (typeof WISP_CLAIM_REFUSAL_REASONS)[number] | 'other';

export const WISP_WITHDRAWAL_REASONS: readonly WispWithdrawalReason[] = [
  ...WISP_UNATTENDED_REFUSAL_REASONS,
  ...WISP_CLAIM_REFUSAL_REASONS,
  'other',
];

const WITHDRAWAL_REASON_SET: ReadonlySet<string> = new Set(WISP_WITHDRAWAL_REASONS);

/** `error_code` prefix of an authorised attempt withdrawn before sending; the reason follows it. */
export const WISP_WITHDRAWN_ERROR_PREFIX = 'wisp_withdrawn:';
/** `error_code` of an authorised attempt that could not be delivered to the device (nothing was sent). */
export const WISP_NOT_DELIVERED_ERROR_CODE = 'wisp_not_delivered';

export function wispWithdrawnErrorCode(reason: WispWithdrawalReason): string {
  return `${WISP_WITHDRAWN_ERROR_PREFIX}${reason}`;
}

/**
 * Reads a withdrawn attempt's `error_code`. A reason this build does not know
 * reads as `other`, so a newer writer never breaks an older reader. `null` when
 * the code is not a withdrawal.
 */
export function parseWispWithdrawnErrorCode(errorCode: string | null): WispWithdrawalReason | null {
  if (!errorCode?.startsWith(WISP_WITHDRAWN_ERROR_PREFIX)) return null;
  const suffix = errorCode.slice(WISP_WITHDRAWN_ERROR_PREFIX.length);
  return WITHDRAWAL_REASON_SET.has(suffix) ? (suffix as WispWithdrawalReason) : 'other';
}

/**
 * W02 (C8) and W03b: why a proposal in state `not_run` was not run.
 *  - `service_running` / `unconfirmed`: refused at release (W02);
 *  - `withdrawn`: an authorised attempt withdrawn before sending (W03b);
 *  - `not_sent`: an authorised attempt that could not be delivered (W03b).
 */
export type WispNotRunReason = 'service_running' | 'unconfirmed' | 'withdrawn' | 'not_sent';

/** The not-run reason an intent's `error_code` names, or `null` for any other code. */
export function wispNotRunReason(errorCode: string | null): WispNotRunReason | null {
  if (errorCode === WISP_SERVICE_RUNNING_ERROR_CODE) return 'service_running';
  if (errorCode === WISP_SERVICE_UNCONFIRMED_ERROR_CODE) return 'unconfirmed';
  if (errorCode?.startsWith(WISP_WITHDRAWN_ERROR_PREFIX)) return 'withdrawn';
  if (errorCode === WISP_NOT_DELIVERED_ERROR_CODE) return 'not_sent';
  return null;
}

/**
 * What a concern card shows about the proposal linked to it. `not_run` (W02, W03b):
 * approved, then not run: refused at release because monitoring did not show
 * the service stopped, withdrawn before sending, or not delivered. Nothing
 * was sent.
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
 * recognised by its `error_code` on a `cancelled` intent; a `cancelled`
 * intent with a `wisp_withdrawn:` code is `not_run` (W03b, checked before the
 * generic fallback); any other cancelled intent was withdrawn. A `failed`
 * intent with a not-run code (including `wisp_not_delivered`) is `not_run`;
 * any other failure is `failed`. A status this build does not know also reads
 * as `withdrawn`, which offers no action.
 */
export function deriveConcernProposalState(intent: { status: string; errorCode: string | null }): ConcernProposalState {
  switch (intent.status) {
    case 'cancelled': {
      const closed = parseWispClosedErrorCode(intent.errorCode);
      if (closed?.kind === 'record_only') return 'would_do';
      if (closed?.kind === 'refused') return 'refused';
      if (parseWispWithdrawnErrorCode(intent.errorCode) !== null) return 'not_run';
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

/** W03b: where an unattended (policy-authorised) attempt stands. */
export const WISP_ATTEMPT_PHASES = ['authorized', 'sent', 'withdrawn', 'not_sent', 'unconfirmed'] as const;
export type WispAttemptPhase = (typeof WISP_ATTEMPT_PHASES)[number];

export interface WispConcernAttempt {
  phase: WispAttemptPhase;
  /** Non-null only for phase `withdrawn`. */
  reason: WispWithdrawalReason | null;
}

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'expired']);

/**
 * W03b: the attempt phase of a policy-authorised Wisp row. `null` unless the
 * row is a Wisp assessment decided by policy with decision record `authorized`.
 */
export function deriveConcernAttempt(intent: {
  status: string;
  decidedVia: string | null;
  triggerKind: string | null;
  errorCode: string | null;
  wispDispatch: string | null;
  wispCommandId: string | null;
  wispUnattendedReason: string | null;
}): WispConcernAttempt | null {
  if (intent.triggerKind !== 'wisp_assessment') return null;
  if (intent.decidedVia !== 'policy') return null;
  if (intent.wispUnattendedReason !== WISP_UNATTENDED_AUTHORIZED) return null;
  if (intent.status === 'approved') return { phase: 'authorized', reason: null };
  if (intent.status === 'executing') return { phase: 'sent', reason: null };
  if (intent.status === 'cancelled') {
    const reason = parseWispWithdrawnErrorCode(intent.errorCode);
    if (reason !== null) return { phase: 'withdrawn', reason };
  }
  if (intent.status === 'failed' && intent.errorCode === WISP_NOT_DELIVERED_ERROR_CODE) {
    return { phase: 'not_sent', reason: null };
  }
  if (TERMINAL_STATUSES.has(intent.status) && intent.wispDispatch === 'indeterminate') {
    return { phase: 'unconfirmed', reason: null };
  }
  if ((intent.status === 'completed' || intent.status === 'failed') && intent.wispDispatch === 'dispatched') {
    return { phase: 'sent', reason: null };
  }
  return { phase: intent.wispCommandId ? 'sent' : 'authorized', reason: null };
}

/**
 * W03b (D3a): the agent's own service names, compared lower-cased. Mirror of
 * `apps/api/src/services/wisp/serviceProof.ts` AGENT_OWN_SERVICE_NAMES.
 */
export const WISP_AGENT_OWN_SERVICE_NAMES = ['breezeagent', 'breeze-agent', 'com.breeze.agent'] as const;
export const WISP_SERVICE_NAME_MAX = 256;
export const WISP_RESTART_SERVICE_NAMES_MAX = 20;
/** systemd unit suffixes that are not a service; a restart list may not name one. */
export const WISP_SYSTEMD_NON_SERVICE_UNIT_SUFFIXES = [
  '.socket', '.timer', '.mount', '.target', '.path', '.slice', '.scope', '.device', '.swap', '.automount',
] as const;

/**
 * Path separators, wildcards, and every Unicode control (`Cc`: C0, DEL, C1)
 * or format (`Cf`: zero-width, bidirectional and other invisible) character.
 * Format characters are refused with the controls: a person reading the list
 * cannot see them, so `Spooler` and `Spooler` + U+200B would read alike.
 */
const SERVICE_NAME_FORBIDDEN = /[\p{Cc}\p{Cf}/\\*?[\]]/u;
const OWN_NAME_SET: ReadonlySet<string> = new Set(WISP_AGENT_OWN_SERVICE_NAMES);

/**
 * W03b (D3a): whether `name` is a literal service name Wisp may be told to
 * restart: 1 to 256 characters, no leading or trailing whitespace, no path
 * separators, Unicode control or format characters or wildcards, never the agent's own service,
 * and (unless `systemd` is false) no systemd unit suffix other than `.service`.
 * The list entries' platform is unknown, so the systemd rule defaults on.
 */
export function isWispLiteralServiceName(name: string, opts?: { systemd?: boolean }): boolean {
  if (name.length < 1 || name.length > WISP_SERVICE_NAME_MAX) return false;
  if (name !== name.trim()) return false;
  if (SERVICE_NAME_FORBIDDEN.test(name)) return false;
  const lower = name.toLowerCase();
  if (opts?.systemd !== false && WISP_SYSTEMD_NON_SERVICE_UNIT_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return false;
  if (OWN_NAME_SET.has(lower)) return false;
  if (lower.endsWith('.service') && OWN_NAME_SET.has(lower.slice(0, -'.service'.length))) return false;
  return true;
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
  /**
   * W03b: where a policy-decided Wisp attempt stands (`deriveConcernAttempt`).
   * Non-null only for a policy-decided Wisp row; `null` also from an older API.
   * `reason` is non-null only for phase `withdrawn`.
   */
  attempt: WispConcernAttempt | null;
}
