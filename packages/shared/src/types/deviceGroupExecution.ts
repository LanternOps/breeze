/**
 * What an execution feature does with a device group, as the server's
 * execution-target judge decides it (`POST /groups/execution-verdicts`).
 * Target pickers show this before a save, instead of judging a group's rule
 * fields on the client.
 */

/**
 * Where a feature takes a group's devices from:
 *  - `members`: the group's stored members;
 *  - `admissions`: the members a person admitted (reviewed groups);
 *  - `refused`: none; `reason` says why.
 */
export type GroupExecutionSource = 'members' | 'admissions' | 'refused';

/** Why the judge refuses a group as an execution target. */
export type GroupExecutionRefusalReason =
  /** Its rules, or a referenced group's, use a field the device reports about itself. */
  | 'refused_fields'
  /** It, or a group its rules reference, is not found or not readable here. */
  | 'unavailable'
  /** A chain of references returns to a group already on the path. */
  | 'cycle'
  /** Its rules reach more groups than an execution target may. */
  | 'limit'
  /** It holds members its current definition does not explain. */
  | 'unexplained_members'
  /** Its rules cannot be read. */
  | 'unreadable_rules';

export interface GroupExecutionSummary {
  source: GroupExecutionSource;
  /** Set when `source` is `refused`. */
  reason?: GroupExecutionRefusalReason;
  /** Device-reported fields that make the group refused (or reviewed). */
  fields?: string[];
  /**
   * The group in the reference graph that decided: the group itself or one its
   * rules reference. Absent when that is a referenced group the caller cannot
   * read; `reason` is then `unavailable`.
   */
  causeGroupId?: string;
  /** Stored members the caller may see. 0 for a group the caller cannot read. */
  memberCount: number;
  /** Admitted members; `source` `admissions` only. */
  admitted?: number;
  /** Devices the rule proposes that no person has admitted yet. */
  proposed?: number;
  /** Admitted devices the rule no longer matches. */
  removalProposed?: number;
}

/**
 * For a configuration policy assigned to a group: which of the policy's
 * feature types (`ConfigFeatureType` values) do not apply through the group,
 * and which do.
 */
export interface PolicyAssignmentEffect {
  skips: string[];
  applies: string[];
}

/** One answer of `POST /groups/execution-verdicts`, in request order. */
export interface GroupExecutionVerdict {
  groupId: string;
  execution: GroupExecutionSummary;
  /** Present when the request named a policy. */
  policyEffect?: PolicyAssignmentEffect;
}

/** Most group ids one verdict request may name. */
export const MAX_GROUP_EXECUTION_VERDICT_IDS = 20;
