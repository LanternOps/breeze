import * as SecureStore from 'expo-secure-store';
import { getServerUrl } from './serverConfig';
import { fetchWithAuthRefresh } from './authedFetch';
import { noteServerDate } from './serverClock';
import type { ScriptProposalDetailDto } from '../screens/approvals/scriptProposalCopy';
import type { TicketReplyDetailDto } from '../screens/approvals/ticketReplyCopy';

const FALLBACK_API_BASE_URL = process.env.EXPO_PUBLIC_API_URL || 'http://localhost:3001';
const PREFIX = '/api/v1/mobile/approvals';
const SCRIPT_PROPOSALS_PREFIX = '/api/v1/ai/script-proposals';
const CSRF_HEADER_NAME = 'x-breeze-csrf';
const CSRF_HEADER_VALUE = '1';
const TOKEN_KEY = 'breeze_auth_token';

export type RiskTier = 'low' | 'medium' | 'high' | 'critical';

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'reported';

export interface ApprovalRequest {
  id: string;
  requestingClientLabel: string;
  requestingMachineLabel: string | null;
  actionLabel: string;
  actionToolName: string;
  /**
   * Server-issued approval flow discriminant (#1154). `'uac_intercept'` is a
   * PAM elevation surfaced for human approval; absent/other values render as a
   * standard approval. Optional for forward-compatibility — when the server
   * omits it, the flow type is derived from {@link actionToolName}
   * (see screens/approvals/approvalFlow.ts).
   */
  flowType?: string | null;
  actionArguments: Record<string, unknown>;
  riskTier: RiskTier;
  riskSummary: string;
  /**
   * Customer tenant (M365) this action targets, e.g. "Example Dental".
   * Server-derived for M365 mutation approvals (m365_reset_password,
   * m365_disable_user and the other M365 identity write tools) by resolving the linked AI session's Delegant M365
   * connection. Null for all other approvals. Surfaced prominently on the
   * card so a technician sees the blast radius before deciding.
   *
   * `operator_plan` approvals do NOT populate this: a plan is
   * provider-neutral and may span several tenants at once, so the per-effect
   * frozen labels in `actionArguments.effects` are the blast-radius surface
   * instead. Do not wire operator_plan into the M365 mutation tool set.
   */
  customerTenant: string | null;
  /**
   * Name of the organization the request concerns. Only the list
   * (`GET /approvals/pending`) fills it; the single read leaves it out. Null or
   * absent means "not known": show nothing in its place.
   */
  orgName?: string | null;
  /**
   * The action intent this row decides (server `serialize`, `intentId`), or
   * null for an intent-less row. Wisp W06: a concern names its approval card
   * by INTENT id, and an intent fans out to one approval row per approver, so
   * the thread screen maps intent → this user's row before focusing it.
   * Optional: absent from older servers.
   */
  intentId?: string | null;
  /**
   * #14843: the devices an assistant software removal is pinned to, named for
   * this reader. Null for every other approval; absent from older servers.
   */
  targetDeviceList?: ApprovalDeviceListData | null;
  status: ApprovalStatus;
  expiresAt: string;
  decidedAt: string | null;
  decisionReason: string | null;
  /**
   * Set when this user approved but the server refused to apply it (a PAM
   * elevation whose target could not be verified); `status` is then
   * `denied`. Absent from older servers.
   */
  refusalReason?: string | null;
  /**
   * Server-issued flag. TRUE when the approval was triggered by this
   * user's own mobile app (the same phone is the requester) — gates
   * the 5-second hold-to-confirm UX for self-approval. Replaces the
   * legacy client-side label-prefix heuristic.
   */
  isRecursive: boolean;
  createdAt: string;
}

/**
 * Mirrors `AiApprovalDeviceList` (packages/shared/src/types/ai.ts), declared
 * here because this app takes no `@breeze/shared` dependency. `devices` holds
 * only what the reader may see; `notViewable` and `notFound` count the rest.
 */
export interface ApprovalDeviceListData {
  orgName: string | null;
  devices: Array<{ id: string; displayName: string | null; hostname: string }>;
  total: number;
  notViewable: number;
  notFound: number;
}

export type OperatorPlanProvider = 'breeze' | 'm365' | 'google';

/** One frozen effect of an `operator_plan` approval, in dispatch order. */
export interface OperatorPlanEffect {
  ordinal: number;
  provider: OperatorPlanProvider;
  toolName: string;
  targetLabel: string;
  principalLabel: string | null;
  rendering: string;
}

/**
 * `actionArguments` of an `operator_plan` approval (max 64 effects). The
 * server-issued shape; screens must still parse defensively
 * (see screens/approvals/operatorPlanCopy.ts).
 */
export interface OperatorPlanArguments {
  taskId: string;
  planRevision: number;
  effectSetDigest: string;
  effects: OperatorPlanEffect[];
}

export const OPERATOR_PLAN_TOOL = 'operator_plan';

export function isOperatorPlanApproval(
  a: Pick<ApprovalRequest, 'actionToolName'>,
): boolean {
  return a.actionToolName === OPERATOR_PLAN_TOOL;
}

export const TICKET_REPLY_TOOL = 'ticket_ai_reply';

export function isTicketReplyApproval(
  a: Pick<ApprovalRequest, 'actionToolName'>,
): boolean {
  return a.actionToolName === TICKET_REPLY_TOOL;
}

async function authedFetch(
  path: string,
  init?: RequestInit,
  opts?: { retryOnAuthFailure?: boolean }
) {
  const token = await SecureStore.getItemAsync(TOKEN_KEY);
  const baseUrl = (await getServerUrl()) || FALLBACK_API_BASE_URL;
  const res = await fetchWithAuthRefresh(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
      ...(init?.headers ?? {}),
    },
  }, undefined, opts);
  // "Expires in …" follows the server's clock. Read while approvals are on
  // screen, this keeps it right also on a phone whose own clock is off.
  noteServerDate(res.headers?.get('date') ?? null);
  return res;
}

export async function fetchPendingApprovals(): Promise<ApprovalRequest[]> {
  const res = await authedFetch(`${PREFIX}/pending`);
  if (!res.ok) throw new Error(`Failed to fetch approvals: ${res.status}`);
  const json = await res.json();
  return json.approvals;
}

/** W07 (#4176): the exact reply text an AI reply card will publish. */
export async function fetchTicketReplyDetail(approvalId: string): Promise<TicketReplyDetailDto> {
  const res = await authedFetch(`${PREFIX}/${approvalId}/ticket-reply`);
  if (res.status === 404) throw new Error('NOT_FOUND');
  if (!res.ok) throw new Error(`Failed to fetch reply detail: ${res.status}`);
  const json = await res.json();
  return json.data as TicketReplyDetailDto;
}

export async function fetchApproval(id: string): Promise<ApprovalRequest> {
  const res = await authedFetch(`${PREFIX}/${id}`);
  if (res.status === 404) throw new Error('NOT_FOUND');
  if (!res.ok) throw new Error(`Failed to fetch approval: ${res.status}`);
  const json = await res.json();
  return json.approval;
}

/**
 * Optional Breeze Authenticator step-up payload attached to an approve. A
 * hardware-signed `proof` upgrades the recorded decision to L2 (mobile_hw_key);
 * a verified `pin` upgrades it to L3. Both are optional — a device-less tech
 * approves with neither, recorded as L1 (Phase 3 is opt-in; enforcement is
 * Phase 4). The server treats a *presented-but-invalid* proof/pin as an error,
 * never a silent downgrade.
 */
export interface ApproveStepUp {
  proof?: unknown;
  pin?: string;
  /** #4052: fresh account re-auth for a critical-tier (L4) approval. */
  reauth?: ReauthFactor;
}

/**
 * Fresh account re-authentication a critical-tier (L4) approval requires on
 * top of the hardware-key step-up (server: routes/approvals.ts `/:id/approve`,
 * `reauthPassword` / `reauthMfaCode`). `totp` is the login authenticator-app
 * code, the only fallback the server accepts for a passwordless (SSO) account:
 * a passkey cannot satisfy this step yet (#4051).
 *
 * Holds a secret: never log it, persist it, or put it in Redux state/actions.
 */
export type ReauthFactor = { kind: 'password' | 'totp'; value: string };

/**
 * The `reason` a decision's 410, or its 409 once the expiry reaper has closed
 * the request, names when the request closed because what it was for (a
 * device's elevation, a diagnostic grant, an AI session's action) was removed.
 * Mirrors the API's APPROVAL_TARGET_REMOVED_REASON (declared here rather than
 * imported: this app takes no `@breeze/shared` dependency).
 */
const TARGET_REMOVED_REASON = 'target_removed';

async function namesTargetRemoved(res: Response): Promise<boolean> {
  const data = (await res.json().catch(() => null)) as { reason?: unknown } | null;
  return data?.reason === TARGET_REMOVED_REASON;
}

/** The error code for a decision answered 410: TARGET_REMOVED when the server names that reason, otherwise EXPIRED. */
async function goneCode(res: Response): Promise<'TARGET_REMOVED' | 'EXPIRED'> {
  return (await namesTargetRemoved(res)) ? 'TARGET_REMOVED' : 'EXPIRED';
}

/** The error code for a decision answered 409: TARGET_REMOVED when the server names that reason, otherwise ALREADY_DECIDED. */
async function conflictCode(res: Response): Promise<'TARGET_REMOVED' | 'ALREADY_DECIDED'> {
  return (await namesTargetRemoved(res)) ? 'TARGET_REMOVED' : 'ALREADY_DECIDED';
}

/**
 * The 401s the approve route answers for a rejected re-auth, told apart from
 * a failed hardware step-up so the screen can say what to fix.
 *   - `reauth_required` (`error`): critical approve with a trusted key but no
 *     re-auth → collect the password/code and approve again.
 *   - `invalid_credentials` (`code`): the password/code we sent was rejected.
 */
async function approveUnauthorizedCode(res: Response, sentReauth: boolean): Promise<string> {
  const data = (await res.json().catch(() => null)) as { error?: unknown; code?: unknown } | null;
  if (data?.error === 'reauth_required') return 'REAUTH_REQUIRED';
  if (sentReauth && data?.code === 'invalid_credentials') return 'REAUTH_INVALID';
  return 'STEP_UP_FAILED';
}

/**
 * 403s the approve route answers:
 *   - `{ error: 'step_up_required' }`: an enforcing partner policy wants a
 *     higher assurance than this approve reached.
 *   - `{ error, message, code: 'mfa_method_not_permitted' }` from
 *     requireFreshMfaStepUp when the partner's MFA policy does not permit
 *     TOTP. Told apart by its code (or, from an older server, by `error` and
 *     `message` being the same prose), never by matching the human text:
 *     several decide-path 403s also carry a `message` beside their token.
 *   - `{ error, code: 'MFA_REQUIRED' }`: approving this request needs a
 *     second factor (the session's MFA sign-in, or an authenticator code sent
 *     with this approve).
 * Anything else keeps the generic `Approve failed: 403`.
 */
async function approveForbiddenCode(res: Response, reauth: ReauthFactor | undefined): Promise<string> {
  const data = (await res.json().catch(() => null)) as { error?: unknown; message?: unknown; code?: unknown; reason?: unknown } | null;
  if (data?.code === 'MFA_REQUIRED') return 'MFA_REQUIRED';
  if (data?.error === 'step_up_required') {
    // #13278: `reason` is additive. A registered phone whose key the server
    // does not trust for critical requests must not be told to register. An
    // older server sends no reason, and an unknown reason stays generic.
    if (data.reason === 'device_not_attested') return 'STEP_UP_DEVICE_NOT_ATTESTED';
    // The server wants a hardware-key assertion made for this very request.
    if (data.reason === 'fresh_mfa_required') return 'STEP_UP_FRESH_FACTOR_REQUIRED';
    return 'STEP_UP_REQUIRED';
  }
  // The code check's own refusal carries `code: 'mfa_method_not_permitted'`.
  // A server that predates that code sends `error` and `message` as the same
  // prose; decide refusals that carry a message pair it with a snake_case token.
  const methodRefused =
    data?.code === 'mfa_method_not_permitted'
    || (data?.code === undefined && typeof data?.message === 'string' && data?.error === data?.message);
  if (reauth?.kind === 'totp' && methodRefused) return 'REAUTH_METHOD_NOT_PERMITTED';
  return `Approve failed: ${res.status}`;
}

export async function approveRequest(
  id: string,
  stepUp?: ApproveStepUp,
  /** W03 (#5612): STRICT patterns the approver ticked on a script_proposal's
   *  checklist. Omitted (not an empty array) when there is nothing to send —
   *  most approvals never carry this. */
  acknowledgedPatterns?: string[],
): Promise<ApprovalRequest> {
  const reauth = stepUp?.reauth?.value ? stepUp.reauth : undefined;
  const hasStepUp = !!(stepUp && (stepUp.proof || stepUp.pin || reauth));
  const hasAcknowledgements = !!(acknowledgedPatterns && acknowledgedPatterns.length > 0);
  const body = hasStepUp || hasAcknowledgements
    ? JSON.stringify({
        proof: stepUp?.proof,
        pin: stepUp?.pin,
        reauthPassword: reauth?.kind === 'password' ? reauth.value : undefined,
        reauthMfaCode: reauth?.kind === 'totp' ? reauth.value : undefined,
        acknowledgedPatterns: hasAcknowledgements ? acknowledgedPatterns : undefined,
      })
    : undefined;
  // A 401 on a decision is a failed step-up or re-auth (see below), not an
  // expired token, so it must not be refreshed and replayed — and a re-auth
  // password/code must never be sent twice.
  const res = await authedFetch(`${PREFIX}/${id}/approve`, { method: 'POST', body }, { retryOnAuthFailure: false });
  if (res.status === 409) throw new Error(await conflictCode(res));
  if (res.status === 410) throw new Error(await goneCode(res));
  if (res.status === 401) throw new Error(await approveUnauthorizedCode(res, !!reauth));
  // The re-auth helpers rate-limit per user (5 per 5 min) and answer 429, and
  // answer 503 when their rate-limit store is down.
  if (res.status === 429 && reauth) throw new Error('REAUTH_THROTTLED');
  if (res.status === 503 && reauth) throw new Error('REAUTH_UNAVAILABLE');
  if (res.status === 403) throw new Error(await approveForbiddenCode(res, reauth));
  if (!res.ok) throw new Error(`Approve failed: ${res.status}`);
  const json = await res.json();
  return refusedAsDenied(json);
}

/**
 * An approve the server refused to apply (a PAM elevation whose target could
 * not be verified) is not an approval. Current servers store and return the
 * row as `denied` with `refusalReason`. Older servers return it still
 * `approved` and report the refusal only as `enforcementStatus: 'refused'`
 * beside it, so read that the same way.
 */
function refusedAsDenied(json: {
  approval: ApprovalRequest;
  enforcementStatus?: unknown;
  reason?: unknown;
}): ApprovalRequest {
  const { approval } = json;
  if (json.enforcementStatus !== 'refused' || approval.status !== 'approved') return approval;
  return {
    ...approval,
    status: 'denied',
    refusalReason: approval.refusalReason ?? (typeof json.reason === 'string' ? json.reason : null),
  };
}

export async function denyRequest(id: string, reason?: string): Promise<ApprovalRequest> {
  const res = await authedFetch(`${PREFIX}/${id}/deny`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  }, { retryOnAuthFailure: false });
  if (res.status === 409) throw new Error(await conflictCode(res));
  if (res.status === 410) throw new Error(await goneCode(res));
  if (!res.ok) throw new Error(`Deny failed: ${res.status}`);
  const json = await res.json();
  return json.approval;
}

// Reports the in-flight approval as malicious. Server denies the row, revokes
// the requesting OAuth client + its refresh tokens, and writes a security
// audit log. Returns nothing (204).
export async function reportSuspicious(id: string): Promise<void> {
  const res = await authedFetch(`${PREFIX}/${id}/report-suspicious`, { method: 'POST' });
  if (res.status === 404) throw new Error('NOT_FOUND');
  if (!res.ok) throw new Error(`Report failed: ${res.status}`);
}

/**
 * W03 (#5612): the approval row carries only the proposal id
 * (`actionArguments.proposalId`) — the card content (goal, reviewer
 * findings, STRICT patterns, script body) lives behind this live-authorised
 * detail endpoint, which re-derives this user's authority per request rather
 * than trusting anything cached on the approval row.
 */
export async function fetchScriptProposal(id: string): Promise<ScriptProposalDetailDto> {
  const res = await authedFetch(`${SCRIPT_PROPOSALS_PREFIX}/${id}`);
  if (res.status === 404) throw new Error('NOT_FOUND');
  if (!res.ok) throw new Error(`Failed to fetch proposal: ${res.status}`);
  return (await res.json()) as ScriptProposalDetailDto;
}
