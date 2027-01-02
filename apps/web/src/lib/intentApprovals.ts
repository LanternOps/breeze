import {
  APPROVAL_TARGET_REMOVED_REASON,
  type AiApprovalScope,
  type ApprovalBatchScope,
} from '@breeze/shared';
import { fetchWithAuth } from '../stores/auth';
import {
  AssertionChallengeError,
  getApprovalAssertion,
  getBatchApprovalAssertion,
} from '../stores/authenticator';
import { announceApprovalsChanged, announcingDecision } from './approvalsChanged';
import { i18n } from './i18n';
import { ActionError, runAction } from './runAction';
import { showToast } from '../components/shared/Toast';

/** `refused`: the server accepted the approve but refused to apply it (the
 *  linked elevation's target could not be verified), so the request is now
 *  denied. Already shown to the user as an error with the server's reason. */
export type IntentDecisionOutcome =
  | 'decided'
  | 'needs_device'
  | 'not_sole_approver'
  | 'fresh_factor_required'
  | 'refused';

type DecideResponse = { stepUpGrantId?: unknown; enforcementStatus?: unknown; reason?: unknown } | null;

/** A 200 approve whose effect the server refused (see IntentDecisionOutcome). */
function isRefusedDecision(data: DecideResponse): boolean {
  return data?.enforcementStatus === 'refused';
}

/** One row's outcome inside a batch decide. `httpStatus < 300` means that row
 *  was actually decided; anything else is a per-row failure (409 lost race,
 *  410 expired, 403 lost authority) that did NOT stop the others. */
export interface BatchRowResult {
  id: string;
  httpStatus: number;
  body?: { error?: unknown; code?: unknown } | null;
}

/**
 * Outcome of a batch decide. The three non-`decided` variants are WHOLE-batch
 * refusals: nothing was decided, so the caller must leave every row in place.
 */
export type IntentBatchOutcome =
  | { outcome: 'decided'; results: BatchRowResult[] }
  | { outcome: 'needs_device' }
  | { outcome: 'batch_step_up' }
  | { outcome: 'batch_not_homogeneous'; offending: string[] }
  | { outcome: 'batch_too_large' }
  /** 403 `batch_scope_not_permitted`: a `cross_org` set from a session that
   *  is not a partner session. Nothing was decided; the cards are still
   *  decidable per organization. */
  | { outcome: 'batch_scope_not_permitted' }
  /** 403 `code: MFA_REQUIRED`: approving the set needs a session signed in
   *  with multi-factor authentication. A batch takes no authenticator code;
   *  each card can still be approved on its own with one. */
  | { outcome: 'batch_mfa_required' };

/**
 * Wraps any failure of the WebAuthn (Touch ID / Windows Hello) ceremony.
 *
 * Discriminating on WHERE the failure happened — not on the error's class — is
 * deliberate. `@simplewebauthn/browser` funnels every ceremony error through
 * `identifyAuthenticationError`, which returns a `WebAuthnError extends Error`;
 * the most common failure of all (user dismisses the sheet → `NotAllowedError`)
 * is therefore NOT a DOMException, so class-based checks miss it. Anything
 * thrown as a CeremonyError is guaranteed to have happened BEFORE any POST.
 */
export class CeremonyError extends Error {
  cause: unknown;
  constructor(cause: unknown) {
    super('Approval verification ceremony failed');
    this.name = 'CeremonyError';
    this.cause = cause;
  }
}

/**
 * True when the assertion ceremony failed because the viewer has no registered
 * approver device (the challenge carried no allowCredentials). That error is
 * raised by getApprovalAssertion itself, before `startAuthentication` runs, and
 * carries an exact `name`; a genuine cancelled/timed-out ceremony carries the
 * library's own name (`NotAllowedError`, `AbortError`, …) and must NOT match —
 * the caller aborts instead. Mirrors PamRespondModal's helper of the same name;
 * the outcome here is a "register a device" CTA rather than an L1 fallback,
 * because the sole-operator self-approve gate on the server (approvals.ts)
 * REQUIRES an L3 proof and refuses a proofless approve.
 */
export function isNoApproverDeviceError(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'NoApproverDeviceError';
}

/** Reads the route's bare machine token out of an ActionError body. The decide
 *  route answers `{ error: '<token>' }` with no `code`, which is also the field
 *  runAction's `friendly` hook is handed when `code` is absent. */
function errorToken(err: unknown): string | undefined {
  if (!(err instanceof ActionError)) return undefined;
  const body = err.body as { error?: unknown } | null | undefined;
  return typeof body?.error === 'string' ? body.error : undefined;
}

/**
 * A decide refusal body (a single decide's ActionError body, or one batch
 * row's body) for a request that closed because what it was for was removed:
 * the 410 "Expired" answer naming `reason: 'target_removed'`, or a 409
 * (`finalStatus: 'expired'`) naming it once the expiry reaper has closed the row.
 * An ordinary expiry names no reason.
 */
export function isTargetRemovedRefusal(body: unknown): boolean {
  return (body as { reason?: unknown } | null | undefined)?.reason === APPROVAL_TARGET_REMOVED_REASON;
}

/** Why a request can no longer be decided by this viewer. */
export type ClosedRequestKind = 'targetRemoved' | 'alreadyDecided' | 'expired' | 'notWaiting';

/**
 * Reads the refusal body the decide and the assertion-challenge routes give for
 * a request that is closed: `Expired`, `Already <status>` with a `finalStatus`,
 * or `Not found` once the request is no longer this viewer's to decide. Null
 * for any other refusal, such as a `digest_mismatch` or a device that moved.
 */
export function closedRequestKind(body: unknown): ClosedRequestKind | null {
  if (isTargetRemovedRefusal(body)) return 'targetRemoved';
  const refusal = body as { error?: unknown; finalStatus?: unknown } | null | undefined;
  if (refusal?.error === 'Expired') return 'expired';
  if (refusal?.error === 'Not found') return 'notWaiting';
  if (refusal?.error === 'diagnostic_access_device_moved') return null;
  return typeof refusal?.finalStatus === 'string' ? 'alreadyDecided' : null;
}

function closedRequestCopy(body: unknown): string | undefined {
  switch (closedRequestKind(body)) {
    case 'targetRemoved': return i18n.t('approvals:errors.targetRemoved');
    case 'alreadyDecided': return i18n.t('approvals:errors.alreadyDecided');
    case 'expired': return i18n.t('approvals:errors.expired');
    case 'notWaiting': return i18n.t('approvals:errors.notWaiting');
    default: return undefined;
  }
}

/** The server's L3 self-approve rejection (approvals.ts, 403). Same remedy as
 *  a missing authenticator: register a device — so it drives the same CTA. */
export function isStepUpRequired(err: unknown): boolean {
  return errorToken(err) === 'step_up_required';
}

/**
 * Topology M4-D3 (#6000): the decide route's 403 `step_up_required` with
 * `reason: 'fresh_mfa_required'` — the tool (today `diagnose_connectivity`)
 * is approved only by a hardware-backed factor asserted for THIS decision.
 * Unlike a missing authenticator, the viewer may simply retry the ceremony
 * with a platform passkey, so it maps to its own outcome.
 */
export function isFreshFactorRequired(err: unknown): boolean {
  if (!isStepUpRequired(err)) return false;
  const body = (err as ActionError).body as { reason?: unknown } | null | undefined;
  return body?.reason === 'fresh_mfa_required';
}

/** Tools whose approve must carry a fresh WebAuthn assertion (mirrors the API's FRESH_APPROVER_FACTOR_TOOLS). */
export const FRESH_APPROVER_FACTOR_TOOLS: ReadonlySet<string> = new Set(['diagnose_connectivity']);

/**
 * The decide handler re-derives sole-operator status at decide time (#2685) and
 * answers 403 `not_sole_approver` once the org has gained another eligible
 * approver since the intent was created. Unlike `step_up_required` there is no
 * remedy the viewer can apply: they are no longer allowed to decide their own
 * request at all, so this is terminal for this card — somebody else has to
 * approve it on the /approvals surface. The submission itself worked, so it
 * must never surface as the generic `decideFailed` copy.
 */
export function isNotSoleApprover(err: unknown): boolean {
  return errorToken(err) === 'not_sole_approver';
}

/**
 * Review finding #2: the decide-side twin of the raiser's org-wide-governance
 * gate (`decideApprovalRequest.ts`'s `canMutateOrgWideGovernance` check) — a
 * 403 answered when the decider holds `approvals:decide` but is
 * site/exact-device restricted, and the intent grants org-wide authority
 * (today: `manage_ai_agents:authorize_supervised_key`). Terminal, exactly like
 * `not_sole_approver`: no retry by this viewer can ever clear it, only
 * another, unrestricted approver deciding the card.
 */
export function isSiteCeiling(err: unknown): boolean {
  return errorToken(err) === 'site_ceiling';
}

/**
 * The decide route's 403 `{ error: 'MFA required', code: 'MFA_REQUIRED' }`: an
 * approve of a high-or-above action from a session that never completed
 * multi-factor authentication. Terminal for the session: only signing out and
 * back in with the second factor clears it, so retrying can never succeed.
 * Keyed on `code` (the `error` field is prose here), unlike the bare-token
 * helpers above.
 */
export function isSessionMfaRequired(err: unknown): boolean {
  if (!(err instanceof ActionError) || err.status !== 403) return false;
  const body = err.body as { code?: unknown } | null | undefined;
  return body?.code === 'MFA_REQUIRED' || err.code === 'MFA_REQUIRED';
}

/**
 * Whether the server takes an authenticator-app code from this account, so an
 * approve that needs a second factor can offer a code field. The server's
 * answer is `totpEnrolled` from `GET /users/me`: an authenticator app held as
 * the primary factor or as the backup beside a primary passkey. Before that
 * answer arrives, a TOTP primary is usable and an SMS primary or an account
 * with no MFA is not; anything else (a passkey primary, an enrolled account
 * with no recorded primary) is `undefined` until the server says.
 */
export function authenticatorCodeUsable(
  user: { mfaEnabled?: boolean; mfaMethod?: string | null; totpEnrolled?: boolean } | null | undefined,
): boolean | undefined {
  if (!user) return undefined;
  if (typeof user.totpEnrolled === 'boolean') return user.totpEnrolled;
  if (user.mfaEnabled === false || user.mfaMethod === 'sms') return false;
  if (user.mfaMethod === 'totp') return true;
  return undefined;
}

/** What a refused authenticator code sent with an approve means to the approver. */
export type DecisionCodeErrorKind = 'codeRejected' | 'codeThrottled' | 'codeUnavailable' | 'codeNotPermitted';

/**
 * Maps the approve route's refusals of an authenticator code sent with the
 * approve (routes/auth/helpers.ts `requireFreshMfaStepUp`), or null for any
 * other failure. Keyed on the machine `code` each of those refusals carries,
 * never on the status alone: the same approve can answer other 403/429/503s
 * (a decide refusal, the global rate limit, a saturated pool) after the code
 * was checked. Read only for an approve that carried a code:
 *   - 401 `invalid_credentials`: the code is wrong or was already used (each
 *     code is accepted once);
 *   - 429 `mfa_check_throttled`: too many codes tried in a short time;
 *   - 503 `mfa_check_unavailable`: codes cannot be checked right now;
 *   - 403 `mfa_method_not_permitted`: the MFA policy does not permit codes.
 */
export function decisionCodeErrorKind(err: unknown): DecisionCodeErrorKind | null {
  if (!(err instanceof ActionError)) return null;
  const body = err.body as { code?: unknown } | null | undefined;
  const code = body?.code ?? err.code;
  if (err.status === 401 && code === 'invalid_credentials') return 'codeRejected';
  if (err.status === 429 && code === 'mfa_check_throttled') return 'codeThrottled';
  if (err.status === 503 && code === 'mfa_check_unavailable') return 'codeUnavailable';
  if (err.status === 403 && code === 'mfa_method_not_permitted') return 'codeNotPermitted';
  return null;
}

/** A PAM decide refusal: the decider's access does not include the request's site. */
export function isSiteAccessDenied(err: unknown): boolean {
  return err instanceof ActionError && err.status === 403 && errorToken(err) === 'site_access_denied';
}

/** A decide refusal: the approver raised the request and cannot approve it. */
export function isSelfApprovalForbidden(err: unknown): boolean {
  return err instanceof ActionError && err.status === 403 && errorToken(err) === 'self_approval_forbidden';
}

/**
 * A 403 answered when a partner-wide intent is decided by someone without full partner
 * access. Terminal like `site_ceiling`: only a partner-level approver can decide the card.
 */
export function isApproverScopeRequired(err: unknown): boolean {
  return errorToken(err) === 'approver_scope_required';
}

/** A 403 answered when an organization's own approver decides an action that is the partner's (its invoice, its contract). */
export function isPartnerApproverRequired(err: unknown): boolean {
  return errorToken(err) === 'partner_approver_required';
}

/** Bare machine tokens the decide route emits in `error` (no `code`), mapped to
 *  translated copy. Without this the user is shown the literal token. Keys are
 *  spelled out as literals so the i18n key-usage scanner can see them. */
export function decideErrorCopy(token: string): string | undefined {
  if (token === 'step_up_required') return i18n.t('ai:aiApprovalDialog.noApproverDevice');
  if (token === 'not_sole_approver') return i18n.t('ai:aiApprovalDialog.notSoleApprover');
  if (token === 'site_ceiling') return i18n.t('ai:aiApprovalDialog.siteCeiling');
  if (token === 'approver_scope_required') return i18n.t('ai:aiApprovalDialog.approverScopeRequired');
  if (token === 'partner_approver_required') return i18n.t('ai:aiApprovalDialog.partnerApproverRequired');
  // runAction hands `friendly` the body `code` when present, so the MFA
  // refusal (prose `error`, machine `code`) arrives as its code.
  if (token === 'MFA_REQUIRED') return i18n.t('ai:aiApprovalDialog.mfaRequired');
  // The approve carried an authenticator code and the server did not accept
  // it (wrong, or already used: each code is accepted once).
  if (token === 'invalid_credentials') return i18n.t('ai:aiApprovalDialog.codeRejected');
  if (token === 'mfa_check_throttled') return i18n.t('approvals:errors.codeThrottled');
  if (token === 'mfa_check_unavailable') return i18n.t('approvals:errors.codeUnavailable');
  if (token === 'mfa_method_not_permitted') return i18n.t('approvals:errors.codeNotPermitted');
  // #13133: a critical approve that came without a fresh account re-auth.
  // The default for a caller that cannot collect one names where to go; every
  // surface with a re-auth field (the inbox, and #13279's chat approval card
  // and run card) passes `reauthRequiredMessage` with its own copy instead.
  if (token === 'reauth_required') return i18n.t('approvals:errors.reauthElsewhere');
  if (token === 'site_access_denied') return i18n.t('approvals:errors.siteAccessDenied');
  if (token === 'self_approval_forbidden') return i18n.t('approvals:errors.selfApprovalForbidden');
  // W03 (#5612): the decide route's 422 refusals of a submitted
  // acknowledgedPatterns set — the server re-derives (submitted ∩
  // strict_hits) and refuses either when the viewer may not acknowledge at
  // all, or when the submitted set doesn't cover every current strict hit.
  if (token === 'strict_acknowledgement_not_permitted') {
    return i18n.t('ai:scriptProposal.acknowledgeRequirement');
  }
  if (token === 'strict_acknowledgement_incomplete') {
    return i18n.t('ai:scriptProposal.acknowledgeIncomplete');
  }
  return undefined;
}

/** The server's whole-batch refusal (422): the set is no longer one decision.
 *  Terminal for the batch, but NOT for the cards — each can still be decided
 *  on its own, so the caller must leave every row on screen. */
export function isBatchNotHomogeneous(err: unknown): boolean {
  return errorToken(err) === 'batch_not_homogeneous';
}

/** The server's 400 `batch_too_large` (services/approvals/batchDecide.ts's
 *  `BATCH_MAX`). The client mirrors this cap in `ApprovalsInbox` (#4460) so
 *  the request is normally never sent, but a stale client bundle or a second
 *  tab that grew a group past the cap between renders can still reach the
 *  server — this is that defense-in-depth path, not the primary one. */
export function isBatchTooLarge(err: unknown): boolean {
  return errorToken(err) === 'batch_too_large';
}

/** The server's 403 `batch_scope_not_permitted`: a `cross_org` batch from a
 *  session that is not a partner session (`crossOrgBatchPermitted` in
 *  services/approvals/batchDecide.ts). Not a missing device and not a step-up:
 *  the remedy is to decide each organization's cards on their own. */
export function isBatchScopeNotPermitted(err: unknown): boolean {
  return errorToken(err) === 'batch_scope_not_permitted';
}

/**
 * The batch route's 401 `reauth_required`. On the SINGLE-card path this is a
 * WebAuthn proof rejection ("your scan failed, try again"); on the batch path
 * it is structural and permanent: `decideApprovalBatch` deliberately does not
 * plumb `reauthVerified`, so a set whose highest tier demands re-auth can never
 * clear the ladder no matter how many times it is retried. Same remedy as
 * `step_up_required` — decide the cards one at a time, where the re-auth is
 * collected per decision — so it maps to the same outcome and the same copy.
 * Without this it surfaced as "Verification was canceled or failed. Try again."
 * on a batch that can only ever fail: wrong blame, and a dead end.
 */
export function isBatchReauthRequired(err: unknown): boolean {
  return (
    err instanceof ActionError && err.status === 401 && errorToken(err) === 'reauth_required'
  );
}

/** Batch copy for the two whole-batch refusals, falling back to the single-card
 *  map. `step_up_required` MUST NOT reuse the single-card "register a device"
 *  copy: a batch 403s because the highest tier in the set outranks what one
 *  ceremony can clear, and the remedy is to decide the cards one at a time. */
export function batchDecideErrorCopy(token: string): string | undefined {
  // `reauth_required` shares the copy because it shares the remedy — see
  // isBatchReauthRequired.
  if (token === 'step_up_required' || token === 'reauth_required') {
    return i18n.t('approvals:errors.batchStepUp');
  }
  if (token === 'batch_not_homogeneous') return i18n.t('approvals:errors.batchNotHomogeneous');
  if (token === 'batch_too_large') return i18n.t('approvals:errors.batchTooLarge');
  if (token === 'batch_scope_not_permitted') {
    return i18n.t('approvals:errors.batchScopeNotPermitted');
  }
  if (token === 'MFA_REQUIRED') return i18n.t('approvals:errors.batchMfaRequired');
  return decideErrorCopy(token);
}

/**
 * How long a step-up grant minted by a decide response stays worth trying
 * before a fresh ceremony (#5601). Mirrors the server's own
 * `APPROVAL_DECIDE_GRANT_TTL_MS` (120 s — Todd's call, 2026-09-11), but on
 * this side it is only a LATENCY hint: it saves us attempting a grant we can
 * locally tell has gone stale. The server is the sole authority on whether a
 * grant is good (scope, expiry, device liveness, partner floor); one that
 * survives this check can still be refused with `step_up_required`, which the
 * retry below handles.
 */
const STEP_UP_GRANT_TTL_MS = 120_000;

/**
 * The most recent step-up grant a decide response minted (#5601), so a
 * follow-up approve inside the window can skip the WebAuthn ceremony.
 *
 * A single slot, not keyed by approval id: the server binds a grant to a
 * CONVERSATION, org and risk tier rather than to one approval row, so a grant
 * earned deciding one card is usually good for the next card of the same
 * conversation — which is the whole point.
 *
 * It is NOT good for every card: another chat, another org or a higher risk
 * tier is refused server-side, and this cache cannot tell those apart. That is
 * deliberate — the client does not re-implement the scope rules, it tries the
 * grant and lets the `step_up_required` retry fall back to a real ceremony.
 * Never treat a cached id as authority.
 */
let stepUpGrant: { id: string; expiresAt: number } | null = null;

function cachedStepUpGrantId(): string | undefined {
  if (!stepUpGrant) return undefined;
  if (stepUpGrant.expiresAt <= Date.now()) {
    stepUpGrant = null;
    return undefined;
  }
  return stepUpGrant.id;
}

/** Test-only reset of the module-level grant cache (#5601): it lives for the
 *  lifetime of the module, so without this a grant minted in one test would
 *  leak into the next. */
export function __resetStepUpGrantCacheForTests(): void {
  stepUpGrant = null;
}

/**
 * Decide the viewer's own fanned-out approval row for a Tier-3 action intent
 * (the inline chat self-approve, sole-operator case).
 *
 * Approve runs the WebAuthn (Touch ID / Windows Hello) ceremony first and
 * POSTs the proof — EXCEPT when `approvalScope` is `'supervised'` (#5600). The
 * 2026-08-05 supervised/four-eyes split moved the L3 sole-operator requirement
 * to `four_eyes` only: `decideApprovalRequest.ts` skips the assurance ladder
 * for a supervised self-decide under a non-enforcing partner policy, but ONLY
 * when no proof is presented (a presented proof is always verified, never
 * discarded). So a client that always attaches a proof makes the server always
 * run the ladder — which is why every supervised chat approve was still paying
 * a passkey ceremony. Supervised therefore POSTs prooflessly first; an
 * enforcing partner policy answers 403 `step_up_required`, and that — and only
 * that — triggers exactly ONE retry with the ceremony. `four_eyes` and any
 * unknown/absent scope keep the always-ceremony behaviour.
 *
 * #5601 layers onto that SAME optimistic-attempt machinery, for SUPERVISED
 * rows only. A supervised approve that holds a live step-up grant sends
 * `stepUpGrantId` on the optimistic attempt instead of going proofless — the
 * server treats a valid grant as equivalent to a fresh proof, which is what an
 * ENFORCING partner's step-up floor demands. A refused grant takes the
 * identical 403 `step_up_required` path: drop it, run the ceremony, retry
 * exactly once. The grant is only ever tried on the FIRST attempt, so the
 * whole function stays bounded at two POSTs.
 *
 * `four_eyes` NEVER sends a grant (Todd, 2026-09-11): it is the high-trust
 * path and keeps its per-approval passkey ceremony, and the server refuses a
 * grant there anyway. The cache is therefore only ever filled by, and spent
 * on, supervised approves.
 *
 * Deny needs no proof under any scope, skips the ceremony, and may carry the
 * optional reason collected by the approvals inbox.
 *
 * Returns 'needs_device' when no approver device is registered (before any
 * network write) or when the server answers `step_up_required` — the caller
 * should show a "register a device" CTA rather than retrying. Returns
 * 'not_sole_approver' when the server answers that token: the org gained
 * another eligible approver, so self-approval is off the table for good and the
 * caller should settle the card terminally rather than re-offer a button.
 * Returns 'refused' when the approve came back 200 but the server refused to
 * apply it (`enforcementStatus: 'refused'`): the request is denied, and the
 * refusal and its reason have already been toasted as an error. Throws
 * CeremonyError on a cancelled/failed ceremony (nothing was POSTed) and
 * ActionError on server rejection (runAction has already toasted the latter).
 *
 * The POST opts out of two defaults that would otherwise hide failures: it
 * skips fetchWithAuth's 401 refresh-and-replay (the assertion is single-use, so
 * a replay can only burn it again) and asks runAction to treat the 401 as a
 * real, toastable error — the decide route answers 401 for `assertion_failed`
 * and `reauth_required`, which are proof rejections, not session expiry.
 *
 * Toast copy comes from the shared `i18n` singleton (`./i18n`, a named
 * export) rather than a `useTranslation` hook — this is a non-component lib
 * helper. The `ai:` namespace prefix routes `i18n.t` to the aiApprovalDialog
 * keys added by Task 5 (`decideFailed` / `approvedToast` / `deniedToast`).
 */
export async function decideIntentApproval(
  approvalRequestId: string,
  decision: 'approve' | 'deny',
  reason?: string,
  approvalScope?: AiApprovalScope | null,
  /**
   * W03 (#5612): the STRICT pattern descriptions ticked on the
   * ScriptProposalApprovalCard. The server re-derives
   * (submitted ∩ strict_hits) itself — this is a request, not a grant — and
   * may answer 422 `strict_acknowledgement_not_permitted` /
   * `strict_acknowledgement_incomplete` (mapped by `decideErrorCopy` below).
   * A distinct 5th parameter, not folded into `approvalScope`: that slot is
   * already a heavily-tested positional argument (intentApprovals.test.ts,
   * intentApprovals.stepUpGrant.test.ts), so repurposing it would break both
   * suites for no reason — this is purely additive.
   */
  opts?: {
    acknowledgedPatterns?: string[];
    /**
     * Topology M4-D3 (#6000): the tool requires a FRESH hardware-backed
     * factor for this approval. Approve then always runs the ceremony first
     * (never the proofless optimistic attempt, never a cached step-up grant —
     * the server refuses both), and never caches a grant it mints.
     */
    freshFactor?: boolean;
    /**
     * #9658: the caller shows its own, more specific success toast (the
     * approvals inbox: "Approved {action} for {org}"), so skip the generic one
     * here — otherwise one click shows two. Errors and the refused-approve
     * toast are unaffected.
     */
    silentSuccess?: boolean;
    /**
     * A code from the approver's authenticator app, sent with an APPROVE only
     * (never a deny). The server verifies it once and counts it as the
     * decision's second factor. Never stored or logged here.
     */
    mfaCode?: string;
    /**
     * #13133: the approver's account password, sent with an APPROVE only. A
     * critical (L4) approve needs a fresh account re-authentication on top of
     * the approver-device proof; the server verifies this once
     * (`reauthPassword`, routes/approvals.ts) and otherwise answers 401
     * `reauth_required`. A code in `mfaCode` satisfies the same re-auth.
     * Never stored or logged here.
     */
    reauthPassword?: string;
    /** Called as the POST carrying `mfaCode` or `reauthPassword` is sent. Not called when the
     *  approve stops before any POST (a cancelled ceremony, no device). */
    onCodeSent?: () => void;
    /** The caller's own copy for a 403 MFA_REQUIRED, for a surface that
     *  offers its own remedy (the approvals inbox's code field). */
    mfaRequiredMessage?: string;
    /** The caller's own copy for a 401 `reauth_required`, for a surface that
     *  collects the re-auth itself (`ApprovalReauthEntry`). */
    reauthRequiredMessage?: string;
  },
): Promise<IntentDecisionOutcome> {
  const body: Record<string, unknown> = {};
  if (opts?.acknowledgedPatterns?.length) {
    body.acknowledgedPatterns = opts.acknowledgedPatterns;
  }
  // Only an APPROVE of a supervised row may go prooflessly; deny never carries
  // a proof anyway, and an unknown scope must fall back to the strict path.
  const freshFactor = opts?.freshFactor === true;
  const supervisedApprove = decision === 'approve' && approvalScope === 'supervised' && !freshFactor;
  const mfaCode = decision === 'approve' ? opts?.mfaCode?.trim() || undefined : undefined;
  // Not trimmed for sending: a password may legitimately start or end with a
  // space. Only an all-blank value counts as absent.
  const reauthPassword =
    decision === 'approve' && opts?.reauthPassword?.trim() ? opts.reauthPassword : undefined;
  // The server spends a code when it checks it, and counts each password
  // check against a per-user attempt limit, so an approve that carries either
  // is sent exactly once: no optimistic attempt to retry, and no grant.
  const carriesSecret = Boolean(mfaCode || reauthPassword);
  const optimisticApprove = supervisedApprove && !carriesSecret;
  // #5601: ONLY a supervised approve may spend a live step-up grant — it rides
  // the optimistic attempt in place of the proofless body, which is what lets
  // an enforcing partner's floor be met without a second passkey scan. Read
  // ONCE here so the retry below can never pick up a second grant and loop.
  const firstAttemptGrantId = optimisticApprove ? cachedStepUpGrantId() : undefined;

  /** Runs the ceremony into `body.proof`. Returns a terminal outcome when the
   *  viewer has no approver device; throws CeremonyError on a real failure. */
  const collectProof = async (): Promise<'needs_device' | null> => {
    try {
      body.proof = await getApprovalAssertion('/mobile/approvals', approvalRequestId);
      return null;
    } catch (err) {
      // No registered approver device → return the CTA signal instead of
      // POSTing. Unlike PamRespondModal, we do NOT submit without a proof:
      // the four_eyes self-approve gate requires L3.
      if (isNoApproverDeviceError(err)) return 'needs_device';
      // The challenge route answers a closed request (#13572: its target was
      // removed; or a colleague decided it) with the decide route's own
      // refusal. That is not a failed verification: report it exactly as the
      // decide refusal is reported (the toast runAction would show, then the
      // same ActionError), so every caller's handling of it applies. Nothing
      // was POSTed.
      const message = err instanceof AssertionChallengeError ? closedRequestCopy(err.body) : undefined;
      if (err instanceof AssertionChallengeError && message) {
        showToast({ type: 'error', message });
        announceApprovalsChanged();
        throw new ActionError(message, err.status, undefined, err.body);
      }
      throw new CeremonyError(err);
    }
  };

  if (decision === 'approve' && !supervisedApprove) {
    // four_eyes / unknown scope: always a fresh ceremony, never a grant.
    const noDevice = await collectProof();
    if (noDevice) return noDevice;
  } else if (supervisedApprove && carriesSecret) {
    // Supervised with a code or password: the one POST carries a proof when the viewer
    // has an approver device (an enforcing policy needs one, and the code
    // cannot be resent after a step-up refusal), and goes proofless otherwise.
    // A 'needs_device' result here only means the POST goes without a proof.
    await collectProof();
  } else if (firstAttemptGrantId) {
    // #5601: supervised with a live grant — present it instead of going
    // proofless, so an enforcing partner's floor is met without a scan.
    body.stepUpGrantId = firstAttemptGrantId;
  } else if (decision === 'deny' && reason?.trim()) {
    body.reason = reason.trim();
  }

  // The supervised optimistic attempt runs OUTSIDE runAction so a 403
  // `step_up_required` can be retried silently: runAction toasts every failure
  // it sees, and telling the user "register a device" a beat before the
  // approval succeeds would be a lie. Whatever response survives this block is
  // handed to runAction untouched (the token is read off a clone, so the body
  // is still unconsumed) — success toast, error toast and outcome mapping all
  // stay in exactly one place.
  if (mfaCode) body.reauthMfaCode = mfaCode;
  if (reauthPassword) body.reauthPassword = reauthPassword;

  let settledResponse: Response | undefined;
  if (optimisticApprove) {
    let firstAttempt: Response;
    try {
      // runaction-exempt: the optimistic proofless attempt (#5600). runAction
      // toasts every failure it sees, and a 403 `step_up_required` here is
      // RETRIED with the ceremony — toasting "register a device" a beat before
      // the approval succeeds would be a lie. Nothing is swallowed: every other
      // response is handed to the runAction call below untouched, and the catch
      // below reproduces runAction's own transport-error toast.
      firstAttempt = await fetchWithAuth(`/mobile/approvals/${approvalRequestId}/approve`, {
        method: 'POST',
        body: JSON.stringify(body),
        skipUnauthorizedRetry: true,
      });
    } catch {
      // A THROW (network failure, a lapsed refresh in fetchWithAuth) never
      // reaches runAction on this branch, so reproduce its own transport-error
      // shape here rather than letting the rejection escape untoasted — the
      // one failure mode this optimistic attempt could otherwise report only
      // as inline card text. Never retried: the POST may have been received.
      const message = i18n.t('ai:aiApprovalDialog.decideFailed');
      showToast({ message, type: 'error' });
      throw new ActionError(message, 0);
    }
    if (firstAttempt.status === 403) {
      const token = await firstAttempt
        .clone()
        .json()
        .then((data: unknown) =>
          data && typeof data === 'object' ? (data as { error?: unknown }).error : undefined,
        )
        .catch(() => undefined);
      if (token === 'step_up_required') {
        // Enforcing partner authenticator policy (#5600), or a grant the
        // server refused — expired, out of scope, or minted by a since-revoked
        // device (#5601). Either way the step-up floor stands and the viewer
        // can satisfy it: exactly one retry, with a real ceremony.
        //
        // The grant is dropped from BOTH the cache and the body. Leaving it on
        // the body would send a credential we already know is refused
        // alongside the new proof, and leaving it cached would re-offer it on
        // the next card — one refusal is enough to know it is spent.
        if (firstAttemptGrantId) {
          stepUpGrant = null;
          delete body.stepUpGrantId;
        }
        const noDevice = await collectProof();
        if (noDevice) return noDevice;
      } else {
        settledResponse = firstAttempt;
      }
    } else {
      settledResponse = firstAttempt;
    }
  }

  try {
    const data = await announcingDecision(runAction<DecideResponse>({
      // Kept inline rather than hoisted: the no-silent-mutations guard walks
      // parents for an enclosing runAction call, so a hoisted thunk reads as an
      // unwrapped mutation even when passed straight in. `settledResponse` is
      // the optimistic attempt above, already made and still unread.
      request: () => {
        if (settledResponse) return Promise.resolve(settledResponse);
        if (carriesSecret) opts?.onCodeSent?.();
        return fetchWithAuth(`/mobile/approvals/${approvalRequestId}/${decision}`, {
          method: 'POST',
          body: JSON.stringify(body),
          skipUnauthorizedRetry: true,
        });
      },
      errorFallback: i18n.t('ai:aiApprovalDialog.decideFailed'),
      // NO onUnauthorized here, deliberately. `treatUnauthorizedAsError` makes
      // runAction skip its 401 branch entirely, so the callback would be dead
      // code — and worse than dead: this route answers 401 for `assertion_failed`
      // and `reauth_required`, which are WebAuthn PROOF rejections, not session
      // expiry. Wiring a /login redirect here would bounce a user out of the app
      // because their fingerprint scan failed.
      treatUnauthorizedAsError: true,
      // A fresh-factor refusal is a retryable scan, not "register a device".
      friendly: (token: string, _message: string, body?: unknown) => {
        const closed = closedRequestCopy(body);
        if (closed) return closed;
        if (token === 'MFA_REQUIRED' && opts?.mfaRequiredMessage) return opts.mfaRequiredMessage;
        if (token === 'reauth_required' && opts?.reauthRequiredMessage) return opts.reauthRequiredMessage;
        // A refused password shares the code's `invalid_credentials` token, but
        // "each code works once" would be the wrong remedy for it.
        if (token === 'invalid_credentials' && reauthPassword && !mfaCode) {
          return i18n.t('approvals:errors.passwordRejected');
        }
        if (freshFactor && token === 'step_up_required') return i18n.t('ai:aiApprovalDialog.freshFactorRequired');
        return decideErrorCopy(token);
      },
      // A surface with its own copy for `reauth_required` opens the field and says
      // it there: a toast would cover that field.
      suppressErrorToast: (status, _code, refusal) =>
        status === 401 && Boolean(opts?.reauthRequiredMessage)
        && (refusal as { error?: unknown } | null | undefined)?.error === 'reauth_required',
      // No success toast for a refused approve: it is reported as an error
      // below, never as "approved".
      successMessage: (result) =>
        isRefusedDecision(result) || opts?.silentSuccess
          ? ''
          : decision === 'approve'
            ? i18n.t('ai:aiApprovalDialog.approvedToast')
            : i18n.t('ai:aiApprovalDialog.deniedToast'),
    }));
    if (isRefusedDecision(data)) {
      const reason = typeof data?.reason === 'string' && data.reason.trim() ? data.reason.trim() : undefined;
      showToast({
        type: 'error',
        message: i18n.t('ai:aiApprovalDialog.refusedToast'),
        ...(reason ? { detail: reason } : {}),
      });
      return 'refused';
    }
    // #5601: a genuine ceremony on a SUPERVISED decide (an enforcing partner
    // forced one via the retry above) may have minted a reusable grant. Cache
    // it so the NEXT card of this conversation skips the scan. A supervised
    // L1 decide mints none, and a four_eyes decide never mints one — the
    // server does not, and even if it did the cache must stay supervised-only.
    if (supervisedApprove && typeof data?.stepUpGrantId === 'string') {
      stepUpGrant = { id: data.stepUpGrantId, expiresAt: Date.now() + STEP_UP_GRANT_TTL_MS };
    }
  } catch (err) {
    // Whatever authority we were relying on is no good any more — never let a
    // cached grant outlive it.
    if (err instanceof ActionError && (err.status === 401 || err.status === 403)) {
      stepUpGrant = null;
    }
    // Only a caller that asked for the fresh-factor path handles this outcome;
    // everyone else (e.g. the approvals inbox) keeps the pre-existing mapping.
    if (freshFactor && isFreshFactorRequired(err)) return 'fresh_factor_required';
    if (isStepUpRequired(err)) return 'needs_device';
    if (isNotSoleApprover(err)) return 'not_sole_approver';
    throw err;
  }

  return 'decided';
}

/**
 * Decide MANY approval cards with ONE WebAuthn ceremony (P2-2, #4189).
 *
 * A scheduled sweep proposes one intent — and one card — per device, so a
 * fleet-wide finding lands in the inbox as N identical cards. Approving them
 * one at a time means N Touch ID / Windows Hello prompts for what is, to the
 * human, a single decision.
 *
 * Safety rests entirely on the server's homogeneity rule
 * (`services/approvals/batchDecide.ts`): every row must still be pending,
 * fanned out to this user, linked to a SUPERVISED agent-originated intent, and
 * in the same `(orgId, actionToolName, action)` group. The caller must only
 * ever offer a batch the server would accept — the UI grouping predicate
 * mirrors that rule — but the server re-derives it from fresh rows regardless,
 * and answers 422 for the whole set rather than partially deciding one the
 * approver may have misread.
 *
 * Returns per-row outcomes on a 200; the five refusal variants mean NOTHING
 * was decided:
 *   - `needs_device`      — no registered approver device (no POST happened)
 *   - `batch_step_up`     — 403 `step_up_required` OR 401 `reauth_required`:
 *                           the tier ceiling this batch would have to clear is
 *                           above what one ceremony can, so these cards must be
 *                           decided individually (where re-auth is collected
 *                           per decision)
 *   - `batch_not_homogeneous` — 422: the set drifted (a row was decided
 *                           elsewhere, an intent settled); the cards remain
 *                           individually decidable
 *   - `batch_too_large`   — 400: the set exceeds `BATCH_MAX`. The caller
 *                           (`ApprovalsInbox`) mirrors this cap client-side
 *                           (#4460) and refuses before calling in, so this
 *                           only fires on a stale bundle or a drifted group —
 *                           the cards remain individually decidable
 *   - `batch_scope_not_permitted` — 403: a `cross_org` set from a session
 *                           that is not a partner session; the cards remain
 *                           decidable per organization
 *
 * Deny skips the ceremony (no proof required) and carries the ONE reason the
 * group collected. Throws CeremonyError on a cancelled/failed ceremony (nothing
 * was POSTed) and ActionError on any other server rejection.
 */
export async function decideIntentApprovalBatch(
  approvalRequestIds: string[],
  decision: 'approve' | 'deny',
  reason?: string,
  /** `cross_org` (one ceremony across a partner's orgs, allowlisted actions
   *  only) must reach BOTH the challenge and the decide: the server folds it
   *  into the challenge key. Omitted or `same_org` sends exactly the
   *  pre-scope request bodies. */
  scope?: ApprovalBatchScope,
): Promise<IntentBatchOutcome> {
  // The server's spelling: the decision is part of what the batch challenge is
  // cryptographically bound to, not a UI label.
  const serverDecision = decision === 'approve' ? 'approved' : 'denied';
  const crossOrg = scope === 'cross_org';
  const body: Record<string, unknown> = {
    approvalRequestIds,
    decision: serverDecision,
  };
  if (crossOrg) body.scope = 'cross_org';

  if (decision === 'approve') {
    try {
      body.proof = crossOrg
        ? await getBatchApprovalAssertion(
            '/mobile/approvals',
            approvalRequestIds,
            serverDecision,
            'cross_org',
          )
        : await getBatchApprovalAssertion('/mobile/approvals', approvalRequestIds, serverDecision);
    } catch (err) {
      // Same CTA signal as the single-card path — the self-approve gate
      // requires an L3 proof, so we never POST a proofless approve.
      if (isNoApproverDeviceError(err)) return { outcome: 'needs_device' };
      // The batch challenge route re-validates the set BEFORE minting, so a
      // drifted set is refused here rather than at the decide call. Reporting
      // it as a ceremony failure would tell the approver their fingerprint
      // scan failed when in fact the cards moved.
      if (err instanceof AssertionChallengeError) {
        if (err.token === 'batch_not_homogeneous') {
          // Issue #4459: the challenge route re-validates BEFORE minting, so
          // an approve's drift is usually caught here rather than at decide —
          // `err.offending` is the same server-computed id list, now carried
          // through `AssertionChallengeError` instead of being discarded.
          return { outcome: 'batch_not_homogeneous', offending: err.offending ?? [] };
        }
        if (err.token === 'step_up_required') return { outcome: 'batch_step_up' };
        // Same BATCH_MAX check the decide call would hit (loadHomogeneousBatch
        // runs it before minting a challenge too) — reported here rather than
        // falling through to CeremonyError below, which would tell the
        // approver their fingerprint scan failed when no ceremony ran at all.
        if (err.token === 'batch_too_large') return { outcome: 'batch_too_large' };
        // Refused before minting for a non-partner session: no ceremony ran,
        // and no device is missing — its own outcome, never CeremonyError.
        if (err.token === 'batch_scope_not_permitted') {
          return { outcome: 'batch_scope_not_permitted' };
        }
        // Refused before minting: the session has no second factor. No
        // ceremony ran, so it is never reported as a failed verification.
        if (err.status === 403 && err.code === 'MFA_REQUIRED') return { outcome: 'batch_mfa_required' };
      }
      throw new CeremonyError(err);
    }
  } else if (reason?.trim()) {
    body.reason = reason.trim();
  }

  try {
    const data = await announcingDecision(runAction<{ results?: BatchRowResult[] } | null>({
      // Inline, not hoisted: the no-silent-mutations guard walks parents for an
      // enclosing runAction call, so a hoisted thunk reads as an unwrapped
      // mutation even when passed straight in.
      request: () =>
        fetchWithAuth('/mobile/approvals/batch/decide', {
          method: 'POST',
          body: JSON.stringify(body),
          skipUnauthorizedRetry: true,
        }),
      errorFallback: i18n.t('ai:aiApprovalDialog.decideFailed'),
      // Same reasoning as the single-card decide: this route answers 401 for
      // `assertion_failed` / `reauth_required`, which are proof rejections, not
      // session expiry — a /login redirect here would bounce a user out of the
      // app because their fingerprint scan failed.
      treatUnauthorizedAsError: true,
      friendly: batchDecideErrorCopy,
      // A 200 can still carry per-row failures, and those are reported INLINE
      // on the rows that survived. Toasting "Approved" over a partial result
      // would overstate what happened, so the toast fires only when every row
      // was decided; an empty string is runAction's own "no toast" signal.
      successMessage: (result) => {
        const rows = result?.results ?? [];
        if (rows.length === 0 || rows.some((row) => row.httpStatus >= 300)) return '';
        // Paper cut: this toast used to read the singular "Action
        // approved"/"Action denied" no matter how many cards the batch
        // decided. Passing `count` selects the `_one`/`_other` plural form
        // (see ai.json) — the base key with no `count` is unaffected, so the
        // single-card `decideIntentApproval` path above keeps its original
        // copy.
        return decision === 'approve'
          ? i18n.t('ai:aiApprovalDialog.approvedToast', { count: rows.length })
          : i18n.t('ai:aiApprovalDialog.deniedToast', { count: rows.length });
      },
    }));
    return {
      outcome: 'decided',
      results: Array.isArray(data?.results) ? data.results : [],
    };
  } catch (err) {
    if (isBatchNotHomogeneous(err)) {
      const offending = (err as ActionError).body as { offending?: unknown } | null | undefined;
      return {
        outcome: 'batch_not_homogeneous',
        offending: Array.isArray(offending?.offending)
          ? offending.offending.filter((id): id is string => typeof id === 'string')
          : [],
      };
    }
    if (isStepUpRequired(err) || isBatchReauthRequired(err)) {
      return { outcome: 'batch_step_up' };
    }
    if (isBatchTooLarge(err)) {
      return { outcome: 'batch_too_large' };
    }
    if (isBatchScopeNotPermitted(err)) {
      return { outcome: 'batch_scope_not_permitted' };
    }
    if (isSessionMfaRequired(err)) return { outcome: 'batch_mfa_required' };
    throw err;
  }
}
