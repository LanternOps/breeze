/**
 * Server-side verification of a snapshot attestation: the API fetches the
 * snapshot's control objects from storage with its own configuration and
 * compares them, byte for byte (SHA-256 and length), with what the producing
 * device attested (services/backupAttestation.ts). A `pending` row moves to
 * `verified` or `mismatch` exactly once; a storage failure leaves it `pending`
 * for a later retry and never fails it.
 *
 * Identity, not tenancy, is compared: the snapshot row must still name the
 * attested device, snapshot id, storage identity and key layout. The org is
 * not part of the comparison — a device that moved organizations keeps its
 * snapshots and their attestations.
 *
 * No DB context is held while objects are read from storage (reads run between two
 * short system-scoped contexts), the same rule as backupSnapshotFileIndex.ts.
 */
import { createHash } from 'node:crypto';
import { and, eq, lt, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { RESERVATION_CLEANUP_EVERY_MS, readSnapshotWriteState } from './backupSnapshotIdReservations';
import { backupSnapshots } from '../db/schema/backup';
import { backupSnapshotAttestations } from '../db/schema/backupSnapshotAttestations';
import { normalizeStorageIdentity } from '../jobs/backupRetention';
import { classifyBackupObjectKey } from './backupObjectKey';
import {
  fetchBackupObjectBytes,
  isBackupObjectNotFound,
  isBackupObjectTooLarge,
  MANIFEST_STREAM_MAX_BYTES,
  openBackupObjectStream,
} from './backupSnapshotStorage';
import { positiveIntEnv } from '../config/env';
import { createHeadReader } from './backupStoragePresign';
import { openApiLocalBackupObject } from './apiLocalBackupStorage';
import { ManifestBindingError, ManifestBudgetError, manifestReadOptions, ManifestSourceError, openManifestSource } from './backupManifestSource';
import { createManifestScanner, ManifestScanError } from './backupManifestScanner';
import { expectedControlKey, type AttestationObjectRole } from './backupAttestation';
import { attestedKeyLayoutFor, physicalKeyFor, snapshotKeyRootOf, type SnapshotKeyRoot } from './backupKeyLayout';
import { recordBackupAttestation } from './backupMetrics';
import { settleVerificationsForFailedAttestation } from './backupAttestationFailureSettlement';
import { asRecord, resolveSnapshotProviderConfig } from './recoveryBootstrap';

/** Largest layout / system-state manifest the verifier will fetch. */
export const ATTESTED_SIDECAR_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Retries after storage could not be read: the next attempt waits
 * RETRY_BASE_MS * 2^attempts, capped at RETRY_MAX_DELAY_MS. A snapshot whose
 * reservation is still sealing has a known end instead: its next attempt is
 * due when the cleanup job is expected to have published it (sealingRetryAt),
 * and the cleanup job queues the verification itself when it publishes
 * (jobs/backupWriteSessionJanitor.ts). After MAX_VERIFY_ATTEMPTS the row is
 * parked — still `pending` (a storage failure never decides it), but no
 * longer retried by the sweep.
 */
export const MAX_VERIFY_ATTEMPTS = 20;
// Budget cuts, reader limits and retries after spending over 1% of the
// budget decoding v4 cost seven slots. At most three expensive attempts per
// snapshot (about 3 × the attestation budget), plus cheap retries.
const EXPENSIVE_CHARGE = Math.ceil(MAX_VERIFY_ATTEMPTS / 3);
const RETRY_BASE_MS = 15 * 60_000;
const RETRY_MAX_DELAY_MS = 24 * 60 * 60_000;

export type AttestationVerifyOutcome = 'verified' | 'mismatch' | 'retry' | 'skipped';

export type AttestationUnderVerification = {
  id: string;
  snapshotDbId: string;
  status: string;
  verificationMode: string;
  attemptCount?: number;
  deviceId: string;
  jobId: string;
  providerSnapshotId: string;
  storageIdentity: string;
  keyLayout: string;
  parentProviderSnapshotId: string | null;
  objects: Array<{ role: AttestationObjectRole; key: string; sha256: string; size: number }>;
};

export type SnapshotUnderVerification = {
  coverageKind?: string | null;
  orgId?: string;
  deviceId: string;
  jobId: string;
  snapshotId: string;
  storageIdentity: string | null;
  keyLayout: string;
  /** With keyLayout, the snapshot's recorded key root (#7081). */
  keyPrefix: string | null;
};

type Provider = { configId?: string; type: string; config: Record<string, unknown> };

function createPartSizeReader(provider: Provider, orgId?: string) {
  if (provider.type === 's3') {
    const head = createHeadReader(provider.config);
    return async (key: string) => (await head(key))?.size ?? null;
  }
  if (provider.type === 'local') {
    return async (key: string) => {
      const object = await openApiLocalBackupObject(key, orgId, provider.configId);
      await object.handle.close();
      return object.size;
    };
  }
  throw new Error('Unsupported manifest storage provider');
}

export type AttestationVerifyDeps = {
  /** Loads the attestation row and its snapshot (system scope). */
  load: (snapshotDbId: string) => Promise<{
    attestation: AttestationUnderVerification;
    snapshot: SnapshotUnderVerification | null;
    provider: Provider | null;
    /**
     * A brokered write of the snapshot may still change its bytes (its id
     * reservation is sealing, or a completion or delete is in flight): the
     * row is retried later, never decided. Absent = false.
     */
    writeInFlight?: boolean;
    /** While the reservation is sealing: its sealed_until. Absent = unknown. */
    sealedUntil?: Date | null;
  } | null>;
  createPartSizeReader?: typeof createPartSizeReader;
  /** A sidecar (layout, system-state manifest): small enough to hold. */
  fetchObject: (args: { orgId?: string; configId?: string; provider: string; providerConfig: Record<string, unknown>; key: string; maxBytes: number }) => Promise<Uint8Array>;
  /**
   * The manifest, read once as a stream (#11026): it can be hundreds of MB.
   * Rejects with BackupObjectTooLargeError from a declared length over
   * `maxBytes`; the stream errors with it once more than that arrives.
   */
  openObject: (args: { orgId?: string; configId?: string; provider: string; providerConfig: Record<string, unknown>; key: string; maxBytes: number }) => Promise<NodeJS.ReadableStream>;
  /**
   * Rechecks a verified binding or an exhausted retry under lock. Exhaustion
   * leaves the status pending but settles the seed just like a verdict.
   */
  finish: (args: { attestationId: string; snapshotDbId: string; manifestFormatVersion?: 4 } & (
    | { status: 'verified' | 'mismatch'; verifyError: string | null }
    | { status: 'pending'; verifyError: string; charge: number }
  )) => Promise<'verified' | 'mismatch' | 'pending' | null>;
  /**
   * Schedules another attempt for a still-pending row: at `retryAt` when it
   * is given and still ahead (bounded by the maximum backoff), otherwise
   * after the exponential backoff. Null means exhaustion or a lost race.
   * Only finish can write MAX_VERIFY_ATTEMPTS.
   */
  defer: (args: { attestationId: string; reason: string; charge?: number; retryAt?: Date }) => Promise<{ attemptCount: number } | null>;
};

export type AttestationVerifyResult = { outcome: AttestationVerifyOutcome; reason?: string };

/**
 * When to retry a snapshot whose reservation is sealing: once the cleanup job
 * has had a run after sealed_until, i.e. when it is expected to have
 * published the reservation. Null without a known bound.
 */
export function sealingRetryAt(sealedUntil: Date | null | undefined): Date | null {
  if (!sealedUntil || Number.isNaN(sealedUntil.getTime())) return null;
  return new Date(sealedUntil.getTime() + RESERVATION_CLEANUP_EVERY_MS);
}

/**
 * One entry of the manifest of a run attested as full (no parent), which must
 * reference only objects under its own snapshot. Returns a mismatch reason, or
 * null.
 */
function fullRunReferenceProblem(file: unknown, providerSnapshotId: string): string | null {
  const backupPath = file && typeof file === 'object' ? (file as { backupPath?: unknown }).backupPath : undefined;
  if (backupPath === undefined || backupPath === null || backupPath === '') return null;
  if (typeof backupPath !== 'string') return 'manifest_unparseable';
  const scope = classifyBackupObjectKey(backupPath, providerSnapshotId);
  return !scope || scope.kind !== 'own' ? 'unexpected_references' : null;
}

type ManifestCheck =
  | { result: 'mismatch'; reason: string }
  | { result: 'retry'; reason: string; charge?: number }
  | { result: 'match'; problem: string | null; charge?: number };

/**
 * Reads the manifest once, hashing, counting and (for a full run) checking
 * each entry's references as the bytes pass. Only the bounded root probe and
 * one stored part need buffering, and nothing is spooled:
 * nothing is written until the end. The byte checks are decided before the
 * reference check, as when the manifest was read whole, so altered bytes are
 * reported as altered rather than by what they happen to contain.
 */
async function checkManifestObject(
  deps: AttestationVerifyDeps,
  provider: Provider,
  orgId: string | undefined,
  keyRoot: SnapshotKeyRoot,
  object: { sha256: string; size: number },
  snapshotId: string,
  fullRun: boolean,
  onV4Root: () => void,
  coverageKind?: string | null,
): Promise<ManifestCheck> {
  let problem: string | null = null;
  let scanError: ManifestScanError | null = null;
  let scanner: ReturnType<typeof createManifestScanner> | null = createManifestScanner({
    onEntry: (entry) => {
      if (fullRun) problem ??= fullRunReferenceProblem(entry, snapshotId);
    },
  }, { fields: ['coverageKind'] });

  let v4 = false;
  let decoded = false;
  // 5M entries × 616 B at 2 MB/s takes 1,540 s. Allow 260 s for metadata and overhead (30 min total).
  const budgetMs = positiveIntEnv('BACKUP_ATTESTATION_TIME_BUDGET_MS', 1_800_000, 1, Number.MAX_SAFE_INTEGER);
  const started = Date.now();
  const charge = () => decoded && Date.now() - started > budgetMs / 100 ? EXPENSIVE_CHARGE : 1;
  try {
    const deadlineMs = started + budgetMs;
    let sizeReader: ReturnType<typeof createPartSizeReader> | undefined;
    const source = await openManifestSource({
      partSize: (key) => {
        sizeReader ??= (deps.createPartSizeReader ?? createPartSizeReader)(provider, orgId);
        return sizeReader(physicalKeyFor(keyRoot, key));
      },
      open: (key, maxBytes) => deps.openObject({
        orgId, configId: provider.configId, provider: provider.type, providerConfig: provider.config,
        key: physicalKeyFor(keyRoot, key), maxBytes,
      }),
    }, snapshotId, { ...manifestReadOptions(deadlineMs), expected: object });
    v4 = source.format === 'v4';
    // The root already matched the attested size and digest. Its format
    // remains known even if part verification exhausts the retry budget.
    if (v4) onV4Root();
    // Incrementals must also drain the source: v4 checks its logical document
    // and count at EOF, independently of a full run's reference check.
    // Legacy opaque incrementals only have a byte check. Once a JSON object
    // starts, require a complete scan, even if the row has no coverage.
    let checkStart = !v4 && !fullRun && coverageKind == null;
    for await (const chunk of source.stream) {
      decoded = v4;
      if (!scanner) continue;
      if (checkStart) {
        const first = chunk.find((byte: number) => byte !== 32 && byte !== 9 && byte !== 10 && byte !== 13);
        if (first === undefined) continue;
        checkStart = false;
        if (first !== 0x7b) {
          scanner = null;
          continue;
        }
      }
      try {
        await scanner.write(chunk);
      } catch (err) {
        if (!(err instanceof ManifestScanError)) throw err;
        // Keep hashing: whether the bytes are the attested ones still decides first.
        scanError = err;
        scanner = null;
      }
    }
    if (scanner && !checkStart) {
      const scanned = scanner.finish();
      source.verifyEntries(scanned.entries);
      if (scanned.fields?.coverageKind !== (coverageKind ?? undefined)) problem = 'seed_coverage_mismatch';
    }
  } catch (err) {
    if (err instanceof ManifestBindingError) {
      return { result: 'mismatch', reason: `manifest_${err.mismatch}_mismatch` };
    }
    if (err instanceof ManifestBudgetError) {
      const setting = err.reason === 'run_deadline' ? 'BACKUP_ATTESTATION_TIME_BUDGET_MS' : err.setting;
      return { result: 'retry', charge: EXPENSIVE_CHARGE, reason: `manifest_budget_exceeded:${setting}` };
    }
    if (err instanceof ManifestSourceError) {
      switch (err.kind) {
        case 'too_large': return { result: 'mismatch', reason: 'manifest_size_mismatch' };
        case 'not_found': return { result: 'retry', reason: 'object_missing:manifest' };
        case 'over_limit': return { result: 'retry', charge: EXPENSIVE_CHARGE, reason: 'manifest_over_server_limit' };
        case 'root_invalid': return { result: 'mismatch', reason: 'manifest_root_invalid' };
        case 'segment_size_mismatch': return { result: 'mismatch', reason: 'manifest_part_size_mismatch' };
        case 'segment_digest_mismatch': return { result: 'mismatch', reason: 'manifest_part_digest_mismatch' };
        case 'segment_decode': return { result: 'mismatch', reason: 'manifest_part_invalid' };
        case 'logical_mismatch': return { result: 'mismatch', reason: 'manifest_logical_mismatch' };
        case 'segment_missing': return { result: 'retry', reason: 'object_missing:manifest_part', charge: charge() };
        case 'transport':
          if (err.segment) return { result: 'retry', reason: 'fetch_failed:manifest_part', charge: charge() };
      }
    }
    if (!(err instanceof ManifestScanError)) {
      return { result: 'retry', reason: 'fetch_failed:manifest', ...(v4 && { charge: charge() }) };
    }
    scanError = err;
  }
  if (scanError) {
    if (scanError.kind === 'limit') {
      return { result: 'retry', reason: 'manifest_over_server_limit', ...(v4 && { charge: EXPENSIVE_CHARGE }) };
    }
    problem = 'manifest_unparseable';
  }
  return { result: 'match', problem, ...(v4 && { charge: charge() }) };
}

export async function verifySnapshotAttestation(
  snapshotDbId: string,
  deps: AttestationVerifyDeps = defaultVerifyDeps,
): Promise<AttestationVerifyResult> {
  const loaded = await deps.load(snapshotDbId);
  if (!loaded) return { outcome: 'skipped', reason: 'no_attestation' };
  const { attestation, snapshot, provider } = loaded;
  if (attestation.verificationMode !== 'server_fetched') return { outcome: 'skipped', reason: 'not_server_fetched' };
  if (attestation.status !== 'pending') return { outcome: 'skipped', reason: 'already_decided' };
  // A publication job can already be queued when another job parks the row.
  if ((attestation.attemptCount ?? 0) >= MAX_VERIFY_ATTEMPTS) return { outcome: 'skipped', reason: 'parked' };
  if (!snapshot) return { outcome: 'skipped', reason: 'snapshot_gone' };

  const binding: { attestationId: string; snapshotDbId: string; manifestFormatVersion?: 4 } = {
    attestationId: attestation.id, snapshotDbId,
  };
  const finish = async (status: 'verified' | 'mismatch', verifyError: string | null): Promise<AttestationVerifyResult> => {
    const written = await deps.finish({ ...binding, status, verifyError });
    if (!written || written === 'pending') return { outcome: 'skipped', reason: 'already_decided' };
    recordBackupAttestation(written);
    // The write-time re-check may have turned a match into binding_changed.
    const error = written === status ? verifyError : 'binding_changed';
    return error ? { outcome: written, reason: error } : { outcome: written };
  };
  // A later sidecar failure also repeats any manifest work already spent.
  let manifestCharge: number | undefined;
  const defer = async (reason: string, options: { retryAt?: Date } = {}): Promise<AttestationVerifyResult> => {
    const scheduled = await deps.defer({ attestationId: attestation.id, reason, ...(manifestCharge && { charge: manifestCharge }), ...options });
    if (!scheduled) {
      const written = await deps.finish({
        ...binding, status: 'pending', verifyError: reason, charge: manifestCharge ?? 1,
      });
      if (!written) return { outcome: 'skipped', reason: 'already_decided' };
      recordBackupAttestation('verify_parked');
      console.warn(
        `[BackupAttestationVerify] Snapshot ${snapshotDbId} stays pending at attempt count ${MAX_VERIFY_ATTEMPTS} ` +
          `(${reason}); it is no longer retried automatically.`,
      );
    }
    recordBackupAttestation('verify_unavailable');
    return { outcome: 'retry', reason };
  };

  if (
    snapshot.jobId !== attestation.jobId
    || snapshot.deviceId !== attestation.deviceId
    || snapshot.snapshotId !== attestation.providerSnapshotId
    || snapshot.storageIdentity !== attestation.storageIdentity
    // The statement describes the LOGICAL key layout (#7081 I6).
    || attestedKeyLayoutFor(snapshot.keyLayout) !== attestation.keyLayout
  ) {
    return finish('mismatch', 'binding_changed');
  }
  // The attested objects are read at their physical keys under the
  // snapshot's recorded key root; one this server cannot read cannot be
  // verified on the snapshot's behalf.
  const keyRoot = snapshotKeyRootOf(snapshot);
  if (!keyRoot) return finish('mismatch', 'key_root_invalid');

  // Bytes that may still change are never read, let alone decided on.
  if (loaded.writeInFlight) {
    const retryAt = sealingRetryAt(loaded.sealedUntil);
    return defer('snapshot_sealing', retryAt ? { retryAt } : {});
  }

  // The destination must still resolve to the attested storage identity; an
  // edited or missing configuration cannot be read on the snapshot's behalf.
  if (!provider) return defer('provider_unresolved');
  if (normalizeStorageIdentity(provider.type, provider.config) !== attestation.storageIdentity) {
    return defer('storage_identity_changed');
  }

  let manifestSeen = false;
  let manifestProblem: string | null = null;
  for (const object of attestation.objects) {
    if (object.key !== expectedControlKey(attestation.providerSnapshotId, object.role)) {
      return finish('mismatch', `${object.role}_key_mismatch`);
    }
    if (object.role === 'manifest') {
      // A manifest this server will not read is not evidence of tampering
      // (#11026, D7): the row stays pending instead of failing for good.
      if (object.size > MANIFEST_STREAM_MAX_BYTES) return defer('manifest_over_server_limit');
      const checked = await checkManifestObject(
        deps,
        provider,
        snapshot.orgId,
        keyRoot,
        object,
        attestation.providerSnapshotId,
        attestation.parentProviderSnapshotId === null,
        () => { binding.manifestFormatVersion = 4; },
        snapshot.coverageKind,
      );
      switch (checked.result) {
        case 'mismatch':
          return finish('mismatch', checked.reason);
        case 'retry':
          manifestCharge = checked.charge;
          return defer(checked.reason);
        case 'match':
          manifestCharge = checked.charge;
          manifestSeen = true;
          manifestProblem = checked.problem;
          continue;
      }
    }
    if (object.size > ATTESTED_SIDECAR_MAX_BYTES) {
      return finish('mismatch', `${object.role}_too_large`);
    }
    let bytes: Uint8Array;
    try {
      // Bounded by the attested size: a larger stored object is a mismatch
      // without reading it all.
      bytes = await deps.fetchObject({
        orgId: snapshot.orgId,
        configId: provider.configId,
        provider: provider.type,
        providerConfig: provider.config,
        key: physicalKeyFor(keyRoot, object.key),
        maxBytes: object.size,
      });
    } catch (err) {
      if (isBackupObjectTooLarge(err)) return finish('mismatch', `${object.role}_size_mismatch`);
      // A missing object is reported on its own but, like any storage
      // failure, never decides the row.
      if (isBackupObjectNotFound(err)) return defer(`object_missing:${object.role}`);
      return defer(`fetch_failed:${object.role}`);
    }
    if (bytes.byteLength !== object.size) return finish('mismatch', `${object.role}_size_mismatch`);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== object.sha256) return finish('mismatch', `${object.role}_digest_mismatch`);
  }

  if (!manifestSeen) return finish('mismatch', 'manifest_not_attested');
  if (manifestProblem) return finish('mismatch', manifestProblem);

  return finish('verified', null);
}

// ── Default (database + storage) deps ───────────────────────────────────────

function objectsOf(row: typeof backupSnapshotAttestations.$inferSelect): AttestationUnderVerification['objects'] {
  const objects: AttestationUnderVerification['objects'] = [];
  if (row.layoutSha256 !== null && row.layoutSize !== null) {
    objects.push({ role: 'layout', key: expectedControlKey(row.providerSnapshotId, 'layout'), sha256: row.layoutSha256, size: row.layoutSize });
  }
  objects.push({ role: 'manifest', key: row.manifestKey, sha256: row.manifestSha256, size: row.manifestSize });
  if (row.systemStateManifestSha256 !== null && row.systemStateManifestSize !== null) {
    objects.push({
      role: 'system_state_manifest',
      key: expectedControlKey(row.providerSnapshotId, 'system_state_manifest'),
      sha256: row.systemStateManifestSha256,
      size: row.systemStateManifestSize,
    });
  }
  return objects;
}

const systemContext = <T>(fn: () => Promise<T>): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn));

// An overlapping verification must not overwrite a parked row or its reason.
function activeAttestation(attestationId: string) {
  return and(
    eq(backupSnapshotAttestations.id, attestationId),
    eq(backupSnapshotAttestations.status, 'pending'),
    lt(backupSnapshotAttestations.attemptCount, MAX_VERIFY_ATTEMPTS),
  );
}

export const defaultVerifyDeps: AttestationVerifyDeps = {
  load: (snapshotDbId) =>
    systemContext(async () => {
      const [row] = await db
        .select()
        .from(backupSnapshotAttestations)
        .where(eq(backupSnapshotAttestations.snapshotDbId, snapshotDbId))
        .limit(1);
      if (!row) return null;
      const [snapshot] = await db
        .select({
          orgId: backupSnapshots.orgId,
          coverageKind: backupSnapshots.coverageKind,
          seedSeriesId: backupSnapshots.seedSeriesId,
          deviceId: backupSnapshots.deviceId,
          jobId: backupSnapshots.jobId,
          snapshotId: backupSnapshots.snapshotId,
          storageIdentity: backupSnapshots.storageIdentity,
          keyLayout: backupSnapshots.keyLayout,
          keyPrefix: backupSnapshots.keyPrefix,
        })
        .from(backupSnapshots)
        .where(eq(backupSnapshots.id, snapshotDbId))
        .limit(1);
      let provider: Provider | null = null;
      if (snapshot && row.status === 'pending' && row.verificationMode === 'server_fetched') {
        const resolved = await resolveSnapshotProviderConfig(snapshotDbId);
        // Only the destination's own configuration row — never provider
        // details carried in snapshot metadata.
        if (resolved?.config?.provider) {
          provider = { configId: resolved.config.orgId === snapshot.orgId ? resolved.localConfigId : undefined, type: resolved.config.provider, config: asRecord(resolved.config.providerConfig) };
        }
      }
      const write = snapshot ? await readSnapshotWriteState(snapshot.snapshotId) : null;
      return {
        writeInFlight: write?.inFlight ?? false,
        sealedUntil: write?.sealedUntil ?? null,
        attestation: {
          id: row.id,
          snapshotDbId: row.snapshotDbId,
          status: row.status,
          attemptCount: row.attemptCount,
          verificationMode: row.verificationMode,
          deviceId: row.deviceId,
          jobId: row.jobId,
          providerSnapshotId: row.providerSnapshotId,
          storageIdentity: row.storageIdentity,
          keyLayout: row.keyLayout,
          parentProviderSnapshotId: row.parentProviderSnapshotId,
          objects: objectsOf(row),
        },
        snapshot: snapshot ?? null,
        provider,
      };
    }),
  fetchObject: (args) => fetchBackupObjectBytes(args),
  openObject: (args) => openBackupObjectStream(args),
  finish: args =>
    systemContext(async () => {
      const { attestationId, snapshotDbId, status, verifyError } = args;
      // Re-read the binding under a row lock, so a snapshot row rewritten
      // between the read phase and this write cannot end up attested.
      const [snapshot] = await db
        .select({
          jobId: backupSnapshots.jobId,
          orgId: backupSnapshots.orgId,
          coverageKind: backupSnapshots.coverageKind,
          seedSeriesId: backupSnapshots.seedSeriesId,
          deviceId: backupSnapshots.deviceId,
          snapshotId: backupSnapshots.snapshotId,
          storageIdentity: backupSnapshots.storageIdentity,
          keyLayout: backupSnapshots.keyLayout,
          keyPrefix: backupSnapshots.keyPrefix,
        })
        .from(backupSnapshots)
        .where(eq(backupSnapshots.id, snapshotDbId))
        .for('update');
      const [row] = await db
        .select({
          jobId: backupSnapshotAttestations.jobId,
          deviceId: backupSnapshotAttestations.deviceId,
          providerSnapshotId: backupSnapshotAttestations.providerSnapshotId,
          storageIdentity: backupSnapshotAttestations.storageIdentity,
          keyLayout: backupSnapshotAttestations.keyLayout,
          attemptCount: backupSnapshotAttestations.attemptCount,
          manifestSha256: backupSnapshotAttestations.manifestSha256,
        })
        .from(backupSnapshotAttestations)
        .where(activeAttestation(attestationId))
        .for('update');
      if (!snapshot || !row) return null;
      const settleSeed = async (verified = false) => {
        if (!snapshot.seedSeriesId && !(verified && snapshot.coverageKind === null)) return;
        try {
          const { settlePendingSeedSnapshot, closeSeriesForOrdinaryBackup } = await import('./backupSeedPromotion');
          if (snapshot.seedSeriesId) await settlePendingSeedSnapshot(snapshot.seedSeriesId, snapshotDbId);
          else await closeSeriesForOrdinaryBackup(snapshotDbId, snapshot.deviceId, snapshot.storageIdentity);
        } catch (error) {
          // Settlement has its own savepoint. Preserve the decision and log the unresolved pointer.
          console.warn('[BackupAttestation] Seed settlement deferred', {seriesId: snapshot.seedSeriesId, snapshotDbId, error});
        }
      };
      const bound =
        snapshot.jobId === row.jobId
        && snapshot.deviceId === row.deviceId
        && snapshot.snapshotId === row.providerSnapshotId
        && snapshot.storageIdentity === row.storageIdentity
        && attestedKeyLayoutFor(snapshot.keyLayout) === row.keyLayout
        // The objects were fetched under this root. (key_layout/key_prefix
        // are immutable — DB trigger — so it is the root read before the
        // fetch; re-checked here so the dependency is explicit.)
        && snapshotKeyRootOf(snapshot) !== null;
      const marker = bound && args.manifestFormatVersion === 4
        ? { metadata: sql`coalesce(${backupSnapshots.metadata}, '{}'::jsonb) || '{"manifestFormatVersion":4}'::jsonb` }
        : null;
      if (args.status === 'pending') {
        // defer cannot spend the last slot. Recheck under both locks so an
        // overlapping job cannot replace a verdict or settle the seed twice.
        if (row.attemptCount + args.charge < MAX_VERIFY_ATTEMPTS) return null;
        await db.update(backupSnapshotAttestations)
          .set({ attemptCount: MAX_VERIFY_ATTEMPTS, nextAttemptAt: null, verifyError })
          .where(activeAttestation(attestationId));
        if (marker) {
          await db.update(backupSnapshots).set(marker).where(and(
            eq(backupSnapshots.id, snapshotDbId),
            sql`${backupSnapshots.metadata}->'manifestFormatVersion' IS DISTINCT FROM '4'::jsonb`,
          ));
        }
        await settleSeed();
        return 'pending';
      }
      const written: 'verified' | 'mismatch' = args.status === 'verified' && !bound ? 'mismatch' : args.status;
      const moved = await db
        .update(backupSnapshotAttestations)
        .set({
          status: written,
          verifyError: written === status ? verifyError : 'binding_changed',
          verifiedAt: new Date(),
        })
        .where(activeAttestation(attestationId))
        .returning({ id: backupSnapshotAttestations.id });
      if (moved.length === 0) return null;
      await db
        .update(backupSnapshots)
        .set({ integrityStatus: written === 'verified' ? 'attested' : 'attestation_failed', ...marker })
        .where(eq(backupSnapshots.id, snapshotDbId));
      // The snapshot's file index follows the decision, under the same row
      // lock hydration publishes under (backupSnapshotFileIndex.ts): a
      // complete index built from other manifest bytes than the verified ones
      // goes back to 'none' (hydration rebuilds it on its next use), and no
      // index of a snapshot that did not match stays usable. Its rows stay
      // until hydration replaces them; a non-complete index authorizes
      // nothing. Readers apply the same rule (indexMatchesAttestation), so
      // this only keeps the stored state honest.
      if (written === 'verified') {
        await db
          .update(backupSnapshots)
          .set({ fileIndexStatus: 'none', fileIndexError: null })
          .where(and(
            eq(backupSnapshots.id, snapshotDbId),
            eq(backupSnapshots.fileIndexStatus, 'complete'),
            sql`${backupSnapshots.fileIndexManifestSha256} IS DISTINCT FROM ${row.manifestSha256}`,
          ));
      } else {
        await db
          .update(backupSnapshots)
          .set({
            fileIndexStatus: 'failed',
            fileIndexError: "attestation_failed: the snapshot's attestation does not match its stored objects",
          })
          .where(and(eq(backupSnapshots.id, snapshotDbId), eq(backupSnapshots.fileIndexStatus, 'complete')));
        // Verifications waiting on the snapshot end now, with the integrity
        // reason, instead of at their timeout.
        await settleVerificationsForFailedAttestation(snapshotDbId);
      }
      await settleSeed(written === 'verified');
      if (!snapshot.seedSeriesId && snapshot.coverageKind === 'selection_complete' && written === 'mismatch') {
        const { dropDetachedFinalPart } = await import('./backupSeedPromotion');
        await dropDetachedFinalPart(snapshotDbId);
      }
      if (!snapshot.seedSeriesId && snapshot.coverageKind === 'selection_complete' && written === 'verified') {
        // A later run that finished in one slice never opened a series.
        await db.update(backupSnapshots).set({seedPromotedAt: new Date()}).where(and(
          eq(backupSnapshots.id, snapshotDbId), sql`${backupSnapshots.seedDroppedAt} IS NULL`,
        ));
      }
      return written;
    }),
  defer: ({ attestationId, reason, retryAt, charge = 1 }) =>
    systemContext(async () => {
      const backoff = sql`now() + least(
        ${RETRY_BASE_MS}::bigint * power(2, least(${backupSnapshotAttestations.attemptCount}, 30))::bigint,
        ${RETRY_MAX_DELAY_MS}::bigint
      ) * interval '1 millisecond'`;
      // A known retry time that has already passed (a sealing reservation
      // held back by a completion or delete in flight) falls back to the
      // backoff, so a stuck row still backs off and is eventually parked.
      const nextAttemptAt = retryAt
        ? sql`CASE WHEN ${retryAt.toISOString()}::timestamptz > now()
            THEN least(${retryAt.toISOString()}::timestamptz, now() + ${RETRY_MAX_DELAY_MS}::bigint * interval '1 millisecond')
            ELSE ${backoff} END`
        : backoff;
      const [row] = await db
        .update(backupSnapshotAttestations)
        .set({
          attemptCount: sql`${backupSnapshotAttestations.attemptCount} + ${charge}::int`,
          nextAttemptAt,
          verifyError: reason,
        })
        .where(and(activeAttestation(attestationId), lt(backupSnapshotAttestations.attemptCount, MAX_VERIFY_ATTEMPTS - charge)))
        .returning({ attemptCount: backupSnapshotAttestations.attemptCount });
      return row ?? null;
    }),
};
