/**
 * Provider-neutral backup status, health and read-model types (#6008).
 *
 * Shared, not API-local, because four surfaces derive from the same rule: the
 * `/backup` overview, the device Backup tab, the client portal Backups page
 * and the posture report. A second copy of this vocabulary is how "this device
 * is protected" came to mean three different things.
 */

import type { BackupStatusBucketId } from '../utils/backupHealth';

/**
 * The normalized outcome of a device's most recent backup session, for BOTH
 * first-party Breeze backups (via `mapBackupJobStatus`) and external vendors
 * (via each adapter's own mapper).
 *
 * The tuple order mirrors the `external_backup_status` Postgres enum created by
 * `apps/api/migrations/2026-10-17-120000-backup-provider-integration.sql` and
 * is asserted against live `pg_enum` by
 * `backupProviderRls.integration.test.ts`. `ALTER TYPE ... ADD VALUE` appends,
 * so any future label goes on the END of both.
 *
 * `no_backups` means "we looked and there is no session at all" — a real,
 * actionable state. `unknown` means "the vendor reported something we do not
 * recognise", which is a gap in OUR mapping and must never be rendered as
 * either healthy or failed.
 *
 * `paused` (appended by `2027-01-22-205900-external-backup-status-paused.sql`)
 * means an operator deliberately stopped protecting the device (Axcient
 * `PARKED`). It is never covered and never alerts. It is distinct from
 * `not_started`, a backup that never ran, which keeps alerting.
 */
export const EXTERNAL_BACKUP_STATUSES = [
  'completed',
  'completed_with_errors',
  'failed',
  'in_progress',
  'interrupted',
  'over_quota',
  'no_selection',
  'not_started',
  'no_backups',
  'unknown',
  'paused',
] as const;

export type ExternalBackupStatus = (typeof EXTERNAL_BACKUP_STATUSES)[number];

/** The user-facing verdict. `unknown` is a fourth state, never a synonym for healthy. */
export type BackupHealth = 'healthy' | 'warning' | 'critical' | 'unknown';

/** Age of the newest SUCCESSFUL backup. `never` when there has not been one. */
export type BackupRecency = 'under_24h' | 'under_48h' | 'over_48h' | 'never';

/** The conditions W02's alert evaluator can raise for a linked provider device. */
export type BackupProviderAlertCondition =
  | 'failed'
  | 'over_quota'
  | 'no_selection'
  | 'no_backups'
  | 'completed_with_errors'
  | 'stale';

/** A later backup that is being saved in parts, as the verdict needs it. */
export interface LargeBackupState {
  /** Same meaning as on a first backup (`BackupHealthRow['seed']`). */
  stalled: boolean;
  overdue: boolean;
  stalledSince: Date | string | null;
  openedAt: Date | string;
  /** Newest complete backup of this backup's own selection. A system image or
   *  another selection of the device does not count. Null = none is recorded. */
  lastCompleteAt: Date | string | null;
}

/**
 * One row of the unified backup read model (W03,
 * `apps/api/src/services/backupHealthReadModel.ts`). Declared here in W01 so
 * the API, the web overview and the portal all consume ONE shape.
 *
 * Invariants the producer must hold (spec "Unified read model"):
 * - EVERY active Breeze device in scope yields a row (`source: 'breeze'`,
 *   `status: 'no_backups'` when it has no jobs) — the unprotected population
 *   must never drop out of a jobs/provider union.
 * - A device that is both first-party-backed-up AND provider-linked yields
 *   TWO rows; consumers group by `deviceId`.
 * - Verification, test-restore, SLA-breach and readiness stay first-party and
 *   are NOT on this row: a provider success proves none of them.
 */
export interface BackupHealthRow {
  /** Absent on older saved reports. A live row without an open series carries null. */
  seed?: {
    phase: 'inventorying' | 'seeding' | 'reconciling';
    hold: 'paused' | 'waiting_for_window' | 'stalled' | 'helper_downgraded' | 'unsupported_destination' | null;
    holdReason: string | null;
    filesInventoried: number | null;
    bytesInventoried: number | null;
    inventoryComplete: boolean;
    filesCovered: number | null;
    bytesCovered: number | null;
    outstandingFiles: number | null;
    unknownSubtrees: number | null;
    liveRoots: number | null;
    lastCheckpointAt: string | null;
    stalled: boolean;
    overdue: boolean;
  } | null;
  /** A later backup is being saved in parts. The dates still follow the last
   *  complete backup; the verdict also looks at the age of this backup's own
   *  last complete run (see {@link LargeBackupState}). Absent otherwise. */
  largeBackupInParts?: boolean;
  /** That backup no longer makes progress. Absent otherwise. */
  largeBackupStalled?: boolean;
  /** `'breeze:<device id>'` | `'provider:<row id>'` — stable across pages. */
  key: string;
  source: 'breeze' | 'provider';
  /** Adapter key (`'cove'`), or null for a first-party row. */
  providerKey: string | null;
  /**
   * The label to SHOW. The generic "Managed cloud backup" unless the row's
   * connection has `showProviderNameInPortal` and the caller is allowed the
   * vendor name (spec D5). Null for a first-party row.
   */
  providerLabel: string | null;
  orgId: string;
  orgName: string;
  siteId: string | null;
  /** The linked Breeze device; always set when `source === 'breeze'`. */
  deviceId: string | null;
  name: string;
  computerName: string | null;
  osType: 'workstation' | 'server' | 'unknown';
  /** `m365` rows are vendor cloud-mailbox accounts and are never linked to a device. */
  accountType: 'endpoint' | 'm365' | 'gws';
  status: ExternalBackupStatus;
  health: BackupHealth;
  recency: BackupRecency;
  covered: boolean;
  /** The connection is inactive or its sync is stale; `covered` is forced false. */
  stale: boolean;
  lastSuccessAt: string | null;
  lastSessionAt: string | null;
  selectedBytes: number | null;
  usedBytes: number | null;
  errorsCount: number;
  dataSources: string[];
  /**
   * 28 entries, oldest first. `status: null` = no observation that day (grey).
   * `completed` means a successful session ran that day. A past provider day
   * that was polled as `completed` with no new success is `no_backups` (a
   * missed day), not the stale last-session status; today stays `null` until
   * a success lands (#12025).
   */
  history28d: Array<{ day: string; status: ExternalBackupStatus | null }>;
  /** `devices.status` when linked — "backup stale but the device is offline" context. */
  agentOnline: boolean | null;
  /**
   * The vendor's own boot check, when the provider supplies one (Axcient
   * AutoVerify). `verifiedBootable` alone decides the state, through
   * `verifiedBootableState`: it is null for a first-party row, a provider
   * without the signal, and a device with no result yet. The date can be null
   * beside a result when the vendor did not give one. Rows saved in a report
   * before these fields existed omit all three.
   */
  verifiedBootableAt: string | null;
  verifiedBootable: boolean | null;
  verifiedBootableFailedChecks: string[] | null;
  /**
   * The device's most recent real (non-simulated) Breeze test restore, as
   * `coalesce(completed_at, started_at)`, and that run's status
   * (passed/failed/partial/pending/running). Null for a provider row and for a
   * device never test-restored. Rows saved in a report before these fields
   * existed omit both; consumers treat undefined as null.
   */
  lastTestRestoreAt: string | null;
  lastTestRestoreStatus: string | null;
}

/**
 * Bucket counts for the overview (W03). `endpoints` counts DISTINCT Breeze
 * devices; provider-only endpoints and M365 accounts have their own
 * denominators so a partner-wide view can never imply complete vendor coverage.
 */
export interface BackupHealthSummary {
  endpoints: { total: number; covered: number; uncovered: number };
  providerOnly: number;
  m365Accounts: number;
  /** Raw count of each row's last-session status, as the vendor reported it. */
  byStatus: Record<ExternalBackupStatus, number>;
  /**
   * The Status card's counts, one per `BACKUP_STATUS_BUCKET_IDS` entry, folded
   * with `bucketForBackupRow`. Unlike `byStatus`, an overdue `completed` row
   * counts under `overdue`, not `completed` (#12025).
   */
  byStatusBucket: Record<BackupStatusBucketId, number>;
  byHealth: Record<BackupHealth, number>;
  byRecency: Record<BackupRecency, number>;
  /** Sent only then: there were more rows than are counted at once, so each number is a lower limit. */
  incomplete?: true;
}

/**
 * What `GET /backup/health/devices` can order its rows by: each column that the
 * table on /backup sorts. The order of the values is stated in
 * `apps/api/src/services/backupHealthOrder.ts`.
 */
export const BACKUP_HEALTH_SORTS = [
  'device',
  'status',
  'lastSuccess',
  'organization',
  'source',
  'type',
  'dataSources',
  'selected',
  'used',
  'errors',
  'verifiedBootable',
  'lastTestRestore',
  'agent',
] as const;

export type BackupHealthSort = (typeof BACKUP_HEALTH_SORTS)[number];

export interface BackupHealthOrder {
  sort: BackupHealthSort;
  /** A row without a value stands last in both directions. */
  order: 'asc' | 'desc';
}

/** The `code` of the 400 for a cursor that belongs to another order than the one asked for: start again at the first page. */
export const BACKUP_HEALTH_CURSOR_MISMATCH = 'cursor_order_mismatch';

/** `data` of `GET /backup/health/devices`. */
export interface BackupHealthDevicesPage {
  rows: BackupHealthRow[];
  summary: BackupHealthSummary;
  nextCursor: string | null;
  stale: boolean;
  unmappedDevices: number;
  /**
   * The order the server put the rows in. Only there when the request named a
   * `sort`; an answer without it to such a request is from a server that does
   * not know the parameter, or of a list that is too long to be ordered: its
   * rows and its cursor are those of the list without a `sort`.
   */
  orderedBy?: BackupHealthOrder;
}
