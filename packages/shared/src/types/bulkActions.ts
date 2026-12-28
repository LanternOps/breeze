// Multi-select bulk actions (#7947): shared result shape and per-resource codes.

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
   * an Approve or Deny that took the title off the other default list,
   * TAKEN_OFF_BLOCKLIST on an Approve that only took it off the blocklist,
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
  // #14797, Approve where the Default Allowlist would apply to no device: a
  // title on the Default Blocklist is taken off it (succeeded), any other is skipped.
  | 'TAKEN_OFF_BLOCKLIST'
  | 'ALLOWLIST_WOULD_NOT_APPLY';
/** What a row Approve did: the title is on the Default Allowlist, or only left the Default Blocklist. */
export type SoftwareTitleApproval = 'allowed' | 'taken_off_blocklist';
/** The titles an Approve in bulk changed, by what it did. */
export interface SoftwareTitleApprovalCounts {
  allowed: number;
  takenOffBlocklist: number;
}
/** Another rule of the Default Blocklist that still covers an approved title. */
export interface SoftwareTitleCoveringRule {
  name: string;
  vendor: string | null;
  /** The rule uninstalls the title as the list is set now; false when it only marks the title as blocked. */
  removes: boolean;
}
/** Approve in bulk: a title other rules of the Default Blocklist still cover. */
export interface SoftwareTitleStillCovered {
  title: { name: string; vendor?: string | null };
  rules: SoftwareTitleCoveringRule[];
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
