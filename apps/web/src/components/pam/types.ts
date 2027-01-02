/** Shared shapes for the /pam admin UI (#1159), mirroring routes/pam.ts responses. */

import type { TFunction } from 'i18next';
import { Bot, MonitorCog, UserCog, type LucideIcon } from 'lucide-react';

export type ElevationStatus =
  | 'pending'
  | 'approved'
  | 'auto_approved'
  | 'denied'
  | 'expired'
  | 'revoked'
  | 'actuating'
  | 'withdrawn';

export type ElevationFlowType = 'uac_intercept' | 'tech_jit_admin' | 'ai_tool_action';

/** Categories the agent reports for a request it cannot act on (#9517). */
export type PamDeviceUnableReason = 'helper_unavailable' | 'session_unavailable' | 'helper_start_failed';

/** Why the device user's answer withdrew a pending request (#8971). */
export type PamWithdrawReason = 'user_denied' | 'user_timeout' | 'dialog_error';

/**
 * Failure codes the agent sets as an actuation `enforcementReason` when it
 * refuses to act on an approved/auto_approved request because of the device
 * user's own decision (#8971).
 */
export type PamUserDecisionEnforcementReason =
  | 'user_declined'
  | 'user_decision_pending'
  | 'user_decline_record_untrusted';

export type PamVerdict = 'auto_approve' | 'auto_deny' | 'require_approval' | 'ignore';

/** One tenant variable a remediation script reads: which one and which version, never its value. */
export interface RemediationApprovalVariable {
  key: string;
  state: 'present' | 'absent' | 'unreadable';
  version: number | null;
  isSecret: boolean | null;
}

/** What a remediation approval covers, recorded when approval was requested. */
export interface RemediationApprovalRecord {
  deviceId: string;
  deviceHostname: string | null;
  targetType: string;
  scriptId: string | null;
  scriptName: string | null;
  scriptLanguage: string | null;
  runAs: string | null;
  timeoutSeconds: number | null;
  builtinAction: string | null;
  riskTier: string | null;
  parameters: unknown;
  variables: RemediationApprovalVariable[];
  /** Every parameter the script receives, with its source; a withheld one carries no value. Absent on older requests. */
  parameterValues?: RemediationApprovalParameterValue[];
}

/** One parameter value the approval covers. `withheld`: it comes from a tenant variable and is not shown. */
export interface RemediationApprovalParameterValue {
  name: string;
  source: string;
  withheld: boolean;
  value: unknown;
}

export interface ElevationRequest {
  id: string;
  orgId: string;
  siteId?: string | null;
  deviceId: string;
  flowType: ElevationFlowType;
  subjectUsername: string;
  reason: string;
  targetExecutablePath?: string | null;
  targetExecutableHash?: string | null;
  targetExecutableSigner?: string | null;
  targetPublisher?: string | null;
  status: ElevationStatus;
  requestedAt: string;
  approvedAt?: string | null;
  expiresAt?: string | null;
  expiredAt?: string | null;
  revokedAt?: string | null;
  updatedAt?: string | null;
  revokedReason?: string | null;
  approvedByUserId?: string | null;
  deniedByUserId?: string | null;
  revokedByUserId?: string | null;
  denialReason?: string | null;
  toolName?: string | null;
  riskTier?: number | null;
  executionId?: string | null;
  // Surfaced from metadata by the API (uac_intercept capture) so a rule can be
  // seeded with a command-line / parent-image criterion.
  commandLine?: string | null;
  parentImage?: string | null;
  // #9517: set when the agent reported it could not act on the request (no
  // SYSTEM helper in the requester's session, ...). A pending request is
  // closed as 'expired' when this is reported.
  deviceUnableAt?: string | null;
  deviceUnableReason?: PamDeviceUnableReason | string | null;
  deviceUnableDetail?: string | null;
  // #8971: the device user declined / did not answer; the agent withdrew the
  // request (terminal). Unknown reasons from a newer server are tolerated.
  withdrawnAt?: string | null;
  withdrawnReason?: PamWithdrawReason | string | null;
  // What the device last reported for this elevation (pam_actuations
  // .observed_state); 'cleaned' once it confirmed that the rights are gone.
  enforcementStatus?: string | null;
  // Failure code from the actuation, set when the agent refused an approved
  // request (see PamUserDecisionEnforcementReason).
  enforcementReason?: PamUserDecisionEnforcementReason | string | null;
  // Whether Breeze still tries to have the end confirmed; null when there is
  // nothing (more) to confirm.
  // `unconfirmed` is this page's own: the server took the revocation and has not said more yet.
  cleanupState?: 'trying' | 'waiting' | 'stopped' | 'unconfirmed' | null;
  // Breeze ended it because another elevation on the device had to end.
  endedWithAnother?: boolean;
  // What a remediation approval covers, as recorded when approval was
  // requested (tech_jit_admin rows made for a remediation suggestion).
  remediationApproval?: RemediationApprovalRecord | null;
  /** false when a remediation request no longer matches what would run; null when not known. */
  remediationApprovalMatchesCurrent?: boolean | null;
  // Joined by the API
  deviceHostname?: string | null;
  /** The device's display name; null when unset or the device is gone (the hostname is then the snapshot). */
  deviceDisplayName?: string | null;
  siteName?: string | null;
  // Decider display names joined by the API (null when unset or when the
  // joined user row isn't visible to the caller).
  approvedByName?: string | null;
  deniedByName?: string | null;
  revokedByName?: string | null;
  // Decision provenance joined by the API (#1159 follow-up): which software
  // policy / PAM rule auto-decided the request, and the kind of decider.
  softwarePolicyMatchId?: string | null;
  matchedPolicyName?: string | null;
  pamRuleId?: string | null;
  pamRuleName?: string | null;
  // 'human' and null are display-equivalent today (both fall through to
  // decidedByLabel); the variant exists to mirror the API's derivation — do not
  // assume 'human' implies decidedByLabel() is non-null (older rows may lack
  // joined names).
  decisionSource?: 'software_policy' | 'pam_rule' | 'human' | null;
}

export interface PamTimeWindow {
  start: string;
  end: string;
  days?: number[];
  timezone?: string;
}

/**
 * Criterion keys eligible for negation via pam_rules.matchNegate. Mirrors the
 * API's PAM_RULE_NEGATE_KEYS (db/schema/pam.ts) — each inverts one match*
 * criterion ("does NOT match").
 */
export const PAM_RULE_NEGATE_KEYS = [
  'signer',
  'hash',
  'pathGlob',
  'parentImage',
  'commandLine',
  'user',
  'adGroup',
  'toolName',
  'riskTier',
] as const;
export type PamRuleNegateKey = (typeof PAM_RULE_NEGATE_KEYS)[number];

/** Per-org default verdict for an elevation that matches no policy and no rule. */
export type PamUnmatchedVerdict = 'require_approval' | 'auto_deny';

export interface PamRule {
  id: string;
  orgId: string;
  siteId?: string | null;
  name: string;
  description?: string | null;
  enabled: boolean;
  priority: number;
  matchSigner?: string | null;
  /** SHA-256 of the signing certificate; set through the API only. */
  matchSignerThumbprint?: string | null;
  matchSignerGroupId?: string | null;
  matchHash?: string | null;
  matchPathGlob?: string | null;
  matchParentImage?: string | null;
  matchCommandLine?: string | null;
  matchUser?: string | null;
  matchAdGroup?: string | null;
  matchToolName?: string | null;
  matchRiskTier?: number | null;
  matchNegate?: PamRuleNegateKey[] | null;
  timeWindow?: PamTimeWindow | null;
  verdict: PamVerdict;
  approvalDurationMinutes?: number | null;
  // §6B (fix/pam-dedicated-permissions): set by the 2026-10-15-150200
  // migration for a pre-existing auto_approve rule — the rule's original
  // verdict is preserved here while `verdict` itself is forced to
  // 'require_approval', so the rule keeps matching but now waits for a human
  // until an admin re-approves it (`PATCH /pam/rules/:id { reapprove: true }`).
  suspendedVerdict?: PamVerdict | null;
  reapprovedAt?: string | null;
  reapprovedByUserId?: string | null;
  createdAt: string;
  updatedAt: string;
  // #3128: computed by GET /pam/rules — true when matchRiskTier can no longer
  // be produced by this rule's tool selector (an AI tool risk-tier
  // re-classification left the rule permanently unmatchable). Optional
  // because older cached responses / other constructors of this type won't
  // have them.
  matchRiskTierStale?: boolean;
  matchRiskTierValidTiers?: number[] | null;
}

/**
 * One entry of a signer group, as the API stores and answers it (StoredSignerEntry in db/schema/pam.ts):
 * a name alone, or an object that pins a name, a certificate thumbprint, or both.
 */
export type PamSigner = string | { subjectCn?: string; thumbprint?: string };

/**
 * A reusable, org-scoped catalog of signer (subject CN) patterns. A rule
 * references one via matchSignerGroupId; the engine matches when the candidate
 * signer equals ANY member. Mirrors routes/pam.ts signer-group responses.
 */
export interface PamSignerGroup {
  id: string;
  orgId: string;
  name: string;
  description?: string | null;
  signers: PamSigner[];
  createdAt: string;
  updatedAt: string;
}

export interface Pagination {
  page: number;
  limit: number;
  total: number;
}

export type PamRuleDraft =
  | {
      shape: 'executable';
      name?: string;
      orgId?: string;
      siteId?: string | null;
      matchSigner?: string | null;
      matchSignerGroupId?: string | null;
      matchHash?: string | null;
      matchPathGlob?: string | null;
      matchParentImage?: string | null;
      matchCommandLine?: string | null;
      matchUser?: string | null;
    }
  | {
      shape: 'tool';
      name?: string;
      orgId?: string;
      siteId?: string | null;
      matchToolName?: string | null;
      matchRiskTier?: number | null;
    };

function baseName(path: string): string {
  const i = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
  return i >= 0 ? path.slice(i + 1) : path;
}

/**
 * Seed a rule draft from a request. Prefers the stable criterion: signer
 * over hash (hashes churn with updates) over path; tool actions seed
 * toolName + riskTier; JIT admin seeds the subject user.
 */
export function requestToRuleDraft(r: ElevationRequest): PamRuleDraft {
  if (r.flowType === 'ai_tool_action') {
    return {
      shape: 'tool',
      name: r.toolName ? `Rule for ${r.toolName}` : undefined,
      orgId: r.orgId,
      siteId: r.siteId ?? null,
      matchToolName: r.toolName ?? null,
      matchRiskTier: r.riskTier ?? null,
    };
  }
  if (r.flowType === 'tech_jit_admin') {
    return { shape: 'executable', orgId: r.orgId, siteId: r.siteId ?? null, matchUser: r.subjectUsername };
  }
  const name = r.targetExecutablePath ? `Rule for ${baseName(r.targetExecutablePath)}` : undefined;
  // Pre-fill the observed command line / parent image as additional (editable)
  // narrowing alongside the primary criterion — this is what makes a one-click
  // "auto-elevate only this exact invocation" rule (e.g. the printer recipe)
  // possible. The admin can clear them in the modal if the rule should be broader.
  const base = {
    shape: 'executable' as const,
    name,
    orgId: r.orgId,
    siteId: r.siteId ?? null,
    matchParentImage: r.parentImage ?? null,
    matchCommandLine: r.commandLine ?? null,
  };
  if (r.targetExecutableSigner) {
    return { ...base, matchSigner: r.targetExecutableSigner };
  }
  if (r.targetExecutableHash) {
    return { ...base, matchHash: r.targetExecutableHash };
  }
  return { ...base, matchPathGlob: r.targetExecutablePath ?? null };
}

/** The word for each status, flow and verdict: `t(STATUS_KEYS[status])`. Filters, the address and exports keep the value. */
export const STATUS_KEYS: Record<ElevationStatus, string> = {
  pending: 'security:pamWords.status.pending',
  approved: 'security:pamWords.status.approved',
  auto_approved: 'security:pamWords.status.auto_approved',
  denied: 'security:pamWords.status.denied',
  expired: 'security:pamWords.status.expired',
  revoked: 'security:pamWords.status.revoked',
  actuating: 'security:pamWords.status.actuating',
  withdrawn: 'security:pamWords.status.withdrawn',
};

export const FLOW_KEYS: Record<ElevationFlowType, string> = {
  uac_intercept: 'security:pamWords.flow.uac_intercept',
  tech_jit_admin: 'security:pamWords.flow.tech_jit_admin',
  ai_tool_action: 'security:pamWords.flow.ai_tool_action',
};

/** Per-flow lucide glyph, paired with FLOW_KEYS in the Flow cells. */
export const FLOW_ICONS: Record<ElevationFlowType, LucideIcon> = {
  uac_intercept: MonitorCog,
  tech_jit_admin: UserCog,
  ai_tool_action: Bot,
};

export const VERDICT_KEYS: Record<PamVerdict, string> = {
  auto_approve: 'security:pamWords.verdict.auto_approve',
  auto_deny: 'security:pamWords.verdict.auto_deny',
  require_approval: 'security:pamWords.verdict.require_approval',
  ignore: 'security:pamWords.verdict.ignore',
};

// English only, for the window of a rule (PamRuleModal), which does not use the keys yet.
export const STATUS_LABELS: Record<ElevationStatus, string> = {
  pending: 'Pending',
  approved: 'Approved',
  auto_approved: 'Auto-approved',
  denied: 'Denied',
  expired: 'Expired',
  revoked: 'Revoked',
  actuating: 'Actuating',
  withdrawn: 'Withdrawn',
};

export const VERDICT_LABELS: Record<PamVerdict, string> = {
  auto_approve: 'Auto-approve',
  auto_deny: 'Auto-deny',
  require_approval: 'Require approval',
  ignore: 'Ignore',
};

export const ACTIVE_STATUSES: readonly ElevationStatus[] = [
  'approved',
  'auto_approved',
  'actuating',
];

/** Badge color classes per status, matching the muted Tailwind palette used app-wide. */
export function statusBadgeClass(status: ElevationStatus): string {
  switch (status) {
    case 'pending':
      return 'bg-yellow-500/15 text-yellow-600 dark:text-yellow-400';
    case 'approved':
    case 'auto_approved':
      return 'bg-green-500/15 text-green-600 dark:text-green-400';
    case 'actuating':
      return 'bg-blue-500/15 text-blue-600 dark:text-blue-400';
    case 'denied':
    case 'revoked':
      return 'bg-red-500/15 text-red-600 dark:text-red-400';
    case 'expired':
    case 'withdrawn':
      return 'bg-muted text-muted-foreground';
  }
}

/** Human summary of what a request is asking for. */
export function requestTarget(r: ElevationRequest): string {
  if (r.flowType === 'ai_tool_action') return r.toolName ?? 'AI tool action';
  return r.targetExecutablePath ?? 'Elevation';
}

function shortUserId(id: string | null | undefined): string | null {
  return id ? `${id.slice(0, 8)}…` : null;
}

/**
 * Who approved/denied/revoked the request — prefers the API-joined display
 * name, falling back to a truncated user id (older cached rows, or a decider
 * the caller's users policy can't see). Null when no human decided yet
 * (pending / auto_approved).
 */
export function decidedByLabel(r: ElevationRequest): string | null {
  switch (r.status) {
    case 'denied':
      return r.deniedByName ?? shortUserId(r.deniedByUserId);
    case 'revoked':
      return r.revokedByName ?? shortUserId(r.revokedByUserId);
    case 'approved':
    case 'actuating':
    case 'expired':
      return r.approvedByName ?? shortUserId(r.approvedByUserId);
    default:
      return null;
  }
}

/**
 * Who/what decided the request, for display under the status badge.
 * Auto decisions name their source (software policy / PAM rule); human
 * decisions defer to decidedByLabel. Null while pending/undecided.
 *
 * A human revoke supersedes the original auto-decision for display: an
 * auto-approved request later revoked by a person keeps decisionSource
 * 'pam_rule', but the revoker is the more actionable attribution.
 */
export function decisionAttribution(t: TFunction, r: ElevationRequest): string | null {
  if (r.status === 'revoked') {
    const revoker = decidedByLabel(r);
    if (revoker) return t('security:pamWords.decided.by', { name: revoker });
  }
  if (r.decisionSource === 'software_policy') {
    return t('security:pamWords.decided.policy', { name: r.matchedPolicyName ?? t('security:pamWords.decided.somePolicy') });
  }
  if (r.decisionSource === 'pam_rule') {
    return t('security:pamWords.decided.rule', { name: r.pamRuleName ?? t('security:pamWords.decided.someRule') });
  }
  const human = decidedByLabel(r);
  return human ? t('security:pamWords.decided.by', { name: human }) : null;
}
