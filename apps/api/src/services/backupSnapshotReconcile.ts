import { Readable } from 'node:stream';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { HypervBackupKind } from '@breeze/shared';
import { positiveIntEnv } from '../config/env';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { backupConfigs, backupJobs, backupSnapshots, backupSnapshotRetirements } from '../db/schema';
import { normalizeStorageIdentity } from '../jobs/backupRetention';
import type { ParsedBackupCommandResult } from '../routes/backup/resultSchemas';
import { applyBackupCommandResultToJob, LATE_RESULT_FENCE_REASON_PATTERN } from './backupResultPersistence';
import { canReconcileSnapshotSql } from './backupAutoSlice';
import { loadSnapshotIdClaims } from './backupSnapshotIdReservations';
import { captureException, captureMessage } from './sentry';
import { recordSnapshotFileIndex } from './backupMetrics';
import {
  BACKUP_SNAPSHOT_MANIFEST_KEY,
  BACKUP_SNAPSHOT_ROOT_DIR,
  backupSnapshotRootPrefix,
} from './backupSnapshotStorage';
import { ManifestScanError, scanManifest } from './backupManifestScanner';
import { ManifestBudgetError, manifestReadOptions, openManifestSource, type ManifestSource } from './backupManifestSource';
import {
  keyRootForNewSnapshot,
  keyRootId,
  LEGACY_FLAT_ROOT,
  sameKeyRoot,
  snapshotKeyRootOf,
  type SnapshotKeyRoot,
} from './backupKeyLayout';
import { iterateRootedObjects, openRootedObjectStream } from './backupRootedStorage';

/**
 * Orphaned-snapshot reconciliation (#3006).
 *
 * A backup run uploads `snapshots/<id>/manifest.json` plus `files/...` to the
 * customer's destination and only then sends its terminal result. When that
 * result is lost in transit (#3001 oversized IPC payload, #2998 helper death)
 * the job row never learns the snapshot ID, so nothing links the uploaded
 * objects to a restore point: the data is complete and paid-for but
 * unreachable through the product, and — because retention only ever looks at
 * `backup_snapshots` rows — it is neither restorable nor reaped.
 *
 * This service enumerates a destination's manifest-bearing snapshot prefixes
 * and adopts the unclaimed ones into `backup_snapshots` rows, which makes them
 * restorable AND visible to both retention phases (row-level expiry and the
 * mark-and-sweep object GC).
 *
 * TENANCY. The destination is a customer-owned bucket that Breeze does not
 * partition by org — snapshots are written under `snapshots/<id>/...` (under
 * the reservation's key prefix, when it has one) with no org or device
 * segment.
 * Enumerating it is therefore a cross-tenant read risk whenever two orgs point
 * their `backup_configs` at the same physical bucket. Four defences, in
 * order of strength:
 *
 *  1. The caller may only name a `configId` their OWN org owns (checked below
 *     against `backup_configs.org_id`), so they can never point reconcile at
 *     another tenant's destination.
 *  2. Adoption requires an existing `backup_jobs` row in the caller's org —
 *     `backup_snapshots.job_id` and `.device_id` are NOT NULL, so there is no
 *     way to manufacture a restore point without one. Claims are resolved in a
 *     SYSTEM db context precisely so a row owned by ANOTHER org is VISIBLE and
 *     can be refused; under the caller's own RLS context it would look
 *     unclaimed and get stolen. ANY foreign claim refuses the snapshot, even
 *     when one of our own jobs claims it too (see `foreignClaimed`).
 *  3. The claiming job must target THIS destination, so a restore point is
 *     never stamped with a config whose bucket does not hold the objects.
 *  4. If the destination's storage identity is shared with any other org's
 *     config, the weaker time-window matcher is disabled entirely — only exact
 *     `backup_jobs.snapshot_id` matches (which are unambiguous) are adopted.
 *     Sharing is tested on both `normalizeStorageIdentity` AND a cruder
 *     provider+bucket key, because the former only canonicalises the default
 *     AWS endpoint (see `coarseStorageIdentity`).
 */

/**
 * Job statuses a storage snapshot may be adopted into via an EXACT
 * `backup_jobs.snapshot_id` match.
 *
 * `completed` is included for one narrow, self-healing reason: adoption is not
 * atomic (`applyBackupCommandResultToJob` commits the job UPDATE before
 * inserting `backup_snapshots`), so a crash in between leaves a `completed`
 * job carrying a snapshot id with NO restore point — the #3006 failure mode
 * recurring inside its own fix, and unreachable forever if reconcile refused
 * to look at it again. A `completed` job is only ever treated as adoptable
 * when the snapshot has no `backup_snapshots` row at all (see the candidate
 * loop), which is precisely that half-written state; the write itself is an
 * upsert keyed on (jobId, snapshotId), so re-running is idempotent.
 *
 * `completed_with_errors` (#5396) is a `completed` run that counted file
 * failures; it can be half-written the same way and is adoptable on the same
 * terms (persistence keeps its status rather than laundering it to
 * `completed`).
 *
 * `cancelled` and `partial` are deliberately absent: a user cancel is a
 * decision to respect, and a `partial` job already recorded its own outcome.
 */
const ADOPTABLE_JOB_STATUSES = ['pending', 'running', 'failed', 'completed', 'completed_with_errors'] as const;

/**
 * Job statuses eligible for the WEAKER time-window matcher.
 *
 * Narrower than the exact-match set on purpose. `pending` is excluded because
 * a pending job was never dispatched to an agent (backupWorker sets
 * `running` + `started_at` at dispatch), so it cannot have written a snapshot
 * — and with both `started_at` and `completed_at` NULL its window would
 * degenerate to "everything ever written to this destination". `completed` is
 * excluded because without an exact id there is nothing to prove the
 * half-written state, so adopting would be a guess.
 */
const TIME_WINDOW_JOB_STATUSES = ['running', 'failed'] as const;

/**
 * Tolerance applied to both ends of a job's [startedAt, completedAt] window
 * when matching a manifest by write time. Covers agent/server clock skew and
 * the gap between the last upload and the reaper stamping completedAt.
 */
export const RECONCILE_TIME_WINDOW_SKEW_MS = 60 * 60 * 1000;

/**
 * Ceiling on an open-ended run window. A job still `running` has no
 * `completed_at`, and treating "now" as the end would let a job that hung
 * three weeks ago claim a snapshot written yesterday. The stale reaper kills
 * silent jobs long before this, so anything older is not a live run.
 */
export const RECONCILE_MAX_OPEN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How many snapshots one call may adopt. Adoption re-indexes the manifest's
 * full file list into `backup_snapshot_files` (a real backup can carry >100k
 * files), so this is a synchronous-request budget, not a policy limit — call
 * again to continue.
 */
export const RECONCILE_DEFAULT_LIMIT = 5;
export const RECONCILE_MAX_LIMIT = 25;

// Half of BACKUP_GC_ORPHAN_MANIFEST_MAX_AGE_MS's 9-day default (spec §3.4:
// "reconcile adopts an orphan only while its manifest is younger than half
// the window, so adoption and sweeping are disjoint by age").
// TODO(W02): replace with backupGcKnobs.ts's real orphan-window export once
// that module grows it — kept as a local literal here so this wave does not
// reach into a not-yet-defined W02 constant.
const RECONCILE_ORPHAN_HALF_WINDOW_MS = (9 * 24 * 60 * 60 * 1000) / 2;

/** `inArray` batch size — a destination can hold thousands of snapshots. */
const CLAIM_LOOKUP_CHUNK = 500;

export type BackupReconcileErrorCode =
  | 'config_not_found'
  | 'provider_unsupported'
  | 'destination_unreadable';

export class BackupReconcileError extends Error {
  constructor(
    readonly code: BackupReconcileErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'BackupReconcileError';
  }
}

export type ReconcileSkipReason =
  /** A `backup_snapshots` row already exists — this snapshot is restorable. */
  | 'already-restorable'
  /** Another org's job or snapshot row owns this snapshot ID. */
  | 'claimed-by-another-organization'
  /** Unclaimed, but the bucket is shared with another org — cannot attribute. */
  | 'shared-destination-ambiguous'
  /** No job in this org/config plausibly produced it. */
  | 'no-matching-job'
  /** More than one job matches its write time — refusing to guess. */
  | 'ambiguous-job-match'
  /** The owning job is cancelled/partial, or went terminal underneath us. */
  | 'job-not-adoptable'
  | 'invalid-coverage-kind'
  | 'seed-checkpoint'
  | 'seed-series-job'
  /** The owning job belongs to a different destination than the one scanned. */
  | 'job-on-another-config'
  /** The manifest could not be fetched, parsed, or did not match. */
  | 'manifest-unreadable'
  /** The manifest read fine but the restore-point write failed. */
  | 'adoption-failed'
  /** Adoption was skipped because the per-call limit was reached. */
  | 'limit-reached'
  /** D18 §3.3/§3.4: the storage identity has a retirement row for this id. */
  | 'retired'
  /** D18 §3.4: the manifest is older than half the orphan window — leave it
   *  for the sweep instead of racing it. */
  | 'orphan-too-old-for-adoption'
  /** The id is reserved to a backup that is still writing (brokered write). */
  | 'reserved-for-active-backup'
  /** D18 §3.1/§3.4: the manifest declares a baseSnapshotId with no live,
   *  unretired backup_snapshots row — its references may already dangle. */
  | 'base-missing'
  /** D18 §3.1 review fix: the claiming job's own late result was already
   *  rejected by backupResultPersistence.ts's late-result fence
   *  (errorLog contains publish_lease_expired or base_retired) — re-adopting
   *  it here would resurrect exactly what that fence exists to prevent. */
  | 'late-result-fenced'
  /** #7081: the snapshot was found under a key root other than the one its
   *  id is reserved under (or, under a prefixed root, has no reservation) —
   *  adopting it would record a root its objects do not live under. */
  | 'key-root-mismatch'
  /** #7081 (I4): the manifest's declared base is recorded under another key
   *  root, or one this server cannot read — chains never span roots. */
  | 'base-key-root-mismatch';

export type ReconcileCandidate = {
  snapshotId: string;
  /** How the snapshot was attributed to a job, or null when it was skipped. */
  matchedBy: 'job-snapshot-id' | 'time-window' | null;
  jobId: string | null;
  deviceId: string | null;
  /** Manifest object's last-modified time — the write-time attribution key. */
  writtenAt: string | null;
  adopted: boolean;
  fileCount: number | null;
  size: number | null;
  skipReason: ReconcileSkipReason | null;
  error: string | null;
};

export type ReconcileResult = {
  configId: string;
  provider: string;
  dryRun: boolean;
  /** True when another org's config targets the same physical bucket. */
  sharedDestination: boolean;
  /** Manifest-bearing snapshot prefixes found in the destination. */
  snapshotsInStorage: number;
  adopted: number;
  /** A v4 read was cut by the request deadline or the work budget prevented further reads. */
  budgetExhausted?: boolean;
  /** Adoptable snapshots left unexamined because a per-call limit was hit. */
  remaining: number;
  /**
   * Snapshots this call did NOT adopt for a reason other than the limit.
   * Reported separately from `remaining` so "reconcile ran and recovered
   * nothing from 50 stranded snapshots" is a visible fact rather than
   * something an operator has to infer from an empty `adopted` count.
   */
  skipped: number;
  skippedByReason: Partial<Record<ReconcileSkipReason, number>>;
  candidates: ReconcileCandidate[];
};

type ClaimingJob = {
  canReconcile: boolean;
  jobId: string;
  orgId: string;
  deviceId: string;
  configId: string | null;
  status: string;
  createdAt: Date | null;
  firstClaimAt: Date | null;
  // D18 W01 review fix: needed to detect a job the late-result fence
  // (backupResultPersistence.ts) already rejected.
  errorLog: string | null;
};

type SnapshotClaims = {
  /** snapshotId -> owning orgId, for snapshots that already have a row. */
  restorable: Map<string, string>;
  /** snapshotId -> the job that already recorded it. */
  jobs: Map<string, ClaimingJob>;
  /**
   * Snapshot ids claimed by a job in SOME OTHER org — tracked separately from
   * `jobs`, which keeps only one winner per id. Without this, two jobs in
   * different orgs sharing an id would let the dedupe silently discard the
   * foreign claim and hand the snapshot to whichever org's job sorted first.
   * Any foreign claim refuses the snapshot outright.
   */
  foreignClaimed: Set<string>;
  /**
   * Snapshot ids whose reservation (backup_snapshot_id_reservations) is still
   * being written or sealed by a live backup job. Their objects may still
   * change, so they are never adopted; the job's own result publishes them.
   */
  liveReserved: Set<string>;
  /**
   * #7081: the key root recorded on each id's reservation, verbatim. Adoption
   * copies it onto the restore point, so a snapshot is adopted only from the
   * root its reservation names.
   */
  reservationRoots: Map<string, { keyLayout: string; keyPrefix: string | null }>;
};

type AdoptableJob = {
  canReconcile: boolean;
  id: string;
  deviceId: string;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date | null;
};

/**
 * The agent's snapshot manifest (agent/internal/backup/snapshot.go's
 * `Snapshot`, encoded verbatim), read as a stream (#11233): the top-level
 * fields below, the `id`, and one `files[]` entry at a time. Deliberately
 * permissive: an unmodelled or malformed field must never fail the whole parse
 * and strand the snapshot again — the same lesson as the agent result schemas
 * (F13). `modTime` is NOT validated as a datetime here; it is sanitized
 * per-file below, because a single bad OS mtime among 100k files must not cost
 * the restore point.
 */
const RECONCILE_MANIFEST_FIELDS = [
  'timestamp',
  'size',
  'formatVersion',
  'baseSnapshotId',
  'coverageKind',
  // Hyper-V kind and VM identity (#13125 W05a). Listed here AND in the schema
  // below: the scanner only reads listed keys, and the schema strips any key
  // it does not name.
  'backupKind',
  'vmId',
  'vmName',
  'exportRoot',
  'checkpointSchemaVersion',
  'vtpm',
] as const;

export const reconcileManifestFieldsSchema = z.object({
  timestamp: z.string().optional(),
  size: z.number().nonnegative().optional(),
  formatVersion: z.number().optional(),
  baseSnapshotId: z.string().optional(),
  coverageKind: z.enum(['seed_checkpoint', 'selection_complete']).optional(),
  // Unlike the fields above (a bare `.optional()` still rejects a wrong
  // type), a malformed value here is dropped rather than failing the parse
  // and stranding the snapshot.
  backupKind: z.string().optional().catch(undefined),
  vmId: z.string().optional().catch(undefined),
  vmName: z.string().optional().catch(undefined),
  exportRoot: z.string().optional().catch(undefined),
  checkpointSchemaVersion: z.number().optional().catch(undefined),
  vtpm: z.boolean().optional().catch(undefined),
});

type ReconcileManifestFields = z.infer<typeof reconcileManifestFieldsSchema>;

/**
 * The Hyper-V kind and identity a stored manifest records, or null for any
 * other manifest. A checkpoint manifest names its kind; an export manifest
 * (the agent writes no `backupKind` into it) is recognised by `exportRoot`
 * and `vmName` together, only when the manifest carries no `backupKind` key
 * at all (`backupKindPresent`: a malformed kind the projection dropped is
 * never read as an export). Nothing else is inferred.
 */
export function reconciledHypervIdentity(
  fields: Pick<ReconcileManifestFields, 'backupKind' | 'vmId' | 'vmName' | 'exportRoot' | 'checkpointSchemaVersion' | 'vtpm'>,
  backupKindPresent = fields.backupKind !== undefined,
): {
  backupKind: HypervBackupKind;
  vmName: string;
  vmId?: string;
  vtpm?: boolean;
  checkpointSchemaVersion?: number;
} | null {
  if (typeof fields.vmName !== 'string' || fields.vmName.length === 0) return null;
  if (fields.backupKind === 'hyperv_checkpoint') {
    return {
      backupKind: 'hyperv_checkpoint',
      vmName: fields.vmName,
      ...(typeof fields.vmId === 'string' ? { vmId: fields.vmId } : {}),
      ...(typeof fields.vtpm === 'boolean' ? { vtpm: fields.vtpm } : {}),
      ...(typeof fields.checkpointSchemaVersion === 'number'
        ? { checkpointSchemaVersion: fields.checkpointSchemaVersion }
        : {}),
    };
  }
  if (!backupKindPresent && typeof fields.exportRoot === 'string' && fields.exportRoot.length > 0) {
    return { backupKind: 'hyperv_export', vmName: fields.vmName };
  }
  return null;
}

const reconcileManifestFileSchema = z
  .object({
    sourcePath: z.string().min(1),
    // Stable pre-VSS path (D12): must survive re-adoption or the
    // index falls back to the shadow-copy device path.
    originalPath: z.string().min(1).optional(),
    // Empty ONLY on a content-less entry — see the refine below and
    // backupSnapshotFileIndex.ts's twin (D-W09-1, #6491): every
    // dir/symlink entry a real agent writes carries backupPath "",
    // so a blanket .min(1) made every real Linux manifest
    // 'manifest-unreadable' and un-adoptable.
    backupPath: z.string(),
    kind: z.string().optional(),
    size: z.number().nonnegative().optional(),
    modTime: z.string().optional(),
  })
  .passthrough()
  .refine((f) => f.backupPath.length > 0 || f.kind === 'symlink' || f.kind === 'dir', {
    message: 'backupPath must be non-empty on a content entry (kind "" / omitted)',
    path: ['backupPath'],
  });

/**
 * The most file-list text an adoption carries inline, about what an agent's
 * own result can deliver (the 5 MB command-result cap, MAX_COMMAND_RESULT_BYTES
 * in routes/agents/schemas.ts). A larger list is left out of the adopted
 * result, exactly as an agent leaves out one that does not fit (#11026): the
 * snapshot is persisted with its counts and sizes, and its file index is built
 * from the manifest. A million-entry manifest is therefore never held here as
 * objects (#11233).
 */
export const RECONCILE_INLINE_INDEX_MAX_CHARS = 5_000_000;
/** Charged per inline entry on top of its strings: its keys and punctuation in the agent's JSON. */
const RECONCILE_INLINE_ENTRY_OVERHEAD_CHARS = 64;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function toIsoOrNull(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

function getStringValue(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === 'string' ? value : '';
}

/**
 * A deliberately CRUDER destination key than `normalizeStorageIdentity`:
 * provider + bucket, ignoring the endpoint entirely.
 *
 * `normalizeStorageIdentity` only canonicalises the default AWS endpoint, so
 * two orgs pointed at the same Wasabi/MinIO/B2 bucket through different but
 * equivalent hostnames (`s3.wasabisys.com` vs `s3.us-east-2.wasabisys.com`,
 * `host:9000` vs `host`) produce two different identities. For GC that only
 * costs efficiency, and backupRetention.ts already carries a fail-closed
 * backstop for it. Here it would be a tenancy hole: a false "not shared"
 * re-enables the time-window matcher on a bucket another tenant is writing to.
 *
 * So sharing is asserted if EITHER key matches. A false "shared" merely
 * disables the weaker matcher (exact id matches still work); a false "not
 * shared" is a cross-tenant adoption. The asymmetry decides the design.
 */
function coarseStorageIdentity(provider: string, providerConfig: Record<string, unknown>): string {
  if (provider === 'local') {
    // Local paths have no endpoint ambiguity — normalizeStorageIdentity's
    // path.resolve is already the canonical form.
    return normalizeStorageIdentity(provider, providerConfig);
  }
  const bucket = (
    getStringValue(providerConfig, 'bucket') || getStringValue(providerConfig, 'bucketName')
  )
    .trim()
    .toLowerCase();
  return `${provider}::${bucket}`;
}

/**
 * Extract the snapshot IDs that own a `snapshots/<id>/manifest.json` object,
 * mapped to that manifest's last-modified time. A prefix without a manifest is
 * an in-flight or abandoned upload, never an adoptable snapshot — the manifest
 * is written last, so its presence is the agent's own completion marker (the
 * same signal the GC mark phase keys on).
 *
 * #6843: folds a STREAMED destination listing directly into this map, one
 * page at a time — never materializes the whole `snapshots/` root into an
 * array. A customer bucket can hold millions of objects (only a tiny fraction
 * of which are `manifest.json` keys), and the pre-#6843 shape
 * (`listBackupObjectsUnderPrefix`, the array collector) held that full
 * listing in memory on this operator-triggered path — the same class of
 * allocation GC's sweep removed in #6834.
 */
async function extractManifestBearingSnapshots(
  pages: AsyncIterable<{ key: string; lastModified: Date | null }[]>
): Promise<Map<string, Date | null>> {
  const rootPrefix = `${BACKUP_SNAPSHOT_ROOT_DIR}/`;
  const manifestSuffix = `/${BACKUP_SNAPSHOT_MANIFEST_KEY}`;
  const found = new Map<string, Date | null>();

  for await (const page of pages) {
    for (const object of page) {
      if (!object.key.startsWith(rootPrefix) || !object.key.endsWith(manifestSuffix)) {
        continue;
      }
      const snapshotId = object.key.slice(rootPrefix.length, object.key.length - manifestSuffix.length);
      // Only a DIRECT child of snapshots/ is a snapshot root; a nested
      // `manifest.json` under files/ belongs to the customer's own data.
      if (!snapshotId || snapshotId.includes('/')) {
        continue;
      }
      found.set(snapshotId, object.lastModified);
    }
  }
  return found;
}

/**
 * Resolve, in a SYSTEM db context, who already owns each snapshot ID and
 * whether the destination is shared with another org.
 *
 * System scope is required, not convenient: under the caller's own RLS context
 * another tenant's `backup_jobs`/`backup_snapshots` row is invisible, which
 * would make an already-owned snapshot look unclaimed and let one tenant adopt
 * another's data. Only ownership facts (org ids, job ids) cross back out of
 * this block — no other tenant's `provider_config` (which holds destination
 * credentials in the clear) is returned, it is reduced to a storage-identity
 * string and discarded inside.
 */
async function loadClaimsAndSharing(params: {
  orgId: string;
  configId: string;
  storageIdentity: string;
  coarseIdentity: string;
  snapshotIds: string[];
}): Promise<{ claims: SnapshotClaims; sharedDestination: boolean }> {
  const { orgId, configId, storageIdentity, coarseIdentity, snapshotIds } = params;

  return runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const restorable = new Map<string, string>();
      const jobs = new Map<string, ClaimingJob>();
      const foreignClaimed = new Set<string>();
      const liveReserved = new Set<string>();
      const reservationRoots = new Map<string, { keyLayout: string; keyPrefix: string | null }>();

      // Rank for the dedupe below: a claim on THIS destination beats one on a
      // sibling config (a customer who deleted and recreated a config against
      // the same bucket can produce both, since a journal resume keys on
      // provider identity, not configId), and newer beats older.
      const rank = (claim: ClaimingJob): [number, number, string] => [
        claim.configId === configId ? 1 : 0,
        claim.createdAt?.getTime() ?? 0,
        claim.jobId,
      ];
      const outranks = (a: ClaimingJob, b: ClaimingJob): boolean => {
        const [ac, at, aj] = rank(a);
        const [bc, bt, bj] = rank(b);
        if (ac !== bc) return ac > bc;
        if (at !== bt) return at > bt;
        return aj > bj;
      };

      for (const batch of chunk(snapshotIds, CLAIM_LOOKUP_CHUNK)) {
        const snapshotRows = await db
          .select({ snapshotId: backupSnapshots.snapshotId, orgId: backupSnapshots.orgId })
          .from(backupSnapshots)
          .where(inArray(backupSnapshots.snapshotId, batch));
        for (const row of snapshotRows) {
          restorable.set(row.snapshotId, row.orgId);
        }

        // The id's owner, whatever destination or endpoint spelling it was
        // reserved under. Another organization's reservation refuses the id;
        // one still being written by a live job is left to that job.
        const reservationClaims = await loadSnapshotIdClaims(batch, orgId);
        for (const id of reservationClaims.foreign) foreignClaimed.add(id);
        for (const id of reservationClaims.live) liveReserved.add(id);
        for (const [id, root] of reservationClaims.roots) reservationRoots.set(id, root);
        // A server-issued id is published only by the job its reservation
        // currently names: that job wins the dedupe below whatever the rank
        // of the others (after a takeover, earlier jobs still carry the id).
        const holder = (snapshotId: string, jobId: string) =>
          reservationClaims.currentJobs.get(snapshotId) === jobId;

        // NOT filtered by config or org: seeing ANOTHER tenant's claim is the
        // entire point (a filtered query would make their snapshot look
        // unclaimed and adoptable). Config/org are checked per-candidate below.
        const jobRows = await db
          .select({
            id: backupJobs.id,
            orgId: backupJobs.orgId,
            deviceId: backupJobs.deviceId,
            configId: backupJobs.configId,
            status: backupJobs.status,
            canReconcile: canReconcileSnapshotSql(),
            createdAt: backupJobs.createdAt,
            snapshotId: backupJobs.snapshotId,
            errorLog: backupJobs.errorLog,
          })
          .from(backupJobs)
          .where(inArray(backupJobs.snapshotId, batch));
        for (const row of jobRows) {
          if (!row.snapshotId) continue;
          const claim: ClaimingJob = {
            jobId: row.id,
            canReconcile: row.canReconcile,
            orgId: row.orgId,
            deviceId: row.deviceId,
            configId: row.configId ?? null,
            status: row.status,
            createdAt: row.createdAt ?? null,
            firstClaimAt: row.createdAt ?? null,
            errorLog: row.errorLog ?? null,
          };
          if (claim.orgId !== orgId) {
            foreignClaimed.add(row.snapshotId);
          }
          // Duplicates are now normal: a journal resume reuses the SAME
          // snapshot id under a NEW backup_jobs row, and mid-run registration
          // records it on both. Rank deterministically rather than letting
          // scan order decide which run owns the objects.
          const existing = jobs.get(row.snapshotId);
          const claimHolds = holder(row.snapshotId, claim.jobId);
          const existingHolds = !!existing && holder(row.snapshotId, existing.jobId);
          if (!existing || (claimHolds && !existingHolds) || (claimHolds === existingHolds && outranks(claim, existing))) {
            jobs.set(row.snapshotId, claim);
          }
        }
        // A journal resume may have inherited an already written manifest.
        // Keep the winning job, but date the id from its first matching claim.
        for (const row of jobRows) {
          const winner = row.snapshotId && jobs.get(row.snapshotId);
          if (winner && row.orgId === winner.orgId && row.deviceId === winner.deviceId &&
              row.configId === winner.configId && row.createdAt && (!winner.firstClaimAt || row.createdAt < winner.firstClaimAt)) {
            winner.firstClaimAt = row.createdAt;
          }
        }
      }

      const otherConfigs = await db
        .select({
          orgId: backupConfigs.orgId,
          provider: backupConfigs.provider,
          providerConfig: backupConfigs.providerConfig,
        })
        .from(backupConfigs);

      const sharedDestination = otherConfigs.some((row) => {
        if (row.orgId === orgId) return false;
        const rowConfig = asRecord(row.providerConfig);
        return (
          normalizeStorageIdentity(row.provider, rowConfig) === storageIdentity ||
          coarseStorageIdentity(row.provider, rowConfig) === coarseIdentity
        );
      });

      return { claims: { restorable, jobs, foreignClaimed, liveReserved, reservationRoots }, sharedDestination };
    })
  );
}

/**
 * Jobs in the caller's org and config that could own an unattributed snapshot:
 * no snapshot ID recorded, not terminal-in-a-way-that-forbids-adoption, and no
 * restore point of their own yet.
 */
async function loadUnattributedJobs(params: {
  orgId: string;
  configId: string;
  allowedDeviceIds: string[] | null;
}): Promise<AdoptableJob[]> {
  const conditions = [
    eq(backupJobs.orgId, params.orgId),
    eq(backupJobs.configId, params.configId),
    isNull(backupJobs.snapshotId),
    inArray(backupJobs.status, [...TIME_WINDOW_JOB_STATUSES]),
  ];
  if (params.allowedDeviceIds) {
    if (params.allowedDeviceIds.length === 0) {
      return [];
    }
    conditions.push(inArray(backupJobs.deviceId, params.allowedDeviceIds));
  }

  const rows = await db
    .select({
      id: backupJobs.id,
      deviceId: backupJobs.deviceId,
      startedAt: backupJobs.startedAt,
      canReconcile: canReconcileSnapshotSql(),
      completedAt: backupJobs.completedAt,
      createdAt: backupJobs.createdAt,
    })
    .from(backupJobs)
    .where(and(...conditions));

  if (rows.length === 0) {
    return [];
  }

  // A job that already owns a restore point cannot adopt another snapshot.
  const claimedJobIds = new Set<string>();
  for (const batch of chunk(
    rows.map((row) => row.id),
    CLAIM_LOOKUP_CHUNK
  )) {
    const claimed = await db
      .select({ jobId: backupSnapshots.jobId })
      .from(backupSnapshots)
      .where(inArray(backupSnapshots.jobId, batch));
    for (const row of claimed) {
      claimedJobIds.add(row.jobId);
    }
  }

  return rows.filter((row) => !claimedJobIds.has(row.id));
}

// Apply the same clock allowance to explicit snapshot IDs and time matches.
// Some storage listings do not include a last-modified time.
function predatesJob(writtenAt: Date | null, createdAt: Date | null): boolean {
  return !!writtenAt && !!createdAt && writtenAt.getTime() < createdAt.getTime() - RECONCILE_TIME_WINDOW_SKEW_MS;
}

/**
 * True when `writtenAt` falls inside the job's run window (both ends widened
 * by RECONCILE_TIME_WINDOW_SKEW_MS). The manifest is uploaded LAST, so its
 * write time lands between the job starting and the job being marked terminal.
 */
function jobCoversWriteTime(job: AdoptableJob, writtenAt: Date, now: Date): boolean {
  const start = job.startedAt ?? job.createdAt;
  if (!start || predatesJob(writtenAt, job.createdAt)) {
    return false;
  }
  // An open-ended (still `running`) window is capped so an old hung job cannot
  // claim a recent snapshot — see RECONCILE_MAX_OPEN_WINDOW_MS.
  const end = job.completedAt ?? new Date(Math.min(now.getTime(), start.getTime() + RECONCILE_MAX_OPEN_WINDOW_MS));
  return (
    writtenAt.getTime() >= start.getTime() - RECONCILE_TIME_WINDOW_SKEW_MS &&
    writtenAt.getTime() <= end.getTime() + RECONCILE_TIME_WINDOW_SKEW_MS
  );
}

/**
 * Turn a stored manifest into the same `ParsedBackupCommandResult` shape the
 * agent would have sent, so adoption runs through the ONE code path that
 * creates restore points (`applyBackupCommandResultToJob`) and inherits its
 * file indexing, legal-hold/immutability application and GFS/expiry
 * computation — the last of which is what finally makes the snapshot visible
 * to retention.
 *
 * The manifest is scanned one entry at a time (#11233), so its size is bounded
 * only by the stream cap: every entry is validated and counted, and the file
 * list is carried inline only while it fits RECONCILE_INLINE_INDEX_MAX_CHARS.
 * Throws on any read, scan or validation failure, the dropped connection a
 * stream reports included.
 */
export async function manifestToCommandResult(params: {
  snapshotId: string;
  /** The manifest as a stream of its bytes, or as its whole text. */
  manifest: ManifestSource | NodeJS.ReadableStream | string;
  matchedBy: 'job-snapshot-id' | 'time-window';
  /** The key root the manifest was found under (#7081); legacy when omitted. */
  root?: SnapshotKeyRoot;
}): Promise<ParsedBackupCommandResult> {
  return (await readReconcileManifest(params)).result;
}

// Keep coverage out of the synthetic command result. Only the agent can
// supply the accounting and attestation needed to settle a seed slice.
export async function readReconcileManifest(params: Parameters<typeof manifestToCommandResult>[0]) {
  // #5410: the manifest is enough to recover the dedup split the agent would
  // have reported. Same rule as the agent's isReferenceEntry
  // (agent/internal/backup/incremental.go): an entry whose object lives
  // outside this snapshot's own `snapshots/<id>/` prefix was satisfied by
  // referencing an older snapshot, not uploaded this run. Content-less
  // entries (dir/symlink, backupPath "") are skipped exactly as the agent's
  // isReferenceEntry skips them — "" never starts with ownPrefix, so
  // without the guard every directory would count as a reference. Without
  // the count at all, every adopted incremental would finalize as "uploaded
  // the whole corpus".
  //
  // Reported the way the agent reports it (`omitempty`): a run with no
  // references OMITS both fields, so persistence leaves referenced_size NULL
  // and the UI's dedup breakdown stays hidden for a plain full backup
  // whichever path finalized it. Per-file `size` is assumed present on every
  // reference entry — the agent's referenceEntry always copies it — so the
  // schema's optional size cannot undercount a real manifest.
  const ownPrefix = `${BACKUP_SNAPSHOT_ROOT_DIR}/${params.snapshotId}/`;
  type InlineFile = NonNullable<NonNullable<ParsedBackupCommandResult['snapshot']>['files']>[number];
  let inline: InlineFile[] | null = [];
  let inlineChars = 0;
  let summedSize = 0;
  let referencedFiles = 0;
  let referencedBytes = 0;

  const input = typeof params.manifest === 'string' ? Readable.from([params.manifest]) : params.manifest;
  const source = 'verifyEntries' in input ? input : { stream: input, format: 'single', verifyEntries: undefined };
  const scanned = await scanManifest(
    source.stream,
    {
      onEntry(raw, index) {
        const checked = reconcileManifestFileSchema.safeParse(raw);
        if (!checked.success) {
          throw new Error(`manifest entry ${index} is invalid: ${checked.error.message}`);
        }
        const file = checked.data;
        // Drop an unparseable mtime rather than letting `new Date(...)` reach
        // Postgres as an Invalid Date and abort the whole adoption.
        const modTime = file.modTime && Number.isFinite(Date.parse(file.modTime)) ? file.modTime : undefined;
        const size = file.size !== undefined ? Math.trunc(file.size) : undefined;
        summedSize += size ?? 0;
        if (file.backupPath && !file.backupPath.startsWith(ownPrefix)) {
          referencedFiles += 1;
          referencedBytes += size ?? 0;
        }
        if (inline === null) return;
        inlineChars += RECONCILE_INLINE_ENTRY_OVERHEAD_CHARS + file.sourcePath.length +
          (file.originalPath?.length ?? 0) + file.backupPath.length + (modTime?.length ?? 0);
        if (inlineChars > RECONCILE_INLINE_INDEX_MAX_CHARS) {
          inline = null;
          return;
        }
        inline.push({ sourcePath: file.sourcePath, originalPath: file.originalPath, backupPath: file.backupPath, size, modTime });
      },
    },
    { fields: RECONCILE_MANIFEST_FIELDS },
  );
  source.verifyEntries?.(scanned.entries);

  if (!scanned.id) {
    throw new Error('manifest has no snapshot id');
  }
  if (scanned.id !== params.snapshotId) {
    throw new Error(
      `manifest declares snapshot ${scanned.id} but is stored under ${params.snapshotId}`
    );
  }
  const checkedFields = reconcileManifestFieldsSchema.safeParse(scanned.fields ?? {});
  if (!checkedFields.success) {
    if (checkedFields.error.issues.some(issue => issue.path[0] === 'coverageKind')) {
      throw new ManifestScanError('malformed', 'manifest coverageKind is invalid', 'coverageKind');
    }
    const issues = checkedFields.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`manifest fields are invalid: ${issues}`);
  }
  const fields = checkedFields.data;

  const declaredSize = fields.size !== undefined ? Math.trunc(fields.size) : undefined;
  const size = declaredSize ?? summedSize;
  const dedup = referencedFiles > 0 ? { referencedFiles, referencedBytes } : {};
  // Left out, the list is still in the manifest: the index is built from
  // there. Omitted rather than [] so persistence leaves any index rows alone.
  const files: InlineFile[] | null = inline;
  const inlineDroppedEntries = files === null ? scanned.entries : null;

  const timestamp =
    fields.timestamp && Number.isFinite(Date.parse(fields.timestamp)) ? fields.timestamp : undefined;

  // A Hyper-V snapshot keeps its kind and VM identity on adoption (#13125
  // W05a): restore routing chooses by kind, and the agent reports it as an
  // application backup.
  const hyperv = reconciledHypervIdentity(fields, Object.hasOwn(scanned.fields ?? {}, 'backupKind'));

  const result: ParsedBackupCommandResult = {
    snapshotId: params.snapshotId,
    filesBackedUp: scanned.entries,
    bytesBackedUp: size,
    ...(hyperv ? { backupType: 'application' as const } : {}),
    ...dedup,
    snapshot: {
      id: params.snapshotId,
      timestamp,
      size,
      ...(files !== null ? { files } : {}),
      // D18 (#5429/§3.1): forwarded so applyBackupCommandResultToJob can
      // record lineage on an adopted (not directly-reported) snapshot too.
      baseSnapshotId: fields.baseSnapshotId,
      formatVersion: fields.formatVersion,
    },
    metadata: {
      ...(source.format === 'v4' ? { manifestFormatVersion: 4 } : {}),
      // Consumed by backupResultPersistence to set backup_snapshots.location.
      // A prefixed snapshot's location and keys come from its recorded root
      // (the row's key_layout / key_prefix, copied from its reservation),
      // never from this helper-style field, so it is not set for one (#7081).
      ...((params.root ?? LEGACY_FLAT_ROOT).layout === 'legacy_flat'
        ? { storagePrefix: `${BACKUP_SNAPSHOT_ROOT_DIR}/${params.snapshotId}` }
        : {}),
      // The same record an agent result that left its list out produces
      // (backupResultPersistence, #11026); the inline_dropped metric is
      // recorded once the adoption is written.
      ...(inlineDroppedEntries !== null ? { fileIndexInlineDroppedEntries: inlineDroppedEntries } : {}),
      ...(hyperv ?? {}),
      reconciledFromStorage: true,
      reconciledAt: new Date().toISOString(),
      reconcileMatchedBy: params.matchedBy,
    },
  };
  return { result, coverageKind: fields.coverageKind };
}

/**
 * The key roots reconcile lists for a destination (#7081): the root its
 * current prefix names (when valid) and always the legacy root. Roots of
 * earlier prefixes are not listed, so orphans there are not adopted. A stored
 * prefix that fails validation lists the legacy root only — never a guessed
 * location.
 */
function reconcileKeyRoots(provider: string, providerConfig: Record<string, unknown>, configId: string): SnapshotKeyRoot[] {
  const current = keyRootForNewSnapshot(provider, providerConfig);
  if (!current.ok) {
    console.warn(
      `[BackupReconcile] config ${configId} has an invalid key prefix; reconciling the legacy key root only`,
    );
    return [LEGACY_FLAT_ROOT];
  }
  return current.root.layout === 'legacy_flat' ? [LEGACY_FLAT_ROOT] : [current.root, LEGACY_FLAT_ROOT];
}

/**
 * Whether a snapshot found under `foundUnder` may be adopted given its
 * reservation's recorded root (#7081): equal roots only; an id with no
 * reservation is adopted as legacy_flat (backupResultPersistence), so only
 * from the legacy root.
 */
function foundUnderRecordedRoot(
  foundUnder: SnapshotKeyRoot,
  reservationRoot: { keyLayout: string; keyPrefix: string | null } | undefined,
): boolean {
  if (!reservationRoot) return foundUnder.layout === 'legacy_flat';
  const recorded = snapshotKeyRootOf(reservationRoot);
  return recorded !== null && sameKeyRoot(recorded, foundUnder);
}

/**
 * Adopt every unclaimed, attributable snapshot in one destination into a
 * restore point. See the tenancy note at the top of this file before changing
 * anything about how candidates are attributed.
 */
export async function reconcileOrphanedBackupSnapshots(params: {
  orgId: string;
  configId: string;
  dryRun?: boolean;
  limit?: number;
  /**
   * Site-scoped callers (`permissions.allowedSiteIds`) may only adopt
   * snapshots belonging to devices they can see. Site scope is an
   * app-layer-only authz axis — RLS does not defend it — so it has to be
   * applied here explicitly. `null` means unrestricted.
   */
  allowedDeviceIds?: string[] | null;
  /**
   * Runs one DB phase inside a caller-supplied access context. The route
   * registers `/backup/reconcile` in SELF_MANAGED_DB_CONTEXT_ROUTES (#1448),
   * so there is NO ambient request transaction — pinning one across a
   * full-bucket S3 listing plus multi-MB manifest fetches would be the #1105
   * pool-poison class on a tenant-controlled endpoint host. Each DB phase
   * therefore opens its own short context, with the listing and manifest
   * fetches between them. (One pre-existing exception: provider-enforced
   * object lock is applied inside applyBackupCommandResultToJob, i.e. inside
   * the adoption write context — see the note in
   * middleware/selfManagedDbContextRoutes.ts.) Defaults to a pass-through for
   * callers that already hold a context.
   */
  runInDbContext?: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<ReconcileResult> {
  // 5M entries × 616 B at 2 MB/s takes 1,540 s. Allow 260 s for listing and overhead.
  const deadlineMs = Date.now() + positiveIntEnv('BACKUP_RECONCILE_TIME_BUDGET_MS', 1_800_000, 1, Number.MAX_SAFE_INTEGER);
  const readOptions = manifestReadOptions(deadlineMs);
  const dryRun = params.dryRun ?? false;
  const limit = Math.min(params.limit ?? RECONCILE_DEFAULT_LIMIT, RECONCILE_MAX_LIMIT);
  const allowedDeviceIds = params.allowedDeviceIds ?? null;
  const allowedDeviceIdSet = allowedDeviceIds ? new Set(allowedDeviceIds) : null;
  const runInDbContext = params.runInDbContext ?? (<T>(fn: () => Promise<T>) => fn());

  // Defence 1: the destination must belong to the CALLER's org. Nothing below
  // can reach a bucket the caller does not already own a config for.
  const [config] = await runInDbContext(() =>
    db
      .select({
        id: backupConfigs.id,
        provider: backupConfigs.provider,
        providerConfig: backupConfigs.providerConfig,
      })
      .from(backupConfigs)
      .where(and(eq(backupConfigs.id, params.configId), eq(backupConfigs.orgId, params.orgId)))
      .limit(1)
  );

  if (!config) {
    throw new BackupReconcileError('config_not_found', 'Backup destination not found');
  }
  if (config.provider !== 's3' && config.provider !== 'local') {
    throw new BackupReconcileError(
      'provider_unsupported',
      `Provider ${config.provider} does not support snapshot enumeration`
    );
  }

  // #7081: the destination's key roots this org may own snapshots under —
  // its current prefix's root, and the legacy root (every snapshot written
  // before prefixes applied). Each root is listed on its own; an orphan is
  // only adopted from the root its reservation records.
  const roots = reconcileKeyRoots(config.provider, asRecord(config.providerConfig), params.configId);
  const storageSnapshots: Array<{ snapshotId: string; writtenAt: Date | null; root: SnapshotKeyRoot }> = [];
  try {
    for (const root of roots) {
      const found = await extractManifestBearingSnapshots(iterateRootedObjects(
        { provider: config.provider, providerConfig: config.providerConfig, orgId: params.orgId, configId: config.id, root },
        backupSnapshotRootPrefix(),
      ));
      for (const [snapshotId, writtenAt] of found) storageSnapshots.push({ snapshotId, writtenAt, root });
    }
  } catch (error) {
    // A bad credential, a deleted bucket, or a provider 5xx is an upstream
    // failure, not a malformed request — and it is invisible unless it is
    // logged here: nothing else in this path records it, and there is no UI
    // reading the response body.
    const message = `Could not list the backup destination: ${error instanceof Error ? error.message : String(error)}`;
    console.error(
      `[BackupReconcile] Destination listing failed for config ${params.configId} (org ${params.orgId}): ${message}`
    );
    captureException(error instanceof Error ? error : new Error(message));
    throw new BackupReconcileError('destination_unreadable', message);
  }

  const snapshotIds = [...new Set(storageSnapshots.map((s) => s.snapshotId))];

  const providerConfigRecord = asRecord(config.providerConfig);
  const storageIdentity = normalizeStorageIdentity(config.provider, providerConfigRecord);
  const coarseIdentity = coarseStorageIdentity(config.provider, providerConfigRecord);
  const { claims, sharedDestination } = await loadClaimsAndSharing({
    orgId: params.orgId,
    configId: params.configId,
    storageIdentity,
    coarseIdentity,
    snapshotIds,
  });

  // D18 §3.3/§3.4: a retired snapshot id is refused outright — reconcile must
  // never re-adopt a prefix retention already deliberately tombstoned, even
  // if its manifest still sits in the bucket waiting for the sweep to
  // reclaim it.
  const retiredRows = snapshotIds.length
    ? await runInDbContext(() =>
        db
          .select({ snapshotId: backupSnapshotRetirements.snapshotId })
          .from(backupSnapshotRetirements)
          .where(
            and(
              eq(backupSnapshotRetirements.storageIdentity, storageIdentity),
              inArray(backupSnapshotRetirements.snapshotId, snapshotIds),
            ),
          )
      )
    : [];
  const retiredSnapshotIds = new Set(retiredRows.map((r) => r.snapshotId));

  // Process oldest-written first so the time-window matcher consumes jobs
  // deterministically and a rerun produces the same attribution.
  const ordered = storageSnapshots.slice().sort((a, b) => {
    const aTime = a.writtenAt?.getTime() ?? 0;
    const bTime = b.writtenAt?.getTime() ?? 0;
    if (aTime !== bTime) return aTime - bTime;
    const byId = a.snapshotId.localeCompare(b.snapshotId);
    return byId !== 0 ? byId : keyRootId(a.root).localeCompare(keyRootId(b.root));
  });

  const now = new Date();
  const candidates: ReconcileCandidate[] = [];
  const adoptable: {
    canReconcile: boolean;
    snapshotId: string;
    jobId: string;
    deviceId: string;
    matchedBy: 'job-snapshot-id' | 'time-window';
    writtenAt: Date | null;
    root: SnapshotKeyRoot;
  }[] = [];

  let unattributedJobs: AdoptableJob[] | null = null;
  const consumedJobIds = new Set<string>();

  for (const { snapshotId, writtenAt, root } of ordered) {
    const skip = (skipReason: ReconcileSkipReason) => {
      candidates.push({
        snapshotId,
        matchedBy: null,
        jobId: null,
        deviceId: null,
        writtenAt: toIsoOrNull(writtenAt),
        adopted: false,
        fileCount: null,
        size: null,
        skipReason,
        error: null,
      });
    };

    if (retiredSnapshotIds.has(snapshotId)) {
      skip('retired');
      continue;
    }
    if (writtenAt && now.getTime() - writtenAt.getTime() > RECONCILE_ORPHAN_HALF_WINDOW_MS) {
      skip('orphan-too-old-for-adoption');
      continue;
    }

    if (claims.liveReserved.has(snapshotId)) {
      skip('reserved-for-active-backup');
      continue;
    }

    // #7081: adoption records the id's reservation root, so the snapshot must
    // have been found under exactly that root. An id with no reservation is
    // adopted as legacy_flat, so only from the legacy root.
    if (!foundUnderRecordedRoot(root, claims.reservationRoots.get(snapshotId))) {
      skip('key-root-mismatch');
      continue;
    }

    const restorableOwner = claims.restorable.get(snapshotId);
    if (restorableOwner) {
      skip(restorableOwner === params.orgId ? 'already-restorable' : 'claimed-by-another-organization');
      continue;
    }

    // Exact match: the job already recorded this snapshot ID (mid-run, via
    // backup_progress — the #3006 structural fix) but never got a terminal
    // result, so it has no restore point. Unambiguous and safe even on a
    // shared bucket.
    // Checked BEFORE the winner: any foreign claim refuses the snapshot, even
    // when a same-org job also carries the id. Consulting only the deduped
    // winner would let a same-org job mask another tenant's claim.
    if (claims.foreignClaimed.has(snapshotId)) {
      skip('claimed-by-another-organization');
      continue;
    }

    const claimingJob = claims.jobs.get(snapshotId);
    if (claimingJob) {
      if (claimingJob.orgId !== params.orgId) {
        skip('claimed-by-another-organization');
        continue;
      }
      // The claim lookup is destination-blind by necessity (it must see other
      // tenants), so the config check lands here. Adopting a job that targets a
      // DIFFERENT destination would stamp the restore point with a config whose
      // bucket does not hold the objects — and object GC, which groups by
      // storage identity, would then not see them as live.
      if (claimingJob.configId !== params.configId) {
        skip('job-on-another-config');
        continue;
      }
      // `completed` is in ADOPTABLE_JOB_STATUSES only for the half-written
      // case, and reaching here PROVES it: `claims.restorable` had no row for
      // this snapshot, so a completed job carrying its id is a job whose
      // restore-point insert never landed.
      if (!ADOPTABLE_JOB_STATUSES.includes(claimingJob.status as (typeof ADOPTABLE_JOB_STATUSES)[number])) {
        skip('job-not-adoptable');
        continue;
      }
      // D18 §3.1 review fix: a job whose late result was already rejected by
      // backupResultPersistence.ts's late-result fence must not be
      // re-adopted here — that would resurrect exactly what the fence exists
      // to prevent (a base already reclaimed, or a lease already expired).
      if (
        claimingJob.status === 'failed' &&
        typeof claimingJob.errorLog === 'string' &&
        LATE_RESULT_FENCE_REASON_PATTERN.test(claimingJob.errorLog)
      ) {
        skip('late-result-fenced');
        continue;
      }
      if ((allowedDeviceIdSet && !allowedDeviceIdSet.has(claimingJob.deviceId)) ||
          predatesJob(writtenAt, claimingJob.firstClaimAt)) {
        skip('no-matching-job');
        continue;
      }
      adoptable.push({
        snapshotId,
        jobId: claimingJob.jobId,
        canReconcile: claimingJob.canReconcile,
        deviceId: claimingJob.deviceId,
        matchedBy: 'job-snapshot-id',
        writtenAt,
        root,
      });
      continue;
    }

    // Defence 3: with no recorded snapshot ID anywhere, attribution rests on
    // write time alone. That is only sound while this bucket belongs to one
    // org — otherwise the "orphan" may be another tenant's snapshot whose job
    // row we are simply not allowed to correlate.
    if (sharedDestination) {
      skip('shared-destination-ambiguous');
      continue;
    }
    if (!writtenAt) {
      skip('no-matching-job');
      continue;
    }

    if (unattributedJobs === null) {
      unattributedJobs = await runInDbContext(() =>
        loadUnattributedJobs({
          orgId: params.orgId,
          configId: params.configId,
          allowedDeviceIds,
        })
      );
    }

    const matches = unattributedJobs.filter(
      (job) => !consumedJobIds.has(job.id) && jobCoversWriteTime(job, writtenAt, now)
    );
    if (matches.length === 0) {
      skip('no-matching-job');
      continue;
    }
    if (matches.length > 1) {
      // Two runs of the same config could both have been in flight. Guessing
      // would attach the data to the wrong device; refuse and let an operator
      // decide.
      skip('ambiguous-job-match');
      continue;
    }

    const job = matches[0]!;
    consumedJobIds.add(job.id);
    adoptable.push({
      snapshotId,
      jobId: job.id,
      canReconcile: job.canReconcile,
      deviceId: job.deviceId,
      matchedBy: 'time-window',
      writtenAt,
      root,
    });
  }

  let adopted = 0;
  let remaining = 0;

  let v4Reads = 0;
  let budgetExhausted = false;
  for (const entry of adoptable) {
    // Keep reporting deferred candidates without opening any more storage objects.
    if (v4Reads >= limit || Date.now() >= deadlineMs) budgetExhausted = true;
    if (budgetExhausted || adopted >= limit) {
      remaining += 1;
      candidates.push({
        snapshotId: entry.snapshotId,
        matchedBy: entry.matchedBy,
        jobId: entry.jobId,
        deviceId: entry.deviceId,
        writtenAt: toIsoOrNull(entry.writtenAt),
        adopted: false,
        fileCount: null,
        size: null,
        skipReason: 'limit-reached',
        error: null,
      });
      continue;
    }

    const candidate: ReconcileCandidate = {
      snapshotId: entry.snapshotId,
      matchedBy: entry.matchedBy,
      jobId: entry.jobId,
      deviceId: entry.deviceId,
      writtenAt: toIsoOrNull(entry.writtenAt),
      adopted: false,
      fileCount: null,
      size: null,
      skipReason: null,
      error: null,
    };

    // Phase 1 — READ. Only storage/parse failures may be reported as
    // 'manifest-unreadable'. Keeping the write out of this try is the whole
    // point: a DB failure mislabelled as a storage problem sends the operator
    // to look at a bucket that is perfectly fine.
    let result: ParsedBackupCommandResult;
    let coverageKind: ReconcileManifestFields['coverageKind'];
    try {
      const storage = { provider: config.provider, providerConfig: config.providerConfig, orgId: params.orgId, configId: config.id, root: entry.root };
      const manifest = await openManifestSource({
        open: (key, maxBytes) => openRootedObjectStream(storage, key, maxBytes),
      }, entry.snapshotId, readOptions);
      // Charge before decoding, including failed scans, missing bases and previews.
      // Single objects retain their success-only adoption limit.
      if (manifest.format === 'v4') v4Reads += 1;
      ({ result, coverageKind } = await readReconcileManifest({
        snapshotId: entry.snapshotId,
        manifest,
        matchedBy: entry.matchedBy,
        root: entry.root,
      }));
    } catch (error) {
      // The cut may be the last candidate, with no next iteration to report it.
      if (error instanceof ManifestBudgetError && error.reason === 'run_deadline') budgetExhausted = true;
      if (error instanceof ManifestScanError && error.field === 'coverageKind') {
        candidate.skipReason = 'invalid-coverage-kind';
        candidates.push(candidate);
        continue;
      }
      candidate.skipReason = 'manifest-unreadable';
      candidate.error = error instanceof Error ? error.message : String(error);
      console.warn(
        `[BackupReconcile] manifest of snapshot ${entry.snapshotId} (config ${params.configId}, key root ` +
        `${keyRootId(entry.root)}) could not be read (${error instanceof Error ? error.name : 'non-Error'}): ${candidate.error}`,
      );
      candidates.push(candidate);
      continue;
    }

    // D18 §3.1/§3.4: a manifest declaring a base with no live, unretired row
    // has references that may already dangle — refuse rather than adopt.
    // Scoped by storageIdentity too (review fix), not just snapshotId:
    // backup_snapshots.snapshot_id carries no uniqueness constraint
    // (schema/backup.ts), so without this the base row lookup itself could
    // match a same-string snapshot_id belonging to a different identity.
    if (result.snapshot?.baseSnapshotId) {
      const declaredBase = result.snapshot.baseSnapshotId;
      const [liveBase] = await runInDbContext(() =>
        db
          .select({ id: backupSnapshots.id, keyLayout: backupSnapshots.keyLayout, keyPrefix: backupSnapshots.keyPrefix })
          .from(backupSnapshots)
          .leftJoin(
            backupSnapshotRetirements,
            and(
              eq(backupSnapshotRetirements.storageIdentity, storageIdentity),
              eq(backupSnapshotRetirements.snapshotId, declaredBase),
            ),
          )
          .where(
            and(
              eq(backupSnapshots.snapshotId, declaredBase),
              eq(backupSnapshots.storageIdentity, storageIdentity),
              isNull(backupSnapshotRetirements.id),
            ),
          )
          .limit(1)
      );
      if (!liveBase) {
        candidate.skipReason = 'base-missing';
        candidate.error = `manifest declares base ${declaredBase}, which has no live, unretired row`;
        candidates.push(candidate);
        continue;
      }
      // #7081 (I4): a chain never spans key roots — the base must be
      // recorded under the root this snapshot was found under.
      const baseRoot = snapshotKeyRootOf(liveBase);
      if (!baseRoot || !sameKeyRoot(baseRoot, entry.root)) {
        candidate.skipReason = 'base-key-root-mismatch';
        candidate.error = `manifest declares base ${declaredBase}, which is not recorded under the same storage key root`;
        console.warn(
          `[BackupReconcile] base_key_root_mismatch: snapshot ${entry.snapshotId} (config ${params.configId}, ` +
          `key root ${keyRootId(entry.root)}) declares base ${declaredBase} under ` +
          `${baseRoot ? keyRootId(baseRoot) : 'an unreadable key root'} — not adopted`,
        );
        candidates.push(candidate);
        continue;
      }
    }

    // Storage alone cannot attest a checkpoint or prove that a series
    // completed without skips or errors. Report the same refusal in previews.
    if (coverageKind !== undefined) {
      candidate.skipReason = coverageKind === 'seed_checkpoint' ? 'seed-checkpoint' : 'seed-series-job';
      candidates.push(candidate);
      continue;
    }
    // A fitting auto-slice writes an ordinary manifest. Preview the same
    // eligibility check that persistence repeats when it updates the job.
    if (!entry.canReconcile) {
      candidate.skipReason = 'job-not-adoptable';
      candidates.push(candidate);
      continue;
    }

    candidate.fileCount = result.filesBackedUp ?? null;
    candidate.size = result.bytesBackedUp ?? null;

    if (dryRun) {
      candidates.push(candidate);
      continue;
    }

    // Phase 2 — WRITE.
    try {
      const applied = await runInDbContext(() =>
        applyBackupCommandResultToJob({
          jobId: entry.jobId,
          orgId: params.orgId,
          deviceId: entry.deviceId,
          resultStatus: 'completed',
          result,
          source: 'reconcile',
        })
      );
      if (!applied.applied) {
        // The job changed status underneath us (cancelled, or a real result
        // landed first). Report it rather than claiming an adoption.
        candidate.skipReason = 'job-not-adoptable';
        candidate.error = 'job was no longer adoptable';
      } else if (!applied.snapshotDbId) {
        // Job flipped but no restore-point row came back — the snapshot is
        // still not restorable, so this is NOT an adoption.
        candidate.skipReason = 'adoption-failed';
        candidate.error = 'job was updated but no restore point row was written';
      } else {
        candidate.adopted = true;
        adopted += 1;
        if (result.metadata?.fileIndexInlineDroppedEntries !== undefined) {
          recordSnapshotFileIndex('inline_dropped', 'dropped');
        }
      }
    } catch (error) {
      // applyBackupCommandResultToJob commits the job UPDATE before inserting
      // backup_snapshots, so a throw in between can leave the job terminal
      // with no restore point. That is #3006 recurring inside its own fix and
      // must reach Sentry, not a field in a response body nobody reads. (The
      // next reconcile run CAN recover it — a `completed` job whose snapshot
      // has no row is treated as adoptable — but the failure still needs to be
      // seen.)
      candidate.skipReason = 'adoption-failed';
      candidate.error = error instanceof Error ? error.message : String(error);
      const message =
        `[BackupReconcile] Adoption write failed for snapshot ${entry.snapshotId} ` +
        `(job ${entry.jobId}, device ${entry.deviceId}, org ${params.orgId}). The job row may now be ` +
        `terminal with no backup_snapshots row.`;
      console.error(message, error);
      captureException(error instanceof Error ? error : new Error(message));
    }

    candidates.push(candidate);
  }

  const skippedByReason: Partial<Record<ReconcileSkipReason, number>> = {};
  let skipped = 0;
  for (const candidate of candidates) {
    if (candidate.adopted || !candidate.skipReason || candidate.skipReason === 'limit-reached') {
      continue;
    }
    skipped += 1;
    skippedByReason[candidate.skipReason] = (skippedByReason[candidate.skipReason] ?? 0) + 1;
  }

  // The one skip reason no rerun will ever clear on its own: customer data this
  // feature has deliberately decided it cannot attribute. Surface it rather
  // than leaving it in a response body.
  const ambiguousCount = skippedByReason['shared-destination-ambiguous'] ?? 0;
  if (ambiguousCount > 0) {
    const message =
      `[BackupReconcile] ${ambiguousCount} snapshot(s) in the destination for config ${params.configId} ` +
      `(org ${params.orgId}) cannot be attributed: another organization's backup config targets the same ` +
      `bucket, so time-window matching is disabled. These snapshots stay stranded until their jobs carry a ` +
      `snapshot id.`;
    console.warn(message);
    captureMessage(message, { eventCode: 'backup_snapshot_ambiguous_destination' });
  }

  return {
    configId: params.configId,
    provider: config.provider,
    dryRun,
    sharedDestination,
    snapshotsInStorage: snapshotIds.length,
    adopted,
    ...(budgetExhausted && { budgetExhausted }),
    remaining,
    skipped,
    skippedByReason,
    candidates,
  };
}
