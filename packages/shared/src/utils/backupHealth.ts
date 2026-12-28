import {
  EXTERNAL_BACKUP_STATUSES,
  type BackupHealth,
  type BackupRecency,
  type ExternalBackupStatus,
  type LargeBackupState,
} from '../types/backupHealth';

// Applies to seed_checkpoint snapshots only. A retained predecessor or an
// orphan can still serve files without a live series or a current base pointer.
type CheckpointIndex = {
  seedPromotedAt: Date | string | null;
  seedDroppedAt: Date | string | null;
  fileIndexStatus: string;
};

// Whole-image callers only need the coverage column. File callers must
// supply all three readiness fields.
export function checkpointRestoreRefusal(checkpoint: { coverageKind: string | null }, restoreType: 'full'):
  { code: 'checkpoint_selective_only'; error: string };
export function checkpointRestoreRefusal(checkpoint: CheckpointIndex, restoreType: string):
  { code: 'checkpoint_selective_only' | 'checkpoint_not_ready'; error: string } | null;
export function checkpointRestoreRefusal(checkpoint: CheckpointIndex | { coverageKind: string | null }, restoreType: string) {
  if (restoreType !== 'selective' || !('seedPromotedAt' in checkpoint)) {
    return { code: 'checkpoint_selective_only', error: 'A seed checkpoint can restore listed files only. Select the files to restore.' };
  }
  if (!checkpoint.seedPromotedAt || checkpoint.seedDroppedAt || checkpoint.fileIndexStatus !== 'complete') {
    return { code: 'checkpoint_not_ready', error: 'This checkpoint needs promotion and a complete file index before restore.' };
  }
  return null;
}

/** A success newer than this many hours is `healthy` (given a clean status). */
export const BACKUP_WARNING_AFTER_HOURS = 24;
/** A success older than this many hours is `critical` and no longer `covered`. */
export const BACKUP_CRITICAL_AFTER_HOURS = 48;

/**
 * Severity for "worst status observed today" in the daily health ledger.
 * Higher is worse. Order per the spec:
 *
 *   failed > over_quota > no_selection > no_backups > interrupted >
 *   completed_with_errors > not_started > paused > unknown > in_progress >
 *   completed
 *
 * `paused` sits just below `not_started`: a parked device is a deliberate
 * choice, not a run that never happened, but the bar must still not read it
 * as fine.
 *
 * `in_progress` sits BELOW `completed` deliberately... no: it sits just above
 * it, because a day whose only observation is "a run is going" is marginally
 * less informative than "a run finished cleanly", and the bar should not show
 * green for a day we never saw finish. `unknown` outranks both because an
 * unmapped vendor code is a gap in OUR code, and the bar should make it
 * visible rather than average it away.
 */
export const EXTERNAL_BACKUP_STATUS_SEVERITY: Record<ExternalBackupStatus, number> = {
  failed: 90,
  over_quota: 80,
  no_selection: 70,
  no_backups: 60,
  interrupted: 50,
  completed_with_errors: 40,
  not_started: 30,
  paused: 25,
  unknown: 20,
  in_progress: 10,
  completed: 0,
};

/** The worse of two statuses, by `EXTERNAL_BACKUP_STATUS_SEVERITY`. Total and idempotent. */
export function worstBackupStatus(
  a: ExternalBackupStatus,
  b: ExternalBackupStatus,
): ExternalBackupStatus {
  return EXTERNAL_BACKUP_STATUS_SEVERITY[a] >= EXTERNAL_BACKUP_STATUS_SEVERITY[b] ? a : b;
}

/**
 * Project a first-party `backup_jobs.status` onto the shared enum so the read
 * model can derive health identically for both sources.
 *
 * `partial` becomes `completed_with_errors`, NOT `failed`: it is in
 * `RESTORABLE_BACKUP_JOB_STATUSES` (`apps/api/src/db/schema/backup.ts:82`) —
 * a partial run lost a disproportionate share of its data but DID produce a
 * real snapshot. Calling it `failed` would contradict the SLA worker and make
 * a device with a demonstrable restore point read as never backed up.
 *
 * `null` (the device has no jobs at all) becomes `no_backups`, which is what
 * keeps the unprotected population in the read model rather than dropping out
 * of the union.
 */
export function mapBackupJobStatus(
  jobStatus:
    | 'checkpointed'
    | 'pending'
    | 'running'
    | 'completed'
    | 'completed_with_errors'
    | 'failed'
    | 'cancelled'
    | 'partial'
    | null,
): ExternalBackupStatus {
  switch (jobStatus) {
    case 'completed':
      return 'completed';
    // #5396: a restore point with file failures under the partial threshold.
    case 'completed_with_errors':
    case 'partial':
      return 'completed_with_errors';
    case 'failed':
      return 'failed';
    case 'checkpointed':
    case 'running':
    case 'pending':
      return 'in_progress';
    case 'cancelled':
      return 'interrupted';
    case null:
    default:
      return 'no_backups';
  }
}

/**
 * The overview's **Status** bar groups — the Cove daily-email layout, which the
 * `/backup` overview (W03) and the backup status report (W05) both render.
 *
 * Declared ONCE, here, because "Unsuccessful" is a product rule
 * (`failed + over_quota + no_selection + interrupted`), not a rendering detail:
 * a copy in the web component and a second copy in the report renderer is
 * exactly how two surfaces come to disagree about how many of a customer's
 * devices are failing.
 *
 * `overdue` (#12025) holds `completed` rows whose newest success is past the
 * 48-hour "recent" line. It is the one bucket chosen by row, not by status;
 * see `bucketForBackupRow`. Like `other`, UIs render it only when non-zero.
 *
 * Order is render order. `other` is the last bucket and exists to make the
 * mapping TOTAL over `EXTERNAL_BACKUP_STATUSES` — a status belonging to no
 * bucket would silently vanish from a chart whose percentages still summed to
 * 100%. It collects `not_started` (the vendor knows the device but no run has
 * been scheduled), `unknown` (a vendor code we do not map) and `paused` (an
 * operator parked the device on purpose), and UIs render
 * it only when its count is non-zero. With `overdue` following the same rule,
 * a fleet with neither shows the familiar five-bar layout.
 */
export const BACKUP_STATUS_BUCKET_IDS = [
  'no_backups',
  'completed',
  'overdue',
  'completed_with_errors',
  'in_progress',
  'unsuccessful',
  'other',
] as const;

export type BackupStatusBucketId = (typeof BACKUP_STATUS_BUCKET_IDS)[number];

/**
 * Every `ExternalBackupStatus` lands in exactly one bucket; asserted in
 * `backupHealth.test.ts`. `overdue` has no static members: no status means
 * overdue on its own. A row lands there through {@link bucketForBackupRow}.
 */
export const BACKUP_STATUS_BUCKET_MEMBERS: Record<BackupStatusBucketId, readonly ExternalBackupStatus[]> = {
  no_backups: ['no_backups'],
  completed: ['completed'],
  overdue: [],
  completed_with_errors: ['completed_with_errors'],
  in_progress: ['in_progress'],
  unsuccessful: ['failed', 'over_quota', 'no_selection', 'interrupted'],
  other: ['not_started', 'unknown', 'paused'],
};

/** Reverse index, built once from the members table so the two can never drift. */
const BUCKET_BY_STATUS: ReadonlyMap<ExternalBackupStatus, BackupStatusBucketId> = new Map(
  BACKUP_STATUS_BUCKET_IDS.flatMap((bucket) =>
    BACKUP_STATUS_BUCKET_MEMBERS[bucket].map((status) => [status, bucket] as const),
  ),
);

/**
 * The bucket one status renders in.
 *
 * Falls back to `other` rather than throwing: a future `ALTER TYPE ... ADD
 * VALUE` reaches the read model before this file is updated, and a throw there
 * would 500 the whole overview instead of showing one device in a catch-all
 * bar.
 */
export function bucketForBackupStatus(status: ExternalBackupStatus): BackupStatusBucketId {
  return BUCKET_BY_STATUS.get(status) ?? 'other';
}

/**
 * "The last session completed, but that was too long ago" (#12025).
 *
 * `completed` is the status of the device's LAST session, whenever it ran. A
 * device whose last session completed eight months ago is still `completed`,
 * so on its own the status reads as fine. Its newest success is past the
 * critical threshold (`over_48h`, the same 48 hours the overview calls
 * "recent"), or there is none, so it is overdue.
 *
 * Only `completed` can be overdue. Every other status already sits in a bucket
 * that says it needs a look. `completed_with_errors` is left out on purpose:
 * vendors disagree on whether such a session advances `lastSuccessAt`, so its
 * recency is not a safe signal that no backup ran.
 */
export function isOverdueBackup(row: { status: ExternalBackupStatus; recency: BackupRecency }): boolean {
  return row.status === 'completed' && (row.recency === 'over_48h' || row.recency === 'never');
}

/**
 * The Status bucket one ROW renders in. This is {@link bucketForBackupStatus},
 * plus the one bucket that needs recency: an overdue `completed` row goes to
 * `overdue`, so the Status card stops counting a months-stale device as
 * "Completed".
 */
export function bucketForBackupRow(row: { status: ExternalBackupStatus; recency: BackupRecency }): BackupStatusBucketId {
  return isOverdueBackup(row) ? 'overdue' : bucketForBackupStatus(row.status);
}

/** Statuses whose verdict is fixed by the status alone. */
const CRITICAL_STATUSES: ReadonlySet<ExternalBackupStatus> = new Set([
  'failed',
  'over_quota',
  'no_selection',
  'no_backups',
]);
const WARNING_STATUSES: ReadonlySet<ExternalBackupStatus> = new Set([
  'completed_with_errors',
  'interrupted',
]);
/** Statuses whose verdict comes from how fresh the last SUCCESS is. */
const RECENCY_DRIVEN_STATUSES: ReadonlySet<ExternalBackupStatus> = new Set([
  'completed',
  'in_progress',
  'not_started',
]);

function toEpochMs(value: Date | string | null): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function recencyOf(lastSuccessAt: Date | string | null, now: Date): BackupRecency {
  const ms = toEpochMs(lastSuccessAt);
  if (ms === null) return 'never';
  // Clamp at zero: vendor clocks run ahead, and a negative age must read as
  // "just now", never wrap into `over_48h`.
  const hours = Math.max(0, (now.getTime() - ms) / 3_600_000);
  if (hours < BACKUP_WARNING_AFTER_HOURS) return 'under_24h';
  if (hours < BACKUP_CRITICAL_AFTER_HOURS) return 'under_48h';
  return 'over_48h';
}

/**
 * Is the newest complete backup of a selection that is being saved in parts
 * past the 48 hours the overview calls "recent"? One that was never recorded
 * counts as old. The 24-hour line is not used: a nightly run that ends later
 * than the night before would turn a protected device critical until it does.
 */
export function isLargeBackupOutdated(backup: Pick<LargeBackupState, 'lastCompleteAt'>, now: Date): boolean {
  const recency = recencyOf(backup.lastCompleteAt, now);
  return recency === 'over_48h' || recency === 'never';
}

/**
 * THE backup verdict — one pure function, applied identically to first-party
 * and provider rows (spec "Normalized status and health").
 *
 * `health` answers "should a technician look at this?" and `covered` answers
 * "does this endpoint have a recent restore point?". They are deliberately
 * INDEPENDENT (spec D4, refined on review): a device whose last run failed but
 * which has a 20-hour-old restore point is `covered` AND `critical`. Coverage
 * feeds the devices-needing-backup panel and the posture report; health feeds
 * the alert center and the overview buckets. Collapsing the two is how a
 * fresh-but-failing device came to be reported as unprotected.
 *
 * `errorsCount` only matters for `in_progress` (Cove F00 = 9, "in progress
 * with faults"): a run that is still going but already reporting faults must
 * not read as healthy off yesterday's success. For every other status the
 * status itself already carries the verdict.
 *
 * `paused` is the one exception to that independence: an operator stopped
 * protecting the device on purpose, so it is `warning` and never `covered`,
 * however fresh its last restore point. `recency` is still computed so the
 * surfaces can show how old that point is.
 *
 * A FIRST backup that is still running (#13546) is `warning`, not `critical`,
 * when the caller sets `runIsSupervised`: the row is `in_progress`, reports no
 * faults, and the device has never had a success. A first backup of a large
 * selection can run for days, and nothing has failed. It stays NOT `covered`:
 * there is no restore point yet, so coverage, SLA and RPO read it exactly as
 * before. `isFirstBackupInProgress` lets a surface say why it is a warning.
 *
 * `runIsSupervised` is the caller's evidence that "nothing has failed" is
 * true. It means the run has actually started and Breeze itself will fail it
 * if it stops making progress, which holds for a first-party `running` job (the
 * stale-backup reaper fails one whose agent goes quiet or stops transferring).
 * It does NOT hold for a queued first-party job: a `pending` catch-up waits for
 * an offline device until the next scheduled run (at most 20 hours), and the
 * next run queues another, so an offline device's newest job can stay pending
 * indefinitely. Nor does it hold for a vendor-reported `in_progress`, which
 * nothing in Breeze bounds. Without the flag such a row
 * keeps the recency verdict, so a never-succeeded one stays `critical`.
 *
 * `largeBackups` are the device's later backups that are being saved in parts
 * (#14633). `lastSuccessAt` is device-wide, so a system image that completes
 * every night would hide that the files are old. When a selection's own newest
 * complete backup is old, the row is at least `warning`, and `critical` once
 * the series is stalled or overdue, as for a first backup. While that backup
 * is recent the verdict does not change. `recency` and `covered` never do.
 *
 * The 24h/48h thresholds are constants in phase 1; per-connection overrides are
 * an explicit phase-2 item.
 */
export function deriveBackupHealth(input: {
  status: ExternalBackupStatus;
  lastSuccessAt: Date | string | null;
  errorsCount: number;
  /** The `in_progress` run has started and Breeze fails it if it stalls. See above. */
  runIsSupervised?: boolean;
  seed?: { stalled: boolean; overdue: boolean } | null;
  largeBackups?: ReadonlyArray<Pick<LargeBackupState, 'stalled' | 'overdue' | 'lastCompleteAt'>> | null;
  now?: Date;
}): { health: BackupHealth; recency: BackupRecency; covered: boolean } {
  const now = input.now ?? new Date();
  const recency = recencyOf(input.lastSuccessAt, now);
  const covered = input.status !== 'paused' && (recency === 'under_24h' || recency === 'under_48h');

  let health: BackupHealth;
  if (input.seed) {
    health = input.seed.stalled || input.seed.overdue ? 'critical' : 'warning';
  } else if (input.status === 'paused') {
    health = 'warning';
  } else if (CRITICAL_STATUSES.has(input.status)) {
    health = 'critical';
  } else if (WARNING_STATUSES.has(input.status)) {
    health = 'warning';
  } else if (input.status === 'unknown') {
    health = 'unknown';
  } else if (input.status === 'in_progress' && input.errorsCount > 0) {
    health = 'warning';
  } else if (input.status === 'in_progress' && recency === 'never' && input.runIsSupervised === true) {
    // #13546: a supervised first backup still running. Not covered (see above).
    health = 'warning';
  } else if (RECENCY_DRIVEN_STATUSES.has(input.status)) {
    health =
      recency === 'under_24h' ? 'healthy'
      : recency === 'under_48h' ? 'warning'
      : 'critical';
  } else {
    // Unreachable while EXTERNAL_BACKUP_STATUSES and the sets above agree; a
    // new label added to the enum without a branch here lands as `unknown`
    // rather than silently reading as healthy.
    health = 'unknown';
  }

  const outdated = input.largeBackups?.filter((backup) => isLargeBackupOutdated(backup, now)) ?? [];
  if (outdated.some((backup) => backup.stalled || backup.overdue)) health = 'critical';
  else if (outdated.length > 0 && health !== 'critical') health = 'warning';

  return { health, recency, covered };
}

/**
 * True for exactly the row the first-backup rule in `deriveBackupHealth`
 * graded `warning` (#13546), so a surface can say "First backup in progress"
 * instead of a bare warning. Derived from the served row fields rather than a
 * new API field: an unsupervised row with the same status is `critical` and
 * fails the `health` check, and a faulted run fails `errorsCount`, whose
 * warning is about the faults.
 */
export function isFirstBackupInProgress(row: {
  status: ExternalBackupStatus;
  recency: BackupRecency;
  health: BackupHealth;
  errorsCount: number;
  seed?: { stalled: boolean; overdue: boolean } | null;
}): boolean {
  return !row.seed
    && row.status === 'in_progress'
    && row.recency === 'never'
    && row.errorsCount === 0
    && row.health === 'warning';
}

/** Re-exported so consumers can iterate the enum without a second import. */
export { EXTERNAL_BACKUP_STATUSES };

/** Providers whose devices carry verified-bootable evidence. */
export const VERIFIED_BOOTABLE_PROVIDER_KEYS: readonly string[] = ['axcient'];

export type VerifiedBootableState = 'passed' | 'failed' | 'never_run' | 'not_applicable';

/**
 * One reading of the verified-bootable fields for every surface.
 *
 * `undefined` is distinct from `null`: null is a device the provider has no
 * result for ("never run"), while an absent field is a row saved in a report
 * before the evidence existed, which says nothing about the device ("n/a").
 */
export function verifiedBootableState(row: {
  providerKey: string | null;
  verifiedBootable?: boolean | null;
}): VerifiedBootableState {
  if (!row.providerKey || !VERIFIED_BOOTABLE_PROVIDER_KEYS.includes(row.providerKey)) return 'not_applicable';
  if (row.verifiedBootable === undefined) return 'not_applicable';
  if (row.verifiedBootable === null) return 'never_run';
  return row.verifiedBootable ? 'passed' : 'failed';
}

const SAAS_WORKLOAD_LABELS: Readonly<Record<string, string>> = {
  m365_mail: 'Microsoft 365 mail',
  m365_onedrive: 'Microsoft 365 OneDrive',
  m365_sharepoint: 'Microsoft 365 SharePoint',
  m365_teams: 'Microsoft 365 Teams',
  gws_mail: 'Google Workspace mail',
  gws_drive: 'Google Drive',
  gws_shared_drive: 'Google shared drives',
};

/** Customer-facing workload names; unknown provider identifiers stay private. */
export function saasWorkloadLabel(dataSource: string | null | undefined): string {
  return dataSource && Object.prototype.hasOwnProperty.call(SAAS_WORKLOAD_LABELS, dataSource)
    ? SAAS_WORKLOAD_LABELS[dataSource]!
    : 'SaaS';
}
