// Multi-select bulk actions (#7947): shared result shape and per-resource codes.

import type { SoftwareListReach } from './softwareListAnswers';

export type BulkItemOutcome = 'succeeded' | 'unchanged' | 'skipped' | 'failed';

/**
 * The answer of every `POST /<resource>/bulk` route (#7947). Named apart from
 * the vulnerabilities `BulkActionResult` in ./vulnerability, a different shape.
 */
export interface BulkItemsResult<Id, Code extends string> {
  batchId: string;
  total: number;
  succeeded: number;
  unchanged: number;
  skipped: number;
  failed: number;
  skippedReasons: Partial<Record<Code, number>>;
  /**
   * One entry per target. `code` on a `succeeded` or `unchanged` item is
   * informational: GOVERNED_BY_OTHER_POLICY on a Clear, MOVED_FROM_OTHER_LIST on
   * an Approve that took the denial off the Default Blocklist, or a Deny that
   * took the title's own rules off the Default Allowlist (which can hold the
   * denial too); TAKEN_OFF_BLOCKLIST, from servers before #15430 only, on an
   * Approve that took the denial off and recorded no approval;
   * STOP_SIGNAL_NOT_SENT on a cancel.
   */
  results: Array<{ id: Id; outcome: BulkItemOutcome; code?: Code }>;
}

/** A software inventory title is identified by name plus vendor (null when none). */
export interface SoftwareTitleKey {
  name: string;
  vendor: string | null;
}

export type SoftwareTitleBulkAction = 'approve' | 'deny' | 'clear';
export type SoftwareTitleBulkCode =
  | 'NOT_FOUND'
  | 'GOVERNED_BY_OTHER_POLICY'
  | 'MOVED_FROM_OTHER_LIST'
  // Sent by servers before the approve-and-deny change only (#15430): Approve without an active Default
  // Allowlist took the denial off the Default Blocklist and recorded no approval (succeeded).
  | 'TAKEN_OFF_BLOCKLIST'
  // Sent by servers before the approve-and-deny change only (#15430): the title was skipped.
  | 'ALLOWLIST_WOULD_NOT_APPLY';
/**
 * Approve in bulk: why a title was skipped while others were answered. Not in
 * SoftwareTitleBulkCode: a page that does not know them counts the title as
 * skipped without a reason.
 */
export type SoftwareTitleApproveSkipCode = 'SOFTWARE_ANSWER_NOT_STORABLE' | 'SOFTWARE_DEFAULT_LIST_OFF';
/** Deny in bulk: why a title was skipped while others were written. Apart from SoftwareTitleBulkCode for the same reason. */
export type SoftwareTitleDenySkipCode = 'SOFTWARE_TITLE_REQUIRED' | 'SOFTWARE_MANAGED_BY_POLICY';
/**
 * What a row Approve did: the approval is recorded on a default list (either kind can hold it), or, from
 * servers before #15430 only, the title just left the Default Blocklist.
 */
export type SoftwareTitleApproval = 'allowed' | 'taken_off_blocklist';
/** The titles an Approve in bulk changed, by what it did. */
export interface SoftwareTitleApprovalCounts {
  allowed: number;
  takenOffBlocklist: number;
}
/** Another denial of the active default lists that still covers an approved title. */
export interface SoftwareTitleCoveringRule {
  name: string;
  vendor: string | null;
  /** The rule uninstalls the title as the list is set now; false when it only marks the title as blocked. */
  removes: boolean;
}
/** Approve in bulk: a title other denials of the active default lists still cover. */
export interface SoftwareTitleStillCovered {
  title: { name: string; vendor?: string | null };
  rules: SoftwareTitleCoveringRule[];
}
/** Approve: a switched-off default list that holds approved titles, with the answer it holds. It was not written. */
export interface SoftwareTitleSwitchedOffList {
  name: string;
  answer: 'approved' | 'denied';
  titleCount: number;
}
/** Approve of a title without a vendor: the rule has none, so it also allows the name from these vendors. */
export interface SoftwareTitleAlsoAllowed {
  title: SoftwareTitleKey;
  vendors: string[];
}
/**
 * What else an Approve has to say, beside the answer for one title and for
 * many. Each field is absent when there is nothing to say.
 */
export interface SoftwareApproveFacts {
  /** Titles that a required rule already allows in every version. The rule stays. */
  alreadyRequired?: number;
  /** Devices that another software policy decides: the answer changes nothing there. */
  reach?: SoftwareListReach;
  /** Devices on which an uninstall that a person ordered still waits. An Approve does not cancel it. */
  waitingRemovals?: number;
  switchedOffLists?: SoftwareTitleSwitchedOffList[];
  /** At most 50 titles with at most 50 vendors each. */
  alsoAllows?: SoftwareTitleAlsoAllowed[];
}
export type ScriptBulkCode = 'NOT_FOUND' | 'SYSTEM_SCRIPT_READ_ONLY' | 'PARTNER_WIDE_FORBIDDEN' | 'ACTIVE_EXECUTIONS';
export type FlowBulkCode =
  | 'NOT_FOUND'
  | 'PARTNER_WIDE_FORBIDDEN'
  | 'VERSION_CONFLICT'
  | 'ALREADY_ENABLED'
  | 'NOT_ENABLED'
  | 'FLOW_HAS_HISTORY'
  | 'VALIDATION_FAILED'
  // Added by W6a (#14660): enable refusals with no 422 behind them.
  | 'DELEGATION_SCOPE_RESTRICTED'
  | 'SLUG_UNAVAILABLE'
  | 'CONVERSION_NOT_SWITCHED';
// VALIDATION_FAILED (W7a): the definition as stored no longer passes the PATCH
// route's checks, which the row route answers 400 INVALID_MONITOR.
export type MonitorBulkCode = 'NOT_FOUND' | 'OWNERSHIP_FORBIDDEN' | 'MONITOR_HAS_DEPENDENTS' | 'VALIDATION_FAILED';
export type BackupJobBulkCode = 'NOT_FOUND' | 'SITE_DENIED' | 'NOT_CANCELABLE' | 'STOP_SIGNAL_NOT_SENT';
export type SoftwareTitleSkipReason = 'excluded' | 'alreadyApplied';
