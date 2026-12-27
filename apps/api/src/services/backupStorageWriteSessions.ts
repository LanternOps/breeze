/**
 * Brokered storage WRITES for backups (backup_run, mssql_backup,
 * hyperv_backup to S3).
 *
 * When the device's installed backup helper reports the brokered-write
 * protocol, a backup is delivered with a short-lived, write-scoped storage
 * session instead of the storage destination. The session is bound to the
 * backup job, to ONE server-issued snapshot id (reserved in
 * backup_snapshot_id_reservations before the device sees it) and to that
 * reservation's write generation. Through the agent API
 * (routes/agents/storageSessions.ts) the helper can then:
 *   - obtain presigned PUT / UploadPart URLs for keys under
 *     `snapshots/<its id>/` only (exact-key rule: the key must parse, and its
 *     snapshot segment must equal the reserved id verbatim);
 *   - ask the server to create, complete and abort multipart uploads, list
 *     and delete inside that prefix;
 *   - read the server-selected base manifest (control key) and its own
 *     prefix;
 *   - once, before any upload, resume a journaled snapshot id: one it already
 *     owns, a published one (read-only), or an unfinished one of an earlier
 *     job of the same device, configuration, destination and dispatched base
 *     (see resumeWriteSession).
 * It never receives a storage credential.
 *
 * Until helpers report the protocol this path is dark: every other backup is
 * delivered exactly as before.
 */
import { isDeepStrictEqual } from 'node:util';
import { selfHostAllowsPrivateNetwork } from '../config/env';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, max, ne, sql } from 'drizzle-orm';
import { db, hasDbAccessContext, withDbAccessContext, withSystemDbAccessContext } from '../db';
import {
  backupConfigs,
  backupJobs,
  backupSnapshotIdReservations,
  backupStorageSessionUploads,
  backupStorageSessions,
  devices,
} from '../db/schema';
import { Semaphore } from '../utils/semaphore';
import { normalizeStorageIdentity } from './backupStorageIdentity';
import { effectiveHelperProtocol } from './backupHelperProtocols';
import { STORAGE_DELETE_SETTLE_MS, STORAGE_WRITE_TRANSFER_MARGIN_MS } from './backupWriterWait';
import { manifestSegmentsEnabledForOrg } from './backupManifestSegmentsFlag';
import { loadOriginKeyRootRows } from './backupOriginKeyRoots';
import {
  keyRootForNewSnapshot,
  keyRootId,
  logicalKeyFrom,
  originKeyRootAllows,
  physicalKeyFits,
  physicalKeyFor,
  snapshotKeyRootOf,
  type SnapshotKeyRoot,
} from './backupKeyLayout';
import { recordStorageSessionMint } from './backupMetrics';
import { parseBackupObjectKey } from './backupObjectKey';
import { resolveBackupWriteCommandDestination } from './backupProviderConfig';
import {
  SNAPSHOT_TAKEOVER_MAX_AGE_MS,
  findReservedForJob,
  loadReservation,
  reserveNewSnapshotId,
  type SnapshotIdReservation,
} from './backupSnapshotIdReservations';
import { earlierBackupTooOld, markStartedOver } from './backupUnfinishedNotice';
import { conditionalWriteProbeDue, readConditionalWrites, scheduleConditionalWriteProbe } from './backupStorageCapabilityProbe';
import {
  MAX_PARTS,
  MAX_SINGLE_PUT_BYTES,
  MAX_WRITE_URL_TTL_SECONDS,
  ObjectExistsError,
  abortMultipartUpload,
  completeMultipartUpload,
  createHeadReader,
  createPresignBatch,
  type PresignBatch,
  isHeadForbidden,
  createMultipartUpload,
  deleteKeys,
  listKeysUnderPrefix,
  listMultipartUploads,
  presignPutObject,
  presignUploadPart,
  type CompletedPart,
  type HeadMetadata,
  type HeadReader,
  type PutDigest,
  type ConfirmedSse,
  type StorageProviderConfig,
  type WriteSse,
} from './backupStoragePresign';
import {
  HEAD_REFILL_MS,
  HeadBucket,
  STORAGE_HEAD_CONCURRENCY,
  STORAGE_SESSION_CALL_BURST,
  STORAGE_SESSION_CALLS_PER_MINUTE,
  STORAGE_SESSION_MAX_BATCH,
  STORAGE_SESSION_OBJECT_BURST,
  STORAGE_SESSION_OBJECT_MAX_RATE,
  storageSessionControlRate,
} from './backupStorageSessionBudget';
import { drizzleBrokeredReadStore } from './backupStorageSessionStore';
import {
  STORAGE_SESSION_LEASE_MS,
  STORAGE_SESSION_PROTOCOL_VERSION,
  hashStorageSessionToken,
  httpsEndpoint,
  originOf,
  rfc3339,
  urlExpiresIn,
  manifestSegmentSnapshotId,
  type StorageSessionRow,
} from './backupStorageSessions';

export { urlExpiresIn };
import { BACKUP_WRITE_GATED_COMMAND_TYPES, MIN_BACKUP_WRITE_PROTOCOL_VERSION } from './backupWriteHelperGate';

// ── Contract constants ──────────────────────────────────────────────────────

export const STORAGE_WRITE_CAPABILITIES = ['resolve_batch', 'renew', 'put', 'multipart', 'list', 'delete', 'resume', 'digest_put', 'head'] as const;
export const STORAGE_WRITE_PART_SIZE_BYTES = 64 * 1024 * 1024;
/**
 * What one seed slice may spend (calls, and presigned URLs issued). The helper
 * ends the slice before that, and has the same numbers built in.
 */
export const STORAGE_WRITE_SLICE_MAX_CALLS = 200_000;
export const STORAGE_WRITE_SLICE_MAX_OBJECTS = 2_000_000;
/**
 * Absolute session deadline: the longest a backup job may run before the
 * stale-job reaper fails it (its absolute timeout, 24 h).
 */
export const STORAGE_WRITE_SESSION_DEADLINE_MS = 24 * 60 * 60 * 1000;
/**
 * Lifetime ceilings of one write session. An ordinary backup cannot plan for
 * them and fails when it meets one, so the rate limit and the deadline must
 * always end the session first: they are what the highest rate allows until
 * the deadline (backupStorageSessionBudget.ts sizes read sessions the same way).
 */
export const STORAGE_WRITE_SESSION_MAX_CALLS =
  STORAGE_SESSION_CALL_BURST + STORAGE_SESSION_CALLS_PER_MINUTE * (STORAGE_WRITE_SESSION_DEADLINE_MS / 60_000);
export const STORAGE_WRITE_SESSION_MAX_OBJECTS =
  STORAGE_SESSION_OBJECT_BURST + STORAGE_SESSION_OBJECT_MAX_RATE * (STORAGE_WRITE_SESSION_DEADLINE_MS / 1000);
export const STORAGE_WRITE_LIST_MAX_KEYS = 1000;
export const STORAGE_WRITE_DELETE_MAX_KEYS = 1000;
/** The helper's publish lease object; the only key deletable after sealing. */
export const UPLOAD_LEASE_OBJECT = 'upload.lease';
/** Backup commands whose storage writes may be brokered (the gated write types). */
export const BROKERED_WRITE_COMMAND_TYPES: readonly string[] = BACKUP_WRITE_GATED_COMMAND_TYPES;
export { MIN_BACKUP_WRITE_PROTOCOL_VERSION };

/**
 * How long an upload may still be running after the URL it started with has
 * expired. Storage checks a presigned URL's expiry only when the request
 * starts, so a PUT or part (at most STORAGE_WRITE_PART_SIZE_BYTES through
 * multipart; 64 MiB takes about 9 minutes at 1 Mbit/s) begun just before
 * expiry can still land afterwards. Every "has the earlier writer's last URL
 * expired" decision — redelivery, resume and takeover fencing, abandonment,
 * and sealing at publication (migration 2026-11-08-160000, as
 * `interval '15 minutes'`) — waits out URL expiry PLUS this margin.
 */
export { STORAGE_WRITE_TRANSFER_MARGIN_MS };

const MAX_KEY_LENGTH = 1024;
const LIVE_JOB_STATUSES = ['pending', 'running'];
const TOKEN_BYTES = 32;

// ── Pure decisions ──────────────────────────────────────────────────────────

export type WriteKeyDecision = 'ok' | 'invalid_key' | 'outside_reservation';

/**
 * Exact-key rule for every brokered write operation: the key must be a
 * well-formed object key (backupObjectKey.ts), and its snapshot segment must
 * be the reserved id, compared verbatim.
 */
export function authorizeWriteKey(key: unknown, reservedSnapshotId: string): WriteKeyDecision {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH || key.includes('\0')) {
    return 'invalid_key';
  }
  const parsed = parseBackupObjectKey(key);
  if (!parsed) return 'invalid_key';
  return parsed.snapshotId === reservedSnapshotId ? 'ok' : 'outside_reservation';
}

/** A list prefix is `snapshots/<id>/` or a slash-terminated sub-prefix of it. */
export function isAllowedWriteListPrefix(prefix: unknown, reservedSnapshotId: string): boolean {
  if (typeof prefix !== 'string' || prefix.length > MAX_KEY_LENGTH || prefix.includes('\0')) return false;
  const root = `snapshots/${reservedSnapshotId}/`;
  if (!prefix.startsWith(root) || !prefix.endsWith('/')) return false;
  const segments = prefix.slice(0, -1).split('/');
  return segments.every((s) => s !== '' && s !== '.' && s !== '..');
}

export type WriteDeleteDecision = WriteKeyDecision | 'reservation_sealed' | 'upload_completing';

export function writeDeleteDecision(
  key: string,
  reservedSnapshotId: string,
  reservationState: string,
  completingKeys: ReadonlySet<string>,
): WriteDeleteDecision {
  const keyDecision = authorizeWriteKey(key, reservedSnapshotId);
  if (keyDecision !== 'ok') return keyDecision;
  if (reservationState === 'reserved') return completingKeys.has(key) ? 'upload_completing' : 'ok';
  if ((reservationState === 'sealing' || reservationState === 'published')
    && key === `snapshots/${reservedSnapshotId}/${UPLOAD_LEASE_OBJECT}`) {
    return 'ok';
  }
  return 'reservation_sealed';
}

export type WriteUnbrokeredReason =
  // The device has not reported its helper yet: never a reason to deliver
  // the destination — callers wait for the report instead.
  | 'helper_unreported'
  | 'helper_unsupported'
  | 'provider_not_s3'
  | 'insecure_endpoint'
  | 'server_origin_mismatch'
  | 'server_origin_unavailable'
  | 'insecure_server_origin'
  | 'device_org_mismatch'
  | 'job_not_live'
  // The destination's key prefix fails validation: a new snapshot id cannot
  // be given a key root (#7081). Never silently written to the bucket root.
  | 'invalid_destination_prefix'
  // The job's existing reservation records a key root this server cannot
  // read (fail closed).
  | 'key_root_invalid'
  // The dispatch base is not recorded under this run's key root (the
  // destination prefix changed between dispatch and delivery, or the base's
  // root is unreadable or gone under a prefixed run): a chain never spans
  // roots (I4), so the next run takes a full backup instead.
  | 'base_key_root_mismatch';

/**
 * Whether a backup to this destination can be brokered for this device. A
 * device that has not reported its helper yet is `helper_unreported` whatever
 * the destination, so no caller can mistake it for an older helper.
 */
export function decideWriteBrokering(input: {
  device: { orgId: string; backupWriteProtocolVersion: number | null; agentServerUrl: string | null } | null;
  orgId: string;
  provider: string;
  providerConfig: Record<string, unknown>;
  publicOrigins: string[];
  reportedWriteProtocolVersion?: number;
}): { ok: true; baseUrl: string } | { ok: false; reason: WriteUnbrokeredReason } {
  const { device } = input;
  if (!device || device.orgId !== input.orgId) return { ok: false, reason: 'device_org_mismatch' };
  const protocol = effectiveHelperProtocol(input.reportedWriteProtocolVersion, device.backupWriteProtocolVersion);
  if (protocol === null) return { ok: false, reason: 'helper_unreported' };
  if (!(protocol >= MIN_BACKUP_WRITE_PROTOCOL_VERSION)) return { ok: false, reason: 'helper_unsupported' };
  if (input.provider !== 's3') return { ok: false, reason: 'provider_not_s3' };
  if (!httpsEndpoint(input.providerConfig)) return { ok: false, reason: 'insecure_endpoint' };

  // The helper accepts only a bare https origin equal to a server URL it is
  // configured with: prefer the origin the device reported, when served here.
  const configured = input.publicOrigins.map(originOf).filter((o): o is string => o !== null);
  let baseUrl: string | null;
  if (device.agentServerUrl) {
    const reported = originOf(device.agentServerUrl);
    if (!reported || !configured.includes(reported)) return { ok: false, reason: 'server_origin_mismatch' };
    baseUrl = reported;
  } else {
    baseUrl = configured[0] ?? null;
  }
  if (!baseUrl) return { ok: false, reason: 'server_origin_unavailable' };
  if (!baseUrl.startsWith('https://')) return { ok: false, reason: 'insecure_server_origin' };
  return { ok: true, baseUrl };
}

export function buildWriteEnvelope(input: {
  manifestSegments: boolean;
  seedSlice?: boolean;
  sessionId: string;
  token: string;
  baseUrl: string;
  expiresAt: Date;
  deadline: Date;
  snapshotId: string;
  conditionalWrites: boolean;
  storageIdentity: string;
  /**
   * The server clock at which the envelope is being handed to the helper —
   * pass the same `now` used to mint `expiresAt`/`deadline` so `expiresIn`/
   * `deadlineIn` reflect the instant the payload is actually sent, not an
   * earlier one.
   */
  now: Date;
}): Record<string, unknown> {
  return {
    version: STORAGE_SESSION_PROTOCOL_VERSION,
    scope: 'snapshot_write',
    sessionId: input.sessionId,
    token: input.token,
    baseUrl: input.baseUrl,
    expiresAt: rfc3339(input.expiresAt),
    expiresIn: urlExpiresIn(input.expiresAt, input.now),
    deadline: rfc3339(input.deadline),
    deadlineIn: urlExpiresIn(input.deadline, input.now),
    snapshotId: input.snapshotId,
    capabilities: [...STORAGE_WRITE_CAPABILITIES, ...(input.manifestSegments ? ['manifest_segments_v1'] : [])],
    ...(input.seedSlice ? {
      limits: { maxCalls: STORAGE_WRITE_SLICE_MAX_CALLS, maxResolvedObjects: STORAGE_WRITE_SLICE_MAX_OBJECTS },
    } : {}),
    maxBatch: STORAGE_SESSION_MAX_BATCH,
    partSizeBytes: STORAGE_WRITE_PART_SIZE_BYTES,
    conditionalWrites: input.conditionalWrites,
    storageIdentity: input.storageIdentity,
    controlRate: storageSessionControlRate(),
  };
}

function configString(config: Record<string, unknown>, field: string): string {
  const v = config[field];
  return typeof v === 'string' ? v : '';
}

/**
 * The destination identity delivered in a write session (`storageIdentity`):
 * exactly the string the helper's own S3 provider reports for the same
 * destination when it is given the storage configuration
 * (`s3|<endpoint>|<region>|<bucket>`, each field verbatim as configured, an
 * absent one empty). A helper uses it as its checkpoint-journal identity, so
 * a journal written by an earlier unbrokered run to the same destination
 * still matches. It names the destination only; it carries no credential.
 */
export function helperStorageIdentity(provider: string, providerConfig: Record<string, unknown>): string {
  return `${provider}|${configString(providerConfig, 'endpoint')}|${configString(providerConfig, 'region')}|${configString(providerConfig, 'bucket')}`;
}

type EncryptionSpec = { algorithm: 'AES256' } | { algorithm: 'aws:kms'; kmsKeyId: string };

/**
 * Server-side encryption as reported to the helper by multipart:create
 * (`appliedEncryption`): what STORAGE confirmed for the new upload — in its
 * create answer, or, when that was silent, in its answer to a zero-byte probe
 * part of the same upload (see createMultipartUpload) — (`algorithm`, and
 * `kmsKeyId` when it named a key — AWS names the key ARN), what the
 * server requested (`requested`, null when none), and whether the two match
 * (`matches`). Null only when nothing was requested and storage confirmed
 * nothing. A request that storage did not confirm is reported explicitly as
 * `{ algorithm: null, requested, matches: false }` — a backend that ignored
 * the encryption headers.
 */
export type AppliedEncryption = {
  algorithm: string | null;
  kmsKeyId?: string;
  requested: EncryptionSpec | null;
  matches: boolean;
};

function requestedSpec(sse: WriteSse): EncryptionSpec | null {
  if (sse.mode === 's3-sse-s3') return { algorithm: 'AES256' };
  if (sse.mode === 's3-sse-kms') return { algorithm: 'aws:kms', kmsKeyId: sse.keyId };
  return null;
}

/**
 * Whether the key storage confirmed is the key requested. A key ARN must be
 * the same ARN; a bare key id must be the id the confirmed ARN ends with, or
 * the exact name in MinIO's form (`arn:aws:kms:<name>`); an alias (`alias/…`
 * or an alias ARN) cannot be resolved here, so the algorithm alone decides; a
 * confirmation that names no key is accepted.
 */
function kmsKeyMatches(requested: string, confirmed: string | null): boolean {
  if (!confirmed) return true;
  if (requested.startsWith('alias/') || /^arn:[^:]+:kms:[^:]*:[^:]*:alias\//.test(requested)) return true;
  if (requested.startsWith('arn:')) return requested === confirmed;
  return confirmed === requested || confirmed.endsWith(`:key/${requested}`) || confirmed === `arn:aws:kms:${requested}`;
}

/** The encryption a multipart upload was created with, as storage confirmed it (see AppliedEncryption). */
export function appliedEncryptionOf(sse: WriteSse, confirmed: ConfirmedSse): AppliedEncryption | null {
  const requested = requestedSpec(sse);
  if (!requested && !confirmed.algorithm) return null;
  let matches: boolean;
  if (!requested) matches = true;
  else if (confirmed.algorithm !== requested.algorithm) matches = false;
  else matches = requested.algorithm === 'aws:kms' ? kmsKeyMatches(requested.kmsKeyId, confirmed.kmsKeyId) : true;
  return {
    algorithm: confirmed.algorithm,
    ...(confirmed.kmsKeyId ? { kmsKeyId: confirmed.kmsKeyId } : {}),
    requested,
    matches,
  };
}

function sseFromPlan(plan: unknown): WriteSse {
  const p = plan && typeof plan === 'object' ? (plan as Record<string, unknown>) : {};
  if (p.required === true && p.mode === 's3-sse-s3') return { mode: 's3-sse-s3' };
  if (p.required === true && p.mode === 's3-sse-kms' && typeof p.keyReference === 'string' && p.keyReference) {
    return { mode: 's3-sse-kms', keyId: p.keyReference };
  }
  return { mode: 'disabled' };
}

// ── Dependencies ────────────────────────────────────────────────────────────

export interface WriteStorage {
  presignPut: typeof presignPutObject;
  presignPart: typeof presignUploadPart;
  presignGet(cfg: StorageProviderConfig, key: string, expiresInSeconds: number, batch?: PresignBatch): Promise<string>;
  createMultipart: typeof createMultipartUpload;
  completeMultipart: typeof completeMultipartUpload;
  abortMultipart(cfg: StorageProviderConfig, key: string, uploadId: string): Promise<void>;
  listMultipart(cfg: StorageProviderConfig, prefix: string): Promise<Array<{ key: string; uploadId: string }>>;
  listKeys(cfg: StorageProviderConfig, prefix: string, opts: { maxKeys: number; continuationToken?: string | null }): Promise<{ keys: string[]; nextToken: string | null }>;
  deleteKeys(cfg: StorageProviderConfig, keys: string[]): Promise<{ deleted: string[]; failed: Array<{ key: string; code: string }> }>;
}

export interface WriteSessionDeps {
  now(): Date;
  randomToken(): string;
  random(n: number): Buffer;
  storage: WriteStorage;
  publicOrigins(): string[];
  scheduleProbe(configId: string, orgId: string): void;
  /** Key root of a NEW reservation (mint only); defaults to `resolveMintKeyRoot`. */
  resolveMintKeyRoot?(provider: string, providerConfig: Record<string, unknown>): MintKeyRootResult;
}

export type MintKeyRootResult =
  | { ok: true; root: SnapshotKeyRoot }
  | { ok: false; reason: 'invalid_destination_prefix' };

/**
 * The key root a NEW snapshot id reserved on this destination is written
 * under (#7081). The recorded root, not the destination's current settings,
 * is what every later storage call of the id uses (redelivery, resume,
 * publication, cleanup).
 *
 * An S3 destination with a valid prefix writes `<prefix>/snapshots/`; every
 * other destination writes the bucket root. An invalid stored prefix refuses
 * the backup (`invalid_destination_prefix`), never falling back to the bucket
 * root. Storage GC and dispatch base selection also read it, as the root each
 * destination writes now.
 */
export function resolveMintKeyRoot(provider: string, providerConfig: Record<string, unknown>): MintKeyRootResult {
  return keyRootForNewSnapshot(provider, providerConfig);
}

export const defaultWriteStorage: WriteStorage = {
  presignPut: (...a) => presignPutObject(...a),
  presignPart: (...a) => presignUploadPart(...a),
  presignGet: async (cfg, key, expiresInSeconds, batch) => {
    const { presignSnapshotObjectGet } = await import('./recoveryDownloadService');
    return presignSnapshotObjectGet({ providerConfig: cfg, key, expiresInSeconds, batch });
  },
  createMultipart: (...a) => createMultipartUpload(...a),
  completeMultipart: (...a) => completeMultipartUpload(...a),
  abortMultipart: (...a) => abortMultipartUpload(...a),
  listMultipart: (...a) => listMultipartUploads(...a),
  listKeys: (...a) => listKeysUnderPrefix(...a),
  deleteKeys: (...a) => deleteKeys(...a),
};

export const defaultWriteSessionDeps: WriteSessionDeps = {
  now: () => new Date(),
  randomToken: () => randomBytes(TOKEN_BYTES).toString('base64url'),
  random: (n) => randomBytes(n),
  storage: defaultWriteStorage,
  publicOrigins: () => [process.env.PUBLIC_API_URL, process.env.BREEZE_SERVER].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  ),
  scheduleProbe: (configId, orgId) => scheduleConditionalWriteProbe(configId, orgId),
  resolveMintKeyRoot,
};

// ── Mint ────────────────────────────────────────────────────────────────────

export type WriteMintInput = {
  orgId: string;
  jobId: string;
  deviceId: string;
  configId: string;
  provider: string;
  providerConfig: Record<string, unknown>;
  /** Server-selected base manifest (dispatch pin) — never taken from the agent. */
  baseManifestKey: string | null;
  reportedWriteProtocolVersion?: number;
};

export type WriteMintResult =
  | { mode: 'brokered'; envelope: Record<string, unknown>; snapshotId: string; sessionId: string }
  | { mode: 'unbrokered'; reason: WriteUnbrokeredReason };

/**
 * The write protocol stored for a device: `undefined` when the device is not
 * visible, `null` when it has not reported its helper yet. Reads in the
 * caller's DB context; a caller holding none gets the referenced
 * organization's context, or — with no usable reference — a system one for
 * this single-row read.
 */
export async function loadStoredBackupWriteProtocol(
  deviceId: string,
  orgId: string | null,
): Promise<number | null | undefined> {
  const read = async () => {
    const [row] = await db
      .select({ protocol: devices.backupWriteProtocolVersion })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);
    return row ? row.protocol : undefined;
  };
  if (hasDbAccessContext()) return read();
  if (orgId) {
    return withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId], label: 'backupStorageWriteProtocol' },
      read,
    );
  }
  return withSystemDbAccessContext(read);
}

/**
 * Issues a write session for one backup job, in the caller's DB context (the
 * worker's system context, or the delivery path's context). Reuses the
 * job's current reservation on redelivery; otherwise issues and reserves a
 * new snapshot id. Records the backup job's snapshot id. The plaintext token
 * exists only in the returned envelope.
 */
export async function mintBackupWriteSession(
  input: WriteMintInput,
  deps: WriteSessionDeps = defaultWriteSessionDeps,
): Promise<WriteMintResult> {
  const [device] = await db
    .select({
      orgId: devices.orgId,
      backupWriteProtocolVersion: devices.backupWriteProtocolVersion,
      agentServerUrl: devices.agentServerUrl,
    })
    .from(devices)
    .where(eq(devices.id, input.deviceId))
    .limit(1);
  const decision = decideWriteBrokering({
    device: device ?? null,
    orgId: input.orgId,
    provider: input.provider,
    providerConfig: input.providerConfig,
    publicOrigins: deps.publicOrigins(),
    reportedWriteProtocolVersion: input.reportedWriteProtocolVersion,
  });
  if (!decision.ok) {
    recordStorageSessionMint('snapshot_write', decision.reason === 'helper_unreported' ? 'deferred' : 'legacy', decision.reason);
    return { mode: 'unbrokered', reason: decision.reason };
  }

  const [job] = await db
    .select({ orgId: backupJobs.orgId, deviceId: backupJobs.deviceId, status: backupJobs.status, seedSliceKind: backupJobs.seedSliceKind })
    .from(backupJobs)
    .where(eq(backupJobs.id, input.jobId))
    .limit(1);
  if (!job || job.orgId !== input.orgId || job.deviceId !== input.deviceId || !LIVE_JOB_STATUSES.includes(job.status)) {
    recordStorageSessionMint('snapshot_write', 'legacy', 'job_not_live');
    return { mode: 'unbrokered', reason: 'job_not_live' };
  }

  const identity = normalizeStorageIdentity(input.provider, input.providerConfig);
  const [config] = await db
    .select({ providerCapabilities: backupConfigs.providerCapabilities })
    .from(backupConfigs)
    .where(and(eq(backupConfigs.id, input.configId), eq(backupConfigs.orgId, input.orgId)))
    .limit(1);
  const now = deps.now();
  const conditionalWrites = readConditionalWrites(config?.providerCapabilities, identity).supported;
  if (conditionalWriteProbeDue(config?.providerCapabilities, identity, now)) {
    deps.scheduleProbe(input.configId, input.orgId);
  }

  const baseManifestKey = input.baseManifestKey && parseBackupObjectKey(input.baseManifestKey)
    ? input.baseManifestKey
    : null;
  const baseSnapshotId = baseManifestKey ? parseBackupObjectKey(baseManifestKey)?.snapshotId ?? null : null;
  // I4: the dispatch base must be recorded under the run's key root — the
  // same rule (originKeyRootAllows) the base GET enforces at read time,
  // checked here so a mismatched run is refused before anything is reserved.
  const baseRootRefused = async (root: SnapshotKeyRoot): Promise<boolean> => {
    if (!baseSnapshotId) return false;
    const rows = await loadOriginKeyRootRows({ orgId: input.orgId, storageIdentity: identity, originSnapshotIds: [baseSnapshotId] });
    const baseRow = rows.get(baseSnapshotId);
    if (originKeyRootAllows(root, baseRow)) return false;
    console.warn('[backupStorageWriteSessions] refused a write session: its dispatch base is under another or an unreadable key root', {
      jobId: input.jobId,
      baseSnapshotId,
      runKeyRoot: keyRootId(root),
      baseKeyRoot: baseRow ? `${baseRow.keyLayout}:${baseRow.keyPrefix ?? ''}` : 'no row',
    });
    return true;
  };
  const deadline = new Date(Math.floor((now.getTime() + STORAGE_WRITE_SESSION_DEADLINE_MS) / 1000) * 1000);
  const expiresAt = new Date(Math.min(Math.floor((now.getTime() + STORAGE_SESSION_LEASE_MS) / 1000) * 1000, deadline.getTime()));
  const token = deps.randomToken();
  if (!/^[A-Za-z0-9_-]{43,512}={0,2}$/.test(token)) throw new Error('storage session token generator produced an invalid token');

  // One savepoint: a guard refusal or id collision leaves the caller's
  // transaction usable and writes nothing.
  const minted = await db.transaction(async (): Promise<{ snapshotId: string; sessionId: string } | { refused: WriteUnbrokeredReason }> => {
    const existing = await findReservedForJob(input.jobId);
    let snapshotId: string;
    let generationOfReservation: number;
    let startsOver = false;
    if (existing) {
      // The redelivered session writes under the root recorded at the first
      // mint, never the destination's current one. One this server cannot
      // read refuses before anything is written.
      if (!snapshotKeyRootOf(existing)) {
        console.error('[backupStorageWriteSessions] refused a redelivery: its reservation records an unreadable key root', {
          jobId: input.jobId,
          snapshotId: existing.snapshotId,
        });
        return { refused: 'key_root_invalid' };
      }
      if (await baseRootRefused(snapshotKeyRootOf(existing)!)) return { refused: 'base_key_root_mismatch' };
      // A redelivery of the same job: the new session writes the same id, and
      // becomes its only writer — every earlier session of the job is revoked
      // and the reservation moves to a new write generation, so an earlier
      // session's calls and its multipart uploads are refused from now on
      // (the cleanup job aborts those uploads).
      const superseded = await db.update(backupStorageSessions)
        .set({ revokedAt: now, revokedReason: 'superseded_by_redelivery' })
        .where(and(
          eq(backupStorageSessions.jobId, input.jobId),
          eq(backupStorageSessions.scope, 'snapshot_write'),
          isNull(backupStorageSessions.revokedAt),
        )).returning({ id: backupStorageSessions.id });
      for (const row of superseded) closeHeadSession(row.id);
      const [bumped] = await db.update(backupSnapshotIdReservations)
        .set({ writeGeneration: sql`${backupSnapshotIdReservations.writeGeneration} + 1`, updatedAt: now })
        .where(eq(backupSnapshotIdReservations.snapshotId, existing.snapshotId))
        .returning({ writeGeneration: backupSnapshotIdReservations.writeGeneration });
      snapshotId = existing.snapshotId;
      generationOfReservation = bumped?.writeGeneration ?? existing.writeGeneration + 1;
    } else {
      // The only place the destination's key prefix is read for a snapshot:
      // the new id's key root is fixed here, on its reservation.
      const rooted = (deps.resolveMintKeyRoot ?? resolveMintKeyRoot)(input.provider, input.providerConfig);
      if (!rooted.ok) {
        // The operator sees backupWriteRefusalMessage; Test connection on the
        // destination names the rule the stored prefix breaks.
        console.warn('[backupStorageWriteSessions] refused a write session: the destination key prefix is invalid', {
          jobId: input.jobId,
          configId: input.configId,
          reason: rooted.reason,
        });
        return { refused: rooted.reason };
      }
      const keyRoot = snapshotKeyRootOf({ keyLayout: rooted.root.layout, keyPrefix: rooted.root.prefix });
      if (!keyRoot) return { refused: 'invalid_destination_prefix' };
      if (await baseRootRefused(keyRoot)) return { refused: 'base_key_root_mismatch' };
      snapshotId = await reserveNewSnapshotId({
        orgId: input.orgId,
        deviceId: input.deviceId,
        configId: input.configId,
        storageIdentity: identity,
        jobId: input.jobId,
        keyRoot,
      }, { now, random: deps.random });
      generationOfReservation = 1;
      // The helper asks for an earlier backup only while it has a record of it.
      startsOver = await earlierBackupTooOld(input.jobId, now);
    }
    const [g] = await db
      .select({ g: max(backupStorageSessions.generation) })
      .from(backupStorageSessions)
      .where(eq(backupStorageSessions.jobId, input.jobId));
    const sessionId = randomUUID();
    await db.insert(backupStorageSessions).values({
      id: sessionId,
      orgId: input.orgId,
      commandId: null,
      deviceId: input.deviceId,
      sourceDeviceId: input.deviceId,
      snapshotId: null,
      configId: input.configId,
      storageIdentity: identity,
      scope: 'snapshot_write',
      controlKeys: baseManifestKey ? [baseManifestKey] : [],
      useFileIndex: false,
      tokenHash: hashStorageSessionToken(token),
      generation: Number(g?.g ?? 0) + 1,
      maxCalls: STORAGE_WRITE_SESSION_MAX_CALLS,
      maxResolvedObjects: STORAGE_WRITE_SESSION_MAX_OBJECTS,
      expiresAt,
      deadline,
      rateCallsAvailable: STORAGE_SESSION_CALL_BURST,
      rateObjectsAvailable: STORAGE_SESSION_OBJECT_BURST,
      rateRefilledAt: now,
      jobId: input.jobId,
      reservationSnapshotId: snapshotId,
      reservationGeneration: generationOfReservation,
      conditionalWrites,
    });
    await db.update(backupJobs)
      .set({ snapshotId, updatedAt: now, ...(startsOver ? { seedResult: markStartedOver() } : {}) })
      .where(eq(backupJobs.id, input.jobId));
    return { snapshotId, sessionId };
  });
  if ('refused' in minted) {
    recordStorageSessionMint('snapshot_write', 'refused', minted.refused);
    return { mode: 'unbrokered', reason: minted.refused };
  }

  recordStorageSessionMint('snapshot_write', 'minted', 'ok');
  return {
    mode: 'brokered',
    snapshotId: minted.snapshotId,
    sessionId: minted.sessionId,
    envelope: buildWriteEnvelope({
      manifestSegments: manifestSegmentsEnabledForOrg(input.orgId),
      seedSlice: job.seedSliceKind != null,
      sessionId: minted.sessionId,
      token,
      baseUrl: decision.baseUrl,
      expiresAt,
      deadline,
      snapshotId: minted.snapshotId,
      conditionalWrites,
      storageIdentity: helperStorageIdentity(input.provider, input.providerConfig),
      now,
    }),
  };
}

// ── Use: liveness, destination ──────────────────────────────────────────────

export type WriteFailure = { status: 400 | 403 | 409 | 410 | 412 | 429 | 502; code: string; retryAfterSeconds?: number; retryAfterMs?: number };

async function revoke(sessionId: string, reason: string): Promise<void> {
  closeHeadSession(sessionId);
  await db
    .update(backupStorageSessions)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(and(eq(backupStorageSessions.id, sessionId), isNull(backupStorageSessions.revokedAt)));
}

/**
 * Re-checks what a write session is bound to, on every call: its job is
 * still pending/running on the session's device, and the reservation it names
 * is in the session's organization and device, still at the session's write
 * generation for this job (reserved), or — after resuming onto a published
 * id — sealing/published. Anything else revokes the session (410).
 */
export async function ensureWriteSessionLive(
  session: StorageSessionRow,
): Promise<{ ok: true; reservation: SnapshotIdReservation } | { ok: false; status: 410; error: string }> {
  if (session.scope !== 'snapshot_write' || !session.jobId || !session.reservationSnapshotId) {
    return { ok: false, status: 410, error: 'Storage session is not a write session' };
  }
  const [job] = await db
    .select({ status: backupJobs.status, deviceId: backupJobs.deviceId, orgId: backupJobs.orgId, seedSliceKind: backupJobs.seedSliceKind })
    .from(backupJobs)
    .where(eq(backupJobs.id, session.jobId))
    .limit(1);
  if (!job || !LIVE_JOB_STATUSES.includes(job.status) || job.deviceId !== session.deviceId || job.orgId !== session.orgId) {
    await revoke(session.id, job ? `job_${job.status}` : 'job_missing');
    return { ok: false, status: 410, error: 'Storage session has ended with its backup' };
  }
  const reservation = await loadReservation(session.reservationSnapshotId);
  const bound = reservation
    && reservation.orgId === session.orgId
    && (reservation.deviceId === null || reservation.deviceId === session.deviceId)
    && (session.readOnly
      ? reservation.state === 'sealing' || reservation.state === 'published'
      : reservation.state === 'reserved'
        && reservation.writeGeneration === session.reservationGeneration
        && reservation.currentJobId === session.jobId);
  if (!reservation || !bound) {
    await revoke(session.id, 'reservation_changed');
    return { ok: false, status: 410, error: 'The snapshot this session was writing is no longer writable' };
  }
  if (!snapshotKeyRootOf(reservation)) {
    await revoke(session.id, KEY_ROOT_INVALID);
    return { ok: false, status: 410, error: 'The snapshot this session was writing has a storage location this server cannot read' };
  }
  // Carry the server stamp into renew on this request only. A later run
  // without an open series still has a slice kind.
  session.seedSlice = job.seedSliceKind != null;
  return { ok: true, reservation };
}

const KEY_ROOT_INVALID = 'key_root_invalid';

/**
 * The key root every storage call of the session composes physical keys
 * under: the reservation's recorded root (#7081), never the destination's
 * current prefix. A root this server cannot read revokes the session (410):
 * a reader never falls back to the bucket root.
 */
async function reservationKeyRoot(
  session: StorageSessionRow,
  reservation: SnapshotIdReservation | null,
): Promise<SnapshotKeyRoot | WriteFailure> {
  if (!reservation) return { status: 410, code: 'reservation_changed' };
  const root = snapshotKeyRootOf(reservation);
  if (root) return root;
  await revoke(session.id, KEY_ROOT_INVALID);
  return { status: 410, code: KEY_ROOT_INVALID };
}

type ResolvedDestination = { providerConfig: StorageProviderConfig; sse: WriteSse };

/** The session's destination as configured now; a changed destination ends the session. */
async function sessionDestination(session: StorageSessionRow): Promise<ResolvedDestination | null> {
  const result = await resolveBackupWriteCommandDestination(session.configId, session.orgId);
  if (
    !result.ok
    || result.destination.provider !== 's3'
    || !httpsEndpoint(result.destination.providerConfig)
    || normalizeStorageIdentity(result.destination.provider, result.destination.providerConfig) !== session.storageIdentity
  ) {
    await revoke(session.id, 'storage_changed');
    return null;
  }
  return { providerConfig: result.destination.providerConfig, sse: sseFromPlan(result.destination.storageEncryption) };
}

async function consume(session: StorageSessionRow, objects: number, now: Date): Promise<WriteFailure | null> {
  const budget = await drizzleBrokeredReadStore.consumeBudget(session.id, { calls: 1, objects }, now);
  if (!budget) return { status: 410, code: 'session_revoked' };
  if (budget.kind === 'throttled') return { status: 429, code: 'throttled', retryAfterSeconds: budget.retryAfterSeconds };
  if (budget.kind === 'exhausted') {
    await revoke(session.id, 'budget_exhausted');
    return { status: 410, code: 'budget_exhausted' };
  }
  return null;
}

function urlTtl(session: StorageSessionRow, now: Date): number {
  return Math.min(MAX_WRITE_URL_TTL_SECONDS, Math.floor((session.deadline.getTime() - now.getTime()) / 1000));
}

async function advanceHorizon(sessionId: string, horizon: Date): Promise<void> {
  await db
    .update(backupStorageSessions)
    .set({
      urlHorizonAt: sql`GREATEST(COALESCE(${backupStorageSessions.urlHorizonAt}, ${horizon.toISOString()}::timestamptz), ${horizon.toISOString()}::timestamptz)`,
    })
    .where(eq(backupStorageSessions.id, sessionId));
}

/**
 * Until when an upload started with a URL that ANOTHER session of the same
 * reservation issued may still land: the latest expiry of those URLs plus
 * the transfer margin, when that is still in the future. A redelivered,
 * resumed or continuing session may not upload until then: the earlier
 * process could still write the same keys.
 */
async function otherWriterHorizon(session: StorageSessionRow, reservationSnapshotId: string, now: Date): Promise<Date | null> {
  const [row] = await db
    .select({ h: max(backupStorageSessions.urlHorizonAt) })
    .from(backupStorageSessions)
    .where(and(
      eq(backupStorageSessions.reservationSnapshotId, reservationSnapshotId),
      ne(backupStorageSessions.id, session.id),
    ));
  const h = row?.h ? new Date(new Date(row.h as unknown as string).getTime() + STORAGE_WRITE_TRANSFER_MARGIN_MS) : null;
  return h && h.getTime() >= now.getTime() ? h : null;
}

/**
 * When a delete through ANOTHER session of the same reservation can no longer
 * be running (its marker plus STORAGE_DELETE_SETTLE_MS), if that is still in
 * the future.
 */
async function otherWriterDeleteSettles(session: StorageSessionRow, reservationSnapshotId: string, now: Date): Promise<Date | null> {
  const [row] = await db
    .select({ d: max(backupStorageSessions.deletingSince) })
    .from(backupStorageSessions)
    .where(and(
      eq(backupStorageSessions.reservationSnapshotId, reservationSnapshotId),
      ne(backupStorageSessions.id, session.id),
    ));
  const settles = row?.d ? new Date(new Date(row.d as unknown as string).getTime() + STORAGE_DELETE_SETTLE_MS) : null;
  return settles && settles.getTime() > now.getTime() ? settles : null;
}

function previousWriterActive(horizon: Date, now: Date): WriteFailure {
  return {
    status: 409,
    code: 'previous_writer_active',
    retryAfterSeconds: Math.max(1, Math.ceil((horizon.getTime() - now.getTime()) / 1000) + 1),
  };
}

// ── Resolve (PUT / UPLOAD_PART / GET) ───────────────────────────────────────

export type WriteResolveRequest =
  | { method: 'GET'; key: string }
  | ({ method: 'PUT'; key: string; size: number } & PutDigest)
  | { method: 'UPLOAD_PART'; key: string; uploadId: string; partNumber: number; size: number; sha256?: string };

export type WriteResolvedObject = {
  key: string;
  method: 'GET' | 'PUT' | 'UPLOAD_PART';
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
  /** Whole seconds the URL has left, on the server clock when the answer is built. */
  expiresIn: number;
  uploadId?: string;
  partNumber?: number;
};

export type WriteDenied = { key: string; method: string; partNumber?: number; code: string };

export type WriteResolveResult =
  | { status: 200; body: { objects: WriteResolvedObject[]; denied: WriteDenied[] } }
  | WriteFailure;

/** Exchanges write requests for presigned URLs; every request is answered once, in order. */
export async function resolveWriteSessionObjects(
  session: StorageSessionRow,
  reservation: SnapshotIdReservation,
  requests: WriteResolveRequest[],
  deps: WriteSessionDeps = defaultWriteSessionDeps,
): Promise<WriteResolveResult> {
  const destination = await sessionDestination(session);
  if (!destination) return { status: 410, code: 'storage_changed' };
  const root = await reservationKeyRoot(session, reservation);
  if ('status' in root) return root;
  const reservedId = reservation.snapshotId;
  const control = new Set(session.controlKeys);
  // Treat an allowed base segment exactly like its root, including the
  // live/retired key-root check below. Never apply this to a write.
  const isControlGet = (key: string) => {
    if (control.has(key)) return true;
    const id = manifestSegmentSnapshotId(key);
    return id !== null && control.has(`snapshots/${id}/manifest.json`);
  };
  const writable = !session.readOnly && reservation.state === 'reserved';

  type Decision = { request: WriteResolveRequest; code: string | null };
  const decisions: Decision[] = [];
  const partRequests = requests.filter((r): r is Extract<WriteResolveRequest, { method: 'UPLOAD_PART' }> => r.method === 'UPLOAD_PART');
  const openUploads = new Set<string>();
  if (partRequests.length > 0 && writable) {
    const rows = await db
      .select({ objectKey: backupStorageSessionUploads.objectKey, uploadId: backupStorageSessionUploads.uploadId })
      .from(backupStorageSessionUploads)
      .where(and(
        eq(backupStorageSessionUploads.reservationSnapshotId, reservedId),
        eq(backupStorageSessionUploads.reservationGeneration, reservation.writeGeneration),
        eq(backupStorageSessionUploads.state, 'open'),
        inArray(backupStorageSessionUploads.uploadId, [...new Set(partRequests.map((r) => r.uploadId))]),
      ));
    for (const r of rows) openUploads.add(`${r.objectKey}\u0000${r.uploadId}`);
  }

  // Every key is authorized as a LOGICAL key; the composed physical key must
  // also fit storage's key limit (a prefix can push a valid key over it).
  const fits = (key: string) => physicalKeyFits(physicalKeyFor(root, key));
  for (const request of requests) {
    if (request.method === 'GET') {
      if (isControlGet(request.key)) decisions.push({ request, code: fits(request.key) ? null : 'key_too_long' });
      else {
        const d = authorizeWriteKey(request.key, reservedId);
        decisions.push({ request, code: d !== 'ok' ? d : fits(request.key) ? null : 'key_too_long' });
      }
      continue;
    }
    const d = authorizeWriteKey(request.key, reservedId);
    if (d !== 'ok') { decisions.push({ request, code: d }); continue; }
    if (!fits(request.key)) { decisions.push({ request, code: 'key_too_long' }); continue; }
    if (session.readOnly) { decisions.push({ request, code: 'read_only' }); continue; }
    if (!writable) { decisions.push({ request, code: 'reservation_sealed' }); continue; }
    if (!Number.isSafeInteger(request.size) || request.size < 0 || request.size > MAX_SINGLE_PUT_BYTES) {
      decisions.push({ request, code: 'invalid_size' });
      continue;
    }
    if (request.method === 'UPLOAD_PART') {
      if (!Number.isInteger(request.partNumber) || request.partNumber < 1 || request.partNumber > MAX_PARTS) {
        decisions.push({ request, code: 'invalid_part' });
        continue;
      }
      if (!openUploads.has(`${request.key}\u0000${request.uploadId}`)) {
        decisions.push({ request, code: 'unknown_upload' });
        continue;
      }
    }
    decisions.push({ request, code: null });
  }

  const granted = decisions.filter((d) => d.code === null);
  // A control key (the server-selected base manifest) lives under the base
  // snapshot's root, which must be this run's root (a dedupe chain never
  // spans roots). A base row this server cannot read, or one under another
  // root, refuses the call; a base with no row left resolves under the run's
  // own root.
  const baseRootFailure = await checkControlKeyRoots(
    session,
    root,
    granted.filter((d) => d.request.method === 'GET' && isControlGet(d.request.key)).map((d) => d.request.key),
    reservedId,
  );
  if (baseRootFailure) return baseRootFailure;
  const now = deps.now();
  const uploads = granted.some((d) => d.request.method !== 'GET');
  if (uploads) {
    const horizon = await otherWriterHorizon(session, reservedId, now);
    if (horizon) return previousWriterActive(horizon, now);
  }
  const failure = await consume(session, granted.length, now);
  if (failure) return failure;
  const ttl = urlTtl(session, now);
  if (ttl < 1) return { status: 410, code: 'session_expired' };

  const objects: WriteResolvedObject[] = [];
  const expiries: Date[] = [];
  const denied: WriteDenied[] = [];
  let horizon: Date | null = null;
  const batch = createPresignBatch(destination.providerConfig, uploads);
  try {
    for (const { request, code } of decisions) {
      if (code !== null) {
        denied.push({
          key: request.key,
          method: request.method,
          ...(request.method === 'UPLOAD_PART' ? { partNumber: request.partNumber } : {}),
          code,
        });
        continue;
      }
      const physicalKey = physicalKeyFor(root, request.key);
      if (request.method === 'GET') {
        const url = await deps.storage.presignGet(destination.providerConfig, physicalKey, ttl, batch);
        const getExpiry = new Date(now.getTime() + ttl * 1000);
        expiries.push(getExpiry);
        objects.push({ key: request.key, method: 'GET', url, headers: {}, expiresAt: rfc3339(getExpiry), expiresIn: 0 });
        continue;
      }
      const signed = request.method === 'PUT'
        ? await deps.storage.presignPut(destination.providerConfig, physicalKey, request.size, destination.sse, {
          expiresInSeconds: ttl,
          ...(request.sha256 ? { sha256: request.sha256 } : request.md5 ? { md5: request.md5 } : {}),
          ifNoneMatch: session.conditionalWrites === true,
        }, batch)
        : await deps.storage.presignPart(destination.providerConfig, physicalKey, request.uploadId, request.partNumber, request.size, ttl, request.sha256, batch);
      const expiry = new Date(now.getTime() + ttl * 1000);
      if (!horizon || expiry > horizon) horizon = expiry;
      expiries.push(expiry);
      objects.push({
        key: request.key,
        method: request.method,
        url: signed.url,
        headers: signed.headers,
        expiresAt: rfc3339(expiry),
        expiresIn: 0,
        ...(request.method === 'UPLOAD_PART' ? { uploadId: request.uploadId, partNumber: request.partNumber } : {}),
      });
    }
  } finally {
    batch.destroy();
  }
  // Recorded before the URLs leave the server: publication and resume use
  // it to know when every issued upload URL has expired.
  if (horizon) await advanceHorizon(session.id, horizon);
  // Remaining lifetime as of the answer, after every URL has been signed.
  const answeredAt = deps.now();
  objects.forEach((o, i) => { o.expiresIn = urlExpiresIn(expiries[i]!, answeredAt); });
  return { status: 200, body: { objects, denied } };
}

/** See resolveWriteSessionObjects: base control keys must resolve under the run's own root. */
async function checkControlKeyRoots(
  session: StorageSessionRow,
  root: SnapshotKeyRoot,
  controlKeys: string[],
  reservedId: string,
): Promise<WriteFailure | null> {
  const baseIds = [...new Set(controlKeys
    .map((key) => parseBackupObjectKey(key)?.snapshotId)
    .filter((id): id is string => typeof id === 'string' && id !== reservedId))];
  if (baseIds.length === 0) return null;
  // The base's live row, else its retirement row; same rule as external refs
  // (originKeyRootAllows): with neither left, a legacy run resolves as before
  // and a prefixed run is refused.
  const roots = await loadOriginKeyRootRows({
    orgId: session.orgId,
    storageIdentity: session.storageIdentity,
    originSnapshotIds: baseIds,
  });
  // The legacy missing-row fallback predates segmented manifests. Never
  // grant a new segment read without positive ownership in this org.
  const segmentBases = new Set(controlKeys.map(manifestSegmentSnapshotId));
  for (const id of baseIds) {
    if ((segmentBases.has(id) && !roots.has(id)) || !originKeyRootAllows(root, roots.get(id))) {
      console.warn('[backupStorageWriteSessions] refused a base read under another or unreadable key root', {
        sessionId: session.id,
        baseSnapshotId: id,
      });
      return { status: 409, code: 'base_key_root_invalid' };
    }
  }
  return null;
}

// ── Multipart lifecycle, list, delete, resume ───────────────────────────────
//
// These operations call storage over the network. None of them holds a
// database transaction across that call: each does its checks in one short
// phase in the agent's organization context (`run`), commits, calls storage
// with no DB context held, and records the outcome in a second short phase.
// A multipart completion is recorded as `completing` before the storage call,
// so publication of the snapshot while it is in flight leaves the snapshot
// sealing (not restorable) until the cleanup job has settled it.

/** Runs one short DB phase in the calling agent's organization context. */
export type OrgRunner = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * Locks the reservation for the rest of the phase and requires it to still be
 * writable by this session (reserved, same generation, same job).
 */
async function lockWritableReservation(session: StorageSessionRow): Promise<SnapshotIdReservation | null> {
  const reservation = await loadReservation(session.reservationSnapshotId!, { forUpdate: true });
  if (
    !reservation
    || session.readOnly
    || reservation.state !== 'reserved'
    || reservation.writeGeneration !== session.reservationGeneration
    || reservation.currentJobId !== session.jobId
  ) {
    return null;
  }
  return reservation;
}

const LOGGED_RESPONSE_HEADER_NAMES_MAX = 40;
const LOGGED_RESPONSE_HEADER_NAME_LENGTH_MAX = 64;

/**
 * What the store answered, as far as it is safe to log: the HTTP status and
 * the response header NAMES. The SDK attaches the raw response to its errors
 * as `$response` (deserialization failures included, where the message alone
 * says nothing about what the store sent). Header values can carry request
 * ids, tokens or signatures and are never read. Names come from a
 * tenant-chosen endpoint, so their count and length are bounded.
 */
function storageResponseFacts(err: unknown): { statusCode?: number; responseHeaderNames?: string[] } {
  const response = err && typeof err === 'object' ? (err as { $response?: unknown }).$response : undefined;
  if (!response || typeof response !== 'object') return {};
  const { statusCode, headers } = response as { statusCode?: unknown; headers?: unknown };
  const facts: { statusCode?: number; responseHeaderNames?: string[] } = {};
  if (typeof statusCode === 'number') facts.statusCode = statusCode;
  if (headers && typeof headers === 'object') {
    facts.responseHeaderNames = Object.keys(headers)
      .map((name) => name.slice(0, LOGGED_RESPONSE_HEADER_NAME_LENGTH_MAX))
      .sort()
      .slice(0, LOGGED_RESPONSE_HEADER_NAMES_MAX);
  }
  return facts;
}

export function logStorageFailure(what: string, sessionId: string, err: unknown): void {
  console.warn(`[backupStorageWriteSessions] ${what}`, {
    sessionId,
    error: err instanceof Error ? err.message : String(err),
    ...storageResponseFacts(err),
  });
}

export async function createWriteSessionMultipart(
  session: StorageSessionRow,
  key: string,
  run: OrgRunner,
  deps: WriteSessionDeps = defaultWriteSessionDeps,
  checksumAlgorithm?: 'SHA256',
): Promise<{ status: 200; body: { uploadId: string; appliedEncryption: AppliedEncryption | null } } | WriteFailure> {
  const keyDecision = authorizeWriteKey(key, session.reservationSnapshotId ?? '');
  if (keyDecision !== 'ok') return { status: 403, code: keyDecision };
  if (session.readOnly) return { status: 403, code: 'read_only' };

  const prepared = await run(async (): Promise<WriteFailure | { destination: ResolvedDestination; rowId: string; physicalKey: string }> => {
    const destination = await sessionDestination(session);
    if (!destination) return { status: 410, code: 'storage_changed' };
    const failure = await consume(session, 0, deps.now());
    if (failure) return failure;
    const reservation = await lockWritableReservation(session);
    if (!reservation) return { status: 409, code: 'reservation_sealed' };
    const root = await reservationKeyRoot(session, reservation);
    if ('status' in root) return root;
    const physicalKey = physicalKeyFor(root, key);
    if (!physicalKeyFits(physicalKey)) return { status: 400, code: 'key_too_long' };
    const now = deps.now();
    const horizon = await otherWriterHorizon(session, reservation.snapshotId, now);
    if (horizon) return previousWriterActive(horizon, now);
    // The row exists BEFORE the upload does, so a crash after the storage
    // call still leaves the cleanup job something to find (it also lists the
    // prefix's multipart uploads directly once the snapshot is finished).
    const [row] = await db
      .insert(backupStorageSessionUploads)
      .values({
        orgId: session.orgId,
        deviceId: session.deviceId,
        sessionId: session.id,
        reservationSnapshotId: reservation.snapshotId,
        reservationGeneration: reservation.writeGeneration,
        // The LOGICAL key: the row is matched against the helper's keys.
        objectKey: key,
        state: 'creating',
      })
      .returning({ id: backupStorageSessionUploads.id });
    return { destination, rowId: row!.id, physicalKey };
  });
  if ('status' in prepared) return prepared;

  let uploadId: string;
  let confirmed: ConfirmedSse;
  try {
    ({ uploadId, encryption: confirmed } = await deps.storage.createMultipart(prepared.destination.providerConfig, prepared.physicalKey, prepared.destination.sse, checksumAlgorithm));
  } catch (err) {
    logStorageFailure('multipart create failed', session.id, err);
    await run(() => db.update(backupStorageSessionUploads).set({ state: 'aborted', updatedAt: new Date() })
      .where(and(eq(backupStorageSessionUploads.id, prepared.rowId), eq(backupStorageSessionUploads.state, 'creating'))));
    return { status: 502, code: 'storage_error' };
  }
  const opened = await run(() => db.update(backupStorageSessionUploads)
    .set({ uploadId, state: 'open', updatedAt: new Date() })
    .where(and(eq(backupStorageSessionUploads.id, prepared.rowId), eq(backupStorageSessionUploads.state, 'creating')))
    .returning({ id: backupStorageSessionUploads.id }));
  if (opened.length === 0) {
    // The cleanup job settled the row meanwhile: the upload must not stay open.
    await deps.storage.abortMultipart(prepared.destination.providerConfig, prepared.physicalKey, uploadId).catch((err) =>
      logStorageFailure('abort of an unrecorded multipart upload failed; cleanup will retry', session.id, err));
    return { status: 409, code: 'reservation_sealed' };
  }
  // The encryption storage confirmed for the upload, so the helper can refuse
  // to send parts to an upload that does not carry the encryption it expects.
  return { status: 200, body: { uploadId, appliedEncryption: appliedEncryptionOf(prepared.destination.sse, confirmed) } };
}

/** Node decodes loose base64, including URL-safe text. Require the canonical padded form. */
export function isStorageDigest(value: unknown, bytes: 16 | 32): value is string {
  if (typeof value !== 'string' || value.length !== (bytes === 16 ? 24 : 44)) return false;
  const raw = Buffer.from(value, 'base64');
  return raw.length === bytes && raw.toString('base64') === value;
}

export function validateCompletedParts(parts: unknown): CompletedPart[] | null {
  if (!Array.isArray(parts) || parts.length < 1 || parts.length > MAX_PARTS) return null;
  const seen = new Set<number>();
  const out: CompletedPart[] = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') return null;
    const { partNumber, etag, sha256, md5 } = p as Record<string, unknown>;
    if (md5 !== undefined || (sha256 !== undefined && !isStorageDigest(sha256, 32))) return null;
    if (!Number.isInteger(partNumber) || (partNumber as number) < 1 || (partNumber as number) > MAX_PARTS) return null;
    if (typeof etag !== 'string' || etag.length < 1 || etag.length > 256) return null;
    if (seen.has(partNumber as number)) return null;
    seen.add(partNumber as number);
    // S3 additional checksums require every part, numbered consecutively from one.
    if ((sha256 !== undefined) !== (parts[0].sha256 !== undefined)) return null;
    if (sha256 !== undefined && (partNumber as number) > parts.length) return null;
    out.push({ partNumber: partNumber as number, etag, ...(sha256 ? { sha256 } : {}) });
  }
  return out;
}

export async function completeWriteSessionMultipart(
  session: StorageSessionRow,
  key: string,
  uploadId: string,
  parts: CompletedPart[],
  run: OrgRunner,
  deps: WriteSessionDeps = defaultWriteSessionDeps,
): Promise<{ status: 200; body: Record<string, never> } | WriteFailure> {
  const keyDecision = authorizeWriteKey(key, session.reservationSnapshotId ?? '');
  if (keyDecision !== 'ok') return { status: 403, code: keyDecision };
  if (session.readOnly) return { status: 403, code: 'read_only' };

  // Phase 1, serialized with publication on the reservation row: only a
  // still-writable reservation may start a completion, and the completion is
  // recorded before storage is called.
  const prepared = await run(async (): Promise<WriteFailure | { destination: ResolvedDestination; rowId: string; physicalKey: string }> => {
    const destination = await sessionDestination(session);
    if (!destination) return { status: 410, code: 'storage_changed' };
    const failure = await consume(session, 0, deps.now());
    if (failure) return failure;
    const reservation = await lockWritableReservation(session);
    if (!reservation) return { status: 409, code: 'reservation_sealed' };
    const root = await reservationKeyRoot(session, reservation);
    if ('status' in root) return root;
    const [upload] = await db
      .update(backupStorageSessionUploads)
      .set({ state: 'completing', updatedAt: new Date() })
      .where(and(
        eq(backupStorageSessionUploads.objectKey, key),
        eq(backupStorageSessionUploads.uploadId, uploadId),
        eq(backupStorageSessionUploads.reservationSnapshotId, reservation.snapshotId),
        eq(backupStorageSessionUploads.reservationGeneration, reservation.writeGeneration),
        eq(backupStorageSessionUploads.state, 'open'),
      ))
      .returning({ id: backupStorageSessionUploads.id });
    if (!upload) return { status: 403, code: 'unknown_upload' };
    return { destination, rowId: upload.id, physicalKey: physicalKeyFor(root, key) };
  });
  if ('status' in prepared) return prepared;

  let outcome: { status: 200; body: Record<string, never> } | WriteFailure = { status: 200, body: {} };
  try {
    await deps.storage.completeMultipart(prepared.destination.providerConfig, prepared.physicalKey, uploadId, parts, {
      ifNoneMatch: session.conditionalWrites === true,
    });
  } catch (err) {
    if (err instanceof ObjectExistsError) outcome = { status: 412, code: 'object_exists' };
    else {
      logStorageFailure('multipart complete failed', session.id, err);
      outcome = { status: 502, code: 'storage_error' };
    }
  }
  await run(() => db.update(backupStorageSessionUploads)
    .set({ state: outcome.status === 200 ? 'completed' : 'open', updatedAt: new Date() })
    .where(and(eq(backupStorageSessionUploads.id, prepared.rowId), eq(backupStorageSessionUploads.state, 'completing'))));
  return outcome;
}

export async function abortWriteSessionMultipart(
  session: StorageSessionRow,
  key: string,
  uploadId: string,
  run: OrgRunner,
  deps: WriteSessionDeps = defaultWriteSessionDeps,
): Promise<{ status: 200; body: Record<string, never> } | WriteFailure> {
  const keyDecision = authorizeWriteKey(key, session.reservationSnapshotId ?? '');
  if (keyDecision !== 'ok') return { status: 403, code: keyDecision };
  const prepared = await run(async (): Promise<WriteFailure | { destination: ResolvedDestination; rowId: string; physicalKey: string }> => {
    const destination = await sessionDestination(session);
    if (!destination) return { status: 410, code: 'storage_changed' };
    const failure = await consume(session, 0, deps.now());
    if (failure) return failure;
    const root = await reservationKeyRoot(session, await loadReservation(session.reservationSnapshotId!));
    if ('status' in root) return root;
    const [upload] = await db
      .select({ id: backupStorageSessionUploads.id })
      .from(backupStorageSessionUploads)
      .where(and(
        eq(backupStorageSessionUploads.objectKey, key),
        eq(backupStorageSessionUploads.uploadId, uploadId),
        eq(backupStorageSessionUploads.reservationSnapshotId, session.reservationSnapshotId!),
        inArray(backupStorageSessionUploads.state, ['creating', 'open']),
      ))
      .limit(1);
    if (!upload) return { status: 403, code: 'unknown_upload' };
    return { destination, rowId: upload.id, physicalKey: physicalKeyFor(root, key) };
  });
  if ('status' in prepared) return prepared;
  try {
    await deps.storage.abortMultipart(prepared.destination.providerConfig, prepared.physicalKey, uploadId);
  } catch (err) {
    logStorageFailure('multipart abort failed; cleanup will retry', session.id, err);
    return { status: 502, code: 'storage_error' };
  }
  await run(() => db.update(backupStorageSessionUploads).set({ state: 'aborted', updatedAt: new Date() })
    .where(and(eq(backupStorageSessionUploads.id, prepared.rowId), inArray(backupStorageSessionUploads.state, ['creating', 'open']))));
  return { status: 200, body: {} };
}

// Acquire a session slot first, so even a stalled session can occupy only
// one eighth of this process. Across replicas the shared call budget also
// bounds sustained traffic to ten batches per second per session.
const headSlots = new Semaphore(200);
const headOrganizations = new Map<string, { slots: Semaphore; users: number }>();
type HeadSession = {
  slots: Semaphore;
  bucket: HeadBucket;
  users: number;
  expiry?: NodeJS.Timeout;
  cached?: { config: StorageProviderConfig; allowPrivate: boolean; read: HeadReader };
  retired: HeadReader[];
  closed: boolean;
};
const headSessions = new Map<string, HeadSession>();

function closeHeadSession(id: string) {
  const entry = headSessions.get(id);
  if (!entry) return;
  entry.closed = true;
  if (entry.users) return;
  clearTimeout(entry.expiry);
  headSessions.delete(id);
  entry.cached?.read.destroy?.();
}

function acquireHeadSession(id: string) {
  let entry = headSessions.get(id);
  if (!entry) {
    entry = {
      slots: new Semaphore(STORAGE_HEAD_CONCURRENCY), bucket: new HeadBucket(performance.now()),
      users: 0, retired: [], closed: false,
    };
    headSessions.set(id, entry);
  }
  clearTimeout(entry.expiry);
  entry.users++;
  return entry;
}

function sessionReader(entry: HeadSession, config: StorageProviderConfig, factory: (cfg: StorageProviderConfig) => HeadReader) {
  const allowPrivate = selfHostAllowsPrivateNetwork();
  const old = entry.cached;
  if (old && old.allowPrivate === allowPrivate && isDeepStrictEqual(old.config, config)) return old.read;
  const read = factory(config);
  // A concurrent batch can still be using the previous credentials.
  if (old) entry.retired.push(old.read);
  entry.cached = { config: { ...config }, allowPrivate, read };
  return read;
}

type HeadDenial = {
  key: string;
  code: Exclude<WriteKeyDecision, 'ok'> | 'key_too_long' | 'not_found' | 'forbidden' | 'timeout';
};

/** Metadata reads are confined to this reservation, even when the session has base control keys. */
export async function headWriteSessionObjects(
  session: StorageSessionRow,
  reservation: SnapshotIdReservation,
  keys: string[],
  run: OrgRunner,
  reader: (cfg: StorageProviderConfig) => HeadReader = createHeadReader,
  signal?: AbortSignal,
): Promise<{ status: 200; body: {
  objects: Array<HeadMetadata & { key: string }>;
  denied: HeadDenial[];
} } | WriteFailure> {
  const denied: HeadDenial[] = [];
  const granted: Array<{ key: string; physical: string }> = [];
  const entry = acquireHeadSession(session.id);
  const org = headOrganizations.get(session.orgId) ?? { slots: new Semaphore(60), users: 0 };
  headOrganizations.set(session.orgId, org);
  org.users++;
  let unsent = 0;
  const objects: Array<HeadMetadata & { key: string }> = [];
  let prepared: ResolvedDestination | WriteFailure | undefined;
  try {
    prepared = await run(async (): Promise<ResolvedDestination | WriteFailure> => {
      const destination = await sessionDestination(session);
      if (!destination) return { status: 410, code: 'storage_changed' };
      const root = await reservationKeyRoot(session, reservation);
      if ('status' in root) return root;
      for (const key of keys) {
        const code = authorizeWriteKey(key, reservation.snapshotId);
        if (code !== 'ok') {
          denied.push({ key, code });
          continue;
        }
        const physical = physicalKeyFor(root, key);
        if (!physicalKeyFits(physical)) denied.push({ key, code: 'key_too_long' });
        else granted.push({ key, physical });
      }
      if (!entry.bucket.take(granted.length, performance.now())) {
        return { status: 429, code: 'throttled', retryAfterSeconds: 1, retryAfterMs: entry.bucket.retryAfterMs(granted.length) };
      }
      unsent = granted.length;
      // A metadata check spends one control call, but issues no URLs.
      return await consume(session, 0, new Date()) ?? destination;
    });
    if ('status' in prepared) {
      if (prepared.status === 410) closeHeadSession(session.id);
      return prepared;
    }
    const head = sessionReader(entry, prepared.providerConfig, reader);
    // Limit concurrent provider calls per batch, with no org transaction held.
    const results: Array<HeadMetadata | HeadDenial['code']> = [];
    let next = 0;
    let stopped = false;
    const worker = async () => {
      while (!stopped && !signal?.aborted && next < granted.length) {
        const index = next++;
        await entry.slots.run(() => org.slots.run(() => headSlots.run(async () => {
          if (stopped || signal?.aborted) return;
          const timeout = new AbortController();
          const timer = setTimeout(() => timeout.abort(), 5000);
          try {
            const abort = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
            unsent--;
            const metadata = await head(granted[index]!.physical, abort);
            results[index] = abort.aborted ? 'timeout' : metadata ?? 'not_found';
          } catch (err) {
            if (timeout.signal.aborted) results[index] = 'timeout';
            else if (isHeadForbidden(err)) results[index] = 'forbidden';
            else {
              stopped = true;
              throw err;
            }
          } finally {
            clearTimeout(timer);
          }
        })));
      }
    };
    // Drain active workers before releasing the reservation for unsent keys.
    const workers = Array.from({ length: Math.min(STORAGE_HEAD_CONCURRENCY, granted.length) }, worker);
    const failure = (await Promise.allSettled(workers)).find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    signal?.throwIfAborted();
    results.forEach((metadata, index) => {
      const { key } = granted[index]!;
      if (typeof metadata === 'string') denied.push({ key, code: metadata });
      else objects.push({ key, ...metadata });
    });
  } catch (err) {
    if (!prepared) throw err;
    if (!signal?.aborted) logStorageFailure('object head failed', session.id, err);
    return { status: 502, code: 'storage_error' };
  } finally {
    if (--org.users === 0) headOrganizations.delete(session.orgId);
    entry.bucket.refund(unsent);
    if (--entry.users === 0) {
      for (const read of entry.retired.splice(0)) read.destroy?.();
      if (entry.closed) closeHeadSession(session.id);
      else entry.expiry = setTimeout(() => closeHeadSession(session.id), HEAD_REFILL_MS).unref();
    }
  }
  return { status: 200, body: { objects, denied } };
}

export async function listWriteSessionPrefix(
  session: StorageSessionRow,
  prefix: string,
  continuationToken: string | null,
  run: OrgRunner,
  deps: WriteSessionDeps = defaultWriteSessionDeps,
): Promise<{ status: 200; body: { keys: string[]; nextToken: string | null } } | WriteFailure> {
  if (!isAllowedWriteListPrefix(prefix, session.reservationSnapshotId ?? '')) return { status: 403, code: 'outside_reservation' };
  const prepared = await run(async (): Promise<WriteFailure | { destination: ResolvedDestination; root: SnapshotKeyRoot }> => {
    const destination = await sessionDestination(session);
    if (!destination) return { status: 410, code: 'storage_changed' };
    const failure = await consume(session, 0, deps.now());
    if (failure) return failure;
    const root = await reservationKeyRoot(session, await loadReservation(session.reservationSnapshotId!));
    if ('status' in root) return root;
    return { destination, root };
  });
  if ('status' in prepared) return prepared;
  const out = await deps.storage.listKeys(prepared.destination.providerConfig, physicalKeyFor(prepared.root, prefix), {
    maxKeys: STORAGE_WRITE_LIST_MAX_KEYS,
    continuationToken,
  });
  // The helper only ever sees logical keys. A listed key that does not map
  // back under the root cannot be one of this snapshot's objects: dropped.
  const keys: string[] = [];
  let dropped = 0;
  for (const physical of out.keys) {
    const logical = logicalKeyFrom(prepared.root, physical);
    if (logical === null) dropped++;
    else keys.push(logical);
  }
  if (dropped > 0) {
    console.warn('[backupStorageWriteSessions] dropped listed keys outside the snapshot key root', { sessionId: session.id, dropped });
  }
  return { status: 200, body: { keys, nextToken: out.nextToken } };
}

/** A delete marker older than this was left by a call that never finished. */
export { STORAGE_DELETE_SETTLE_MS };

/**
 * Deletes keys under the reserved prefix, in three steps: a short phase
 * decides which keys may go and records the delete as in flight on the
 * session (`deleting_since`), the storage delete runs with no transaction
 * held, and a second short phase clears the marker. A snapshot published
 * while a delete is in flight stays sealing until the marker is cleared (by
 * this call, or by the cleanup job for a call that never finished). After
 * sealing, only the helper's upload lease may go.
 */
export async function deleteWriteSessionKeys(
  session: StorageSessionRow,
  keys: string[],
  run: OrgRunner,
  deps: WriteSessionDeps = defaultWriteSessionDeps,
): Promise<{ status: 200; body: { deleted: string[]; denied: Array<{ key: string; code: string }>; failed: Array<{ key: string; code: string }> } } | WriteFailure> {
  if (session.readOnly) return { status: 403, code: 'read_only' };
  const prepared = await run(async (): Promise<WriteFailure | { destination: ResolvedDestination; root: SnapshotKeyRoot; allowed: string[]; denied: Array<{ key: string; code: string }> }> => {
    const destination = await sessionDestination(session);
    if (!destination) return { status: 410, code: 'storage_changed' };
    const failure = await consume(session, 0, deps.now());
    if (failure) return failure;
    const reservation = await loadReservation(session.reservationSnapshotId!, { forUpdate: true });
    const root = await reservationKeyRoot(session, reservation);
    if ('status' in root) return root;
    const unique = [...new Set(keys)];
    const completing = new Set(
      (await db
        .select({ objectKey: backupStorageSessionUploads.objectKey })
        .from(backupStorageSessionUploads)
        .where(and(
          eq(backupStorageSessionUploads.reservationSnapshotId, reservation!.snapshotId),
          eq(backupStorageSessionUploads.state, 'completing'),
        ))).map((r) => r.objectKey),
    );
    const allowed: string[] = [];
    const denied: Array<{ key: string; code: string }> = [];
    for (const key of unique) {
      const decision = writeDeleteDecision(key, reservation!.snapshotId, reservation!.state, completing);
      if (decision === 'ok') allowed.push(key);
      else denied.push({ key, code: decision });
    }
    if (allowed.length > 0) {
      await db.update(backupStorageSessions)
        .set({ deletingSince: deps.now() })
        .where(eq(backupStorageSessions.id, session.id));
    }
    return { destination, root, allowed, denied };
  });
  if ('status' in prepared) return prepared;
  if (prepared.allowed.length === 0) return { status: 200, body: { deleted: [], denied: prepared.denied, failed: [] } };

  // Storage deletes physical keys; the helper is answered in logical keys.
  const logicalOf = new Map(prepared.allowed.map((key) => [physicalKeyFor(prepared.root, key), key]));
  // A key storage answers with that this call did not ask for is never
  // passed on (it could be a physical key under the root): dropped and logged.
  let unmapped = 0;
  const toLogical = (physical: string): string[] => {
    const logical = logicalOf.get(physical);
    if (logical === undefined) { unmapped++; return []; }
    return [logical];
  };
  let result: { deleted: string[]; failed: Array<{ key: string; code: string }> };
  try {
    const out = await deps.storage.deleteKeys(prepared.destination.providerConfig, [...logicalOf.keys()]);
    result = {
      deleted: out.deleted.flatMap(toLogical),
      failed: out.failed.flatMap((f) => toLogical(f.key).map((key) => ({ ...f, key }))),
    };
    if (unmapped > 0) {
      console.warn('[backupStorageWriteSessions] dropped delete results for keys that were not requested', { sessionId: session.id, unmapped });
    }
  } catch (err) {
    logStorageFailure('delete failed', session.id, err);
    result = { deleted: [], failed: prepared.allowed.map((key) => ({ key, code: 'storage_error' })) };
  } finally {
    await run(() => db.update(backupStorageSessions)
      .set({ deletingSince: null })
      .where(eq(backupStorageSessions.id, session.id)));
  }
  return { status: 200, body: { deleted: result.deleted, denied: prepared.denied, failed: result.failed } };
}

// ── Resume ──────────────────────────────────────────────────────────────────

export type ResumeResult =
  | { status: 200; body: { snapshotId: string; mode: 'write' | 'read_only_completion'; takeover: boolean } }
  | { status: 400; code: 'invalid_snapshot_id' }
  | { status: 409; code: 'not_resumable' | 'previous_writer_active' }
  | WriteFailure;

type ResumePhase =
  | ResumeResult
  | { abort: Array<{ id: string; objectKey: string; uploadId: string | null }>; destination: ResolvedDestination; root: SnapshotKeyRoot };

/** How long a helper is asked to wait before retrying a resume that must wait. */
const RESUME_WAIT_SECONDS = 60;

export type ResumeTargetView = Pick<SnapshotIdReservation,
  | 'source' | 'orgId' | 'deviceId' | 'configId' | 'storageIdentity' | 'state' | 'currentJobId'
  | 'publishedSnapshotDbId' | 'uploadsSweptAt' | 'createdAt'>;
export type ResumeSessionView = { orgId: string; deviceId: string; configId: string; storageIdentity: string; jobId: string };
/** A backup job as a resume sees it: whether it is still live, and the base it was dispatched with. */
export type ResumeJobView = { status: string; baseSnapshotId: string | null };

export type ResumeDecision =
  | { kind: 'read_only' }
  | { kind: 'write'; takeover: boolean }
  /** `too_old`: nothing but its age keeps the id from being continued. */
  | { kind: 'refuse'; reason?: 'too_old' }
  | { kind: 'wait'; retryAfterSeconds: number };

function dispatchedBase(job: ResumeJobView): string | null {
  return job.baseSnapshotId && job.baseSnapshotId.length > 0 ? job.baseSnapshotId : null;
}

/**
 * Whether a write session may continue the snapshot id its helper's journal
 * names (the target), given the job currently recorded on that id (prior)
 * and the session's own job. Pure; resumePhase supplies locked rows.
 *
 * Every mode requires a server-issued id of the same organization, device,
 * backup configuration and storage destination, and the same dispatched base
 * (the server's base pin) on both jobs; a job that is gone cannot be checked
 * and refuses.
 *   - sealing / published by this same job: read-only completion. Another
 *     job's finished snapshot is refused: completing it would report that
 *     backup as this job's and save none of the files changed since. The
 *     helper then starts fresh under the id issued to this job.
 *   - reserved to this same job: continue writing.
 *   - reserved to, or abandoned after the end of, an EARLIER job: taken over
 *     when that job has ended, no snapshot row exists for the id, and the id
 *     was issued less than SNAPSHOT_TAKEOVER_MAX_AGE_MS ago. An abandoned id
 *     also waits until the cleanup job has swept its unfinished multipart
 *     uploads (it would otherwise abort the new writer's). An id abandoned by
 *     a resume onto another id has no job and is never taken over.
 */
export function decideResumeTarget(
  target: ResumeTargetView | null,
  session: ResumeSessionView,
  prior: ResumeJobView | null,
  own: ResumeJobView | null,
  now: Date,
): ResumeDecision {
  if (
    !target
    // Only an id the server issued is ever written through a session.
    || target.source !== 'server_minted'
    || target.orgId !== session.orgId
    || target.deviceId !== session.deviceId
    || target.storageIdentity === null
    || target.storageIdentity !== session.storageIdentity
    || target.configId === null
    || target.configId !== session.configId
    || target.currentJobId === null
    || !prior
    || !own
    || dispatchedBase(prior) !== dispatchedBase(own)
  ) {
    return { kind: 'refuse' };
  }
  const sameJob = target.currentJobId === session.jobId;
  if (target.state === 'published' || target.state === 'sealing') return { kind: sameJob ? 'read_only' : 'refuse' };
  if (target.state === 'reserved' && sameJob) return { kind: 'write', takeover: false };
  if (target.state !== 'reserved' && target.state !== 'abandoned') return { kind: 'refuse' };
  if (sameJob || target.publishedSnapshotDbId !== null) return { kind: 'refuse' };
  if (now.getTime() - target.createdAt.getTime() > SNAPSHOT_TAKEOVER_MAX_AGE_MS) return { kind: 'refuse', reason: 'too_old' };
  if (LIVE_JOB_STATUSES.includes(prior.status)) return { kind: 'wait', retryAfterSeconds: RESUME_WAIT_SECONDS };
  if (target.state === 'abandoned' && target.uploadsSweptAt === null) {
    return { kind: 'wait', retryAfterSeconds: RESUME_WAIT_SECONDS };
  }
  return { kind: 'write', takeover: true };
}

async function loadResumeJobs(ids: string[]): Promise<Map<string, ResumeJobView>> {
  const rows = await db
    .select({ id: backupJobs.id, status: backupJobs.status, baseSnapshotId: backupJobs.baseSnapshotId })
    .from(backupJobs)
    .where(inArray(backupJobs.id, [...new Set(ids)]));
  return new Map(rows.map((r) => [r.id, { status: r.status, baseSnapshotId: r.baseSnapshotId }]));
}

/**
 * One short phase of a resume, under the session row lock and then the
 * target reservation row lock (two resumes of one id serialize there). Either
 * decides, or returns the earlier uploads that must be aborted before
 * ownership may move.
 */
async function resumePhase(
  session: StorageSessionRow,
  journalSnapshotId: string,
  now: Date,
  firstPass: boolean,
): Promise<ResumePhase> {
  if (firstPass) {
    const failure = await consume(session, 0, now);
    if (failure) return failure;
  }
  const [fresh] = await db
    .select({ resumedAt: backupStorageSessions.resumedAt, urlHorizonAt: backupStorageSessions.urlHorizonAt })
    .from(backupStorageSessions)
    .where(eq(backupStorageSessions.id, session.id))
    .for('update');
  if (!fresh || fresh.resumedAt || fresh.urlHorizonAt) return { status: 409, code: 'not_resumable' };
  const [anyUpload] = await db
    .select({ id: backupStorageSessionUploads.id })
    .from(backupStorageSessionUploads)
    .where(eq(backupStorageSessionUploads.sessionId, session.id))
    .limit(1);
  if (anyUpload) return { status: 409, code: 'not_resumable' };

  const target = await loadReservation(journalSnapshotId, { forUpdate: true });
  const jobs = await loadResumeJobs([session.jobId!, ...(target?.currentJobId ? [target.currentJobId] : [])]);
  const decision = decideResumeTarget(
    target,
    {
      orgId: session.orgId,
      deviceId: session.deviceId,
      configId: session.configId,
      storageIdentity: session.storageIdentity,
      jobId: session.jobId!,
    },
    target?.currentJobId ? jobs.get(target.currentJobId) ?? null : null,
    jobs.get(session.jobId!) ?? null,
    now,
  );
  if (decision.kind === 'refuse') {
    // The helper only learns that it must start fresh. The job says why.
    if (decision.reason === 'too_old' && snapshotKeyRootOf(target!)) {
      await db.update(backupJobs).set({ seedResult: markStartedOver(), updatedAt: now })
        // A part of a large first backup begins only that part again.
        .where(and(eq(backupJobs.id, session.jobId!), isNull(backupJobs.seedOrdinal)));
    }
    return { status: 409, code: 'not_resumable' };
  }
  if (decision.kind === 'wait') {
    return { status: 409, code: 'previous_writer_active', retryAfterSeconds: decision.retryAfterSeconds };
  }
  const reservation = target!;
  // The resumed id keeps the key root it was reserved with (it may differ from
  // the one this session's own id got): a root this server cannot read is
  // not resumable, and the helper starts fresh under the issued id.
  const targetRoot = snapshotKeyRootOf(reservation);
  if (!targetRoot) {
    console.warn('[backupStorageWriteSessions] refused a resume: the journaled id records an unreadable key root', {
      sessionId: session.id,
      snapshotId: reservation.snapshotId,
    });
    return { status: 409, code: 'not_resumable' };
  }

  const issuedId = session.reservationSnapshotId!;
  const abandonIssued = async () => {
    await db
      .update(backupSnapshotIdReservations)
      // No job: an id given up for another one is never adoptable later.
      .set({ state: 'abandoned', currentJobId: null, updatedAt: now })
      .where(and(
        eq(backupSnapshotIdReservations.snapshotId, issuedId),
        eq(backupSnapshotIdReservations.state, 'reserved'),
        eq(backupSnapshotIdReservations.currentJobId, session.jobId!),
      ));
  };

  if (decision.kind === 'read_only') {
    await db.update(backupStorageSessions).set({
      reservationSnapshotId: reservation.snapshotId,
      reservationGeneration: reservation.writeGeneration,
      readOnly: true,
      resumedAt: now,
    }).where(eq(backupStorageSessions.id, session.id));
    await abandonIssued();
    await db.update(backupJobs).set({ snapshotId: reservation.snapshotId, updatedAt: now }).where(eq(backupJobs.id, session.jobId!));
    return { status: 200, body: { snapshotId: reservation.snapshotId, mode: 'read_only_completion', takeover: false } };
  }

  // Revoke every other session of that reservation FIRST (the UPDATE waits
  // for any call still holding one of their rows), THEN read the latest URL
  // expiry they issued: a URL issued by a call that committed meanwhile is
  // therefore always seen.
  const superseded = await db.update(backupStorageSessions)
    .set({ revokedAt: now, revokedReason: 'superseded_by_resume' })
    .where(and(
      eq(backupStorageSessions.reservationSnapshotId, reservation.snapshotId),
      ne(backupStorageSessions.id, session.id),
      isNull(backupStorageSessions.revokedAt),
    )).returning({ id: backupStorageSessions.id });
  for (const row of superseded) closeHeadSession(row.id);
  const horizon = await otherWriterHorizon(session, reservation.snapshotId, now);
  if (horizon) return previousWriterActive(horizon, now);
  // A delete through another session may still be running against storage
  // (and could remove a key this session writes again) until its marker is
  // cleared, or until it is older than the time such a call can take.
  const deleting = await otherWriterDeleteSettles(session, reservation.snapshotId, now);
  if (deleting) return previousWriterActive(deleting, now);
  const open = await db
    .select({ id: backupStorageSessionUploads.id, objectKey: backupStorageSessionUploads.objectKey, uploadId: backupStorageSessionUploads.uploadId })
    .from(backupStorageSessionUploads)
    .where(and(
      eq(backupStorageSessionUploads.reservationSnapshotId, reservation.snapshotId),
      inArray(backupStorageSessionUploads.state, ['creating', 'open', 'completing']),
    ));
  if (open.length > 0) {
    const destination = await sessionDestination(session);
    if (!destination) return { status: 410, code: 'storage_changed' };
    return { abort: open, destination, root: targetRoot };
  }

  // Ownership moves: a new write generation for this job. A taken-over
  // abandoned id is reserved again, and its prefix is swept again once it is
  // finished.
  const nextGeneration = reservation.writeGeneration + 1;
  await db.update(backupSnapshotIdReservations)
    .set({
      writeGeneration: nextGeneration,
      currentJobId: session.jobId!,
      state: 'reserved',
      uploadsSweptAt: null,
      updatedAt: now,
    })
    .where(eq(backupSnapshotIdReservations.snapshotId, reservation.snapshotId));
  await db.update(backupStorageSessions).set({
    reservationSnapshotId: reservation.snapshotId,
    reservationGeneration: nextGeneration,
    resumedAt: now,
  }).where(eq(backupStorageSessions.id, session.id));
  await abandonIssued();
  await db.update(backupJobs).set({ snapshotId: reservation.snapshotId, updatedAt: now }).where(eq(backupJobs.id, session.jobId!));
  return { status: 200, body: { snapshotId: reservation.snapshotId, mode: 'write', takeover: decision.takeover } };
}

/**
 * Lets a helper continue a snapshot id named by its local journal instead of
 * the id this session was issued. Allowed once per session, before the
 * session has issued any upload URL or multipart upload, and only for a
 * server-issued id of the SAME organization, device, backup configuration,
 * storage destination and dispatched base (decideResumeTarget):
 *   - published (or sealing): the session becomes read-only on that prefix,
 *     so the helper can read the published manifest and report it;
 *   - reserved to this job, or left unfinished by an earlier job of the same
 *     device (reserved, or abandoned by the cleanup job after that job ended,
 *     issued less than SNAPSHOT_TAKEOVER_MAX_AGE_MS ago): only once the
 *     previous writer is fenced — its job has ended, every other session of
 *     that reservation is revoked, every upload URL issued for it has expired
 *     and the transfer margin has passed, and its open multipart uploads are
 *     aborted (here, with no DB context held; if an abort fails the call is
 *     refused and may be retried). The reservation's write generation then
 *     moves to this session's job, which becomes the only job whose result
 *     may publish the id (`takeover: true` in the answer when the id was an
 *     earlier job's).
 * The id this session was issued is abandoned when the resume succeeds.
 *
 * Every later storage call of the session uses the RESUMED id's recorded key
 * root (#7081), not the root its own id was issued with nor the destination's
 * current prefix. An unfinished backup begun before a prefix edit may
 * therefore finish under its original root; only a newly reserved id takes
 * the new one.
 * `previous_writer_active` (with Retry-After) means the id may become
 * continuable shortly; every other refusal is `not_resumable` and the helper
 * starts fresh under the issued id.
 */
export async function resumeWriteSession(
  session: StorageSessionRow,
  journalSnapshotId: unknown,
  run: OrgRunner,
  deps: WriteSessionDeps = defaultWriteSessionDeps,
): Promise<ResumeResult> {
  if (typeof journalSnapshotId !== 'string'
    || parseBackupObjectKey(`snapshots/${journalSnapshotId}/manifest.json`)?.snapshotId !== journalSnapshotId) {
    return { status: 400, code: 'invalid_snapshot_id' };
  }
  if (journalSnapshotId === session.reservationSnapshotId) {
    return { status: 200, body: { snapshotId: journalSnapshotId, mode: session.readOnly ? 'read_only_completion' : 'write', takeover: false } };
  }
  if (session.resumedAt || session.readOnly || session.urlHorizonAt) return { status: 409, code: 'not_resumable' };

  const now = deps.now();
  let phase = await run(() => resumePhase(session, journalSnapshotId, now, true));
  if (!('abort' in phase)) return phase;
  for (const u of phase.abort) {
    if (u.uploadId) {
      try {
        await deps.storage.abortMultipart(phase.destination.providerConfig, physicalKeyFor(phase.root, u.objectKey), u.uploadId);
      } catch (err) {
        logStorageFailure('abort of an earlier writer\'s upload failed; resume refused for now', session.id, err);
        return { status: 409, code: 'previous_writer_active' };
      }
    }
  }
  const abortedIds = phase.abort.map((u) => u.id);
  phase = await run(async () => {
    await db.update(backupStorageSessionUploads).set({ state: 'aborted', updatedAt: now })
      .where(inArray(backupStorageSessionUploads.id, abortedIds));
    return resumePhase(session, journalSnapshotId, now, false);
  });
  // An upload opened between the two phases means a writer is still active.
  if ('abort' in phase) return { status: 409, code: 'previous_writer_active' };
  return phase;
}

// Exposed for the cleanup job.
export const __writeSessionInternals = {
  sseFromPlan, revoke, hasHeadSession: (id: string) => headSessions.has(id),
};
