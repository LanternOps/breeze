import { Counter, Gauge } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';

function gcGauge(name: string, help: string) {
  return new Gauge({ name: 'breeze_backup_gc_' + name, help, registers: [metricsRegistry] });
}

const additionalObjects = gcGauge('additional_retired_objects', 'Files counted or removed in the last retired cleanup pass');
const additionalSnapshots = gcGauge('additional_retired_snapshots', 'Expired restore points with files counted or removed');
const estimatedRuns = gcGauge('estimated_runs', 'Estimated capped cleanup runs for those files');
const countPartial = gcGauge('count_partial', 'One if the last retired cleanup count was incomplete');

// Keep the label set finite and identical across workers, including idle runs.
export const backupGcSkipReasons = {
  moved_configuration: 'a moved device uses a configuration from another organization',
  missing_manifest: 'a live backup in another organization has no listed manifest',
  legacy_helper: 'an old agent still uses this destination',
  unresolved_fence: 'cleanup is waiting for an erasure check',
  invalid_root: 'a backup has an invalid key root',
  unreadable_destination: 'the server cannot read the destination',
  no_time: 'there was no time left',
  missing_configuration: 'the backup configuration is missing',
  unsupported_layout: 'cleanup does not recognize the storage layout',
  protected: 'a restore point is still protected',
  unresolved_identity: 'cleanup could not confirm which destination holds the backup',
  failed_key: 'a file could not be removed',
  long_chain: 'too many later backups build on the expired one to check them all',
} as const;
export type BackupGcSkipReason = keyof typeof backupGcSkipReasons;
const retiredSkips = new Gauge({
  name: 'breeze_backup_gc_retired_skips',
  help: 'Skips by reason in the last expired restore point cleanup pass',
  labelNames: ['reason'] as const,
  registers: [metricsRegistry],
});

const unrecordedBackups = gcGauge('unrecorded_backups', 'Finished backups in storage that this database does not know, kept by the last cleanup');
// Not 0 before a cleanup has looked: that would say that there are none.
unrecordedBackups.set(NaN);

export function recordBackupGcUnrecorded(count: number): void {
  unrecordedBackups.set(count);
}

export function recordBackupGcCounts(counts: {
  objects: number;
  snapshots: number;
  runs: number;
  partial: boolean;
  skips?: Partial<Record<BackupGcSkipReason, number>>;
}) {
  additionalObjects.set(counts.objects);
  additionalSnapshots.set(counts.snapshots);
  estimatedRuns.set(counts.runs);
  countPartial.set(Number(counts.partial));
  for (const reason of Object.keys(backupGcSkipReasons) as BackupGcSkipReason[]) {
    retiredSkips.labels(reason).set(counts.skips?.[reason] ?? 0);
  }
}

const gcBlockReasons = [
  'live_set_budget', 'manifest_unreadable', 'system_state_unreadable',
  'cross_root', 'relist_failed', 'listing_failed', 'sweep_error',
] as const;
export type BackupGcBlockReason = typeof gcBlockReasons[number];

// The split worker exposes this registry at /metrics without loading routes/metrics.
// Use the same counter there and in combined deployments.
const gcUnits = new Counter({
  name: 'breeze_backup_gc_units_total',
  help: 'Backup garbage collection units by sweep outcome and reason',
  labelNames: ['outcome', 'reason'] as const,
  registers: [metricsRegistry],
});

// Give increase() a baseline before the first failed sweep.
for (const reason of gcBlockReasons) gcUnits.labels('blocked', reason).inc(0);
gcUnits.labels('swept', 'none').inc(0);
gcUnits.labels('deferred', 'fence_unresolved').inc(0);

const budgetReasons = ['manifest_bytes', 'manifest_time', 'run_deadline'] as const;

// Seed the series on the process running cleanup before the first sweep.
export function initializeGcBudgetMetrics() {
  for (const reason of budgetReasons) gcUnits.labels('deferred', reason).inc(0);
}

type GcUnitResult =
  | [outcome: 'blocked', reason: BackupGcBlockReason]
  | [outcome: 'swept', reason: 'none']
  | [outcome: 'deferred', reason: 'fence_unresolved' | typeof budgetReasons[number]];

export function recordBackupGcUnitMetric(...result: GcUnitResult): void {
  gcUnits.labels(...result).inc();
}

export function recordBackupGcUnit(...result: GcUnitResult): void {
  recorder.onGcUnit(...result);
}

type BackupMetricsRecorder = {
  onGcUnit: typeof recordBackupGcUnitMetric;
  onDispatchFailure: (operation: string, reason: string, count?: number) => void;
  onVerificationSkip: (verificationType: string, reason: string, count?: number) => void;
  onRestoreTimeout: (commandType: string, count?: number) => void;
  onCommandTimeout: (commandType: string, source: string, count?: number) => void;
  onVerificationResult: (
    verificationType: string,
    status: string,
    count?: number
  ) => void;
  onLowReadinessDevices: (count: number) => void;
  onReadDispatch: (commandType: string, mode: string, reason: string, count?: number) => void;
  onCapabilityRegressed: (capability: string, count?: number) => void;
  onStorageSessionCall: (scope: string, op: string, status: number, count?: number) => void;
  onStorageSessionObjects: (scope: string, method: string, count?: number) => void;
  onStorageSessionMint: (scope: string, outcome: string, reason: string, count?: number) => void;
  onWriteDispatch: (commandType: string, mode: string, reason: string, count?: number) => void;
  onAttestation: (outcome: string, count?: number) => void;
  onWriteJanitor: (action: string, outcome: string, count?: number) => void;
  onUnexpectedLegacyWrite: (commandType: string, reason: string, count?: number) => void;
  onConditionalWriteProbe: (outcome: string, reason: string, count?: number) => void;
  onSnapshotPublishRefused: (reason: string, count?: number) => void;
  onRestoreIntegrity: (commandType: string, status: string, reason: string, count?: number) => void;
  onSnapshotFileIndex: (event: string, outcome: string, count?: number) => void;
  onSnapshotIndexDeltaRatio: (ratio: number) => void;
};

const noop = () => {};

let recorder: BackupMetricsRecorder = {
  onGcUnit: recordBackupGcUnitMetric,
  onDispatchFailure: noop,
  onVerificationSkip: noop,
  onRestoreTimeout: noop,
  onCommandTimeout: noop,
  onVerificationResult: noop,
  onLowReadinessDevices: noop,
  onReadDispatch: noop,
  onCapabilityRegressed: noop,
  onStorageSessionCall: noop,
  onStorageSessionObjects: noop,
  onStorageSessionMint: noop,
  onWriteDispatch: noop,
  onAttestation: noop,
  onWriteJanitor: noop,
  onUnexpectedLegacyWrite: noop,
  onConditionalWriteProbe: noop,
  onSnapshotPublishRefused: noop,
  onRestoreIntegrity: noop,
  onSnapshotFileIndex: noop,
  onSnapshotIndexDeltaRatio: noop,
};

export function setBackupMetricsRecorder(next: Partial<BackupMetricsRecorder> | null | undefined): void {
  recorder = {
    onGcUnit: next?.onGcUnit ?? recordBackupGcUnitMetric,
    onDispatchFailure: next?.onDispatchFailure ?? noop,
    onVerificationSkip: next?.onVerificationSkip ?? noop,
    onRestoreTimeout: next?.onRestoreTimeout ?? noop,
    onCommandTimeout: next?.onCommandTimeout ?? noop,
    onVerificationResult: next?.onVerificationResult ?? noop,
    onLowReadinessDevices: next?.onLowReadinessDevices ?? noop,
    onReadDispatch: next?.onReadDispatch ?? noop,
    onCapabilityRegressed: next?.onCapabilityRegressed ?? noop,
    onStorageSessionCall: next?.onStorageSessionCall ?? noop,
    onStorageSessionObjects: next?.onStorageSessionObjects ?? noop,
    onStorageSessionMint: next?.onStorageSessionMint ?? noop,
    onWriteDispatch: next?.onWriteDispatch ?? noop,
    onAttestation: next?.onAttestation ?? noop,
    onWriteJanitor: next?.onWriteJanitor ?? noop,
    onUnexpectedLegacyWrite: next?.onUnexpectedLegacyWrite ?? noop,
    onConditionalWriteProbe: next?.onConditionalWriteProbe ?? noop,
    onSnapshotPublishRefused: next?.onSnapshotPublishRefused ?? noop,
    onRestoreIntegrity: next?.onRestoreIntegrity ?? noop,
    onSnapshotFileIndex: next?.onSnapshotFileIndex ?? noop,
    onSnapshotIndexDeltaRatio: next?.onSnapshotIndexDeltaRatio ?? noop,
  };
}

export function recordBackupDispatchFailure(operation: string, reason: string, count = 1): void {
  recorder.onDispatchFailure(operation, reason, count);
}

export function recordBackupVerificationSkip(
  verificationType: string,
  reason: string,
  count = 1
): void {
  recorder.onVerificationSkip(verificationType, reason, count);
}

export function recordRestoreTimeout(commandType: string, count = 1): void {
  recorder.onRestoreTimeout(commandType, count);
}

export function recordBackupCommandTimeout(commandType: string, source: string, count = 1): void {
  recorder.onCommandTimeout(commandType, source, count);
}

export function recordBackupVerificationResult(
  verificationType: string,
  status: string,
  count = 1
): void {
  recorder.onVerificationResult(verificationType, status, count);
}

export function setLowReadinessDevices(count: number): void {
  recorder.onLowReadinessDevices(Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0);
}

/**
 * One restore-shaped command delivery attempt, by `mode`: `brokered` (a storage
 * session was delivered), `local` (a local destination path), `deferred`
 * (released until the snapshot's file index is ready), `refused` (never
 * delivered), or `legacy` (a VM command delivered as queued, carrying no
 * destination) — with the reason the command could not be brokered. A storage
 * destination is never delivered for a read.
 */
export function recordBackupReadDispatch(
  commandType: string,
  mode: 'brokered' | 'local' | 'deferred' | 'refused' | 'legacy',
  reason: string,
  count = 1,
): void {
  recorder.onReadDispatch(commandType, mode, reason, count);
}

/** Backup-helper protocols a device reports (routes/agents/heartbeat.ts). */
export type BackupHelperCapability = 'read' | 'integrity' | 'write' | 'hyperv_checkpoint' | 'manifest_segments';

/**
 * A device's backup helper reported a LOWER protocol version than the one
 * stored for it (a helper downgrade or reinstall, or an agent that stopped
 * reporting it). Counted once per drop, never per heartbeat; the per-device
 * record is the `device.backup_capability.regressed` audit event.
 */
export function recordBackupCapabilityRegressed(capability: BackupHelperCapability, count = 1): void {
  recorder.onCapabilityRegressed(capability, count);
}

/** What a storage session grants: reading one snapshot, or writing one. */
export type StorageSessionScope = 'snapshot_read' | 'snapshot_write';

/** Agent-facing storage-session operations (routes/agents/storageSessions.ts). */
export type StorageSessionOp =
  | 'resolve'
  | 'head'
  | 'renew'
  | 'object'
  | 'resume'
  | 'multipart_create'
  | 'multipart_complete'
  | 'multipart_abort'
  | 'list'
  | 'delete';

/** Method for a returned object URL or metadata result. */
export type StorageSessionObjectMethod = 'GET' | 'PUT' | 'UPLOAD_PART' | 'HEAD';

/**
 * One agent call to a storage-session endpoint, by the HTTP status it was
 * answered with (410 = the session expired, was revoked or ended with its
 * command). Never labelled by session, device or key.
 */
export function recordStorageSessionCall(scope: StorageSessionScope, op: StorageSessionOp, status: number, count = 1): void {
  recorder.onStorageSessionCall(scope, op, status, count);
}

/** Presigned URLs and HEAD metadata returned by storage-session calls. */
export function recordStorageSessionObjects(
  scope: StorageSessionScope,
  method: StorageSessionObjectMethod,
  count: number,
): void {
  recorder.onStorageSessionObjects(scope, method, count);
}

/**
 * One storage-session issuance decision at command delivery: `minted` (a
 * session row was created), or the reason none was: `refused`, `deferred`
 * (released until the snapshot's file index is ready) or `legacy` (delivered
 * as queued, without a session).
 */
export function recordStorageSessionMint(
  scope: StorageSessionScope,
  outcome: 'minted' | 'refused' | 'deferred' | 'legacy',
  reason: string,
  count = 1,
): void {
  recorder.onStorageSessionMint(scope, outcome, reason, count);
}

/**
 * How a backup write command reached the device: `brokered` (through a
 * storage session), `legacy_credential` (carrying the storage destination
 * with its credentials), `local` (a local destination path, no credential)
 * or `refused`. Recorded once per command actually handed to the agent —
 * except `deferred`, recorded each time a queued command is held back
 * because the device has not reported its backup helper yet.
 */
export type BackupWriteDispatchMode = 'brokered' | 'legacy_credential' | 'local' | 'refused' | 'deferred';

/**
 * Backups to S3 storage are delivered only through write sessions, so no
 * write is expected to carry its storage credential any more: every
 * `legacy_credential` count is also counted by `onUnexpectedLegacyWrite`, so
 * it can be alerted on.
 */
const EXPECTED_LEGACY_WRITE_REASONS = new Set<string>();

export function recordBackupWriteDispatch(
  commandType: string,
  mode: BackupWriteDispatchMode,
  reason: string,
  count = 1,
): void {
  recorder.onWriteDispatch(commandType, mode, reason, count);
  if (mode === 'legacy_credential' && !EXPECTED_LEGACY_WRITE_REASONS.has(reason)) {
    recorder.onUnexpectedLegacyWrite(commandType, reason, count);
  }
}

/**
 * A backup result whose snapshot row the database refused because its id is
 * owned elsewhere: `not_current_job` (a server-issued id another backup job
 * of the organization now holds) or `foreign_claim` (the id belongs to
 * another backup, possibly another organization's).
 */
export function recordSnapshotPublishRefused(reason: 'not_current_job' | 'foreign_claim', count = 1): void {
  recorder.onSnapshotPublishRefused(reason, count);
}

/** One destination probe for create-only write support, by outcome and reason. */
export function recordConditionalWriteProbe(outcome: 'supported' | 'unsupported', reason: string, count = 1): void {
  recorder.onConditionalWriteProbe(outcome, reason, count);
}


/**
 * Snapshot attestation outcomes (services/backupAttestation.ts and
 * jobs/backupSnapshotAttestationWorker.ts). At recording: `recorded`,
 * `duplicate_same`, `conflict`, `binding_mismatch`, `invalid`,
 * `missing_from_capable` (a capable helper reported no attestation),
 * `not_offered` (an older helper), `missing_expectation` (the result was not
 * bound to a consumed dispatch expectation), `job_reuse_refused` (a result
 * from another job for a snapshot that already carries an attestation). At
 * verification: `verified`, `mismatch`, `verify_unavailable` (storage not
 * readable; retried later), `verify_parked` (still pending after the last
 * automatic attempt).
 */
export type BackupAttestationMetricOutcome =
  | 'recorded'
  | 'duplicate_same'
  | 'conflict'
  | 'binding_mismatch'
  | 'invalid'
  | 'missing_from_capable'
  | 'not_offered'
  | 'capability_unknown'
  | 'missing_expectation'
  | 'job_reuse_refused'
  | 'verified'
  | 'mismatch'
  | 'verify_unavailable'
  | 'verify_parked';

export function recordBackupAttestation(outcome: BackupAttestationMetricOutcome, count = 1): void {
  recorder.onAttestation(outcome, count);
}

/**
 * One action of the brokered-write cleanup job (jobs/backupWriteSessionJanitor.ts):
 * `abort_upload` (a recorded multipart upload aborted), `sweep_prefix` (every
 * stray multipart upload under a finished snapshot prefix aborted), `publish`
 * (a sealing snapshot published once every issued upload URL expired) or
 * `abandon` (a reservation whose job ended without publishing). Outcome is
 * `ok` or `failed` (left for the next run).
 */
export type BackupWriteJanitorAction = 'abort_upload' | 'settle_delete' | 'sweep_prefix' | 'publish' | 'abandon';

export function recordBackupWriteJanitor(action: BackupWriteJanitorAction, outcome: 'ok' | 'failed', count = 1): void {
  recorder.onWriteJanitor(action, outcome, count);
}

/**
 * The integrity expectation delivered with one restore-shaped command or
 * recovery bootstrap (services/backupRestoreIntegrity.ts): `attested` (reason
 * = trust: `server_verified` | `producer_only`), `unattested` (reason =
 * `unattested_legacy` | `unattested` | `pending` | `attestation_failed`), or
 * `absent` (no block; the snapshot could not be resolved). `override` and
 * `refused` are reserved for when restores are gated on it.
 */
export type RestoreIntegrityMetricStatus = 'attested' | 'unattested' | 'absent' | 'override' | 'refused';

/**
 * A snapshot's file index (#11026). `inline_dropped`: a result arrived without
 * its file list because the list did not fit (outcome `dropped`). `hydration`:
 * a run building the index from the manifest ended, by `complete`, `skipped`
 * or a HydrationFailure code. `statistics` (#11209): a large publish refreshed
 * the table's planner statistics, by `analyzed`, `busy` or `error`. The outcome
 * is a closed set, never free text.
 *
 * `publish` (#12741): one per successful publish, by the format it wrote
 * (`rows`, `delta`, or `checkpoint` when it wrote a new checkpoint), counting
 * the rows it wrote to the table that format fills.
 */
export function recordSnapshotFileIndex(event: 'inline_dropped' | 'hydration' | 'statistics' | 'publish', outcome: string, count = 1): void {
  recorder.onSnapshotFileIndex(event, outcome, count);
}

/** `(adds + tombstones) / checkpoint entries` of one delta publish: how far the tree drifted from its checkpoint (#12741). */
export function recordSnapshotIndexDeltaRatio(ratio: number): void {
  recorder.onSnapshotIndexDeltaRatio(ratio);
}

export function recordRestoreIntegrity(
  commandType: string,
  status: RestoreIntegrityMetricStatus,
  reason: string,
  count = 1,
): void {
  recorder.onRestoreIntegrity(commandType, status, reason, count);
}

const storageRateGrants = new Counter({
  name: 'breeze_backup_storage_session_rate_grants_total',
  help: 'Storage session budget grants, by whether the call was credited above the base rate (floor also counts calls that needed no extra)',
  labelNames: ['rate'] as const,
  registers: [metricsRegistry],
});
storageRateGrants.labels('floor').inc(0);
storageRateGrants.labels('boosted').inc(0);

export function recordStorageRateGrant(rate: 'floor' | 'boosted'): void {
  storageRateGrants.labels(rate).inc();
}
