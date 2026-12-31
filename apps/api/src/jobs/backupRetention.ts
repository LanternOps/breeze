import { isCompleteBackup, protectedBaseQuery } from '../services/backupSeedProtection';
/**
 * Backup Retention — GFS tagging and legal-hold-aware cleanup
 *
 * GFS (Grandfather-Father-Son) retention tags every completed backup snapshot
 * with daily/weekly/monthly/yearly labels. Retention cleanup respects legal
 * holds (the row's own flag and any hold in effect now for its device) and
 * immutability windows, and never retires the newest snapshot of a device and
 * configuration that can still be restored, nor the newest complete backup of
 * a selection that a policy still covers.
 */

import { db, withSystemDbAccessContext, assertOutsideHeldDbContext } from '../db';
import {
  backupSnapshots,
  backupPolicies,
  backupJobs,
  configPolicyBackupSettings,
  backupConfigs,
  restoreJobs,
  backupSnapshotRetirements,
  backupSnapshotIdReservations,
  backupStorageSessions,
  IN_FLIGHT_BACKUP_JOB_STATUSES,
  RESTORABLE_BACKUP_JOB_STATUSES,
  devices,
} from '../db/schema';
import { recoveryTokens } from '../db/schema/recoveryTokens';
import { backupSnapshotAttestations } from '../db/schema/backupSnapshotAttestations';
import { backupChains } from '../db/schema/applicationBackup';
import { eq, and, or, lt, gt, gte, desc, inArray, max, ne, notInArray, isNull, isNotNull, not, sql, type SQL } from 'drizzle-orm';
import {
  resolveMsKnob,
  resolveBackupRestorePinLingerMs,
  resolveBackupPublishMarginMs,
  resolveBackupBaseLeaseMs,
  resolveBackupOrphanManifestMaxAgeMs,
} from '../services/backupGcKnobs';
import { checkpointRetentionReason, type SeedRetentionReason } from '../services/backupSeedRetention';
import { chainHoldsSnapshot } from '../services/mssqlBackupChain';
import { mssqlBackupIsNeeded, ReadMssqlBackups } from '../services/mssqlNeededBackups';
import {
  keptAsNewestCompleteSql, markedAsNewestCompleteSql, selectionKey, snapshotSelection, snapshotSelectionColumns,
  type SnapshotSelection, type SnapshotSelectionRow,
} from '../services/backupSelection';
import { backupHelperSupportsServerBase } from '../services/backupHelperCapabilities';
import {
  GC_SUPPORTED_KEY_LAYOUTS,
  isGcSupportedKeyLayout,
  keyRootId,
  logicalKeyFrom,
  physicalKeyFor,
  snapshotKeyRootOf,
  type SnapshotKeyRoot,
} from '../services/backupKeyLayout';
import { erasureTargetKeyRoot, keyRootsIndexAllowsOrigin, listIdentityKeyRoots, type IdentityKeyRoots } from '../services/backupKeyRoots';
import { classifyBackupObjectKey } from '../services/backupObjectKey';
import { resolveMintKeyRoot } from '../services/backupStorageWriteSessions';
import {
  deleteRootedObjectKeys,
  fetchRootedObjectText,
  iterateRootedObjects,
  openRootedObjectStream,
  type RootedStorage,
} from '../services/backupRootedStorage';
import { ManifestBudgetError, manifestReadOptions, openManifestSource } from '../services/backupManifestSource';
import { scanManifest } from '../services/backupManifestScanner';
import {
  BACKUP_SNAPSHOT_ROOT_DIR,
  BACKUP_SNAPSHOT_MANIFEST_KEY,
  backupLayoutManifestKey,
  backupSnapshotManifestKey,
  backupSnapshotRootPrefix,
  backupSystemStateArtifactKey,
  backupSystemStateManifestKey,
  isBackupObjectNotFound,
  MANIFEST_FETCH_MAX_BYTES,
  type BackupObjectDeleteResult,
  type BackupObjectListing,
} from '../services/backupSnapshotStorage';
import { asRecord, getStringValue } from '../services/recoveryBootstrap';
import { attestationJoinColumns, evaluateRestoreIntegrity, joinedAttestation } from '../services/backupRestoreIntegrity';
import { restoreGateRefusesSnapshot } from '../services/backupRestoreGate';
import { findPolicyBackupLegalHoldInContext } from '../services/erasureBackupLegalHold';
import { apiLocalBackupUnavailableReason } from '../services/apiLocalBackupStorage';
import { normalizeStorageIdentity } from '../services/backupStorageIdentity';
import {
  fencedIdsForeignTo,
  loadBackupErasureFences,
  loadFenceRefs,
  loadOrgLiveSnapshotIds,
  recordFenceRefsResolved,
  recordFenceRefsUnreadable,
} from '../services/backupErasureFence';

// Re-exported: jobs/backupWorker.ts and existing tests import it from here.
export { normalizeStorageIdentity };
import { captureException } from '../services/sentry';
import {
  loadReservationGcState,
  markReservationRetired,
  reclaimAbandonedReservations,
  tombstoneRetiredReservations,
} from '../services/backupSnapshotIdReservations';
import { recordBackupGcUnit, type BackupGcBlockReason } from '../services/backupMetrics';
import { pgErrorCode, pgErrorConstraint } from '../utils/pgErrors';
import {
  BackupGcLiveSetBudgetError, createGcRunHasher, ExactLiveKeySet, ExternalRefBuilder, ExternalRefCollector, HashedLiveKeySet, resolveBackupGcLiveSetMode,
  addHashToFingerprint, emptyKeySetFingerprint, exactFingerprintHash, type KeySetFingerprint,
  type GcRunHasher, type LiveKeyBuilder, type LiveKeySet,
} from './backupGcLiveSet';
import { createHash } from 'node:crypto';
import { getRedis, isRedisAvailable } from '../services/redis';

// ── GFS tag types ────────────────────────────────────────────────────────────

export type GfsTags = {
  daily: boolean;
  weekly?: boolean;
  monthly?: boolean;
  yearly?: boolean;
};

export type GfsConfig = {
  daily?: number;
  weekly?: number;
  monthly?: number;
  yearly?: number;
  weeklyDay?: number;
  retentionDays?: number;
  maxVersions?: number;
};

// ── GFS tag computation ──────────────────────────────────────────────────────

export function computeGfsTags(
  completedAt: Date,
  gfsConfig: GfsConfig | null | undefined
): GfsTags {
  const tags: GfsTags = { daily: true }; // every backup is daily

  if (!gfsConfig) return tags;

  const dayOfWeek = completedAt.getUTCDay(); // 0=Sunday
  const dayOfMonth = completedAt.getUTCDate();
  const month = completedAt.getUTCMonth();

  // Weekly: backup on the configured day (default Sunday=0)
  const gfsWeeklyDay = gfsConfig.weeklyDay ?? 0;
  if (dayOfWeek === gfsWeeklyDay) {
    tags.weekly = true;
  }

  // Monthly: last day of month (next day rolls into a new month)
  const nextDay = new Date(completedAt);
  nextDay.setUTCDate(dayOfMonth + 1);
  if (nextDay.getUTCMonth() !== month) {
    tags.monthly = true;
  }

  // Yearly: last day of December
  if (month === 11 && tags.monthly) {
    tags.yearly = true;
  }

  return tags;
}

// ── Resolve GFS config from job's policy ─────────────────────────────────────

export async function resolveGfsConfigForJob(
  jobId: string
): Promise<GfsConfig | null> {
  const [job] = await db
    .select({
      featureLinkId: backupJobs.featureLinkId,
      policyId: backupJobs.policyId,
    })
    .from(backupJobs)
    .where(eq(backupJobs.id, jobId))
    .limit(1);

  if (!job) return null;

  // New path: config policy backup settings
  if (job.featureLinkId) {
    const [settings] = await db
      .select({ retention: configPolicyBackupSettings.retention })
      .from(configPolicyBackupSettings)
      .where(eq(configPolicyBackupSettings.featureLinkId, job.featureLinkId))
      .limit(1);

    if (settings?.retention) {
      const r = settings.retention as Record<string, number>;
      return {
        daily: r.keepDaily,
        weekly: r.keepWeekly,
        monthly: r.keepMonthly,
        yearly: r.keepYearly,
        weeklyDay: r.weeklyDay,
        retentionDays: r.retentionDays,
        maxVersions: r.maxVersions,
      };
    }
  }

  // Legacy fallback: deprecated backupPolicies
  if (job.policyId) {
    const [policy] = await db
      .select({ gfsConfig: backupPolicies.gfsConfig })
      .from(backupPolicies)
      .where(eq(backupPolicies.id, job.policyId))
      .limit(1);

    return (policy?.gfsConfig as GfsConfig) ?? null;
  }

  return null;
}

// ── Apply GFS tags to a snapshot ─────────────────────────────────────────────

export async function applyGfsTagsToSnapshot(
  snapshotDbId: string,
  completedAt: Date,
  jobId: string
): Promise<GfsTags> {
  const gfsConfig = await resolveGfsConfigForJob(jobId);
  const tags = computeGfsTags(completedAt, gfsConfig);

  await db
    .update(backupSnapshots)
    .set({ gfsTags: tags })
    .where(eq(backupSnapshots.id, snapshotDbId));

  return tags;
}

// ── Retention cleanup (legal hold + immutability aware) ──────────────────────

export type RetentionCleanupResult = {
  deleted: number;
  skippedLegalHold: number;
  skippedImmutable: number;
  // D18 W01 (#5429/section 3.2): a row pinned by an in-flight/leased backup
  // base, an in-flight/lingering restore, or an active/lingering recovery
  // token.
  skippedPinned: number;
  // D18 W01 review fix: a row whose storage_identity is unresolved (NULL) is
  // never retired with an invented identity -- it is retried on a later run
  // once identity resolves (a live write stamping it, or W02's sweep
  // self-heal). Counted separately from skippedPinned so operators can see
  // "how many rows are stuck on identity resolution" distinctly.
  skippedUnresolved: number;
  // #5421: a full backup held by an ACTIVE backup_chains row. Counted separately from skippedPinned so an operator
  // can tell "held by a live chain base" (releases when the next FULL backup
  // runs) apart from "held by an in-flight job/restore/recovery" (releases in
  // minutes). Like every other pin, it is a retry, never a permanent skip.
  skippedChainBase: number;
  // A SQL Server backup that another stored one, not expired itself, cannot be
  // restored without (services/mssqlNeededBackups.ts). Releases once the last
  // such backup has expired. Also counts one left for a later run because a
  // backup of the same database was being recorded.
  skippedNeededBackup: number;
  prunedByMaxVersions: number;
  // D17: a row whose DELETE was rejected by the DB (most commonly a
  // NO-ACTION FK still pointing at it from a history table -- restore_jobs,
  // recovery_tokens, backup_chains, backup_verifications, or its own
  // parent_snapshot_id self-reference) is counted here rather than aborting
  // the whole pass. It is retried on the next run -- nothing here is a
  // permanent skip.
  failed: number;
  // A row written in an object-key layout this server does not understand
  // (services/backupKeyLayout.ts) is never retired: retiring it would hand
  // its prefix to storage GC. Left in place, and in its max-versions slot.
  skippedUnsupportedLayout: number;
  // Each device and configuration keeps a snapshot that can still be restored
  // (`retentionKeeperId`): an expired one is kept when it is the last such
  // snapshot. Also counts a row left for a later run because that kept
  // snapshot changed, went, or was locked by another transaction under it.
  skippedLastRestorable: number;
  // The newest complete backup of a selection (`newestCompleteBySelection`)
  // that the ordinary rule would have retired. Also counts a backup left for a
  // later run because the newer complete one changed, went, or was locked by
  // another transaction under it.
  skippedNewestComplete: number;
  seedRetained?: Partial<Record<SeedRetentionReason, number>>;
};

export async function findBackupBasePin(snapshotId: string, storageIdentity: string, publishMarginCutoff: Date) {
  const [backupPin] = await db
    .select({ id: backupJobs.id })
    .from(backupJobs)
    .where(
      and(
        eq(backupJobs.baseSnapshotId, snapshotId),
        eq(backupJobs.storageIdentity, storageIdentity),
        or(
          inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES),
          gt(backupJobs.publishLeaseExpiresAt, publishMarginCutoff),
        ),
      ),
    )
    .limit(1);
  return backupPin;
}

type DeleteSnapshotOutcome =
  | 'deleted' | 'pinned' | 'chainBase' | 'neededBackup' | 'legalHold' | 'immutable' | 'unresolved' | 'lastRestorable' | 'newestComplete' | 'notExpired' | SeedRetentionReason;

/**
 * Whether the snapshot row can still be restored, by the restore gate's own
 * definition (services/backupRestoreGate.ts): false when the gate refuses it
 * outright (it did not match its attestation, or is still being checked).
 * Null when the row is gone, or when another transaction holds a lock on it.
 *
 * Takes FOR SHARE on the `backup_snapshots` row with SKIP LOCKED: it never
 * waits. A row another transaction is updating or deleting (organization
 * erasure, device purge, a hold change) reads as gone, so the caller keeps its
 * candidate and the next run decides; retention never waits on a second
 * snapshot row while holding its candidate's lock, which is what keeps it out
 * of a lock cycle with erasure and purge (they lock a device's snapshot rows
 * together, in no fixed order). Once taken, the share lock keeps the row from
 * being deleted before the caller commits. It does not lock the attestation
 * row; a non-pending attestation's status cannot change (the attestation
 * status rules allow only pending -> verified | mismatch), so the integrity
 * read here stays true until commit.
 */
async function readSnapshotRestorable(id: string): Promise<boolean | null> {
  const [row] = await db
    .select({
      deviceId: backupSnapshots.deviceId,
      jobId: backupSnapshots.jobId,
      snapshotId: backupSnapshots.snapshotId,
      storageIdentity: backupSnapshots.storageIdentity,
      keyLayout: backupSnapshots.keyLayout,
      integrityStatus: backupSnapshots.integrityStatus,
      attestation: attestationJoinColumns(),
    })
    .from(backupSnapshots)
    .leftJoin(backupSnapshotAttestations, eq(backupSnapshotAttestations.snapshotDbId, backupSnapshots.id))
    .where(eq(backupSnapshots.id, id))
    .limit(1)
    .for('share', { of: backupSnapshots, skipLocked: true });
  if (!row) return null;
  return !restoreGateRefusesSnapshot(evaluateRestoreIntegrity(row, joinedAttestation(row.attestation)));
}

/**
 * True when retiring snapshot `id` still leaves its device and configuration
 * a snapshot that can be restored. `keeperId` is the group's kept restore
 * point as enumerated (`retentionKeeperId`): it must still exist, be
 * restorable and not be locked by another transaction now. With no keeper the group had nothing restorable, and the
 * row may go only if it cannot be restored itself (it may have become
 * restorable since it was enumerated).
 */
async function retirementLeavesRestorableSnapshot(id: string, keeperId: string | null): Promise<boolean> {
  if (keeperId && keeperId !== id) return (await readSnapshotRestorable(keeperId)) === true;
  return (await readSnapshotRestorable(id)) === false;
}

type CompletenessRow = SnapshotSelectionRow & {
  jobStatus: string; coverageKind: string | null; seedPromotedAt: Date | null; seedDroppedAt: Date | null;
};

/** The selection this snapshot is a complete backup of, or null when it is not one. */
function completeBackupOf(row: CompletenessRow): SnapshotSelection | null {
  return isCompleteBackup(row) ? snapshotSelection(row) : null;
}

/**
 * True when retiring snapshot `id` leaves its selection the newest complete
 * backup, or when there is nothing to leave: it is not a complete backup of a
 * selection, it cannot be restored, or no policy covers the selection any more (services/backupSelectionPolicies.ts).
 *
 * The caller holds the snapshot's row lock. What it is a backup of is read
 * here, in a new statement: the statement that took the lock may have waited
 * for it, and then returned the job as it was before.
 *
 * `newerId` is the newest complete backup of its selection as enumerated: it
 * must still exist, be a complete backup of the same selection, not older, be
 * restorable, and not be locked by another transaction. (Its key layout, by
 * which it was readable when listed, cannot change.) Its row and its job's are
 * taken FOR SHARE with SKIP LOCKED, for the reasons given at
 * `readSnapshotRestorable`.
 */
async function retirementLeavesCompleteBackup(id: string, newerId: string | null): Promise<boolean> {
  const [row] = await selectCompleteness(id);
  const selection = row && completeBackupOf(row);
  if (!selection) return true;
  if (newerId && newerId !== id) {
    const [newer] = await selectCompleteness(newerId).for('share', { of: [backupSnapshots, backupJobs], skipLocked: true });
    const replacement = newer && completeBackupOf(newer);
    if (replacement && selectionKey(replacement) === selectionKey(selection) && newer.timestamp >= row.timestamp
      && (await readSnapshotRestorable(newerId)) === true) return true;
  }
  if ((await readSnapshotRestorable(id)) !== true) return true;
  return (await stillCovered([selection])).length === 0;
}

/** The selections a policy still covers. Loaded lazily: it pulls in the configuration policies. */
async function stillCovered<T extends SnapshotSelection>(selections: T[]): Promise<T[]> {
  if (selections.length === 0) return [];
  const { coveredSelections } = await import('../services/backupSelectionPolicies');
  return coveredSelections(selections);
}

function selectCompleteness(id: string) {
  return db
    .select({
      ...snapshotSelectionColumns(),
      timestamp: backupSnapshots.timestamp,
      coverageKind: backupSnapshots.coverageKind,
      seedPromotedAt: backupSnapshots.seedPromotedAt,
      seedDroppedAt: backupSnapshots.seedDroppedAt,
      jobStatus: backupJobs.status,
    })
    .from(backupSnapshots)
    .innerJoin(backupJobs, eq(backupSnapshots.jobId, backupJobs.id))
    .where(eq(backupSnapshots.id, id))
    .limit(1);
}

/**
 * Deletes a `backup_snapshots` ROW ONLY, after RE-READING legal hold /
 * immutability under the row's own `FOR UPDATE` lock (review fix -- the
 * caller's enumeration-pass copy of those columns can be stale by the time
 * this row's turn comes up: a hold set or cleared in between must be honored
 * NOW, not then), checking every pin type (D18 section 3.2: backup-job base
 * pin via publish_lease_expires_at + margin, restore-job pin, recovery-token
 * pin), and writing a durable retirement tombstone
 * (backup_snapshot_retirements) in the SAME per-row system context as the
 * delete. The caller (`tryDeleteSnapshotRow`) wraps this whole function in
 * its own `withSystemDbAccessContext` call -- since `cleanupExpiredSnapshots`
 * is no longer invoked from inside any ambient transaction (D18 section 3.7,
 * jobs/backupWorker.ts), that call opens a REAL top-level Postgres
 * transaction distinct from every other row's, so a retirement written here
 * commits durably before the next candidate row is even considered.
 *
 * A row whose `storage_identity` is NULL is never retired with an invented
 * identity (review fix): a retirement's uniqueness and every lookup against
 * it is keyed on `(storage_identity, snapshot_id)`, and a fabricated
 * identity would let two genuinely different unresolved rows collide, or
 * hand GC an identity it can never match against a real bucket listing.
 * Such a row is left alone (`'unresolved'`) and retried on a later run once
 * identity resolves.
 *
 * Every lookup that matches a row by the bare (agent-supplied) `snapshotId`
 * string is additionally scoped by `storageIdentity`, since
 * `backup_snapshots.snapshot_id` carries no uniqueness constraint
 * (`schema/backup.ts` -- `snapshotIdIdx` is a plain, non-unique index): a
 * bare string match alone is not guaranteed to identify the row this
 * function is actually retiring.
 *
 * Deliberately does NOT touch object storage -- under the incremental/
 * synthetic-full manifest model, an incremental snapshot's unchanged files
 * are references whose backupPath points into an OLDER snapshot's prefix, so
 * eagerly nuking this snapshot's whole storage prefix the instant its row
 * expires would delete objects a still-retained sibling snapshot's manifest
 * still points at. Object deletion is the mark-and-sweep GC's exclusive job
 * (sweepUnreferencedBackupObjects, W02): the retirement row this function
 * writes is what lets that sweep treat this snapshot's exclusive objects as
 * garbage immediately, with no age-based ambiguity between "expired" and
 * merely "orphaned".
 */
async function deleteSnapshotRow(params: {
  id: string;
  snapshotId: string;
  orgId: string;
  configId: string | null;
  deviceId: string | null;
  storageIdentity: string | null;
  backupType: (typeof backupSnapshots.$inferSelect)['backupType'];
  reason: 'expired' | 'max_versions';
  cutoff: Date;
  /** The row's recorded key root (#7081; immutable, so the enumeration copy is current). */
  keyRoot: SnapshotKeyRoot;
  /** The kept restore point of the row's device and configuration (`retentionKeeperId`), as enumerated. */
  keeperId: string | null;
  /** The newest complete backup of the row's selection (`newestCompleteBySelection`), as enumerated. */
  newestCompleteId: string | null;
  /** What this run has read of the device's SQL Server backups. */
  mssqlBackups: ReadMssqlBackups;
}): Promise<DeleteSnapshotOutcome> {
  const now = new Date();
  const restoreLingerMs = resolveBackupRestorePinLingerMs();
  const restoreLingerCutoff = new Date(Date.now() - restoreLingerMs);
  const publishMarginMs = resolveBackupPublishMarginMs();
  const publishMarginCutoff = new Date(Date.now() - publishMarginMs);

  // The device row first, before any snapshot row. The retirement insert below
  // references the device, so it takes a key-share lock on that row anyway;
  // taking it here puts retention in the same order as device purge and device
  // deletion (services/deviceLifecycle.ts, services/deviceDeletion.ts, the
  // purge jobs), which lock the device FOR UPDATE and then delete its snapshot
  // rows. Taken last, the two could each hold what the other needs until
  // Postgres aborted one. Taken first, retention waits behind a purge holding
  // nothing, and a purge waits behind retention only for this one row's
  // transaction. A key-share lock does not conflict with ordinary updates of
  // the device row (heartbeats, status changes).
  if (params.deviceId) {
    await db.execute(sql`SELECT id FROM devices WHERE id = ${params.deviceId} FOR KEY SHARE`);
  }

  const [locked] = await db
    .select({
      id: backupSnapshots.id,
      orgId: backupSnapshots.orgId,
      deviceId: backupSnapshots.deviceId,
      configId: backupSnapshots.configId,
      jobId: backupSnapshots.jobId,
      featureLinkId: backupJobs.featureLinkId,
      backupMode: backupJobs.backupMode,
      jobStatus: backupJobs.status,
      coverageKind: backupSnapshots.coverageKind,
      seedSeriesId: backupSnapshots.seedSeriesId,
      seedOrdinal: backupSnapshots.seedOrdinal,
      seedPromotedAt: backupSnapshots.seedPromotedAt,
      seedDroppedAt: backupSnapshots.seedDroppedAt,
      captureEndedAt: backupSnapshots.captureEndedAt,
      expiresAt: backupSnapshots.expiresAt,
      fileIndexStatus: backupSnapshots.fileIndexStatus,
      legalHold: backupSnapshots.legalHold,
      isImmutable: backupSnapshots.isImmutable,
      immutableUntil: backupSnapshots.immutableUntil,
      metadata: backupSnapshots.metadata,
    })
    .from(backupSnapshots)
    .innerJoin(backupJobs, eq(backupSnapshots.jobId, backupJobs.id))
    .where(eq(backupSnapshots.id, params.id))
    .for('update', { of: backupSnapshots });

  if (!locked) {
    // Already gone (concurrent delete/adoption) -- nothing to do.
    return 'deleted';
  }

  // Re-read under the lock -- authoritative, not the enumeration pass's copy.
  // The device moved to another org since then: that org's retention decides,
  // and a retirement written here would carry the wrong owner.
  if (locked.orgId !== params.orgId) return usesSeedRetention(locked) ? 'notDue' : 'notExpired';
  if (locked.legalHold) return 'legalHold';
  if (locked.isImmutable && locked.immutableUntil && locked.immutableUntil > now) return 'immutable';

  // A legal hold in effect now for the device covers every snapshot of it,
  // including ones written before the hold was set (the row's own flag only
  // records the hold that applied at creation). Resolved exactly as device
  // purge resolves it -- a held backup policy the device's backups ran under,
  // or a held configuration policy effective for the device -- with the rows
  // that carry such a hold locked FOR SHARE, so a hold set concurrently
  // cannot commit between this check and the delete.
  if (
    params.deviceId &&
    await findPolicyBackupLegalHoldInContext(params.orgId, { deviceId: params.deviceId, lockForShare: true })
  ) {
    return 'legalHold';
  }

  if (usesSeedRetention(locked)) {
    const reason = await checkpointRetentionReason(locked, now, resolveGfsConfigForJob, row => gcRetirableKeyRoot(row) !== null);
    if (reason) return reason;
  } else {
    if (params.reason === 'expired' && (!locked.expiresAt || locked.expiresAt >= params.cutoff)) return 'notExpired';
    if (!(await retirementLeavesRestorableSnapshot(params.id, params.keeperId))) return 'lastRestorable';
  }

  if (!params.storageIdentity) return 'unresolved';
  const storageIdentity = params.storageIdentity;

  // Backup pin (section 3.1/3.2): a backup_jobs row still building on this
  // snapshot as its base, SCOPED BY storageIdentity (a bare snapshotId match
  // is not enough -- see docstring). status IN (pending, running) covers an
  // in-flight run; publish_lease_expires_at > now() - margin covers a
  // reaped-but-still-uploading helper (the same lease+margin the helper
  // itself enforces before publishing -- see spec section 3.1's "publish
  // margin").
  const backupPin = await findBackupBasePin(params.snapshotId, storageIdentity, publishMarginCutoff);
  if (backupPin) return 'pinned';
  // Publication takes a share lock on this same row. Once the running
  // job releases its lease, the ordinal-one job carries the protection.
  if (!usesSeedRetention(locked)) {
    const [protectedBase] = await db.execute(protectedBaseQuery({snapshotId: locked.id}));
    if (protectedBase) return 'pinned';
  }

  // Restore pin (section 3.2, F8): scoped by the row's own uuid
  // (backupSnapshots.id) -- unambiguous already, no storageIdentity scoping
  // needed here. The in-flight status check only counts once a command
  // exists (a commandless pending row is reaped by staleCommandReaper's own
  // 1h rule instead of pinning forever); the linger separately covers both
  // that crash window and a helper reading past the server's restore
  // timeout.
  const [restorePin] = await db
    .select({ id: restoreJobs.id })
    .from(restoreJobs)
    .where(
      and(
        eq(restoreJobs.snapshotId, params.id),
        or(
          and(inArray(restoreJobs.status, ['pending', 'running']), sql`${restoreJobs.commandId} IS NOT NULL`),
          gt(restoreJobs.createdAt, restoreLingerCutoff),
        ),
      ),
    )
    .limit(1);
  if (restorePin) return 'pinned';

  // Recovery pin (section 3.2): also scoped by the row's own uuid --
  // unambiguous. Active/authenticated token, or one not yet completed and
  // still within its expiry + the same linger (covers a BMR session
  // mid-download).
  const [recoveryPin] = await db
    .select({ id: recoveryTokens.id })
    .from(recoveryTokens)
    .where(
      and(
        eq(recoveryTokens.snapshotId, params.id),
        or(
          inArray(recoveryTokens.status, ['active', 'authenticated']),
          and(isNull(recoveryTokens.completedAt), gt(recoveryTokens.expiresAt, restoreLingerCutoff)),
        ),
      ),
    )
    .limit(1);
  if (recoveryPin) return 'pinned';

  // Chain-base pin (#5421): an ACTIVE backup_chains row whose full_snapshot_id
  // points at this snapshot is still depending on it -- every differential /
  // log snapshot in that chain restores only on top of this full. D17 made
  // that FK `ON DELETE SET NULL` so retention could stop aborting on 23503,
  // which removed the accidental protection the NO-ACTION FK used to give:
  // the delete now silently succeeds, nulls the pointer, and leaves the chain
  // reporting `active`/healthy until the NEXT differential runs and
  // backupResultPersistence marks it `broken`/`missing_full_backup`. Between
  // those two events an operator sees a healthy chain whose base is gone.
  //
  // A chain base is not "expired" while dependants exist, so treat the
  // pointer as a retention hold. The hold is bounded and self-releasing: the
  // chain row is one-per-(device, config, target) and the next FULL backup
  // takes the place of the one before it, releasing that on the very next run.
  // A chain that is broken because a differential names another full keeps its
  // hold until then: the backups already stored still need this one. A chain
  // that is `is_active = false` (its full is missing, or an agent was newly
  // installed) holds nothing. SQL Server results can arrive in any order, so
  // the chain can hold further fulls beside the one it points at
  // (services/mssqlBackupChain.ts); the same full backup releases them.
  // Deliberately NOT scoped by orgId: a hold must be maximal. The snapshot's
  // own org already bounds which rows this pass considers, and if a chain row
  // ever carried a mismatched org (data bug, mid-flight org move) the safe
  // outcome is still "hold", not "delete the base out from under it".
  const [chainPin] = await db
    .select({ id: backupChains.id })
    .from(backupChains)
    .where(chainHoldsSnapshot(params.id, params.deviceId))
    .limit(1);
  if (chainPin) return 'chainBase';

  // After all of those, so that this answers only for a row the ordinary rule retires now:
  // from here on that rule decides everything else as if the row were gone.
  if (!usesSeedRetention(locked) && !(await retirementLeavesCompleteBackup(params.id, params.newestCompleteId))) {
    await db.update(backupSnapshots).set({ metadata: markedAsNewestCompleteSql() })
      .where(and(eq(backupSnapshots.id, params.id), not(keptAsNewestCompleteSql())));
    return 'newestComplete';
  }

  // The next full backup releases the one before it from the chain, but the
  // differentials and logs stored on that one still need it, and each other.
  // Bounded: a hold ends with the expiry of the last backup that needs it.
  if (await mssqlBackupIsNeeded({ ...locked, storageIdentity }, params.cutoff, params.mssqlBackups)) return 'neededBackup';

  await db.insert(backupSnapshotRetirements).values({
    orgId: params.orgId,
    configId: params.configId,
    deviceId: params.deviceId,
    snapshotId: params.snapshotId,
    storageIdentity,
    backupType: params.backupType,
    reason: params.reason,
    // The retirement keeps the root the snapshot's objects were written
    // under, so the sweep reclaims them there and nowhere else (#7081).
    keyLayout: params.keyRoot.layout,
    keyPrefix: params.keyRoot.prefix,
  });

  // Once the snapshot is gone, history must still recognize a displaced
  // final part as a part. Preserve a failed verification's job status.
  if (locked.seedSeriesId && locked.coverageKind === 'selection_complete' && !locked.seedPromotedAt && !locked.seedDroppedAt) {
    await db.update(backupJobs).set({status: 'checkpointed', updatedAt: now}).where(and(
      eq(backupJobs.id, locked.jobId), eq(backupJobs.orgId, locked.orgId), eq(backupJobs.deviceId, locked.deviceId),
      eq(backupJobs.seedSeriesId, locked.seedSeriesId), inArray(backupJobs.status, RESTORABLE_BACKUP_JOB_STATUSES),
    ));
  }
  await db.delete(backupSnapshots).where(eq(backupSnapshots.id, params.id));
  // The id's owner row follows: retired once no snapshot row carries the id,
  // then tombstoned when the sweep confirms the prefix gone.
  await markReservationRetired(params.snapshotId, params.orgId);
  return 'deleted';
}

/**
 * D18 section 3.7: opens ONE real top-level Postgres transaction per
 * candidate row (`withSystemDbAccessContext`, called with no ambient context
 * already open -- see jobs/backupWorker.ts's Task 8) so a `deleteSnapshotRow`
 * outcome (retirement insert + row delete) for THIS row commits independently
 * of every other row's outcome and of the D17 `failed > 0` throw at the end
 * of `cleanupExpiredSnapshots`. An unexpected DB error (lock timeout,
 * connection blip, an as-yet-unregistered referencing table) is caught here
 * rather than aborting the whole cleanup pass -- logged with the PG
 * SQLSTATE/constraint when the driver surfaces one, and the row is simply
 * retried on the next run.
 */
async function tryDeleteSnapshotRow(snap: {
  id: string;
  snapshotId: string;
  orgId: string;
  configId: string | null;
  deviceId: string | null;
  storageIdentity: string | null;
  backupType: (typeof backupSnapshots.$inferSelect)['backupType'];
  reason: 'expired' | 'max_versions';
  cutoff: Date;
  keyRoot: SnapshotKeyRoot;
  keeperId: string | null;
  newestCompleteId: string | null;
  /** What this run has read of the device's SQL Server backups. */
  mssqlBackups: ReadMssqlBackups;
}): Promise<DeleteSnapshotOutcome | 'failed'> {
  try {
    return await withSystemDbAccessContext(() => deleteSnapshotRow(snap));
  } catch (error) {
    const code = pgErrorCode(error);
    const constraint = pgErrorConstraint(error);
    console.error(
      `[BackupRetention] Failed to delete snapshot ${snap.snapshotId} (id ${snap.id})` +
      (code ? ` -- PG ${code}` : ' -- no PG SQLSTATE on the error') +
      (constraint ? ` (constraint ${constraint})` : '') +
      ' -- skipping this row; will retry next run:',
      error,
    );
    return 'failed';
  }
}

/**
 * Cleans up expired snapshots for an org, respecting legal holds,
 * immutability, and every D18 pin type (backup base, restore, recovery
 * token). Both passes (expiry-date and maxVersions) route every candidate
 * row through `tryDeleteSnapshotRow`, which opens its OWN per-row system
 * context (D18 section 3.7) -- legal hold / immutability are decided
 * ONLY inside that call, re-read under the row's FOR UPDATE lock; the
 * enumeration selects below no longer fetch legalHold/isImmutable/
 * immutableUntil at all (review fix — the stale comment this replaces
 * claimed they were still fetched "incidentally"; they are not). The same
 * per-row call also checks the legal hold in effect now for the row's device
 * and that the group's kept restore point (`retentionKeeperId`) is still there
 * and still restorable, and refuses to retire that snapshot itself. Last, it
 * refuses to retire the newest complete backup of a selection
 * (`retirementLeavesCompleteBackup`).
 */
function applyDeleteOutcome(result: RetentionCleanupResult, outcome: DeleteSnapshotOutcome | 'failed'): void {
  switch (outcome) {
    case 'deleted': result.deleted++; break;
    case 'notExpired': break;
    case 'olderCheckpoint':
    case 'droppedPointer':
    case 'indexMismatch':
    case 'indexTimeout':
    case 'indexError':
    case 'notDue': {
      result.seedRetained ??= {};
      const counts = result.seedRetained;
      counts[outcome] = (counts[outcome] ?? 0) + 1;
      break;
    }
    case 'pinned': result.skippedPinned++; break;
    case 'chainBase': result.skippedChainBase++; break;
    case 'neededBackup': result.skippedNeededBackup++; break;
    case 'legalHold': result.skippedLegalHold++; break;
    case 'immutable': result.skippedImmutable++; break;
    case 'unresolved': result.skippedUnresolved++; break;
    case 'lastRestorable': result.skippedLastRestorable++; break;
    case 'newestComplete': result.skippedNewestComplete++; break;
    case 'failed': result.failed++; break;
  }
}

function retentionGroupKey(deviceId: string | null, configId: string | null): string {
  return `${deviceId}:${configId ?? 'none'}`;
}

type RetentionGroupRow = {
  id: string;
  /** Its expiry had passed when this run started. */
  expired: boolean;
  snapshotId: string;
  deviceId: string;
  configId: string | null;
  storageIdentity: string | null;
  keyLayout: string;
  keyPrefix: string | null;
  backupType: (typeof backupSnapshots.$inferSelect)['backupType'];
  retention: unknown;
  /** The restore gate refuses this snapshot outright. */
  refused: boolean;
  /** Its key layout is one this server can read (`gcRetirableKeyRoot`). */
  readable: boolean;
  /** The selection it is a complete backup of (`completeBackupOf`). */
  completeOf: SnapshotSelection | null;
  /** The ordinary rule would have removed it: it is there only as the newest complete backup (`keptAsNewestCompleteSql`). */
  marked: boolean;
};

type RetentionGroup = {
  /** Newest first. */
  rows: RetentionGroupRow[];
  /** The group's restore point retention keeps whatever else it retires (`retentionKeeperId`), chosen without the marked rows. */
  keeperId: string | null;
  /** The same, or a marked row when nothing else can be restored. */
  restorePointId: string | null;
  /** Each selection's newest complete backup, by snapshot id: itself and every older one (`newestCompleteBySelection`). */
  newestCompleteIds: ReadonlyMap<string, string>;
};

/**
 * For every complete backup of a selection that can be restored: the newest
 * such backup of the same selection, which is itself for the newest one.
 * Retention keeps that one until a newer one exists, however old it is, as long
 * as a policy covers the selection. A partial backup replaces nothing, and
 * neither does a backup of another selection, which is why this is kept in
 * addition to the group's restore point (`retentionKeeperId`).
 *
 * `rows` is newest first.
 */
export function newestCompleteBySelection(
  rows: ReadonlyArray<{ id: string; refused: boolean; readable: boolean; completeOf: SnapshotSelection | null }>,
): Map<string, string> {
  const newest = new Map<string, string>();
  const newestIds = new Map<string, string>();
  for (const row of rows) {
    if (row.refused || !row.readable || !row.completeOf) continue;
    const key = selectionKey(row.completeOf);
    if (!newest.has(key)) newest.set(key, row.id);
    newestIds.set(row.id, newest.get(key)!);
  }
  return newestIds;
}

/**
 * The snapshot of a device and configuration that guarantees it a restore
 * point: the newest one that can still be restored (the restore gate does not
 * refuse it outright, and it is in a key layout this server can read) and
 * whose expiry has not passed. When every such snapshot has expired, the
 * newest of them, which the age pass then keeps.
 *
 * Choosing a live snapshot first means the age pass keeps an expired one only
 * when it is the last restorable snapshot left: with every row restorable,
 * retention retires exactly what it retired before, except that a group whose
 * snapshots have all expired keeps its newest. The keeper is never retired by
 * either pass, and every retirement re-reads it under the candidate's lock.
 *
 * `rows` is newest first.
 */
export function retentionKeeperId(
  rows: ReadonlyArray<{ id: string; refused: boolean; expired: boolean; readable: boolean }>,
): string | null {
  let newestRestorable: string | null = null;
  for (const row of rows) {
    if (row.refused || !row.readable) continue;
    if (!row.expired) return row.id;
    newestRestorable ??= row.id;
  }
  return newestRestorable;
}

/**
 * The rows the version pass nominates, given the group's rows newest first.
 * A row the restore gate does not refuse is kept when it is among the newest
 * `maxVersions` such rows; a refused row (failed its integrity check, or
 * still being checked) takes no slot, and is kept only when it is among the
 * newest `maxVersions` rows, as every row was before. So failed snapshots
 * never push usable ones out, and do not pile up either. With every row
 * restorable this is the rows past the newest `maxVersions`, as before.
 *
 * The caller leaves out the rows the age pass kept as the group's last
 * restorable snapshot, and the marked ones: they take no slot and are not
 * nominated.
 */
export function versionPassCandidates<T extends { refused: boolean }>(
  rows: readonly T[],
  maxVersions: number,
): T[] {
  const candidates: T[] = [];
  let restorableKept = 0;
  rows.forEach((row, index) => {
    if (row.refused) {
      if (index >= maxVersions) candidates.push(row);
    } else if (restorableKept < maxVersions) {
      restorableKept++;
    } else {
      candidates.push(row);
    }
  });
  return candidates;
}

/**
 * Every snapshot row of the org, grouped by device and configuration, newest
 * first, with whether the restore gate refuses each one outright, whether its
 * expiry had passed at `cutoff`, and the group's keeper (`retentionKeeperId`).
 * A snapshot-in-time read: every retirement it nominates is re-verified under
 * the row's own lock. Opens its own system context: call it with none held.
 */
async function loadRetentionGroups(orgId: string, cutoff: Date): Promise<Map<string, RetentionGroup>> {
  return groupRetentionRows(await withSystemDbAccessContext(() => selectRetentionRows(orgId)), cutoff);
}

/** The rows `loadRetentionGroups` groups, read in the caller's DB context. */
function selectRetentionRows(orgId: string, deviceIds?: readonly string[], narrowing?: SQL) {
  return db
    .select({
      id: backupSnapshots.id,
      snapshotId: backupSnapshots.snapshotId,
      timestamp: backupSnapshots.timestamp,
      ...snapshotSelectionColumns(),
      jobId: backupSnapshots.jobId,
      storageIdentity: backupSnapshots.storageIdentity,
      keyLayout: backupSnapshots.keyLayout,
      keyPrefix: backupSnapshots.keyPrefix,
      backupType: backupSnapshots.backupType,
      integrityStatus: backupSnapshots.integrityStatus,
      expiresAt: backupSnapshots.expiresAt,
      coverageKind: backupSnapshots.coverageKind,
      jobStatus: backupJobs.status,
      seedPromotedAt: backupSnapshots.seedPromotedAt,
      seedDroppedAt: backupSnapshots.seedDroppedAt,
      retention: configPolicyBackupSettings.retention,
      marked: keptAsNewestCompleteSql(),
      attestation: attestationJoinColumns(),
    })
    .from(backupSnapshots)
    .innerJoin(backupJobs, eq(backupSnapshots.jobId, backupJobs.id))
    .leftJoin(
      configPolicyBackupSettings,
      eq(backupJobs.featureLinkId, configPolicyBackupSettings.featureLinkId),
    )
    .leftJoin(backupSnapshotAttestations, eq(backupSnapshotAttestations.snapshotDbId, backupSnapshots.id))
    .where(
      deviceIds
        ? and(eq(backupSnapshots.orgId, orgId), inArray(backupSnapshots.deviceId, [...deviceIds]), narrowing)
        : eq(backupSnapshots.orgId, orgId),
    )
    .orderBy(
      backupSnapshots.deviceId,
      backupSnapshots.configId,
      desc(backupSnapshots.timestamp),
      desc(backupSnapshots.id),
    );
}

function usesSeedRetention(row: {
  coverageKind: string | null;
  jobStatus: string;
  seedPromotedAt: Date | null;
  seedDroppedAt: Date | null;
}): boolean {
  return !!row.seedDroppedAt || row.coverageKind === 'seed_checkpoint' || row.jobStatus === 'checkpointed' ||
    (row.coverageKind === 'selection_complete' && !row.seedPromotedAt);
}

function groupRetentionRows(
  rows: Awaited<ReturnType<typeof selectRetentionRows>>,
  cutoff: Date,
): Map<string, RetentionGroup> {
  const groups = new Map<string, RetentionGroup>();
  for (const row of rows) {
    if (usesSeedRetention(row)) continue;
    const refused = restoreGateRefusesSnapshot(evaluateRestoreIntegrity(row, joinedAttestation(row.attestation)));
    const groupKey = retentionGroupKey(row.deviceId, row.configId);
    let group = groups.get(groupKey);
    if (!group) {
      group = { rows: [], keeperId: null, restorePointId: null, newestCompleteIds: new Map() };
      groups.set(groupKey, group);
    }
    group.rows.push({
      id: row.id,
      expired: row.expiresAt != null && row.expiresAt < cutoff,
      snapshotId: row.snapshotId,
      deviceId: row.deviceId,
      configId: row.configId,
      storageIdentity: row.storageIdentity,
      keyLayout: row.keyLayout,
      keyPrefix: row.keyPrefix,
      backupType: row.backupType,
      retention: row.retention,
      refused,
      // A row this server cannot read is never retired, and is never the
      // restore point kept for the group either.
      readable: gcRetirableKeyRoot(row) !== null,
      completeOf: completeBackupOf(row),
      marked: row.marked,
    });
  }
  for (const group of groups.values()) {
    group.keeperId = retentionKeeperId(group.rows.filter((row) => !row.marked));
    group.restorePointId = group.keeperId ?? retentionKeeperId(group.rows);
    group.newestCompleteIds = newestCompleteBySelection(group.rows);
  }
  return groups;
}

/** The kept restore point of every group. */
const keepersOf = (groups: Map<string, RetentionGroup>) =>
  new Set([...groups.values()].flatMap(({ keeperId }) => keeperId ?? []));

/**
 * Snapshots of the given devices that retention keeps past their expiry,
 * because each is
 *   restorePointIds  its device and configuration's last restore point (the
 *                    keeper of a group whose restorable snapshots have all
 *                    expired);
 *   completeIds      not that, but the newest complete backup of a selection
 *                    that a policy covers.
 * Read in the caller's DB context, so under the caller's row-level security.
 *
 * A live snapshot is not reported, even where retention keeps it past
 * `maxVersions` because newer expired rows it cannot retire yet (immutable,
 * pinned) take the version slots, or as the newest complete backup behind
 * partial ones: whether that happens depends on pins read under each row's lock
 * during the run, which this read does not repeat.
 */
export type ListedRetentionSnapshot = {
  id: string;
  deviceId: string | null;
  configId: string | null;
  timestamp: Date;
  expiresAt: Date | null;
};

/**
 * Expired groups read per statement by `snapshotsKeptPastExpiry`: each costs
 * about five bind parameters plus its device id, far below the 65,535 a
 * statement may carry.
 */
const KEPT_PAST_EXPIRY_GROUPS_PER_READ = 1_000;

export async function snapshotsKeptPastExpiry(
  orgId: string,
  deviceIds: readonly string[],
  /**
   * The snapshot rows the caller lists. Given, only these are reported, and
   * only the rows that can decide whether one of them is kept are read (see
   * keptPastExpiryNarrowing); without it every snapshot of the
   * devices is read.
   */
  listed?: readonly ListedRetentionSnapshot[],
): Promise<{ restorePointIds: Set<string>; completeIds: Set<string> }> {
  const kept = { restorePointIds: new Set<string>(), completeIds: new Set<string>() };
  if (deviceIds.length === 0) return kept;
  const now = new Date();
  const complete: Array<SnapshotSelection & { id: string }> = [];
  const addKeepers = (groups: Map<string, RetentionGroup>, listedIds: Set<string> | null) => {
    for (const group of groups.values()) {
      for (const row of group.rows) {
        if (!row.expired || (listedIds && !listedIds.has(row.id))) continue;
        if (row.id === group.restorePointId) kept.restorePointIds.add(row.id);
        else if (row.completeOf && group.newestCompleteIds.get(row.id) === row.id) complete.push({ ...row.completeOf, id: row.id });
      }
    }
  };
  // One read of the policies for all of them.
  const withComplete = async () => {
    for (const { id } of await stillCovered(complete)) kept.completeIds.add(id);
    return kept;
  };
  if (!listed) {
    addKeepers(groupRetentionRows(await selectRetentionRows(orgId, deviceIds), now), null);
    return withComplete();
  }
  const listedIds = new Set(listed.map((row) => row.id));
  const devices = new Set(deviceIds);
  const expiredGroups = [...oldestExpiredListedByGroup(listed, now).values()]
    .filter((group) => devices.has(group.deviceId));
  // One statement per chunk of groups, naming only the chunk's devices, so a
  // listing with very many expired groups stays within the database's bind
  // parameter limit. Groups are disjoint, so the chunks' keepers are their union.
  // In sequence: the caller may hold one connection (a savepoint).
  for (let start = 0; start < expiredGroups.length; start += KEPT_PAST_EXPIRY_GROUPS_PER_READ) {
    const chunk = expiredGroups.slice(start, start + KEPT_PAST_EXPIRY_GROUPS_PER_READ);
    const chunkDeviceIds = [...new Set(chunk.map((group) => group.deviceId))];
    const groups = groupRetentionRows(await selectRetentionRows(orgId, chunkDeviceIds, keptPastExpiryNarrowing(chunk, now)), now);
    // Only marked rows can be restored among those read: the group's restore
    // point may be an older expired row, so these groups are read whole.
    const whole = chunk.map((group) => ({ ...group, timestamp: new Date(0) })).filter(({ deviceId, configId }) => {
      const group = groups.get(retentionGroupKey(deviceId, configId));
      return group && group.restorePointId !== group.keeperId;
    });
    if (whole.length > 0) {
      const wholeDeviceIds = [...new Set(whole.map((group) => group.deviceId))];
      for (const [key, group] of groupRetentionRows(await selectRetentionRows(orgId, wholeDeviceIds, keptPastExpiryNarrowing(whole, now)), now)) {
        groups.set(key, group);
      }
    }
    addKeepers(groups, listedIds);
  }
  return withComplete();
}

type ExpiredListedGroup = { deviceId: string; configId: string | null; timestamp: Date };

/** Per (device, configuration) group, its oldest listed snapshot that has expired. */
function oldestExpiredListedByGroup(listed: readonly ListedRetentionSnapshot[], now: Date): Map<string, ExpiredListedGroup> {
  const oldestByGroup = new Map<string, ExpiredListedGroup>();
  for (const row of listed) {
    if (!row.deviceId || !row.expiresAt || !(row.expiresAt < now)) continue;
    const key = retentionGroupKey(row.deviceId, row.configId);
    const seen = oldestByGroup.get(key);
    if (!seen || row.timestamp < seen.timestamp) {
      oldestByGroup.set(key, { deviceId: row.deviceId, configId: row.configId, timestamp: row.timestamp });
    }
  }
  return oldestByGroup;
}

/**
 * The rows that decide whether a listed snapshot of these expired groups is
 * kept past its expiry. A group's keeper is its newest restorable row that has
 * not expired, else its newest restorable row (retentionKeeperId). So for the
 * groups of the expired listed snapshots, the rows needed are those not
 * expired (any age) and those at or after the group's oldest expired listed
 * snapshot; older expired rows cannot change the answer for any of them. (A
 * marked row is the exception, see the caller.)
 *
 * That also decides the newest complete backup of a selection: all its backups
 * are in the group, and only one at or after the listed snapshot can replace it.
 */
function keptPastExpiryNarrowing(groups: readonly ExpiredListedGroup[], now: Date): SQL | undefined {
  return or(...groups.map((group) => and(
    eq(backupSnapshots.deviceId, group.deviceId),
    group.configId === null ? isNull(backupSnapshots.configId) : eq(backupSnapshots.configId, group.configId),
    or(
      isNull(backupSnapshots.expiresAt),
      gte(backupSnapshots.expiresAt, now),
      gte(backupSnapshots.timestamp, group.timestamp),
    ),
  )));
}

/**
 * The key root a snapshot row is retired under, or null when the row may not
 * be retired: its layout is one storage GC cannot sweep, or its recorded root
 * is unreadable (#7081, I5). Such a row is kept and counted, never retired
 * with a guessed root.
 */
function gcRetirableKeyRoot(row: { keyLayout: unknown; keyPrefix?: unknown }): SnapshotKeyRoot | null {
  if (!isGcSupportedKeyLayout(row.keyLayout)) return null;
  return snapshotKeyRootOf({ keyLayout: row.keyLayout, keyPrefix: row.keyPrefix });
}

const isNewestComplete = (group: RetentionGroup, row: RetentionGroupRow) => group.newestCompleteIds.get(row.id) === row.id;

export async function cleanupExpiredSnapshots(
  orgId: string
): Promise<RetentionCleanupResult> {
  // D18 §3.7 review fix: the whole per-row-commit contract this function
  // exists to provide depends on being called with NO ambient DB context
  // already held (jobs/backupWorker.ts:1069-1084's comment is the only
  // other guard). If a future caller wraps this in `withSystemDbAccessContext`
  // (or any `withDbAccessContext`), every "per-row transaction" below
  // silently collapses into savepoints inside that ONE ambient transaction —
  // exactly the D17 resurrection bug this wave fixes. Assert it explicitly
  // rather than relying on a comment nobody re-reads.
  assertOutsideHeldDbContext('cleanupExpiredSnapshots');
  const result: RetentionCleanupResult = {
    deleted: 0,
    skippedLegalHold: 0,
    skippedImmutable: 0,
    skippedPinned: 0,
    skippedUnresolved: 0,
    skippedChainBase: 0,
    skippedNeededBackup: 0,
    prunedByMaxVersions: 0,
    failed: 0,
    skippedUnsupportedLayout: 0,
    skippedLastRestorable: 0,
    skippedNewestComplete: 0,
  };

  // One cutoff for the whole run: the expiry read and the keeper choice must
  // agree on which rows have expired.
  const cutoff = new Date();

  // D18 section 3.7: this read runs with no ambient context
  // (cleanupExpiredSnapshots is no longer called from inside one) -- a
  // snapshot-in-time read is fine here since every candidate is
  // independently re-verified (legal hold, immutability, storage identity,
  // every pin) with FOR UPDATE inside its own per-row commit below.
  // Seed checkpoints have no expiry. Enumerate them here so release uses
  // the same locked retirement, hold and pin checks as ordinary expiry.
  const expired = await withSystemDbAccessContext(() =>
    db
      .select({
        id: backupSnapshots.id,
        snapshotId: backupSnapshots.snapshotId,
        deviceId: backupSnapshots.deviceId,
        configId: backupSnapshots.configId,
        storageIdentity: backupSnapshots.storageIdentity,
        keyLayout: backupSnapshots.keyLayout,
        keyPrefix: backupSnapshots.keyPrefix,
        backupType: backupSnapshots.backupType,
      })
      .from(backupSnapshots)
      .innerJoin(backupJobs, eq(backupSnapshots.jobId, backupJobs.id))
      .where(
        and(
          eq(backupSnapshots.orgId, orgId),
          or(
            and(lt(backupSnapshots.expiresAt, cutoff), not(keptAsNewestCompleteSql())),
            eq(backupSnapshots.coverageKind, 'seed_checkpoint'),
            and(eq(backupSnapshots.coverageKind, 'selection_complete'),
              isNotNull(backupSnapshots.seedSeriesId), isNull(backupSnapshots.seedPromotedAt)),
            eq(backupJobs.status, 'checkpointed'),
            isNotNull(backupSnapshots.seedDroppedAt),
          )
        )
      )
      // Per device (ReadMssqlBackups), oldest first: a SQL Server log backup
      // goes before the differential that takes over from it, which is then
      // kept in the place of all those logs.
      .orderBy(
        backupSnapshots.seedSeriesId, backupSnapshots.seedOrdinal, backupSnapshots.deviceId, backupSnapshots.timestamp, backupSnapshots.id,
      )
  );

  // Read only when something has expired: each group's keeper.
  const expiryGroups = expired.length > 0 ? await loadRetentionGroups(orgId, cutoff) : new Map<string, RetentionGroup>();
  const mssqlBackups = new ReadMssqlBackups(keepersOf(expiryGroups));
  // Rows the age pass kept only as their group's last restorable snapshot, or
  // only for another SQL Server backup: the version pass gives them no slot
  // and does not nominate them, so they never push out a row the version pass
  // would otherwise keep.
  const keptPastExpiry = new Set<string>();
  // Marked in this pass and counted, so not counted again with the marked rows.
  const keptComplete = new Set<string>();
  for (const snap of expired) {
    const keyRoot = gcRetirableKeyRoot(snap);
    if (!keyRoot) {
      result.skippedUnsupportedLayout++;
      continue;
    }
    const group = expiryGroups.get(retentionGroupKey(snap.deviceId, snap.configId));
    const keeperId = group?.keeperId ?? null;
    if (keeperId === snap.id) {
      result.skippedLastRestorable++;
      keptPastExpiry.add(snap.id);
      continue;
    }
    if (mssqlBackups.keeps(snap.id)) {
      result.skippedNeededBackup++;
      keptPastExpiry.add(snap.id);
      continue;
    }
    const outcome = await tryDeleteSnapshotRow({
      id: snap.id,
      snapshotId: snap.snapshotId,
      orgId,
      configId: snap.configId,
      deviceId: snap.deviceId,
      storageIdentity: snap.storageIdentity,
      backupType: snap.backupType,
      reason: 'expired',
      cutoff,
      keyRoot,
      keeperId,
      newestCompleteId: group?.newestCompleteIds.get(snap.id) ?? null,
      mssqlBackups,
    });
    if (outcome === 'lastRestorable' || outcome === 'neededBackup') keptPastExpiry.add(snap.id);
    if (outcome === 'newestComplete') keptComplete.add(snap.id);
    applyDeleteOutcome(result, outcome);
  }

  // Read after the expiry pass, so rows it retired no longer take a version
  // slot.
  const versionGroups = await loadRetentionGroups(orgId, cutoff);
  const beyondCount = [...versionGroups.values()].flatMap((group) => {
    const groupRows = group.rows.filter((row) => !row.marked && !keptPastExpiry.has(row.id));
    const retention = groupRows[0]?.retention as Record<string, unknown> | null | undefined;
    const maxVersions = typeof retention?.maxVersions === 'number' ? retention.maxVersions : null;
    if (!maxVersions || maxVersions < 1 || groupRows.length <= maxVersions) return [];
    // Oldest first, for the reason given at the expiry read.
    return versionPassCandidates(groupRows, maxVersions).reverse().map((row) => ({ group, row }));
  });
  // What these SQL Server backups need of each other does not count.
  const leavingMssql = new ReadMssqlBackups(keepersOf(versionGroups), new Set(beyondCount.map(({ row }) => row.id)));

  const retire = async (group: RetentionGroup, snap: RetentionGroupRow, reason: 'expired' | 'max_versions', keeperId: string | null) => {
    const keyRoot = gcRetirableKeyRoot(snap);
    if (!keyRoot) {
      result.skippedUnsupportedLayout++;
      return;
    }
    if (leavingMssql.keeps(snap.id)) {
      result.skippedNeededBackup++;
      return;
    }
    const outcome = await tryDeleteSnapshotRow({
      id: snap.id,
      snapshotId: snap.snapshotId,
      orgId,
      configId: snap.configId,
      deviceId: snap.deviceId,
      storageIdentity: snap.storageIdentity,
      backupType: snap.backupType,
      reason,
      cutoff,
      keyRoot,
      keeperId,
      newestCompleteId: group.newestCompleteIds.get(snap.id) ?? null,
      mssqlBackups: leavingMssql,
    });
    if (outcome === 'deleted' && reason === 'max_versions') result.prunedByMaxVersions++;
    applyDeleteOutcome(result, outcome);
  };

  for (const { group, row } of beyondCount) await retire(group, row, 'max_versions', group.keeperId);

  // The marked rows: the ordinary rule is done with them. They go once a newer
  // complete backup has taken their place or no policy covers them. What stays
  // is decided in one read; a row that may go gets the full check under its lock.
  const marked = [...versionGroups.values()].flatMap((group) => group.rows.filter((row) => row.marked).map((row) => ({ group, row })));
  const newest = marked.flatMap(({ group, row }) => (row.completeOf && isNewestComplete(group, row) ? [{ ...row.completeOf, id: row.id }] : []));
  const stay = new Set(newest.length === 0 ? [] : (await withSystemDbAccessContext(() => stillCovered(newest))).map((row) => row.id));
  for (const { group, row } of marked) {
    if (keptComplete.has(row.id)) continue;
    if (stay.has(row.id)) result.skippedNewestComplete++;
    else await retire(group, row, row.expired ? 'expired' : 'max_versions', group.restorePointId);
  }

  if (
    result.deleted > 0 || result.skippedLegalHold > 0 || result.skippedImmutable > 0 ||
    result.skippedPinned > 0 || result.skippedUnresolved > 0 || result.skippedChainBase > 0 || result.skippedNeededBackup > 0 ||
    result.prunedByMaxVersions > 0 || result.failed > 0 || result.skippedUnsupportedLayout > 0 ||
    result.skippedLastRestorable > 0 || result.skippedNewestComplete > 0 || result.seedRetained
  ) {
    console.log(
      `[BackupRetention] Org ${orgId}: deleted ${result.deleted}, ` +
      `skipped ${result.skippedLegalHold} (legal hold), ${result.skippedImmutable} (immutable), ` +
      `${result.skippedPinned} (pinned), ${result.skippedUnresolved} (unresolved identity), ` +
      `${result.skippedChainBase} (active chain base), ` +
      `${result.skippedNeededBackup} (needed by another SQL Server backup), ` +
      `${result.skippedLastRestorable} (kept restore point), ` +
      `${result.skippedNewestComplete} (newest complete backup), ` +
      `pruned ${result.prunedByMaxVersions} by maxVersions` +
      (result.seedRetained ? `, retained checkpoints ${JSON.stringify(result.seedRetained)}` : '') +
      (result.skippedUnsupportedLayout > 0
        ? `, kept ${result.skippedUnsupportedLayout} written in a key layout this server cannot read`
        : '') +
      (result.failed > 0 ? `, FAILED ${result.failed} delete(s) (see prior per-row errors -- will retry next run)` : '')
    );
  }

  // D17 summary: surfaced once per org run (not per row, which console.error
  // in tryDeleteSnapshotRow already covers) so a run with failures is visible
  // in Sentry beyond stdout, mirroring sweepUnreferencedBackupObjects's
  // wedge-message convention below.
  if (result.failed > 0) {
    const summary =
      `[BackupRetention] Org ${orgId}: ${result.failed} snapshot row delete(s) failed this run -- ` +
      'see prior per-row error logs for the specific snapshot id(s) and PG error; will retry next run.';
    console.error(summary);
    captureException(new Error(summary));
  }

  return result;
}

/**
 * Applies GFS-based expiration dates to a snapshot based on its tags and the
 * GFS retention config. Called after GFS tags have been applied.
 *
 * The highest-tier tag determines the longest retention:
 *   yearly > monthly > weekly > daily
 */
export function computeExpiresAt(
  completedAt: Date,
  tags: GfsTags,
  gfsConfig: GfsConfig | null | undefined
): Date | null {
  if (!gfsConfig) return null;

  let maxDays = 0;

  if (tags.daily && gfsConfig.daily) {
    maxDays = Math.max(maxDays, gfsConfig.daily);
  }
  if (tags.weekly && gfsConfig.weekly) {
    maxDays = Math.max(maxDays, gfsConfig.weekly * 7);
  }
  if (tags.monthly && gfsConfig.monthly) {
    maxDays = Math.max(maxDays, gfsConfig.monthly * 30);
  }
  if (tags.yearly && gfsConfig.yearly) {
    maxDays = Math.max(maxDays, gfsConfig.yearly * 365);
  }

  // #5400: retentionDays is a FLOOR, not a fallback used only when no GFS
  // tier matched. A shorter matching GFS tier (e.g. keepDaily: 7) must never
  // shorten the configured retentionDays (e.g. 14) -- take the maximum of
  // the two windows. Decision (2026-09-22): GFS may keep a snapshot LONGER
  // than retentionDays, never shorter.
  if (gfsConfig.retentionDays) {
    maxDays = Math.max(maxDays, gfsConfig.retentionDays);
  }

  if (maxDays === 0) return null;

  const expires = new Date(completedAt);
  expires.setUTCDate(expires.getUTCDate() + maxDays);
  return expires;
}

// ── Mark-and-sweep GC for unreferenced backup objects ────────────────────────
//
// Incremental snapshots reference objects living under OLDER snapshots'
// prefixes (see design doc's "reference mechanism" and deleteSnapshotRow's
// comment above), so object-storage cleanup can no longer be "delete this
// snapshot's whole prefix when its row expires" — that would delete objects
// a still-retained, newer sibling snapshot's manifest points at. This phase
// runs AFTER row-level retention (cleanupExpiredSnapshots) has already
// deleted expired backup_snapshots rows (writing a durable
// backup_snapshot_retirements tombstone as it goes), and is the ONLY code
// path that deletes backup objects.
//
// D18 W02 (#5451, spec v3 docs/superpowers/specs/backup/2026-09-09-backup-gc-reclamation-design.md):
//
//   Identity: sweeps run per STORAGE IDENTITY (provider + endpoint + bucket),
//             not per backupConfigs row — see normalizeStorageIdentity.
//   Root set: every backup_snapshots row whose storage_identity matches this
//             identity (ANY backupType — the manifest layout
//             (snapshots/<id>/manifest.json (+ system-state/ for D15)) is
//             shared by every mode, so scoping is by identity, not type), PLUS
//             every backup_snapshots row with storage_identity IS NULL whose
//             config_id maps here AND whose manifest is found in THIS run's
//             fresh listing ("resolved") — self-healed by row id at that
//             point. A NULL row that never resolves contributes no root (its
//             object isn't in this bucket to protect) but still counts
//             toward the deferral gate below, since GC cannot yet rule out
//             that a later run's listing will resolve it.
//   Retired:  a snapshot with a backup_snapshot_retirements row (sweptAt IS
//             NULL) for this identity is NEVER a root regardless of age, and
//             is reclaimed via the two-phase (non-manifest, then manifest)
//             rule below.
//   Unrecorded: a listed manifest-bearing prefix that this database does not
//             know is a finished backup, not garbage. The database can be the
//             one that is behind: restored from an older dump, new beside an
//             existing bucket, or holding the rows under the address the
//             storage had before its configuration was edited. It is a root
//             and is kept whole, whatever its age, and the run reports it.
//   Ended:    such a prefix is reclaimed, past ORPHAN_WINDOW and like a
//             retired one, only when a record says it is over
//             (loadEndedSnapshotIds): this server gave its id up and issued
//             the upload of its manifest itself, or this destination retired
//             it under the address it had before.
//   Fenced:   a snapshot id or recovery-media key recorded by an org erasure
//             (backup_erasure_targets, services/backupErasureFence.ts) is
//             foreign-owned on EVERY identity, forever: never a group of any
//             org's sweep, never an orphan. Its manifests are still marked
//             (markErasureFencedSnapshots) so objects it references under
//             other prefixes stay live (resolved once per identity and
//             stored in backup_erasure_fence_refs). Fences are read after the
//             unit's ownership state and re-read before every delete call.
//             Exception: an id fenced by an org's OWN erasure (one that
//             aborted after capture) stays that org's own while it still
//             holds a live row for it. While any fenced manifest on an
//             identity is unreadable, the identity is deferred.
//   Deferred: while ANY unresolved (manifest not found in this run's listing)
//             NULL-identity row exists for this identity, OR any device with
//             a recent/in-flight backup_jobs row on this identity runs a
//             helper below BACKUP_SERVER_BASE_MIN_HELPER_VERSION, retired/
//             orphan reclamation is suppressed for the WHOLE identity this
//             run — it runs EXACTLY today's (pre-D18) algorithm instead
//             (every listed manifest is a root; only the pre-existing 48h
//             loose-object grace and 9-day manifest-less-prefix rules apply).
//   Sweep:    per snapshot-ID prefix found in the listing:
//               - rooted, manifest-bearing: per-object 48h grace
//                 (BACKUP_GC_GRACE_MS) for loose (non-live) objects.
//               - manifest-less (partial/resumable run): protected at PREFIX
//                 granularity until the newest object clears
//                 BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS (9 days default).
//               - unrecorded, manifest-bearing: nothing is deleted.
//               - retired or old and ended, manifest-bearing: two-phase —
//                 non-manifest objects first, then the manifest ONLY once no
//                 deletable non-manifest key remains (none failed, none
//                 capped, none skip-set-excluded).
//   Null config_id: a backup_snapshots row with no config_id can't be
//             attributed to any storage identity — blocks the ENTIRE run,
//             fail-closed (unchanged from pre-D18).
//   Identity normalization / collision detection: unchanged from pre-D18 —
//             see normalizeStorageIdentity and detectSuspiciousStorageIdentityCollisions.
//   Transaction boundaries (spec §3.7): every DB read/write here runs inside
//             its own SHORT withSystemDbAccessContext call; every storage
//             call (list/fetch/delete) runs at depth 0 — assertOutsideHeldDbContext
//             is the runtime tripwire for this invariant.

const BACKUP_GC_GRACE_MS_DEFAULT = 48 * 60 * 60 * 1000;
// Lowest grace production will accept from the env knob. The grace is a
// production safety margin (protects an in-flight upload whose manifest
// isn't published yet) and must never be lowered on a real deployment; the
// knob exists so a lab can prove reclamation in seconds.
const BACKUP_GC_GRACE_MS_PRODUCTION_FLOOR = 60 * 60 * 1000;

/** Resolved fresh on every GC run — see resolveMsKnob for the override/floor/warn contract. */
export function resolveBackupGcGraceMs(): number {
  return resolveMsKnob('BACKUP_GC_GRACE_MS', BACKUP_GC_GRACE_MS_DEFAULT, BACKUP_GC_GRACE_MS_PRODUCTION_FLOOR);
}

// Must stay STRICTLY LARGER than agent/internal/backup/journal.go's
// journalMaxAge (7 days) — apps/api/src/services/backupAgentContract.test.ts
// greps THIS FILE's source text for this exact literal. Do not move it,
// rename it, or change its RHS expression without updating that contract test.
const BACKUP_GC_AGENT_JOURNAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // must equal the agent's journalMaxAge
const BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS_DEFAULT =
  BACKUP_GC_AGENT_JOURNAL_MAX_AGE_MS + BACKUP_GC_GRACE_MS_DEFAULT; // 9 days
// Floor is journalMaxAge + 1ms (not a round number): the invariant is STRICT
// inequality against journalMaxAge, not "at least 7 days" — an override of
// exactly 7 days would race a resume opened just inside day 7.
const BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS_PRODUCTION_FLOOR = BACKUP_GC_AGENT_JOURNAL_MAX_AGE_MS + 1;

/** Resolved fresh on every GC run. Replaces the old module-load export. */
export function resolveBackupManifestlessPrefixMaxAgeMs(): number {
  return resolveMsKnob(
    'BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS',
    BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS_DEFAULT,
    BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS_PRODUCTION_FLOOR,
  );
}

// Providers this GC path knows how to list-with-last-modified and delete for.
export const BACKUP_GC_SUPPORTED_PROVIDERS = new Set(['s3', 'local']);

// The unit of GC work is a storage identity (possibly several backupConfigs
// rows sharing one bucket), not a single "destination" row.
//   skippedIdentities — every identity NOT swept this run, for ANY reason.
//   blockedIdentities — the SUBSET of skippedIdentities whose sweep failed
//     fail-closed after it started: an unfetchable/unparseable manifest, a
//     failed root listing, a failed per-snapshot re-list (#6834; the sweep
//     stops at that snapshot), or any other sweep error — the signal that a
//     genuine, non-self-healing storage leak may be accumulating.
//   retiredSwept — retirement rows CONFIRMED fully gone from a fresh listing
//     this run (durable, via swept_at — see the two-pass rule below).
//   orphansSwept — ended backups without a retirement on this identity (see
//     "Ended" above). Best-effort per-run metric.
//   unrecordedKept — finished backups in storage that this database does not
//     know, kept whole. Each counted once per storage and key root. Null when
//     the run did not get to look at every storage.
//   deferredIdentities — units with restricted reclamation (legacy helper,
//     alias, fence, unresolved NULL identity) or skipped for a v4 read budget.
//   unreachableIdentities — storage_identity values with rows but no current
//     config producing that identity (visibility only; see logUnreachableStorageIdentities).
export type BackupGcResult = {
  deleted: number;
  skippedIdentities: number;
  blockedIdentities: number;
  retiredSwept: number;
  orphansSwept: number;
  unrecordedKept: number | null;
  deferredIdentities: number;
  unreachableIdentities: number;
  // #12061: set when a time budget or deletion cap stops the run. Pass it back as
  // `BackupGcRunOptions.resumeCursor` and the next run starts there.
  resumeCursor?: string;
};

export type BackupGcRunOptions = {
  // Attempts include failed deletes, so the deleted count cannot tell the worker this.
  // Also signals work left by the per-folder limit or an interrupted sweep.
  onCapReached?: (cap: number) => void;
  // #12061: wall-clock deadline (epoch ms). Checked between storage
  // identities and during v4 reads. Always start the first identity and
  // allow single-object reads to finish even if they overrun the deadline.
  deadlineMs?: number;
  // A `resumeCursor` from an earlier run. The sweep starts at that identity
  // and wraps around to the ones before it, so a run that keeps stopping early
  // does not keep starving the identities after the first few. A cursor that
  // matches no current identity starts from the first one.
  resumeCursor?: string | null;
};

/**
 * Opaque, stable cursor for one storage group (#12061). Hashed so the storage
 * identity (bucket, endpoint, path) is not copied into Redis.
 */
export function backupGcResumeCursorFor(groupKey: string): string {
  return createHash('sha256').update(groupKey).digest('hex').slice(0, 32);
}

// D15 bare-metal-recovery contract (Option A): a system_image snapshot
// publishes a SEPARATE manifest under system-state/manifest.json, describing
// artifacts under system-state/<artifact.path> — never inside the ordinary
// manifest's `files[]`. Mirrors agent/internal/backup/systemstate/types.go's
// SystemStateManifest/Artifact shape (only the field GC needs: path).
type BackupGcSystemStateManifest = { artifacts?: Array<{ path?: unknown }> };

function parseBackupGcSystemStateManifest(raw: string): BackupGcSystemStateManifest {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('system state manifest is not a JSON object');
  }
  const artifacts = (parsed as { artifacts?: unknown }).artifacts;
  if (artifacts !== undefined && !Array.isArray(artifacts)) {
    throw new Error('system state manifest.artifacts is not an array');
  }
  return parsed as BackupGcSystemStateManifest;
}

/**
 * Resolves the per-run deletion cap from env on every call (not once at
 * module load) so it stays test-overridable without module-reset gymnastics.
 * 0 means unlimited; negative/NaN falls back to the default rather than
 * silently disabling the sweep. Unset OR blank/whitespace treated identically
 * as "use the default" — `Number('')` is 0 in JS, which would otherwise
 * silently mean "unlimited" for an accidentally-empty env var.
 */
export function resolveBackupGcMaxDeletesPerRun(): number {
  const envValue = process.env.BACKUP_GC_MAX_DELETES_PER_RUN;
  const trimmed = envValue?.trim();
  if (!trimmed) return 2000;
  const raw = Number(trimmed);
  if (Number.isFinite(raw) && raw > 0) return raw;
  if (raw === 0) return Number.MAX_SAFE_INTEGER;
  return 2000;
}

// ── Storage identity grouping ────────────────────────────────────────────────

type BackupGcDestination = { id: string; orgId: string; provider: string; providerConfig: unknown };

/**
 * One unit of GC work: a physical storage identity (`key`) AS OWNED BY ONE
 * ORG (`orgId`). Two orgs whose configs resolve to the SAME physical bucket
 * (a real possibility -- config create validates shape only, see
 * each get their OWN entry here, built only from THAT
 * org's own `backupConfigs` rows. This is what stops one tenant's job/config
 * state from deferring or blocking another tenant's sweep (`configIds`,
 * `identityHasLegacyHelper`'s device set, and `loadIdentityGcState`'s
 * root/retirement queries are all scoped to this `orgId`) -- and,
 * separately, `sweepStorageIdentity`'s `foreignOwnedSnapshotIds` argument is
 * what stops this org's sweep from ever treating an object it can attribute
 * to a DIFFERENT org as its own to reclaim, since the two entries still
 * share one physical bucket listing.
 */
export type BackupGcStorageIdentity = {
  key: string;
  orgId: string;
  provider: string;
  // Representative providerConfig used for actual provider calls (list/fetch/
  // delete) — arbitrary choice among the configs sharing this identity FOR
  // THIS ORG, since by construction they resolve to the same physical
  // bucket; may still carry different (but presumably equally valid)
  // credentials or a cosmetic prefix.
  providerConfig: unknown;
  configIds: string[];
};

/** Composite map key -- physical identity AND owning org. Never parsed back apart; only used for Map lookup/iteration. */
function identityOrgMapKey(identityKey: string, orgId: string): string {
  return `${identityKey}\u0000${orgId}`;
}

/**
 * The API and worker read a `local` destination only from its own
 * <BACKUP_LOCAL_ROOT>/<org id>/<config id> directory
 * (services/apiLocalBackupStorage.ts), so two local destinations with the
 * same stored path are still two directories. Each local configuration is
 * therefore its own GC unit and its own listing; S3 identities stay grouped
 * per (bucket, org) as before.
 */
export function isPerConfigurationStorage(provider: string): boolean {
  return provider === 'local';
}

function groupBackupConfigsByStorageIdentity(
  configs: BackupGcDestination[],
): Map<string, BackupGcStorageIdentity> {
  const identities = new Map<string, BackupGcStorageIdentity>();
  for (const config of configs) {
    const key = normalizeStorageIdentity(config.provider, asRecord(config.providerConfig));
    const mapKey = isPerConfigurationStorage(config.provider)
      ? `${identityOrgMapKey(key, config.orgId)}\u0000${config.id}`
      : identityOrgMapKey(key, config.orgId);
    const existing = identities.get(mapKey);
    if (existing) {
      existing.configIds.push(config.id);
      continue;
    }
    identities.set(mapKey, {
      key,
      orgId: config.orgId,
      provider: config.provider,
      providerConfig: config.providerConfig,
      configIds: [config.id],
    });
  }
  return identities;
}

/**
 * Coarse signature for alias detection — deliberately CRUDER than
 * normalizeStorageIdentity, to catch a physical-location alias it doesn't
 * yet know to collapse. Parses the ALREADY-NORMALIZED identity key string
 * (not raw providerConfig), so the SAME function works both for a live
 * identity object (built from a current backupConfigs row) and for a bare,
 * STALE identity string pulled from `backup_snapshots.storage_identity` that
 * no longer has any config behind it at all (review round 1 finding: an
 * edited-away config's old identity is exactly the case
 * detectSuspiciousStorageIdentityCollisions could never see, since it only
 * ever iterated CURRENT configs).
 *
 * s3: bucket lowercased, endpoint reduced to host-only (port dropped) — a
 * cruder collapse than normalizeStorageIdentity's own (virtual-hosted vs
 * path-style, an IP vs its hostname, or a non-default port some
 * self-hosted/MinIO deployments ignore).
 * local: the identity string itself. A local destination is read only from
 * its own <BACKUP_LOCAL_ROOT>/<org>/<config> directory and the sweep handles
 * it per configuration, so its stored path (the agent's path on the device)
 * is never resolved on the server. Destinations whose directories are
 * mounts of the same storage are told apart by the records that name each
 * listed snapshot id (see loadListedSnapshotClaims), not by path.
 */
type CoarseStorageSignature = { signature: string };

async function coarseStorageSignatureFromKey(key: string): Promise<CoarseStorageSignature> {
  if (key.startsWith('local::')) return { signature: key };
  // Normalized non-local keys are always `${provider}::${endpoint}::${bucket}`
  // (see normalizeStorageIdentity) — endpoint never itself contains `::`, so
  // splitting on the first two occurrences and rejoining the remainder keeps
  // this correct even in the (S3-illegal, but not worth crashing over) event
  // a bucket name were to contain the separator.
  const [provider = '', endpoint = '', ...bucketParts] = key.split('::');
  const bucket = bucketParts.join('::').toLowerCase();
  const hostOnly = endpoint.split(':')[0];
  return { signature: `${provider}::${hostOnly}::${bucket}` };
}

/**
 * Belt-and-braces: even after normalizeStorageIdentity, an unanticipated
 * cosmetic variant could still produce two DIFFERENT identity keys for the
 * SAME physical bucket/directory — among CURRENT configs. Cross-check every
 * identity (S3 AND local, review round 1: local was previously skipped
 * entirely) with the cruder coarseStorageSignatureFromKey comparison and
 * fail-closed (exclude ALL of them) if it collapses two identities
 * normalizeStorageIdentity kept apart. This catches two live configs
 * aliasing each other; it does NOT catch a config that was EDITED AWAY from
 * an identity old rows still carry — see the separate stale-alias check in
 * sweepUnreferencedBackupObjects, which uses this same coarse signature
 * against `logUnreachableStorageIdentities`'s output.
 */
function detectSuspiciousStorageIdentityCollisions(
  identities: Map<string, BackupGcStorageIdentity>,
  coarseByKey: Map<string, CoarseStorageSignature>,
): Set<string> {
  const coarseGroups = new Map<string, Set<string>>();

  for (const identity of identities.values()) {
    const coarseKey = coarseByKey.get(identity.key)?.signature ?? identity.key;
    let identityKeys = coarseGroups.get(coarseKey);
    if (!identityKeys) {
      identityKeys = new Set();
      coarseGroups.set(coarseKey, identityKeys);
    }
    identityKeys.add(identity.key);
  }

  const suspicious = new Set<string>();
  for (const [coarseKey, identityKeys] of coarseGroups) {
    if (identityKeys.size <= 1) continue;
    console.error(
      `[BackupGC] ${identityKeys.size} DIFFERENT normalized storage identities (${[...identityKeys].join(', ')}) ` +
      `all resolve to the same physical location (${coarseKey}) under a cruder comparison — normalizeStorageIdentity ` +
      `likely missed a cosmetic variant. Excluding all of them from this run (fail-closed) to avoid two ` +
      `overlapping sweeps on the same physical bucket/directory.`,
    );
    for (const key of identityKeys) suspicious.add(key);
  }
  return suspicious;
}

// ── Listing summarised by snapshot-ID prefix ──────────────────────────────────
//
// #6834: the sweep never holds a destination's full listing. The root pass
// streams it page by page and folds each key into a per-snapshot SUMMARY —
// just what the mark phase and the per-group decisions need (manifest item,
// newest/oldest mtime, whether any mtime is unknown) — and drops the key.
// Keys are only ever needed for deletion candidates, and those are gathered
// per group by re-listing that one snapshot's prefix at sweep time (see
// sweepStorageIdentity). Memory is O(snapshots) for the summaries plus
// O(min(cap, one group)) for candidates, instead of O(objects in bucket).

export type BackupGcSnapshotSummary = {
  manifestItem: BackupObjectListing | null;
  newestMs: number | null; // over items WITH a known last-modified
  oldestMs: number | null; // over items WITH a known last-modified
  hasUnknownAge: boolean; // any item without a last-modified
  // Root pass only (#6840 review). A "bare" key is `snapshots/<id>` itself —
  // no path after the id. It groups under <id> exactly as it did pre-#6834,
  // but a `snapshots/<id>/`-scoped re-list can never return it, so the root
  // pass keeps it (at most one per group) and relistGroup replays it as a
  // member. `hasPathKeys` records whether the group had anything BELOW
  // `snapshots/<id>/`; a group without any is never re-listed at all (on a
  // local destination `<id>` is then a plain file, and walking it as a
  // directory would fail with ENOTDIR).
  bareItem: BackupObjectListing | null;
  hasPathKeys: boolean;
  // Root pass only (#6843 gap 4). A fixed-size, order-independent digest of
  // every key listed under this group EXCEPT the layout key, plus whether the
  // layout key was listed. sweepRootedLoose compares it with the same digest
  // of the group's live keys to prove "every listed key is live" without
  // holding the keys — see listedKeysProvablyAllLive.
  listedKeys: KeySetFingerprint;
  hasLayoutKey: boolean;
};

function emptySnapshotSummary(): BackupGcSnapshotSummary {
  return {
    manifestItem: null, newestMs: null, oldestMs: null, hasUnknownAge: false, bareItem: null, hasPathKeys: false,
    listedKeys: emptyKeySetFingerprint(), hasLayoutKey: false,
  };
}

// ── #6843 gap 4: skip the rooted re-list when nothing can be deleted ────────
//
// A rooted group's re-list exists only to find keys that are (a) not live and
// (b) older than the grace window. When the root pass listed EXACTLY the
// group's live keys, (a) is empty and the re-list is pure cost: one more LIST
// of every object in every rooted snapshot, on every run.
//
// "Exactly" is checked with a count plus two 32-bit lane sums of a SHA-256
// of each key — a multiset digest, O(1) memory per group, independent of
// listing order. Equal digests are taken as equal sets. That is sound in the
// only direction that matters: a false "equal" (a 2^-64 collision) SKIPS the
// group, so its garbage survives this run; it can never cause a delete. Any
// mismatch — a non-live key, a live key missing from storage, a key listed
// twice — falls back to the re-list, i.e. to exactly the pre-#6843 behaviour.
//
// The layout key (`snapshots/<id>/layout.json`) is marked live for every root
// WITHOUT being fetched, so it is live whether or not it exists. It is left
// out of both digests and checked on its own: listed ⇒ must be in the live
// set; not listed ⇒ nothing to delete either way.

function addKeyToFingerprint(fp: KeySetFingerprint, key: string, runHash: GcRunHasher | null): void {
  addHashToFingerprint(fp, (runHash ?? exactFingerprintHash)(key));
}

function sameKeySetFingerprint(a: KeySetFingerprint, b: KeySetFingerprint): boolean {
  return a.count === b.count && a.lane0 === b.lane0 && a.lane1 === b.lane1;
}

function isLayoutKeyOf(snapshotId: string, key: string): boolean {
  return key === backupLayoutManifestKey(snapshotId);
}

/** Same grouping rule as the root pass, excluding the independently checked layout key. */
function fingerprintGroup(key: string, groups?: ReadonlyMap<string, BackupGcSnapshotSummary>): string | null {
  // Only listed groups can be re-listed. Never retain arbitrary manifest-supplied
  // ids for absent prefixes, but still insert every key into the live set.
  if (!groups) return null;
  const id = snapshotIdOfKey(key);
  return id && groups.has(id) && !isLayoutKeyOf(id, key) ? id : null;
}

/**
 * True only when the root pass proves every key it listed under `snapshotId`
 * is live, so the group has no deletion candidate of any age. False means
 * "not proven" (the caller re-lists), never "has garbage". Exported for a
 * direct test of the layout-key guard, which sweepUnreferencedBackupObjects
 * cannot reach today (every root's layout key is marked live).
 */
export function listedKeysProvablyAllLive(
  snapshotId: string,
  summary: BackupGcSnapshotSummary,
  liveSet: Pick<LiveKeySet, 'has'>,
  liveFingerprints: ReadonlyMap<string, KeySetFingerprint>,
): boolean {
  if (summary.hasLayoutKey && !liveSet.has(backupLayoutManifestKey(snapshotId))) return false;
  const live = liveFingerprints.get(snapshotId) ?? emptyKeySetFingerprint();
  return sameKeySetFingerprint(summary.listedKeys, live);
}

function isManifestPartKey(snapshotId: string, key: string): boolean {
  const prefix = `${bareSnapshotKey(snapshotId)}/manifest-parts/`;
  return key.startsWith(prefix) && /^\d{6}-[a-f0-9]{64}\.bin$/.test(key.slice(prefix.length));
}

function bareSnapshotKey(snapshotId: string): string {
  return `${BACKUP_SNAPSHOT_ROOT_DIR}/${snapshotId}`;
}

/**
 * The snapshot id a listed key is grouped under — the first path segment
 * below `snapshots/` — or null for a key outside that namespace (defense in
 * depth; see iterateS3ObjectsWithLastModified) or with an empty segment.
 */
export function snapshotIdOfKey(key: string): string | null {
  const rootWithSlash = `${BACKUP_SNAPSHOT_ROOT_DIR}/`;
  if (!key.startsWith(rootWithSlash)) return null;
  const rest = key.slice(rootWithSlash.length);
  const slashIdx = rest.indexOf('/');
  const snapshotId = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  return snapshotId || null;
}

function foldIntoSnapshotSummary(summary: BackupGcSnapshotSummary, snapshotId: string, item: BackupObjectListing): void {
  if (item.key === `${BACKUP_SNAPSHOT_ROOT_DIR}/${snapshotId}/${BACKUP_SNAPSHOT_MANIFEST_KEY}`) {
    summary.manifestItem = item;
  }
  if (!item.lastModified) {
    summary.hasUnknownAge = true;
    return;
  }
  const ms = item.lastModified.getTime();
  if (summary.newestMs === null || ms > summary.newestMs) summary.newestMs = ms;
  if (summary.oldestMs === null || ms < summary.oldestMs) summary.oldestMs = ms;
}

/**
 * Map iteration order is first-seen order, i.e. the same group order the
 * pre-#6834 groupListingBySnapshotId produced from the materialised array —
 * which is the order the per-run delete cap is spent across groups.
 */
async function summarizeListingBySnapshotId(
  pages: AsyncIterable<BackupObjectListing[]>,
  runHash: GcRunHasher | null,
  checkTime?: () => void,
): Promise<Map<string, BackupGcSnapshotSummary>> {
  const groups = new Map<string, BackupGcSnapshotSummary>();
  for await (const page of pages) {
    checkTime?.();
    for (const item of page) {
      const snapshotId = snapshotIdOfKey(item.key);
      if (!snapshotId) continue;
      let summary = groups.get(snapshotId);
      if (!summary) {
        summary = emptySnapshotSummary();
        groups.set(snapshotId, summary);
      }
      if (item.key === bareSnapshotKey(snapshotId)) summary.bareItem = item;
      else summary.hasPathKeys = true;
      if (isLayoutKeyOf(snapshotId, item.key)) summary.hasLayoutKey = true;
      else addKeyToFingerprint(summary.listedKeys, item.key, runHash);
      foldIntoSnapshotSummary(summary, snapshotId, item);
    }
  }
  return groups;
}

/**
 * The re-list a group's candidates come from is a SECOND read of the bucket,
 * so it can observe changes made since the root pass (a manifest published
 * or re-written, a partial upload resuming). The mark set and every
 * per-group decision were made from the root pass, so a group whose manifest
 * no longer matches it is skipped this run — never swept on a mixed view.
 */
export function sameManifestState(a: BackupObjectListing | null, b: BackupObjectListing | null): boolean {
  if (a === null || b === null) return a === b;
  return (a.lastModified?.getTime() ?? null) === (b.lastModified?.getTime() ?? null);
}

/** Pre-#6834 manifest-less rule: every object known-aged and the newest past the window. */
function manifestlessPrefixExpired(summary: BackupGcSnapshotSummary, manifestlessThreshold: number): boolean {
  return !summary.hasUnknownAge && summary.newestMs !== null && summary.newestMs <= manifestlessThreshold;
}

/** Thrown only by a per-group re-list, so the sweep can stop cleanly (see sweepStorageIdentity). */
class BackupGcGroupRelistError extends Error {
  constructor(readonly snapshotId: string, cause: unknown) {
    super(`re-list of snapshot prefix ${snapshotId} failed`, { cause });
    this.name = 'BackupGcGroupRelistError';
  }
}

/**
 * The listed manifest-bearing prefixes that are roots without a
 * backup_snapshots row or a retirement of this unit. A manifest is written
 * last, so each is a finished backup. It is a root for as long as no record
 * says that it is over (`endedSnapshotIds`, see loadEndedSnapshotIds): that
 * the database does not know it is no reason to delete it. An ended one is a
 * root only while its manifest is younger than the window, which gives
 * reconcile (backupSnapshotReconcile.ts) time to adopt it; a manifest without
 * last-modified data counts as young.
 */
export function unrecordedManifestSnapshotIds(
  groups: Map<string, { manifestItem: BackupObjectListing | null }>,
  retainedSnapshotIds: Set<string>,
  retiredSnapshotIds: Map<string, string>,
  endedSnapshotIds: ReadonlySet<string>,
  nowMs: number,
  windowMs: number,
): string[] {
  const ids: string[] = [];
  const threshold = nowMs - windowMs;
  for (const [snapshotId, group] of groups) {
    if (!group.manifestItem) continue;
    if (retainedSnapshotIds.has(snapshotId)) continue; // already a root via its DB row
    if (retiredSnapshotIds.has(snapshotId)) continue; // retired -> never a root, regardless of age
    const lm = group.manifestItem.lastModified;
    if (!endedSnapshotIds.has(snapshotId) || !lm || lm.getTime() > threshold) ids.push(snapshotId);
  }
  return ids;
}

/**
 * §3.6: rows carry the identity string they were PUBLISHED under, which
 * survives a later providerConfig edit. An identity with rows but no current
 * config producing that exact key is unreachable — it is never listed (no
 * config = no provider/providerConfig to list with), so it leaks silently
 * unless logged here.
 *
 * Review round 1 finding: this used to be visibility-only (a warning, no
 * effect on the run). That's unsafe — an edited config (e.g. a virtual-hosted
 * vs path-style S3 endpoint, or an IP swapped for its hostname) can produce a
 * DIFFERENT normalized identity string while pointing at the SAME physical
 * bucket. Rows still carrying the OLD string become unreachable by this
 * function's own definition, but their objects are NOT actually gone — they
 * sit in the bucket the NEW identity is about to sweep, invisible to the
 * NEW identity's root query, and (once old enough) indistinguishable from
 * genuine orphan garbage. Returning the unreachable KEYS (not just a count)
 * lets the caller cross-check each identity it's about to sweep against
 * them via coarseStorageSignatureFromKey and defer instead of reclaim on a
 * coarse match — see sweepUnreferencedBackupObjects.
 */
/**
 * Unreachable is a property of the PHYSICAL identity, not of any one org's
 * ownership of it -- a row's identity string is unreachable when NO current
 * config, for ANY org, still produces it, regardless of which org the row
 * itself belongs to. Callers pass the set of distinct `.key` values from the
 * (identity, org) grouping, not the grouping map itself.
 */
async function logUnreachableStorageIdentities(
  currentIdentityKeys: ReadonlySet<string>,
): Promise<{ count: number; keys: string[] }> {
  const usage = await db
    .select({
      storageIdentity: backupSnapshots.storageIdentity,
      count: sql<number>`count(*)`,
    })
    .from(backupSnapshots)
    .groupBy(backupSnapshots.storageIdentity);

  const keys: string[] = [];
  for (const row of usage) {
    // A NULL storage_identity is not "unreachable" — it's an unresolved row
    // the self-heal path owns.
    if (row.storageIdentity === null) continue;
    if (currentIdentityKeys.has(row.storageIdentity)) continue;
    keys.push(row.storageIdentity);
    console.warn(`[BackupGC] unreachable identity ${row.storageIdentity}: ${row.count} rows`);
  }
  return { count: keys.length, keys };
}

/**
 * Thrown by the mark phase when a row-backed manifest under one key root
 * references an object of an origin snapshot recorded under another root, or
 * with no recorded root under a prefixed one (#7081, I4). The sweep of the
 * storage identity stops for the rest of the run (`cross_root_reference`):
 * GC marks logical keys, so such a reference would protect nothing where the
 * origin's objects live.
 */
export class BackupGcCrossRootReferenceError extends Error {
  constructor(readonly snapshotId: string, readonly originSnapshotId: string, readonly rootId: string) {
    super(
      `cross_root_reference: snapshot ${snapshotId} (key root ${rootId}) references objects of snapshot ` +
      `${originSnapshotId}, which is not recorded under that key root`,
    );
    this.name = 'BackupGcCrossRootReferenceError';
  }
}

/** Called for each manifest reference while marking; throws on a cross-root origin. */
type BackupGcOriginGuard = (snapshotId: string, backupPath: string) => void;

/** Throws BackupGcCrossRootReferenceError for a manifest reference that crosses key roots. */
export function originGuardFor(root: SnapshotKeyRoot, keyRoots: Pick<IdentityKeyRoots, 'rootIdsBySnapshotId'>): BackupGcOriginGuard {
  return (snapshotId, backupPath) => {
    const scope = classifyBackupObjectKey(backupPath, snapshotId);
    // A path that is not a snapshot object key, or one under the snapshot's
    // own prefix, cannot cross roots.
    if (!scope || scope.kind === 'own') return;
    if (!keyRootsIndexAllowsOrigin(keyRoots.rootIdsBySnapshotId, root, scope.originSnapshotId)) {
      throw new BackupGcCrossRootReferenceError(snapshotId, scope.originSnapshotId, keyRootId(root));
    }
  };
}

/**
 * A manifest entry's object key, or null for an entry that names none (a
 * dir/symlink entry's backupPath is ""). An entry that is not an object is not
 * something an agent writes, so it fails the mark phase rather than being
 * skipped.
 */
function entryBackupPath(entry: unknown, index: number): string | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`manifest entry ${index} is not an object`);
  }
  const backupPath = (entry as { backupPath?: unknown }).backupPath;
  return typeof backupPath === 'string' && backupPath.length > 0 ? backupPath : null;
}

/**
 * Most memory one mark pass's live-key set may hold (#11232). Its keys come
 * from device-written manifests, and a manifest may now be as large as the
 * stream cap, so nothing else bounds their total: past this budget the mark
 * phase fails closed and the identity is not swept this run. Hashed mode
 * charges 16 bytes per held hash and 72 per pending entry. In exact mode
 * each new key is charged its characters (two bytes each when it holds one above U+00FF, as V8
 * stores it) plus LIVE_KEY_OVERHEAD_BYTES for its set entry and its share of
 * the per-snapshot fingerprints. Measured live sets cost 170-180 bytes per
 * 132-character key, so the default holds about 1.7 million keys of that shape
 * and stays well inside the 1 GiB heap the split worker runs with. A positive
 * integer in BACKUP_GC_LIVE_SET_MAX_BYTES replaces it; anything else keeps it.
 */
export const BACKUP_GC_LIVE_SET_DEFAULT_MAX_BYTES = 384 * 1024 * 1024;

export function resolveBackupGcLiveSetMaxBytes(): number {
  const trimmed = process.env.BACKUP_GC_LIVE_SET_MAX_BYTES?.trim();
  if (!trimmed) return BACKUP_GC_LIVE_SET_DEFAULT_MAX_BYTES;
  const raw = Number(trimmed);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : BACKUP_GC_LIVE_SET_DEFAULT_MAX_BYTES;
}

export class MarkFailure extends Error {
  constructor(readonly reason: BackupGcBlockReason | ManifestBudgetError) {
    super('mark phase failed — see prior log line for the specific snapshot/manifest');
  }
}

// Keep storage details in the logs and group repeated failures by reason in Sentry.
function reportBlockedUnits(reason: BackupGcBlockReason, count = 1) {
  for (let i = 0; i < count; i++) recordBackupGcUnit('blocked', reason);
  const label = reason === 'cross_root' ? 'cross_root_reference' : reason;
  const issue = new Error(`[BackupGC] sweep blocked: ${label} (see worker logs)`);
  if (reason === 'relist_failed') issue.name = 'BackupGcGroupRelistError';
  captureException(issue);
}

/**
 * Mark phase for one storage identity under one key root. Returns a MarkFailure on any
 * manifest read or scan failure, any system-state manifest fetch/parse
 * failure, or a live set past its budget, so the caller can fail closed and
 * skip the sweep. The one error it throws is BackupGcCrossRootReferenceError
 * (from `originGuard`, for a reference that crosses key roots), raised only
 * after that manifest has read in full. Live keys are LOGICAL (what manifests
 * reference); the storage view maps them to the root's physical keys.
 */
export async function markLiveBackupObjects<T extends LiveKeyBuilder>(
  storage: RootedStorage,
  snapshotIds: Iterable<string>,
  live: T,
  groups?: ReadonlyMap<string, BackupGcSnapshotSummary>,
  originGuard?: BackupGcOriginGuard,
  deadlineMs?: number,
  onMarked?: (snapshotId: string) => void,
): Promise<T | MarkFailure> {
  // Throws BackupGcLiveSetBudgetError rather than let the set grow past maxBytes.
  const addLive = (key: string): void => live.add(key, fingerprintGroup(key, groups));

  for (const snapshotId of snapshotIds) {
    const manifestKey = backupSnapshotManifestKey(snapshotId);

    // Streamed (#11232): the manifest is never held, so a manifest past the
    // whole-object fetch cap no longer stops the sweep, and its references are
    // all this pass keeps. Any read or scan failure, a connection dropped
    // partway included, fails the mark phase: a partial live set must never
    // reach the sweep. A cross-root reference is raised only once the whole
    // manifest has read cleanly, the same order as the whole-document parse
    // this replaces.
    let crossRoot: BackupGcCrossRootReferenceError | null = null;
    try {
      // The manifest and layout keys are marked live without being read; see below.
      addLive(manifestKey);
      addLive(backupLayoutManifestKey(snapshotId));
      const source = await openManifestSource({
        open: (key, maxBytes) => openRootedObjectStream(storage, key, maxBytes),
      }, snapshotId, manifestReadOptions(deadlineMs));
      const scanned = await scanManifest(source.stream, {
        onEntry(entry, index) {
          const backupPath = entryBackupPath(entry, index);
          if (backupPath === null) return;
          if (originGuard && !crossRoot) {
            try {
              originGuard(snapshotId, backupPath);
            } catch (error) {
              if (!(error instanceof BackupGcCrossRootReferenceError)) throw error;
              crossRoot = error;
            }
          }
          addLive(backupPath);
        },
      });
      source.verifyEntries(scanned.entries);
      for (const key of source.segmentKeys) addLive(key);
      // A document with no `files` key at all is not a manifest (the agent
      // writes `files: null` for an empty one), and one naming another
      // snapshot is not this snapshot's: either would mark nothing it holds.
      if (!scanned.hasFilesKey) throw new Error('manifest has no files key');
      if (scanned.id !== null && scanned.id !== snapshotId) {
        throw new Error(`manifest declares snapshot ${scanned.id}`);
      }
    } catch (error) {
      if (error instanceof ManifestBudgetError) {
        console.warn(`[BackupGC] Snapshot ${snapshotId} deferred (${error.reason}). Read restarts next cycle. For legitimate work raise ${error.setting}.`);
        return new MarkFailure(error);
      }
      const kind = error instanceof Error ? error.name : 'non-Error';
      console.error(
        `[BackupGC] Manifest of snapshot ${snapshotId} (key ${manifestKey}) could not be read or marked (${kind}) — ` +
        'aborting sweep for this identity:',
        error,
      );
      return new MarkFailure(error instanceof BackupGcLiveSetBudgetError ? 'live_set_budget' : 'manifest_unreadable');
    }
    if (crossRoot) throw crossRoot;

    // D15 bare-metal-recovery contract (Option A): system-state artifacts
    // live under their own manifest/prefix, never inside manifest.files[]
    // above — so without this, GC would sweep them 48h after ANY
    // system_image snapshot, live regression, not hypothetical (see the plan
    // doc referenced on backupSystemStateManifestKey). Absence is the
    // ROUTINE case for a file-mode snapshot (no system state ever
    // collected) — isBackupObjectNotFound distinguishes that from "the fetch
    // failed for some other reason", which must still fail-closed (abort
    // this identity's whole sweep) the same as an ordinary-manifest fetch
    // failure: an unproven system-state manifest must never be inferred as
    // "doesn't exist" — that would open the door to sweeping objects a
    // transient error only made unreachable, not orphaned.
    //
    // #5523 bare-metal-recovery layout manifest (layout.json): a single
    // object with nothing to enumerate, so — like the ordinary manifest key
    // above — it is marked live UNCONDITIONALLY for every snapshotId this
    // function is given, never fetched. This is what gives layout.json the
    // same protection as manifest.json in every root-set case D18 W02 builds
    // (rooted/retained roots, resolved NULL-identity roots, young orphans,
    // and every listed manifest under the deferred-identity algorithm) —
    // markLiveBackupObjects is the single call site all of them funnel
    // through. Marking a key that doesn't exist is harmless; fetching it
    // would only add a round-trip and a new failure mode. (It is added with
    // the manifest key, above.)

    const stateManifestKey = backupSystemStateManifestKey(snapshotId);
    let stateRaw: string;
    try {
      stateRaw = await fetchRootedObjectText(storage, stateManifestKey, MANIFEST_FETCH_MAX_BYTES);
    } catch (error) {
      if (isBackupObjectNotFound(error)) {
        onMarked?.(snapshotId);
        continue;
      }
      console.error(
        `[BackupGC] System state manifest fetch failed for snapshot ${snapshotId} (key ${stateManifestKey}) — ` +
        `aborting sweep for this identity:`,
        error,
      );
      return new MarkFailure(error instanceof BackupGcLiveSetBudgetError ? 'live_set_budget' : 'system_state_unreadable');
    }

    let stateManifest: BackupGcSystemStateManifest;
    try {
      stateManifest = parseBackupGcSystemStateManifest(stateRaw);
    } catch (error) {
      console.error(
        `[BackupGC] System state manifest parse failed for snapshot ${snapshotId} (key ${stateManifestKey}) — ` +
        `aborting sweep for this identity:`,
        error,
      );
      return new MarkFailure(error instanceof BackupGcLiveSetBudgetError ? 'live_set_budget' : 'system_state_unreadable');
    }

    try {
      addLive(stateManifestKey);
      for (const artifact of stateManifest.artifacts ?? []) {
        if (typeof artifact.path === 'string' && artifact.path.length > 0) {
          addLive(backupSystemStateArtifactKey(snapshotId, artifact.path));
        }
      }
    } catch (error) {
      console.error(
        `[BackupGC] Marking system state artifacts failed for snapshot ${snapshotId} — aborting sweep for this identity:`,
        error,
      );
      return new MarkFailure(error instanceof BackupGcLiveSetBudgetError ? 'live_set_budget' : 'system_state_unreadable');
    }
    onMarked?.(snapshotId);
  }

  live.seal();
  return live;
}

// ── Redis-backed failed-key skip set (delete-cap fairness, D18 W02) ─────────

const BACKUP_GC_FAILED_KEY_TTL_SECONDS = 7 * 24 * 60 * 60;

function backupGcFailedKeySetName(identityKey: string): string {
  return `backup-gc:failed:${createHash('sha1').update(identityKey).digest('hex')}`;
}

/** Fails open to an empty set (never blocks the sweep) if Redis is unavailable or errors. */
export async function loadGcFailedKeySkipSet(identityKey: string): Promise<Set<string>> {
  if (!isRedisAvailable()) return new Set();
  const redis = getRedis();
  if (!redis) return new Set();
  try {
    const members = await redis.smembers(backupGcFailedKeySetName(identityKey));
    return new Set(members);
  } catch (error) {
    console.warn(`[BackupGC] Failed to load skip-set for identity ${identityKey} — proceeding without it:`, error);
    return new Set();
  }
}

/**
 * Best-effort; a Redis failure here must never fail the sweep that already
 * ran. Called from EVERY delete branch (rooted, manifest-less, retired/orphan
 * non-manifest phase, retired/orphan manifest phase) so a persistently-locked
 * object anywhere stops burning cap budget on repeat attempts every run.
 *
 * ACCEPTED APPROXIMATION (documented, not fixed): `EXPIRE` sets a TTL on the
 * whole per-identity SET, refreshed to a full 7 days on every call that adds
 * a new key — Redis SETs have no native per-member TTL. On a busy identity
 * that keeps failing DIFFERENT keys, an older failed key can therefore stay
 * excluded from the cap for longer than 7 days. Accepted because it only ever
 * makes the sweep MORE conservative (skips more, never deletes something it
 * shouldn't); a precise per-member TTL would need a Redis hash of
 * `key -> expiresAt` plus a separate pruning pass — unwarranted complexity
 * for a purely advisory cap-fairness mechanism.
 */
export async function recordGcFailedKeys(
  identityKey: string,
  failedKeys: BackupObjectDeleteResult['failedKeys'],
): Promise<void> {
  if (failedKeys.length === 0 || !isRedisAvailable()) return;
  const redis = getRedis();
  if (!redis) return;
  const setKey = backupGcFailedKeySetName(identityKey);
  try {
    await redis.sadd(setKey, ...failedKeys.map((f) => f.key));
    await redis.expire(setKey, BACKUP_GC_FAILED_KEY_TTL_SECONDS);
  } catch (error) {
    console.warn(`[BackupGC] Failed to record skip-set entries for identity ${identityKey}:`, error);
  }
}

/**
 * #6843 gap 5: OldestFirstCandidates buffers at most 2×cap candidates — fine
 * for the default per-run cap (2000), but resolveBackupGcMaxDeletesPerRun's
 * "0 = unlimited" convention passes Number.MAX_SAFE_INTEGER straight through
 * as `cap`, so a single snapshot's re-list would buffer EVERY non-live
 * candidate it sees before deleting any of them — unbounded memory for one
 * group, the same OOM class #6834 removed from the root listing. This bounds
 * every OldestFirstCandidates construction independently of the per-run cap:
 * a group with more deletable objects than this in one run has the rest
 * picked up by a later run (the sweep is resumable by construction either
 * way), while the overall per-run cap semantics (0 = no OVERALL limit across
 * groups/identities) are unchanged.
 */
export const BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP = 5000;

function candidateBufferCap(remaining: number): number {
  return Math.min(remaining, BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP);
}

/**
 * Streaming equivalent of the pre-#6834 "filter out the skip set, sort
 * oldest-first, take the first `cap`" over a fully materialised candidate
 * array: selects the IDENTICAL keys (ties keep offer order, as the stable
 * sort did) while holding at most 2×cap candidates at a time.
 */
class OldestFirstCandidates {
  private buffer: { item: BackupObjectListing; seq: number }[] = [];
  private nextSeq = 0;
  private offered = 0;
  private readonly limit: number;

  constructor(cap: number, private readonly skipSet: Set<string>) {
    // Array.prototype.slice truncated a fractional cap the same way.
    this.limit = cap > 0 ? Math.floor(cap) : 0;
  }

  offer(item: BackupObjectListing): void {
    if (this.limit === 0 || this.skipSet.has(item.key)) return;
    this.offered++;
    this.buffer.push({ item, seq: this.nextSeq++ });
    if (this.buffer.length >= this.limit * 2) this.truncate();
  }

  selected(): BackupObjectListing[] {
    this.truncate();
    return this.buffer.map((entry) => entry.item);
  }

  // #6843 review: how many offered (non-skip-set) candidates this cap
  // dropped — only meaningful after `selected()` has run (it truncates the
  // buffer down to `limit`). Used to warn when BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP,
  // not the ordinary per-run cap, is what caused the drop.
  get droppedCount(): number {
    return this.offered - this.buffer.length;
  }

  private truncate(): void {
    this.buffer.sort((a, b) =>
      ((a.item.lastModified?.getTime() ?? 0) - (b.item.lastModified?.getTime() ?? 0)) || (a.seq - b.seq));
    if (this.buffer.length > this.limit) this.buffer.length = this.limit;
  }
}

export async function deleteSelectedCandidates(
  storage: RootedStorage,
  selected: BackupObjectListing[],
): Promise<BackupObjectDeleteResult & { attempted: number }> {
  if (selected.length === 0) return { deletedKeys: [], failedKeys: [], attempted: 0 };
  const toDelete = selected.map((c) => c.key);
  // Logical keys in, logical keys out: the delete goes to the root's
  // physical keys only (backupRootedStorage.ts).
  const result = await deleteRootedObjectKeys(storage, toDelete);
  // `attempted` (not `deletedKeys.length`) is what the caller charges against
  // the per-run cap — a failed attempt still cost a real provider call this
  // run and must not be retried unboundedly within the same run.
  return { ...result, attempted: toDelete.length };
}

function manifestOlderThanWindow(item: BackupObjectListing, nowMs: number, windowMs: number): boolean {
  if (!item.lastModified) return false;
  return item.lastModified.getTime() <= nowMs - windowMs;
}

/**
 * §3.7: pure storage-and-compute — every DB read this needs is gathered by
 * the caller in a short DB context BEFORE this runs; every DB write this
 * produces (self-heal, retirement-swept) is applied by the caller in a short
 * DB context AFTER this returns. Never touches `db` itself.
 *
 * #6834 — two storage passes, neither holding the full listing:
 *   1. ROOT pass: stream `snapshots/` into per-snapshot summaries
 *      (summarizeListingBySnapshotId). Every decision that the pre-#6834 code
 *      made from the listing — root set, NULL-row resolution, deferral,
 *      orphan ages, manifest-less expiry, retirement swept-confirmation — is
 *      made from these summaries, i.e. from THIS run's fresh root listing.
 *   2. Per-group RE-LIST: for each group the sweep acts on, stream that one
 *      snapshot's prefix and keep only its deletion candidates (bounded by
 *      the remaining cap, OldestFirstCandidates). A group whose re-list no
 *      longer matches the root pass (manifest appeared/vanished/rewritten,
 *      or a manifest-less prefix gained a fresh object) is skipped this run.
 *      Objects that appear between the two passes can only be deletion
 *      candidates if they also satisfy the same age rules as before.
 * A bare key directly under the root with no path after the id
 * (`snapshots/<x>`) is never returned by a `snapshots/<x>/`-scoped re-list,
 * so the root pass keeps it on the group summary and relistGroup replays it
 * as a member; a group consisting ONLY of a bare key is not re-listed at
 * all. Bare keys are therefore treated exactly as the pre-#6834 single
 * listing treated them (#6840 review).
 */
/**
 * ONE streamed listing pass over a physical storage identity's bucket,
 * shared by every org whose config resolves to that same identity. Listing
 * is by far the most expensive part of a sweep (network I/O over the whole
 * `snapshots/` prefix), and an MSP routinely points every one of its orgs'
 * configs at one shared bucket -- grouping GC work per (identity, org) must
 * never turn into one full bucket listing per org sharing it, or a 50-org
 * partner turns a single sweep into 50 listings of the same data (the root
 * cause of the 2026-09-23 production OOM/long-GC-run incident). The caller
 * lists once per DISTINCT physical `key` and reuses the same read-only
 * `groups` summary for every org's own `sweepStorageIdentity` call.
 */
export async function listStorageIdentityGroups(
  runHash: GcRunHasher | null,
  storage: RootedStorage,
  checkTime?: () => void,
): Promise<Map<string, BackupGcSnapshotSummary>> {
  assertOutsideHeldDbContext('backupGC.listStorageIdentityGroups');
  // One key root's `snapshots/` (#7081): `snapshots` for the legacy root,
  // `<prefix>/snapshots` for a prefixed one, with keys handed back logical.
  return summarizeListingBySnapshotId(iterateRootedObjects(storage, backupSnapshotRootPrefix()), runHash, checkTime);
}

/**
 * Whether any record names `snapshotId` now: a live snapshot row on any
 * storage, or a retirement on this storage identity. Asked only for a folder
 * the unit read no record of.
 *
 * Moving a device, or merging an organization, restamps the org_id of its
 * snapshot and retirement rows. A move between a run's owner read (once, at
 * its start) and a unit's read of its own org's rows leaves neither showing
 * the new owner, and a move back later in the run makes the folder this org's
 * own again. Either way a record found here is news to the unit: it decided
 * without it, so the folder is kept and the next run decides afresh. A move
 * the unit missed has committed by the time the unit has read its rows, so
 * this later read sees it. One statement, so a snapshot being retired between
 * two reads cannot be missed.
 *
 * This protects the folder of a recorded snapshot. The files a live snapshot
 * uses in other folders are protected by marking it (see otherOrgSnapshotIds
 * and unattributedFolders).
 */
async function hasSnapshotRecord(snapshotId: string, storageIdentity: string): Promise<boolean> {
  const rows = await withSystemDbAccessContext(() => db.execute(sql`
    SELECT 1 FROM backup_snapshots WHERE snapshot_id = ${snapshotId}
    UNION ALL
    SELECT 1 FROM backup_snapshot_retirements WHERE storage_identity = ${storageIdentity} AND snapshot_id = ${snapshotId}
    LIMIT 1
  `));
  return (rows as unknown as unknown[]).length > 0;
}

/**
 * Whether this unit's storage holds a live snapshot that the unit does not
 * mark. Then the unit cannot tell whether a folder without a record is still
 * used: that snapshot may have files in it. Normally that is another org's
 * snapshot, written through its own configuration. The question is asked by
 * what is marked and not by owner, so that a device moving into this org after
 * the unit read its rows still counts.
 */
async function unmarkedSnapshotsShareStorage(
  identity: BackupGcStorageIdentity,
  otherOrgConfigIds: string[],
  root: SnapshotKeyRoot,
  markedIds: string[],
): Promise<boolean> {
  const rows = await withSystemDbAccessContext(() => db.execute(sql`
    SELECT 1 FROM backup_snapshots
     WHERE ${and(
       or(
         eq(backupSnapshots.storageIdentity, identity.key),
         and(isNull(backupSnapshots.storageIdentity), inArray(backupSnapshots.configId, otherOrgConfigIds)),
       ),
       or(isNull(backupSnapshots.configId), notInArray(backupSnapshots.configId, identity.configIds)),
       recordedUnderRoot(backupSnapshots, root),
     )}
       AND snapshot_id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(markedIds)}::jsonb))
     LIMIT 1
  `));
  return (rows as unknown as unknown[]).length > 0;
}

/**
 * One (identity, org) unit's storage view under one key root. `key` is the
 * physical identity; `skipSetKey` names its failed-delete skip set (the
 * identity alone for the legacy root, as it always has been, so existing
 * entries keep applying); `label` is what logs call the unit.
 */
export type GcUnitStorage = RootedStorage & { key: string; skipSetKey: string; label: string };

export function gcUnitStorage(
  identity: { key: string; provider: string; providerConfig: unknown; orgId: string; configIds: string[] },
  root: SnapshotKeyRoot,
): GcUnitStorage {
  const legacy = root.layout === 'legacy_flat';
  return {
    key: identity.key,
    provider: identity.provider,
    providerConfig: identity.providerConfig,
    orgId: identity.orgId,
    configId: identity.configIds[0],
    root,
    skipSetKey: legacy ? identity.key : `${identity.key}::${keyRootId(root)}`,
    label: (legacy ? identity.key : `${identity.key} root ${keyRootId(root)}`)
      + (isPerConfigurationStorage(identity.provider) ? ` config ${identity.configIds[0]}` : ''),
  };
}

async function sweepStorageIdentity(
  identity: GcUnitStorage,
  runHash: GcRunHasher | null,
  // Already fetched by the caller via listStorageIdentityGroups(), ONCE per
  // physical identity -- never re-listed per org. Read-only from here; this
  // function partitions it into `ownGroups` via `foreignOwnedSnapshotIds`
  // rather than fetching its own copy.
  groups: Map<string, BackupGcSnapshotSummary>,
  retainedSnapshotIds: string[],
  nullIdentityRows: { id: string; snapshotId: string }[], // storage_identity IS NULL, configId maps to this identity
  retiredSnapshotIds: Map<string, string>, // snapshotId -> retirement row id, sweptAt IS NULL only
  // Snapshot ids this run's bucket listing may contain
  // that belong to a DIFFERENT org sharing this same physical `key`. Never a
  // root, never a deletion candidate, never even orphan-considered — every
  // group whose id is in this set is skipped entirely this run, exactly as
  // if it were not listed. This is what makes it safe for this org's sweep
  // and another org's sweep to run independently over the SAME bucket: each
  // only ever acts on the groups it can prove are its own (via its own
  // retained/retirement rows) or that NO org owns at all (genuine orphans).
  foreignOwnedSnapshotIds: ReadonlySet<string>,
  nowMs: number,
  deletesRemaining: number,
  graceMs: number,
  orphanWindowMs: number,
  manifestlessWindowMs: number,
  legacyHelperDeferred: boolean,
  // Org-erasure fences (services/backupErasureFence.ts). Fenced snapshot ids
  // are already in `foreignOwnedSnapshotIds`; `extraLiveKeys` holds every key
  // a fenced snapshot's manifests reference (wherever it lives) plus every
  // fenced recovery-media key, and is merged into the live set so no sweep
  // path can select them. `recheck` re-reads the fences immediately before
  // every delete call and drops any candidate fenced since this sweep began.
  fenceProtection: {
    unresolved: boolean;
    extraLiveKeys: ReadonlySet<string>;
    recheck: (snapshotIds: string[], objectKeys: string[]) => Promise<{ snapshotIds: Set<string>; objectKeys: Set<string> }>;
  } | null = null,
  // #7081: throws on a manifest reference that crosses key roots (the
  // caller skips the whole identity).
  originGuard?: BackupGcOriginGuard,
  deadlineMs?: number,
  // Listed folders without any record, on storage that holds live snapshots
  // this unit does not mark: one of those may use their files, so they are
  // kept whole. Young ones are still marked as roots.
  unattributedFolders: ReadonlySet<string> = new Set(),
  // Ids without a record of this unit that some record says are over
  // (loadEndedSnapshotIds). Any other finished backup is kept whole.
  endedSnapshotIds: ReadonlySet<string> = new Set(),
  // What the backups kept whole use in other folders (keptBackupReferences).
  keptRefs: LiveKeySet | null = null,
): Promise<{
  deleted: number;
  retiredSweptIds: string[]; // retirement row ids CONFIRMED fully gone from THIS run's fresh listing
  orphansSwept: number; // best-effort metric — see the accepted-approximation note above
  selfHealRowIds: string[]; // backup_snapshots.id values to self-heal
  unresolvedNullIdentityCount: number;
  // Review round 1: an operator seeing "N unresolved rows" in the log has
  // nothing to query. These are the actual snapshot ids so the deferral is
  // actionable (`SELECT * FROM backup_snapshots WHERE snapshot_id IN (...)`).
  unresolvedSnapshotIds: string[];
  deletesUsed: number;
  objectsDeferredByCap: number;
  groupsDeferredByCap: number;
  retiredBacklog: boolean;
  // #6834: a per-group re-list failed. The sweep stopped at that group (no
  // later group was touched); everything above is still accurate — in
  // particular deletesUsed, so the per-run cap stays honest — and the caller
  // reports the identity as failed.
  relistFailure: BackupGcGroupRelistError | null;
}> {
  assertOutsideHeldDbContext('backupGC.sweepStorageIdentity');

  // Every decision below (root set, deferred-algorithm
  // rooting, orphan detection, the two sweep loops) is made from `ownGroups`,
  // never the raw `groups` — a group this run's listing found that belongs
  // to a DIFFERENT org sharing this bucket is invisible to this org's sweep,
  // full stop. `groups` itself is kept only for the final retired-swept
  // confirmation below, where using the unfiltered listing vs. `ownGroups`
  // makes no difference (this org's own retirement ids are never foreign)
  // but the unfiltered listing is the more literally correct "is this
  // snapshot id physically gone from the bucket" check.
  const ownGroups = foreignOwnedSnapshotIds.size === 0
    ? groups
    : new Map([...groups].filter(([snapshotId]) => !foreignOwnedSnapshotIds.has(snapshotId)));

  // §3.4/§3.6 P1: a NULL-identity row mapped to this identity is a root of I
  // the moment it's RESOLVED (its manifest is found in THIS run's fresh
  // listing) — resolution and root-membership are decided by the same check
  // deliberately, because there is nothing to fetch/protect for a row whose
  // object was never actually written here (unresolved): attempting to fetch
  // a manifest key we already know is absent from the listing would only
  // ever 404 and needlessly fail-close the whole identity. An UNRESOLVED row
  // instead contributes only to `unresolvedNullIdentityCount`, which gates
  // deferral below — the identity still runs today's (pre-D18) algorithm
  // until every such row resolves or ages out via a human fixing the data.
  // A row that IS resolved is unconditionally rooted (never subject to the
  // orphan-window aging that a plain, row-less listed manifest would face) —
  // that unconditional-once-resolved guarantee is the "§3.6 v3 P1" fix.
  const resolvedNullRows = nullIdentityRows.filter((r) => ownGroups.get(r.snapshotId)?.manifestItem);
  const unresolvedNullRows = nullIdentityRows.filter((r) => !ownGroups.get(r.snapshotId)?.manifestItem);
  const selfHealRowIds = resolvedNullRows.map((r) => r.id);
  const unresolvedNullIdentityCount = unresolvedNullRows.length;
  const unresolvedSnapshotIds = unresolvedNullRows.map((r) => r.snapshotId);
  const alwaysRootedIds = new Set([...retainedSnapshotIds, ...resolvedNullRows.map((r) => r.snapshotId)]);
  // Rule 5 applies to snapshots a row makes restorable. A row-less manifest
  // (an orphan, or any listed manifest in deferred mode) can only become a
  // restore point through reconcile, which refuses a base under another root,
  // so a cross-root reference there protects nothing worth stopping for.
  const rowRootedGuard: BackupGcOriginGuard | undefined = originGuard
    ? (snapshotId, backupPath) => { if (alwaysRootedIds.has(snapshotId)) originGuard(snapshotId, backupPath); }
    : undefined;

  // §3.4: EITHER condition defers the WHOLE identity to exactly today's
  // (pre-D18) algorithm — no retired/orphan reclamation at all this run.
  const deferred = legacyHelperDeferred || unresolvedNullIdentityCount > 0;

  const graceThreshold = nowMs - graceMs;
  const manifestlessThreshold = nowMs - manifestlessWindowMs;
  const skipSet = await loadGcFailedKeySkipSet(identity.skipSetKey);
  let deleted = 0;
  let orphansSwept = 0;
  let remaining = deletesRemaining;
  let objectsDeferredByCap = 0;
  let groupsVisited = 0;
  let retiredBacklog = false;
  let unattributedKept = 0;
  const unrecorded = new Set([...ownGroups].filter(([snapshotId, group]) => group.manifestItem !== null
    && !alwaysRootedIds.has(snapshotId) && !retiredSnapshotIds.has(snapshotId) && !endedSnapshotIds.has(snapshotId))
    .map(([snapshotId]) => snapshotId));

  function logGroupChanged(snapshotId: string, what: string): void {
    console.warn(`[BackupGC] identity ${identity.label}: snapshot ${snapshotId} ${what} between listing passes — skipped this run`);
  }

  // #6843 review: BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP truncating a
  // group's candidates is otherwise invisible to an operator watching GC
  // logs — a group whose stale-object count grows faster than the cap could
  // silently plateau with no signal explaining why. Only warns when the
  // GROUP cap (not the ordinary, expected per-run cap) is what bound this
  // group — `groupCap < remaining` is true only when the hard per-group cap
  // won the Math.min in candidateBufferCap.
  function warnIfCandidateBufferCapped(
    snapshotId: string,
    groupCap: number,
    remainingAtGroupStart: number,
    candidates: OldestFirstCandidates,
  ): void {
    if (remaining <= 0) objectsDeferredByCap += candidates.droppedCount;
    if (groupCap < remainingAtGroupStart && candidates.droppedCount > 0) {
      console.warn(
        `[BackupGC] identity ${identity.label}: snapshot ${snapshotId} candidate buffer capped at ` +
        `${BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP} — ${candidates.droppedCount} object(s) deferred to a later run`,
      );
    }
  }

  // Pre-delete fence re-read. A candidate whose snapshot id or key was fenced
  // after this sweep loaded its state (an erasure that captured mid-sweep) is
  // dropped here, so it is neither deleted nor charged; a dropped
  // non-manifest key also keeps reclaimUnrooted's manifest-last rule from
  // removing that prefix's manifest.
  async function dropNewlyFenced(selected: BackupObjectListing[]): Promise<BackupObjectListing[]> {
    if (!fenceProtection || selected.length === 0) return selected;
    const keys = selected.map((c) => c.key);
    const ids = [...new Set(keys.map(snapshotIdOfKey).filter((id): id is string => id !== null))];
    const fresh = await fenceProtection.recheck(ids, keys);
    if (fresh.snapshotIds.size === 0 && fresh.objectKeys.size === 0) return selected;
    const kept = selected.filter((c) => {
      const id = snapshotIdOfKey(c.key);
      return !fresh.objectKeys.has(c.key) && !(id !== null && fresh.snapshotIds.has(id));
    });
    console.warn(
      `[BackupGC] identity ${identity.label}: ${selected.length - kept.length} candidate(s) fenced by an org erasure ` +
      'during this sweep — kept, not deleted',
    );
    return kept;
  }

  // `unrecordedId`: a folder this unit read no record of. Confirm that there
  // is none now (see hasSnapshotRecord).
  async function deleteAndCharge(selected: BackupObjectListing[], unrecordedId?: string): Promise<string[]> {
    if (unrecordedId !== undefined && selected.length > 0 && await hasSnapshotRecord(unrecordedId, identity.key)) {
      console.warn(
        `[BackupGC] identity ${identity.label}: snapshot ${unrecordedId} kept — it has a record that this run had not read ` +
        '(its device may have moved to another organization). The next run decides again',
      );
      return [];
    }
    const result = await deleteSelectedCandidates(identity, await dropNewlyFenced(selected));
    deleted += result.deletedKeys.length;
    remaining -= result.attempted;
    if (result.failedKeys.length > 0) await recordGcFailedKeys(identity.skipSetKey, result.failedKeys);
    return result.deletedKeys;
  }

  async function sweepRootedLoose(
    snapshotId: string,
    summary: BackupGcSnapshotSummary,
    liveSet: LiveKeySet,
    liveFingerprints: ReadonlyMap<string, KeySetFingerprint>,
  ): Promise<void> {
    // A candidate needs a known last-modified at/before the grace threshold;
    // if no object in the root pass was that old, there is none to find.
    if (summary.oldestMs === null || summary.oldestMs > graceThreshold) return;
    // #6843 gap 4: a candidate must also be non-live; if the root pass listed
    // only live keys there is none to find either (see listedKeysProvablyAllLive).
    if (listedKeysProvablyAllLive(snapshotId, summary, liveSet, liveFingerprints)) return;
    const remainingAtGroupStart = remaining;
    const groupCap = candidateBufferCap(remaining);
    const candidates = new OldestFirstCandidates(groupCap, skipSet);
    const current = await relistGroup(identity, snapshotId, summary, (item) => {
      if (!liveSet.has(item.key) && item.lastModified && item.lastModified.getTime() <= graceThreshold) {
        candidates.offer(item);
      }
    });
    if (!sameManifestState(summary.manifestItem, current.manifestItem)) {
      logGroupChanged(snapshotId, 'manifest changed');
      return;
    }
    await deleteAndCharge(candidates.selected());
    warnIfCandidateBufferCapped(snapshotId, groupCap, remainingAtGroupStart, candidates);
  }

  async function sweepManifestless(snapshotId: string, summary: BackupGcSnapshotSummary, liveSet: LiveKeySet): Promise<void> {
    if (!manifestlessPrefixExpired(summary, manifestlessThreshold)) return;
    const remainingAtGroupStart = remaining;
    const groupCap = candidateBufferCap(remaining);
    const candidates = new OldestFirstCandidates(groupCap, skipSet);
    const current = await relistGroup(identity, snapshotId, summary, (item) => {
      if (!liveSet.has(item.key)) candidates.offer(item);
    });
    if (current.manifestItem !== null) {
      logGroupChanged(snapshotId, 'gained a manifest');
      return;
    }
    if (!manifestlessPrefixExpired(current, manifestlessThreshold)) {
      logGroupChanged(snapshotId, 'gained a recent or unknown-age object');
      return;
    }
    await deleteAndCharge(candidates.selected(), retiredSnapshotIds.has(snapshotId) ? undefined : snapshotId);
    warnIfCandidateBufferCapped(snapshotId, groupCap, remainingAtGroupStart, candidates);
  }

  // Retired (any age) OR old-orphan two-phase reclaim. Also handles a
  // "manifest-less retired remnant" (manifest already gone from a prior run)
  // — in that case there is no manifest-gating to do, just delete everything
  // non-live in one phase. Never sets swept_at itself.
  async function reclaimUnrooted(snapshotId: string, summary: BackupGcSnapshotSummary, liveSet: LiveKeySet): Promise<void> {
    const manifestKey = backupSnapshotManifestKey(snapshotId);
    const unrecordedId = retiredSnapshotIds.has(snapshotId) ? undefined : snapshotId;
    const remainingAtGroupStart = remaining;
    const groupCap = candidateBufferCap(remaining);
    const candidates = new OldestFirstCandidates(groupCap, skipSet);
    const { current, nonManifestNonLiveCount } = await listUnrootedCandidates(identity, snapshotId, summary, liveSet, candidates);
    if (!sameManifestState(summary.manifestItem, current.manifestItem)) {
      if (unrecordedId === undefined) retiredBacklog = true;
      logGroupChanged(snapshotId, 'manifest changed');
      return;
    }

    const selected = candidates.selected();
    const deletedKeys = await deleteAndCharge(selected, unrecordedId);
    warnIfCandidateBufferCapped(snapshotId, groupCap, remainingAtGroupStart, candidates);

    const remainingNonManifest = remainingAfterDeletes(nonManifestNonLiveCount, selected, deletedKeys);
    if (unrecordedId === undefined && remainingNonManifest > 0) retiredBacklog = true;
    if (!current.manifestItem) return; // manifest-less remnant — nothing further to gate

    if (remaining <= 0 && !liveSet.has(manifestKey) && !skipSet.has(manifestKey)) objectsDeferredByCap++;
    if (remainingNonManifest === 0 && !liveSet.has(manifestKey) && remaining > 0) {
      const manifestCandidate = new OldestFirstCandidates(candidateBufferCap(remaining), skipSet);
      manifestCandidate.offer(current.manifestItem);
      const removed = await deleteAndCharge(manifestCandidate.selected(), unrecordedId);
      if (unrecordedId === undefined && !removed.includes(manifestKey)) retiredBacklog = true;
    }
  }

  let relistFailure: BackupGcGroupRelistError | null = null;
  // Runs one group's sweep; returns false (stop the loop) after a re-list
  // failure. Delete/other errors propagate exactly as before.
  async function runGroup(step: () => Promise<void>): Promise<boolean> {
    try {
      await step();
      return true;
    } catch (error) {
      if (error instanceof BackupGcGroupRelistError) {
        relistFailure = error;
        return false;
      }
      throw error;
    }
  }

  async function markUnit(roots: Set<string>) {
    const budget = resolveBackupGcLiveSetMaxBytes() - (keptRefs?.chargedBytes ?? 0);
    const builder = runHash ? new HashedLiveKeySet(budget, runHash) : new ExactLiveKeySet(budget);
    // The folders of unrecorded backups are not swept, and what they use elsewhere is in keptRefs.
    const read = [...roots].filter((snapshotId) => !unrecorded.has(snapshotId));
    const liveSet = await markLiveBackupObjects(identity, read, builder, ownGroups, rowRootedGuard, deadlineMs);
    if (liveSet instanceof MarkFailure) throw liveSet;
    for (const key of fenceProtection?.extraLiveKeys ?? []) liveSet.addExtra(key, fingerprintGroup(key, ownGroups));
    liveSet.seal();
    __testing.lastMarkStats = {
      size: liveSet.size,
      chargedBytes: liveSet.chargedBytes,
      peakChargedBytes: liveSet instanceof HashedLiveKeySet ? liveSet.peakChargedBytes : liveSet.chargedBytes,
    };
    const live: LiveKeySet = keptRefs === null ? liveSet : {
      size: liveSet.size + keptRefs.size,
      chargedBytes: liveSet.chargedBytes + keptRefs.chargedBytes,
      has: (key) => liveSet.has(key) || keptRefs.has(key),
    };
    return { liveSet: live, liveFingerprints: liveSet.fingerprints };
  }

  if (deferred) {
    // Exactly today's (pre-D18) algorithm. EVERY listed manifest is a root,
    // not just DB-rooted ids.
    const everyListedManifestIds: string[] = [];
    for (const [snapshotId, group] of ownGroups) if (group.manifestItem) everyListedManifestIds.push(snapshotId);
    const rootsForMark = new Set([...alwaysRootedIds, ...everyListedManifestIds]);
    const { liveSet, liveFingerprints } = await markUnit(rootsForMark);

    for (const [snapshotId, group] of ownGroups) {
      // An unresolved fence can reference even a loose key under another
      // prefix. Mark every listed manifest as usual, but defer all deletes.
      if (remaining <= 0 || fenceProtection?.unresolved) break;
      groupsVisited++;
      if (unrecorded.has(snapshotId)) continue;
      if (!group.manifestItem && unattributedFolders.has(snapshotId)) { unattributedKept++; continue; }
      const ok = await runGroup(() => (group.manifestItem
        ? sweepRootedLoose(snapshotId, group, liveSet, liveFingerprints)
        : sweepManifestless(snapshotId, group, liveSet)));
      if (!ok) break;
    }
  } else {
    const unrecordedRoots = unrecordedManifestSnapshotIds(ownGroups, alwaysRootedIds, retiredSnapshotIds, endedSnapshotIds, nowMs, orphanWindowMs);
    const rootsForMark = new Set([...alwaysRootedIds, ...unrecordedRoots]);
    const { liveSet, liveFingerprints } = await markUnit(rootsForMark);

    // Review round 1 (suggestion, accepted as a known limitation rather than
    // fixed): the per-run cap is spent in LISTING order across groups here
    // (each group's own candidates are sorted oldest-first internally, via
    // OldestFirstCandidates, but there is no global oldest-first ordering
    // ACROSS groups within this identity, unlike the pre-D18 implementation
    // which collected every deletable item for the whole identity before
    // sorting once). A busy, recently-modified retired/orphan prefix
    // appearing early in the listing can therefore exhaust the cap before an
    // older, more overdue prefix later in iteration order is even reached.
    // Not fixed this wave: the identity-wide collect-then-sort shape doesn't
    // compose cleanly with the two-phase (non-manifest, then manifest)
    // per-group rule without buffering every candidate across every group
    // before deciding anything — a larger restructure than this finding
    // warrants on its own. The garbage is never lost, only delayed to a
    // later run (the sweep is resumable by construction either way).
    for (const [snapshotId, group] of ownGroups) {
      if (remaining <= 0) break;
      groupsVisited++;
      if (unrecorded.has(snapshotId)) continue;
      if (unattributedFolders.has(snapshotId) && !rootsForMark.has(snapshotId)) { unattributedKept++; continue; }
      let step: (() => Promise<void>) | null = null;
      let countsAsOrphan = false;
      if (rootsForMark.has(snapshotId)) step = () => sweepRootedLoose(snapshotId, group, liveSet, liveFingerprints);
      else if (retiredSnapshotIds.has(snapshotId)) step = () => reclaimUnrooted(snapshotId, group, liveSet);
      else if (!group.manifestItem) step = () => sweepManifestless(snapshotId, group, liveSet);
      else if (manifestOlderThanWindow(group.manifestItem, nowMs, orphanWindowMs)) {
        step = () => reclaimUnrooted(snapshotId, group, liveSet);
        countsAsOrphan = true;
      }
      // else: defensive; unreachable given rootsForMark (a young ended one is a root)
      if (!step) continue;
      const before = deleted;
      const ok = await runGroup(step);
      if (countsAsOrphan && deleted > before) orphansSwept++; // best-effort metric — see accepted approximation
      if (!ok) break;
    }
  }

  if (unattributedKept > 0) {
    console.warn(
      `[BackupGC] identity ${identity.label}: ${unattributedKept} folder(s) without a record kept — this storage also holds ` +
      'backups of another organization that may use their files',
    );
  }

  // swept_at confirmation — independent of `deferred`, and independent of
  // whatever this run deleted: a retirement is confirmed gone ONLY when
  // THIS run's fresh (root-pass) listing has NO group at all for its
  // snapshotId. Deliberately NOT informed by the per-group re-lists.
  const retiredSweptIds: string[] = [];
  for (const [snapshotId, retirementId] of retiredSnapshotIds) {
    if (!groups.has(snapshotId)) retiredSweptIds.push(retirementId);
    else if (deferred || fenceProtection?.unresolved || relistFailure || foreignOwnedSnapshotIds.has(snapshotId)) {
      // This run listed a retirement but could not complete its cleanup.
      // The extra pass must reapply the same restrictions before it acts.
      retiredBacklog = true;
    }
  }

  return {
    deleted, retiredSweptIds, orphansSwept, selfHealRowIds,
    unresolvedNullIdentityCount, unresolvedSnapshotIds,
    deletesUsed: deletesRemaining - remaining,
    objectsDeferredByCap,
    retiredBacklog,
    groupsDeferredByCap: remaining <= 0 ? ownGroups.size - groupsVisited : 0,
    relistFailure,
  };
}

/**
 * Capability gate (§3.4 v3): devices considered for an identity are those
 * with a backup_jobs row on it (via storageIdentity match, OR
 * storageIdentity IS NULL with configId in this identity's configs, for
 * legacy jobs predating the column) that are pending/running (any age) or
 * created within the last 30 days. If ANY such device's helper is below
 * BACKUP_SERVER_BASE_MIN_HELPER_VERSION, the whole identity defers.
 *
 * `eq(backupJobs.orgId, identity.orgId)` is load-bearing:
 * without it, the FIRST branch of the `storageIdentity` match (a job whose
 * denormalized `storage_identity` column equals the SAME physical bucket a
 * different org shares) would let a foreign org's own device/job defer THIS
 * org's identity, even though `identity.configIds` is already scoped to this
 * org's own configs. The second branch (NULL storageIdentity + configId IN
 * this identity's configIds) is already org-scoped through `configIds` and
 * needs no separate filter, but the org check applies uniformly for clarity.
 */
export async function identityHasLegacyHelper(
  identity: { key: string; orgId: string; configIds: string[] },
  nowMs: number,
): Promise<{ deferred: boolean; deviceId?: string; version?: string | null }> {
  const cutoff = new Date(nowMs - 30 * 24 * 60 * 60 * 1000);
  const rows = await db
    .selectDistinct({ deviceId: backupJobs.deviceId, backupVersion: devices.backupVersion })
    .from(backupJobs)
    .innerJoin(devices, eq(backupJobs.deviceId, devices.id))
    .where(and(
      eq(backupJobs.orgId, identity.orgId),
      or(
        eq(backupJobs.storageIdentity, identity.key),
        and(isNull(backupJobs.storageIdentity), inArray(backupJobs.configId, identity.configIds)),
      ),
      or(inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES), gte(backupJobs.createdAt, cutoff)),
    ));

  for (const row of rows) {
    if (!backupHelperSupportsServerBase(row.backupVersion)) {
      return { deferred: true, deviceId: row.deviceId ?? undefined, version: row.backupVersion };
    }
  }
  return { deferred: false };
}

/**
 * Rows recorded under exactly this key root (#7081, rule 2): `key_layout`
 * and `key_prefix` both equal. Every row is under exactly one root, so the
 * per-root states of an identity partition its rows.
 */
export function recordedUnderRoot(
  table: { keyLayout: typeof backupSnapshots.keyLayout | typeof backupSnapshotRetirements.keyLayout; keyPrefix: typeof backupSnapshots.keyPrefix | typeof backupSnapshotRetirements.keyPrefix },
  root: SnapshotKeyRoot,
) {
  return root.prefix === null
    ? and(eq(table.keyLayout, root.layout), isNull(table.keyPrefix))
    : and(eq(table.keyLayout, root.layout), eq(table.keyPrefix, root.prefix));
}

/**
 * backup_snapshots.integrity_status values that only a helper which attests
 * its snapshots can lead to. Such a helper builds on the base the server chose
 * for the same device, configuration and storage, never on another org's.
 * 'attestation_failed' also needs a statement by such a helper. That snapshot
 * is never restored, and its manifest may be damaged: counting it would stop
 * every org on the storage.
 */
const ATTESTING_HELPER_STATUSES = ['attested', 'producer_only', 'pending', 'attestation_failed'] as const;

/** Per-identity DB reads gathered in ONE short system context, per §3.7, for one key root. */
export async function loadIdentityGcState(
  identity: BackupGcStorageIdentity,
  nowMs: number,
  root: SnapshotKeyRoot,
  /** Configurations of other orgs that map to the same storage. */
  otherOrgConfigIds: string[],
): Promise<{
  retainedSnapshotIds: string[];
  /**
   * Live snapshots of other orgs that are marked here because they may use
   * files in folders this unit reclaims. Their own folders are the other
   * org's.
   *  - Written through this unit's configurations: the device moved away, and
   *    its rows keep the configuration.
   *  - Possibly written by an old helper: before 0.112.0 a helper built on
   *    the newest snapshot in the bucket, whoever's it was. Every status that
   *    does not prove a helper that attests counts, also that of a snapshot
   *    adopted from storage (see ATTESTING_HELPER_STATUSES).
   *  - Without a recorded storage identity, written through a configuration
   *    of another org on this storage: older still, and unrecorded until that
   *    org's own unit completes once. Listed here whoever owns the device now.
   */
  otherOrgSnapshotIds: string[];
  /** Of all live snapshots above, those not written through this unit's configurations. */
  foreignConfigSnapshotIds: string[];
  nullIdentityRows: { id: string; snapshotId: string }[];
  retiredSnapshotIds: Map<string, string>;
  /** Local only: this configuration's retained snapshots recorded under another identity string. */
  retainedElsewhereIds: string[];
  legacyHelper: { deferred: boolean; deviceId?: string; version?: string | null };
}> {
  return withSystemDbAccessContext(async () => {
    // Storage-identity-scoped retained set, also org- and key-root-scoped.
    // Two orgs can share the same physical `key`, and this org's root set
    // must never include another org's live snapshots — that is what
    // `foreignOwnedSnapshotIds` (from the run-start owner map across every
    // org sharing `key`) protects against during the sweep. NOT filtered by backupType (every mode publishes
    // snapshots/<id>/manifest.json — the spec's own investigation found the
    // file's earlier "hyperv/mssql use a different namespace" comment
    // factually wrong; see the PR description for the reasoning) and NOT
    // filtered by configId (storage_identity is denormalized onto the row
    // at publish time, so it survives a later providerConfig edit).
    //
    // A local unit is one configuration's directory, so its rows are chosen
    // by configuration, not by the identity string: a row recorded before
    // the destination's stored path was edited still belongs to it.
    const perConfiguration = isPerConfigurationStorage(identity.provider);
    const unitConfigId = identity.configIds[0]!;
    const liveRows = await readGcLiveRows(identity, root, otherOrgConfigIds);

    const retainedRows = liveRows.filter((r) => !r.otherOrg);

    // P1 fix: fetch the primary key `id`, not just `snapshotId` — snapshot_id
    // is NOT unique across identities, so the self-heal write-back below
    // must never match on snapshot_id alone. Already org-scoped through
    // `identity.configIds` (this org's own configs only).
    const nullIdentityRows = await readGcNullRows(identity.configIds, root);

    // A local unit reclaims and confirms only its own configuration's
    // retirements, whatever identity string they were recorded under.
    const retirementRows = await db
      .select({ id: backupSnapshotRetirements.id, snapshotId: backupSnapshotRetirements.snapshotId })
      .from(backupSnapshotRetirements)
      .where(and(
        perConfiguration
          ? eq(backupSnapshotRetirements.configId, unitConfigId)
          : eq(backupSnapshotRetirements.storageIdentity, identity.key),
        eq(backupSnapshotRetirements.orgId, identity.orgId),
        isNull(backupSnapshotRetirements.sweptAt),
        recordedUnderRoot(backupSnapshotRetirements, root),
      ));

    const legacyHelper = await identityHasLegacyHelper(identity, nowMs);

    return {
      retainedSnapshotIds: retainedRows.map((r) => r.snapshotId),
      otherOrgSnapshotIds: liveRows.filter((r) => r.otherOrg).map((r) => r.snapshotId),
      foreignConfigSnapshotIds: liveRows
        .filter((r) => !r.configId || !identity.configIds.includes(r.configId))
        .map((r) => r.snapshotId),
      // Local only: own rows recorded under another identity string. They are
      // roots only if their manifest is in this directory.
      retainedElsewhereIds: perConfiguration
        ? retainedRows.filter((r) => r.storageIdentity !== identity.key).map((r) => r.snapshotId)
        : [],
      nullIdentityRows,
      retiredSnapshotIds: new Map(retirementRows.map((r) => [r.snapshotId, r.id])),
      legacyHelper,
    };
  });
}

type ListedSnapshotClaim = { snapshotId: string; orgId: string; configId: string | null; kind: 'snapshot' | 'retirement' | 'reservation' };

/**
 * Every record that names one of `snapshotIds`, in any organization, under
 * any identity or key root: snapshot rows, unswept retirements and id
 * reservations. A local unit treats a listed id with any such record that is
 * not its own configuration's as not its own to reclaim (a directory can be
 * a mount of storage another destination also uses).
 */
export async function loadListedSnapshotClaims(snapshotIds: string[]): Promise<ListedSnapshotClaim[]> {
  const claims: ListedSnapshotClaim[] = [];
  for (let i = 0; i < snapshotIds.length; i += 1000) {
    const chunk = snapshotIds.slice(i, i + 1000);
    const snapshots = await db
      .select({ snapshotId: backupSnapshots.snapshotId, orgId: backupSnapshots.orgId, configId: backupSnapshots.configId })
      .from(backupSnapshots)
      .where(inArray(backupSnapshots.snapshotId, chunk));
    for (const row of snapshots) claims.push({ ...row, kind: 'snapshot' });
    const retirements = await db
      .select({ snapshotId: backupSnapshotRetirements.snapshotId, orgId: backupSnapshotRetirements.orgId, configId: backupSnapshotRetirements.configId })
      .from(backupSnapshotRetirements)
      .where(and(inArray(backupSnapshotRetirements.snapshotId, chunk), isNull(backupSnapshotRetirements.sweptAt)));
    for (const row of retirements) claims.push({ ...row, kind: 'retirement' });
    const reservations = await db
      .select({ snapshotId: backupSnapshotIdReservations.snapshotId, orgId: backupSnapshotIdReservations.orgId, configId: backupSnapshotIdReservations.configId })
      .from(backupSnapshotIdReservations)
      .where(inArray(backupSnapshotIdReservations.snapshotId, chunk));
    for (const row of reservations) claims.push({ ...row, kind: 'reservation' });
  }
  return claims;
}

/**
 * Of the listed finished backups that this unit has no record of, those that
 * some record says are over:
 *  - a retirement by one of the unit's own configurations under the address
 *    the configuration had before it was edited, or
 *  - an id this server gave up (`givenUpIds`), when the manifest can have come
 *    through an upload address that this database issued. "Given up" only says
 *    that this database saw no result: one restored from a dump that was taken
 *    while the backup ran gives the id up too, although the backup finished
 *    after the dump. The addresses it finished with are not in the dump, so
 *    its manifest is newer than the last one this database knows. That leaves
 *    a backup that finished within the few minutes for which an address issued
 *    before the dump was valid.
 * A live snapshot row with the id, on any storage, outranks both.
 */
export async function loadEndedSnapshotIds(
  identity: BackupGcStorageIdentity,
  unrecorded: ReadonlyMap<string, { manifestItem: BackupObjectListing | null }>,
  givenUpIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const ended = new Set<string>();
  const unrecordedIds = [...unrecorded.keys()];
  for (let i = 0; i < unrecordedIds.length; i += 1000) {
    const chunk = unrecordedIds.slice(i, i + 1000);
    const retired = await db
      .select({ snapshotId: backupSnapshotRetirements.snapshotId })
      .from(backupSnapshotRetirements)
      .where(and(
        inArray(backupSnapshotRetirements.snapshotId, chunk),
        eq(backupSnapshotRetirements.orgId, identity.orgId),
        inArray(backupSnapshotRetirements.configId, identity.configIds),
        ne(backupSnapshotRetirements.storageIdentity, identity.key),
        isNull(backupSnapshotRetirements.sweptAt),
      ));
    const over = new Set(retired.map((row) => row.snapshotId));
    const givenUp = chunk.filter((id) => givenUpIds.has(id));
    const issued = givenUp.length === 0 ? [] : await db
      .select({ snapshotId: backupStorageSessions.reservationSnapshotId, until: max(backupStorageSessions.urlHorizonAt) })
      .from(backupStorageSessions)
      .where(inArray(backupStorageSessions.reservationSnapshotId, givenUp))
      .groupBy(backupStorageSessions.reservationSnapshotId);
    for (const { snapshotId, until } of issued) {
      const written = snapshotId === null ? null : unrecorded.get(snapshotId)?.manifestItem?.lastModified;
      if (snapshotId !== null && until && written && written.getTime() <= new Date(until).getTime()) over.add(snapshotId);
    }
    if (over.size === 0) continue;
    const live = await db.select({ snapshotId: backupSnapshots.snapshotId }).from(backupSnapshots)
      .where(inArray(backupSnapshots.snapshotId, [...over]));
    for (const row of live) over.delete(row.snapshotId);
    for (const id of over) ended.add(id);
  }
  return ended;
}

type KeptRefs = { ids: Set<string>; refs: LiveKeyBuilder } | MarkFailure;

/**
 * What the backups in `snapshotIds` use outside their own folders. One set for
 * a listed key root, shared by the units of all organizations on the storage:
 * each backup is read once, by the first unit that needs it, and references a
 * later unit did not ask for only keep more. A manifest that cannot be read
 * stops every unit of the root, since what it uses is not known.
 */
export async function keptBackupReferences(
  storage: RootedStorage, snapshotIds: ReadonlySet<string>, runHash: GcRunHasher | null, cache: { current: KeptRefs | null },
  deadlineMs?: number,
): Promise<LiveKeySet | null> {
  if (snapshotIds.size === 0) return null;
  if (cache.current instanceof MarkFailure) throw cache.current;
  const budget = resolveBackupGcLiveSetMaxBytes();
  const known = cache.current
    ?? { ids: new Set<string>(), refs: runHash ? new HashedLiveKeySet(budget, runHash) : new ExactLiveKeySet(budget) };
  cache.current = known;
  for (const snapshotId of snapshotIds) {
    if (known.ids.has(snapshotId)) continue;
    const marked = await markLiveBackupObjects(
      storage, [snapshotId], new ExternalRefBuilder(known.refs, bareSnapshotKey(snapshotId)), undefined, undefined, deadlineMs,
    );
    if (marked instanceof MarkFailure) {
      cache.current = marked;
      throw marked;
    }
    known.ids.add(snapshotId);
  }
  known.refs.seal();
  return known.refs;
}

/** Per-identity DB writes applied in ONE short system context, per §3.7 — always AFTER every storage call for this identity has already returned. */
async function applyIdentityGcWriteBacks(
  identity: { key: string },
  writeBacks: { retiredSweptIds: string[]; selfHealRowIds: string[] },
): Promise<void> {
  if (writeBacks.retiredSweptIds.length === 0 && writeBacks.selfHealRowIds.length === 0) return;
  await withSystemDbAccessContext(async () => {
    const sweptSnapshotIds: string[] = [];
    for (const retirementId of writeBacks.retiredSweptIds) {
      const [row] = await db.update(backupSnapshotRetirements).set({ sweptAt: new Date() })
        .where(eq(backupSnapshotRetirements.id, retirementId))
        .returning({ snapshotId: backupSnapshotRetirements.snapshotId });
      if (row?.snapshotId) sweptSnapshotIds.push(row.snapshotId);
    }
    // A retired id whose prefix is confirmed gone is tombstoned for good.
    await tombstoneRetiredReservations(sweptSnapshotIds);
    if (writeBacks.selfHealRowIds.length > 0) {
      // P1 fix: heal by PRIMARY ROW ID, guarded by storage_identity IS NULL —
      // matching on snapshot_id alone could re-stamp a DIFFERENT identity's
      // row sharing the same agent-generated snapshot id; the IS NULL guard
      // also protects against re-stamping a row a concurrent run just healed.
      await db
        .update(backupSnapshots)
        .set({ storageIdentity: identity.key })
        .where(and(inArray(backupSnapshots.id, writeBacks.selfHealRowIds), isNull(backupSnapshots.storageIdentity)));
    }
  });
}

async function pruneSweptRetirements(nowMs: number): Promise<void> {
  await withSystemDbAccessContext(async () => {
    const cutoff = new Date(nowMs - 30 * 24 * 60 * 60 * 1000);
    const deletedRows = await db
      .delete(backupSnapshotRetirements)
      .where(and(isNotNull(backupSnapshotRetirements.sweptAt), lt(backupSnapshotRetirements.sweptAt, cutoff)))
      .returning({ id: backupSnapshotRetirements.id });
    if (deletedRows.length > 0) console.log(`[BackupGC] Pruned ${deletedRows.length} swept retirement row(s) older than 30 days`);
  });
}

// Acceptance measurements only. Never retain a live set or its salt here.
export const __testing: {
  lastMarkStats?: { size: number; chargedBytes: number; peakChargedBytes: number };
} = {};

/**
 * Test seams for the GC/erasure race scenarios (backupErasureFence.integration.test.ts).
 * Never set in production code.
 */
export const __backupGcTestHooks: {
  /** Before an (identity, org) unit loads its ownership state. */
  beforeIdentityState?: (identity: BackupGcStorageIdentity) => Promise<void>;
  /** After the unit has read its erasure fences, before it sweeps. */
  afterFenceRead?: (identity: BackupGcStorageIdentity) => Promise<void>;
} = {};

// Only the sweep maintains the persistent cache and its retry schedule.
type FenceRefCache = Map<string, Set<string> | 'unresolved' | MarkFailure>;

/**
 * Keys referenced by erasure-fenced snapshots on one physical identity,
 * OUTSIDE each snapshot's own prefix. A fenced snapshot is never a sweep group
 * of any org (it is foreign-owned), so keys under its own prefix are already
 * safe; but its manifests can reference objects under OTHER prefixes — an
 * incremental points into its older bases, and a base may be a row-less
 * legacy prefix nobody fenced. The org that owned the snapshot used to keep
 * those alive by marking it as a root; with that org gone, every sweep on the
 * identity protects them instead.
 *
 * Each fenced manifest is read ONCE per identity and its out-of-prefix keys
 * stored (backup_erasure_fence_refs); later runs use the stored set and make
 * no storage request. A manifest that cannot be read is recorded with an
 * exponential retry backoff and reported as unresolved — the caller defers
 * all deletion on the identity while any are unresolved, rather
 * than failing every sibling sweep. Only fenced ids whose manifest is in THIS
 * run's listing are considered (no manifest, nothing referenced). `cache`
 * carries results across the orgs sharing one physical identity in a run.
 */
async function resolveErasureFencedReferences(
  storage: RootedStorage,
  physicalKey: string,
  fencedSnapshotIds: Iterable<string>,
  groups: Map<string, BackupGcSnapshotSummary>,
  cache: FenceRefCache,
  nowMs: number,
  // #7081: the root each fenced id's targets record (NULL = legacy, see
  // erasureTargetKeyRoot). A fenced manifest is read only under its own
  // root; one with an unreadable or ambiguous root stays unresolved.
  fenceRoots: ReadonlyMap<string, ReadonlyArray<{ keyLayout: unknown; keyPrefix: unknown }>>,
  deadlineMs: number | undefined,
  persistReferences: boolean,
): Promise<{ liveKeys: Set<string>; unresolved: string[] }> {
  const fencedIds = [...new Set(fencedSnapshotIds)];
  for (const id of fencedIds) {
    const prior = cache.get(id);
    if (prior instanceof MarkFailure) throw prior;
  }
  const listed = fencedIds.filter((id) => groups.get(id)?.manifestItem && !cache.has(id));
  const pending: string[] = [];
  for (const snapshotId of listed) {
    // A fenced id with no root entry was never fenced by these rows: unresolved.
    const targetRoots = (fenceRoots.get(snapshotId) ?? []).map(erasureTargetKeyRoot);
    const rootIds = new Set(targetRoots.map((r) => (r ? keyRootId(r) : null)));
    if (rootIds.has(null) || rootIds.size !== 1) {
      const message = '[BackupGC] Erasure-fenced snapshot has no single readable key root, all deletes on this identity deferred';
      const fields = { identity: physicalKey, snapshotId };
      console.error(message, fields);
      captureException(Object.assign(new Error(message), fields));
      cache.set(snapshotId, 'unresolved');
      continue;
    }
    // Fenced under another root: the group listed here is not that
    // snapshot's prefix (it stays protected as foreign); nothing to read.
    if (!rootIds.has(keyRootId(storage.root))) {
      cache.set(snapshotId, new Set());
      continue;
    }
    pending.push(snapshotId);
  }
  if (pending.length > 0) {
    const stored = await withSystemDbAccessContext(() => loadFenceRefs(physicalKey, pending));
    for (const snapshotId of pending) {
      const row = stored.get(snapshotId);
      if (row?.state === 'resolved') {
        cache.set(snapshotId, new Set(row.referencedKeys));
        continue;
      }
      if (row?.state === 'unreadable' && row.nextAttemptAt && row.nextAttemptAt.getTime() > nowMs) {
        cache.set(snapshotId, 'unresolved');
        continue;
      }
      // No origin guard: an erased org's snapshot is never restored again,
      // so its references only need protecting under its own root.
      const collector = new ExternalRefCollector(resolveBackupGcLiveSetMaxBytes(), bareSnapshotKey(snapshotId));
      const marked = await markLiveBackupObjects(storage, [snapshotId], collector, undefined, undefined, deadlineMs);
      if (marked instanceof MarkFailure) {
        // Only units depending on this fence must defer. Retry next run
        // without persisting an unreadable-object backoff or partial refs.
        if (marked.reason instanceof ManifestBudgetError) {
          cache.set(snapshotId, marked);
          throw marked;
        }
        if (!persistReferences) {
          cache.set(snapshotId, 'unresolved');
          continue;
        }
        const attempts = await withSystemDbAccessContext(() =>
          recordFenceRefsUnreadable(physicalKey, snapshotId, 'manifest fetch/parse failed', nowMs));
        const message = '[BackupGC] Erasure-fenced manifest unreadable, all deletes on this identity deferred';
        const fields = { identity: physicalKey, snapshotId, attempts };
        console.error(message, fields);
        captureException(Object.assign(new Error(message), fields));
        cache.set(snapshotId, 'unresolved');
        continue;
      }
      const outside = [...marked.keys];
      if (persistReferences) await withSystemDbAccessContext(() => recordFenceRefsResolved(physicalKey, snapshotId, outside));
      cache.set(snapshotId, marked.keys);
    }
  }
  const liveKeys = new Set<string>();
  const unresolved: string[] = [];
  for (const snapshotId of fencedIds) {
    const entry = cache.get(snapshotId);
    if (entry === 'unresolved') unresolved.push(snapshotId);
    else if (entry instanceof Set) for (const key of entry) liveKeys.add(key);
  }
  return { liveKeys, unresolved };
}

export function otherRecordedRoots(keyRoots: IdentityKeyRoots, snapshotId: string, rootId: string) {
  return [...(keyRoots.rootIdsBySnapshotId.get(snapshotId) ?? [])].filter((id) => id !== rootId);
}

/**
 * Rule 10: an org's unit runs under a root when the org has a row recorded
 * under it on this identity, or its destination writes new snapshots there
 * (the mint root: `<prefix>` for an S3 destination with a valid prefix, the
 * legacy root otherwise). An org with an unprefixed destination therefore
 * always runs under the legacy root; an org whose destination has a prefix
 * runs under the legacy root only while it still has rows recorded there, so
 * a prefix-scoped credential never lists the bucket root on its account.
 */
export function orgRunsUnderRoot(
  identity: BackupGcStorageIdentity,
  root: SnapshotKeyRoot,
  keyRoots: Pick<IdentityKeyRoots, 'orgIdsByRootId'>,
): boolean {
  const rootId = keyRootId(root);
  if (keyRoots.orgIdsByRootId.get(rootId)?.has(identity.orgId)) return true;
  const writes = resolveMintKeyRoot(identity.provider, asRecord(identity.providerConfig));
  return writes.ok && keyRootId(writes.root) === rootId;
}

/** Key of `listedIdsByIdentityKey`: one physical identity's listing of one key root. */
function listedIdsKey(identityKey: string, root: SnapshotKeyRoot): string {
  return `${identityKey}::${keyRootId(root)}`;
}

/** Key of `listedIdsByIdentityKey` for a local destination: its own directory's listing of one key root. */
function localListedIdsKey(orgId: string, configId: string, root: SnapshotKeyRoot): string {
  return `local\u0000${orgId}\u0000${configId}::${keyRootId(root)}`;
}

/**
 * Fenced recovery-media keys are physical; the live set is logical. Each key
 * is kept as is and, when it lies under this root, also in its logical form.
 * (Recovery media never lives under `snapshots/`, so today neither form can
 * match a listed key; this keeps the fence exact if that ever changes.)
 */
function fencedObjectKeysUnderRoot(objectKeys: Iterable<string>, root: SnapshotKeyRoot): string[] {
  const out: string[] = [];
  for (const key of objectKeys) {
    out.push(key);
    if (root.layout === 'legacy_flat') continue;
    const logical = logicalKeyFrom(root, key);
    if (logical !== null) out.push(logical);
  }
  return out;
}

// Streams one snapshot's own prefix, handing each member key to `onItem`
// and returning a fresh summary of the group for the caller to compare
// against the root pass. Membership is re-checked with the SAME grouping
// rule as the root pass, so a provider that ignores or widens the prefix
// can never leak another group's key in.
//
// The group's bare key (if the root pass saw one) is replayed FIRST, from
// the root pass — the position S3's lexicographic order gave it before
// `snapshots/<id>/…` — so every per-group rule (candidates, the
// manifest-last count, the manifest-less age gate) sees the same members
// the pre-#6834 single listing did. A group with no keys below
// `snapshots/<id>/` in the root pass is not re-listed.
async function relistGroup(
  identity: GcUnitStorage,
  snapshotId: string,
  rootSummary: BackupGcSnapshotSummary,
  onItem: (item: BackupObjectListing) => void | Promise<void>,
  checkTime?: () => void,
): Promise<BackupGcSnapshotSummary> {
  const summary = emptySnapshotSummary();
  const bareKey = bareSnapshotKey(snapshotId);
  if (rootSummary.bareItem) {
    foldIntoSnapshotSummary(summary, snapshotId, rootSummary.bareItem);
    const pending = onItem(rootSummary.bareItem);
    if (pending) await pending;
  }
  if (!rootSummary.hasPathKeys) return summary;
  const pages = iterateRootedObjects(identity, `${BACKUP_SNAPSHOT_ROOT_DIR}/${snapshotId}`);
  try {
    for (;;) {
      // Only the storage read is classified as a re-list failure; an error
      // from the per-item logic below propagates unwrapped (and fails the
      // identity like any other sweep error) so it is never misreported as
      // a provider outage.
      let next: IteratorResult<BackupObjectListing[]>;
      try {
        next = await pages.next();
      } catch (error) {
        throw new BackupGcGroupRelistError(snapshotId, error);
      }
      if (next.done) break;
      checkTime?.();
      for (const item of next.value) {
        if (snapshotIdOfKey(item.key) !== snapshotId) continue;
        if (item.key === bareKey) continue; // already replayed from the root pass (a provider ignoring Prefix)
        foldIntoSnapshotSummary(summary, snapshotId, item);
        const pending = onItem(item);
        if (pending) await pending;
      }
    }
  } finally {
    // Ends the listing on every exit so it releases what it holds open
    // (local listings hold directory handles).
    await pages.return(undefined).catch(() => undefined);
  }
  return summary;
}

export async function listUnrootedCandidates(
  identity: GcUnitStorage, snapshotId: string, summary: BackupGcSnapshotSummary,
  liveSet: LiveKeySet, candidates: { offer(item: BackupObjectListing): void | Promise<void> }, checkTime?: () => void,
) {
  const manifestKey = backupSnapshotManifestKey(snapshotId);
  let nonManifestNonLiveCount = 0;
  const current = await relistGroup(identity, snapshotId, summary, (item) => {
    if (liveSet.has(item.key) || item.key === manifestKey) return;
    // A surviving root must remain readable, including after a failed
    // delete. Only a later manifest-less listing can reclaim its parts.
    if (summary.manifestItem && isManifestPartKey(snapshotId, item.key)) return;
    nonManifestNonLiveCount++;
    return candidates.offer(item);
  }, checkTime);
  return { current, nonManifestNonLiveCount };
}

export function remainingAfterDeletes(nonManifestNonLiveCount: number, selected: BackupObjectListing[], deletedKeys: string[]) {
  // v3 manifest-last rule: candidate only when NO deletable non-manifest
  // key remains — none failed, none capped, none skip-set-excluded. The
  // count covers EVERY non-manifest non-live key (skip-set and over-cap
  // ones included), so only a fully deleted set reaches zero.
  const selectedKeys = new Set(selected.map((c) => c.key));
  const deletedFromSelected = new Set(deletedKeys.filter((key) => selectedKeys.has(key))).size;
  const remainingNonManifest = nonManifestNonLiveCount - deletedFromSelected;
  return remainingNonManifest;
}

/**
 * Every live snapshot a unit marks or must account for; see the fields of
 * loadIdentityGcState's result for who they are. `otherOrgConfigIds`: the
 * configurations of other orgs that map to the same storage.
 */
export function readGcLiveRows(identity: BackupGcStorageIdentity, root: SnapshotKeyRoot, otherOrgConfigIds: string[]) {
  const perConfiguration = isPerConfigurationStorage(identity.provider);
  const unitConfigId = identity.configIds[0]!;
  // One statement for own and other orgs' rows: a device moving out or back
  // while it runs is in the answer either way.
  return db
    .select({
      snapshotId: backupSnapshots.snapshotId,
      storageIdentity: backupSnapshots.storageIdentity,
      configId: backupSnapshots.configId,
      otherOrg: perConfiguration
        ? sql<boolean>`${backupSnapshots.orgId} <> ${identity.orgId}::uuid`
        : sql<boolean>`(${backupSnapshots.orgId} <> ${identity.orgId}::uuid OR ${backupSnapshots.storageIdentity} IS NULL)`,
    })
    .from(backupSnapshots)
    .where(and(
      perConfiguration
        ? eq(backupSnapshots.configId, unitConfigId)
        : or(
          and(
            eq(backupSnapshots.storageIdentity, identity.key),
            or(
              eq(backupSnapshots.orgId, identity.orgId),
              inArray(backupSnapshots.configId, identity.configIds),
              notInArray(backupSnapshots.integrityStatus, [...ATTESTING_HELPER_STATUSES]),
            ),
          ),
          and(isNull(backupSnapshots.storageIdentity), inArray(backupSnapshots.configId, otherOrgConfigIds)),
        ),
      recordedUnderRoot(backupSnapshots, root),
    ));
}

export function readGcNullRows(configIds: string[], root: SnapshotKeyRoot) {
  return db
    .select({ id: backupSnapshots.id, snapshotId: backupSnapshots.snapshotId })
    .from(backupSnapshots)
    .where(and(
      isNull(backupSnapshots.storageIdentity),
      inArray(backupSnapshots.configId, configIds),
      recordedUnderRoot(backupSnapshots, root),
    ));
}

export async function loadGcDestinations() {
  const unattributedRows = await db.select({ id: backupSnapshots.id }).from(backupSnapshots).where(isNull(backupSnapshots.configId));
  const destinations = await db
    .select({ id: backupConfigs.id, orgId: backupConfigs.orgId, provider: backupConfigs.provider, providerConfig: backupConfigs.providerConfig })
    .from(backupConfigs);
  const identitiesInner = groupBackupConfigsByStorageIdentity(destinations);
  const identityKeysOnly = new Set([...identitiesInner.values()].map((i) => i.key));
  const unreachable = await logUnreachableStorageIdentities(identityKeysOnly);
  return { unattributedRows, identitiesInner, identityKeysOnly, unreachable };
}

export async function loadSnapshotOwners(identityKeys: string[]) {
  const snapshotOwnersByIdentityKey = new Map<string, Map<string, string>>();
  if (identityKeys.length > 0) {
    const liveRows = await db
      .select({ storageIdentity: backupSnapshots.storageIdentity, snapshotId: backupSnapshots.snapshotId, orgId: backupSnapshots.orgId })
      .from(backupSnapshots)
      .where(inArray(backupSnapshots.storageIdentity, identityKeys));
    const retiredRows = await db
      .select({ storageIdentity: backupSnapshotRetirements.storageIdentity, snapshotId: backupSnapshotRetirements.snapshotId, orgId: backupSnapshotRetirements.orgId })
      .from(backupSnapshotRetirements)
      .where(inArray(backupSnapshotRetirements.storageIdentity, identityKeys));
    for (const row of [...liveRows, ...retiredRows]) {
      if (row.storageIdentity === null) continue;
      let owners = snapshotOwnersByIdentityKey.get(row.storageIdentity);
      if (!owners) {
        owners = new Map();
        snapshotOwnersByIdentityKey.set(row.storageIdentity, owners);
      }
      if (!owners.has(row.snapshotId)) owners.set(row.snapshotId, row.orgId);
    }
  }
  return snapshotOwnersByIdentityKey;
}

export async function loadGcLayoutBlocks(identitiesInner: Map<string, BackupGcStorageIdentity>, identityKeys: string[]) {
  // Snapshot key-layout barrier: every row (any org, any identity string,
  // or none yet) whose object-key layout this server does not understand.
  // Its objects cannot be told apart from unreferenced ones in a listing,
  // so the physical identity it lives on is not swept at all this run.
  // A row is attributed both to its recorded identity and to the identity
  // its configuration maps to now (NULL identity, or a stale string left
  // by a config edit). Only offending rows are returned.
  const layoutBlockedIdentityKeys = new Set<string>();
  if (identityKeys.length > 0) {
    const identityKeyByConfigId = new Map<string, string>();
    for (const identity of identitiesInner.values()) {
      for (const configId of identity.configIds) identityKeyByConfigId.set(configId, identity.key);
    }
    const unsupportedLayoutRows = await db
      .select({ storageIdentity: backupSnapshots.storageIdentity, configId: backupSnapshots.configId, keyLayout: backupSnapshots.keyLayout })
      .from(backupSnapshots)
      // The redundant `<> 'legacy_flat'` lets the planner use the partial
      // index instead of scanning every snapshot row each run.
      .where(and(
        sql`${backupSnapshots.keyLayout} <> 'legacy_flat'`,
        notInArray(backupSnapshots.keyLayout, [...GC_SUPPORTED_KEY_LAYOUTS]),
      ));
    for (const row of unsupportedLayoutRows) {
      if (isGcSupportedKeyLayout(row.keyLayout)) continue;
      if (row.storageIdentity !== null) layoutBlockedIdentityKeys.add(row.storageIdentity);
      const configKey = row.configId ? identityKeyByConfigId.get(row.configId) : undefined;
      if (configKey) layoutBlockedIdentityKeys.add(configKey);
    }
  }
  return layoutBlockedIdentityKeys;
}

export async function gcAliases(identities: Map<string, BackupGcStorageIdentity>, unreachableIdentityKeys: string[]) {
  // Coarse signature per CURRENT identity, computed once (used by both the
  // current-vs-current collision check and the current-vs-stale alias check).
  const coarseByKey = new Map<string, CoarseStorageSignature>();
  for (const identity of identities.values()) {
    coarseByKey.set(identity.key, await coarseStorageSignatureFromKey(identity.key));
  }

  const suspiciousIdentityKeys = detectSuspiciousStorageIdentityCollisions(identities, coarseByKey);
  if (suspiciousIdentityKeys.size > 0) {
    captureException(new Error(
      `[BackupGC] ${suspiciousIdentityKeys.size} storage identity/identities excluded this run: a cruder ` +
      `bucket+host comparison collapses identities normalizeStorageIdentity kept apart — likely an ` +
      `unhandled cosmetic config variant.`,
    ));
  }

  // Review round 1 (CRITICAL): a config edit can change the NORMALIZED
  // identity string while still pointing at the same physical bucket/
  // directory — old rows keep the old string, which logUnreachableStorageIdentities
  // reports but (until this fix) never acted on. Cross-checking every
  // identity we're about to sweep against the COARSE signature of every
  // unreachable (stale) identity catches this: a coarse match means "this
  // bucket/directory may still hold objects a stale identity string's rows
  // still reference", so that identity is forced into the deferred
  // (rooted-prefix-rule-only) path instead of reclaiming anything unrooted.
  const unreachableCoarseSignatures = new Set<string>();
  for (const staleKey of unreachableIdentityKeys) {
    unreachableCoarseSignatures.add((await coarseStorageSignatureFromKey(staleKey)).signature);
  }
  return { coarseByKey, suspiciousIdentityKeys, unreachableCoarseSignatures };
}

type GcState = Awaited<ReturnType<typeof loadIdentityGcState>>;

export async function loadGcFences(
  identity: BackupGcStorageIdentity, state: GcState, rootStorage: GcUnitStorage,
  groups: Map<string, BackupGcSnapshotSummary>, fencedRefsCache: FenceRefCache, nowMs: number, deadlineMs?: number,
  persistReferences = true,
) {
  const { root, key: physicalKey } = rootStorage;
  const fences = await withSystemDbAccessContext(() => loadBackupErasureFences(groups.keys()));
  await __backupGcTestHooks.afterFenceRead?.(identity);
  // Ids this org still holds a live row for: an id fenced by this org's
  // OWN (aborted) erasure stays this org's to decide while that row
  // exists — see fencedIdsForeignTo.
  const unitOwnedSnapshotIds = new Set([
    ...state.retainedSnapshotIds,
    ...state.retiredSnapshotIds.keys(),
    ...state.nullIdentityRows.map((r) => r.snapshotId),
  ]);
  const fencedForeignIds = fencedIdsForeignTo(fences.snapshotSubjects, identity.orgId, unitOwnedSnapshotIds);
  const fencedRefs = await resolveErasureFencedReferences(
    rootStorage, physicalKey, fences.snapshotSubjects.keys(), groups, fencedRefsCache, nowMs,
    fences.snapshotRoots, deadlineMs, persistReferences,
  );
  const fenceProtection = {
    unresolved: fencedRefs.unresolved.length > 0,
    extraLiveKeys: new Set([...fencedRefs.liveKeys, ...fencedObjectKeysUnderRoot(fences.objectKeys, root)]),
    // Re-reads the fences AND, for ids fenced by this org's own
    // erasure, whether the org still holds a live row NOW — the
    // unit's loaded state may predate an erasure that has since
    // deleted it. Fenced object keys are physical: candidates are
    // checked under both spellings.
    recheck: (snapshotIds: string[], objectKeys: string[]) => withSystemDbAccessContext(async () => {
      const logicalOf = new Map(objectKeys.map((key) => [physicalKeyFor(root, key), key]));
      const fresh = await loadBackupErasureFences(snapshotIds, [...new Set([...objectKeys, ...logicalOf.keys()])]);
      const ownFenced = [...fresh.snapshotSubjects].filter(([, subjects]) => subjects.has(identity.orgId)).map(([id]) => id);
      const stillOwned = await loadOrgLiveSnapshotIds(identity.orgId, ownFenced);
      const fencedKeys = new Set<string>();
      for (const key of fresh.objectKeys) {
        fencedKeys.add(key);
        const logical = logicalOf.get(key);
        if (logical !== undefined) fencedKeys.add(logical);
      }
      return {
        snapshotIds: fencedIdsForeignTo(fresh.snapshotSubjects, identity.orgId, stillOwned),
        objectKeys: fencedKeys,
      };
    }),
  };
  return { unitOwnedSnapshotIds, fencedForeignIds, fenceProtection, fencedRefs };
}

export async function gcUnitClaims(
  unit: GcUnitStorage, identity: BackupGcStorageIdentity, state: GcState, groups: Map<string, BackupGcSnapshotSummary>,
  snapshotOwnersByIdentityKey: Map<string, Map<string, string>>, reservationState: { protectedIds: Set<string> },
  fencedForeignIds: Set<string>, crossRootIds: Set<string>,
) {
  // A local unit's directory may be a mount of storage another
  // destination also uses. Every listed id that some record names and
  // that is not this configuration's own is left alone; a listed
  // manifest of any recorded snapshot is marked so its references
  // stay. Own rows recorded under another identity string are roots
  // only when their manifest is in this directory (otherwise left
  // alone); own rows under this identity must be here, as before.
  //
  // Another destination's live snapshot outranks this destination's
  // own retirement of the same id: the prefix is kept and the
  // retirement stays open (it is not confirmed swept this run).
  let unitRetainedSnapshotIds = state.retainedSnapshotIds;
  let unitRetiredSnapshotIds = state.retiredSnapshotIds;
  const otherDestinationIds = new Set<string>();
  if (isPerConfigurationStorage(identity.provider)) {
    const unitConfigId = identity.configIds[0]!;
    const ownLiveIds = new Set([
      ...state.retainedSnapshotIds,
      ...state.nullIdentityRows.map((r) => r.snapshotId),
    ]);
    const claims = await withSystemDbAccessContext(() => loadListedSnapshotClaims([...groups.keys()]));
    const listedRecordedRoots = new Set<string>();
    const heldRetirements = new Set<string>();
    for (const claim of claims) {
      const own = claim.orgId === identity.orgId && claim.configId === unitConfigId;
      if (own || ownLiveIds.has(claim.snapshotId)) continue;
      const ownRetired = state.retiredSnapshotIds.has(claim.snapshotId);
      // Another destination's retirement or reservation of an id this
      // destination retired: both want it gone, so this one proceeds.
      if (ownRetired && claim.kind !== 'snapshot') continue;
      otherDestinationIds.add(claim.snapshotId);
      if (ownRetired) heldRetirements.add(claim.snapshotId);
      if (claim.kind === 'snapshot' && groups.get(claim.snapshotId)?.manifestItem) listedRecordedRoots.add(claim.snapshotId);
    }
    if (heldRetirements.size > 0) {
      unitRetiredSnapshotIds = new Map([...state.retiredSnapshotIds].filter(([snapshotId]) => !heldRetirements.has(snapshotId)));
      console.warn(
        `[BackupGC] identity ${unit.label}: ${heldRetirements.size} retired snapshot(s) kept — another destination ` +
        `still records them as live (${[...heldRetirements].slice(0, 10).join(', ')})`,
      );
    }
    const elsewhere = new Set(state.retainedElsewhereIds);
    for (const snapshotId of elsewhere) {
      if (!groups.get(snapshotId)?.manifestItem) otherDestinationIds.add(snapshotId);
    }
    unitRetainedSnapshotIds = [
      ...state.retainedSnapshotIds.filter((snapshotId) => !elsewhere.has(snapshotId) || groups.get(snapshotId)?.manifestItem),
      ...listedRecordedRoots,
    ];
  }

  const owners = snapshotOwnersByIdentityKey.get(identity.key);
  const foreignOwnedSnapshotIds: ReadonlySet<string> = new Set([
    ...(owners
      ? [...owners].filter(([, ownerOrgId]) => ownerOrgId !== identity.orgId).map(([snapshotId]) => snapshotId)
      : []),
    // Reserved / sealing / recently abandoned ids: skipped entirely,
    // exactly like another org's snapshot.
    ...reservationState.protectedIds,
    // Prefixes of an erased org: owned forever by the erasure record,
    // never this org's to reclaim (unless it is this org's own, still
    // live — see fencedIdsForeignTo).
    ...fencedForeignIds,
    // Rule 3: recorded under another key root.
    ...crossRootIds,
    // Local: recorded by another destination (or own rows whose
    // manifest is not in this directory).
    ...otherDestinationIds,
  ]);

  // Another org's live snapshot is marked by reading its manifest.
  // One whose manifest is not in the listing cannot be marked. It
  // cannot be restored either, so it does not block this unit, but
  // what it used is not known.
  const markedOtherOrgIds = state.otherOrgSnapshotIds.filter((id) => groups.get(id)?.manifestItem);
  const manifestMissing = state.otherOrgSnapshotIds.filter((id) => !groups.get(id)?.manifestItem);
  return { unitRetainedSnapshotIds, unitRetiredSnapshotIds, foreignOwnedSnapshotIds, markedOtherOrgIds, manifestMissing };
}

/**
 * Say which finished backups were kept because this database does not know
 * them, and which of them it lists under another storage address. Returns how
 * many there are. A failed lookup only shortens the message.
 */
async function reportUnrecordedBackups(byStorage: ReadonlyMap<string, ReadonlySet<string>>): Promise<number> {
  let total = 0;
  for (const [label, ids] of byStorage) {
    total += ids.size;
    let elsewhere = 0;
    try {
      const claims = await withSystemDbAccessContext(() => loadListedSnapshotClaims([...ids]));
      elsewhere = new Set(claims.filter((claim) => claim.kind === 'snapshot').map((claim) => claim.snapshotId)).size;
    } catch (error) {
      console.warn(`[BackupGC] identity ${label}: could not look up the backups without a record:`, error);
    }
    console.warn(
      `[BackupGC] identity ${label}: ${ids.size} finished backup(s) have no record under this storage address — kept, never ` +
      `deleted automatically (${[...ids].slice(0, 10).join(', ')}${ids.size > 10 ? ', …' : ''}). ` +
      (elsewhere > 0 ? `${elsewhere} of them are listed under another address: the configuration's endpoint was probably changed. ` : '') +
      'Otherwise another Breeze server may use this storage, or this database is older than the storage.',
    );
  }
  return total;
}

/**
 * Mark-and-sweep GC over every backup storage identity (provider + endpoint +
 * bucket, grouped across backupConfigs rows). Per-identity failure isolation:
 * one bad/unreachable identity never blocks GC for the others. Bounded total
 * deletes per run (BACKUP_GC_MAX_DELETES_PER_RUN, default 2000, 0 =
 * unlimited) — hitting the cap mid-run just stops cleanly; the sweep is
 * resumable by construction.
 *
 * Fail-closed on unattributed rows: a backup_snapshots row with a NULL
 * config_id can't be mapped to any storage identity, so we can't rule out
 * that its (unknown) objects live in a bucket we're about to sweep. Its mere
 * existence blocks the ENTIRE run.
 *
 * Name and signature deliberately unchanged from pre-D18 — W01's
 * backupWorker.ts call site depends on this exact export.
 */
export async function sweepUnreferencedBackupObjects(options: BackupGcRunOptions = {}): Promise<BackupGcResult> {
  __testing.lastMarkStats = undefined;
  // Pin mode and salt together before any awaits, including the root listing.
  const runHash = resolveBackupGcLiveSetMode() === 'hashed' ? createGcRunHasher() : null;
  const nowMs = Date.now();
  const graceMs = resolveBackupGcGraceMs();
  const orphanWindowMs = Math.max(resolveBackupOrphanManifestMaxAgeMs(), resolveBackupBaseLeaseMs() + graceMs);
  const manifestlessWindowMs = resolveBackupManifestlessPrefixMaxAgeMs();

  const {
    unattributedCount, identities, snapshotOwnersByIdentityKey, unreachableIdentities, unreachableIdentityKeys, layoutBlockedIdentityKeys,
  } =
    await withSystemDbAccessContext(async () => {
      const { unattributedRows, identitiesInner, identityKeysOnly, unreachable } = await loadGcDestinations();

      // For every DISTINCT physical identity two or more
      // orgs might share, this builds a snapshotId -> owning-orgId map from
      // the UNION of live (backup_snapshots) and not-yet-swept-retired
      // (backup_snapshot_retirements) rows on that identity, across every
      // org — one combined query per table, run here in system context
      // alongside the config load above, never touched again per-identity.
      // Each (identity, org) group below intersects this against its OWN
      // orgId to get the "not mine, skip entirely" set sweepStorageIdentity
      // needs; nothing here decides what gets deleted, it only tells each
      // org's independent sweep which listed groups are provably not its own.
      const identityKeys = [...identityKeysOnly];
      const snapshotOwnersByIdentityKey = await loadSnapshotOwners(identityKeys);

      const layoutBlockedIdentityKeys = await loadGcLayoutBlocks(identitiesInner, identityKeys);

      return {
        unattributedCount: unattributedRows.length,
        identities: identitiesInner,
        snapshotOwnersByIdentityKey,
        unreachableIdentities: unreachable.count,
        unreachableIdentityKeys: unreachable.keys,
        layoutBlockedIdentityKeys,
      };
    });

  await pruneSweptRetirements(nowMs);

  if (unattributedCount > 0) {
    // Ops-visible (console.error, not debug) and states the remediation:
    // nothing about this self-heals.
    const wedgeMessage =
      `[BackupGC] ${unattributedCount} backup_snapshots row(s) have no config_id — cannot attribute to a ` +
      `storage identity, so their objects could live in ANY bucket. Blocking ALL ${identities.size} identity ` +
      `sweep(s) this run (fail-closed). REMEDIATION REQUIRED: this does not self-heal — attribute the affected ` +
      `row(s) to the correct backup_configs.id, or confirm they're orphaned and delete the row(s), then GC will ` +
      `resume on its next run.`;
    console.error(wedgeMessage);
    captureException(new Error(wedgeMessage));
    console.log(`[BackupGC] Run complete: deleted 0 object(s), ${identities.size} identity/identities skipped`);
    return {
      deleted: 0, skippedIdentities: identities.size, blockedIdentities: 0,
      retiredSwept: 0, orphansSwept: 0, unrecordedKept: null, deferredIdentities: 0, unreachableIdentities,
      // Nothing was visited: keep the caller's place for the next run.
      ...(options.resumeCursor ? { resumeCursor: options.resumeCursor } : {}),
    };
  }

  const { coarseByKey, suspiciousIdentityKeys, unreachableCoarseSignatures } = await gcAliases(identities, unreachableIdentityKeys);

  // Snapshot id reservations, across EVERY organization: an id still being
  // written or sealed (or abandoned more recently than the orphan window) is
  // never a candidate on any identity, whoever's storage it sits in. Loaded
  // system-scoped — RLS visibility must not decide what is protected.
  const reservationState = await withSystemDbAccessContext(() => loadReservationGcState(nowMs, orphanWindowMs));
  // Snapshot ids present in each identity's fresh (pre-sweep) listing of
  // each key root (listedIdsKey), for confirming an abandoned prefix is gone
  // before its reservation is deleted.
  // A local destination's listing is keyed by its own organization and
  // configuration (localListedIdsKey): its directory is the only place its
  // reservations' prefixes can be.
  const listedIdsByIdentityKey = new Map<string, Set<string>>();

  let deleted = 0;
  let skippedIdentities = 0;
  let blockedIdentities = 0;
  let retiredSwept = 0;
  let orphansSwept = 0;
  // By storage and key root (one destination's directory for local): several
  // orgs' units list the same folders.
  const unrecordedByStorage = new Map<string, Set<string>>();
  let sawEveryStorage = true;
  let deferredIdentities = 0;
  const cap = resolveBackupGcMaxDeletesPerRun();
  let deletesRemaining = cap;
  let objectsDeferredByCap = 0;
  let groupsDeferredByCap = 0;
  // #7081 rule 3: ids protected because a row records them under another root.
  let crossRootProtected = 0;

  // Group the (identity, org) units of work back by their shared PHYSICAL
  // key. An MSP routinely points every one of its orgs' configs at one
  // shared bucket, and listing is the expensive part of a sweep — grouping
  // GC work per org must never turn into one full bucket listing per org
  // sharing it (root cause of the 2026-09-23 production OOM/long-GC-run
  // incident). Insertion order is preserved (Map iteration order = first-
  // seen order from `identities`), so run behavior/ordering is otherwise
  // unchanged from a single flat loop.
  // A local destination is listed from its own directory only (see
  // isPerConfigurationStorage), so it is never grouped with another unit.
  const identityGroupsByKey = new Map<string, BackupGcStorageIdentity[]>();
  for (const identity of identities.values()) {
    const groupKey = isPerConfigurationStorage(identity.provider)
      ? `${identityOrgMapKey(identity.key, identity.orgId)}\u0000${identity.configIds[0]}`
      : identity.key;
    const group = identityGroupsByKey.get(groupKey);
    if (group) group.push(identity);
    else identityGroupsByKey.set(groupKey, [identity]);
  }

  // #12061: start at the resume cursor (if it still names a unit) and wrap
  // around, so a run that stops early hands the rest to the next run instead
  // of revisiting the same first units every time.
  const groupEntries = [...identityGroupsByKey.entries()];
  // Old cursors name only a group. A v4 deadline cut can also name the
  // next unread (root, org) without putting either identifier in Redis.
  const [resumeGroup, resumeUnit] = options.resumeCursor?.split('.') ?? [];
  const resumeIndex = resumeGroup
    ? groupEntries.findIndex(([groupKey]) => backupGcResumeCursorFor(groupKey) === resumeGroup)
    : -1;
  const groupsInRunOrder = resumeIndex > 0
    ? [...groupEntries.slice(resumeIndex), ...groupEntries.slice(0, resumeIndex)]
    : groupEntries;
  let resumeCursor: string | undefined;
  let groupsStarted = 0;
  let retiredBacklog = false;

  sweepGroups: for (const [groupKey, orgIdentities] of groupsInRunOrder) {
    const physicalKey = orgIdentities[0]!.key;
    if (deletesRemaining <= 0) {
      console.log('[BackupGC] Deletion cap reached for this run — stopping cleanly; remaining identities resume next run');
      resumeCursor = backupGcResumeCursorFor(groupKey);
      sawEveryStorage = false;
      break;
    }
    if (groupsStarted > 0 && options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      console.log(
        `[BackupGC] Time budget spent after ${groupsStarted} of ${groupsInRunOrder.length} storage identities — ` +
        'stopping cleanly; the next run resumes at the next identity',
      );
      resumeCursor = backupGcResumeCursorFor(groupKey);
      sawEveryStorage = false;
      break;
    }
    groupsStarted++;

    if (suspiciousIdentityKeys.has(physicalKey)) {
      sawEveryStorage = false;
      skippedIdentities += orgIdentities.length;
      continue;
    }

    if (layoutBlockedIdentityKeys.has(physicalKey)) {
      sawEveryStorage = false;
      skippedIdentities += orgIdentities.length;
      const message =
        `[BackupGC] identity ${physicalKey}: unsupported_key_layout — a snapshot on this storage was written in an ` +
        `object-key layout this server cannot read; sweep skipped for every organization on it (fail-closed). ` +
        `Update the server before storage on this identity is reclaimed again.`;
      console.error(message);
      captureException(new Error(message));
      continue;
    }

    // Representative for calls that only need SOME valid provider/
    // providerConfig against this physical location — the actual bucket
    // listing below, and the coarse-signature/provider-support checks that
    // depend only on the physical key, never on which org's config supplied
    // the credentials.
    const representative = orgIdentities[0]!;

    if (!BACKUP_GC_SUPPORTED_PROVIDERS.has(representative.provider)) {
      skippedIdentities += orgIdentities.length;
      console.warn(
        `[BackupGC] Identity ${physicalKey}: provider '${representative.provider}' has no GC listing support — skipping (fail-closed)`,
      );
      continue;
    }

    // Review round 1 (CRITICAL): defer, don't reclaim, on an identity that
    // coarsely aliases a STALE (unreachable) identity — see the comment on
    // unreachableCoarseSignatures above.
    const identityCoarse = coarseByKey.get(physicalKey) ?? { signature: physicalKey };
    const aliasDeferred = unreachableCoarseSignatures.has(identityCoarse.signature);

    // #7081 — KEY ROOTS. A storage identity holds one `snapshots/` tree per
    // key root: `snapshots/` for the legacy root and `<P>/snapshots/` for each
    // prefixed root (disjoint by construction, I3). The sweep runs once per
    // (identity, root, org) unit, under these rules:
    //  1. Each root is listed once per physical identity, through a storage
    //     view that maps every listed key back to its LOGICAL key
    //     (backupRootedStorage.ts); a key that does not map back aborts that
    //     root. Summaries, marking and every age rule then run on logical
    //     keys exactly as before, and every fetch / delete goes to the root's
    //     physical keys only.
    //  2. Retained snapshots, retirements and NULL-identity rows are filtered
    //     to the unit's root (loadIdentityGcState). Reservations and fences
    //     protect ids across roots; only their proof of absence (rule 6) and
    //     manifest reads (rule 8) are per root.
    //  3. Cross-root protection: an id listed under root R that any row on
    //     the identity records under another root is never deleted under R;
    //     it is logged per id and reported once per run.
    //  4. A row whose recorded root this server cannot read, or a prefixed
    //     root on a destination other than S3, skips the whole identity
    //     (`key_root_invalid`), like an unsupported layout.
    //  5. A reference, in the manifest of a snapshot a row makes restorable,
    //     into an origin not recorded under the marking root (or with no
    //     recorded root, under a prefixed root) stops the sweep of the
    //     identity for the rest of the run (`cross_root_reference`). It is
    //     detected while marking, so prefixed roots are swept before the
    //     legacy root: a prefixed run referencing a legacy base is caught
    //     before the legacy root is touched (units already swept are not
    //     undone). Row-less manifests (orphans) and erasure-fenced ones are
    //     not checked: neither can become a restore point with such a chain.
    //     Chains never span roots (I4, enforced at dispatch and mint) and
    //     readers refuse such a chain, so this guards against a defect, not a
    //     supported state.
    //  6. Absence is proven only by a root's own listing: a retirement's
    //     swept_at and an abandoned reservation's release are decided only
    //     from the listing of the root the row records, and only when that
    //     listing succeeded (`listedIdsByIdentityKey` is keyed per root).
    //  7. Foreign-owner checks stay bucket-wide: the run-start owner map and
    //     `foreignOwnedSnapshotIds` cover every root of the physical identity.
    //  8. Erasure-fenced manifests are read under the root their fence
    //     records; an unreadable or ambiguous fence root stays unresolved.
    //  9. The run-wide deletion cap is checked before each unit; the
    //     failed-delete skip set is per root (the legacy root keeps the
    //     identity's own set); the helper-version gate is evaluated per unit.
    //     The coarse alias checks compare identities, which never include a
    //     prefix, so they are unchanged.
    // 10. An org's unit runs under a root only when the org has a row
    //     recorded there or writes there now (orgRunsUnderRoot), and the root
    //     is listed with such an org's destination, so an org whose
    //     credentials are scoped to its own prefix never lists or reads
    //     another org's root. A root no org is in scope for is not listed.
    // skipped/blocked/deferred counts are per (root, org) unit.
    let keyRoots: IdentityKeyRoots;
    try {
      keyRoots = await listIdentityKeyRoots({
        storageIdentity: physicalKey,
        nullIdentityConfigIds: orgIdentities.flatMap((identity) => identity.configIds),
      });
    } catch (error) {
      sawEveryStorage = false;
      skippedIdentities += orgIdentities.length;
      blockedIdentities += orgIdentities.length;
      console.error(`[BackupGC] Identity ${physicalKey}: key roots could not be read — isolated, other identities proceed:`, error);
      reportBlockedUnits('listing_failed', orgIdentities.length);
      continue;
    }
    const prefixedOnNonS3 = representative.provider !== 's3' && keyRoots.roots.some((root) => root.layout !== 'legacy_flat');
    if (keyRoots.invalid.length > 0 || prefixedOnNonS3) {
      sawEveryStorage = false;
      skippedIdentities += orgIdentities.length;
      const sample = keyRoots.invalid.slice(0, 5)
        .map((row) => `${row.source} ${row.snapshotId ?? '(no id)'} [${String(row.keyLayout)}, ${String(row.keyPrefix)}]`)
        .join(', ');
      const message =
        `[BackupGC] identity ${physicalKey}: key_root_invalid — ` +
        (keyRoots.invalid.length > 0
          ? `${keyRoots.invalid.length} row(s) record a storage key root this server cannot read (${sample})`
          : `a prefixed key root is recorded on a ${representative.provider} destination`) +
        '; sweep skipped for every organization on it (fail-closed).';
      console.error(message);
      captureException(new Error(message));
      continue;
    }

    const rootsInSweepOrder = [
      ...keyRoots.roots.filter((root) => root.layout !== 'legacy_flat'),
      ...keyRoots.roots.filter((root) => root.layout === 'legacy_flat'),
    ];
    // Rule 10: the orgs whose units run under each root, in identity order.
    const batches = rootsInSweepOrder.map(root => ({
      root,
      units: orgIdentities.filter(identity => orgRunsUnderRoot(identity, root, keyRoots)),
    })).filter(batch => batch.units.length > 0);
    const unitToken = (root: SnapshotKeyRoot, identity: BackupGcStorageIdentity) =>
      backupGcResumeCursorFor(identityOrgMapKey(keyRootId(root), identity.orgId));
    // Rule 5 requires every prefixed unit to mark in this run before a
    // legacy sweep. If a legacy batch runs, restart the whole group even
    // for a prefixed cursor, which could skip an earlier mark. Only groups
    // without a legacy sweep can safely resume at the unread suffix.
    const sweepsLegacy = batches.some(batch => batch.root.layout === 'legacy_flat');
    if (!sweepsLegacy && groupsStarted === 1 && resumeIndex >= 0 && resumeUnit) {
      for (const [index, batch] of batches.entries()) {
        const start = batch.units.findIndex(identity => unitToken(batch.root, identity) === resumeUnit);
        if (start < 0) continue;
        batches.splice(0, index);
        sawEveryStorage = false;
        batch.units = batch.units.slice(start);
        break;
      }
    }
    const unitsTotal = batches.reduce((n, batch) => n + batch.units.length, 0);
    let unitsAccounted = 0;
    let identityStopped = false;
    let unitsStoppedEarly = false;

    for (const [batchIndex, { root, units: rootUnits }] of batches.entries()) {
      if (identityStopped) break;
      if (deletesRemaining <= 0) {
        console.log('[BackupGC] Deletion cap reached for this run — stopping cleanly; remaining identities resume next run');
        sawEveryStorage = false;
        break;
      }
      const rootId = keyRootId(root);
      // Listed, and fenced manifests read, with an in-scope org's
      // destination: an org whose credentials are scoped to its own prefix
      // never lists another org's root.
      const rootStorage = gcUnitStorage(rootUnits[0]!, root);

      // ONE streamed listing pass for this physical key and root, reused
      // below by every org sharing it — see listStorageIdentityGroups().
      let groups: Map<string, BackupGcSnapshotSummary>;
      try {
        groups = await listStorageIdentityGroups(runHash, rootStorage);
      } catch (error) {
        skippedIdentities += rootUnits.length;
        unitsAccounted += rootUnits.length;
        // Not provisioned for API-side access (no BACKUP_LOCAL_ROOT, or no
        // directory for this destination): skipped, nothing read or deleted.
        // A directory that exists but cannot be used (a link, not a
        // directory, not accessible) is a fault and is reported below.
        const unavailable = apiLocalBackupUnavailableReason(error);
        if (unavailable === 'not_configured' || unavailable === 'missing') {
          console.warn(
            `[BackupGC] Identity ${rootStorage.label}: skipped — ` +
            (unavailable === 'not_configured'
              ? 'API-side local storage is not configured (BACKUP_LOCAL_ROOT)'
              : 'no API-side local storage directory for this destination'),
          );
          continue;
        }
        sawEveryStorage = false;
        blockedIdentities += rootUnits.length;
        console.error(`[BackupGC] Identity ${rootStorage.label}: listing failed — isolated, other identities proceed:`, error);
        reportBlockedUnits('listing_failed', rootUnits.length);
        continue;
      }

      listedIdsByIdentityKey.set(
        isPerConfigurationStorage(representative.provider)
          ? localListedIdsKey(rootUnits[0]!.orgId, rootUnits[0]!.configIds[0]!, root)
          : listedIdsKey(physicalKey, root),
        new Set(groups.keys()),
      );
      const fencedRefsCache: FenceRefCache = new Map();
      const keptRefsCache: { current: KeptRefs | null } = { current: null };
      // Over by the records of one organization's unit: its to reclaim, and perhaps gone already for the next.
      const endedForOther = new Set<string>();
      const originGuard = originGuardFor(root, keyRoots);

      // Rule 3: listed here, recorded under another root.
      const crossRootIds = new Set<string>();
      for (const snapshotId of groups.keys()) {
        const otherRoots = otherRecordedRoots(keyRoots, snapshotId, rootId);
        if (otherRoots.length === 0) continue;
        crossRootIds.add(snapshotId);
        console.warn(
          `[BackupGC] identity ${physicalKey} root ${rootId}: snapshot ${snapshotId} is recorded under root ` +
          `${otherRoots.join(', ')} — protected`,
        );
      }
      crossRootProtected += crossRootIds.size;

      for (const [unitIndex, identity] of rootUnits.entries()) {
        if (deletesRemaining <= 0) {
          console.log('[BackupGC] Deletion cap reached for this run — stopping cleanly; remaining identities resume next run');
          sawEveryStorage = false;
          break;
        }
        unitsAccounted++;
        const unit = gcUnitStorage(identity, root);
        let identityDeferred = false;
        let stateRead = false;

        try {
          await __backupGcTestHooks.beforeIdentityState?.(identity);
          const otherOrgConfigIds = [...identities.values()]
            .filter((other) => other.key === identity.key && other.orgId !== identity.orgId)
            .flatMap((other) => other.configIds);
          const state = await loadIdentityGcState(identity, nowMs, root, otherOrgConfigIds);

          // Erasure fences. Ordering rule: read AFTER every ownership read this
          // unit relies on (the run-start owner map and loadIdentityGcState just
          // above). Erasure commits its fences before deleting a single row
          // (services/backupErasureFence.ts), so a snapshot whose rows this unit
          // did not see was already fenced when those reads ran — and is
          // therefore visible here. Anything fenced after this read is caught by
          // the pre-delete recheck in sweepStorageIdentity.
          const { unitOwnedSnapshotIds, fencedForeignIds, fenceProtection, fencedRefs } = await loadGcFences(
            identity, state, rootStorage, groups, fencedRefsCache, nowMs, options.deadlineMs,
          );
          const fenceRefsDeferred = fenceProtection.unresolved;
          if (fenceRefsDeferred) {
            console.warn('[BackupGC] Reclamation deferred for unresolved erasure fences', {
              identity: unit.label,
              count: fencedRefs.unresolved.length,
              snapshotIds: fencedRefs.unresolved.slice(0, 10),
            });
          }
          identityDeferred = state.legacyHelper.deferred || aliasDeferred || fenceRefsDeferred;
          if (identityDeferred) deferredIdentities++; // counted once per unit regardless of how many reasons apply
          if (state.legacyHelper.deferred) {
            console.warn(`[BackupGC] identity ${unit.label}: reclamation deferred (legacy helper ${state.legacyHelper.deviceId} ${state.legacyHelper.version})`);
          }
          if (aliasDeferred) {
            // Review round 2 follow-up 4: escalate like suspiciousIdentityKeys —
            // this is the same "identity variant needs operator investigation"
            // class, and it will otherwise silently defer forever.
            const message =
              `[BackupGC] identity ${unit.label}: reclamation deferred — coarsely aliases a stale/unreachable ` +
              `identity (${identityCoarse.signature}); a config edit may have changed the identity string while ` +
              `still pointing at the same physical bucket/directory. Investigate before reclamation resumes.`;
            console.warn(message);
            captureException(new Error(message));
          }

          const { unitRetainedSnapshotIds, unitRetiredSnapshotIds, foreignOwnedSnapshotIds: foreignIds, markedOtherOrgIds, manifestMissing } =
            await gcUnitClaims(unit, identity, state, groups, snapshotOwnersByIdentityKey, reservationState, fencedForeignIds, crossRootIds);
          const foreignOwnedSnapshotIds: ReadonlySet<string> = new Set([...foreignIds, ...endedForOther]);
          // A local unit already leaves alone, or marks, whatever any record
          // names (above). An upload the server reserved and later gave up on
          // was never recorded as a snapshot, so none was built on it.
          const givenUp = new Set(reservationState.reclaimable.map((r) => r.snapshotId));
          let unattributedFolders: ReadonlySet<string> = new Set();
          if (!isPerConfigurationStorage(identity.provider)) {
            if (manifestMissing.length > 0) {
              console.warn(
                `[BackupGC] identity ${unit.label}: ${manifestMissing.length} live snapshot(s) of another organization have no ` +
                `manifest in this storage (${manifestMissing.slice(0, 10).join(', ')}); folders without a record are kept`,
              );
            }
            if (
              manifestMissing.length > 0 ||
              await unmarkedSnapshotsShareStorage(identity, otherOrgConfigIds, root, state.foreignConfigSnapshotIds)
            ) {
              unattributedFolders = new Set([...groups.keys()].filter((id) => !unitOwnedSnapshotIds.has(id) && !givenUp.has(id)));
            }
          }
          const unitRecordedIds = new Set([...unitOwnedSnapshotIds, ...unitRetainedSnapshotIds, ...markedOtherOrgIds]);
          const unrecorded = new Map([...groups].filter(([id, group]) =>
            group.manifestItem && !unitRecordedIds.has(id) && !foreignOwnedSnapshotIds.has(id)));
          const endedSnapshotIds = await withSystemDbAccessContext(() => loadEndedSnapshotIds(identity, unrecorded, givenUp));
          for (const id of endedSnapshotIds) { unrecorded.delete(id); endedForOther.add(id); }
          // Noted before anything is read or deleted: a unit that stops still says what it found.
          const storageLabel = isPerConfigurationStorage(identity.provider) ? unit.label : rootStorage.label;
          const kept = unrecordedByStorage.get(storageLabel) ?? new Set<string>();
          for (const id of unrecorded.keys()) kept.add(id);
          for (const id of endedSnapshotIds) kept.delete(id); // unknown to an earlier unit only
          if (kept.size > 0) unrecordedByStorage.set(storageLabel, kept);
          else unrecordedByStorage.delete(storageLabel);
          stateRead = true;
          // A reserved id with a manifest may be a finished backup whose result has not arrived.
          const reservedFinished = [...reservationState.protectedIds].filter((id) => groups.get(id)?.manifestItem && !crossRootIds.has(id));
          const keptRefs = await keptBackupReferences(
            unit, new Set([...unrecorded.keys(), ...reservedFinished]), runHash, keptRefsCache, options.deadlineMs,
          );

          const identityResult = await sweepStorageIdentity(
            unit, runHash, groups,
            [...unitRetainedSnapshotIds, ...markedOtherOrgIds],
            state.nullIdentityRows, unitRetiredSnapshotIds,
            foreignOwnedSnapshotIds,
            nowMs, deletesRemaining, graceMs, orphanWindowMs, manifestlessWindowMs,
            identityDeferred,
            fenceProtection,
            originGuard, options.deadlineMs, unattributedFolders, endedSnapshotIds, keptRefs,
          );

          if (identityResult.unresolvedNullIdentityCount > 0) {
            console.warn(
              `[BackupGC] identity ${unit.label}: deferred — ${identityResult.unresolvedNullIdentityCount} unresolved ` +
              `row(s) (snapshot ids: ${identityResult.unresolvedSnapshotIds.join(', ')})`,
            );
            if (!identityDeferred) deferredIdentities++; // avoid double-counting one identity across all deferral reasons
          }

          retiredBacklog ||= identityResult.retiredBacklog;
          deleted += identityResult.deleted;
          retiredSwept += identityResult.retiredSweptIds.length;
          orphansSwept += identityResult.orphansSwept;
          deletesRemaining -= identityResult.deletesUsed;
          objectsDeferredByCap += identityResult.objectsDeferredByCap;
          groupsDeferredByCap += identityResult.groupsDeferredByCap;

          await applyIdentityGcWriteBacks(identity, {
            retiredSweptIds: identityResult.retiredSweptIds,
            selfHealRowIds: identityResult.selfHealRowIds,
          });

          if (identityResult.deleted > 0) {
            console.log(`[BackupGC] Identity ${unit.label}: deleted ${identityResult.deleted} object(s)`);
          } else {
            console.debug(`[BackupGC] Identity ${unit.label}: 0 objects deleted`);
          }

          // #6834: a per-group re-list failed mid-sweep. The sweep already
          // stopped at that group; its deletions, cap usage and write-backs
          // above are accurate, so they are kept — but the identity is reported
          // exactly like any other failed sweep (the catch below).
          if (identityResult.relistFailure) {
            const failure = identityResult.relistFailure;
            skippedIdentities++;
            blockedIdentities++;
            console.error(
              `[BackupGC] Identity ${unit.label}: sweep stopped — ${failure.message}; later snapshot prefixes were not swept this run:`,
              failure.cause,
            );
            reportBlockedUnits('relist_failed');
          } else if (fenceRefsDeferred) {
            recordBackupGcUnit('deferred', 'fence_unresolved');
          } else {
            recordBackupGcUnit('swept', 'none');
          }
        } catch (error) {
          if (!stateRead) sawEveryStorage = false;
          const failure = error instanceof MarkFailure ? error.reason
            : error instanceof BackupGcLiveSetBudgetError ? 'live_set_budget' : 'sweep_error';
          if (failure instanceof ManifestBudgetError) {
            skippedIdentities++;
            if (!identityDeferred) deferredIdentities++;
            recordBackupGcUnit('deferred', failure.reason);
            if (failure.reason === 'run_deadline') {
              const sibling = rootUnits[unitIndex + 1];
              const nextBatch = batches[batchIndex + 1];
              const next = sibling ? unitToken(root, sibling)
                : nextBatch && unitToken(nextBatch.root, nextBatch.units[0]!);
              // At the end of a group, continue with the next group as
              // usual. The cut unit starts from scratch on its next pass.
              resumeCursor = next
                ? `${backupGcResumeCursorFor(groupKey)}.${next}`
                : backupGcResumeCursorFor(groupsInRunOrder[groupsStarted % groupsInRunOrder.length]![0]);
              sawEveryStorage = false;
              break sweepGroups;
            }
            continue;
          }
          // A sweep abort here is a fail-closed failure path — an unfetchable
          // or unparseable manifest, or a delete/other sweep error (a failed
          // per-snapshot re-list is reported above, not thrown; a failed ROOT
          // listing is caught once per physical key and root, above this
          // inner loop). Count it as BOTH skipped (broad "not swept" total)
          // and blocked (the distinct signal that unreclaimed storage, which
          // will not clear on its own, may be accumulating for this identity).
          skippedIdentities++;
          blockedIdentities++;
          if (error instanceof BackupGcCrossRootReferenceError) {
            // Rule 5: nothing more on this identity this run.
            identityStopped = true;
            sawEveryStorage = false;
            unitsStoppedEarly = true;
            const message =
              `[BackupGC] identity ${physicalKey}: ${error.message}. Sweep stopped for this identity for the rest of ` +
              `the run (fail-closed). A backup chain never spans key roots, so this is a defect to investigate before ` +
              `storage here is reclaimed again.`;
            console.error(message);
            reportBlockedUnits('cross_root');
            break;
          }
          console.error(`[BackupGC] Identity ${unit.label}: sweep failed — isolated, other identities proceed:`, error);
          reportBlockedUnits(failure);
        }
      }
    }
    // Units the stop above left unswept: reported like the failed unit.
    if (unitsStoppedEarly) {
      skippedIdentities += unitsTotal - unitsAccounted;
      blockedIdentities += unitsTotal - unitsAccounted;
      for (let i = unitsAccounted; i < unitsTotal; i++) recordBackupGcUnit('blocked', 'cross_root');
    }
  }

  if (crossRootProtected > 0) {
    // Constant text so repeat runs group as one issue; the count and ids are
    // in the log.
    const message =
      '[BackupGC] snapshot id(s) listed under one storage key root are recorded under another key root — ' +
      'protected, not swept (see the per-id warnings in the log).';
    console.error(`${message} Count this run: ${crossRootProtected}.`);
    captureException(new Error(message));
  }

  const unrecordedFound = await reportUnrecordedBackups(unrecordedByStorage);
  const unrecordedKept = sawEveryStorage ? unrecordedFound : null;

  // Abandoned ids past the orphan window whose prefix this run's listing no
  // longer shows (the previous run reclaimed it): the reservation goes, the
  // id is tombstoned. Re-checked at delete time.
  // #7081 rule 6: only the listing of the root the reservation records
  // proves its prefix gone; an unreadable root never does. A local
  // reservation is proved gone only by its own destination's directory, so
  // one without a configuration is never released here.
  const reclaimable = reservationState.reclaimable
    .filter((r) => {
      if (r.root === null) return false;
      const local = r.storageIdentity.startsWith('local::');
      if (local && !r.configId) return false;
      const key = local ? localListedIdsKey(r.orgId, r.configId!, r.root) : listedIdsKey(r.storageIdentity, r.root);
      return listedIdsByIdentityKey.get(key)?.has(r.snapshotId) === false;
    })
    .map((r) => r.snapshotId);
  if (reclaimable.length > 0) {
    try {
      const n = await withSystemDbAccessContext(() => reclaimAbandonedReservations(reclaimable));
      if (n > 0) console.log(`[BackupGC] Released ${n} abandoned snapshot id reservation(s) whose storage was reclaimed`);
    } catch (error) {
      console.error('[BackupGC] Could not release abandoned snapshot id reservations:', error);
      captureException(error instanceof Error ? error : new Error(String(error)));
    }
  }

  // This signal is separate from the sweep's metrics, result and cursor.
  // Even an unlimited sweep buffers only 5,000 candidates in one folder.
  if (deletesRemaining <= 0 || retiredBacklog || resumeCursor) options.onCapReached?.(cap);
  let capSummary = '';
  if (deletesRemaining <= 0) {
    capSummary = 'Deletion cap reached. ';
    if (objectsDeferredByCap > 0) {
      capSummary += `${objectsDeferredByCap} ${objectsDeferredByCap === 1 ? 'object remains' : 'objects remain'} in the last snapshot. `;
    }
    if (groupsDeferredByCap > 0) {
      capSummary += `Cleanup has yet to check ${groupsDeferredByCap} more ${groupsDeferredByCap === 1 ? 'snapshot' : 'snapshots'}. `;
    }
    if (objectsDeferredByCap || groupsDeferredByCap) capSummary += 'Cleanup continues next run. ';
    capSummary += 'Worker settings are BACKUP_GC_MAX_DELETES_PER_RUN (cap) and BACKUP_SNAPSHOT_CLEANUP_CRON (schedule). ';
  }

  console.log(
    `[BackupGC] Run complete. Deleted ${deleted} objects. Finished cleanup for ${retiredSwept} retired snapshots. ` +
    capSummary +
    `${orphansSwept} orphan(s) swept, ${unrecordedFound} unrecorded kept, ${skippedIdentities} identity/identities skipped, ${deferredIdentities} deferred, ` +
    `${unreachableIdentities} unreachable` + (blockedIdentities > 0 ? ` (${blockedIdentities} blocked — sweep failed fail-closed: manifest fetch/parse, listing, or delete; see errors above)` : ''),
  );

  return {
    deleted, skippedIdentities, blockedIdentities, retiredSwept, orphansSwept, unrecordedKept, deferredIdentities, unreachableIdentities,
    ...(resumeCursor !== undefined ? { resumeCursor } : {}),
  };
}
