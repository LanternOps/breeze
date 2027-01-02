import { scrollWithinNearest } from '@/lib/scrollWithin';
import '@/lib/i18n';
import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { AlertTriangle, Bot, Check, CheckCheck, Layers, Loader2, Search, ShieldCheck, X } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';
import {
  AI_AGENT_ACTING_KINDS,
  APPROVAL_BATCH_MAX,
  type AiAgentGraduationDto,
  type AiAgentGraduationRowDto,
  type AiAgentKind,
  type AiApprovalScope,
  type ApprovalBatchScope,
} from '@breeze/shared';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useEventStream } from '@/hooks/useEventStream';
import {
  CeremonyError,
  decideIntentApproval,
  decideIntentApprovalBatch,
  isNoApproverDeviceError,
  isNotSoleApprover,
  isSiteCeiling,
  isApproverScopeRequired,
  isPartnerApproverRequired,
  isSessionMfaRequired,
  isStepUpRequired,
  decisionCodeErrorKind,
  authenticatorCodeUsable,
  closedRequestKind,
  isSelfApprovalForbidden,
  isSiteAccessDenied,
  isTargetRemovedRefusal,
  type BatchRowResult,
} from '@/lib/intentApprovals';
import { announceApprovalsChanged, claimApprovalsChanged } from '@/lib/approvalsChanged';
import { loginPathWithNext } from '@/lib/authScope';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { markHistoryEntry } from '@/lib/replaceUrl';
import { setHashParams, useHashParam } from '@/lib/useHashParam';
import { useHashState } from '@/lib/useHashState';
import { usePageHistory } from '@/lib/usePageHistory';
import { ActionError, runAction } from '@/lib/runAction';
import { formatDateTime, formatRelativeTime as formatAge } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { formatRelativeTime } from '@/lib/utils';
import { fetchAndApplyPreferences, fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useAiAgentsPolicyDecideGate } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';
import ApprovalParameters from '../ai/ApprovalParameters';
import ScriptProposalApprovalCard from '../ai/ScriptProposalApprovalCard';
import RecentApprovals from './RecentApprovals';
import { ApproverAssuranceNotice } from './ApproverAssuranceNotice';
import { useApproverDeviceState } from './useApproverDeviceState';
import { ApprovalMfaCodeField } from './ApprovalMfaCodeField';
import { ApprovalReauthEntry, type ApprovalReauthMode } from './ApprovalReauthField';
import {
  approvalReauthDecideOpts,
  approvalReauthModes,
  approvalReauthSecret,
  reauthPasswordErrorKind,
  type ApprovalReauthSecret,
} from '@/lib/approvalReauth';
import { RegisterApproverDeviceLink } from './RegisterApproverDeviceLink';
import { badgeClass } from '../aiAgents/statusBadge';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EmptyState } from '../shared/EmptyState';
import { ErrorState } from '../shared/states/ErrorState';
import { PageHeader } from '../shared/PageHeader';
import ReadFailed from '../shared/ReadFailed';
import { showToast } from '../shared/Toast';
import {
  buildCrossOrgGroups,
  buildOrgOptions,
  buildSections,
  clusterByOrg,
  groupHostnameSummary,
  groupIdentity,
  isExpired,
  isGroupable,
  matchesSearch,
  sortRows,
  type ApprovalGroup,
  type PendingApproval,
  type SortOrder,
} from './approvalGrouping';
import { approvalWispHandled } from './WispHandledLine';
import { DeviceName, OrganizationName, TicketName } from './ApprovalNames';
import { approvalToolName } from './approvalToolName';
import {
  dropRequestFromAddress,
  loadedBefore,
  loadedMark,
  NO_ORGANIZATION,
  orderFromParam,
  orderInAddress,
  orderToParam,
  requestInAddress,
} from './approvalsAddress';
import CrossOrgBatchPanel from './CrossOrgBatchPanel';
import DiagnosticAccessApprovalDetails, { isDiagnosticAccessApproval } from './DiagnosticAccessApprovalDetails';
import OperatorPlanApprovalCard, { isOperatorPlanApproval, isOperatorPlanReadable } from './OperatorPlanApprovalCard';
import ApprovalDeviceList from './ApprovalDeviceList';
import { riskClass } from './riskClass';
import { useDialogReturnFocus } from '@/hooks/useDialogReturnFocus';
import { useListFocus } from '../shared/list/useListFocus';

const LIVE_REFETCH_DEBOUNCE_MS = 750;
/** WS is only a nudge; polling is the guarantee. useEventStream gives up
 *  permanently after repeated ticket failures, and these approvals are
 *  time-boxed — with no fallback they would arrive AND expire unseen. Same
 *  cadence as NotificationCenter's POLL_INTERVAL_MS. */
const POLL_INTERVAL_MS = 30_000;
/** First-page size for `GET /approvals/pending`. Matches the server's own
 *  default page granularity — see `pagination.loadMore` below. */
const PAGE_SIZE = 25;
/** Mirrors `PENDING_PAGE_MAX` in `routes/approvals.ts` — the largest `limit`
 *  the server will ever honour for `GET /approvals/pending`, regardless of
 *  what is requested. A full reload's own `limit` is capped here too (see
 *  `loadApprovals` below) so it never asks for more than the server would
 *  clamp it to anyway. */
const SERVER_PAGE_LIMIT_MAX = 50;
/** Countdown refresh cadence. Cards are minutes-long, so a 10s tick keeps
 *  "Expires in N min" (and the expired/disabled state) honest between the
 *  30s poll without re-rendering the whole list every second. */
const EXPIRY_TICK_MS = 10_000;
/** Caps concurrent `GET /ai/agents/graduation` fan-out: each org issues up to
 *  AI_AGENT_ACTING_KINDS.length (4) requests, so a batch of 5 orgs tops out at 20
 *  concurrent requests regardless of how many distinct supervised orgs are on
 *  screen at once — see the graduation-queue comment near its refs. */
const ALWAYS_ALLOW_ORG_BATCH_SIZE = 5;
const APPROVAL_EVENTS = ['notification.created'];
const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

type DecisionErrorKind =
  | 'noApproverDevice'
  | 'notSoleApprover'
  // Review finding #2: decide-time 403 `site_ceiling` — the org-wide-
  // governance ceiling twin of `notSoleApprover`. Terminal for this viewer;
  // never falls back to the generic `decisionFailed` "Try again" copy.
  | 'siteCeiling'
  // A partner-wide intent needs a partner-level approver. Terminal for this viewer too.
  | 'approverScopeRequired'
  // The action is the partner's own, so the organization cannot approve it. Terminal too.
  | 'partnerApproverRequired'
  // The approve needs a second factor (403 MFA_REQUIRED). The card then takes
  // a code from the approver's authenticator app for its next approve.
  | 'mfaRequired'
  // The approve needs a second factor, and this account has no authenticator
  // app to take a code from.
  | 'mfaNoAuthenticator'
  // PAM decide refusals: the request's site is outside the decider's access,
  // or the decider raised the request. Terminal for this viewer.
  | 'siteAccessDenied'
  | 'selfApprovalForbidden'
  // Refusals of a code sent with an approve (see decisionCodeErrorKind).
  | 'codeRejected'
  | 'codeThrottled'
  | 'codeUnavailable'
  | 'codeNotPermitted'
  // #13133: a critical (L4) approve needs a fresh account re-authentication
  // (password or authenticator code). The card then shows its re-auth field.
  | 'reauthRequired'
  // Refusals of a password sent with an approve.
  | 'passwordRejected'
  | 'passwordThrottled'
  | 'passwordUnavailable'
  | 'verificationFailed'
  | 'alreadyDecided'
  // The request is gone for this viewer: withdrawn, or no longer theirs to decide.
  | 'notWaiting'
  | 'expired'
  /** A 410 (or, once the reaper closed the row, a 409) naming `target_removed`: what the request was for was removed. */
  | 'targetRemoved'
  | 'decisionFailed'
  /** Issue #4459 — this row was one of the server's `offending` ids on a
   *  `batch_not_homogeneous` 422: it drifted out of the batchable set (someone
   *  else decided it, its intent settled, …). Per-row, not a group banner, so
   *  the rest of the group stays batchable — see `decideGroup`. */
  | 'driftedFromBatch';
/** Group headers add the WHOLE-batch refusals, which are never per-row:
 *  nothing was decided, so they belong above the cards, not on one of them. */
type GroupErrorKind =
  | DecisionErrorKind
  | 'batchStepUp'
  | 'batchNotHomogeneous'
  | 'batchTooLarge'
  /** A cross-org batch from a session that is not a partner session. */
  | 'batchScopeNotPermitted'
  /** Approving the set needs a second factor. A batch takes no code, so the
   *  copy says to approve each card on its own. */
  | 'batchMfaRequired';

/**
 * P2-5 (#4192, Task 21) — "Approve and always allow". Eligibility for a
 * card's `${actionToolName}:${action}` comes from `GET
 * /ai/agents/graduation`, which is scoped to ONE `(orgId, kind)` pair. The
 * card carries neither field: `approvalScope`/`riskTier` are the intent's
 * OWN Tier-3 classification (`checkGuardrails` at create time), not the
 * originating agent's `kind` — an org can run up to three active agents at
 * once (`ai_agents_org_kind_uq`), one per `AiAgentKind`. So this reads all
 * three kinds per distinct org and merges the `eligible` rows into one Set,
 * remembering which kind produced each — the promote POST needs that kind
 * back. A kind with no active agent for the org 404s and is skipped; worst
 * case on a rare opKey collision across two kinds is a promotion raised
 * against the wrong kind, which `attemptPolicyDecision` re-validates at
 * RELEASE time and fails closed on — never a silent over-grant.
 */
interface OrgGraduationInfo {
  eligible: Map<string, AiAgentKind>;
  policyDecideEnabled: boolean;
}

/** The exact template the card's key is checked against — literal, not a
 *  re-derivation of the server's `canonicalPolicyKey`. `action` is null for a
 *  non-multiplexed tool, and such a card is never offered the affordance:
 *  every `POLICY_DECIDABLE_TIER3` entry is a `(tool, action)` pair. */
function alwaysAllowOpKey(approval: PendingApproval): string | null {
  return approval.action !== null ? `${approval.actionToolName}:${approval.action}` : null;
}

/** One org's worth of graduation state, across every ACTING `AiAgentKind` (the
 *  read-only, system-provisioned `research` kind has no actions to graduate) that has
 *  an active agent. Never throws — a failed or malformed response for one
 *  kind is skipped, because this affordance is additive and must never take
 *  the inbox (or even just Approve) down with it. */
async function fetchOrgGraduation(orgId: string): Promise<OrgGraduationInfo> {
  const eligible = new Map<string, AiAgentKind>();
  let policyDecideEnabled = false;
  await Promise.all(
    AI_AGENT_ACTING_KINDS.map(async (kind) => {
      try {
        const res = await fetchWithAuth(
          `/ai/agents/graduation?orgId=${encodeURIComponent(orgId)}&kind=${encodeURIComponent(kind)}`,
        );
        // Most orgs run fewer than all acting kinds — a 404 here just means
        // this kind has no active agent, not a failure. (Only reached while
        // policy-decide is on: the caller skips this whole fan-out while the
        // flag is dark — #9939.)
        if (!res.ok) return;
        const body = (await res.json()) as Partial<AiAgentGraduationDto> | null;
        if (!body || !Array.isArray(body.rows)) return;
        if (body.policyDecideEnabled === true) policyDecideEnabled = true;
        for (const row of body.rows as AiAgentGraduationRowDto[]) {
          if (row.state === 'eligible' && !eligible.has(row.opKey)) eligible.set(row.opKey, kind);
        }
      } catch {
        // Network failure for this one kind — additive feature, never surfaced.
      }
    }),
  );
  return { eligible, policyDecideEnabled };
}

/** Resolves what the always-allow button needs for one card, or null when it
 *  must not render. `riskTier !== 'critical'` mirrors `isGroupable`'s own
 *  exclusion just above: even if a future registry change ever marked a
 *  critical-risk key `eligible`, this affordance still must not offer to
 *  pre-authorize the highest-risk tier unattended. */
function alwaysAllowTargetFor(
  approval: PendingApproval,
  info: OrgGraduationInfo | undefined,
): { opKey: string; kind: AiAgentKind } | null {
  if (!info || !info.policyDecideEnabled) return null;
  if (approval.approvalScope !== 'supervised') return null;
  if (approval.riskTier === 'critical') return null;
  const opKey = alwaysAllowOpKey(approval);
  if (opKey === null) return null;
  const kind = info.eligible.get(opKey);
  return kind ? { opKey, kind } : null;
}

/**
 * Narrows a row's approvalScope to the two values decideIntentApproval knows.
 * Anything else becomes `null`, which the helper treats as the strict
 * (passkey) path.
 */
function withId(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  return set.has(id) ? set : new Set([...set, id]);
}

function withoutId(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!set.has(id)) return set;
  const next = new Set(set);
  next.delete(id);
  return next;
}

function knownApprovalScope(scope: unknown): AiApprovalScope | null {
  return scope === 'supervised' || scope === 'four_eyes' ? scope : null;
}

/**
 * Maps a decide failure to the inline error kind, or null when the caller must
 * redirect to login instead.
 *
 * 401 is NOT handled by the auth layer here: the decide helpers opt out of the
 * refresh-and-redirect (skipUnauthorizedRetry + treatUnauthorizedAsError), so
 * nobody else is redirecting. The decide route answers 401 for two very
 * different things (routes/approvals.ts): `assertion_failed` / `reauth_required`
 * are server-side WebAuthn PROOF rejections — surfaced inline exactly like a
 * client-side CeremonyError. Any other 401 is genuine session expiry.
 */
function classifyDecideError(err: unknown): DecisionErrorKind | null {
  if (isNoApproverDeviceError(err) || isStepUpRequired(err)) return 'noApproverDevice';
  if (isNotSoleApprover(err)) return 'notSoleApprover';
  if (isSiteCeiling(err)) return 'siteCeiling';
  if (isApproverScopeRequired(err)) return 'approverScopeRequired';
  if (isPartnerApproverRequired(err)) return 'partnerApproverRequired';
  if (isSiteAccessDenied(err)) return 'siteAccessDenied';
  if (isSelfApprovalForbidden(err)) return 'selfApprovalForbidden';
  if (isSessionMfaRequired(err)) return 'mfaRequired';
  if (err instanceof CeremonyError) return 'verificationFailed';
  if (err instanceof ActionError && err.status === 401) {
    const token = (err.body as { error?: unknown } | null | undefined)?.error;
    if (token === 'reauth_required') return 'reauthRequired';
    if (token === 'assertion_failed') return 'verificationFailed';
    return null;
  }
  if (err instanceof ActionError && [404, 409, 410].includes(err.status)) {
    const closed = closedRequestKind(err.body);
    if (closed) return closed;
  }
  // An ActionError was already toasted by runAction, but the toast is transient
  // and the row is where the retry lives — so both kinds of failure also get an
  // inline message.
  return 'decisionFailed';
}

/** Refusals that say the list on screen is out of date. */
const STALE_LIST_KINDS: ReadonlySet<DecisionErrorKind> = new Set(['alreadyDecided', 'expired', 'notWaiting']);

/** Per-row copy for one row of a partial batch result. The server reports these
 *  as bare machine tokens; without the mapping the approver sees the token. */
function rowErrorKind(result: BatchRowResult): DecisionErrorKind {
  const token = result.body?.error;
  if (token === 'step_up_required') return 'noApproverDevice';
  if (token === 'not_sole_approver') return 'notSoleApprover';
  if (token === 'site_ceiling') return 'siteCeiling';
  if (token === 'approver_scope_required') return 'approverScopeRequired';
  if (token === 'partner_approver_required') return 'partnerApproverRequired';
  if (token === 'site_access_denied') return 'siteAccessDenied';
  if (token === 'self_approval_forbidden') return 'selfApprovalForbidden';
  if (result.httpStatus === 403 && result.body?.code === 'MFA_REQUIRED') return 'mfaRequired';
  // Unreachable today (critical cards are never batched, and the batch maps a
  // whole-set reauth_required to its own copy) — but if one ever arrives per
  // row, it must ask for the re-auth, not blame the scan.
  if (token === 'reauth_required') return 'reauthRequired';
  if (token === 'assertion_failed') return 'verificationFailed';
  // The two per-row races the batch core reports by STATUS rather than token:
  // somebody (or some other session) decided the card first, or it expired
  // while the set was being decided. Neither is retryable, so the generic
  // "The decision could not be submitted. Try again." is actively wrong — it
  // invites a retry that cannot succeed.
  if (result.httpStatus === 409) return isTargetRemovedRefusal(result.body) ? 'targetRemoved' : 'alreadyDecided';
  if (result.httpStatus === 410) return isTargetRemovedRefusal(result.body) ? 'targetRemoved' : 'expired';
  return 'decisionFailed';
}

// One request named by the address (see approvalsAddress.ts): a script proposal
// (W03, #5612), an action intent (Sweep G2-4, #4192 follow-up), or an approval
// request by its own id, for a row with no intent.
const proposalIdFromHash = requestInAddress('proposal');
const intentIdFromHash = requestInAddress('intent');
const approvalIdFromHash = requestInAddress('approval');

/** `GET /action-intents/:id/status` body (requester/approver-visible). */
type IntentStatusView = {
  id: string;
  status: 'pending_approval' | 'in_progress' | 'completed' | 'failed' | 'rejected' | 'expired' | 'cancelled';
  actionLabel: string | null;
  targetSummary: string | null;
  approvalScope: string | null;
  requestingClientLabel: string | null;
  expiresAt: string | null;
  createdAt: string | null;
};

type LinkedRequest = { intentId: string } | { approvalId: string };

const isLinkedRequest = (row: PendingApproval, link: LinkedRequest) =>
  'intentId' in link ? row.intentId === link.intentId : row.id === link.approvalId;

/** The one waiting request `link` names; null when it is not waiting for this
 *  user. Throws when the read failed, which says nothing about the request. */
async function readLinkedRequest(link: LinkedRequest): Promise<PendingApproval | null> {
  const response = await fetchWithAuth(`/approvals/pending?${new URLSearchParams(link)}`);
  if (!response.ok) throw new Error('Unable to load the linked approval');
  const body = (await response.json()) as { approvals?: PendingApproval[] };
  return body.approvals?.find((row) => isLinkedRequest(row, link)) ?? null;
}

/** How long a hash-linked card stays ring-highlighted after landing — mirrors
 *  `HIGHLIGHT_DURATION_MS` in the portal `DeviceList` `/devices#<id>` pattern
 *  this follows. */
const INTENT_HIGHLIGHT_DURATION_MS = 3000;

export default function ApprovalsInbox() {
  usePageHistory();
  // SSR-safe (#2421): starts null, adopts the hash post-mount, follows
  // hashchange — never read in a useState initializer.
  const [hashProposalId, setHashProposalId] = useHashState<string | null>(null, proposalIdFromHash);
  // Sweep G2-4: same SSR-safe pattern for `#intent-<uuid>` deep links. Handled
  // once the first load lands — see the effect below — not read in a
  // useState initializer.
  const [hashIntentId, setHashIntentId] = useHashState<string | null>(null, intentIdFromHash);
  const [highlightedIntentId, setHighlightedIntentId] = useState<string | null>(null);
  // `#approval-<uuid>`: resolved once per hash after the first load, like the
  // intent link below.
  const [hashApprovalId, setHashApprovalId] = useHashState<string | null>(null, approvalIdFromHash);
  const [highlightedApprovalId, setHighlightedApprovalId] = useState<string | null>(null);
  const hashApprovalHandledRef = useRef<string | null>(null);
  const [intentGoneNotice, setIntentGoneNotice] = useState(false);
  // Guards the hash-intent handling to run exactly once, after the first load
  // — without it, every 30s poll refresh (which changes the `approvals`
  // array reference) would re-trigger the scroll/highlight or the notice for
  // the rest of the page's life.
  // Holds the hash id already resolved (not a boolean) so a changed hash is
  // resolved again, while poll refreshes of the same hash are not.
  const hashIntentHandledRef = useRef<string | null>(null);
  const hashIntentLatestRef = useRef<string | null>(null);
  hashIntentLatestRef.current = hashIntentId;
  const hashApprovalLatestRef = useRef<string | null>(null);
  hashApprovalLatestRef.current = hashApprovalId;
  // The one waiting request a link named that is not among the rows read by
  // page: read by itself, kept in the list, and re-read with every refresh.
  const linkedRef = useRef<LinkedRequest | null>(null);
  // The linked row while it is an extra one, outside the loaded pages: it does
  // not count towards how much a refresh asks for.
  const linkedExtraIdRef = useRef<string | null>(null);
  // That read failed: unknown is not "no longer pending".
  const [linkError, setLinkError] = useState(false);
  const [linkAttempt, setLinkAttempt] = useState(0);
  const retryLink = () => {
    hashIntentHandledRef.current = null;
    hashApprovalHandledRef.current = null;
    setLinkError(false);
    setLinkAttempt((n) => n + 1);
  };
  // Dismissing a deep-link notice also takes the request out of the address
  // (without a history entry), so a reload does not bring it back and the same
  // link can be followed again. Every deep-link kind shares it.
  const clearDeepLinkHash = () => {
    linkedRef.current = null;
    setLinkError(false);
    hashApprovalHandledRef.current = null;
    dropRequestFromAddress();
    setHashProposalId(null);
    setHashIntentId(null);
    setHashApprovalId(null);
    hashIntentHandledRef.current = null;
  };
  // Requester-visible status for a hashed intent that is not in the loaded
  // rows (e.g. an MCP-originated intent the requester cannot decide).
  const [intentStatus, setIntentStatus] = useState<IntentStatusView | null>(null);
  const { t, i18n } = useTranslation('approvals');
  // A code field is offered only to an account the server takes an
  // authenticator-app code from (`totpEnrolled`, from GET /users/me). Others,
  // and an account not yet known, get copy that says how to get a second
  // factor instead of a field whose every code would be refused.
  const authUser = useAuthStore((state) => state.user);
  const codeUsable = authenticatorCodeUsable(authUser);
  const codeFieldOffered = codeUsable === true;
  // #13133: what this account can re-authenticate a critical approve with.
  // `hasPassword` is tri-state (absent = not yet known), so only an explicit
  // `false` drops the password. A code is offered unless the account is known
  // to have no authenticator app. Neither → the card says how to get one
  // (an SSO-only account, #8862) instead of a field that can never work.
  const reauthModesAvailable = approvalReauthModes(authUser);
  const reauthUnavailable = reauthModesAvailable.length === 0;
  // A session stored before /users/me carried `totpEnrolled`: ask once.
  const codeUsableAskedRef = useRef(false);
  useEffect(() => {
    if (codeUsable !== undefined || !authUser || codeUsableAskedRef.current) return;
    codeUsableAskedRef.current = true;
    void fetchAndApplyPreferences();
  }, [codeUsable, authUser]);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  // A SET, not a scalar: one batch decision holds every card in the group, and
  // each of those rows must render (and disable) as busy.
  const [decidingIds, setDecidingIds] = useState<ReadonlySet<string>>(() => new Set());
  const decidingRef = useRef(decidingIds);
  decidingRef.current = decidingIds;
  /** The batch (per-org group or cross-org panel) currently in flight, by
   *  identity. A cross-org batch's ids cover whole per-org groups, so an
   *  "are all my members deciding?" test would light up those groups too. */
  const [decidingGroupIdentity, setDecidingGroupIdentity] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, DecisionErrorKind>>({});
  // Issue #4459 — mirrors `decidingIds`'s own "a set of row ids that's
  // currently true" idiom rather than deriving it from `rowErrors` inline on
  // every render (review finding: three independent passes flagged the
  // inline `Object.entries(rowErrors).filter(...)` derivation). Kept in sync
  // with `rowErrors`'s `driftedFromBatch` entries by every writer below —
  // `clearRowErrors` drops both together, and the `batch_not_homogeneous`
  // branch in `decideGroup` adds to both together.
  const [driftedIds, setDriftedIds] = useState<ReadonlySet<string>>(() => new Set());
  /** Cards the server refused for a CROSS-ORG batch only (another partner's
   *  org, an org this session cannot reach, …). They leave the cross-org
   *  panel but stay in their per-org group with no row error: those reasons
   *  say nothing about whether the card is a good same-org batch. Never
   *  written by a same-org decision, never read by `buildSections`. */
  const [crossOrgDriftedIds, setCrossOrgDriftedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [groupErrors, setGroupErrors] = useState<Record<string, GroupErrorKind>>({});
  // Cards whose approve the server refused for want of a second factor: their
  // next approve carries a code from the approver's authenticator app.
  const [codeEntryIds, setCodeEntryIds] = useState<ReadonlySet<string>>(() => new Set());
  // The code typed on each such card, held in memory only until the approve it
  // is sent with, and cleared as that approve starts.
  const [codeValues, setCodeValues] = useState<Record<string, string>>({});
  // Cards whose last approve spent a code the server accepted before refusing
  // for another reason: the next approve needs the next code.
  const [codeSpentIds, setCodeSpentIds] = useState<ReadonlySet<string>>(() => new Set());
  // #13133: cards the server answered `reauth_required` for (a critical card
  // that went without the field, e.g. a supervised one). Critical four-eyes
  // cards ask up front; see `takesReauth`.
  const [reauthIds, setReauthIds] = useState<ReadonlySet<string>>(() => new Set());
  // The re-auth mode a card's approver picked, when not the account default.
  const [reauthModes, setReauthModes] = useState<Record<string, ApprovalReauthMode>>({});
  // What a screen reader is to hear of a decision, in a region that stays in the
  // page. Only what no toast has said: those read themselves.
  // `turn` draws the text anew, so that the same words are read a second time.
  const [announced, setAnnounced] = useState<{ turn: number; kinds: readonly (DecisionErrorKind | GroupErrorKind)[] }>({ turn: 0, kinds: [] });
  const announce = (...kinds: (DecisionErrorKind | GroupErrorKind)[]) =>
    setAnnounced(({ turn }) => ({ turn: turn + 1, kinds }));
  // Counts the decided batches of a group. Others can have come into the group
  // meanwhile: its header is then drawn anew, so that the
  // focus does not stay on an "Approve all" for requests nobody has read.
  const [groupRounds, setGroupRounds] = useState<Record<string, number>>({});
  const listRef = useRef<HTMLDivElement>(null);
  useListFocus(listRef, t('title'));
  const [denyingId, setDenyingId] = useState<string | null>(null);
  const [denyReason, setDenyReason] = useState('');
  // W03 (#5612): which row's script-review disclosure is open, if any. The
  // card fetches the full proposal body — the expensive, sensitive part — so
  // it must not mount (and fetch) for every row in the list; only the one
  // row the approver actually expanded gets a ScriptProposalApprovalCard.
  const [reviewOpenId, setReviewOpenId] = useState<string | null>(null);
  const [denyingGroupIdentity, setDenyingGroupIdentity] = useState<string | null>(null);
  const [groupDenyReason, setGroupDenyReason] = useState('');
  const liveDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Mirrors `approvals` so the silent-failure branch of loadApprovals (empty
  // deps) can see whether anything is currently on screen.
  const approvalsRef = useRef<PendingApproval[]>([]);
  // Always-allow: per-org graduation state, keyed by orgId. `requestedGraduationOrgsRef`
  // is the cache-for-the-component's-lifetime gate — an org is fetched at most
  // once, even across every silent poll refresh that follows.
  const [orgGraduation, setOrgGraduation] = useState<Map<string, OrgGraduationInfo>>(
    () => new Map(),
  );
  const requestedGraduationOrgsRef = useRef<Set<string>>(new Set());
  // Newly-discovered orgIds queue here and a single persistent worker drains
  // them ALWAYS_ALLOW_ORG_BATCH_SIZE at a time — this is what caps client fan-out
  // (a page with many distinct supervised orgs would otherwise fire
  // AI_AGENT_ACTING_KINDS.length requests per org all at once) and, because the worker
  // is not tied to any one effect run's cleanup, a poll/WS-nudge re-render that
  // lands mid-fetch can never discard an in-flight org's result — the queue and
  // the "already requested" ref only ever grow.
  const graduationQueueRef = useRef<string[]>([]);
  const graduationWorkerActiveRef = useRef(false);
  // #9939: the prefetch is only worth making when the affordance can render.
  // While policy-decide is dark (the default) `alwaysAllowTargetFor` returns
  // null for every card whatever the graduation read says, and without
  // `ai_agents:read` the route 403s — either way every request would be wasted
  // (on the flag-dark sweep stack, one 404 per acting kind per org per load).
  // `loaded` is checked too, so the read waits for /config instead of racing it.
  const policyDecideGate = useAiAgentsPolicyDecideGate();
  const { can } = usePermissions();
  const graduationReadable =
    policyDecideGate.loaded && policyDecideGate.enabled && can('ai_agents', 'read');
  const rowErrorsRef = useRef(rowErrors);
  rowErrorsRef.current = rowErrors;
  const [alwaysAllowTarget, setAlwaysAllowTarget] = useState<{
    approval: PendingApproval;
    opKey: string;
    kind: AiAgentKind;
  } | null>(null);
  const [alwaysAllowBusy, setAlwaysAllowBusy] = useState(false);
  const askedHeadingRef = useRef<HTMLElement | null>(null);
  // Ticking clock for live expiry countdowns (critique #3): `expiryLabel`
  // reads THIS instead of a fresh `Date.now()` so a card's remaining time —
  // and whether it has flipped to expired — updates every EXPIRY_TICK_MS
  // regardless of when the 30s poll last landed.
  const [now, setNow] = useState(() => Date.now());
  // Paging (critique #2): the server supports a `cursor`-based next page and
  // an authoritative unpaginated count. `nextCursor` is only ever consumed by
  // `loadMore` below (never sent back to the server after a full reload).
  // A full reload (mount, poll, WS nudge, reconnect, post-decision) now
  // requests enough rows to cover whatever is already loaded (see
  // `loadApprovals`'s `refreshLimit`), so it no longer discards "Load more"
  // pages the way a flat PAGE_SIZE fetch used to.
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [totalCount, setTotalCount] = useState<number | null>(null);
  // Monotonic request version for the `/pending/count` fetch. `loadApprovals`
  // fires it on mount and its response can still be in flight when a batch
  // decision resolves — without versioning, that stale (pre-decision) count
  // response lands AFTER the decision's own count update and clobbers it with
  // the old total. Every count fetch captures the version at request time and
  // only applies its result if the version is still current when it resolves;
  // `decideGroup` bumps the version whenever it touches `totalCount` itself,
  // discarding any such stale response in flight.
  const countVersionRef = useRef(0);
  // A decision on one card reads the number itself (`loadApprovals`), so its
  // announcement waits for that read. `endOwnDecision` makes up for a read
  // that failed or never came.
  const ownDecisionRef = useRef(false);
  const menuWaitsRef = useRef(false);
  useEffect(() => claimApprovalsChanged(() => {
    // Decided here or elsewhere: a count asked for before it no longer counts.
    countVersionRef.current += 1;
    if (ownDecisionRef.current) menuWaitsRef.current = true;
    return ownDecisionRef.current;
  }), []);
  const endOwnDecision = () => {
    ownDecisionRef.current = false;
    if (!menuWaitsRef.current) return;
    menuWaitsRef.current = false;
    announceApprovalsChanged();
  };
  // When the rows on screen were read, and whether a refresh has failed since:
  // they stay, and the page says how old they are.
  const [readAt, setReadAt] = useState<number | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  // The list is of every organization the user decides for, whatever the
  // header names (`/approvals/pending` takes none), and says so.
  const orgScope = useOrgScope();
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  // Org filter and text search are client-side over whatever pages are
  // currently loaded (`approvals`) — the server has no query params for
  // either today, and adding a per-keystroke round
  // trip for a filter this cheap would be worse than the honesty cost of
  // "of N loaded" below. Both, and the order, are held by the address, so a
  // reload, a copied link and Back from a record show the same list. `orgFilter`
  // is an organization's id or NO_ORGANIZATION; '' means "All organizations".
  const [orgFilter, setOrgParam] = useHashParam('org');
  const [searchQuery, setSearchParam] = useHashParam('q');
  // The order is the server's (`sort=` on `/approvals/pending`): the first
  // page of "Expiring soonest" holds what expires first of everything waiting.
  const [sortParam, setSortParam] = useHashParam('sort');
  const sortOrder = orderFromParam(sortParam);
  // The order that the list was last read in. Set from the address when the
  // page mounts: the first render after the server's does not know it yet.
  const sortOrderRef = useRef<SortOrder>('expiringSoonest');
  // The order of the rows on screen, null until the list is there. A named
  // request is looked for only in a list of the order that the address names.
  const shownOrderRef = useRef<SortOrder | null>(null);
  const organizations = useOrgStore((state) => state.organizations);
  const ownPathRef = useRef<string | null>(null);
  // True while the list is read again in another order: the filter bar, and
  // the focus in it, stays.
  const [reordering, setReordering] = useState(false);
  // Bumped by every list read: only the newest one's answer is used, so rows
  // of two orders never mix.
  const listVersionRef = useRef(0);

  // The total pending count is a light, best-effort companion read (same
  // live-authorized set `/pending` itself computes, unpaginated) — it must
  // never fail or delay the list load; a failed/unexpected response just
  // leaves the "of M" total off the paging line. Versioned per the
  // `countVersionRef` comment above: a caller that mutates `totalCount`
  // itself (`decideGroup`) bumps the version first, so this fetch's result is
  // dropped if it turns out to have been racing a decision.
  const refreshCount = useCallback(async () => {
    const version = ++countVersionRef.current;
    try {
      const countRes = await fetchWithAuth('/approvals/pending/count');
      if (countRes.ok) {
        const countBody = (await countRes.json()) as { count?: unknown };
        if (typeof countBody.count === 'number' && version === countVersionRef.current) {
          setTotalCount(countBody.count);
          // With the number: the menu beside the page does not read it again.
          menuWaitsRef.current = false;
          announceApprovalsChanged(countBody.count);
        }
      }
    } catch {
      // Additive.
    }
  }, []);

  /** Says so when a read takes away the request that the focus is in. With
   *  `moreWaiting` it can also have moved to a later page: then it is asked for. */
  const tellWhenTaken = (rows: readonly PendingApproval[], moreWaiting: boolean) => {
    const id = document.activeElement?.closest<HTMLElement>('article[data-focus-row]')?.dataset.focusRow;
    // The person's own decision is told by its own answer.
    if (!id || decidingRef.current.has(id) || rows.some((row) => row.id === id)) return;
    if (!moreWaiting) announce('notWaiting');
    else readLinkedRequest({ approvalId: id }).then((row) => { if (!row) announce('notWaiting'); }, () => {});
  };

  const loadApprovals = useCallback(async (options?: { silent?: boolean; withCount?: boolean }) => {
    const version = ++listVersionRef.current;
    // Silent reloads (WS nudge, poll, reconnect, post-decision refresh) must
    // not flash the already-rendered list back to a spinner.
    const silent = options?.silent === true;
    // The count refresh is a SEPARATE request from the list fetch. Doubling
    // it onto every 30s poll tick would double the inbox's steady-state
    // request rate for no real gain (the "of M" total does not need to be
    // to-the-second fresh), so it defaults to firing only on a non-silent
    // load (mount, Retry) — callers that DO want it alongside a silent
    // reload (a decision was just made; the total just changed) pass
    // `withCount: true` explicitly. The poll/WS-nudge/reconnect paths do not.
    const withCount = options?.withCount ?? !silent;
    // Nothing on screen yet: bring back what "Load more" had loaded in this
    // history entry, also when a refresh is the first read that works.
    const wanted = approvalsRef.current.length === 0 ? loadedBefore() : 0;
    if (!silent) {
      setLoading(true);
      setLoadError(false);
    }
    const readList = async () => { try {
      // Every full reload (mount, poll, WS nudge, reconnect, post-decision)
      // used to hard-replace the list with a flat PAGE_SIZE fetch, silently
      // discarding every "Load more" page the user had already pulled in.
      // Request enough rows to cover what is currently on screen instead —
      // capped at the server's own page max, since asking for more just gets
      // clamped there too.
      const inPages = () => approvalsRef.current.filter((row) => row.id !== linkedExtraIdRef.current);
      const refreshLimit = Math.min(
        Math.max(PAGE_SIZE, inPages().length, wanted),
        SERVER_PAGE_LIMIT_MAX,
      );
      const response = await fetchWithAuth(`/approvals/pending?limit=${refreshLimit}&sort=${sortOrderRef.current}`);
      if (version !== listVersionRef.current) return;
      if (response.status === 401) {
        UNAUTHORIZED();
        return;
      }
      if (!response.ok) throw new Error('Unable to load approvals');
      const body = (await response.json()) as {
        approvals?: PendingApproval[];
        nextCursor?: string | null;
      };
      let rows = Array.isArray(body.approvals) ? body.approvals : [];
      let cursor = typeof body.nextCursor === 'string' ? body.nextCursor : null;
      while (cursor !== null && rows.length < wanted) {
        const next = await fetchWithAuth(
          `/approvals/pending?limit=${Math.min(wanted - rows.length, SERVER_PAGE_LIMIT_MAX)}&sort=${sortOrderRef.current}&cursor=${encodeURIComponent(cursor)}`,
        ).then(async (res) => (res.ok ? ((await res.json()) as typeof body) : null)).catch(() => null);
        if (version !== listVersionRef.current) return;
        // The first page is there; the rest is still a "Load more" away.
        if (!next) break;
        const known = new Set(rows.map((row) => row.id));
        rows = [...rows, ...(Array.isArray(next.approvals) ? next.approvals : []).filter((row) => !known.has(row.id))];
        cursor = typeof next.nextCursor === 'string' ? next.nextCursor : null;
      }
      let extraId: string | null = null;
      const link = linkedRef.current;
      if (link && !rows.some((row) => isLinkedRequest(row, link))) {
        const shown = approvalsRef.current.find((row) => isLinkedRequest(row, link)) ?? null;
        // A failed re-read keeps the linked card already on screen.
        const linked = await readLinkedRequest(link).catch(() => shown);
        if (linked) {
          rows = [...rows, linked];
          extraId = linked.id;
        } else if (version === listVersionRef.current) {
          linkedRef.current = null; // no longer waiting: nothing to keep
        }
      }
      if (version !== listVersionRef.current) return;
      const loaded = inPages();
      linkedExtraIdRef.current = extraId;
      // This read brings no number, but other requests than before: it is read for the line below the list, and for the menu.
      const has = (list: readonly PendingApproval[], row: PendingApproval) => list.some((other) => other.id === row.id);
      const othersWait = rows.some((row) => row.id !== extraId && !has(loaded, row))
        || (loaded.length <= refreshLimit && loaded.some((row) => !has(rows, row)));
      if (!withCount && othersWait) void refreshCount();
      if (loaded.length > refreshLimit) {
        // More is loaded than this fetch asked for: past the server's page
        // maximum (`refreshLimit` was clamped), or by a "Load more" that
        // landed while it was under way. It cannot cover everything on screen. A flat replace would still silently drop the
        // excess — merge by id instead, keeping whatever was already loaded
        // beyond this fresh page. `nextCursor` is deliberately left as-is:
        // this fetch's cursor only describes what comes after `rows`, and
        // the preserved tail already covers that range.
        const merged = [...rows, ...loaded.filter((a) => !rows.some((r) => r.id === a.id))];
        approvalsRef.current = merged;
        setApprovals(merged);
      } else {
        tellWhenTaken(rows, cursor !== null);
        approvalsRef.current = rows;
        setApprovals(rows);
        setNextCursor(cursor);
      }
      shownOrderRef.current = sortOrderRef.current;
      setLoadMoreError(false);
      setLoadError(false);
      setRefreshFailed(false);
      setReadAt(Date.now());
    } catch {
      if (version !== listVersionRef.current) return;
      // A failed silent refresh keeps the list the user already has instead of
      // blanking it to the error card — unless there is nothing on screen, in
      // which case repeated failure must still surface.
      if (!silent || approvalsRef.current.length === 0) setLoadError(true);
      else setRefreshFailed(true);
    } finally {
      // A read that overtook a visible one also ends its loading state.
      if (version === listVersionRef.current) {
        setLoading(false);
        setReordering(false);
      }
    } };
    await readList();

    // Also when a newer list read overtook this one: that one may not count.
    if (!withCount) return;
    await refreshCount();
  }, [refreshCount]);

  const readInOrder = useCallback((next: SortOrder) => {
    if (next === sortOrderRef.current) return;
    // The loaded pages belong to the old order: start again at the first
    // page of the new one.
    approvalsRef.current = [];
    setApprovals([]);
    setNextCursor(null);
    shownOrderRef.current = null;
    sortOrderRef.current = next;
    setReordering(true);
    void loadApprovals();
  }, [loadApprovals]);

  const changeSortOrder = (next: SortOrder) => {
    setSortParam(orderToParam(next));
    markHistoryEntry(loadedMark(0));
    readInOrder(next);
  };

  /** Fetches the next PAGE_SIZE rows after the last-loaded row and appends
   *  them. A manual, per-view convenience: the next full reload (poll, WS
   *  nudge, a decision anywhere in the list) resets back to the first page,
   *  same as it always has — see the `nextCursor` state comment above. */
  const loadMore = useCallback(async () => {
    if (loadingMore || nextCursor === null) return;
    const order = sortOrderRef.current;
    setLoadingMore(true);
    setLoadMoreError(false);
    try {
      const response = await fetchWithAuth(
        `/approvals/pending?limit=${PAGE_SIZE}&sort=${order}&cursor=${encodeURIComponent(nextCursor)}`,
      );
      if (sortOrderRef.current !== order) return;
      if (response.status === 401) {
        UNAUTHORIZED();
        return;
      }
      if (!response.ok) throw new Error('Unable to load more approvals');
      const body = (await response.json()) as {
        approvals?: PendingApproval[];
        nextCursor?: string | null;
      };
      const newRows = Array.isArray(body.approvals) ? body.approvals : [];
      const existingIds = new Set(approvalsRef.current.map((a) => a.id));
      const merged = [...approvalsRef.current, ...newRows.filter((row) => !existingIds.has(row.id))];
      approvalsRef.current = merged;
      setApprovals(merged);
      setNextCursor(typeof body.nextCursor === 'string' ? body.nextCursor : null);
      // An answer that arrives after the person left must not mark the next page's entry.
      if (window.location.pathname === ownPathRef.current) {
        markHistoryEntry(loadedMark(merged.filter((row) => row.id !== linkedExtraIdRef.current).length));
      }
    } catch {
      if (sortOrderRef.current === order) setLoadMoreError(true);
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, nextCursor]);

  /** Reads the request a link names and adds it to the list. False when it is
   *  not waiting for this user; rejects when it could not be read. */
  const showLinkedRequest = useCallback(async (link: LinkedRequest, isLatest: () => boolean) => {
    const row = await readLinkedRequest(link);
    if (!row || !isLatest()) return false;
    linkedRef.current = link;
    if (!approvalsRef.current.some((loaded) => loaded.id === row.id)) {
      linkedExtraIdRef.current = row.id;
      approvalsRef.current = [...approvalsRef.current, row];
    }
    setApprovals([...approvalsRef.current]);
    return true;
  }, []);

  const { connected, subscribe, unsubscribe } = useEventStream({
    onEvent: (event) => {
      if (event.type !== 'notification.created') return;
      // notification.created is content-free by contract. Debounce the nudge
      // and reload the authoritative approval rows from the API.
      if (liveDebounceRef.current) clearTimeout(liveDebounceRef.current);
      liveDebounceRef.current = setTimeout(() => {
        void loadApprovals({ silent: true });
      }, LIVE_REFETCH_DEBOUNCE_MS);
    },
  });

  useEffect(() => {
    ownPathRef.current = window.location.pathname;
    sortOrderRef.current = orderInAddress();
    void loadApprovals();
  }, [loadApprovals]);

  // A followed link or Back: the request that the address names is shown again,
  // also when it is the one from before. Ahead of everything that reads the
  // address, hence `capture`. A link adds a history entry, which takes over how
  // much is loaded.
  useEffect(() => {
    const onAddressChange = () => {
      hashIntentHandledRef.current = null;
      hashApprovalHandledRef.current = null;
      const loaded = approvalsRef.current.filter((row) => row.id !== linkedExtraIdRef.current).length;
      if (loaded > PAGE_SIZE && loadedBefore() === 0 && orderInAddress() === sortOrderRef.current) {
        markHistoryEntry(loadedMark(loaded));
      }
    };
    window.addEventListener('hashchange', onAddressChange, { capture: true });
    return () => window.removeEventListener('hashchange', onAddressChange, { capture: true });
  }, []);

  // The address got another order by itself (a followed link, Back). On the way
  // to another page it is no longer ours.
  useEffect(() => {
    if (window.location.pathname === ownPathRef.current) readInOrder(orderInAddress());
  }, [sortOrder, readInOrder]);

  /** Whether the filter and the search show this request. */
  const isShown = (approval: PendingApproval, org = orgFilter, query = searchQuery): boolean =>
    (org === '' || (approval.orgId ?? NO_ORGANIZATION) === org) && matchesSearch(approval, query.trim());

  /** The person chose another filter or search. A request that the address names
   *  and that it hides leaves the address: the list shown is what Back returns to. */
  const chooseFilter = (next: { org?: string; query?: string }) => {
    if (next.org !== undefined) setOrgParam(next.org);
    if (next.query !== undefined) setSearchParam(next.query);
    if ((!hashIntentId && !hashApprovalId) || intentGoneNotice || intentStatus) return;
    const named = approvals.find((row) => (hashIntentId ? row.intentId === hashIntentId : row.id === hashApprovalId));
    if (!named || !isShown(named, next.org, next.query)) clearDeepLinkHash();
  };

  // Live expiry countdown (critique #3): ticks `now` so "Expires in N min"
  // and the expired/disabled card state stay honest between polls, instead
  // of only refreshing every POLL_INTERVAL_MS.
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), EXPIRY_TICK_MS);
    return () => window.clearInterval(interval);
  }, []);

  // Sweep G2-4: once the first (non-silent) load lands, resolve the
  // `#intent-<uuid>` hash against the loaded rows. A match scrolls to and
  // ring-highlights its card; anything else (already decided, expired and
  // removed, never existed) surfaces a dismissible notice instead of a
  // confusing no-op deep link.
  useEffect(() => {
    // A failed load lists nothing: wait for a load that succeeds (Retry).
    if (loading || loadError || !hashIntentId || shownOrderRef.current !== sortOrderRef.current) return;
    // A row that a refresh brings settles a link that could not be read.
    const arrived = linkError && approvals.some((approval) => approval.intentId === hashIntentId);
    if (hashIntentHandledRef.current === hashIntentId && !arrived) return;
    hashIntentHandledRef.current = hashIntentId;
    setIntentGoneNotice(false);
    setIntentStatus(null);
    setLinkError(false);
    const match = approvals.find((approval) => approval.intentId === hashIntentId);
    if (!match) {
      // Not among the loaded rows: read that one request. When it is not
      // waiting for this user, ask whether they may at least see its status
      // (requester / fanned-out approver); a 404 there is the gone notice.
      const requestedId = hashIntentId;
      const isLatest = () => hashIntentLatestRef.current === requestedId;
      void (async () => {
        try {
          if (await showLinkedRequest({ intentId: requestedId }, isLatest)) {
            hashIntentHandledRef.current = null;
            return;
          }
          const res = await fetchWithAuth(`/action-intents/${requestedId}/status`);
          if (!res.ok && res.status !== 404) throw new Error('Unable to load the request status');
          const body = res.ok ? ((await res.json()) as Partial<IntentStatusView> | null) : null;
          if (!isLatest()) return;
          if (body && typeof body.status === 'string' && typeof body.id === 'string') {
            setIntentStatus(body as IntentStatusView);
          } else {
            setIntentGoneNotice(true);
          }
        } catch {
          if (isLatest()) setLinkError(true);
        }
      })();
      return;
    }
    linkedRef.current = { intentId: hashIntentId };
    if (!isShown(match)) {
      // The request that a link names is shown, whatever else the address says.
      hashIntentHandledRef.current = null;
      setHashParams({ org: '', q: '' });
      return;
    }
    setHighlightedIntentId(hashIntentId);
    const intent = document.getElementById(`intent-${hashIntentId}`);
    if (intent) scrollWithinNearest(intent, { block: 'center', behavior: 'smooth' });
    // isShown reads only orgFilter and searchQuery
  }, [loading, loadError, hashIntentId, approvals, linkAttempt, linkError, showLinkedRequest, orgFilter, searchQuery]);

  // `#approval-<uuid>`: once the first load lands, scroll to and highlight
  // that request; a request no longer in the pending list gets the same
  // dismissible notice as a stale intent link.
  useEffect(() => {
    // A failed load lists nothing: wait for a load that succeeds (Retry)
    // rather than calling the request gone.
    if (loading || loadError || !hashApprovalId || shownOrderRef.current !== sortOrderRef.current) return;
    const arrived = linkError && approvals.some((approval) => approval.id === hashApprovalId);
    if (hashApprovalHandledRef.current === hashApprovalId && !arrived) return;
    hashApprovalHandledRef.current = hashApprovalId;
    setIntentGoneNotice(false);
    setLinkError(false);
    const match = approvals.find((approval) => approval.id === hashApprovalId);
    if (!match) {
      const requestedId = hashApprovalId;
      const isLatest = () => hashApprovalLatestRef.current === requestedId;
      showLinkedRequest({ approvalId: requestedId }, isLatest).then(
        (shown) => {
          if (shown) hashApprovalHandledRef.current = null;
          else if (isLatest()) setIntentGoneNotice(true);
        },
        () => {
          if (isLatest()) setLinkError(true);
        },
      );
      return;
    }
    linkedRef.current = { approvalId: hashApprovalId };
    if (!isShown(match)) {
      hashApprovalHandledRef.current = null;
      setHashParams({ org: '', q: '' });
      return;
    }
    setHighlightedApprovalId(hashApprovalId);
    // The id is a validated uuid, so it is safe inside the selector.
    const row = document.querySelector<HTMLElement>(`[data-testid="approval-row-${hashApprovalId}"]`);
    if (row) scrollWithinNearest(row, { block: 'center', behavior: 'smooth' });
    // isShown reads only orgFilter and searchQuery
  }, [loading, loadError, hashApprovalId, approvals, linkAttempt, linkError, showLinkedRequest, orgFilter, searchQuery]);

  // The mark around a named request goes after a moment. On its own, so that a
  // refresh or a keystroke meanwhile does not stop the clock.
  useEffect(() => {
    if (!highlightedIntentId && !highlightedApprovalId) return undefined;
    const timer = setTimeout(() => {
      setHighlightedIntentId(null);
      setHighlightedApprovalId(null);
    }, INTENT_HIGHLIGHT_DURATION_MS);
    return () => clearTimeout(timer);
  }, [highlightedIntentId, highlightedApprovalId]);

  // Drains `graduationQueueRef` ALWAYS_ALLOW_ORG_BATCH_SIZE orgs at a time.
  // Deliberately NOT scoped to any one effect's cleanup: a poll refresh, a WS
  // nudge, or a post-decide silent reload each hand the eligibility effect
  // below a brand-new `approvals` array, and an effect-cleanup `cancelled`
  // flag tied to that array would discard any batch still in flight when the
  // next one lands — the org stays marked "requested" in
  // `requestedGraduationOrgsRef` forever with no entry ever written to
  // `orgGraduation`, silently killing the affordance for that org for the
  // component's lifetime. A persistent worker has no such cancellation point:
  // every batch it starts runs to completion and writes its result. A
  // setState after unmount is a no-op in React 18, so no unmount guard is
  // needed either.
  const drainGraduationQueue = useCallback(() => {
    if (graduationWorkerActiveRef.current) return;
    graduationWorkerActiveRef.current = true;
    void (async () => {
      while (graduationQueueRef.current.length > 0) {
        const batch = graduationQueueRef.current.splice(0, ALWAYS_ALLOW_ORG_BATCH_SIZE);
        const entries = await Promise.all(
          batch.map(async (orgId) => [orgId, await fetchOrgGraduation(orgId)] as const),
        );
        setOrgGraduation((current) => {
          const next = new Map(current);
          for (const [orgId, info] of entries) next.set(orgId, info);
          return next;
        });
      }
      graduationWorkerActiveRef.current = false;
    })();
  }, []);

  // Always-allow eligibility: one fetch per distinct org among supervised
  // cards, gated by `requestedGraduationOrgsRef` so a poll refresh (which
  // hands this effect a brand-new `approvals` array every 30s) never
  // re-requests an org already resolved this session. Newly-discovered orgIds
  // are enqueued (not fetched inline) so the concurrent fan-out stays capped
  // regardless of how many distinct orgs appear in one render.
  useEffect(() => {
    // Not marking anything requested here is deliberate: if the gate opens
    // later (/config lands, permissions load), this effect re-runs and the
    // orgs already on screen are picked up then.
    if (!graduationReadable) return;
    const newOrgIds: string[] = [];
    for (const approval of approvals) {
      if (
        approval.approvalScope === 'supervised' &&
        approval.orgId !== null &&
        !requestedGraduationOrgsRef.current.has(approval.orgId)
      ) {
        requestedGraduationOrgsRef.current.add(approval.orgId);
        newOrgIds.push(approval.orgId);
      }
    }
    if (newOrgIds.length === 0) return;
    graduationQueueRef.current.push(...newOrgIds);
    drainGraduationQueue();
  }, [approvals, drainGraduationQueue, graduationReadable]);

  // Polling fallback: the WS layer can die permanently and silently
  // (useEventStream stops retrying after 5 ticket failures), and approvals
  // expire in minutes. The nudge makes the inbox fast; this makes it correct.
  useEffect(() => {
    const interval = window.setInterval(() => {
      void loadApprovals({ silent: true });
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [loadApprovals]);

  // Refetch on WS reconnect: anything that arrived during the outage produced
  // no nudge, so a fresh connection means our snapshot may be stale.
  //
  // Only a RE-connect counts (#9939). `connected` starts false and flips true
  // once the stream first comes up, moments after the mount load above has
  // already fetched the list — treating that first edge as a reconnect
  // fetched `/approvals/pending` twice on every page load. The sub-second gap
  // between the mount read and the first connect is covered by the 30s poll.
  const wasConnectedRef = useRef(connected);
  const hasConnectedRef = useRef(connected);
  useEffect(() => {
    if (connected && !wasConnectedRef.current && hasConnectedRef.current) {
      void loadApprovals({ silent: true });
    }
    if (connected) hasConnectedRef.current = true;
    wasConnectedRef.current = connected;
  }, [connected, loadApprovals]);

  useEffect(() => {
    subscribe(APPROVAL_EVENTS);
    return () => {
      unsubscribe(APPROVAL_EVENTS);
      if (liveDebounceRef.current) clearTimeout(liveDebounceRef.current);
    };
  }, [subscribe, unsubscribe]);

  const busy = decidingIds.size > 0;

  /** True only while THIS group's own batch is in flight — a single-card decide
   *  elsewhere still disables the buttons (via `busy`) without claiming the
   *  group is the thing being submitted. */
  const groupIsDeciding = (group: Pick<ApprovalGroup, 'identity'>): boolean =>
    busy && decidingGroupIdentity === group.identity;

  /** `toasted`: a toast has read the reason out already. */
  const setDecisionError = (id: string, kind: DecisionErrorKind, toasted = false) => {
    setRowErrors((current) => ({ ...current, [id]: kind }));
    if (!toasted) announce(kind);
  };

  /**
   * #13133: whether a card's approve needs the critical re-auth field. A
   * critical card that always runs the passkey ceremony (four-eyes, or an
   * unknown scope) is refused without it every time, so it asks up front; a
   * supervised critical card asks once the server says so. A card already
   * taking an authenticator code needs nothing more: the server counts that
   * code as the re-auth too.
   */
  const takesReauth = (approval: PendingApproval): boolean => {
    if (codeEntryIds.has(approval.id)) return false;
    if (reauthIds.has(approval.id)) return true;
    return approval.riskTier === 'critical' && knownApprovalScope(approval.approvalScope) !== 'supervised';
  };

  /** An approve that stops without an approver device, after the password was typed for it. */
  const needsDeviceFirst = (approval: PendingApproval): boolean =>
    takesReauth(approval) && knownApprovalScope(approval.approvalScope) !== 'supervised';
  const approverDevice = useApproverDeviceState(approvals.some(needsDeviceFirst));

  const reauthModeFor = (id: string): ApprovalReauthMode => {
    const picked = reauthModes[id];
    if (picked && reauthModesAvailable.includes(picked)) return picked;
    return reauthModesAvailable[0] ?? 'password';
  };

  /**
   * Takes what the card holds for one approve and clears it: an authenticator
   * code (the second-factor field, or the re-auth field in code mode) or the
   * re-auth password. Undefined when the card takes neither or nothing was
   * typed.
   */
  const takeSecret = (approval: PendingApproval): ApprovalReauthSecret | undefined => {
    if (codeEntryIds.has(approval.id)) {
      const code = takeCode(approval.id);
      return code ? { kind: 'totp', value: code } : undefined;
    }
    if (!takesReauth(approval) || reauthUnavailable) return undefined;
    const kind = reauthModeFor(approval.id);
    const raw = codeValues[approval.id] ?? '';
    setCodeValues((current) => {
      if (!(approval.id in current)) return current;
      const next = { ...current };
      delete next[approval.id];
      return next;
    });
    return approvalReauthSecret(kind, raw);
  };

  /** The decide options that carry a taken secret. */
  const secretOpts = approvalReauthDecideOpts;

  /** Takes the card's typed code for one approve and clears it. Undefined when
   *  the card takes no code or none was typed. */
  const takeCode = (id: string): string | undefined => {
    if (!codeEntryIds.has(id)) return undefined;
    const code = codeValues[id]?.trim() || undefined;
    setCodeValues((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setCodeSpentIds((current) => withoutId(current, id));
    return code;
  };

  /** Drops every code state of a decided card. */
  const forgetCode = (id: string) => {
    setCodeEntryIds((current) => withoutId(current, id));
    setCodeSpentIds((current) => withoutId(current, id));
    setReauthIds((current) => withoutId(current, id));
    setReauthModes((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setCodeValues((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  /** Puts back a code the approve never sent (it stopped before its POST). */
  const restoreCode = (id: string, code: string) => {
    setCodeValues((current) => (current[id] ? current : { ...current, [id]: code }));
  };

  /** After an approve that sent a code and did not decide the card: the
   *  server may have spent the code, so the card asks for the next one. */
  const markCodeSpent = (id: string) => setCodeSpentIds((current) => withId(current, id));

  /** The copy for a second-factor refusal on this account. */
  const mfaRequiredKind: DecisionErrorKind = codeFieldOffered ? 'mfaRequired' : 'mfaNoAuthenticator';

  /**
   * The inline error for a failed approve, or null for a session expiry.
   * `codeSent`: the POST carried a code. A refusal of the code itself has its
   * own copy; any other failure after it means the server may have spent the
   * code. A second-factor refusal opens the card's code field.
   */
  const approveErrorKind = (
    id: string,
    err: unknown,
    codeSent: boolean,
    sentKind: ApprovalReauthMode = 'totp',
  ): DecisionErrorKind | null => {
    if (codeSent && sentKind === 'password') {
      // The password check's own refusals (lib/approvalReauth.ts).
      const passwordKind = reauthPasswordErrorKind(err);
      if (passwordKind) return passwordKind;
    } else if (codeSent) {
      const codeKind = decisionCodeErrorKind(err);
      if (codeKind) return codeKind;
      markCodeSpent(id);
    }
    const kind = classifyDecideError(err);
    if (kind === 'reauthRequired') {
      setReauthIds((current) => withId(current, id));
      return kind;
    }
    if (kind !== 'mfaRequired') return kind;
    if (!codeFieldOffered) {
      recheckCodeUsable(id);
      return 'mfaNoAuthenticator';
    }
    setCodeEntryIds((current) => withId(current, id));
    return kind;
  };

  /**
   * After a second-factor refusal on an account not known to have an
   * authenticator app, re-read the signed-in profile once: an app added since
   * the session was stored, or a first read still in flight, then opens the
   * card's code field.
   */
  const recheckCodeUsable = (id: string) => {
    if (!authUser) return;
    void fetchAndApplyPreferences().then(() => {
      if (authenticatorCodeUsable(useAuthStore.getState().user) !== true) return;
      setCodeEntryIds((current) => withId(current, id));
      if (rowErrorsRef.current[id] === 'mfaNoAuthenticator') announce('mfaRequired');
      setRowErrors((current) => (current[id] === 'mfaNoAuthenticator' ? { ...current, [id]: 'mfaRequired' } : current));
    });
  };

  const setGroupError = (identity: string, kind: GroupErrorKind, toasted = false) => {
    setGroupErrors((current) => ({ ...current, [identity]: kind }));
    if (!toasted) announce(kind);
  };

  const clearRowErrors = (ids: string[]) => {
    announce();
    setRowErrors((current) => {
      const next = { ...current };
      for (const id of ids) delete next[id];
      return next;
    });
    // Issue #4459 — keeps `driftedIds` in sync with `rowErrors`: a drifted
    // card the approver decides individually (or that's swept into a fresh
    // `decideGroup` call) must rejoin ordinary grouping, same as before.
    setDriftedIds((current) => {
      if (ids.every((id) => !current.has(id))) return current;
      const next = new Set(current);
      for (const id of ids) next.delete(id);
      return next;
    });
  };

  /** Drops the rows the server actually decided: its answer IS the authority
   *  here. A single decision reads the list again behind it; for a batch the
   *  30s poll reconciles anything else. */
  const removeApprovals = (ids: ReadonlySet<string>) => {
    const next = approvalsRef.current.filter((approval) => !ids.has(approval.id));
    approvalsRef.current = next;
    setApprovals(next);
  };

  /** Relative expiry for a row, evaluated against the ticking `now` state
   *  (critique #3) rather than a fresh `Date.now()` read — a card whose
   *  window closed since the last 30s poll shows as expired the moment the
   *  next EXPIRY_TICK_MS tick lands, not only once the poll catches up.
   *
   *  Sweep G2-10: a multi-day approval window (Partner-Wide policies can run
   *  up to 7 days) used to read "Expires in 10079 min" — rolled up to the
   *  largest sensible unit: minutes below 90, hours below 48h, days above. */
  const expiryLabel = (expiresAt: string): string => {
    const remainingMs = new Date(expiresAt).getTime() - now;
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return t('expired');
    if (remainingMs < 60_000) return t('expiresSoon');
    const remainingMinutes = remainingMs / 60_000;
    if (remainingMinutes < 90) return t('expiresIn', { minutes: Math.floor(remainingMinutes) });
    const remainingHours = remainingMs / 3_600_000;
    if (remainingHours < 48) return t('expiresInHours', { hours: Math.floor(remainingHours) });
    return t('expiresInDays', { days: Math.floor(remainingMs / 86_400_000) });
  };

  const openDenyForm = (id: string) => {
    if (busy) return;
    setDenyReason('');
    setDenyingGroupIdentity(null);
    setDenyingId((current) => (current === id ? null : id));
  };

  const openGroupDenyForm = (identity: string) => {
    if (busy) return;
    setGroupDenyReason('');
    setDenyingId(null);
    setDenyingGroupIdentity((current) => (current === identity ? null : identity));
  };

  const openAlwaysAllow = (approval: PendingApproval, opKey: string, kind: AiAgentKind, heading: HTMLElement | null) => {
    if (busy) return;
    askedHeadingRef.current = heading;
    setAlwaysAllowTarget({ approval, opKey, kind });
  };

  const decide = async (
    approval: PendingApproval,
    decision: 'approve' | 'deny',
    reason?: string,
    /** W03 (#5612): STRICT pattern descriptions ticked on the script-review
     *  disclosure's ScriptProposalApprovalCard. Only ever set on an approve. */
    opts?: { acknowledgedPatterns?: string[] },
  ) => {
    if (busy) return;
    // The button's own `aria-disabled` state is driven by the ticking `now`
    // state, which can lag reality by up to EXPIRY_TICK_MS (10s) — a card
    // can still read enabled, or even "Expires in 1 min", for a few seconds
    // after it has actually expired. Re-checking against a FRESH
    // `Date.now()` here (not the stale `now` state) closes that click-time
    // race instead of letting it round-trip to the server only to 410.
    if (isExpired(approval.expiresAt, Date.now())) {
      setDecisionError(approval.id, 'expired');
      return;
    }

    // Also for the Approve of the open script proposal, which does not know of the device.
    if (decision === 'approve' && needsDeviceFirst(approval) && approverDevice !== 'present') {
      if (approverDevice === 'missing') setDecisionError(approval.id, 'noApproverDevice');
      return;
    }

    // A card that takes a code or the critical re-auth sends it with this
    // approve only; a deny never carries one.
    const secret = decision === 'approve' ? takeSecret(approval) : undefined;
    if (decision === 'approve' && codeEntryIds.has(approval.id) && !secret) {
      setDecisionError(approval.id, 'mfaRequired');
      return;
    }
    if (decision === 'approve' && takesReauth(approval) && !secret) {
      setDecisionError(approval.id, 'reauthRequired');
      return;
    }

    setDecidingIds(new Set([approval.id]));
    clearRowErrors([approval.id]);
    let codeSent = false;
    ownDecisionRef.current = true;

    try {
      // Every approve passes the row's approvalScope: a SUPERVISED card is the
      // requester's own plain-click decision (#5600), and without the scope
      // decideIntentApproval falls back to the four-eyes passkey ceremony and
      // stops on "register a device". `opts` (the script-proposal card's STRICT
      // acknowledgements) is only appended when present.
      const scope = knownApprovalScope(approval.approvalScope);
      const outcome =
        decision === 'approve'
          // silentSuccess: the toast below is this path's one success message.
          ? await decideIntentApproval(approval.id, 'approve', undefined, scope, {
              ...opts,
              silentSuccess: true,
              mfaRequiredMessage: t(/* i18n-dynamic */ `errors.${mfaRequiredKind}`),
              reauthRequiredMessage: t('errors.reauthRequired'),
              ...secretOpts(secret),
              ...(secret ? { onCodeSent: () => { codeSent = true; } } : {}),
            })
          : await decideIntentApproval(approval.id, 'deny', reason?.trim() || undefined);
      if (outcome === 'needs_device' || outcome === 'not_sole_approver') {
        if (codeSent) {
          if (secret?.kind === 'totp') markCodeSpent(approval.id);
        } else if (secret) restoreCode(approval.id, secret.value);
        setDecisionError(approval.id, outcome === 'needs_device' ? 'noApproverDevice' : 'notSoleApprover', outcome === 'not_sole_approver');
        return;
      }
      setDenyingId(null);
      setReviewOpenId((cur) => (cur === approval.id ? null : cur));
      forgetCode(approval.id);
      // Critique #7: the row otherwise just vanishes with no confirmation
      // that anything happened. Approve only — a denial's own form already
      // stays open through the click, and the row disappearing IS the
      // confirmation there. A `refused` approve is not an approval: the
      // request was denied, and decideIntentApproval has already shown that
      // as an error with the reason.
      if (decision === 'approve' && outcome !== 'refused') {
        showToast({
          type: 'success',
          message: t('approveToast', {
            action: approval.actionLabel,
            org: approval.orgName ?? t('unknownOrganization'),
          }),
        });
      }
      // At once, so that the focus goes on and a read that fails does not leave
      // a decided request with its buttons; the list is read behind it.
      removeApprovals(new Set([approval.id]));
      // A count asked for before the decision no longer counts.
      countVersionRef.current += 1;
      await loadApprovals({ silent: true, withCount: true });
    } catch (err) {
      if (secret && !codeSent) restoreCode(approval.id, secret.value);
      const kind =
        decision === 'approve'
          ? approveErrorKind(approval.id, err, codeSent, secret?.kind)
          : classifyDecideError(err);
      // Genuine session expiry — send the user to login the same way
      // loadApprovals does.
      if (kind === null) UNAUTHORIZED();
      else setDecisionError(approval.id, kind, err instanceof ActionError && kind !== 'reauthRequired');
      if (kind !== null && STALE_LIST_KINDS.has(kind)) await loadApprovals({ silent: true, withCount: true });
    } finally {
      setDecidingIds(new Set());
      endOwnDecision();
    }
  };

  /**
   * "Approve and always allow": approve the card the normal way FIRST, then
   * ask a second approver to pre-authorize the op key for future runs.
   * Graduation never retro-authorizes the card being decided right now — the
   * promote POST only raises a request; nothing is granted here.
   *
   * The approve and the promote are reported separately on failure: a failed
   * promote after a successful approve must say so explicitly (the card is
   * already decided) rather than read as "the whole action failed".
   */
  // Back to the button when the question closes. When the card is gone so is this
  // heading, and `useListFocus` takes the focus to the next request.
  const notePressed = useDialogReturnFocus(alwaysAllowTarget !== null, alwaysAllowTarget !== null, askedHeadingRef);
  const confirmAlwaysAllow = async () => {
    const target = alwaysAllowTarget;
    if (!target || alwaysAllowBusy) return;

    const secret = takeSecret(target.approval);
    if (codeEntryIds.has(target.approval.id) && !secret) {
      setDecisionError(target.approval.id, 'mfaRequired');
      setAlwaysAllowTarget(null);
      return;
    }
    if (takesReauth(target.approval) && !secret) {
      setDecisionError(target.approval.id, 'reauthRequired');
      setAlwaysAllowTarget(null);
      return;
    }

    setAlwaysAllowBusy(true);
    setDecidingIds(new Set([target.approval.id]));
    clearRowErrors([target.approval.id]);
    let codeSent = false;
    let readBehind: Promise<void> | undefined;
    ownDecisionRef.current = true;

    try {
      const scope = knownApprovalScope(target.approval.approvalScope);
      const outcome = secret
        ? await decideIntentApproval(target.approval.id, 'approve', undefined, scope, {
            ...secretOpts(secret),
            onCodeSent: () => { codeSent = true; },
            mfaRequiredMessage: t(/* i18n-dynamic */ `errors.${mfaRequiredKind}`),
            reauthRequiredMessage: t('errors.reauthRequired'),
          })
        : await decideIntentApproval(target.approval.id, 'approve', undefined, scope, {
            reauthRequiredMessage: t('errors.reauthRequired'),
          });
      if (outcome === 'needs_device' || outcome === 'not_sole_approver') {
        if (codeSent) {
          if (secret?.kind === 'totp') markCodeSpent(target.approval.id);
        } else if (secret) restoreCode(target.approval.id, secret.value);
        setDecisionError(target.approval.id, outcome === 'needs_device' ? 'noApproverDevice' : 'notSoleApprover', outcome === 'not_sole_approver');
        return;
      }

      forgetCode(target.approval.id);
      // Decided either way: the card goes at once, and the list is read behind it.
      removeApprovals(new Set([target.approval.id]));
      readBehind = loadApprovals({ silent: true, withCount: true });

      // The approve was refused (already shown as an error) and the request
      // denied, so there is nothing to always allow.
      if (outcome === 'refused') return;

      try {
        await runAction({
          // Inline thunk: the no-silent-mutations guard walks parents for an
          // enclosing runAction call, so a hoisted thunk reads as an
          // unwrapped mutation even when passed straight in.
          request: () =>
            fetchWithAuth('/ai/agents/graduation/promote', {
              method: 'POST',
              body: JSON.stringify({
                orgId: target.approval.orgId,
                kind: target.kind,
                opKey: target.opKey,
              }),
            }),
          successMessage: t('alwaysAllow.toasts.requested'),
          // The approve above already succeeded — this copy must say so,
          // not imply the whole action failed.
          errorFallback: t('alwaysAllow.errors.approvedPromoteFailed'),
          // A CATCH-ALL, not a lookup for one known token: `extractApiError`
          // prefers a server-supplied `error`/`message` string verbatim over
          // `errorFallback`, so without this every non-`policy_decide_disabled`
          // failure (a generic 500, a validation 400) would show the raw
          // server text instead of the "approved, but…" copy this affordance
          // exists to guarantee.
          friendly: (code) =>
            code === 'policy_decide_disabled'
              ? t('alwaysAllow.errors.policyDecideDisabled')
              : t('alwaysAllow.errors.approvedPromoteFailed'),
        });
      } catch {
        // Already toasted by runAction above with copy naming the approve as
        // having succeeded — nothing further to surface here.
      }
    } catch (err) {
      if (secret && !codeSent) restoreCode(target.approval.id, secret.value);
      const kind = approveErrorKind(target.approval.id, err, codeSent, secret?.kind);
      if (kind === null) UNAUTHORIZED();
      else setDecisionError(target.approval.id, kind, err instanceof ActionError && kind !== 'reauthRequired');
      if (kind !== null && STALE_LIST_KINDS.has(kind)) {
        // The card says what happened, and its buttons wait for the read; the question does not.
        setAlwaysAllowBusy(false);
        setAlwaysAllowTarget(null);
        await loadApprovals({ silent: true, withCount: true });
      }
    } finally {
      setAlwaysAllowBusy(false);
      setAlwaysAllowTarget(null);
      setDecidingIds(new Set());
      void Promise.resolve(readBehind).finally(endOwnDecision);
    }
  };

  /**
   * Decide a whole group with ONE ceremony. The three whole-batch refusals
   * decide NOTHING, so every card stays on screen and the reason goes on the
   * header; a 200 can still carry per-row failures, and only the rows the
   * server actually decided are removed.
   */
  const decideGroup = async (
    /** A per-org header passes its live group; the cross-org panel passes the
     *  FROZEN set its approver reviewed, under its own `xorg` identity — so
     *  error and deciding state can never land on a per-org header. */
    group: Pick<ApprovalGroup, 'identity' | 'members'>,
    decision: 'approve' | 'deny',
    reason?: string,
    scope: ApprovalBatchScope = 'same_org',
  ) => {
    if (busy) return;
    const ids = group.members.map((member) => member.id);

    // Same click-time race as the single-card `decide` above, checked
    // against a fresh `Date.now()` rather than the ticking `now` state: any
    // member having expired since the last EXPIRY_TICK_MS tick refuses the
    // WHOLE batch client-side rather than letting the server 410 mid-batch.
    if (group.members.some((member) => isExpired(member.expiresAt, Date.now()))) {
      setGroupError(group.identity, 'expired');
      return;
    }

    // #4460: mirror the server's hard cap (`BATCH_MAX` in
    // services/approvals/batchDecide.ts, sourced from the same
    // `APPROVAL_BATCH_MAX` constant) client-side. Unreachable today at the
    // 25-row inbox page size, but the two limits are independent numbers —
    // this is what keeps a future page-size bump from silently outrunning
    // the batch cap and turning "Approve all" into a guaranteed 422 with no
    // WebAuthn ceremony even attempted.
    if (ids.length > APPROVAL_BATCH_MAX) {
      setGroupError(group.identity, 'batchTooLarge');
      return;
    }

    setDecidingIds(new Set(ids));
    setDecidingGroupIdentity(group.identity);
    clearRowErrors(ids);
    setGroupErrors((current) => {
      const next = { ...current };
      delete next[group.identity];
      return next;
    });

    try {
      const trimmedReason = reason?.trim() || undefined;
      // Only a cross-org call passes the 4th argument, so the same-org call
      // stays exactly what it was before scopes existed.
      const outcome =
        scope === 'cross_org'
          ? await decideIntentApprovalBatch(ids, decision, trimmedReason, 'cross_org')
          : await decideIntentApprovalBatch(ids, decision, trimmedReason);
      // A denial has no ceremony: its refusal came from the server, in a toast. For
      // an approval the answer does not tell which of the two refused; better
      // twice than never.
      const toasted = decision === 'deny';
      if (outcome.outcome === 'needs_device') {
        setGroupError(group.identity, 'noApproverDevice', toasted);
        return;
      }
      if (outcome.outcome === 'batch_step_up') {
        setGroupError(group.identity, 'batchStepUp', toasted);
        return;
      }
      if (outcome.outcome === 'batch_not_homogeneous') {
        // Issue #4459: use the server's `offending` ids to deselect just
        // those cards — mark each with a per-row error (excludes it from
        // grouping on the next render, via `buildSections`'s `driftedIds`)
        // instead of banner-ing and freezing the WHOLE group, including the
        // members that are still perfectly batchable. Only fall back to the
        // old whole-group banner when the server didn't name any offending
        // ids (defensive — should not happen after the `offending` plumbing
        // fix in `authenticator.ts`/`intentApprovals.ts`).
        if (outcome.offending.length > 0 && scope === 'cross_org') {
          // Cross-org refusal: drop the offending cards from the cross-org
          // panel only. The survivors re-form as a smaller panel whose
          // reviewed set no longer matches, so it asks for a fresh review.
          setCrossOrgDriftedIds((current) => {
            const next = new Set(current);
            for (const id of outcome.offending) next.add(id);
            return next;
          });
          if (!toasted) announce('batchNotHomogeneous');
        } else if (outcome.offending.length > 0) {
          setRowErrors((current) => {
            const next = { ...current };
            for (const id of outcome.offending) next[id] = 'driftedFromBatch';
            return next;
          });
          if (!toasted) announce('driftedFromBatch');
          setDriftedIds((current) => {
            const next = new Set(current);
            for (const id of outcome.offending) next.add(id);
            return next;
          });
        } else {
          setGroupError(group.identity, 'batchNotHomogeneous', toasted);
        }
        return;
      }
      // Defense-in-depth only: the client-side APPROVAL_BATCH_MAX check above
      // refuses an oversized group before this call is ever made, so the
      // server only answers `batch_too_large` on a stale bundle or a group
      // that grew between render and submit.
      if (outcome.outcome === 'batch_too_large') {
        setGroupError(group.identity, 'batchTooLarge', toasted);
        return;
      }
      if (outcome.outcome === 'batch_scope_not_permitted') {
        setGroupError(group.identity, 'batchScopeNotPermitted', toasted);
        return;
      }
      if (outcome.outcome === 'batch_mfa_required') {
        setGroupError(group.identity, 'batchMfaRequired', toasted);
        return;
      }

      const decided = new Set<string>();
      const failures: Record<string, DecisionErrorKind> = {};
      const reported = new Set<string>();
      for (const result of outcome.results) {
        reported.add(result.id);
        if (result.httpStatus < 300) decided.add(result.id);
        else failures[result.id] = rowErrorKind(result);
      }
      // An id the server never reported on is NOT quietly assumed decided —
      // that would drop a still-pending card off the approver's inbox.
      for (const id of ids) {
        if (!reported.has(id)) failures[id] = 'decisionFailed';
      }

      setDenyingGroupIdentity(null);
      if (Object.keys(failures).length > 0) {
        // A card the batch could not approve for want of a second factor can
        // still be approved on its own with a code, when the account can
        // have one.
        const needCode = Object.keys(failures).filter((id) => failures[id] === 'mfaRequired');
        if (codeFieldOffered) {
          if (needCode.length > 0) setCodeEntryIds((current) => new Set([...current, ...needCode]));
        } else {
          for (const id of needCode) failures[id] = 'mfaNoAuthenticator';
        }
        setRowErrors((current) => ({ ...current, ...failures }));
        announce(...new Set(Object.values(failures)));
      }
      if (decided.size > 0) {
        const unread = approvalsRef.current.some((row) => !ids.includes(row.id) && groupIdentity(row) === group.identity);
        if (unread || Object.keys(failures).length === 0) {
          setGroupRounds((current) => ({ ...current, [group.identity]: (current[group.identity] ?? 0) + 1 }));
        }
        removeApprovals(decided);
        // Paper cut: `removeApprovals` above only shrinks the VISIBLE list.
        // Unlike the single-card `decide()` path (which refreshes via
        // `loadApprovals({ withCount: true })`), this batch path never
        // touched `totalCount`, so the "Showing N of M" footer kept
        // reporting the pre-decision total after a group was decided. Adjust
        // it by the same authoritative per-row count `removeApprovals` used,
        // rather than a refetch — same reasoning as `removeApprovals`'s own
        // comment: the per-row results already ARE the ground truth.
        //
        // Race: the mount-time `/pending/count` request can still be in
        // flight when this decision resolves. `totalCount` is `null` until
        // that first response lands, so decrementing it here would either
        // no-op against `null` or, worse, get silently overwritten a moment
        // later when the in-flight request finally resolves with the STALE
        // pre-decision total. Bump `countVersionRef` unconditionally so any
        // such in-flight response is discarded on arrival; when `totalCount`
        // is still `null` there is nothing to decrement, so fetch a fresh
        // (post-decision, authoritative) count instead of leaving the footer
        // permanently blank.
        countVersionRef.current += 1;
        if (totalCount !== null) {
          setTotalCount((current) => (current !== null ? Math.max(0, current - decided.size) : current));
        } else {
          void refreshCount();
        }
      }
    } catch (err) {
      const kind = classifyDecideError(err);
      if (kind === null) UNAUTHORIZED();
      else setGroupError(group.identity, kind, err instanceof ActionError);
    } finally {
      setDecidingIds(new Set());
      setDecidingGroupIdentity(null);
    }
  };

  /** What a button of a card is about. Two cards can ask for the same action, so
   *  the device and the organization are in it. */
  const requestTitle = (approval: PendingApproval) =>
    [approval.actionLabel, approval.targetDevice?.hostname, approval.orgName ?? t('unknownOrganization')]
      .filter(Boolean)
      .join(', ');

  /** One approval card. Extracted so a grouped section and a standalone row
   *  render the exact same card — a group must never quietly get a different
   *  affordance from the card it collects. */
  const renderRow = (approval: PendingApproval) => {
    const title = requestTitle(approval);
    const isDeciding = decidingIds.has(approval.id);
    const rowError = rowErrors[approval.id];
    const rowErrorId = rowError ? `approval-error-${approval.id}` : undefined;
    const alwaysAllow = alwaysAllowTargetFor(
      approval,
      approval.orgId !== null ? orgGraduation.get(approval.orgId) : undefined,
    );
    // Critique #3: a card whose window closed since the last poll must read
    // (and act) as expired the moment the ticking clock notices, not only
    // once the next poll removes it.
    const expired = isExpired(approval.expiresAt, now);
    const actionsDisabled = busy || expired;
    // An operator_plan the card cannot render (malformed / zero effects) must
    // not be approvable: the approver would be signing what they cannot read.
    // A card that takes a code waits for one before its approve can be sent.
    const takesCode = codeEntryIds.has(approval.id);
    // #13133: the critical re-auth field (or, for an account with nothing to
    // re-authenticate with, the notice that says how to get a factor).
    const reauthEntry = takesReauth(approval);
    // A person without an approver device is told so before a password is asked for.
    const deviceState = needsDeviceFirst(approval) ? approverDevice : 'present';
    // After a press the same sentence stands there as the error, once.
    const deviceMissingId = deviceState === 'missing' && rowError !== 'noApproverDevice' ? `approval-device-missing-${approval.id}` : undefined;
    const approveDisabled =
      actionsDisabled ||
      deviceState !== 'present' ||
      ((takesCode || reauthEntry) && !codeValues[approval.id]?.trim()) ||
      (isOperatorPlanApproval(approval.actionToolName) && !isOperatorPlanReadable(approval.actionArguments));
    // W03 (#5612): only a run_script row fanned out from a proposal carries
    // this — every other tool keeps the plain risk-summary line.
    const proposalId =
      approval.actionToolName === 'run_script' && typeof approval.actionArguments?.proposalId === 'string'
        ? (approval.actionArguments.proposalId as string)
        : null;
    // Enter in the password or code field is the row's Approve: not where that one is
    // left out for the ticks of the open proposal, and not again for a key held down.
    const approveOnEnter = (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Enter' || event.repeat || !(event.target instanceof HTMLInputElement)) return;
      // The Enter that confirms a text being composed (Safari: key code 229 only).
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (!approveDisabled && reviewOpenId !== approval.id) void decide(approval, 'approve');
    };
    // Sweep G2-4: the anchor a `#intent-<uuid>` deep link (RunDetailPage's
    // "View approval" trace link) targets, and the transient ring-highlight
    // once it's scrolled into view.
    const isHighlighted =
      (approval.intentId !== null && approval.intentId === highlightedIntentId) ||
      approval.id === highlightedApprovalId;
    return (
      <article
        key={approval.id}
        id={approval.intentId ? `intent-${approval.intentId}` : undefined}
        className={`border-b px-5 py-5 last:border-b-0 ${expired ? 'opacity-60' : ''} ${
          isHighlighted ? 'ring-2 ring-primary ring-inset' : ''
        }`}
        data-testid={`approval-row-${approval.id}`}
        data-focus-row={approval.id}
      >
        <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0 flex-1">
            {/* Critique #1: the org name is the first line of every card —
                two orgs' identically-named actions must never look alike. */}
            <p
              id={`approval-org-${approval.id}`}
              className="text-xs font-medium text-muted-foreground"
              data-testid={`approval-org-${approval.id}`}
            >
              <OrganizationName
                id={approval.orgName ? approval.orgId : null}
                name={approval.orgName ?? t('unknownOrganization')}
              />
            </p>
            {approval.ticket && (
              <p className="text-xs font-medium">
                <TicketName
                  id={approval.ticket.id}
                  name={t('ticketLink', { number: approval.ticket.number ?? approval.ticket.id.slice(0, 8) })}
                  testId="approval-ticket-link"
                />
              </p>
            )}
            <div className="mt-0.5 flex flex-wrap items-center gap-2">
              {/* Where the focus goes after a decision: never to a button, so
                  that one more Enter decides nothing nobody has read. */}
              <h2
                id={`approval-title-${approval.id}`}
                tabIndex={-1}
                data-focus-first=""
                aria-describedby={`approval-org-${approval.id}${approval.targetDevice ? ` approval-target-device-${approval.id}` : ''}`}
                className="min-w-0 break-words text-base font-semibold text-foreground"
              >
                {approval.actionLabel}
              </h2>
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-semibold ${riskClass[approval.riskTier]}`}
              >
                {t(/* i18n-dynamic */ `risk.${approval.riskTier}`)}
              </span>
              {expired && (
                <span className={badgeClass('muted')} data-testid={`approval-expired-badge-${approval.id}`}>
                  {t('expired')}
                </span>
              )}
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {approval.origin === 'ai_agent' ? (
                <>
                  {/* Purple Bot badge matches NotificationCenter's `ai` typeConfig. */}
                  <span
                    className="mr-1.5 inline-flex items-center rounded-full bg-purple-100 px-1.5 py-0.5 align-middle text-purple-700 dark:bg-purple-900/40 dark:text-purple-200"
                    data-testid={`approval-agent-badge-${approval.id}`}
                  >
                    <Bot className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                  {t('proposedByAgent', {
                    agent: approval.agentName ?? approval.requestingClientLabel,
                  })}
                </>
              ) : (
                t('requestedBy', { client: approval.requestingClientLabel })
              )}
              <span aria-hidden="true"> &middot; </span>
              {formatRelativeTime(new Date(approval.createdAt))}
              <span aria-hidden="true"> &middot; </span>
              <span data-testid={`approval-expiry-${approval.id}`}>
                {expiryLabel(approval.expiresAt)}
              </span>
            </p>
            {approval.origin === 'ai_agent' && (
              // #6202: an operator read "shadow" as "observe only" and
              // approved cards expecting a dry run. This row has no access to
              // the proposing run's mode (shadow vs act), so the wording is
              // generic to any agent-proposed intent rather than claiming a
              // specific mode.
              <p
                className="mt-1 text-sm font-medium text-warning-strong"
                data-testid={`approval-agent-execute-notice-${approval.id}`}
              >
                {t('proposedByAgentExecuteNotice')}
              </p>
            )}
            {approval.targetDevice && (
              // Under a group header every card names the same tool and
              // action, so the hostname is the ONLY thing that tells the
              // approver which machine each row is about.
              <p
                id={`approval-target-device-${approval.id}`}
                className="mt-1 text-sm text-muted-foreground"
                data-testid={`approval-target-device-${approval.id}`}
              >
                <Trans
                  t={t}
                  i18nKey="targetDevice"
                  components={{ device: <DeviceName id={approval.targetDevice.id} name={approval.targetDevice.hostname} /> }}
                />
              </p>
            )}
            {isDiagnosticAccessApproval(approval.actionToolName) ? (
              <DiagnosticAccessApprovalDetails args={approval.actionArguments} approvalId={approval.id} />
            ) : approval.riskSummary && (
              <p className="mt-3 max-w-3xl break-words text-sm text-foreground/80">
                {approval.riskSummary}
              </p>
            )}
            {approval.targetDeviceList && (
              // #14795: the devices a removal is pinned to, named for this reader (the summary only counts them).
              <ApprovalDeviceList
                list={approval.targetDeviceList}
                testId={`approval-device-list-${approval.id}`}
                className="mt-2 max-w-3xl"
              />
            )}
            {isOperatorPlanApproval(approval.actionToolName) && (
              // Rendered INLINE, not behind a toggle like the script proposal:
              // the script card fetches a body, this one is already in the
              // arguments, and an approver must not be able to approve a
              // multi-effect identity plan without the list on screen. Approve
              // and deny stay on the existing buttons (no second mutation path).
              <div data-testid={`approval-operator-plan-${approval.id}`}>
                <OperatorPlanApprovalCard args={approval.actionArguments} />
              </div>
            )}
            {!proposalId && !isDiagnosticAccessApproval(approval.actionToolName) && !isOperatorPlanApproval(approval.actionToolName)
              && !(approval.actionToolName === 'manage_ai_agents' && approval.actionArguments?.lane === 'wisp') && (
              // Three of the excluded kinds show what they do in their own card. A
              // Wisp promotion says it in its summary; its arguments are code names.
              <ApprovalParameters
                input={approval.actionArguments}
                className="mt-3 max-w-3xl"
                heightClass="max-h-64"
                testId={`approval-parameters-${approval.id}`}
              />
            )}
            {proposalId && (
              <div className="mt-3">
                <button
                  type="button"
                  id={`approval-script-review-${approval.id}`}
                  aria-labelledby={`approval-script-review-${approval.id} approval-title-${approval.id}`}
                  data-testid={`approval-script-review-toggle-${approval.id}`}
                  aria-expanded={reviewOpenId === approval.id}
                  onClick={() => setReviewOpenId((cur) => (cur === approval.id ? null : approval.id))}
                  className="text-xs font-medium text-blue-500 underline hover:text-blue-400"
                >
                  {t(/* i18n-dynamic */ 'ai:scriptProposal.title')}
                </button>
                {/* Mounted lazily: the card fetches the full script body, and
                    a list of twenty pending approvals must not fetch twenty
                    script bodies. */}
                {reviewOpenId === approval.id && (
                  <ScriptProposalApprovalCard
                    proposalId={proposalId}
                    requestTitle={title}
                    onApprove={(acknowledgedPatterns) =>
                      void decide(approval, 'approve', undefined, { acknowledgedPatterns })
                    }
                    onReject={() => openDenyForm(approval.id)}
                    onChanged={() => void loadApprovals({ silent: true, withCount: true })}
                  />
                )}
              </div>
            )}
            {denyingId === approval.id && (
              <div
                className="mt-4 rounded-lg border bg-muted/40 p-3"
                data-testid={`approval-deny-form-${approval.id}`}
              >
                <label
                  className="text-sm font-medium"
                  htmlFor={`approval-deny-reason-${approval.id}`}
                >
                  {t('denyPrompt')}
                </label>
                <textarea
                  id={`approval-deny-reason-${approval.id}`}
                  className="mt-2 w-full rounded-md border bg-background px-3 py-2 text-sm"
                  rows={2}
                  // Mirrors the server's z.string().max(500): without a
                  // client cap the 400 surfaces as generic copy and the
                  // typed reason's rejection is opaque.
                  maxLength={500}
                  value={denyReason}
                  placeholder={t('denyReasonPlaceholder')}
                  onChange={(event) => setDenyReason(event.target.value)}
                  aria-describedby={
                    approval.actionToolName === 'uac_intercept'
                      ? `approval-deny-reason-hint-${approval.id}`
                      : undefined
                  }
                  data-testid={`approval-deny-reason-${approval.id}`}
                />
                {approval.actionToolName === 'uac_intercept' && (
                  // PAM elevation: the web DTO carries no elevationRequestId,
                  // so the tool name is the discriminant (as on mobile).
                  <p
                    id={`approval-deny-reason-hint-${approval.id}`}
                    className="mt-1 text-xs text-muted-foreground"
                    data-testid={`approval-deny-reason-hint-${approval.id}`}
                  >
                    {t('denyReasonShownToUserHint')}
                  </p>
                )}
                <p
                  className="mt-1 text-right text-xs text-muted-foreground"
                  data-testid={`approval-deny-reason-count-${approval.id}`}
                >
                  {t('charCount', { count: denyReason.length, max: 500 })}
                </p>
                <div className="mt-2 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (isDeciding) return;
                      // This form goes; the button that opened it stays. With the script
                      // proposal open that one is in the proposal, under its heading button.
                      (document.getElementById(`approval-deny-button-${approval.id}`)
                        ?? document.getElementById(`approval-script-review-${approval.id}`))?.focus();
                      setDenyingId(null);
                    }}
                    aria-disabled={isDeciding}
                    className="inline-flex h-9 items-center rounded-lg border px-3 text-sm font-medium transition-colors hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                    data-testid={`approval-deny-cancel-${approval.id}`}
                  >
                    {t('cancel')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void decide(approval, 'deny', denyReason)}
                    aria-disabled={busy}
                    aria-busy={isDeciding}
                    aria-label={t('confirmDenyNamed', { title })}
                    aria-describedby={rowErrorId}
                    className="inline-flex h-9 items-center gap-2 rounded-lg bg-destructive px-3 text-sm font-medium text-destructive-foreground transition-colors hover:bg-destructive/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                    data-testid={`approval-deny-confirm-${approval.id}`}
                  >
                    {isDeciding && (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    )}
                    {isDeciding ? t('deciding') : t('confirmDeny')}
                  </button>
                </div>
              </div>
            )}
            {rowError && (
              <div
                className="mt-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
                id={rowErrorId}
                data-testid={`approval-error-${approval.id}`}
              >
                {t(/* i18n-dynamic */ `errors.${rowError}`)}
                {rowError === 'noApproverDevice' && (
                  <>
                    {' '}
                    <RegisterApproverDeviceLink />
                  </>
                )}
              </div>
            )}
            {deviceMissingId && (
              <p id={deviceMissingId} className="mt-3 text-sm text-muted-foreground" data-testid={deviceMissingId}>
                {t('errors.noApproverDevice')} <RegisterApproverDeviceLink />
              </p>
            )}
            <div onKeyDown={approveOnEnter}>
              {takesCode && (
                <ApprovalMfaCodeField
                  approvalId={approval.id}
                  value={codeValues[approval.id] ?? ''}
                  spent={codeSpentIds.has(approval.id)}
                  disabled={actionsDisabled}
                  onChange={(value) => setCodeValues((current) => ({ ...current, [approval.id]: value }))}
                />
              )}
              {reauthEntry && (deviceState === 'present' || reauthUnavailable) && (
                <ApprovalReauthEntry
                  approvalId={approval.id}
                  mode={reauthModeFor(approval.id)}
                  modes={reauthModesAvailable}
                  value={codeValues[approval.id] ?? ''}
                  disabled={actionsDisabled}
                  onChange={(value) => setCodeValues((current) => ({ ...current, [approval.id]: value }))}
                  onModeChange={(mode) => {
                    setReauthModes((current) => ({ ...current, [approval.id]: mode }));
                    // A password must never land in the code field, or the reverse.
                    setCodeValues((current) => {
                      if (!(approval.id in current)) return current;
                      const next = { ...current };
                      delete next[approval.id];
                      return next;
                    });
                  }}
                />
              )}
            </div>
          </div>

          {/* While the script proposal is open its own buttons decide: they ask for the ticks. */}
          {reviewOpenId !== approval.id && (
            <div className="flex shrink-0 items-center gap-2 md:pt-0.5">
              <button
                type="button"
                id={`approval-deny-button-${approval.id}`}
                onClick={() => {
                  if (!actionsDisabled) openDenyForm(approval.id);
                }}
                aria-disabled={actionsDisabled}
                aria-label={t('denyNamed', { title })}
                aria-expanded={denyingId === approval.id}
                className="inline-flex h-10 items-center gap-2 rounded-lg border px-4 text-sm font-medium transition-colors hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                data-testid={`approval-deny-${approval.id}`}
              >
                <X className="h-4 w-4" aria-hidden="true" />
                {t('deny')}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (!approveDisabled) void decide(approval, 'approve');
                }}
                // Not `disabled`: that would drop the focus while it decides, and
                // after a refusal that asks for a code first.
                aria-disabled={approveDisabled}
                aria-busy={isDeciding}
                aria-label={t('approveNamed', { title })}
                aria-describedby={deviceMissingId ?? rowErrorId}
                // emerald-600 + white text is only ~3.8:1 (fails AA); emerald-700
                // clears 4.5:1 in both themes (this button carries no dark:
                // override — it is a solid fill, unaffected by page theme).
                className="inline-flex h-10 items-center gap-2 rounded-lg bg-emerald-700 px-4 text-sm font-medium text-white transition-colors hover:bg-emerald-800 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                data-testid={`approval-approve-${approval.id}`}
              >
                {isDeciding ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Check className="h-4 w-4" aria-hidden="true" />
                )}
                {isDeciding ? t('deciding') : t('approve')}
              </button>
              {alwaysAllow && (
                <button
                  type="button"
                  onClick={() => {
                    if (approveDisabled) return;
                    openAlwaysAllow(approval, alwaysAllow.opKey, alwaysAllow.kind, document.getElementById(`approval-title-${approval.id}`));
                  }}
                  aria-disabled={approveDisabled}
                  aria-label={t('alwaysAllow.buttonNamed', { title })}
                  className="inline-flex h-10 items-center gap-2 rounded-lg border border-emerald-600 px-3 text-sm font-medium text-emerald-700 transition-colors hover:bg-emerald-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 dark:text-emerald-300 dark:hover:bg-emerald-950/30"
                  data-testid={`approval-always-allow-${approval.id}`}
                >
                  <CheckCheck className="h-4 w-4" aria-hidden="true" />
                  {t('alwaysAllow.button')}
                </button>
              )}
            </div>
          )}
        </div>
      </article>
    );
  };

  // Filter → sort → cluster, in that order (see `sortRows`'s own comment for
  // why sort must run before `clusterByOrg`, not after). All three stages
  // are client-side over `approvals` alone — whatever pages happen to be
  // loaded right now — never a fresh fetch, hence the honest "of N loaded"
  // copy on `filterSummary` below rather than reusing the server-authoritative
  // `pagination.showing` copy.
  const orgOptions = buildOrgOptions(approvals, t('unknownOrganization'))
    .map((option) => ({ ...option, key: option.key || NO_ORGANIZATION }));
  // A filter in force is always named, also when none of its requests is loaded.
  if (orgFilter !== '' && !orgOptions.some((option) => option.key === orgFilter)) {
    orgOptions.push({
      key: orgFilter,
      name: organizations.find((organization) => organization.id === orgFilter)?.name ?? t('unknownOrganization'),
      count: 0,
    });
  }
  const hasActiveFilters = orgFilter !== '' || searchQuery.trim() !== '';
  const filteredApprovals = approvals.filter((approval) => isShown(approval));
  // W03b (owner ruling): once policy has won, Pending lists no Wisp row (the
  // read-only entry lives in Recent). If a row carrying `wispHandled` ever
  // arrives, it is dropped here rather than offered for approval.
  const visibleRows = clusterByOrg(sortRows(filteredApprovals.filter((a) => approvalWispHandled(a) === null), sortOrder));
  const visibleSections = buildSections(visibleRows, driftedIds);
  // Same rows, same drift set: a filter, a search or a drifted card shapes the
  // cross-org panels exactly as it shapes the per-org groups below them.
  // Cross-org panels also skip what a cross-org batch alone refused.
  const crossOrgGroups = buildCrossOrgGroups(
    visibleRows,
    crossOrgDriftedIds.size === 0 ? driftedIds : new Set([...driftedIds, ...crossOrgDriftedIds]),
  );
  // Rows are searched and filtered here, so only the loaded ones are.
  const moreWaiting = nextCursor !== null;
  const loadedCount = formatNumber(approvals.length);
  const groupTitle = (group: ApprovalGroup) =>
    [approvalToolName(t, i18n, group), group.members[0]?.orgName ?? t('unknownOrganization')].join(', ');
  const groupErrorId = (group: ApprovalGroup) =>
    groupErrors[group.identity] ? `approval-group-error-${group.testKey}` : undefined;
  const headerOrg = orgScope.scope === 'org' ? orgScope.org : null;
  /** Only the filters go: the request that the address names was not followed again. */
  const clearFilters = () => {
    const intent = hashIntentHandledRef.current;
    const approval = hashApprovalHandledRef.current;
    setHashParams({ org: '', q: '' });
    hashIntentHandledRef.current = intent;
    hashApprovalHandledRef.current = approval;
  };

  return (
    <div className="space-y-6" data-testid="approvals-inbox" onClickCapture={notePressed}>
      <PageHeader
        testId="approvals-page-header"
        icon={<ShieldCheck className="h-5 w-5" aria-hidden="true" />}
        title={t('title')}
        description={t('description')}
      />

      <p role="alert" className="sr-only" data-testid="approvals-announcement">
        {announced.kinds.length > 0 && (
          <span key={announced.turn}>
            {announced.kinds.map((kind) => t(/* i18n-dynamic */ `errors.${kind}`)).join(' ')}
          </span>
        )}
      </p>

      <ApproverAssuranceNotice />

      {intentGoneNotice && (
        // Sweep G2-4: the `#intent-<uuid>` hash named a row that is no longer
        // in the pending set (already decided elsewhere, or expired) — tell
        // the approver instead of silently landing on an unrelated list.
        <div
          className="flex items-center justify-between gap-3 rounded-xl border bg-muted/40 px-4 py-3 text-sm text-muted-foreground"
          data-testid="approval-intent-gone-notice"
        >
          <span>{t('intentNoLongerPending')}</span>
          <button
            type="button"
            onClick={() => {
              setIntentGoneNotice(false);
              clearDeepLinkHash();
            }}
            className="rounded p-1 text-muted-foreground hover:text-foreground"
            data-testid="approval-intent-gone-dismiss"
            aria-label={t('dismiss')}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {linkError && (
        <ErrorState
          title={t('linkedLoadError')}
          onRetry={retryLink}
          testId="approval-link-error"
        />
      )}

      {intentStatus && (
        // Read-only status for a hashed intent that is not in the pending rows
        // (the requester's view of an MCP-originated approval).
        <section
          className="space-y-1 rounded-xl border bg-card px-4 py-3 text-sm"
          data-testid="approval-intent-status-card"
        >
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-medium">{t('intentStatus.title')}</h2>
            <span className="rounded-full border px-2 py-0.5 text-xs font-medium">
              {t(/* i18n-dynamic */ `intentStatus.status.${intentStatus.status}`)}
            </span>
          </div>
          {intentStatus.actionLabel && <p>{intentStatus.actionLabel}</p>}
          {intentStatus.targetSummary && (
            <p className="text-muted-foreground">{intentStatus.targetSummary}</p>
          )}
          {intentStatus.requestingClientLabel && (
            <p className="text-muted-foreground">{intentStatus.requestingClientLabel}</p>
          )}
          {intentStatus.expiresAt && (
            <p className="text-muted-foreground">
              {formatDateTime(intentStatus.expiresAt)}
            </p>
          )}
          {intentStatus.status === 'pending_approval' && (
            <p className="text-muted-foreground">{t('intentStatus.waitingForApprovers')}</p>
          )}
        </section>
      )}

      {hashProposalId && (
        // The deep-linked proposal, read-only: decisions still happen on the
        // pending row below (or in chat); this surface exists for the
        // post-decision states — verification progress and Save to library —
        // and says plainly when the proposal has not run at all (#10399).
        <section className="rounded-xl border bg-card p-4" data-testid="approval-proposal-detail">
          <ScriptProposalApprovalCard
            proposalId={hashProposalId}
            readOnly
            onDismissError={clearDeepLinkHash}
          />
        </section>
      )}

      {refreshFailed && !loading && !loadError && readAt !== null && (
        <ReadFailed
          variant="warning"
          message={t('refreshFailed', { when: formatAge(readAt) })}
          onRetry={() => loadApprovals({ silent: true, withCount: true })}
          testId="approvals-stale"
          retryTestId="approvals-stale-retry"
        />
      )}

      {headerOrg && !loading && !loadError && approvals.length > 0 && orgFilter === '' && (
        <p className="text-sm text-muted-foreground" data-testid="approvals-all-organizations">
          {t('filters.everyOrganization', { name: headerOrg.name })}{' '}
          {orgOptions.some((option) => option.key === headerOrg.id) && (
            <button
              type="button"
              onClick={() => {
                chooseFilter({ org: headerOrg.id });
                // This line goes away; the filter that was set is the place to go on.
                document.getElementById('approvals-filter-org')?.focus();
              }}
              className="font-medium underline underline-offset-4 hover:text-foreground"
            >
              {t('filters.onlyOrganization', { name: headerOrg.name })}
            </button>
          )}
        </p>
      )}

      <div ref={listRef} className="space-y-6">
        {!loadError && (reordering || (!loading && approvals.length > 0)) && (
          <div
            className="flex flex-col gap-3 rounded-xl border bg-card px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
            data-testid="approvals-filters"
          >
            <div className="flex flex-1 flex-wrap items-center gap-2">
              <label className="sr-only" htmlFor="approvals-filter-org">
                {t('filters.orgLabel')}
              </label>
              <select
                id="approvals-filter-org"
                value={orgFilter}
                onChange={(event) => chooseFilter({ org: event.target.value })}
                className="h-9 max-w-full rounded-lg border bg-background px-2 text-sm"
                data-testid="approvals-filter-org"
              >
                <option value="">{moreWaiting
                  ? t('filters.allOrganizationsLoaded', { formatted: loadedCount })
                  : t('filters.allOrganizations', { count: approvals.length })}</option>
                {orgOptions.map((option) => (
                  <option key={option.key} value={option.key}>
                    {moreWaiting
                      ? t('filters.orgOptionLoaded', { name: option.name, formatted: formatNumber(option.count) })
                      : t('filters.orgOption', { name: option.name, count: option.count })}
                  </option>
                ))}
              </select>

              <label className="sr-only" htmlFor="approvals-filter-search">
                {t('filters.searchLabel')}
              </label>
              <div className="relative w-full sm:w-auto sm:min-w-48 sm:max-w-xs sm:flex-1">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <input
                  id="approvals-filter-search"
                  type="search"
                  value={searchQuery}
                  onChange={(event) => chooseFilter({ query: event.target.value })}
                  placeholder={t('filters.searchPlaceholder')}
                  className="h-9 w-full rounded-lg border bg-background pl-8 pr-3 text-sm"
                  data-testid="approvals-filter-search"
                />
              </div>

              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="text-sm font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground"
                  data-testid="approvals-clear-filters"
                >
                  {t('filters.clearFilters')}
                </button>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <div
                className="flex items-center gap-1 rounded-md border p-1"
                role="group"
                aria-label={t('filters.sortLabel')}
              >
                {(['expiringSoonest', 'newest'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => changeSortOrder(value)}
                    aria-pressed={sortOrder === value}
                    className={`rounded px-2.5 py-1 text-sm ${
                      sortOrder === value
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                    }`}
                    data-testid={`approvals-sort-${value === 'expiringSoonest' ? 'expiring' : 'newest'}`}
                  >
                    {value === 'expiringSoonest' ? t('filters.sortExpiringSoonest') : t('filters.sortNewest')}
                  </button>
                ))}
              </div>
            </div>

            {hasActiveFilters && (
              <p
                className="w-full text-xs text-muted-foreground sm:w-auto"
                data-testid="approvals-filter-summary"
              >
                {t('filters.showingLoaded', {
                  shown: filteredApprovals.length,
                  loaded: approvals.length,
                })}
                {moreWaiting && (
                  <span className="block" data-testid="approvals-loaded-only">
                    {t('filters.loadedOnly', { loaded: loadedCount })}
                  </span>
                )}
              </p>
            )}
          </div>
        )}

        {loading ? (
          <div
            className="rounded-xl border bg-card px-5 py-10 text-center"
            data-testid="approvals-loading"
          >
            <Loader2 className="mx-auto h-6 w-6 animate-spin text-muted-foreground" />
            <p className="mt-3 text-sm text-muted-foreground">{t('loading')}</p>
          </div>
        ) : loadError ? (
          <div
            className="flex items-start gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-5 py-4 text-destructive"
            data-testid="approvals-error"
            role="alert"
          >
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
            <div className="space-y-2">
              <p className="text-sm font-medium">{t('loadError')}</p>
              <button
                type="button"
                className="text-sm font-medium underline underline-offset-4"
                onClick={() => void loadApprovals()}
              >
                {t('retry')}
              </button>
            </div>
          </div>
        ) : approvals.length === 0 ? (
          <EmptyState
            testId="approvals-empty"
            icon={<ShieldCheck className="h-7 w-7" />}
            title={t('empty.title')}
            description={t('empty.description')}
            headingLevel={2}
          />
        ) : filteredApprovals.length === 0 ? (
          // Every currently-loaded row was filtered out — distinct from the
          // true empty inbox above, and it must not read as one: nothing
          // vanished, the filters are just narrower than what's on screen.
          <EmptyState
            testId="approvals-filtered-empty"
            icon={<Search className="h-7 w-7" />}
            title={t('filters.noMatches.title')}
            description={moreWaiting
              ? t('filters.noMatches.descriptionLoaded', { loaded: loadedCount })
              : t('filters.noMatches.description')}
            action={
              <button
                type="button"
                onClick={clearFilters}
                className="inline-flex h-10 items-center rounded-lg border px-4 text-sm font-medium transition-colors hover:bg-muted"
                data-testid="approvals-filtered-empty-clear"
              >
                {t('filters.clearFilters')}
              </button>
            }
            headingLevel={2}
          />
        ) : (
          // `data-focus-row` tells `useListFocus` the place of what has the focus.
          // What stands over the requests carries the id of the first one under
          // it: when it goes, the focus goes there, and the count stays right
          // when a group falls apart.
          <div className="space-y-6" data-focus-row={visibleRows[0]?.id}>
            {/* Cross-org batches sit ABOVE the org-first list rather than inside it:
                org stays the outermost grouping of the list itself. */}
            {crossOrgGroups.length > 0 && (
              <div className="space-y-3" data-testid="cross-org-batches">
                {crossOrgGroups.map((group) => (
                  <CrossOrgBatchPanel
                    key={`${group.identity}-${groupRounds[group.identity] ?? 0}`}
                    group={group}
                    busy={busy}
                    deciding={groupIsDeciding(group)}
                    error={groupErrors[group.identity]}
                    onDecide={(frozen, decision, reason) =>
                      decideGroup(frozen, decision, reason, 'cross_org')
                    }
                  />
                ))}
              </div>
            )}

            <div className="overflow-hidden rounded-xl border bg-card">
              {visibleSections.map((section) =>
                section.kind === 'row' ? (
                  renderRow(section.approval)
                ) : (
                  <section
                    key={`group-${section.group.identity}-${groupRounds[section.group.identity] ?? 0}`}
                    // Its header belongs to its first request: see `data-focus-row` above.
                    data-focus-row={section.group.members[0]?.id}
                    className="border-b last:border-b-0"
                    data-testid={`approval-group-${section.group.testKey}`}
                  >
                    <div className="flex flex-col gap-3 border-b bg-muted/40 px-5 py-3 md:flex-row md:items-center md:justify-between">
                      <div className="min-w-0">
                        {/* Critique #1: same disambiguation as the card — a group
                            header is the ONE place two different orgs' identical
                            (tool, action) pairs could otherwise look alike. */}
                        <p
                          className="text-xs font-medium text-muted-foreground"
                          data-testid={`approval-group-org-${section.group.testKey}`}
                        >
                          <OrganizationName
                            id={section.group.members[0]?.orgName ? section.group.members[0].orgId : null}
                            name={section.group.members[0]?.orgName ?? t('unknownOrganization')}
                          />
                        </p>
                        <p className="mt-0.5 flex min-w-0 items-center gap-2 text-sm font-semibold">
                          <Layers className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="truncate">
                            {t('batch.groupTitle', {
                              count: section.group.members.length,
                              tool: approvalToolName(t, i18n, section.group),
                            })}
                          </span>
                        </p>
                        {(() => {
                          // Finding #2: "Approve all (N)" never named the
                          // machines it covers — the approver had to open every
                          // card to find out. This lists them right on the
                          // header instead.
                          const hostnameSummary = groupHostnameSummary(section.group.members);
                          if (!hostnameSummary) return null;
                          return (
                            <p
                              className="mt-1 line-clamp-2 text-xs text-muted-foreground"
                              data-testid={`approval-group-hostnames-${section.group.testKey}`}
                            >
                              {section.group.members
                                .flatMap((member) => (member.targetDevice?.hostname ? [{ row: member.id, device: member.targetDevice }] : []))
                                .slice(0, hostnameSummary.shown.length)
                                .map(({ row, device }, index) => (
                                  <Fragment key={row}>
                                    {index > 0 && ', '}
                                    <DeviceName id={device.id} name={device.hostname} tone="muted" />
                                  </Fragment>
                                ))}
                              {hostnameSummary.more > 0 &&
                                ` ${t('batch.moreHostnames', { count: hostnameSummary.more })}`}
                            </p>
                          );
                        })()}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          id={`approval-group-decline-button-${section.group.testKey}`}
                          onClick={() => openGroupDenyForm(section.group.identity)}
                          aria-disabled={busy}
                          aria-label={t('batch.declineAllNamed', { count: section.group.members.length, title: groupTitle(section.group) })}
                          aria-expanded={denyingGroupIdentity === section.group.identity}
                          className="inline-flex h-9 items-center gap-2 rounded-lg border bg-background px-3 text-sm font-medium transition-colors hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                          data-testid={`approval-group-decline-${section.group.testKey}`}
                        >
                          <X className="h-4 w-4" aria-hidden="true" />
                          {t('batch.declineAll', { count: section.group.members.length })}
                        </button>
                        <button
                          type="button"
                          onClick={() => void decideGroup(section.group, 'approve')}
                          aria-disabled={busy}
                          aria-busy={groupIsDeciding(section.group)}
                          aria-label={t('batch.approveAllNamed', { count: section.group.members.length, title: groupTitle(section.group) })}
                          aria-describedby={groupErrorId(section.group)}
                          // See the single-card Approve button above: emerald-600 +
                          // white fails AA (~3.8:1); emerald-700 clears 4.5:1.
                          className="inline-flex h-9 items-center gap-2 rounded-lg bg-emerald-700 px-3 text-sm font-medium text-white transition-colors hover:bg-emerald-800 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                          data-testid={`approval-group-approve-${section.group.testKey}`}
                        >
                          {groupIsDeciding(section.group) ? (
                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                          ) : (
                            <Check className="h-4 w-4" aria-hidden="true" />
                          )}
                          {t('batch.approveAll', { count: section.group.members.length })}
                        </button>
                      </div>
                    </div>

                    {denyingGroupIdentity === section.group.identity && (
                      <div
                        className="border-b bg-muted/20 px-5 py-3"
                        data-testid={`approval-group-deny-form-${section.group.testKey}`}
                      >
                        {/* The batch's own confirm step: restates the count and
                            the org involved (a group is always one org — that's
                            part of its own batchability key) so the confirm
                            button isn't the first place scope is named. */}
                        <p
                          className="text-sm text-muted-foreground"
                          data-testid={`approval-group-deny-summary-${section.group.testKey}`}
                        >
                          {t('batch.denyConfirmSummary', {
                            count: section.group.members.length,
                            org: section.group.members[0]?.orgName ?? t('unknownOrganization'),
                          })}
                        </p>
                        <label
                          className="mt-2 block text-sm font-medium"
                          htmlFor={`approval-group-deny-reason-${section.group.testKey}`}
                        >
                          {t('denyPrompt')}
                        </label>
                        <textarea
                          id={`approval-group-deny-reason-${section.group.testKey}`}
                          className="mt-2 w-full rounded-md border bg-background px-3 py-2 text-sm"
                          rows={2}
                          maxLength={500}
                          value={groupDenyReason}
                          placeholder={t('denyReasonPlaceholder')}
                          onChange={(event) => setGroupDenyReason(event.target.value)}
                          data-testid={`approval-group-deny-reason-${section.group.testKey}`}
                        />
                        <p
                          className="mt-1 text-right text-xs text-muted-foreground"
                          data-testid={`approval-group-deny-reason-count-${section.group.testKey}`}
                        >
                          {t('charCount', { count: groupDenyReason.length, max: 500 })}
                        </p>
                        <div className="mt-2 flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              if (busy) return;
                              document.getElementById(`approval-group-decline-button-${section.group.testKey}`)?.focus();
                              setDenyingGroupIdentity(null);
                            }}
                            aria-disabled={busy}
                            className="inline-flex h-9 items-center rounded-lg border px-3 text-sm font-medium transition-colors hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                            data-testid={`approval-group-deny-cancel-${section.group.testKey}`}
                          >
                            {t('cancel')}
                          </button>
                          <button
                            type="button"
                            onClick={() => void decideGroup(section.group, 'deny', groupDenyReason)}
                            aria-disabled={busy}
                            aria-busy={groupIsDeciding(section.group)}
                            aria-label={t('confirmDenyNamed', { title: groupTitle(section.group) })}
                            aria-describedby={groupErrorId(section.group)}
                            className="inline-flex h-9 items-center gap-2 rounded-lg bg-destructive px-3 text-sm font-medium text-destructive-foreground transition-colors hover:bg-destructive/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                            data-testid={`approval-group-deny-confirm-${section.group.testKey}`}
                          >
                            {groupIsDeciding(section.group) && (
                              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                            )}
                            {groupIsDeciding(section.group) ? t('deciding') : t('confirmDeny')}
                          </button>
                        </div>
                      </div>
                    )}

                    {groupErrors[section.group.identity] && (
                      <div
                        className="border-b bg-destructive/10 px-5 py-2 text-sm text-destructive"
                        id={groupErrorId(section.group)}
                        data-testid={`approval-group-error-${section.group.testKey}`}
                      >
                        {t(/* i18n-dynamic */ `errors.${groupErrors[section.group.identity]}`)}
                        {groupErrors[section.group.identity] === 'noApproverDevice' && (
                          <>
                            {' '}
                            <RegisterApproverDeviceLink />
                          </>
                        )}
                      </div>
                    )}

                    {section.group.members.map(renderRow)}
                  </section>
                ),
              )}
            </div>
          </div>
        )}

        {/* Critique #2: the server caps a single page at 50 and offers no total
            on its own — without this line an approver has no way to tell "that's
            everything" from "there's more you can't see". */}
        {!loading && !loadError && approvals.length > 0 && (
          <div
            className="flex flex-col items-center gap-2 text-sm text-muted-foreground sm:flex-row sm:justify-between"
            data-testid="approvals-pagination"
          >
            <span>
              {totalCount !== null
                ? t('pagination.showing', { shown: approvals.length, total: totalCount })
                : t('pagination.showingCount', { shown: approvals.length })}
            </span>
            {nextCursor !== null && (
              <div className="flex items-center gap-2">
                {loadMoreError && (
                  <span className="text-destructive" role="alert">
                    {t('pagination.loadMoreError')}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => void loadMore()}
                  aria-disabled={loadingMore}
                  className="inline-flex h-9 items-center gap-2 rounded-lg border px-3 text-sm font-medium transition-colors hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  data-testid="approvals-load-more"
                >
                  {loadingMore && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                  {t('pagination.loadMore')}
                </button>
              </div>
            )}
          </div>
        )}

      </div>

      {/* #6022: terminal intents (failed / rejected / expired / cancelled)
          previously had no UI home — the inbox listed pending rows only, so a
          guardrail refusal after approval was invisible. Read-only, collapsed
          by default, and fetched only when opened: pending stays first. */}
      <RecentApprovals />

      <ConfirmDialog
        open={alwaysAllowTarget !== null}
        onClose={() => setAlwaysAllowTarget(null)}
        onConfirm={() => void confirmAlwaysAllow()}
        variant="warning"
        isLoading={alwaysAllowBusy}
        title={t('alwaysAllow.confirm.title')}
        message={t('alwaysAllow.confirm.message', { opKey: alwaysAllowTarget?.opKey ?? '' })}
        confirmLabel={t('alwaysAllow.confirm.action')}
        confirmTestId={
          alwaysAllowTarget ? `approval-always-allow-confirm-${alwaysAllowTarget.approval.id}` : undefined
        }
      />
    </div>
  );
}
