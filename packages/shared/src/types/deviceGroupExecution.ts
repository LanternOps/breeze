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

/** Most device ids one admission request may name (`POST /groups/:id/admissions`). */
export const MAX_GROUP_ADMISSION_DEVICE_IDS = 1000;

/**
 * Where a device stands in a reviewed group's review list. The states
 * partition the devices the list shows:
 *  - `admitted`: a person admitted it and it runs;
 *  - `proposed`: the group holds it (the rule matches, or a person pinned or
 *    added it and the rule matches too) and no person has decided;
 *  - `removal_proposed`: admitted, still runs, but the rule no longer matches it;
 *  - `dismissed`: a person dismissed it;
 *  - `pinned_unmatched`: pinned or added by hand, not decided, and the rule does not match it.
 */
export type GroupAdmissionState = 'admitted' | 'proposed' | 'removal_proposed' | 'dismissed' | 'pinned_unmatched';

export const GROUP_ADMISSION_STATES: readonly GroupAdmissionState[] = [
  'admitted', 'proposed', 'removal_proposed', 'dismissed', 'pinned_unmatched',
];

/** What one admission request does to each device it names. */
export type GroupAdmissionAction = 'admit' | 'dismiss' | 'remove' | 'undismiss' | 'keep';

export const GROUP_ADMISSION_ACTIONS: readonly GroupAdmissionAction[] = ['admit', 'dismiss', 'remove', 'undismiss', 'keep'];

/** The review-list states each action is offered for. The route answers every device on its own. */
export const GROUP_ADMISSION_ACTION_STATES: Readonly<Record<GroupAdmissionAction, readonly GroupAdmissionState[]>> = {
  admit: ['proposed', 'pinned_unmatched', 'dismissed'],
  dismiss: ['proposed', 'pinned_unmatched'],
  remove: ['admitted', 'removal_proposed'],
  keep: ['removal_proposed'],
  undismiss: ['dismissed'],
};

/** The answer for one device of an admission request. */
export type GroupAdmissionOutcome = 'ok' | 'not_member' | 'no_access' | 'not_admitted' | 'not_dismissed';

export interface GroupAdmissionCounts {
  admitted: number;
  proposed: number;
  removalProposed: number;
  dismissed: number;
  pinnedUnmatched: number;
}

/** A partner-wide group's counts in one organization. */
export interface GroupAdmissionOrgCounts {
  orgId: string;
  orgName: string;
  counts: GroupAdmissionCounts;
}

/** A device row of the review list: the Devices list row's identifying columns. */
export interface GroupAdmissionDevice {
  id: string;
  orgId: string;
  orgName: string;
  siteId: string | null;
  siteName: string | null;
  hostname: string;
  displayName: string | null;
  status: string;
  os: string | null;
  lastSeenAt: string | null;
  enrolledAt: string | null;
  admission: {
    state: GroupAdmissionState;
    decidedBy: { id: string; name: string } | null;
    decidedAt: string | null;
    /** The group's rule matches the device now. */
    ruleMatches: boolean;
  };
}

/** `GET /groups/:id/admissions`. */
export interface GroupAdmissionPage {
  data: GroupAdmissionDevice[];
  nextCursor: string | null;
  counts: GroupAdmissionCounts;
  /** A partner-wide group only: the counts of each organization with a device in the list, by name. */
  orgCounts?: GroupAdmissionOrgCounts[];
  /** The group's `filter_revision`: send it back with an admission request. */
  groupRevision: number;
}

/** Something that runs on a device group (`listGroupExecutionConsumers`). */
export interface GroupConsumer {
  kind: 'policy_assignment' | 'automation' | 'flow';
  id: string;
  name: string;
  orgId: string | null;
}

/** A group whose reviewability a save would change, in a 409 GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED body. */
export interface GroupReviewChange {
  groupId: string;
  direction: 'enter' | 'exit';
  /** The group's `filter_revision` before the save: the confirmation binds to it. */
  revision: number;
  effect: {
    runsOnBefore: number;
    runsOnAfter: number;
    /** The consumers the caller may read through each one's own API (the first 50). */
    consumers: GroupConsumer[];
    /** Every consumer, read or not. */
    consumersTotal: number;
    /** Consumers the caller may not read, counted by kind; absent when there are none. */
    consumersHidden?: Partial<Record<GroupConsumer['kind'], number>>;
    /** A save that stays in review: admitted devices the new rule does not match. */
    removalProposed?: number;
  };
}

/** One confirmed change, sent back with the save as `confirmReviewChange`. */
export interface GroupReviewChangeConfirmation {
  groupId: string;
  direction: 'enter' | 'exit';
  revision: number;
}

/**
 * One device group a device is in, as `GET /devices/:id/groups` returns it to
 * one viewer: whether jobs aimed at the group run on the device, and, for a
 * reviewed group, where the device stands in its review list.
 */
export interface DeviceGroupStanding {
  id: string;
  name: string;
  type: 'static' | 'dynamic';
  ownerScope: 'organization' | 'partner';
  /** Whether jobs aimed at the group run on this device. Null: not told to this viewer. */
  jobs: 'run' | 'not_admitted' | 'refused' | null;
  /** Null: the group is not reviewed, its rule ran into the time limit, or not told to this viewer. */
  admissionState: GroupAdmissionState | null;
}

/** The body of `GET /devices/:id/groups`. */
export interface DeviceGroupStandings {
  data: DeviceGroupStanding[];
  /** The viewer is limited to some sites, so only groups of those sites are listed. It says nothing about the groups. */
  siteLimited: boolean;
}
