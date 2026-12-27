import { isPrivateCheckpoint } from './backupSeedProtection';
import { clearBackupWriterPhase } from './backupWriterPhase';
import { and, eq, inArray, like, or, sql } from 'drizzle-orm';
import { safeErrorMessage } from './aiModels/safeDbError';
import { db, runAfterDbContextCommit, runAfterDbContextExit, withDbTransactionIfHeld } from '../db';
import { nudgeConnectionHealth } from './connectionHealth/nudge';
import {
  backupJobs,
  backupSeedSeries,
  backupSnapshotFiles,
  backupSnapshots,
  backupSnapshotRetirements,
  backupPolicies,
  configPolicyBackupSettings,
  backupConfigs,
  IN_FLIGHT_BACKUP_JOB_STATUSES,
  STALE_BACKUP_REAP_MARKER,
} from '../db/schema';
import { reconcileMssqlBackupChain, withVerifiedMssqlMetadata } from './mssqlBackupChain';
import { captureException, captureMessage } from './sentry';
import {
  applyGfsTagsToSnapshot,
  computeExpiresAt,
  resolveGfsConfigForJob,
} from '../jobs/backupRetention';
import { enqueueSnapshotFileIndexHydration } from '../jobs/backupSnapshotFileIndexWorker';
import { checkSeedResult, seedPublishSchema, publishSeedSnapshot, holdUnsupportedDestination, type SeedJob } from './backupSeedPromotion';
import { autoDispatch, autoPublicationRefusal, canReconcileSnapshotSql, nextSkippedRetry, refuseAutoResult } from './backupAutoSlice';
import { pickSeedResult } from './backupSeedResultSchema';
import { completedWithoutRestorePoint, NO_RESTORE_POINT_ERROR } from './backupResultPayload';
import type { ParsedBackupCommandResult } from '../routes/backup/resultSchemas';
import {
  applyBackupSnapshotImmutability,
  checkBackupProviderCapabilities,
} from './backupSnapshotStorage';
import { resolveBackupProtectionForDevice } from './featureConfigResolver';
import { redactSecretsDeep, redactSecretsFromOutput } from './secretRedaction';
import { findForeignSnapshotClaim } from './backupSnapshotOwnership';
import { isPgUniqueViolation } from '../utils/pgErrors';
import { attestAgentResultSnapshot, attestLateAgentResult, attestedJobIdForSnapshot } from './backupAttestation';
import { recordBackupAttestation, recordSnapshotFileIndex, recordSnapshotPublishRefused } from './backupMetrics';
import { isHypervBackupKind, stripInlineIndexDropNote } from '@breeze/shared';
import {
  SNAPSHOT_ID_RESERVATION_CONSTRAINT,
  allowedSnapshotIdsForJob,
  isReservedToAnotherJob,
  loadReservationKeyRoot,
} from './backupSnapshotIdReservations';
import { physicalKeyFor, snapshotKeyRootOf } from './backupKeyLayout';
import { createAuditLog } from './auditService';
import { contentlessEntryKind } from './backupSnapshotEntryKind';

type SnapshotImmutabilityEnforcement = 'application' | 'provider';

type SnapshotProtectionSettings = {
  legalHold: boolean;
  legalHoldReason: string | null;
  isImmutable: boolean;
  immutableUntil: Date | null;
  immutabilityEnforcement: SnapshotImmutabilityEnforcement | null;
  requestedImmutabilityEnforcement: SnapshotImmutabilityEnforcement | null;
  legalHoldSource: 'policy' | 'manual' | null;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Prefix stamped onto a job's pre-existing `error_log` when a #3006 reconcile
 * adoption flips it to `completed`. The run really did fail as far as the
 * agent was concerned; the objects merely survived. Keeping the original text
 * (rather than nulling it, as the agent path does) preserves why.
 */
export const RECONCILE_PRIOR_ERROR_PREFIX = '[reconciled-from-storage] prior failure: ';

function normalizeMetadata(
  metadata: ParsedBackupCommandResult['metadata']
): Record<string, unknown> {
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? { ...metadata }
    : {};
}

/**
 * Bounds on the agent-supplied VSS diagnostics blob persisted to
 * `backup_jobs.vss_metadata` (#3027).
 *
 * The result schema is deliberately permissive (an unmodeled field must never
 * fail the parse and take the snapshot id down with it — the F13 lesson), so
 * the bounding lives HERE, at the last hop before the column. It has to: the
 * only ceiling on the way in is the 5 MB `stdout` cap in agentWs's
 * `commandResultSchema`, which `backup_run` rides because it is not a
 * "critical family" and so never reaches the 512 KB structured cap in
 * `ensureCriticalResultSizeLimits`.
 *
 * Real-world size is tiny — a Windows box registers a few dozen VSS writers —
 * so any result anywhere near these limits is a bug or a hostile agent, and
 * truncating it is strictly better than storing it.
 */
const MAX_VSS_METADATA_BYTES = 64 * 1024;
const MAX_VSS_STRING_LENGTH = 1024;
/**
 * Deliberately small enough that the two string arrays cannot, together, blow
 * the total budget: 2 × 24 × (1024 + overhead) stays well under 64 KiB. An
 * earlier 200 let `unprotectedVolumes` alone reach ~205 KB, which forced the
 * pathological tier and threw away the very field the tier above it exists to
 * preserve. 24 is also far more than any real machine reports — a box with 24
 * unprotected volumes has a bigger problem than a truncated list.
 */
const MAX_VSS_ARRAY_ENTRIES = 24;

/** Actual jsonb cost. `String.length` counts UTF-16 code units, so a non-ASCII
 *  volume label or writer name can be 3× its length in bytes. */
function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}

function boundVssString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.length > MAX_VSS_STRING_LENGTH
    ? `${value.slice(0, MAX_VSS_STRING_LENGTH)}…[truncated]`
    : value;
}

/**
 * Bound a string array, reporting BOTH loss modes separately: entries past the
 * cap, and entries removed because they were not strings.
 *
 * The second is the one that matters. `unprotectedVolumes: [{volume:'D:\\'}]`
 * from a future or buggy agent would otherwise reduce to `[]`, the UI's
 * `length > 0` check would read "no unprotected volumes", and a degraded
 * snapshot would present as clean — #3027's exact failure mode, reintroduced a
 * layer up. Silence is the bug; a note is the fix.
 */
function boundVssStringArray(
  value: unknown,
): { entries: string[]; dropped: number; illTyped: number } | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((entry): entry is string => typeof entry === 'string');
  return {
    entries: strings
      .slice(0, MAX_VSS_ARRAY_ENTRIES)
      .map((entry) => boundVssString(entry) as string),
    dropped: Math.max(0, strings.length - MAX_VSS_ARRAY_ENTRIES),
    illTyped: value.length - strings.length,
  };
}

/** A drive ("C:") or, for a volume without a letter, its id of 49 characters. */
const MAX_VOLUME_NAME_LENGTH = 128;

const isByteCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * The space Windows gives the shadow copies of each drive. The agent sends the
 * list as text (ShadowStorageList, agent/internal/backup/vss/shadow_storage.go),
 * because servers without this function named an unknown list in the warnings of
 * every backup. An entry with an unusable number is dropped as a whole: without
 * its `limitBytes` it would read as "no limit".
 */
function boundShadowStorage(value: unknown): { entries: Record<string, unknown>[]; notes: string[] } {
  let list = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      list = undefined;
    }
  }
  if (!Array.isArray(list)) {
    return { entries: [], notes: ['shadow copy space detail was dropped: the agent did not report it as a list'] };
  }
  const usable = list.filter(
    (entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === 'object' &&
      typeof entry.volume === 'string' && entry.volume !== '' &&
      typeof entry.storageVolume === 'string' && entry.storageVolume !== '' &&
      isByteCount(entry.usedBytes) && isByteCount(entry.highestUsedBytes) &&
      (entry.limitBytes === undefined || isByteCount(entry.limitBytes)),
  );
  const notes: string[] = [];
  if (usable.length > MAX_VSS_ARRAY_ENTRIES) {
    notes.push(`${usable.length - MAX_VSS_ARRAY_ENTRIES} additional shadow copy space entries were dropped`);
  }
  if (list.length > usable.length) {
    notes.push(`${list.length - usable.length} shadow copy space entries were dropped: not usable`);
  }
  return {
    entries: usable.slice(0, MAX_VSS_ARRAY_ENTRIES).map((entry) => ({
      volume: (entry.volume as string).slice(0, MAX_VOLUME_NAME_LENGTH),
      storageVolume: (entry.storageVolume as string).slice(0, MAX_VOLUME_NAME_LENGTH),
      ...(entry.limitBytes === undefined ? {} : { limitBytes: entry.limitBytes }),
      usedBytes: entry.usedBytes,
      highestUsedBytes: entry.highestUsedBytes,
    })),
    notes,
  };
}

/**
 * Normalize + bound + redact the agent's `vssMetadata` before it becomes a
 * jsonb column value. Returns `undefined` when there is nothing to persist, so
 * a legacy agent (which omits the field entirely) leaves the column untouched
 * rather than overwriting a previously-recorded value with NULL.
 *
 * Rebuilt field-by-field rather than stored verbatim: the field arrives as
 * `z.unknown()` at both validation boundaries (deliberately — see the schema
 * comments), so nothing upstream has constrained its shape or size at all.
 * Handing an arbitrary agent-authored object straight to jsonb would persist
 * exactly the unbounded surface these caps exist to remove.
 *
 * Unmodeled TOP-LEVEL keys survive only when scalar — the same "keep scalars,
 * drop containers" rule the agent's own IPC bounding uses (`reduceToScalars`,
 * agent/cmd/breeze-backup/result_bounds.go), so a future agent field is
 * forward-compatible without reopening the hole.
 *
 * NOTHING IS DROPPED SILENTLY. Every loss — count caps, type mismatches,
 * unmodeled containers, size tiers — is named in the persisted `warnings`
 * array, which the UI renders. That is not tidiness: this whole issue exists
 * because a degraded backup reached the server looking clean, and a sanitizer
 * that quietly reduces `unprotectedVolumes` to `[]` would recreate it here.
 */
export function sanitizeVssMetadata(
  raw: ParsedBackupCommandResult['vssMetadata'],
): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;

  const source = raw as Record<string, unknown>;
  const notes: string[] = [];
  const out: Record<string, unknown> = {};
  const MODELED_KEYS = new Set([
    'shadowCopyId', 'creationTime', 'writers', 'exposedPaths',
    'unprotectedVolumes', 'warnings', 'durationMs', 'shadowStorage',
  ]);

  // Unmodeled scalars are kept; unmodeled containers are dropped — but NAMED,
  // so a new agent field that silently does nothing in production is findable
  // instead of a mystery. Modeled keys are handled below and skipped here so a
  // modeled key can never be shadowed by this pass.
  const droppedContainers: string[] = [];
  for (const [key, value] of Object.entries(source)) {
    if (MODELED_KEYS.has(key)) continue;
    if (value === null || typeof value === 'boolean' || typeof value === 'number') {
      out[key] = value;
    } else if (typeof value === 'string') {
      out[key] = boundVssString(value);
    } else if (value !== undefined) {
      droppedContainers.push(key);
    }
  }
  if (droppedContainers.length > 0) {
    notes.push(`unmodeled VSS field(s) dropped: ${droppedContainers.sort().join(', ')}`);
  }

  const shadowCopyId = boundVssString(source.shadowCopyId);
  if (shadowCopyId !== undefined) out.shadowCopyId = shadowCopyId;
  const creationTime = boundVssString(source.creationTime);
  if (creationTime !== undefined) out.creationTime = creationTime;
  if (typeof source.durationMs === 'number' && Number.isFinite(source.durationMs)) {
    out.durationMs = source.durationMs;
  }

  if (Array.isArray(source.writers)) {
    const writers = source.writers.filter(
      (writer): writer is Record<string, unknown> =>
        Boolean(writer) && typeof writer === 'object' && !Array.isArray(writer),
    );
    out.writers = writers.slice(0, MAX_VSS_ARRAY_ENTRIES).map((writer) => {
      const bounded: Record<string, unknown> = {};
      for (const field of ['name', 'id', 'state', 'lastError'] as const) {
        const value = boundVssString(writer[field]);
        if (value !== undefined) bounded[field] = value;
      }
      return bounded;
    });
    if (writers.length > MAX_VSS_ARRAY_ENTRIES) {
      notes.push(`${writers.length - MAX_VSS_ARRAY_ENTRIES} additional VSS writer entries were dropped`);
    }
    if (source.writers.length > writers.length) {
      notes.push(`${source.writers.length - writers.length} VSS writer entries were dropped: not objects`);
    }
  } else if (source.writers !== undefined && source.writers !== null) {
    notes.push('VSS writer detail was dropped: the agent did not report it as a list');
  }

  const unprotected = boundVssStringArray(source.unprotectedVolumes);
  if (unprotected) {
    out.unprotectedVolumes = unprotected.entries;
    if (unprotected.dropped > 0) {
      notes.push(`${unprotected.dropped} additional unprotected-volume entries were dropped`);
    }
    if (unprotected.illTyped > 0) {
      // Load-bearing: an empty unprotectedVolumes reads as "clean snapshot".
      notes.push(`${unprotected.illTyped} unprotected-volume entries were dropped: not strings — this run may have read volumes live`);
    }
  } else if (source.unprotectedVolumes !== undefined && source.unprotectedVolumes !== null) {
    notes.push('unprotected-volume detail was dropped: the agent did not report it as a list — this run may have read volumes live');
  }

  if (source.exposedPaths && typeof source.exposedPaths === 'object' && !Array.isArray(source.exposedPaths)) {
    const all = Object.entries(source.exposedPaths as Record<string, unknown>);
    const entries = all.filter((entry): entry is [string, string] => typeof entry[1] === 'string');
    out.exposedPaths = Object.fromEntries(
      entries.slice(0, MAX_VSS_ARRAY_ENTRIES).map(([volume, path]) => [volume, boundVssString(path) as string]),
    );
    if (entries.length > MAX_VSS_ARRAY_ENTRIES) {
      notes.push(`${entries.length - MAX_VSS_ARRAY_ENTRIES} additional shadow-path entries were dropped`);
    }
    if (all.length > entries.length) {
      notes.push(`${all.length - entries.length} shadow-path entries were dropped: not strings`);
    }
  }

  if (source.shadowStorage !== undefined && source.shadowStorage !== null) {
    const storage = boundShadowStorage(source.shadowStorage);
    if (storage.entries.length > 0) out.shadowStorage = storage.entries;
    notes.push(...storage.notes);
  }

  const warnings = boundVssStringArray(source.warnings);
  const warningEntries = warnings ? [...warnings.entries] : [];
  if (warnings) {
    if (warnings.dropped > 0) {
      notes.push(`${warnings.dropped} additional VSS warnings were dropped`);
    }
    if (warnings.illTyped > 0) {
      notes.push(`${warnings.illTyped} VSS warnings were dropped: not strings`);
    }
  } else if (typeof source.warnings === 'string') {
    // A scalar `warnings` used to be copied by the unmodeled-scalar pass and
    // then ERASED by finish()'s delete. Keep the text — it is a warning.
    warningEntries.push(boundVssString(source.warnings) as string);
  } else if (source.warnings !== undefined && source.warnings !== null) {
    notes.push('VSS warning text was dropped: the agent did not report it as a list');
  }

  const finish = (extraNotes: string[]): Record<string, unknown> => {
    const combined = [...warningEntries, ...notes, ...extraNotes];
    if (combined.length > 0) out.warnings = combined;
    else delete out.warnings;
    return redactSecretsDeep(out) as Record<string, unknown>;
  };

  let result = finish([]);
  if (jsonByteLength(result) <= MAX_VSS_METADATA_BYTES) return result;

  // Still oversize: drop the bulk containers, keeping the scalars and the
  // unprotected-volume list (the field that actually says "this snapshot is
  // incomplete"). Mirrors the agent's tier-2 bulk-field drop.
  delete out.writers;
  delete out.exposedPaths;
  delete out.shadowStorage;
  result = finish(['VSS writer, shadow-path and shadow copy space detail was dropped: the reported metadata exceeded the size limit']);
  if (jsonByteLength(result) <= MAX_VSS_METADATA_BYTES) return result;

  // Pathological — only reachable if the caps above were somehow not enough.
  // Even here, keep `unprotectedVolumes`: discarding it is the one loss that
  // turns a degraded snapshot back into a clean-looking one, which is the
  // entire bug class this function guards.
  //
  // Redacted like every other return: `out` holds pre-redaction values (finish()
  // returns a redacted COPY and leaves `out` untouched), so reading fields off it
  // here without redacting would make this the one path that persists agent text
  // raw. Every exit from this function must be redacted, or the guarantee is not
  // a guarantee.
  const survivingVolumes = Array.isArray(out.unprotectedVolumes)
    ? (out.unprotectedVolumes as string[]).slice(0, MAX_VSS_ARRAY_ENTRIES)
    : [];
  return redactSecretsDeep({
    ...(survivingVolumes.length > 0 ? { unprotectedVolumes: survivingVolumes } : {}),
    warnings: ['VSS metadata was discarded: the reported payload exceeded the size limit'],
  }) as Record<string, unknown>;
}

function resolveSnapshotEncryptionKeyId(metadata: Record<string, unknown>): string | null {
  const direct = getStringValue(metadata, 'encryptionKeyId');
  if (direct && UUID_PATTERN.test(direct)) {
    return direct;
  }

  const encryption = metadata.encryption;
  if (encryption && typeof encryption === 'object' && !Array.isArray(encryption)) {
    const nested = getStringValue(encryption as Record<string, unknown>, 'keyId');
    if (nested && UUID_PATTERN.test(nested)) {
      return nested;
    }
  }

  return null;
}

function getStringValue(
  metadata: Record<string, unknown>,
  key: string
): string | null {
  const value = metadata[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function getFirstStringValue(
  metadata: Record<string, unknown>,
  keys: string[]
): string | null {
  for (const key of keys) {
    const value = getStringValue(metadata, key);
    if (value) {
      return value;
    }
  }
  return null;
}

export function buildSnapshotLabel(
  metadata: Record<string, unknown>,
  timestamp: Date,
): string {
  const vmName = getStringValue(metadata, 'vmName');
  // Both Hyper-V kinds (export and checkpoint, #13125 W05a) label the same way.
  if (isHypervBackupKind(metadata.backupKind) && vmName) {
    return `Hyper-V ${vmName} ${timestamp.toISOString().slice(0, 10)}`;
  }

  const database = getFirstStringValue(metadata, ['database', 'databaseName']);
  if ((metadata.backupKind === 'mssql_database' || metadata.backupKind === 'mssql_backup') && database) {
    const subtype = getFirstStringValue(metadata, ['backupSubtype', 'mssqlBackupType']);
    const suffix = subtype ? ` ${subtype}` : '';
    return `MSSQL ${database}${suffix} ${timestamp.toISOString().slice(0, 10)}`;
  }

  return `Backup ${timestamp.toISOString().slice(0, 10)}`;
}

// How far an agent-reported result timestamp may drift from a trustworthy
// anchor before it is treated as invalid rather than clock skew. The agent
// reports this field verbatim (routes/backup/resultSchemas.ts has no range
// bound on it), and it drives immutableUntil / expiresAt / maxVersions
// pruning order — an unclamped future date would outrank every later backup
// and never expire, so retention would evict real restore points instead.
const SNAPSHOT_TIMESTAMP_SKEW_MS = 5 * 60 * 1000;

/**
 * Clamp an agent-reported snapshot timestamp to [job.createdAt − skew,
 * server receipt time + skew]. A missing/invalid reported value falls back
 * to receipt time — the DB column still needs *a* timestamp, and receipt
 * time is always a trustworthy fallback. A missing/invalid `jobCreatedAt`
 * (e.g. a caller that did not select it) only widens the lower bound to
 * "no floor" rather than throwing; the upper bound — the leg that actually
 * blocks the future-dated retention-evasion primitive — always applies.
 */
export function clampSnapshotTimestamp(
  reported: Date | null,
  jobCreatedAt: Date | null | undefined,
  receivedAt: Date,
): Date {
  if (!reported || Number.isNaN(reported.getTime())) return receivedAt;

  const maxBound = new Date(receivedAt.getTime() + SNAPSHOT_TIMESTAMP_SKEW_MS);
  if (reported.getTime() > maxBound.getTime()) return maxBound;

  const hasValidCreatedAt = jobCreatedAt instanceof Date && !Number.isNaN(jobCreatedAt.getTime());
  if (hasValidCreatedAt) {
    const minBound = new Date(jobCreatedAt.getTime() - SNAPSHOT_TIMESTAMP_SKEW_MS);
    if (reported.getTime() < minBound.getTime()) return minBound;
  }
  return reported;
}

function computeImmutableUntil(
  timestamp: Date,
  immutableDays: number | null,
): Date | null {
  if (!immutableDays || immutableDays < 1) {
    return null;
  }

  const immutableUntil = new Date(timestamp);
  immutableUntil.setUTCDate(immutableUntil.getUTCDate() + immutableDays);
  return immutableUntil;
}

function mergeSnapshotProtectionMetadata(
  metadata: Record<string, unknown>,
  updates: { legalHoldSource?: 'policy' | 'manual' | null },
): Record<string, unknown> {
  const currentProtection =
    metadata.snapshotProtection && typeof metadata.snapshotProtection === 'object' && !Array.isArray(metadata.snapshotProtection)
      ? { ...(metadata.snapshotProtection as Record<string, unknown>) }
      : {};

  const nextProtection = {
    ...currentProtection,
    ...(updates.legalHoldSource === undefined
      ? {}
      : updates.legalHoldSource === null
        ? { legalHoldSource: null }
        : { legalHoldSource: updates.legalHoldSource }),
  };

  return {
    ...metadata,
    snapshotProtection: nextProtection,
  };
}

async function resolveSnapshotProtectionSettingsForJob(
  jobId: string,
  timestamp: Date,
): Promise<SnapshotProtectionSettings> {
  const defaults: SnapshotProtectionSettings = {
    legalHold: false,
    legalHoldReason: null,
    isImmutable: false,
    immutableUntil: null,
    immutabilityEnforcement: null,
    requestedImmutabilityEnforcement: null,
    legalHoldSource: null,
  };

  const [job] = await db
    .select({
      featureLinkId: backupJobs.featureLinkId,
      policyId: backupJobs.policyId,
      deviceId: backupJobs.deviceId,
    })
    .from(backupJobs)
    .where(eq(backupJobs.id, jobId))
    .limit(1);

  if (!job) {
    return defaults;
  }

  if (job.deviceId && job.featureLinkId) {
    const resolved = await resolveBackupProtectionForDevice(job.deviceId);
    if (resolved) {
      const immutableUntil = computeImmutableUntil(timestamp, resolved.immutableDays);
      return {
        legalHold: resolved.legalHold,
        legalHoldReason: resolved.legalHoldReason,
        isImmutable: resolved.immutabilityMode !== null && immutableUntil !== null,
        immutableUntil,
        immutabilityEnforcement: resolved.immutabilityMode,
        requestedImmutabilityEnforcement: resolved.immutabilityMode,
        legalHoldSource: resolved.legalHold ? 'policy' : null,
      };
    }
  }

  if (job.featureLinkId) {
    const [settings] = await db
      .select({
        retention: configPolicyBackupSettings.retention,
      })
      .from(configPolicyBackupSettings)
      .where(eq(configPolicyBackupSettings.featureLinkId, job.featureLinkId))
      .limit(1);

    const retention =
      settings?.retention && typeof settings.retention === 'object' && !Array.isArray(settings.retention)
        ? settings.retention as Record<string, unknown>
        : null;

    const legalHold = retention?.legalHold === true;
    const legalHoldReason =
      typeof retention?.legalHoldReason === 'string' && retention.legalHoldReason.trim().length > 0
        ? retention.legalHoldReason.trim()
        : null;
    const immutabilityMode =
      retention?.immutabilityMode === 'application' || retention?.immutabilityMode === 'provider'
        ? retention.immutabilityMode
        : null;
    const immutableDays =
      typeof retention?.immutableDays === 'number' && retention.immutableDays > 0
        ? retention.immutableDays
        : null;

    const immutableUntil =
      immutabilityMode === 'application' || immutabilityMode === 'provider'
        ? computeImmutableUntil(timestamp, immutableDays)
        : null;

    return {
      legalHold,
      legalHoldReason,
      isImmutable:
        (immutabilityMode === 'application' || immutabilityMode === 'provider') &&
        immutableUntil !== null,
      immutableUntil,
      immutabilityEnforcement: immutabilityMode,
      requestedImmutabilityEnforcement: immutabilityMode,
      legalHoldSource: legalHold ? 'policy' : null,
    };
  }

  if (job.policyId) {
    const [policy] = await db
      .select({
        legalHold: backupPolicies.legalHold,
        legalHoldReason: backupPolicies.legalHoldReason,
      })
      .from(backupPolicies)
      .where(eq(backupPolicies.id, job.policyId))
      .limit(1);

    return {
      ...defaults,
      legalHold: policy?.legalHold === true,
      legalHoldReason:
        typeof policy?.legalHoldReason === 'string' && policy.legalHoldReason.trim().length > 0
          ? policy.legalHoldReason.trim()
          : null,
      legalHoldSource: policy?.legalHold === true ? 'policy' : null,
    };
  }

  return defaults;
}

async function resolveBackupConfigStorage(
  configId: string | null,
): Promise<{ provider: string | null; providerConfig: unknown } | null> {
  if (!configId) return null;

  const [config] = await db
    .select({
      provider: backupConfigs.provider,
      providerConfig: backupConfigs.providerConfig,
    })
    .from(backupConfigs)
    .where(eq(backupConfigs.id, configId))
    .limit(1);

  return config ?? null;
}

/**
 * #3036 — one-shot guard for the diagnostic re-read's own failure capture. The
 * condition that breaks the re-read (renamed column, statement timeout) breaks
 * it for EVERY dropped result, and BullMQ retries multiply that, so Sentry gets
 * the first occurrence and `console.warn` keeps the rest. Same shape as
 * `reportedContextlessSites` in db/index.ts.
 */
let predicateMissDiagnosticFailureReported = false;

/** Test-only reset so the one-shot guard cannot leak across cases. */
export function __resetBackupPredicateMissDiagnosticGuardForTests(): void {
  predicateMissDiagnosticFailureReported = false;
}

/**
 * #3036 — explain a 0-row backup-job UPDATE.
 *
 * The write predicate is `id = jobId AND device_id = deviceId AND <status
 * guard>`. Three different things produce no row: the job is not in an adoptable
 * status (routine — a user cancel, an already-terminal job, a duplicate result);
 * the caller named a device that does not own the job (never expected; a bug or
 * a genuine cross-tenant attempt); or the job is gone/invisible. Collapsing them
 * into one "job was not in-flight" log is how a narrowed predicate becomes a
 * silent no-op, so re-read the row and say which it was.
 *
 * Every branch emits a line, including the routine status-guard case: the
 * caller's pre-existing orphan warning only fires for `isSuccessResult &&
 * providerSnapshotId`, so a dropped FAILED result (or a success with no snapshot
 * id, e.g. the `skipped` zero-file run) would otherwise leave no trace anywhere —
 * and `backupWorker.processResults` discards this function's return value and
 * logs "result processed" regardless.
 *
 * Diagnostic only: the result is dropped either way.
 *
 * The re-read runs in a NESTED `db.transaction`, i.e. a postgres.js SAVEPOINT
 * with its own `uncaughtError` scope. This is load-bearing, not cosmetic. Every
 * caller runs inside `withDbAccessContext`/`withSystemDbAccessContext`, which is
 * `sql.begin`; a statement that fails on the ambient `db` proxy both aborts the
 * outer transaction (every later statement then gets 25P02 — on the hyperv/mssql
 * routes that is the `markBackupJobFailedIfInFlight` in their catch, leaving the
 * job stuck `running`) and is re-thrown at commit even though we handled it. A
 * bare try/catch here cannot prevent either. See
 * `__tests__/integration/dbSavepointErrorIsolation.integration.test.ts` (#2189);
 * per its caveat the query MUST be issued on `tx`, not the ambient proxy.
 *
 * The re-read is subject to the ambient RLS context. Under the org-scoped
 * callers that means another tenant's job reads back as absent — but the path
 * that motivated this change (agent → BullMQ → backupWorker) runs system-scoped,
 * where RLS hides nothing, so do not treat that as the control.
 */
async function reportBackupJobPredicateMiss(params: {
  jobId: string;
  deviceId: string;
  source: 'agent' | 'reconcile';
}): Promise<'seed_refused' | void> {
  const { jobId, deviceId, source } = params;
  try {
    const [row] = await db.transaction((tx) =>
      tx
        .select({
          deviceId: backupJobs.deviceId,
          orgId: backupJobs.orgId,
          status: backupJobs.status,
          ...(source === 'reconcile' ? {
            canReconcile: canReconcileSnapshotSql(), seedOrdinal: backupJobs.seedOrdinal, seedSeriesId: backupJobs.seedSeriesId, seedSliceKind: backupJobs.seedSliceKind,
          } : {}),
        })
        .from(backupJobs)
        .where(eq(backupJobs.id, jobId))
        .limit(1)
    );

    if (!row) {
      // The job does not exist, or is invisible under the caller's RLS context.
      // NOT an error-level event: `backup_jobs` is in both the device and org
      // cascade lists, so offboarding a device (or erasing an org) with a result
      // still in the BullMQ queue reaches here legitimately, and BullMQ retries
      // would multiply it. Warning level keeps it findable without burying a
      // real cross-tenant miss.
      const msg =
        `[BackupPersistence] Backup result for job ${jobId} (reported device ${deviceId}, source: ${source}) ` +
        `matched no job row — the job was deleted, or is not visible in this tenant context.`;
      console.warn(msg);
      captureMessage(msg, {
        eventCode: 'backup_result_job_not_found',
        tags: { backup_result_source: source },
      });
      return;
    }

    if (row.deviceId !== deviceId) {
      const msg =
        `[BackupPersistence] Rejected a backup result for job ${jobId} (source: ${source}): reported by device ` +
        `${deviceId} but the job belongs to device ${row.deviceId}. The result was dropped.`;
      console.error(msg);
      captureException(new Error(msg));
      return;
    }

    if (source === 'reconcile' && !row.canReconcile && (row.seedOrdinal != null || row.seedSeriesId != null || row.seedSliceKind != null)) {
      console.warn('[BackupPersistence] Skipping seed job reconciliation', {jobId, deviceId});
      return 'seed_refused';
    }

    // Device matches ⇒ the status guard rejected this. Routine, so log-only —
    // but log it, because for a failed result this is the ONLY signal produced.
    // `row.status` is the status at diagnosis time, read after the UPDATE.
    console.warn(
      `[BackupPersistence] Dropped a backup result for job ${jobId} (device ${deviceId}, source: ${source}): ` +
      `the job already has status "${row.status}". Breeze kept the recorded status.`
    );
  } catch (err) {
    // The re-read failed. Normally the savepoint's rollback has already restored
    // the outer transaction, so the caller's drop still lands cleanly. (Not an
    // unconditional guarantee: if the outer transaction were ALREADY aborted on
    // entry, `savepoint sN` fails before postgres.js's try block and nothing is
    // rolled back — but that caller is doomed regardless.)
    //
    // Captured, because a diagnostic that fails 100% of the time — a renamed
    // column, a statement timeout — is otherwise invisible forever. But captured
    // ONCE: that same always-failing condition fires per dropped result times
    // BullMQ retries, and this repo has burned its Sentry quota on exactly that
    // shape before (see reportContextlessWrite's per-site dedup and the
    // held-context throttle in db/index.ts). Logs stay complete either way.
    console.warn(
      `[BackupPersistence] Could not diagnose why the backup result for job ${jobId} matched no row:`,
      err instanceof Error ? err.message : err
    );
    if (!predicateMissDiagnosticFailureReported) {
      predicateMissDiagnosticFailureReported = true;
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        backup_predicate_miss_diagnostic: 'true',
      });
    }
  }
}

/**
 * D18 §3.1: the two reasons the late-result fence below can reject a result.
 * Exported (not a private string literal) so backupSnapshotReconcile.ts's
 * "refuse to re-adopt an already-fenced job" check reads this SAME source of
 * truth instead of a hand-copied regex — a prose edit to the errorLog
 * message here can no longer silently desync the two and let reconcile
 * resurrect a job this fence deliberately failed (review fix).
 */
export type LateResultFenceReason = 'publish_lease_expired' | 'base_retired';
export const LATE_RESULT_FENCE_REASON_PATTERN: RegExp = /publish_lease_expired|base_retired/;

/**
 * D18 §3.1 late-result fence: a result for a job already in the reaped
 * 'failed' terminal status (STALE_BACKUP_REAP_MARKER) is accepted only if its
 * publish_lease_expires_at is STRICTLY IN THE FUTURE (review fix: a NULL
 * lease is now a REJECT, not an implicit pass — every job this wave dispatches
 * always carries one, so NULL on a reaped-terminal job is anomalous/legacy
 * and must fail closed) AND (it has no base pin, or its base row still
 * exists — scoped by the JOB's own storage_identity, since
 * backup_snapshots.snapshot_id carries no uniqueness constraint,
 * schema/backup.ts — and is not retired). Otherwise the caller must record
 * the result as failed with a distinguishing reason instead of flipping the
 * job to completed.
 */
async function checkLateResultBaseFence(job: {
  baseSnapshotId: string | null;
  publishLeaseExpiresAt: Date | null;
  storageIdentity: string | null;
}): Promise<{ ok: true } | { ok: false; reason: LateResultFenceReason }> {
  if (!job.publishLeaseExpiresAt || job.publishLeaseExpiresAt.getTime() <= Date.now()) {
    return { ok: false, reason: 'publish_lease_expired' };
  }
  if (!job.baseSnapshotId) return { ok: true };

  const [baseRow] = await db
    .select({ id: backupSnapshots.id })
    .from(backupSnapshots)
    .where(
      and(
        eq(backupSnapshots.snapshotId, job.baseSnapshotId),
        eq(backupSnapshots.storageIdentity, job.storageIdentity ?? ''),
      ),
    )
    .limit(1);
  if (!baseRow) return { ok: false, reason: 'base_retired' };

  const [retirement] = await db
    .select({ id: backupSnapshotRetirements.id })
    .from(backupSnapshotRetirements)
    .where(
      and(
        eq(backupSnapshotRetirements.storageIdentity, job.storageIdentity ?? ''),
        eq(backupSnapshotRetirements.snapshotId, job.baseSnapshotId),
      ),
    )
    .limit(1);
  return retirement ? { ok: false, reason: 'base_retired' } : { ok: true };
}

/**
 * Which file-index hydration, if any, a freshly persisted snapshot needs.
 *
 * - Every S3 snapshot gets a full-index request, even when it references no
 *   older snapshots: brokered storage reads serve file, system_image and
 *   application snapshots through the file index, and a generic verify of a
 *   `database` snapshot does too (only the MSSQL restore/verify commands read
 *   it from its one metadata-named object). Local destinations are never
 *   served by brokered reads, so a full local snapshot needs nothing.
 * - Otherwise a snapshot with references still needs the referenced-origin
 *   index that token-mode recovery requires (W09, #6464).
 * - A snapshot whose index is already server-verified needs nothing.
 * - A snapshot of more than EAGER_HYDRATION_MAX_ENTRIES entries is left for
 *   its first use (#11026, Open Decision 3): its rows cost about 145 MB or more
 *   per retained snapshot, most of which nobody opens. Browse, selective
 *   restore, a brokered read and the recovery-creation preflight each request
 *   the index when they find it missing, so nothing depends on it existing
 *   beforehand. An unknown count keeps the request.
 */
export const EAGER_HYDRATION_MAX_ENTRIES = 250_000;

/**
 * Entries a snapshot's index will hold.
 *
 * The agent reports `filesBackedUp` as every manifest entry, reference entries
 * included, and counts `referencedFiles` from that same list, so the
 * references are a part of `filesBackedUp`, not an addition to it (#11743;
 * agent/internal/backup/backup.go, both the normal and the journal-adoption
 * path). `referencedFiles` is a lower bound: it stands in when `filesBackedUp`
 * is absent, and a malformed report with fewer files than references still
 * counts at least the references.
 */
export function indexedEntriesOf(result: { filesBackedUp?: number; referencedFiles?: number }): number | undefined {
  if (result.filesBackedUp === undefined && result.referencedFiles === undefined) return undefined;
  return Math.max(result.filesBackedUp ?? 0, result.referencedFiles ?? 0);
}

export function snapshotIndexHydrationReason(params: {
  storageIdentity: string | null;
  referencedFiles: number | undefined;
  fileIndexStatus: string | null | undefined;
  indexedEntries: number | undefined;
}): 'result_brokered_read' | 'result' | null {
  if (params.fileIndexStatus === 'complete') return null;
  if (params.indexedEntries !== undefined && params.indexedEntries > EAGER_HYDRATION_MAX_ENTRIES) return null;
  if (params.storageIdentity?.startsWith('s3::')) {
    return 'result_brokered_read';
  }
  if (params.referencedFiles !== undefined && params.referencedFiles > 0) return 'result';
  return null;
}

type ApplyBackupCommandResultParams = Parameters<typeof applyBackupCommandResult>[0];
type ApplyBackupCommandResultOutcome = Awaited<ReturnType<typeof applyBackupCommandResult>>;

/**
 * Records a backup job's terminal result (see applyBackupCommandResult below).
 *
 * #11772: an applied result can change whether its destination is failing, so
 * the connection-health `backup_destination` source is asked to look again
 * once the write commits (a rollback drops the request). The nudge coalesces
 * per kind and never throws, so it costs at most one reconcile of the kind per
 * delay window whatever the result volume.
 */
export async function applyBackupCommandResultToJob(
  params: ApplyBackupCommandResultParams,
): Promise<ApplyBackupCommandResultOutcome> {
  const outcome = await applyBackupCommandResult(params);
  if (outcome.applied) {
    runAfterDbContextCommit('backupDestinationHealth.nudge', () => nudgeConnectionHealth('backup_destination'));
  }
  return outcome;
}

async function applyBackupCommandResult(params: {
  jobId: string;
  orgId: string;
  deviceId: string;
  resultStatus: string;
  /**
   * The AGENT's own terminal status for the run, when it reported one. Passed
   * separately from `resultStatus` (which is the outer, binary
   * completed/failed command status) because the two collide by name on the
   * queue payload — see backupProcessResultSchema. `partial` can only ever
   * arrive here (#3000).
   */
  agentStatus?: string;
  result: ParsedBackupCommandResult & { error?: string };
  /**
   * Where this "result" came from. `'agent'` (the default) is a real terminal
   * result off the WS/queue path. `'reconcile'` (#3006) is a result synthesized
   * from a snapshot manifest found in storage by
   * `reconcileOrphanedBackupSnapshots`, which adopts already-uploaded objects
   * into a restore point for a job whose terminal result was lost in transit.
   *
   * The only behavioural difference is the status guard: a reconcile
   * completion may also flip a job the agent itself reported `failed` (no
   * stale-reaper marker), because the manifest in the bucket is direct
   * evidence the upload finished regardless of what the job row says. It still
   * must NOT resurrect a `cancelled` job — see the guard below.
   */
  source?: 'agent' | 'reconcile';
  /**
   * True only when the caller bound this result to its dispatch: the WS
   * handler consumed the job's dispatch expectation, or the result arrived on
   * the dispatched command's own channel. Snapshot attestations are recorded
   * only for such results (services/backupAttestation.ts). Ignored for
   * `source: 'reconcile'`, which never records one.
   */
  dispatchExpectationVerified?: boolean;
}): Promise<{
  applied: boolean;
  snapshotDbId: string | null;
  providerSnapshotId: string | null;
}> {
  const { jobId, orgId, deviceId, resultStatus, agentStatus, result, source = 'agent' } = params;
  const dispatchExpectationVerified = source === 'agent' && params.dispatchExpectationVerified === true;
  const providerSnapshotId = result.snapshot?.id ?? result.snapshotId ?? null;
  // The agent (or, on this leg, a synthesized reconcile result already vetted
  // against reconcile's own `foreignClaimed` check) is authoritative for the
  // job it is completing, not for the snapshot id it names. An unchecked id
  // here lets this device's terminal result adopt another device's snapshot
  // into a product-verified restore point.
  //
  // findForeignSnapshotClaim runs its SELECTs under THIS request's own
  // org-scoped RLS context (see db/index.ts — the agent WS/REST path never
  // holds system scope), so it can only ever see a row belonging to this
  // caller's OWN org. That makes it a real, sound guard against a SIBLING
  // DEVICE IN THE SAME ORG (RLS restricts by org, not by device) — but it is
  // NOT a guard against a different org's row on a destination shared across
  // orgs; that row is invisible to this SELECT by design. The actual cross-org guarantee is the
  // snapshot id reservation (`backup_snapshot_id_reservations`, keyed by the
  // id alone, whatever storage identity or endpoint spelling a row names),
  // which the backup_snapshots insert trigger reserves or matches at INSERT
  // time below, backed by the `backup_snapshots_storage_identity_snapshot_id_uq`
  // constraint (see `isPgUniqueViolation` handling) —
  // Postgres refuses the conflicting row regardless of what this session's
  // RLS context can see, with no need to escalate to system scope (which
  // would double-hold a pooled connection under this request's own
  // transaction, the #2417/#6671 shape) to find out who holds it.
  // A brokered write may only publish the snapshot id its write session was
  // issued (or resumed onto). A result naming any other id is refused
  // outright — the job fails and the refusal is audited — before anything is
  // recorded for it.
  if (source === 'reconcile' && (result.seedCoverageKind || result.snapshot?.coverageKind || result.snapshot?.coverage)) {
    return { applied: false, snapshotDbId: null, providerSnapshotId };
  }
  let reserved = false;
  if (resultStatus === 'completed' && providerSnapshotId) {
    const allowed = await allowedSnapshotIdsForJob(jobId);
    reserved = !!allowed?.includes(providerSnapshotId);
    if (allowed && !reserved) {
      await refuseSnapshotReservationMismatch({ jobId, orgId, deviceId, reportedSnapshotId: providerSnapshotId, source,
        automatic: result.seedFit || result.seedDeclinedReason === 'ordinary_run' ||
          (result.seedSeriesId === null && result.seedOrdinal === 1 && result.seedBaseEpoch === 0),
      });
      return { applied: true, snapshotDbId: null, providerSnapshotId };
    }
  }

  const noRestorePoint = completedWithoutRestorePoint(resultStatus, agentStatus, result);

  const snapshotOwnershipConflict = providerSnapshotId
    ? await findForeignSnapshotClaim({ snapshotId: providerSnapshotId, callerDeviceId: deviceId, callerOrgId: orgId })
    : null;
  if (snapshotOwnershipConflict) {
    // crossOrg can be true here on the one call site that runs system-scoped
    // (jobs/backupWorker.ts's BullMQ consumer) — every other call site's RLS
    // context makes a cross-org row invisible to the SELECT above, so this
    // branch is reachable there but the case above is never cross-org on
    // the agent WS/REST legs.
    const msg =
      `[BackupPersistence] Dropped snapshotId "${providerSnapshotId}" reported by device ${deviceId} ` +
      `for job ${jobId} — already claimed by device ${snapshotOwnershipConflict.ownerDeviceId}` +
      (snapshotOwnershipConflict.crossOrg ? ' in a different org' : ' in this org') + '.';
    console.warn(msg);
    captureException(new Error(msg));
  }
  const metadata = normalizeMetadata(result.metadata);
  delete metadata.privateSeedCheckpoint;
  const now = new Date();
  // #11026: a file list too big to send with the result is not lost, it is in
  // the snapshot's manifest, so the helper's note about it is not a job problem
  // and never reaches errorLog. The count stays on the snapshot, for telemetry.
  const { warning: resultWarning, droppedEntries: inlineDroppedEntries } = stripInlineIndexDropNote(result.warning);

  const updateData: Record<string, unknown> = {
    seedResult: resultStatus === 'completed'
      ? sql`NULLIF(${clearBackupWriterPhase()} - 'agentRestarted', '{}'::jsonb)`
      : clearBackupWriterPhase(),
    updatedAt: now,
    completedAt: now,
  };

  // The outer resultStatus is binary (completed/failed) — it is derived from
  // the agent's success bool, not from the agent's own terminal status. A run
  // that produced a real snapshot but lost a disproportionate share of its work
  // reports success:true with an inner status of `partial` (#3000), and MUST
  // still take the whole success path below: the snapshot is real, restorable
  // and has to get its backup_snapshots row. The ONLY difference is the status
  // value written to the job.
  //
  // Any inner status other than `partial` collapses to `completed` on purpose:
  // the agent's vocabulary includes `skipped`/`stopped`, which are not
  // backup_status enum values and would fail the UPDATE outright.
  //
  // #5396: `completed` means every file was read. A success run that still
  // counted per-file failures (errorCount > 0) but stayed under the agent's
  // partial threshold is `completed_with_errors`. Derived HERE from errorCount
  // rather than trusted from the agent's inner status because every agent
  // already in the field reports such a run as plain `completed` — the
  // derivation makes the honest status reach the whole fleet without an agent
  // release. An agent that reports `completed_with_errors` itself is accepted
  // as-is. `partial` (over the threshold) takes precedence.
  const isSuccessResult = resultStatus === 'completed';
  const hadFileFailures = typeof result.errorCount === 'number' && result.errorCount > 0;
  let terminalStatus: 'completed' | 'completed_with_errors' | 'partial' | 'failed';
  if (!isSuccessResult) {
    terminalStatus = 'failed';
  } else if (agentStatus === 'partial') {
    terminalStatus = 'partial';
  } else if (agentStatus === 'completed_with_errors') {
    terminalStatus = 'completed_with_errors';
  } else {
    // Collapse LOUDLY. Silently greening an agent status we do not model is the
    // #3000 bug class itself — `skipped` (a run that protected zero files)
    // already reaches here as success:true, and a future `degraded`/`incomplete`
    // would too. We still record `completed` (the alternative is a non-enum
    // value that fails the UPDATE outright and loses the whole result), but an
    // operator must be able to find it afterwards.
    if (agentStatus && agentStatus !== 'completed' &&
        !(agentStatus === 'skipped' && result.seedDeclinedReason === 'ordinary_run' && !providerSnapshotId)) {
      const msg =
        `[BackupPersistence] Unrecognized agent terminal status "${agentStatus}" for job ${jobId} ` +
        `(device ${deviceId}) recorded as '${hadFileFailures ? 'completed_with_errors' : 'completed'}' — the run may not be a good restore point.`;
      console.warn(msg);
      captureException(new Error(msg));
    }
    terminalStatus = hadFileFailures ? 'completed_with_errors' : 'completed';
  }

  // A resumed or adopted snapshot can include this prefix's earlier uploads.
  // Only the helper knows how much this run sent, even when publication fails.
  const uploadMarker = result.uploadedBytes !== undefined ? { uploadCountReported: true } : {};
  if (result.uploadedBytes !== undefined) {
    updateData.transferredSize = result.uploadedBytes;
  }
  // #2434: only store redacted diagnostics. The job has no warning column.
  // Keep successful warnings in the result JSON even for non-seed jobs,
  // where VSS metadata must stay absent unless a VSS session actually ran.
  const warning = isSuccessResult && resultWarning ? redactSecretsFromOutput(resultWarning) : undefined;
  if (isSuccessResult) {
    updateData.status =
      source === 'reconcile' && terminalStatus === 'completed'
        ? // #5396: a reconcile result is synthesized from the manifest and
          // carries no errorCount, so it cannot tell a clean run from one with
          // file failures. When it re-adopts a half-written completed_with_errors
          // job (see the reconcile guard below), keep that status rather than
          // laundering the run back to a clean `completed`.
          sql`CASE WHEN ${backupJobs.status} = 'completed_with_errors' THEN 'completed_with_errors'::backup_status ELSE 'completed'::backup_status END`
        : terminalStatus;
    updateData.fileCount = result.filesBackedUp ?? null;
    updateData.totalSize = result.bytesBackedUp ?? null;
    updateData.backupType = result.backupType ?? null;
    if (warning && terminalStatus !== 'completed') {
      // Partial and completed_with_errors logs explain real file failures.
      updateData.errorLog = warning;
    } else if (source === 'reconcile') {
      // #3006: a reconcile adoption may flip a job the AGENT genuinely failed
      // (no reaper marker). Nulling error_log there would destroy the only
      // record of why the run reported failure — the exact forensic trail
      // someone needs to explain a snapshot attributed by write time alone.
      // Preserve it, marked as historical, instead of clearing it.
      // The self-match arm keeps this idempotent. Re-adoption is an EXPECTED
      // path (that is the whole reason `completed` is adoptable — see
      // ADOPTABLE_JOB_STATUSES), and without it each retry would re-prefix,
      // yielding "[reconciled-from-storage] prior failure: [reconciled-from-
      // storage] prior failure: disk full". Postgres LIKE treats only % _ \
      // as special, so the literal `[` needs no escaping.
      updateData.errorLog = sql`
        CASE
          WHEN ${backupJobs.errorLog} IS NULL THEN NULL
          WHEN ${backupJobs.errorLog} LIKE ${`%${STALE_BACKUP_REAP_MARKER}%`} THEN NULL
          WHEN ${backupJobs.errorLog} LIKE ${`${RECONCILE_PRIOR_ERROR_PREFIX}%`} THEN ${backupJobs.errorLog}
          ELSE ${RECONCILE_PRIOR_ERROR_PREFIX} || ${backupJobs.errorLog}
        END
      `;
    } else {
      // FIX 7: clear any prior error_log so a job that ultimately SUCCEEDED
      // doesn't keep showing a leftover error — in particular the stale-reaper
      // failure note when this completion is flipping a reaped job back to
      // completed (see the widened status guard below).
      updateData.errorLog = null;
    }
    if (warning && terminalStatus === 'completed') {
      updateData.seedResult = { warning, ...uploadMarker };
    } else if (result.uploadedBytes !== undefined) {
      updateData.seedResult = sql`COALESCE(${updateData.seedResult}, '{}'::jsonb) || '{"uploadCountReported":true}'::jsonb`;
    }
    if (result.errorCount !== undefined) {
      // Partial success: the agent uploaded some files but N failed — record
      // the count so the job list doesn't render a green job with 0 errors
      // over an incomplete restore point.
      updateData.errorCount = result.errorCount;
    }
    if (result.referencedBytes !== undefined) {
      // Incremental dedup: bytes referenced from a prior snapshot instead of
      // re-uploaded this run. Only write when the agent reports it — a
      // legacy agent omits the field entirely, and the column must stay NULL
      // rather than being coerced to 0.
      updateData.referencedSize = result.referencedBytes;
    }
    if (result.referencedFiles !== undefined) {
      updateData.referencedFiles = result.referencedFiles;
    }
    // #5410: legacy helpers report processed bytes during the run. Their
    // best terminal estimate is protected bytes minus prior references.
    if (result.uploadedBytes === undefined && result.bytesBackedUp !== undefined) {
      updateData.transferredSize =
        result.referencedBytes !== undefined
          ? Math.max(0, result.bytesBackedUp - result.referencedBytes)
          : result.bytesBackedUp;
    }
  } else {
    updateData.status = terminalStatus;
    // Both, not either. `error` is the failure reason; `warning` is the run's
    // degradation note — on a Windows run that is where "VSS shadow copy could
    // not be created, every path was read live" lives, and there is no
    // vssMetadata on that branch to carry it instead. The old `??` chain always
    // picked `error` (it is populated on every failure path) and discarded the
    // warning entirely, so the one diagnostic explaining WHY the run was
    // degraded never reached the UI.
    const failureParts = [result.error, resultWarning].filter(
      (part): part is string => typeof part === 'string' && part.length > 0
    );
    updateData.errorLog = redactSecretsFromOutput(
      // Dedupe: some paths route the same text to both fields.
      [...new Set(failureParts)].join('; ') || 'Unknown error'
    );
    if (result.backupType) {
      updateData.backupType = result.backupType;
    }
  }

  if (providerSnapshotId && !snapshotOwnershipConflict) {
    updateData.snapshotId = providerSnapshotId;
  }

  // #3027: VSS diagnostics land on BOTH the success and failure branches, on
  // purpose. A failed run's writer states are the more valuable of the two —
  // "which writer wedged" is the question you ask about a failure — and a
  // *successful* run whose volumes were read live is precisely the
  // "backed up, but every locked file was skipped" case that motivated this.
  // Only written when the agent reported it: a legacy agent omits the key
  // entirely, and the column must keep whatever it already held rather than be
  // overwritten with NULL.
  const vssMetadata = sanitizeVssMetadata(result.vssMetadata);
  if (vssMetadata !== undefined) {
    updateData.vssMetadata = vssMetadata;
  } else if (result.vssMetadata !== undefined && result.vssMetadata !== null) {
    // The agent sent SOMETHING and it was unusable (a bare string, a number, an
    // array). `z.unknown()` at both boundaries means nothing upstream rejected
    // it, which is correct — but absent and present-but-broken must not look
    // identical, or a fleet-wide agent regression that malformed this field is
    // invisible forever. Same treatment as an unmodeled terminal status above.
    const msg =
      `[BackupPersistence] Agent sent unusable vssMetadata (${Array.isArray(result.vssMetadata) ? 'array' : typeof result.vssMetadata}) ` +
      `for job ${jobId} (device ${deviceId}); VSS diagnostics discarded for this run.`;
    console.warn(msg);
    captureException(new Error(msg));
  }

  // FIX 7: a genuinely-successful backup whose result lands AFTER the stale
  // reaper already flagged the job `failed` must still be recorded — otherwise
  // the real, restorable snapshot sitting in the bucket is stranded with no
  // backup_snapshots row and the run is permanently mislabelled a failure. A
  // completed result may therefore flip a job that is still in-flight OR one the
  // reaper failed (its error_log carries STALE_BACKUP_REAP_MARKER). A user
  // `cancelled` job and a genuine, non-reaper agent `failed` are NOT resurrected
  // (they carry no marker / a different status).
  //
  // #3006: a reconcile-sourced completion widens the terminal half of that
  // guard to ANY `failed` job (dropping the marker requirement) plus
  // `completed`. The evidence is stronger here than for a late agent result:
  // the caller has already read `snapshots/<id>/manifest.json` out of the
  // destination bucket, so the upload demonstrably finished no matter which
  // code path failed the job. `completed` is included because this write is not
  // atomic — the job UPDATE below commits before the backup_snapshots insert,
  // so a crash between them leaves a completed job with no restore point, and
  // reconcile only ever passes such a job after confirming no row exists. The
  // snapshot write is an upsert keyed on (jobId, snapshotId), so a repeat is a
  // no-op.
  //
  // `completed_with_errors` (#5396) is a `completed` run that counted file
  // failures, so it can be half-written in exactly the same way and is
  // adoptable on the same terms.
  //
  // `cancelled` and `partial` remain excluded under BOTH sources: a user cancel
  // is a deliberate decision, and a `partial` job already recorded its own
  // outcome. (backupStatusEnum is pending|running|completed|failed|cancelled|
  // partial|completed_with_errors — all seven are accounted for here.)
  const terminalJobGuard =
    source === 'reconcile'
      ? inArray(backupJobs.status, ['failed', 'completed', 'completed_with_errors'])
      : and(
          eq(backupJobs.status, 'failed'),
          like(backupJobs.errorLog, `%${STALE_BACKUP_REAP_MARKER}%`)
        );
  const statusGuard = isSuccessResult
    ? or(inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES), terminalJobGuard)
    : inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES);

  // #3036 — tenant scoping of this write.
  //
  // Until now the predicate was `id = jobId AND <status guard>` and nothing
  // else, even though `orgId`/`deviceId` are both parameters and both get
  // stamped onto the derived rows below (backup_snapshots, backup_chains).
  // RLS does NOT backstop that on the busiest path: the agent WS handler
  // enqueues the result to BullMQ and jobs/backupWorker.ts runs the write under
  // `withSystemDbAccessContext`, where `breeze_has_org_access` short-circuits to
  // TRUE. On that leg the app-layer predicate is the ONLY tenant control there
  // is. (The six other call sites do run org/request-scoped, where RLS holds:
  // agentWs.ts:327, :337 and :1631; routes/backup/hyperv.ts; routes/backup/
  // mssql.ts; services/backupSnapshotReconcile.ts.)
  //
  // The two identifiers are deliberately treated DIFFERENTLY, because they have
  // different mutability:
  //
  // - `device_id` is immutable for the life of a job — a job is created against
  //   one device and stays there; moveOrg rewrites org_id *keyed on* device_id
  //   (routes/devices/core.ts), it never rewrites device_id, and no UPDATE in
  //   apps/api/src ever targets backup_jobs.device_id. Of the seven call sites,
  //   five pass a deviceId they read off this very row (backupWorker via the
  //   Zod-required queue payload copied from it; agentWs x3; reconcile) and the
  //   two route sites (hyperv, mssql) pass the same `payload.deviceId` they
  //   INSERTed the job with two statements earlier. So binding it into the
  //   predicate cannot turn a legitimate write into a 0-row no-op, and it is the
  //   strongest available assertion: this result belongs to the device that was
  //   asked to run it.
  //
  // - `org_id` is MUTABLE and must NOT be bound here. `backup_jobs` is in
  //   CORE_DEVICE_ORG_DENORMALIZED_TABLES, so moving a device to another
  //   organization rewrites org_id in place with no drain of in-flight jobs.
  //   The worker's `orgId` is a snapshot serialized into the queue payload
  //   minutes earlier, so an org move mid-flight makes it stale. Binding a stale
  //   org_id would silently drop a real, completed backup — the "silent 0-row
  //   write" class this repo keeps re-learning, and here it would strand a
  //   restorable snapshot with no backup_snapshots row (the #3006 shape).
  //   Instead the AUTHORITATIVE org_id is read back off the updated row and used
  //   for everything derived from it (see `effectiveOrgId` below). That is what
  //   actually fixes the cross-tenant outcome: previously the stale value was
  //   written straight into backup_snapshots.org_id, producing a restore point
  //   attributed to the org the device no longer belongs to.
  //
  // Reviewed alternative (declined): bind org_id too and REJECT the write on
  // drift, on the grounds that the run was produced under the old org's config
  // and storage. Declined because moveOrg *already* re-tenants this device's
  // entire backup history — backup_jobs, backup_snapshots, backup_chains and
  // backup_verifications are all in CORE_DEVICE_ORG_DENORMALIZED_TABLES — so
  // "backup history follows the device" is a decision the product has already
  // made, and every one of that device's older snapshots was likewise produced
  // under the previous org's config. Singling out the one run that happened to
  // be in flight would be inconsistent with that, and rejecting does not undo
  // the backup: the agent has already uploaded the objects, so the only effect
  // would be to leave them with no restore point in either org.
  //
  // Known residual (not closed here): a move landing BETWEEN this UPDATE and the
  // backup_snapshots insert below still misattributes, because this function
  // deliberately is not one transaction (it makes S3 calls). This change shrinks
  // that window from enqueue-to-write (minutes) to a few statements.
  const MAIN_UPDATE_RETURNING = {
    id: backupJobs.id,
    orgId: backupJobs.orgId,
    configId: backupJobs.configId,
    backupType: backupJobs.backupType,
    backupMode: backupJobs.backupMode,
    seedSliceKind: backupJobs.seedSliceKind,
    seedSeriesId: backupJobs.seedSeriesId,
    baseSnapshotId: backupJobs.baseSnapshotId,
    publishLeaseExpiresAt: backupJobs.publishLeaseExpiresAt,
    storageIdentity: backupJobs.storageIdentity,
    createdAt: backupJobs.createdAt,
  } as const;

  type MainUpdateRow = Pick<
    typeof backupJobs.$inferSelect,
    'id' | 'orgId' | 'configId' | 'backupType' | 'backupMode' | 'seedSliceKind' | 'seedSeriesId' | 'baseSnapshotId' | 'publishLeaseExpiresAt' | 'storageIdentity' | 'createdAt'
  >;
  let updatedJob: MainUpdateRow | undefined;
  let publishing: SeedJob | undefined;
  let fitting: SeedJob | undefined;
  let declined: SeedJob | undefined;

  if (source === 'agent' && isSuccessResult) {
    // D18 §3.1 review fix: the fence's read-decide step AND the main UPDATE
    // now run inside the SAME transaction, under the SAME FOR UPDATE lock on
    // the job row — not two separate transactions. An earlier draft opened a
    // fresh, unlocked `db.update(...)` for the main write once the fence
    // transaction had already committed and released its lock, which left a
    // window for a concurrently running staleCommandReaper pass to reap the
    // job in between: the fence would see "not yet reaped" and allow, the
    // reaper would then reap it, and the unlocked main UPDATE's own
    // terminalJobGuard (which deliberately accepts a reaped-terminal job)
    // would flip it to completed having never re-evaluated the fence against
    // the now-current (reaped) state. Holding the lock across both steps
    // closes that window: the reaper's own UPDATE blocks on this same row
    // until this transaction commits or rolls back.
    const outcome = await db.transaction(async (tx) => {
      const [currentJob] = await tx
        .select({
          status: backupJobs.status,
          errorLog: backupJobs.errorLog,
          ...MAIN_UPDATE_RETURNING,
          deviceId: backupJobs.deviceId,
          featureLinkId: backupJobs.featureLinkId,
          seedResult: backupJobs.seedResult,
          seedOrdinal: backupJobs.seedOrdinal,
          seedBaseEpoch: backupJobs.seedBaseEpoch,
        })
        .from(backupJobs)
        .where(and(eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId)))
        .for('update');

      const isReapedTerminal =
        currentJob?.status === 'failed' &&
        typeof currentJob.errorLog === 'string' &&
        currentJob.errorLog.includes(STALE_BACKUP_REAP_MARKER);

      const isSeedJob = !!currentJob?.seedSliceKind || !!currentJob?.seedSeriesId || currentJob?.seedOrdinal != null;
      if (isReapedTerminal) {
        // Without a snapshot there is nothing to publish. Preserve the stall
        // diagnosis and completion time even if the publish lease has expired.
        if (noRestorePoint || (isSeedJob && providerSnapshotId === null)) {
          return {duplicate: true as const, snapshotDbId: null};
        }
        const fence = await checkLateResultBaseFence(currentJob);
        if (!fence.ok) {
          const detail =
            fence.reason === 'publish_lease_expired'
              ? 'its publish lease had already expired'
              : 'its dedupe base was reclaimed';
          await tx
            .update(backupJobs)
            .set({
              status: 'failed',
              completedAt: new Date(),
              updatedAt: new Date(),
              errorLog: `${fence.reason}: late result rejected — ${detail} before this result arrived`,
            })
            .where(and(eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId)));
          return { rejected: true as const };
        }
      }

      const reportsCheckpoint = result.seedCoverageKind === 'seed_checkpoint' || result.snapshot?.coverageKind === 'seed_checkpoint';
      const ordinaryRun = result.seedDeclinedReason === 'ordinary_run';
      if (currentJob && (isSeedJob || result.seedFit || ordinaryRun || reportsCheckpoint)) {
        if (!isReapedTerminal && !(IN_FLIGHT_BACKUP_JOB_STATUSES as readonly string[]).includes(currentJob.status)) {
          const [committed] = providerSnapshotId ? await tx.select({id: backupSnapshots.id})
            .from(backupSnapshots).where(and(eq(backupSnapshots.jobId, jobId),
              eq(backupSnapshots.deviceId, deviceId), eq(backupSnapshots.snapshotId, providerSnapshotId))).limit(1) : [];
          return {duplicate: true as const, snapshotDbId: committed?.id ?? null};
        }
        const seedResult = pickSeedResult(result);
        const hasSnapshot = providerSnapshotId !== null;
        const automatic = !!autoDispatch(currentJob);
        const firstReconcile = currentJob.seedSliceKind === 'reconcile' && currentJob.seedOrdinal === 1;
        const legacyFull = automatic && hasSnapshot && !result.seedFit && !result.seedDeclinedReason &&
          result.seedStopReason === 'base_unavailable' && !result.snapshot?.baseSnapshotId &&
          (!agentStatus || agentStatus === 'completed');
        const ordinary = result.seedFit || ordinaryRun || legacyFull;
        const autoPublication = ordinary || (reportsCheckpoint && (!isSeedJob || firstReconcile)) ||
          (automatic && hasSnapshot && !seedResult.seedDeclinedReason);
        const skipped = ordinaryRun && agentStatus === 'skipped' && !hasSnapshot;
        const decision = !autoPublication ? null
          : !dispatchExpectationVerified ? 'dispatch_unconfirmed'
          : (!skipped && !reserved) || snapshotOwnershipConflict ? 'reservation_mismatch'
          : await autoPublicationRefusal(tx, currentJob, result, orgId, legacyFull, skipped);
        const problem = decision === 'closed_retry' ? null : decision;
        const wireJob = automatic ? {...currentJob, seedSeriesId: null} : currentJob;
        const invalid = ordinary ? null : checkSeedResult(wireJob, seedResult, hasSnapshot);
        const withoutCoverage = !seedResult.seedCoverageKind && !seedResult.seedDeclinedReason;
        const empty = !invalid && !problem && !ordinary && withoutCoverage && !hasSnapshot;
        const refusal = invalid ??
          (!ordinary && withoutCoverage && result.snapshot?.baseSnapshotId ? 'seed_result_mismatch' : null) ??
          ((!providerSnapshotId && !skipped) || snapshotOwnershipConflict ? 'seed_result_missing' : null);
        if (problem || refusal) {
          // Like a deferral, an empty job is not a restore point. Only the
          // server can add emptySlice after checking the locked dispatch stamp.
          const failure = empty ? {errorLog: 'seed_empty_slice', seedResult: {...seedResult, emptySlice: true}}
            : problem || automatic ? refuseAutoResult(problem ??
              (invalid === 'seed_result_mismatch' ? 'echo_mismatch' : 'incomplete_result'), seedResult, jobId)
            : {errorLog: refusal, seedResult};
          await tx.update(backupJobs).set({
            status: 'failed', publishLeaseExpiresAt: null, ...failure, errorCount: 1, completedAt: now, updatedAt: now,
          }).where(and(eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId), statusGuard));
          return { rejected: true as const };
        }
        if (ordinary) {
          // Remove the trial and its transient progress before ordinary accounting.
          // A retry retains its server-side binding until verification settles it.
          const details = {...uploadMarker, ...(warning ? {warning} : {})};
          if (skipped && currentJob.seedSeriesId) {
            const nextEligibleAt = await nextSkippedRetry(currentJob, now);
            await tx.update(backupSeedSeries).set({nextEligibleAt, updatedAt: now}).where(and(
              eq(backupSeedSeries.id, currentJob.seedSeriesId), eq(backupSeedSeries.orgId, orgId),
              eq(backupSeedSeries.deviceId, deviceId), eq(backupSeedSeries.epoch, 0), eq(backupSeedSeries.nextOrdinal, 1),
              eq(backupSeedSeries.baseSnapshotDbId, autoDispatch(currentJob)!.baseSnapshotDbId as string),
              sql`${backupSeedSeries.closedAt} IS NULL AND ${backupSeedSeries.pendingSnapshotDbId} IS NULL`,
            ));
          }
          const detached = decision === 'closed_retry';
          if (currentJob.seedSeriesId && !skipped && !detached) updateData.seedResult = {...details, ordinaryComplete: true};
          else Object.assign(updateData, {seedSeriesId: null, seedOrdinal: null, seedBaseEpoch: null,
            seedSliceKind: null, seedResult: Object.keys(details).length ? details : null});
          // As for a checkpoint, finish only after the insert wins its reservation.
          if (!skipped) {
            const row = detached ? {...currentJob, seedSeriesId: null, seedOrdinal: null, seedBaseEpoch: null, seedSliceKind: null} : currentJob;
            return {rejected: false as const, row, fitting: row};
          }
          updateData.publishLeaseExpiresAt = null;
        } else {
          if (seedResult.seedCoverageKind === 'seed_checkpoint') updateData.errorLog = null;
          updateData.seedResult = { ...seedResult, ...uploadMarker, ...(warning ? { warning } : {}) };
          if (seedResult.seedCoverageKind) {
            // Releasing this savepoint retains the job row lock in the outer
            // request/worker transaction. Defer the UPDATE to the snapshot CTE.
            return {rejected: false as const, row: currentJob, publishing: currentJob};
          }
          if (seedResult.seedDeclinedReason) declined = currentJob;
        }
      }

      // The device called it completed and named nothing it stored. Seed
      // slices settled above under their own rules.
      if (noRestorePoint) {
        const [refused] = await tx.update(backupJobs).set({
          status: 'failed',
          errorLog: [NO_RESTORE_POINT_ERROR, ...(warning ? [warning] : [])].join('; '),
          seedResult: clearBackupWriterPhase(), completedAt: now, updatedAt: now,
          ...(vssMetadata !== undefined ? { vssMetadata } : {}),
          ...(result.uploadedBytes !== undefined ? { transferredSize: result.uploadedBytes } : {}),
          // The publish lease stays: something may have been uploaded.
        }).where(and(
          eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId), inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES),
        )).returning({ id: backupJobs.id });
        return refused ? { rejected: true as const } : { rejected: false as const, row: undefined };
      }

      // Not reaped-terminal, or the fence passed: proceed with the SAME
      // write the non-fenced path below performs, inside this transaction
      // (and therefore still holding the FOR UPDATE lock) so the decision
      // just made cannot be invalidated by a reaper race before it commits.
      const [row] = await tx
        .update(backupJobs)
        .set(updateData)
        .where(and(eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId), statusGuard))
        .returning(MAIN_UPDATE_RETURNING);
      return { rejected: false as const, row };
    });

    if (outcome.duplicate) {
      if (outcome.snapshotDbId && providerSnapshotId && dispatchExpectationVerified && !snapshotOwnershipConflict) {
        await attestLateAgentResult({jobId, deviceId, providerSnapshotId, dispatchExpectationVerified, resultReceivedAt: now, result});
      }
      return { applied: false, snapshotDbId: outcome.snapshotDbId, providerSnapshotId };
    }
    publishing = outcome.publishing;
    fitting = outcome.fitting;
    if (outcome.rejected) {
      return { applied: true, snapshotDbId: null, providerSnapshotId };
    }
    updatedJob = outcome.row;
  } else {
    // Only an in-flight job can accept this terminal failure. A reaper or
    // cancellation that won the race keeps its lease and may still have a
    // running helper. Leave baseSnapshotId intact for journal and lineage checks.
    // The outer failure can also mean the server could not read the
    // result. Only a parsed inner agent failure confirms the run failed.
    // Keep ambiguous results pinned for possible storage reconciliation.
    if (dispatchExpectationVerified && resultStatus === 'failed' && agentStatus === 'failed' &&
        providerSnapshotId === null) {
      updateData.publishLeaseExpiresAt = null;
    }
    if (source === 'agent' && Object.keys(result).some(key => key.startsWith('seed'))) {
      const scalars = pickSeedResult(result);
      // An early stop can arrive as a failed command. Keep the failure
      // diagnostics, but exempt only a stop matching this row's dispatch.
      const stopped = scalars.seedStopReason === 'stop_requested' && !scalars.seedCoverageKind &&
        !scalars.seedDeclinedReason && providerSnapshotId === null && scalars.seedSeriesId !== undefined && !scalars.seedFit &&
        scalars.seedOrdinal !== undefined && scalars.seedBaseEpoch !== undefined;
      const matchingSeries = scalars.seedSeriesId === null
        ? sql`(${dispatchExpectationVerified} AND ${backupJobs.seedSeriesId} IS NOT NULL
          AND ${backupJobs.seedOrdinal} = 1 AND ${backupJobs.seedBaseEpoch} = 0 AND ${backupJobs.seedSliceKind} = 'reconcile'
          AND ${backupJobs.seedResult}->'dispatch'->'autoSlice' = 'true'::jsonb
          AND ${backupJobs.seedResult}->'dispatch'->>'retrySeriesId' = ${backupJobs.seedSeriesId}::text)`
        : sql`${backupJobs.seedSeriesId} = ${scalars.seedSeriesId}`;
      const stored = stopped ? sql`CASE WHEN ${matchingSeries}
        AND ${backupJobs.seedOrdinal} = ${scalars.seedOrdinal} AND ${backupJobs.seedBaseEpoch} = ${scalars.seedBaseEpoch}
        THEN ${JSON.stringify({...scalars, emptySlice: true})}::jsonb ELSE ${JSON.stringify(scalars)}::jsonb END`
        : sql`${JSON.stringify(scalars)}::jsonb`;
      // An ordinary job keeps the warning assigned above, not the stored value.
      const ordinary = warning && terminalStatus === 'completed'
        ? sql`${JSON.stringify({ warning })}::jsonb`
        : clearBackupWriterPhase();
      updateData.seedResult = sql`CASE WHEN ${backupJobs.seedOrdinal} IS NOT NULL THEN
        ${stored} || CASE WHEN ${backupJobs.seedResult}->'dispatch'->'autoSlice' = 'true'::jsonb
          THEN jsonb_build_object('dispatch', ${backupJobs.seedResult}->'dispatch') ELSE '{}'::jsonb END
        ELSE ${ordinary} END`;
    }
    const [row] = await db
      .update(backupJobs)
      .set(updateData)
      .where(and(eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId), statusGuard,
        // Discovery checked the base before reading the manifest into this
        // transaction. A failed job no longer necessarily holds a lease.
        // Lock its declared parent through publication, or decline adoption
        // if retention won. Legacy jobs without an identity keep their path.
        source === 'reconcile' && result.snapshot?.baseSnapshotId
          ? sql`(${backupJobs.storageIdentity} IS NULL OR EXISTS (
              SELECT 1 FROM backup_snapshots AS parent
              WHERE parent.storage_identity = ${backupJobs.storageIdentity}
                AND parent.snapshot_id = ${result.snapshot.baseSnapshotId}
              FOR SHARE
            ))` : undefined,
        // Storage discovery cannot supply the result, error counts or attestation.
        source === 'reconcile' ? and(canReconcileSnapshotSql(),
          sql`(${backupJobs.seedOrdinal} IS NULL OR (${reserved} AND
            (${result.snapshot?.baseSnapshotId ?? null}::text IS NULL OR ${backupJobs.baseSnapshotId} = ${result.snapshot?.baseSnapshotId ?? null})))`) : undefined,
      ))
      .returning(MAIN_UPDATE_RETURNING);
    updatedJob = row;
  }

  if (!updatedJob) {
    // A successful result for a job storage reconciliation already completed:
    // the job stays as it is, but the producing device's own statement may
    // still attest the reconciled snapshot row (services/backupAttestation.ts).
    if (source === 'agent' && isSuccessResult && providerSnapshotId && !snapshotOwnershipConflict) {
      const late = await attestLateAgentResult({
        jobId,
        deviceId,
        providerSnapshotId,
        dispatchExpectationVerified,
        resultReceivedAt: now,
        result,
      });
      if (late) {
        console.log(
          `[BackupPersistence] Late result for job ${jobId} (device ${deviceId}) matched reconciled snapshot ` +
            `${late.snapshotDbId}; attestation outcome: ${late.outcome ?? 'not recorded'}.`,
        );
        return { applied: false, snapshotDbId: late.snapshotDbId, providerSnapshotId };
      }
    }

    // The same result again: a backup started by hand gets it from the agent's
    // post and from the request that waited for it. The restore point is there.
    if (source === 'agent' && isSuccessResult && providerSnapshotId) {
      const [recorded] = await db
        .select({ id: backupSnapshots.id })
        .from(backupSnapshots)
        .where(and(
          eq(backupSnapshots.jobId, jobId),
          eq(backupSnapshots.deviceId, deviceId),
          eq(backupSnapshots.snapshotId, providerSnapshotId),
        ))
        .limit(1);
      if (recorded) return { applied: false, snapshotDbId: recorded.id, providerSnapshotId };
    }

    // Narrowing the predicate above means a 0-row result now has one more
    // possible cause, so disambiguate it rather than letting a device mismatch
    // hide inside the pre-existing "not in an adoptable status" path. Diagnostic
    // only — the outcome (drop the result) is unchanged either way, and a
    // failure here must not mask the drop itself.
    const miss = await reportBackupJobPredicateMiss({ jobId, deviceId, source });
    if (miss === 'seed_refused') return { applied: false, snapshotDbId: null, providerSnapshotId };

    if (isSuccessResult && providerSnapshotId) {
      // A late terminal-success we could NOT record: the job was user-cancelled,
      // already terminal by other means, or genuinely failed without the reaper
      // marker. The snapshot exists in storage but now has no backup_snapshots
      // row — surface it loudly so it is recoverable rather than silently
      // orphaned (FIX 7 fallback for the non-flippable cases).
      const orphanMsg =
        source === 'reconcile'
          ? `[BackupPersistence] Reconcile could not adopt snapshot ${providerSnapshotId} into job ${jobId} ` +
            `(device ${deviceId}): the job was no longer in an adoptable status (cancelled/partial, or it ` +
            `changed underneath the reconcile run). The snapshot remains in storage with no ` +
            `backup_snapshots row.`
          : `[BackupPersistence] Dropped a late completed backup result for job ${jobId} ` +
            `(device ${deviceId}): snapshot ${providerSnapshotId} may be orphaned in storage ` +
            `with no backup_snapshots row (job was not in-flight and not reaper-failed).`;
      console.error(orphanMsg);
      captureException(new Error(orphanMsg));
    }
    return {
      applied: false,
      snapshotDbId: null,
      providerSnapshotId,
    };
  }

  if (declined) await holdUnsupportedDestination(declined);
  if (inlineDroppedEntries !== null) {
    recordSnapshotFileIndex('inline_dropped', 'dropped');
  }

  // #3036 — the org this result is actually attributed to. Read back off the row
  // we just updated, NOT taken from the caller: an org move that lands between
  // enqueue and this write leaves the caller's `orgId` pointing at the device's
  // FORMER organization, and stamping that onto backup_snapshots/backup_chains
  // creates a restore point owned by a tenant the device has left. Under the
  // worker's system context RLS would not have stopped that row either.
  //
  // A divergence has two possible causes and this branch is the only place that
  // would ever notice EITHER, so name both rather than filing a wrong caller
  // under "org move" and never investigating it. Warning level, not error: an
  // org move is a supported admin action, and a bulk move with several in-flight
  // jobs would emit one of these per job.
  const effectiveOrgId = updatedJob.orgId;
  if (effectiveOrgId !== orgId) {
    const msg =
      `[BackupPersistence] Job ${jobId} (device ${deviceId}) was reported for org ${orgId} but the job row ` +
      `belongs to org ${effectiveOrgId} — either the device moved organizations while this result was in ` +
      `flight, or the caller passed an org that was never this job's. Attributing the snapshot to ` +
      `${effectiveOrgId} (the job row's current owner).`;
    console.warn(msg);
    captureMessage(msg, {
      eventCode: 'backup_result_org_divergence',
      tags: { backup_result_source: source },
    });
  }

  // NB: isSuccessResult, not `terminalStatus === 'completed'` — a `partial` run
  // produced a genuine snapshot and must still get its backup_snapshots row.
  // Gating this on the narrower status would strand a restorable snapshot in
  // the bucket with no DB row, the exact failure mode FIX 7 above exists for.
  //
  // A same-org foreign claim is refused here too (fast path — same finding
  // as the job-row guard above; RLS makes it a sound check for this case).
  // The cross-org case is NOT decidable here (see the comment on
  // snapshotOwnershipConflict above) — it is enforced below, at the actual
  // `backup_snapshots` INSERT, by the DB unique constraint.
  if (!isSuccessResult || !providerSnapshotId || snapshotOwnershipConflict) {
    return {
      applied: true,
      snapshotDbId: null,
      providerSnapshotId,
    };
  }

  // Agent-reported, server-unverified — clamped so an out-of-range past/future date
  // cannot escape retention ordering or immutability windows (see
  // clampSnapshotTimestamp).
  const timestamp = clampSnapshotTimestamp(
    result.snapshot?.timestamp ? new Date(result.snapshot.timestamp) : null,
    updatedJob.createdAt,
    now,
  );
  // A system_image job dispatches a generic backup_run whose result carries no
  // backupType, so derive it from the job's backup_mode; otherwise the snapshot
  // (and BMR restore, which keys off snapshot.backupType) mislabels it 'file'.
  const derivedBackupType =
    updatedJob.backupMode === 'system_image' ? 'system_image' : undefined;
  const snapshotBackupType =
    result.backupType ?? derivedBackupType ?? updatedJob.backupType ?? 'file';
  const systemStateManifest = result.systemStateManifest ?? null;
  const hardwareProfile = systemStateManifest?.hardwareProfile ?? null;
  // Bare-metal recovery (W01): disk layout + guard verdict. Both stay NULL
  // ("never assessed") when the result carries none — a file-only run or an
  // agent predating W01 — never defaulted to a false "not restorable".
  const layoutManifest = result.layoutManifest ?? null;
  const bareMetalRestorable = result.bareMetal?.restorable ?? null;
  const bareMetalReasons = result.bareMetal?.reasons ?? null;
  const snapshotMetadata: Record<string, unknown> = {
    ...withVerifiedMssqlMetadata(metadata, { jobCreatedAt: updatedJob.createdAt, snapshotAt: timestamp }),
    hasIndexedFiles: Boolean(result.snapshot?.files?.length),
    fileIndexVersion: result.snapshot?.files?.length ? 1 : 0,
    ...(inlineDroppedEntries !== null ? { fileIndexInlineDroppedEntries: inlineDroppedEntries } : {}),
  };
  if (snapshotMetadata.manifestFormatVersion !== 4) delete snapshotMetadata.manifestFormatVersion;
  const snapshotLabel = buildSnapshotLabel(snapshotMetadata, timestamp);

  let parentSnapshotId: string | null = null;
  const baseSnapshotId = result.snapshot?.baseSnapshotId;
  if (updatedJob.storageIdentity && baseSnapshotId) {
    // Scoped by storageIdentity, not configId (review fix): snapshot_id
    // carries no uniqueness constraint (schema/backup.ts), and identity —
    // not configId — is the authoritative scope GC and every other lookup
    // in this wave use. A config's identity can also drift after the base
    // was written (§3.6), so configId is not even a reliable proxy here.
    const [baseRow] = await db
      .select({ id: backupSnapshots.id })
      .from(backupSnapshots)
      .where(
        and(
          eq(backupSnapshots.storageIdentity, updatedJob.storageIdentity),
          eq(backupSnapshots.snapshotId, baseSnapshotId),
        ),
      )
      .limit(1);
    parentSnapshotId = baseRow?.id ?? null;
  }
  const adoptedTrial = source === 'reconcile' && updatedJob.seedSliceKind === 'reconcile';
  let retrySeriesId = fitting?.seedSeriesId ?? (adoptedTrial ? updatedJob.seedSeriesId : null);
  // Reconciliation has no command result to run through the retry check.
  // Lock its series before deciding whether the snapshot needs a pending slot.
  if (adoptedTrial && retrySeriesId) {
    const [owner] = await db.select({closedAt: backupSeedSeries.closedAt}).from(backupSeedSeries)
      .where(and(eq(backupSeedSeries.id, retrySeriesId), eq(backupSeedSeries.orgId, effectiveOrgId),
        eq(backupSeedSeries.deviceId, deviceId), eq(backupSeedSeries.configId, updatedJob.configId!))).for('update');
    if (owner?.closedAt) retrySeriesId = null;
  }
  const isIncremental = (fitting || adoptedTrial) ? !!baseSnapshotId :
    (result.referencedFiles !== undefined && result.referencedFiles > 0) ||
    (result.snapshot?.formatVersion !== undefined && result.snapshot.formatVersion >= 2);

  const snapshotValues = {
    orgId: effectiveOrgId,
    jobId,
    deviceId,
    configId: updatedJob.configId ?? null,
    snapshotId: providerSnapshotId,
    label: snapshotLabel,
    location:
      typeof snapshotMetadata.storagePrefix === 'string'
        ? snapshotMetadata.storagePrefix
        : null,
    size: result.snapshot?.size ?? result.bytesBackedUp ?? null,
    fileCount: result.filesBackedUp ?? result.snapshot?.files?.length ?? null,
    timestamp,
    metadata: snapshotMetadata,
    encryptionKeyId: resolveSnapshotEncryptionKeyId(snapshotMetadata),
    backupType: snapshotBackupType,
    systemStateManifest,
    hardwareProfile,
    parentSnapshotId,
    isIncremental,
    // D18 §3.6: copied straight from the job's own stamped storageIdentity —
    // NOT recomputed from the config — so GC groups by the identity the run
    // actually wrote to, even if the config's destination has since changed.
    storageIdentity: updatedJob.storageIdentity ?? null,
    layoutManifest,
    bareMetalRestorable,
    bareMetalReasons,
  } as const;

  // Scoped by storage identity, not jobId, when the job has one: a
  // journal-resumed run keeps the SAME snapshot id under a NEW backup_jobs
  // row (see the snapshotId doc comment in backupProgress.ts), so a
  // jobId-scoped lookup would miss this run's own earlier backup_snapshots
  // row and attempt a second INSERT that collides with it under the unique
  // constraint below. A NULL storageIdentity job (legacy/unset) falls back
  // to the old jobId-scoped lookup, matching the constraint's own partial
  // (WHERE storage_identity IS NOT NULL) scope — there is no DB-level
  // protection for that case either way.
  const [existingSnapshot] = await db
    .select({
      id: backupSnapshots.id,
      deviceId: backupSnapshots.deviceId,
      resultProvenance: backupSnapshots.resultProvenance,
      coverageKind: backupSnapshots.coverageKind, metadata: backupSnapshots.metadata,
    })
    .from(backupSnapshots)
    .where(
      updatedJob.storageIdentity
        ? and(
            eq(backupSnapshots.storageIdentity, updatedJob.storageIdentity),
            eq(backupSnapshots.snapshotId, providerSnapshotId)
          )
        : and(
            eq(backupSnapshots.jobId, jobId),
            eq(backupSnapshots.snapshotId, providerSnapshotId)
          )
    )
    .limit(1);

  // A seed publication is insert-only. A repeat for this job was handled
  // under the job lock. Never rewrite a different run's publication.
  if ((publishing || fitting) && existingSnapshot) {
    await db.update(backupJobs).set({
      status: 'failed', publishLeaseExpiresAt: null, errorCount: 1, updatedAt: now, completedAt: now,
      ...(fitting || (publishing && autoDispatch(publishing)) ? refuseAutoResult('reservation_mismatch', {}, jobId)
        : {errorLog: 'seed_epoch_conflict', seedResult: updateData.seedResult}),
    }).where(and(eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId), statusGuard));
    return { applied: true, snapshotDbId: null, providerSnapshotId };
  }

  if (existingSnapshot && isPrivateCheckpoint(existingSnapshot)) {
    return { applied: true, snapshotDbId: null, providerSnapshotId };
  }

  // A row visible under THIS session's own org-scoped RLS context but owned
  // by a DIFFERENT device is a same-org sibling-device claim (RLS restricts
  // by org, not by device, so this row IS visible) — refuse rather than
  // adopt. This is the same-org twin of the 23505 handling below; together
  // they cover both axes the top-of-function comment describes.
  if (existingSnapshot && existingSnapshot.deviceId !== deviceId) {
    const msg =
      `[BackupPersistence] Refused to create a backup_snapshots row for snapshot ${providerSnapshotId} ` +
      `on job ${jobId} (device ${deviceId}) — already claimed by device ${existingSnapshot.deviceId} in this org.`;
    console.warn(msg);
    captureException(new Error(msg));
    return { applied: true, snapshotDbId: null, providerSnapshotId };
  }

  // A snapshot row that carries an attestation describes the run that
  // attestation was recorded for. Rewriting it for another job (its job,
  // lineage, size, manifests and file index) would leave that attestation and
  // its projection describing a row that is no longer the attested run, so
  // refuse, like the sibling-device claim above.
  if (existingSnapshot) {
    const attestedJobId = await attestedJobIdForSnapshot(existingSnapshot.id);
    if (attestedJobId && attestedJobId !== jobId) {
      recordBackupAttestation('job_reuse_refused');
      const msg =
        `[BackupPersistence] Refused to update backup_snapshots row ${existingSnapshot.id} for snapshot ` +
        `${providerSnapshotId} from job ${jobId} (device ${deviceId}) — its attestation was recorded for job ${attestedJobId}.`;
      console.warn(msg);
      captureException(new Error(msg));
      return { applied: true, snapshotDbId: null, providerSnapshotId };
    }
  }

  // Provenance and the integrity projection are written once, when the row is
  // created, and never by a later revisit: a reconciled row did not witness
  // the upload, so it starts `unattested` and only the producing device's own
  // later result can attest it (attestLateAgentResult). An agent-created row
  // keeps the `unattested_legacy` default until the attestation step below
  // decides.
  //
  // The key root (#7081) is copied, verbatim, from the id's reservation — the
  // root its objects were written under — and never from the helper's result
  // (its keyLayout / metadata.storagePrefix are not consulted). An id with no
  // reservation (an older helper's) is legacy_flat. Only a NEW row gets it:
  // the root is immutable, so the update below never sets it. The
  // backup_snapshots insert trigger refuses a row whose root differs from its
  // reservation's (as a foreign claim, handled below).
  const reservationRoot = existingSnapshot ? null : (await loadReservationKeyRoot(providerSnapshotId)) ?? null;
  const keyRoot = {
    keyLayout: reservationRoot?.keyLayout ?? 'legacy_flat',
    keyPrefix: reservationRoot ? reservationRoot.keyPrefix : null,
  };
  const recordedRoot = snapshotKeyRootOf(keyRoot);
  if (!recordedRoot) {
    // Copied verbatim (the trigger requires it); readers refuse such a row.
    const msg =
      `[BackupPersistence] Snapshot ${providerSnapshotId} on job ${jobId} is published under a key root this server ` +
      `cannot read (${String(keyRoot.keyLayout)}); restores of it will be refused.`;
    console.error(msg);
    captureException(new Error(msg));
  }
  const insertValues = {
    ...snapshotValues,
    ...keyRoot,
    // `location` of a non-legacy row is derived from its recorded root only.
    ...(keyRoot.keyLayout !== 'legacy_flat'
      ? { location: recordedRoot ? physicalKeyFor(recordedRoot, `snapshots/${providerSnapshotId}`) : null }
      : {}),
    ...(retrySeriesId ? {seedSeriesId: retrySeriesId, seedOrdinal: 1} : {}),
    resultProvenance: source === 'reconcile' ? ('reconcile' as const) : ('agent_result' as const),
    ...(source === 'reconcile' ? { integrityStatus: 'unattested' as const } : {}),
  };

  // Set when the INSERT below lost a race against a row this session's RLS
  // context cannot see (the cross-org case) — distinguishes a deliberate
  // refusal from the genuine "concurrent delete" anomaly the `!snapshot`
  // fallback further down exists for, so the two are not conflated in Sentry.
  let refusedForeignClaim = false;

  const [snapshot] = publishing
    ? [await publishSeedSnapshot(publishing, {
        ...seedPublishSchema.parse(result), ...uploadMarker, ...(warning ? { warning } : {}),
      }, insertValues, updateData,
        statusGuard, SNAPSHOT_ID_RESERVATION_CONSTRAINT)]
    : existingSnapshot
    ? await db
        .update(backupSnapshots)
        // Only the verifier can revise a recorded format. Preserve it
        // atomically on replay even when there is no attestation row.
        .set({
          ...snapshotValues,
          metadata: sql`${JSON.stringify(snapshotMetadata)}::jsonb ||
            CASE WHEN jsonb_typeof(${backupSnapshots.metadata}->'manifestFormatVersion') = 'number'
              THEN jsonb_build_object('manifestFormatVersion', ${backupSnapshots.metadata}->'manifestFormatVersion')
              ELSE '{}'::jsonb END`,
        })
        .where(eq(backupSnapshots.id, existingSnapshot.id))
        .returning()
    : await (async () => {
        try {
          // A NESTED transaction, not a bare INSERT: `applyBackupCommandResultToJob`
          // always runs inside an outer request-scoped transaction (see
          // db/index.ts's `withDbAccessContext`/`withSystemDbAccessContext` —
          // both wrap their whole callback in ONE `baseDb.transaction(...)`).
          // Calling `db.transaction(...)` again while already inside that
          // ambient transaction compiles to a Postgres SAVEPOINT, not a new
          // top-level transaction on a second pooled connection (see
          // dbSavepointErrorIsolation.integration.test.ts and the
          // retryOnTransientLockError doc comment in utils/pgErrors.ts for the
          // mechanism). That is required here, not cosmetic: a 23505 from a
          // BARE insert aborts the whole outer transaction — every statement
          // after it, including the request's own final COMMIT, would then
          // fail with 25P02 "current transaction is aborted". The SAVEPOINT
          // is what lets the catch below swallow the conflict and leave the
          // rest of this request's transaction usable.
          return await db.transaction(async tx => {
            const rows = await tx.insert(backupSnapshots).values(insertValues).returning();
            if (fitting && rows.length) {
              const [finished] = await tx.update(backupJobs).set({...updateData, publishLeaseExpiresAt: null})
                .where(and(eq(backupJobs.id, jobId), eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId), statusGuard))
                .returning({id: backupJobs.id});
              if (!finished) throw new Error('The backup job changed before publication. Retry the backup.');
            }
            if (adoptedTrial && rows.length) {
              await tx.update(backupJobs).set(retrySeriesId ? {seedResult: {ordinaryComplete: true}} : {
                seedResult: null, seedSeriesId: null, seedOrdinal: null, seedBaseEpoch: null, seedSliceKind: null,
              }).where(and(eq(backupJobs.id, jobId), eq(backupJobs.orgId, effectiveOrgId), eq(backupJobs.deviceId, deviceId)));
            }
            if (retrySeriesId && rows[0]) {
              const [pending] = await tx.update(backupSeedSeries).set({
                pendingSnapshotDbId: rows[0].id, pendingSince: now, updatedAt: now,
              }).where(and(eq(backupSeedSeries.id, retrySeriesId), eq(backupSeedSeries.orgId, effectiveOrgId),
                eq(backupSeedSeries.deviceId, deviceId), eq(backupSeedSeries.epoch, 0), eq(backupSeedSeries.nextOrdinal, 1),
                eq(backupSeedSeries.phase, 'reconciling'), sql`${backupSeedSeries.closedAt} IS NULL AND ${backupSeedSeries.pendingSnapshotDbId} IS NULL`))
                .returning({id: backupSeedSeries.id});
              if (!pending) throw new Error('The backup series changed before publication. Retry the backup.');
            }
            return rows;
          });
        } catch (err) {
          if (
            !isPgUniqueViolation(err, 'backup_snapshots_storage_identity_snapshot_id_uq')
            && !isPgUniqueViolation(err, SNAPSHOT_ID_RESERVATION_CONSTRAINT)
          ) {
            throw err;
          }
          // The snapshot id is owned by another backup: a row this session
          // cannot see (a different org's, under this request's own
          // org-scoped RLS context) already claims this (storage_identity,
          // snapshot_id) pair, or the id is reserved to — or retired by —
          // another owner (backup_snapshot_id_reservations, any identity). Postgres refused the
          // INSERT regardless of what this session's RLS context can see —
          // the DB-level guarantee the app-layer ownership check above
          // cannot provide across orgs. Deliberately NOT escalating to a
          // system-scoped read here to find out who holds it: that would
          // hold a second pooled connection open under this request's own
          // transaction (#2417/#6671 pool-double-hold shape) just to learn a
          // detail this response never needs to surface.
          refusedForeignClaim = true;
          if (fitting) {
            await db.update(backupJobs).set({
              status: 'failed', ...refuseAutoResult('reservation_mismatch', {}, jobId), errorCount: 1,
              publishLeaseExpiresAt: null, completedAt: now, updatedAt: now,
            }).where(and(eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId), statusGuard));
            recordSnapshotPublishRefused('foreign_claim');
            return [];
          }
          // A server-issued id this organization's reservation now names
          // another job for (it took the unfinished id over): an expected
          // refusal, reported as such. Visible in this session's own context
          // (same organization), so no escalation is needed to tell.
          if (await isReservedToAnotherJob(providerSnapshotId, jobId)) {
            recordSnapshotPublishRefused('not_current_job');
            console.warn(
              `[BackupPersistence] Refused to create a backup_snapshots row for snapshot ${providerSnapshotId} ` +
              `on job ${jobId} (device ${deviceId}) — the snapshot id is held by another backup job.`
            );
            return [];
          }
          recordSnapshotPublishRefused('foreign_claim');
          const msg =
            `[BackupPersistence] Refused to create a backup_snapshots row for snapshot ${providerSnapshotId} ` +
            `on job ${jobId} (device ${deviceId}) — already claimed by another organization's destination.`;
          console.warn(msg);
          captureException(new Error(msg));
          return [];
        }
      })();

  if (publishing && !snapshot) return { applied: true, snapshotDbId: null, providerSnapshotId };
  // A job update alone is not proof of publication. Only release once the
  // snapshot is a GC root. Seed publication includes this in its atomic CTE.
  if (snapshot && !publishing && !fitting && updatedJob.publishLeaseExpiresAt) {
    await db.update(backupJobs).set({publishLeaseExpiresAt: null}).where(and(
      eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId),
      inArray(backupJobs.status, ['completed', 'completed_with_errors', 'partial']),
    ));
  }
  // The protection update below also replaces metadata.
  if (snapshot && isPrivateCheckpoint(snapshot)) snapshotMetadata.privateSeedCheckpoint = true;
  const recordedFormat = (snapshot?.metadata as Record<string, unknown> | null)?.manifestFormatVersion;
  if (existingSnapshot && typeof recordedFormat === 'number') {
    snapshotMetadata.manifestFormatVersion = recordedFormat;
  }

  // Snapshot attestation (agent results only). A row this call updated rather
  // than created is attested only when an earlier AGENT result created it; a
  // reconciled row speaks only through attestLateAgentResult's narrower rules.
  if (
    snapshot &&
    source === 'agent' &&
    (!existingSnapshot || existingSnapshot.resultProvenance === 'agent_result')
  ) {
    await attestAgentResultSnapshot({
      snapshotDbId: snapshot.id,
      orgId: effectiveOrgId,
      jobId,
      deviceId,
      providerSnapshotId,
      storageIdentity: updatedJob.storageIdentity ?? null,
      pinnedBaseProviderSnapshotId: updatedJob.baseSnapshotId ?? null,
      dispatchExpectationVerified,
      resultReceivedAt: now,
      result,
    });
  }

  if (snapshot && result.snapshot?.files && snapshot.fileIndexStatus !== 'complete') {
    // W09 (#6464): once the server has hydrated a verified-complete index
    // (fileIndexStatus === 'complete'), that index is authoritative and this
    // delete+reinsert of the agent-reported rows must NOT run — it would
    // silently downgrade a verified index back to an unverified one on the
    // next ordinary backup run's result post for the SAME snapshot
    // (re-adoption / reconcile can revisit an already-hydrated row).
    await db
      .delete(backupSnapshotFiles)
      .where(eq(backupSnapshotFiles.snapshotDbId, snapshot.id));

    if (result.snapshot.files.length > 0) {
      const BATCH_SIZE = 1000;
      const fileRows = result.snapshot.files.map((file) => ({
        snapshotDbId: snapshot.id,
        // D12: prefer the stable originalPath (e.g. C:\assure\src\x) over the
        // transient VSS shadow-copy device path the agent uploaded from. The
        // browse tree (snapshots.ts buildSnapshotTree) and selective-restore
        // validation (restore.ts) both key off this column expecting a path
        // that still means something after the snapshot completes — indexing
        // the raw \\?\GLOBALROOT\...\HarddiskVolumeShadowCopyN\... path roots
        // the browse tree at "?" and rejects every real selective-restore
        // selection. No separate column for the raw shadow path: it has no
        // browsing/restore value once the shadow copy is released.
        sourcePath: file.originalPath ?? file.sourcePath,
        // W02: content-less entries (symlinks/directories) carry no object —
        // backupPath is '' for those (backup_snapshot_files.backup_path is
        // NOT NULL, so '' is the documented value, not a missing column).
        backupPath: file.backupPath ?? '',
        size: file.size ?? null,
        modifiedAt: file.modTime ? new Date(file.modTime) : null,
        // #11235: the same kind hydration records, so an inline index and a
        // hydrated one list the same tree.
        kind: contentlessEntryKind(file),
      }));

      for (let i = 0; i < fileRows.length; i += BATCH_SIZE) {
        await db.insert(backupSnapshotFiles).values(fileRows.slice(i, i + BATCH_SIZE));
      }

      // Rows just came from the AGENT-reported index, not server hydration —
      // mark that explicitly rather than leaving 'none' (which would read as
      // "never assessed" even though rows now exist).
      //
      // #11736 step 2: these rows are the whole tree, so a 'delta' snapshot
      // (one that is not 'complete', e.g. 'failed' after a refused
      // re-hydration) drops its checkpoint pointer in the same update. Left
      // as 'delta', the agent rows would read as additions to the checkpoint.
      // Agent rows never become a checkpoint (D7).
      await db
        .update(backupSnapshots)
        .set({ fileIndexStatus: 'agent', fileIndexFormat: 'rows', fileIndexCheckpointId: null })
        .where(eq(backupSnapshots.id, snapshot.id));
    } else {
      // An empty agent index: the delete above removed a 'delta' snapshot's
      // differences, which would leave it reading as the bare checkpoint.
      // Scoped to 'delta' rows, so a 'rows' snapshot is not rewritten.
      await db
        .update(backupSnapshots)
        .set({ fileIndexFormat: 'rows', fileIndexCheckpointId: null })
        .where(and(eq(backupSnapshots.id, snapshot.id), eq(backupSnapshots.fileIndexFormat, 'delta')));
    }
  }

  const hydrationReason = publishing ? 'result_brokered_read' : snapshot
    ? snapshotIndexHydrationReason({
        storageIdentity: updatedJob.storageIdentity ?? null,
        referencedFiles: result.referencedFiles,
        fileIndexStatus: snapshot.fileIndexStatus,
        indexedEntries: indexedEntriesOf(result),
      })
    : null;
  if (snapshot && hydrationReason) {
    // Ask for a server-verified file index now rather than at the first read:
    //  - a snapshot with references needs one before ANY token-mode recovery
    //    can be authorized against it (W09, #6464);
    //  - an S3 snapshot needs one before a restore/verify can be served
    //    through a brokered storage session, which authorizes objects by exact
    //    index membership, for full snapshots as well as incrementals.
    // Without this the first read after every backup falls back to the
    // credential-bearing path. A reconcile adoption qualifies too: it only
    // adopts manifest-bearing prefixes, so the snapshot is hydratable, and it
    // is a restore point like any other.
    //
    // The queue request is several Redis round trips, so it starts only after
    // the caller's DB context has settled (never while a transaction holds its
    // pooled connection). It also runs if that transaction rolls back; the
    // request is idempotent (snapshot-scoped jobId) and hydration of a
    // snapshot row that does not exist ends as a logged, non-retried failure.
    // A failure here never fails the already-persisted result: the brokered
    // read delivery and the recovery-creation preflight both request
    // hydration again when they find the index incomplete. Snapshots
    // persisted before this change keep relying on that lazy request.
    const snapshotDbId = snapshot.id;
    runAfterDbContextExit('backupResultPersistence.requestIndexHydration', async () => {
      try {
        await enqueueSnapshotFileIndexHydration(snapshotDbId, hydrationReason);
      } catch (err) {
        console.error(`[backupResultPersistence] Failed to enqueue file-index hydration for snapshot ${snapshotDbId}:`, err);
      }
    });
  }

  if (snapshot) {
    try {
      // Deliberately no savepoint here (#11225): a snapshot must not commit without
      // the legal hold or immutability it was asked for, and a read failure must not
      // be recorded as a permanent WORM downgrade. The commit fails, and the result
      // is retried.
      const protection = await resolveSnapshotProtectionSettingsForJob(jobId, timestamp);
      let protectionUpdate = {
        legalHold: protection.legalHold,
        legalHoldReason: protection.legalHoldReason,
        isImmutable: protection.isImmutable,
        immutableUntil: protection.immutableUntil,
        immutabilityEnforcement: protection.immutabilityEnforcement,
        requestedImmutabilityEnforcement: protection.requestedImmutabilityEnforcement,
        immutabilityFallbackReason: null as string | null,
        metadata: mergeSnapshotProtectionMetadata(snapshotMetadata, {
          legalHoldSource: protection.legalHoldSource,
        }),
      };

      if (
        protection.immutabilityEnforcement === 'provider' &&
        protection.isImmutable &&
        protection.immutableUntil
      ) {
        const configId = updatedJob.configId ?? null;
        const retainUntil = protection.immutableUntil;
        const storage = await resolveBackupConfigStorage(configId);
        const applyProtection = async () => {
          try {
            if (!storage) {
              throw new Error('Backup config storage details unavailable');
            }

            const capability = await checkBackupProviderCapabilities({
              provider: storage.provider,
              providerConfig: storage.providerConfig,
            });
            if (!capability.objectLock.supported) {
              throw new Error(capability.objectLock.error ?? 'Bucket object lock is not enabled');
            }

            await applyBackupSnapshotImmutability({
              provider: storage.provider,
              providerConfig: storage.providerConfig,
              snapshotId: providerSnapshotId,
              // The persisted row's recorded root (#7081), never the result's.
              keyLayout: snapshot.keyLayout,
              keyPrefix: snapshot.keyPrefix,
              metadata: snapshotMetadata,
              retainUntil,
            });
            return {immutabilityEnforcement: 'provider' as const, immutabilityFallbackReason: null};
          } catch (err) {
            // COMPLIANCE EVENT — never let this pass quietly. The operator asked
            // for provider-enforced WORM (S3 Object Lock, i.e. immutability the
            // storage provider guarantees and nobody can revoke); we failed to
            // apply it and are recording the weaker application-level
            // enforcement, which any admin with DB access can undo. The row is
            // still written so the DB reflects REALITY rather than claiming a
            // provider lock that does not exist — but a silent downgrade of a
            // compliance control is not acceptable, so this escalates to Sentry
            // at error level rather than a console.warn nobody reads.
            //
            // Note this is reachable from an ordinary config mistake: a
            // malformed stored endpoint now throws out of
            // checkBackupProviderCapabilities -> buildS3StorageClient ->
            // coerceS3EndpointUrl, so a typo in the endpoint field would
            // otherwise silently cost every snapshot its WORM guarantee.
            const reason = err instanceof Error
              ? err.message
              : 'Provider-enforced immutability unavailable';
            console.error(
              `[BackupPersistence] WORM DOWNGRADE for snapshot ${snapshot.id}: provider-enforced immutability was requested but could not be applied; recording application-level enforcement instead:`,
              reason
            );
            captureException(
              err instanceof Error ? err : new Error(reason),
              undefined,
              {
                worm_downgrade: 'true',
                snapshot_id: snapshot.id,
                config_id: String(configId ?? 'unknown'),
                requested_enforcement: 'provider',
                recorded_enforcement: 'application',
              }
            );
            return {immutabilityEnforcement: 'application' as const, immutabilityFallbackReason: reason};
          }
        };
        protectionUpdate = {...protectionUpdate, ...await applyProtection()};
      }

      await db
        .update(backupSnapshots)
        .set(protectionUpdate)
        .where(eq(backupSnapshots.id, snapshot.id));
    } catch (err) {
      console.error(
        `[BackupPersistence] Failed to apply protection settings to snapshot ${snapshot.id}:`,
        err instanceof Error ? err.message : err
      );
    }

    try {
      await withDbTransactionIfHeld(() => reconcileMssqlBackupChain({
        // #3036: the job row's org, not the caller's — a stale value here would
        // miss the device's real chain and fork a duplicate under the old org.
        orgId: effectiveOrgId,
        deviceId,
        configId: updatedJob.configId ?? null,
        snapshotDbId: snapshot.id,
        timestamp,
        metadata: snapshotMetadata,
      }));
    } catch (err) {
      console.error(
        `[BackupPersistence] Failed to reconcile MSSQL chain for snapshot ${snapshot.id}:`,
        safeErrorMessage(err)
      );
      captureException(err, undefined, { snapshot_id: snapshot.id, step: 'mssql_chain' });
    }

    try {
      await withDbTransactionIfHeld(async () => {
        // First publication can precede the promotion step that writes
        // coverage. Only a server-stamped slice may claim this exemption.
        if (snapshot.coverageKind === 'seed_checkpoint' ||
            ((updatedJob.seedSeriesId || updatedJob.seedSliceKind) &&
              'seedCoverageKind' in result && result.seedCoverageKind === 'seed_checkpoint')) return;
        const tags = await applyGfsTagsToSnapshot(snapshot.id, timestamp, jobId);
        const gfsConfig = await resolveGfsConfigForJob(jobId);
        const expiresAt = computeExpiresAt(timestamp, tags, gfsConfig);
        if (expiresAt) {
          await db
            .update(backupSnapshots)
            .set({ expiresAt })
            .where(eq(backupSnapshots.id, snapshot.id));
        }
      });
    } catch (err) {
      console.error(
        `[BackupPersistence] Failed to apply GFS tags to snapshot ${snapshot.id}:`,
        safeErrorMessage(err)
      );
      captureException(err, undefined, { snapshot_id: snapshot.id, step: 'gfs_tags' });
    }
  }

  if (!snapshot && !refusedForeignClaim) {
    // The job row was flipped to `completed` and stamped with the snapshot id,
    // but neither the UPDATE nor the INSERT above returned a row — a concurrent
    // delete of the row selected at `existingSnapshot`, most plausibly. The
    // caller would otherwise read `applied: true` and count this as a restore
    // point that does not exist, which is exactly the #3006 silent-orphan
    // shape. Surface it. (A `refusedForeignClaim` already logged its own,
    // more specific message above — this generic anomaly warning would
    // otherwise misrepresent a deliberate security refusal as data loss.)
    const missingSnapshotMsg =
      `[BackupPersistence] Job ${jobId} (device ${deviceId}) was marked completed for snapshot ` +
      `${providerSnapshotId} but no backup_snapshots row was written (source: ${source}); the ` +
      `snapshot is in storage with no restore point.`;
    console.error(missingSnapshotMsg);
    captureException(new Error(missingSnapshotMsg));
  }

  return {
    applied: true,
    snapshotDbId: snapshot?.id ?? null,
    providerSnapshotId,
  };
}

export async function markBackupJobFailedIfInFlight(
  jobId: string,
  errorLog: string,
): Promise<boolean> {
  const rows = await db
    .update(backupJobs)
    .set({
      status: 'failed',
      completedAt: new Date(),
      updatedAt: new Date(),
      errorLog,
      seedResult: clearBackupWriterPhase(),
    })
    .where(
      and(
        eq(backupJobs.id, jobId),
        inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES)
      )
    )
    .returning({ id: backupJobs.id });

  return rows.length > 0;
}

export const RESERVATION_MISMATCH_MESSAGE = 'The backup reported a different snapshot than it was allowed to write.';

async function refuseSnapshotReservationMismatch(params: {
  jobId: string;
  orgId: string;
  deviceId: string;
  reportedSnapshotId: string;
  automatic?: boolean;
  source: 'agent' | 'reconcile';
}): Promise<void> {
  const now = new Date();
  await db
    .update(backupJobs)
    .set({ status: 'failed', completedAt: now, updatedAt: now, ...(params.automatic
      ? refuseAutoResult('reservation_mismatch', {}, params.jobId)
      : {errorLog: RESERVATION_MISMATCH_MESSAGE, seedResult: clearBackupWriterPhase()}) })
    .where(and(
      eq(backupJobs.id, params.jobId),
      eq(backupJobs.deviceId, params.deviceId),
      inArray(backupJobs.status, ['pending', 'running']),
    ));
  console.warn(
    `[BackupPersistence] Refused a ${params.source} result for job ${params.jobId} (device ${params.deviceId}): `
    + `it names snapshot ${params.reportedSnapshotId}, which its write session was not issued.`,
  );
  try {
    await createAuditLog({
      orgId: params.orgId,
      actorType: 'system',
      actorId: '00000000-0000-0000-0000-000000000000',
      action: 'backup.result.reservation_mismatch',
      resourceType: 'backup_job',
      resourceId: params.jobId,
      result: 'failure',
      details: { deviceId: params.deviceId, reportedSnapshotId: params.reportedSnapshotId, source: params.source },
    });
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}
