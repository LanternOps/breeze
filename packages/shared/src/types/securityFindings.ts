/**
 * One list for the threats of every source: Breeze scans, SentinelOne,
 * Huntress and the providers of the EDR framework (#15677).
 *
 * This file is the contract between `GET /security/findings` and its readers:
 * the states, one row, the answers. The request is in
 * `validators/securityFindings.ts`.
 */

/** Where the row lives: security_threats, s1_threats, huntress_incidents, edr_detections. */
export const FINDING_KINDS = ['breeze', 's1', 'huntress', 'edr'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/** Worst first. 'unknown' sorts with 'medium'. */
export const FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info', 'unknown'] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
export const FINDING_SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 1,
  high: 2,
  medium: 3,
  unknown: 3,
  low: 4,
  info: 5,
};

export const FINDING_STATES = ['open', 'in_progress', 'contained', 'closed'] as const;
export type FindingState = (typeof FINDING_STATES)[number];
export const DEFAULT_FINDING_STATES = ['open', 'in_progress'] as const satisfies readonly FindingState[];

/**
 * Every stored word of a kind except the words of 'open'; a word that is not
 * here is open, so that a new vendor word never hides a finding.
 *
 * Stored words are lower case and are compared as they are. The SQL of the list
 * is built from this map, so a word belongs here and nowhere else.
 */
export const FINDING_STATUS_TO_STATE: Record<FindingKind, Readonly<Record<string, Exclude<FindingState, 'open'>>>> = {
  // security_threats.status. Open: detected, failed. 'allowed' is a file that was put back.
  breeze: { quarantined: 'contained', removed: 'closed', allowed: 'closed' },
  // s1_threats.status. Open: active.
  s1: { in_progress: 'in_progress', quarantined: 'contained', resolved: 'closed' },
  // huntress_incidents.status. Open: open, and a word of Huntress that Breeze does not know.
  huntress: { in_progress: 'in_progress', resolved: 'closed', closed: 'closed', dismissed: 'closed' },
  // edr_detections.status. Open: open, unknown.
  edr: {
    in_progress: 'in_progress',
    mitigated: 'contained',
    resolved: 'closed',
    false_positive: 'closed',
    dismissed: 'closed',
  },
};

export function findingStateOf(kind: FindingKind, status: string): FindingState {
  const states = FINDING_STATUS_TO_STATE[kind];
  // An own key only: a word such as 'constructor' is open too.
  return (Object.hasOwn(states, status) ? states[status] : undefined) ?? 'open';
}

/** `<kind>:<id>` with the row's own id. */
export type FindingKey = `${FindingKind}:${string}`;

export function findingKey(kind: FindingKind, id: string): FindingKey {
  return `${kind}:${id}`;
}

/** Null for a value that is no key. Says nothing about whether the finding exists. */
export function parseFindingKey(value: string): { kind: FindingKind; id: string } | null {
  const colon = value.indexOf(':');
  if (colon < 0) return null;
  const kind = FINDING_KINDS.find((known) => known === value.slice(0, colon));
  const id = value.slice(colon + 1);
  return kind && id ? { kind, id } : null;
}

/** incidents.source_type of a kind. */
export const FINDING_INCIDENT_SOURCE_TYPE = {
  breeze: 'security_threat',
  s1: 's1_threat',
  huntress: 'huntress_incident',
  edr: 'edr_detection',
} as const satisfies Record<FindingKind, string>;

export const FINDING_ACTIONS = ['quarantine', 'remove', 'restore', 'kill', 'rollback', 'create_incident'] as const;
export type FindingActionName = (typeof FINDING_ACTIONS)[number];
/** Why an action the source has cannot run on this row now. */
export const FINDING_ACTION_BLOCKS = [
  'disconnected',
  'already_contained',
  'closed',
  'no_device',
  'agent_too_old',
  'file_location_unknown',
  'has_incident',
  'wrong_state',
] as const;
/** An action that the source does not have at all is left out of the row. */
export interface FindingAction {
  name: FindingActionName;
  blocked?: (typeof FINDING_ACTION_BLOCKS)[number];
}

/** The last try of an action on a finding, when that one failed. `at` is the server's time, ISO 8601. */
export interface FindingActionFailure {
  action: Exclude<FindingActionName, 'create_incident'>;
  at: string;
}

/** 'breeze' | 'sentinelone' | 'huntress' | an EDR_PROVIDER_KEYS value. */
export type FindingSource = string;

export interface FindingRow {
  key: FindingKey;
  kind: FindingKind;
  id: string;
  source: FindingSource;
  title: string;
  category: string | null;
  severity: FindingSeverity;
  state: FindingState;
  /** The stored word: a restored Breeze threat has 'allowed'. */
  status: string;
  orgId: string;
  orgName: string;
  device: {
    id: string;
    hostname: string;
    displayName: string | null;
    siteId: string | null;
    siteName: string | null;
  } | null;
  filePath: string | null;
  processName: string | null;
  foundAt: string;
  closedAt: string | null;
  /** The id is there only with alerts:read; `hasIncident` always. */
  incident: { id: string } | null;
  hasIncident: boolean;
  /** What incidents.source_ref holds for this finding: the vendor's id for s1 and huntress, else the row's own. */
  incidentRef: string;
  /** https only. */
  vendorLink: string | null;
  disconnected: boolean;
  actions: FindingAction[];
  /**
   * Null: no try yet, the last one did not fail, or a newer one was accepted and
   * its result is not known. Missing: the server does not say.
   */
  lastActionFailure?: FindingActionFailure | null;
}

export interface FindingSourceNote {
  source: FindingSource;
  /** null, here and in the next three: the caller may not see it. */
  connected: boolean | null;
  lastSyncAt: string | null;
  stale: boolean | null;
  partial: boolean | null;
  /** Findings left out because the source is disconnected. */
  hiddenDisconnected: number;
}

export interface FindingListAnswer {
  data: FindingRow[];
  pagination: { page: number; limit: number; total: number };
  /** Each count uses every filter except the one it counts; `total` uses every filter. */
  counts: {
    state: Record<FindingState, number>;
    severity: Record<FindingSeverity, number>;
    withoutIncident: number;
  };
  /** An empty list means "not known", never "all fine". */
  sources: FindingSourceNote[];
  /** true: findings without a device are not shown. */
  siteLimited: boolean;
}

export interface FindingDetail extends FindingRow {
  description: string | null;
  recommendation: string | null;
  mitre: string[];
  lastActionError: string | null;
}
export interface FindingDetailAnswer {
  data: FindingDetail;
}

/** GET /incidents/:id, field `finding`. */
export interface IncidentFindingLink {
  key: FindingKey;
  title: string;
  /** The product that found it. Missing: the server does not say. */
  source?: FindingSource;
}
