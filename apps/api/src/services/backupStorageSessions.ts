import { isPrivateCheckpoint, PRIVATE_CHECKPOINT } from './backupSeedProtection';
/**
 * Brokered, read-only storage access for restore-shaped backup commands.
 *
 * A restore, verify, test-restore, MSSQL restore/verify, Hyper-V restore or VM
 * restore/instant-boot command needs to READ one snapshot. Delivering the
 * org-wide storage destination (bucket credentials) for that is far more than
 * the command needs. When the target device's INSTALLED backup helper speaks
 * the storage-session protocol, the command is delivered with a short-lived
 * `storageSession` instead; the helper exchanges exact object keys for
 * short-lived presigned GET URLs through the agent API
 * (routes/agents/storageSessions.ts), and never sees a credential.
 *
 * Delivery (`deliverBrokeredReadCommand`, the delivery refresher for these
 * eight types): a session is minted only when ALL of these hold:
 *   - the device's helper reports `backupReadProtocolVersion >= 1` (the value
 *     this heartbeat reported, else the stored non-sticky column);
 *   - the snapshot resolves uniquely in the command's organization, its
 *     destination is S3 over https, and its pinned storage identity still
 *     matches the destination configuration;
 *   - the API origin the helper will call is https and is the origin the
 *     device itself uses;
 *   - the snapshot's authorized key set is known: a server-verified file
 *     index (`file_index_status = 'complete'`; hydration is requested when it
 *     is not), or, for MSSQL, the snapshot's manifest plus its single backup
 *     file.
 *
 * When one does not hold, the storage destination is NEVER sent instead:
 *   - the device has not reported its helper yet (stored protocol NULL and
 *     no report on this delivery) → DEFERRED: the next heartbeat carries the
 *     report and decides; unknown is never treated as an older helper;
 *   - index not yet server-verified → the delivery is DEFERRED
 *     (CommandDeliveryDeferredError): hydration has been requested and the
 *     row is released for the next claim;
 *   - anything else, for the six types that name a destination → the delivery
 *     is REFUSED (CommandDeliveryRefusedError) with an operator-facing reason;
 *   - the two VM types name no destination: they are delivered as queued
 *     (the helper uses its own configuration) and recorded as `legacy`.
 * A LOCAL destination is not brokered and not withheld: it is a filesystem
 * path, not a credential, and is delivered as before to any helper.
 *
 * Authorization at use: every key is compared VERBATIM against the session's
 * control keys (manifest, layout and system-state manifests) and the EXACT
 * `backup_snapshot_files.backup_path` rows of the snapshot. A key outside the
 * snapshot's own `snapshots/<id>/` prefix (an incremental's reference to an
 * older snapshot) is granted only with a verified origin record of the same
 * organization, source device and storage identity. No prefix is ever
 * granted.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { checkpointRestoreRefusal, coerceS3EndpointUrl } from '@breeze/shared';
import { eq } from 'drizzle-orm';
import { devices } from '../db/schema';
import { MANIFEST_V4_HELPER_UPDATE_REQUIRED_MESSAGE } from './backupWriteHelperGate';
import { db, hasDbAccessContext, runAfterDbContextExit, withDbAccessContext, withSystemDbAccessContext } from '../db';
import {
  BACKUP_READ_CREDENTIAL_COMMAND_TYPES,
  PROVIDER_CONFIG_REF_FIELD,
  materializeBackupStorageCredentials,
} from './backupCommandCredentials';
import { recordBackupReadDispatch, recordRestoreIntegrity, recordStorageSessionMint, type RestoreIntegrityMetricStatus } from './backupMetrics';
import {
  evaluateRestoreIntegrity,
  indexFailedOnAttestation,
  indexMatchesAttestation,
  integrityMetricLabels,
  integrityPayload,
  snapshotIntegrityFailed,
  type IntegrityAttestationInput,
} from './backupRestoreIntegrity';
import {
  MIN_RESTORE_INTEGRITY_PROTOCOL,
  RESTORE_HELPER_UPDATE_REQUIRED_MESSAGE,
  RESTORE_INTEGRITY_MESSAGES,
  decideRestoreGate,
  isPrivilegedRestoreCommandType,
  overrideIntegrityPayload,
} from './backupRestoreGate';
import {
  authorizationCovers,
  findCommandRestoreAuthorization,
  type StoredRestoreAuthorization,
} from './backupRestoreAuthorization';
import { originKeyRootAllows, physicalKeyFor, snapshotKeyRootOf } from './backupKeyLayout';
import { classifyBackupObjectKey, parseBackupObjectKey } from './backupObjectKey';
import {
  STORAGE_SESSION_CALL_BURST,
  STORAGE_SESSION_MAX_BATCH,
  STORAGE_SESSION_OBJECT_BURST,
  storageSessionBudgets,
  storageSessionControlRate,
  type StorageSessionBudgetDecision,
} from './backupStorageSessionBudget';
import { drizzleBrokeredReadStore } from './backupStorageSessionStore';
import {
  CommandDeliveryDeferredError,
  CommandDeliveryRefusedError,
  type DeliveryRefreshContext,
} from './commandDeliveryRefusal';
import { BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE, effectiveHelperProtocol } from './backupHelperProtocols';
import { assertHypervStagingDeliverable, loadDeviceBackupWriteProtocol } from './hypervStagingDelivery';
import { assertHypervCheckpointDeliverable, loadDeviceHypervCheckpointCapability } from './hypervCheckpointDelivery';
import { BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE, MIN_BACKUP_READ_PROTOCOL_VERSION } from './backupReadHelperGate';
import { getCommandTimeoutMs } from './commandTimeouts';
import { CommandTypes } from './commandTypes';
import { createPresignBatch, type PresignBatch } from './backupStoragePresign';
import { presignSnapshotObjectGet } from './recoveryDownloadService';
import { normalizeStorageIdentity } from '../jobs/backupRetention';

// ── Contract constants (wire version 1) ─────────────────────────────────────

export {
  STORAGE_SESSION_CALL_BURST,
  STORAGE_SESSION_CALLS_PER_MINUTE,
  STORAGE_SESSION_MAX_BATCH,
  STORAGE_SESSION_OBJECT_BURST,
  STORAGE_SESSION_OBJECTS_PER_MINUTE,
  evaluateStorageSessionBudget,
  storageSessionBudgets,
  type StorageSessionBudgetDecision,
  type StorageSessionBudgetState,
} from './backupStorageSessionBudget';

// S0 §1.2 and §4.5. The broker checks shape and the exact pinned snapshot.
// The helper checks each stored digest against the attested root.
const MANIFEST_SEGMENT_LIMIT = 512;

export function manifestSegmentSnapshotId(key: string): string | null {
  if (!key.includes('/manifest-parts/')) return null;
  const parsed = parseBackupObjectKey(key);
  if (!parsed) return null;
  const part = /^manifest-parts\/([0-9]{6})-[0-9a-f]{64}\.bin$/.exec(parsed.rest);
  return part && Number(part[1]) < MANIFEST_SEGMENT_LIMIT ? parsed.snapshotId : null;
}

export const STORAGE_SESSION_PROTOCOL_VERSION = 1;
export const STORAGE_SESSION_HEADER = 'X-Breeze-Storage-Session';
export const STORAGE_SESSION_CAPABILITIES = ['resolve_batch', 'renew'] as const;
/** Lease granted at mint and on every renew, never past the deadline. */
export const STORAGE_SESSION_LEASE_MS = 15 * 60 * 1000;
/** Upper bound for every presigned object URL. */
export const STORAGE_OBJECT_URL_TTL_SECONDS = 300;
/** Every restore-shaped command type whose storage reads may be brokered. */
export const BROKERED_READ_COMMAND_TYPES: readonly string[] = [
  ...BACKUP_READ_CREDENTIAL_COMMAND_TYPES,
  CommandTypes.VM_RESTORE_FROM_BACKUP,
  CommandTypes.VM_INSTANT_BOOT,
];

const REF_TYPES = new Set(BACKUP_READ_CREDENTIAL_COMMAND_TYPES);
const MSSQL_TYPES = new Set<string>([CommandTypes.MSSQL_RESTORE, CommandTypes.MSSQL_VERIFY]);
/** device_commands statuses under which a session may still be used. */
const LIVE_COMMAND_STATUSES = new Set(['pending', 'sent']);
/**
 * Command types whose unused read session may be renewed after its lease
 * lapsed (isQueuedVerificationRenew). Restores are deliberately absent.
 */
const QUEUED_RENEW_COMMAND_TYPES = new Set<string>([CommandTypes.BACKUP_VERIFY, CommandTypes.BACKUP_TEST_RESTORE]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,512}={0,2}$/;
/** Keys longer than this are denied outright (S3 caps keys at 1024 bytes). */
const MAX_KEY_LENGTH = 1024;
const STRIPPED_DESTINATION_FIELDS = [PROVIDER_CONFIG_REF_FIELD, 'providerConfig', 'providerConfigEnvelope'];

// ── Types ───────────────────────────────────────────────────────────────────

export type StorageSnapshotRow = {
  id: string;
  orgId: string;
  deviceId: string;
  jobId: string;
  configId: string | null;
  snapshotId: string;
  storageIdentity: string | null;
  /** Object-key layout (services/backupKeyLayout.ts); only a supported one is ever read. */
  keyLayout: string;
  /** With keyLayout, the snapshot's recorded key root (#7081); see backupKeyLayout.ts. */
  keyPrefix: string | null;
  coverageKind: string | null;
  seedPromotedAt: Date | null;
  seedDroppedAt: Date | null;
  fileIndexStatus: string;
  /** SHA-256 of the manifest bytes the server-built file index was built from. */
  fileIndexManifestSha256: string | null;
  /** Why the index is 'failed', when it is (backupSnapshotFileIndex.ts HydrationFailure prefix). */
  fileIndexError: string | null;
  /** backup_snapshots.integrity_status (display projection). */
  integrityStatus: string;
  /** #8318 §5.4: taken before its device's current install incarnation (see backupRestoreIntegrity.ts). */
  producedBeforeDeviceIncarnation?: boolean | null;
  /** The snapshot's attestation row, or null when it has none. */
  attestation: IntegrityAttestationInput | null;
  metadata: unknown;
};

export type StorageSessionRow = {
  id: string;
  orgId: string;
  /** Read scope only (a write session is bound to its backup job instead). */
  commandId: string | null;
  deviceId: string;
  sourceDeviceId: string;
  /** Read scope only: the internal id of the snapshot being read. */
  snapshotId: string | null;
  configId: string;
  storageIdentity: string;
  scope: 'snapshot_read' | 'snapshot_write';
  controlKeys: string[];
  useFileIndex: boolean;
  tokenHash: string;
  generation: number;
  maxCalls: number;
  maxResolvedObjects: number;
  expiresAt: Date;
  deadline: Date;
  revokedAt: Date | null;
  callCount: number;
  /** Stamped by every call charged to the session; null until its first. */
  lastUsedAt?: Date | null;
  resolvedObjectCount: number;
  rateCallsAvailable: number;
  rateObjectsAvailable: number;
  rateRefilledAt: Date;
  // Write scope only (services/backupStorageWriteSessions.ts).
  /** Request-local, set by ensureWriteSessionLive from the bound job. */
  seedSlice?: boolean;
  jobId?: string | null;
  reservationSnapshotId?: string | null;
  reservationGeneration?: number | null;
  urlHorizonAt?: Date | null;
  conditionalWrites?: boolean;
  readOnly?: boolean;
  resumedAt?: Date | null;
};

export type VerifiedOriginRow = {
  originSnapshotId: string;
  originOrgId: string;
  originDeviceId: string;
  originStorageIdentity: string;
  /**
   * The origin's recorded key root pair, from its live snapshot row or its
   * retirement row; undefined when neither is left (see originKeyRootAllows).
   */
  originKeyRoot?: { keyLayout: string; keyPrefix: string | null };
};

export type StorageDestination = { provider: string; providerConfig: Record<string, unknown> };

/**
 * How a restore-shaped command was delivered: `brokered` (storage session),
 * `local` (a local destination path, no credential), `deferred` (released
 * until its index is ready), `refused`, or `legacy` (a VM command delivered as
 * queued, with no destination).
 */
export type BackupReadDispatchMode = 'brokered' | 'local' | 'deferred' | 'refused' | 'legacy';

/** Data access used by this module; the default is the Drizzle store. */
export interface BrokeredReadStore {
  loadDevice(deviceId: string): Promise<{
    id: string;
    orgId: string;
    /** NULL until the device's first heartbeat reports its helper. */
    backupReadProtocolVersion: number | null;
    /** Snapshot integrity protocol; same NULL semantics. Optional for stores that predate it (read as unknown). */
    backupIntegrityProtocolVersion?: number | null;
    agentServerUrl: string | null;
  } | null>;
  findSnapshots(args: { orgId: string; externalSnapshotId: string; configId: string | null }): Promise<StorageSnapshotRow[]>;
  loadSnapshotById(snapshotDbId: string): Promise<StorageSnapshotRow | null>;
  resolveConfig(configId: string, orgId: string): Promise<StorageDestination | null>;
  countIndexedFiles(snapshotDbId: string): Promise<number>;
  nextGeneration(commandId: string): Promise<number>;
  insertSession(row: StorageSessionRow): Promise<void>;
  loadSession(sessionId: string): Promise<StorageSessionRow | null>;
  loadCommand(commandId: string): Promise<{ status: string; deviceId: string; type: string } | null>;
  revokeSession(sessionId: string, reason: string): Promise<void>;
  /**
   * The subset of `keys` that are rows of the snapshot's file index, counted
   * only while the snapshot's index is still complete and built from the
   * manifest bytes with digest `boundManifestSha256` — decided in the same
   * statement, so an index being rebuilt never answers.
   */
  filterIndexedKeys(snapshotDbId: string, keys: string[], boundManifestSha256: string | null): Promise<Set<string>>;
  loadVerifiedOrigins(snapshotDbId: string, originSnapshotIds: string[]): Promise<VerifiedOriginRow[]>;
  /**
   * Decide one call against the session's budget with evaluateStorageSessionBudget
   * and, when granted, apply it — atomically with the read the decision was
   * made from. Null when the session is absent or revoked.
   */
  consumeBudget(
    sessionId: string,
    request: { calls: number; objects: number },
    now: Date,
  ): Promise<StorageSessionBudgetDecision | null>;
  /** Raise expires_at to at least `expiresAt`; returns the stored value, or null when revoked/absent. */
  extendLease(sessionId: string, expiresAt: Date): Promise<Date | null>;
  /**
   * True while a brokered write of this snapshot id may still change its
   * bytes (sealing, or a completion or delete in flight), so they are not final.
   */
  isSnapshotSealing?(snapshotId: string): Promise<boolean>;
}

export interface BrokeredReadDeps {
  store: BrokeredReadStore;
  now(): Date;
  /** Opaque session token, >= 256 bits, base64url. */
  randomToken(): string;
  presignGet(args: { batch?: PresignBatch; providerConfig: Record<string, unknown>; key: string; expiresInSeconds: number }): Promise<string>;
  requestIndexHydration(snapshotDbId: string): Promise<void>;
  /** API origins this deployment serves agents on. */
  publicOrigins(): string[];
  /** Resolves a LOCAL destination reference into the command (a path, never a credential). */
  materializeLocalDestination(payload: Record<string, unknown>, ctx: DeliveryRefreshContext): Promise<Record<string, unknown>>;
  recordDispatch(commandType: string, mode: BackupReadDispatchMode, reason: string): void;
  /** The integrity expectation delivered with one command (breeze_backup_restore_integrity_total). */
  recordIntegrity(commandType: string, status: RestoreIntegrityMetricStatus, reason: string): void;
  /** One storage-session issuance decision (minted, or why not). */
  recordMint(scope: 'snapshot_read', outcome: 'minted' | 'refused' | 'deferred' | 'legacy', reason: string): void;
  /** Run `fn` inside the delivery path's DB context, or an org-scoped one when none is held. */
  inOrgContext<T>(orgId: string, fn: () => Promise<T>): Promise<T>;
  lookupDeviceOrg(deviceId: string): Promise<string | null>;
  lookupDeviceManifestProtocol(deviceId: string): Promise<number | null | undefined>;
  /**
   * The device's stored snapshot integrity protocol: a number, NULL when it
   * has not reported its helper yet, undefined when the device is not found.
   */
  lookupDeviceIntegrityProtocol(deviceId: string): Promise<number | null | undefined>;
  /**
   * The device's stored backup write protocol (gates a Hyper-V staging
   * location on hyperv_restore, #13125 W03): NULL when it has not reported its
   * helper yet, undefined when the device is not found.
   */
  lookupDeviceWriteProtocol(deviceId: string): Promise<number | null | undefined>;
  /**
   * The device's stored Hyper-V checkpoint capability (gates a restore of a
   * hyperv_checkpoint snapshot, #13125 W05a): NULL when not reported yet,
   * undefined when the device is not found.
   */
  lookupDeviceHypervCheckpointCapability(deviceId: string): Promise<number | null | undefined>;
  /** The restore authorization bound to a command id (services/backupRestoreAuthorization.ts), in the delivery path's context. */
  findCommandAuthorization(commandId: string): Promise<StoredRestoreAuthorization | null>;
}

function defaultInOrgContext<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  // Join the context the delivery path already holds (heartbeat org
  // transaction, poll/drain system context, request context) rather than
  // opening a second pooled connection inside it.
  if (hasDbAccessContext()) return fn();
  return withDbAccessContext(
    { scope: 'organization', orgId, accessibleOrgIds: [orgId], label: 'backupStorageSessions.delivery' },
    fn,
  );
}

async function defaultLookupDeviceIntegrityProtocol(deviceId: string): Promise<number | null | undefined> {
  const load = async () => {
    const device = await drizzleBrokeredReadStore.loadDevice(deviceId);
    return device ? (device.backupIntegrityProtocolVersion ?? null) : undefined;
  };
  return hasDbAccessContext() ? load() : withSystemDbAccessContext(load);
}

async function defaultFindCommandAuthorization(commandId: string): Promise<StoredRestoreAuthorization | null> {
  // The authorization is org-scoped (RLS); the delivery path's context is the
  // device's org (heartbeat), a system context (poll/drain) or the
  // requesting org (immediate push), all of which can see it.
  const find = () => findCommandRestoreAuthorization(commandId);
  return hasDbAccessContext() ? find() : withSystemDbAccessContext(find);
}

async function defaultLookupDeviceOrg(deviceId: string): Promise<string | null> {
  const load = () => drizzleBrokeredReadStore.loadDevice(deviceId).then((d) => d?.orgId ?? null);
  // Only the context-free direct push reaches here without a context; it holds
  // no transaction, so a short system read does not double-hold a connection.
  return hasDbAccessContext() ? load() : withSystemDbAccessContext(load);
}

function defaultPublicOrigins(): string[] {
  return [process.env.PUBLIC_API_URL, process.env.BREEZE_SERVER].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
}

// Every default is a thin wrapper, never a module-load-time reference to an
// imported binding: this module sits on the command-delivery import path, and
// unit suites routinely mock its dependencies with partial export sets.
export const defaultBrokeredReadDeps: BrokeredReadDeps = {
  get store() {
    return drizzleBrokeredReadStore;
  },
  now: () => new Date(),
  randomToken: () => randomBytes(32).toString('base64url'),
  presignGet: (args) => presignSnapshotObjectGet(args),
  requestIndexHydration: async (snapshotDbId) => {
    // Delivery runs inside the heartbeat / poll / request transaction; the
    // queue request is several Redis round trips, so it starts only after
    // that transaction has closed, and never delays delivery.
    runAfterDbContextExit('backupStorageSessions.requestIndexHydration', async () => {
      // Loaded on demand: the queue module opens a Redis connection and is not
      // needed on the command-delivery import path until a hydration is asked for.
      const { enqueueSnapshotFileIndexHydration } = await import('../jobs/backupSnapshotFileIndexWorker');
      await enqueueSnapshotFileIndexHydration(snapshotDbId, 'brokered_read');
    });
  },
  publicOrigins: () => defaultPublicOrigins(),
  materializeLocalDestination: (payload, ctx) => materializeBackupStorageCredentials(payload, ctx),
  recordDispatch: (commandType, mode, reason) => recordBackupReadDispatch(commandType, mode, reason),
  recordMint: (scope, outcome, reason) => recordStorageSessionMint(scope, outcome, reason),
  recordIntegrity: (commandType, status, reason) => recordRestoreIntegrity(commandType, status, reason),
  inOrgContext: (orgId, fn) => defaultInOrgContext(orgId, fn),
  lookupDeviceOrg: (deviceId) => defaultLookupDeviceOrg(deviceId),
  lookupDeviceManifestProtocol: async (deviceId) => {
    const load = async () => {
      const [row] = await db.select({ version: devices.backupManifestProtocolVersion })
        .from(devices).where(eq(devices.id, deviceId)).limit(1);
      return row?.version;
    };
    return hasDbAccessContext() ? load() : withSystemDbAccessContext(load);
  },
  lookupDeviceIntegrityProtocol: (deviceId) => defaultLookupDeviceIntegrityProtocol(deviceId),
  lookupDeviceWriteProtocol: (deviceId) => loadDeviceBackupWriteProtocol(deviceId),
  lookupDeviceHypervCheckpointCapability: (deviceId) => loadDeviceHypervCheckpointCapability(deviceId),
  findCommandAuthorization: (commandId) => defaultFindCommandAuthorization(commandId),
};

// ── Helpers ─────────────────────────────────────────────────────────────────

export function hashStorageSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** RFC 3339, second precision, UTC — truncated, so never later than `d`. */
export function rfc3339(d: Date): string {
  return new Date(Math.floor(d.getTime() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function originOf(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    // URL.origin drops a default port, so https://host:443 → https://host.
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

function isSinglePathComponent(name: unknown): name is string {
  return typeof name === 'string'
    && name.length > 0
    && name !== '.'
    && name !== '..'
    && !name.includes('/')
    && !name.includes('\\')
    && !name.includes('\0');
}

/** True when `id` is exactly the snapshot segment of a well-formed object key. */
function isObjectKeySnapshotId(id: string): boolean {
  return parseBackupObjectKey(`snapshots/${id}/manifest.json`)?.snapshotId === id;
}

function hasSegmentedManifest(snapshot: StorageSnapshotRow): boolean {
  const { metadata } = snapshot;
  return !!metadata && typeof metadata === 'object' && 'manifestFormatVersion' in metadata && metadata.manifestFormatVersion === 4;
}

function mssqlBackupFileName(metadata: unknown): string | null {
  const md = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {};
  if (typeof md.backupFileName === 'string') return md.backupFileName;
  if (typeof md.backupFile === 'string') return md.backupFile.split('/').pop() ?? null;
  return null;
}

function controlKeysFor(snapshotId: string): string[] {
  return [
    `snapshots/${snapshotId}/manifest.json`,
    `snapshots/${snapshotId}/layout.json`,
    `snapshots/${snapshotId}/system-state/manifest.json`,
  ];
}

function stripDestination(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...payload };
  for (const field of STRIPPED_DESTINATION_FIELDS) delete out[field];
  return out;
}

export function httpsEndpoint(providerConfig: Record<string, unknown>): boolean {
  const raw = providerConfig.endpoint;
  if (raw === undefined || raw === null || raw === '') return true; // AWS default endpoint is https
  if (typeof raw !== 'string') return false;
  const coerced = coerceS3EndpointUrl(raw);
  return typeof coerced === 'string' && coerced.toLowerCase().startsWith('https://');
}

// ── Delivery ────────────────────────────────────────────────────────────────

type Decision =
  | { mode: 'brokered'; payload: Record<string, unknown>; snapshot: StorageSnapshotRow }
  | { mode: 'unbrokered'; reason: string };

/**
 * The operator-facing reason a read was refused. Never names a credential or a
 * key; worded for the restore job / command result it ends up on.
 */
const REFUSAL_MESSAGES: Record<string, string> = {
  helper_unsupported: BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE,
  inline_destination:
    'This restore was queued by an earlier version of Breeze and can no longer be delivered. Start it again.',
  malformed_reference: 'This command carries a malformed backup destination reference. Start it again.',
  no_destination_ref: 'This command carries no backup destination reference. Start it again.',
  device_org_mismatch: 'The target device no longer belongs to the organization that owns this backup.',
  server_origin_mismatch:
    'This device connects to Breeze at an address the server is not configured to serve, so a secure storage session '
    + 'cannot be issued. Set PUBLIC_API_URL to the address agents use.',
  server_origin_unavailable:
    'The server address agents use is not configured, so a secure storage session cannot be issued. Set PUBLIC_API_URL.',
  insecure_server_origin:
    'Restoring or verifying backups requires agents to reach Breeze over HTTPS. Serve the agent API over HTTPS.',
  snapshot_unresolved: 'The backup could not be found for this organization, or its backup destination no longer exists.',
  invalid_snapshot_key: 'This backup has an identifier that cannot be read from storage.',
  key_layout_unsupported:
    'This backup was written in a storage format this server version cannot read. Update the server, then try again.',
  provider_not_s3: 'This backup is stored with a provider that restores do not support.',
  provider_changed: 'The backup destination changed provider after this command was queued. Start it again.',
  insecure_endpoint:
    'Restoring or verifying backups requires the storage endpoint to use HTTPS. Change the backup destination endpoint to HTTPS.',
  storage_identity_unrecorded:
    'The storage location of this backup has not been confirmed yet. Try again after the next storage check, or run a new backup.',
  storage_identity_mismatch:
    'This backup was written to a different bucket or endpoint than its backup configuration now uses. '
    + 'Point the configuration back to where the backup was written.',
  invalid_backup_file: 'This database backup does not record a readable backup file name.',
  deadline_passed: 'This command reached its time limit before it could be delivered. Start it again.',
  attestation_failed: 'This backup did not match its integrity record and cannot be read from storage.',
  manifest_differs_from_attestation:
    'The stored backup does not match its integrity record and cannot be read from storage.',
};

/**
 * Reasons that refuse every restore-shaped type, the VM types included (which
 * are otherwise delivered as queued when they cannot be brokered): the
 * snapshot's stored objects did not match its attestation, so no file index
 * of it can authorize a read, and the helper must not read it any other way.
 */
const REFUSED_FOR_EVERY_TYPE = new Set(['attestation_failed', 'manifest_differs_from_attestation']);

const DEFERRAL_MESSAGE = "The backup's file list was still being prepared for a secure restore.";
const SEALING_DEFERRAL_MESSAGE = 'The backup was still being finalized in storage.';
const DEFERRAL_MESSAGES: Record<string, string> = {
  index_unavailable: DEFERRAL_MESSAGE,
  index_attestation_mismatch:
    "The backup's file list did not match its integrity record and is being rebuilt from storage.",
  snapshot_sealing: SEALING_DEFERRAL_MESSAGE,
  helper_unreported: BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE,
};

function refusalMessage(reason: string): string {
  return REFUSAL_MESSAGES[reason] ?? 'This backup cannot be read securely.';
}

/**
 * Delivery refresher for the eight restore-shaped command types. Returns the
 * wire payload: a storage session (and no destination) when the command can
 * be brokered, a local destination path, or a VM command as queued. Throws
 * CommandDeliveryDeferredError (index not ready) or CommandDeliveryRefusedError
 * otherwise — a storage destination is never delivered for a read.
 *
 * Every delivered payload carries the integrity block the server decided
 * (services/backupRestoreIntegrity.ts); a block in the queued payload is never
 * passed through. A PRIVILEGED restore (services/backupRestoreGate.ts) is
 * decided before anything else: it is refused for a helper below integrity
 * protocol 2, deferred while the device has not reported its helper or the
 * snapshot's attestation is still being checked, refused for a snapshot that
 * failed its check or could not be resolved, and, for a snapshot without a
 * usable attestation, delivered only when a confirmed authorization is bound
 * to this command (services/backupRestoreAuthorization.ts). A lookup that
 * fails is an ordinary error: the row is released for a later attempt, never
 * delivered without a decided block.
 */
export async function deliverBrokeredReadCommand(
  queuedPayload: Record<string, unknown>,
  ctx: DeliveryRefreshContext,
  deps: BrokeredReadDeps = defaultBrokeredReadDeps,
): Promise<Record<string, unknown>> {
  // The integrity block is written by the server at delivery, never taken
  // from what was queued.
  const { [INTEGRITY_FIELD]: _queuedIntegrity, ...payload } = queuedPayload;

  // A hyperv_restore carrying the policy's Hyper-V staging location needs a
  // helper that honours it (#13125 W03): one that has not reported waits, one
  // below write protocol 2 is refused, before anything is resolved or issued.
  await assertHypervStagingDeliverable(payload, ctx, {
    loadStoredWriteProtocol: (deviceId) => deps.lookupDeviceWriteProtocol(deviceId),
    record: (outcome, reason) => deps.recordDispatch(ctx.type, outcome, reason),
  });
  // A restore of a hyperv_checkpoint snapshot (#13125 W05a) needs a helper
  // reporting the checkpoint capability, decided from the carrying beat.
  await assertHypervCheckpointDeliverable(payload, ctx, {
    loadStoredCapability: (deviceId) => deps.lookupDeviceHypervCheckpointCapability(deviceId),
    record: (outcome, reason) => deps.recordDispatch(ctx.type, outcome, reason),
  });

  const snapshot = await findSnapshotForIntegrity(payload, ctx, deps);
  if (snapshot && isPrivateCheckpoint(snapshot)) refuseRestore(ctx, deps, PRIVATE_CHECKPOINT.code, PRIVATE_CHECKPOINT.error);
  if (snapshot && hasSegmentedManifest(snapshot)) await assertManifestDeliverable(ctx, deps);
  const gated = isPrivilegedRestoreCommandType(ctx.type) ? await gatePrivilegedRestore(payload, ctx, deps, snapshot) : null;

  if (REF_TYPES.has(ctx.type) && payload.provider === 'local' && !hasInlineDestination(payload)) {
    // A local destination is a path the device reaches itself. The resolver
    // refuses if the referenced configuration is no longer local.
    const local = await deps.materializeLocalDestination(payload, ctx);
    const integrity = gated ?? integrityFor(snapshot);
    deps.recordDispatch(ctx.type, 'local', 'no_credential');
    return attachIntegrity(local, ctx.type, integrity, deps);
  }

  const decision = await decide(payload, ctx, deps, snapshot);
  if (decision.mode === 'brokered') {
    deps.recordMint('snapshot_read', 'minted', 'ok');
    deps.recordDispatch(ctx.type, 'brokered', 'ok');
    return attachIntegrity(decision.payload, ctx.type, gated ?? integrityFor(decision.snapshot), deps);
  }
  const deferral = DEFERRAL_MESSAGES[decision.reason];
  if (deferral) {
    // Every type waits, the two VM types included: they are only delivered
    // as queued once the device has reported a helper that cannot broker.
    deps.recordMint('snapshot_read', 'deferred', decision.reason);
    deps.recordDispatch(ctx.type, 'deferred', decision.reason);
    throw new CommandDeliveryDeferredError(deferral);
  }
  if (REF_TYPES.has(ctx.type) || REFUSED_FOR_EVERY_TYPE.has(decision.reason)) {
    deps.recordMint('snapshot_read', 'refused', decision.reason);
    deps.recordDispatch(ctx.type, 'refused', decision.reason);
    throw new CommandDeliveryRefusedError(refusalMessage(decision.reason));
  }
  // VM commands name no destination; they go as queued — never for a
  // snapshot that failed its integrity check, whichever way it was reached.
  // Both VM types are privileged, so the gate above has already decided
  // their block; otherwise reuse the snapshot resolved for the manifest gate.
  if (!gated) {
    const queuedSnapshot = snapshot;
    if (queuedSnapshot && snapshotIntegrityFailed(queuedSnapshot)) {
      deps.recordMint('snapshot_read', 'refused', 'attestation_failed');
      deps.recordDispatch(ctx.type, 'refused', 'attestation_failed');
      throw new CommandDeliveryRefusedError(refusalMessage('attestation_failed'));
    }
    deps.recordMint('snapshot_read', 'legacy', decision.reason);
    deps.recordDispatch(ctx.type, 'legacy', decision.reason);
    return attachIntegrity(payload, ctx.type, integrityFor(queuedSnapshot), deps);
  }
  deps.recordMint('snapshot_read', 'legacy', decision.reason);
  deps.recordDispatch(ctx.type, 'legacy', decision.reason);
  return attachIntegrity(payload, ctx.type, gated, deps);
}

export const INTEGRITY_FIELD = 'integrity';

/** A decided integrity block and the labels it is counted under. */
type DecidedIntegrity = {
  block: Record<string, unknown> | null;
  status: RestoreIntegrityMetricStatus;
  reason: string;
};

/** The informational block for a non-privileged command (none when the snapshot is not resolved). */
function integrityFor(snapshot: StorageSnapshotRow | null): DecidedIntegrity {
  const integrity = snapshot ? evaluateRestoreIntegrity(snapshot, snapshot.attestation) : null;
  const labels = integrityMetricLabels(integrity);
  return {
    block: integrity ? integrityPayload(integrity) : null,
    status: labels.status as RestoreIntegrityMetricStatus,
    reason: labels.reason,
  };
}

/**
 * Adds a decided integrity block to a payload that is about to be delivered,
 * and counts it (only here, so a delivery that is refused or deferred later is
 * never counted as delivered).
 */
function attachIntegrity(
  payload: Record<string, unknown>,
  commandType: string,
  integrity: DecidedIntegrity,
  deps: BrokeredReadDeps,
): Record<string, unknown> {
  deps.recordIntegrity(commandType, integrity.status, integrity.reason);
  const { [INTEGRITY_FIELD]: _stale, ...out } = payload;
  return integrity.block ? { ...out, [INTEGRITY_FIELD]: integrity.block } : out;
}

function refuseRestore(ctx: DeliveryRefreshContext, deps: BrokeredReadDeps, reason: string, message: string): never {
  deps.recordIntegrity(ctx.type, 'refused', reason);
  deps.recordDispatch(ctx.type, 'refused', reason);
  throw new CommandDeliveryRefusedError(message);
}

async function assertManifestDeliverable(ctx: DeliveryRefreshContext, deps: BrokeredReadDeps): Promise<void> {
  const reported = ctx.reportedBackupManifestProtocolVersion;
  const version = reported === undefined ? await deps.lookupDeviceManifestProtocol(ctx.deviceId) : reported;
  if (version === null) {
    deps.recordDispatch(ctx.type, 'deferred', 'helper_unreported');
    throw new CommandDeliveryDeferredError(BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE);
  }
  if (version !== 1) {
    deps.recordDispatch(ctx.type, 'refused', 'manifest_v4_helper_update_required');
    throw new CommandDeliveryRefusedError(MANIFEST_V4_HELPER_UPDATE_REQUIRED_MESSAGE);
  }
}

/**
 * The integrity decision for a privileged restore (services/backupRestoreGate.ts),
 * made before any storage session is minted or destination resolved. Returns
 * the block to deliver, or throws a deferral or refusal.
 */
async function gatePrivilegedRestore(
  payload: Record<string, unknown>,
  ctx: DeliveryRefreshContext,
  deps: BrokeredReadDeps,
  snapshot: StorageSnapshotRow | null,
): Promise<DecidedIntegrity> {
  // The helper that will perform it must check restored bytes against the
  // attestation. This heartbeat's report wins over the stored column; a device
  // that has not reported its helper yet waits for the report.
  const protocol = effectiveHelperProtocol(
    ctx.reportedBackupIntegrityProtocolVersion,
    await deps.lookupDeviceIntegrityProtocol(ctx.deviceId),
  );
  if (protocol === null) {
    deps.recordDispatch(ctx.type, 'deferred', 'helper_unreported');
    throw new CommandDeliveryDeferredError(BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE);
  }
  if (!(protocol >= MIN_RESTORE_INTEGRITY_PROTOCOL)) {
    refuseRestore(ctx, deps, 'helper_update_required', RESTORE_HELPER_UPDATE_REQUIRED_MESSAGE);
  }

  if (snapshot?.coverageKind === 'seed_checkpoint') {
    // File restore queues the resolved index paths. An empty list means full.
    const selective = ctx.type === CommandTypes.BACKUP_RESTORE && Array.isArray(payload.selectedPaths)
      && payload.selectedPaths.length > 0 && payload.selectedPaths.every(path => typeof path === 'string' && path.trim());
    const refusal = checkpointRestoreRefusal(snapshot, selective ? 'selective' : 'full');
    if (refusal) refuseRestore(ctx, deps, refusal.code, refusal.error);
  }
  const integrity = snapshot ? evaluateRestoreIntegrity(snapshot, snapshot.attestation) : null;
  const decision = decideRestoreGate({ commandType: ctx.type, integrity, targetDeviceId: ctx.deviceId });
  // Hydration already found the stored manifest is not the attested one:
  // permanent, whatever the attestation's own state (a failed attestation is
  // refused below with its own reason).
  if (
    snapshot && snapshot.fileIndexStatus === 'failed' && indexFailedOnAttestation(snapshot.fileIndexError)
    && !(decision.kind === 'refuse' && decision.code === 'snapshot_integrity_failed')
  ) {
    deps.recordMint('snapshot_read', 'refused', 'manifest_differs_from_attestation');
    refuseRestore(ctx, deps, 'manifest_differs_from_attestation', refusalMessage('manifest_differs_from_attestation'));
  }
  if (decision.kind === 'allow') {
    const labels = integrityMetricLabels(integrity);
    return { block: integrityPayload(integrity!), status: labels.status as RestoreIntegrityMetricStatus, reason: labels.reason };
  }
  if (decision.kind === 'refuse') {
    switch (decision.code) {
      case 'attestation_pending':
        // Verification is automatic: the next delivery attempt decides.
        deps.recordDispatch(ctx.type, 'deferred', 'attestation_pending');
        throw new CommandDeliveryDeferredError(decision.message);
      case 'snapshot_integrity_failed':
        // Same refusal every restore-shaped type gets for this snapshot.
        deps.recordMint('snapshot_read', 'refused', 'attestation_failed');
        refuseRestore(ctx, deps, 'attestation_failed', refusalMessage('attestation_failed'));
      default:
        refuseRestore(ctx, deps, decision.code, decision.message);
    }
  }
  // No usable attestation: delivered only with a confirmed authorization bound
  // to this very command, for this snapshot, target device and command type.
  const authorization = await deps.findCommandAuthorization(ctx.commandId);
  if (!authorizationCovers(authorization, { snapshotDbId: snapshot!.id, targetDeviceId: ctx.deviceId, commandTypes: [ctx.type] })) {
    refuseRestore(ctx, deps, 'authorization_missing', RESTORE_INTEGRITY_MESSAGES.authorization_missing);
  }
  return {
    block: overrideIntegrityPayload(snapshot!.snapshotId, authorization.id),
    status: 'override',
    reason: decision.reason,
  };
}

/**
 * The snapshot a command reads, resolved the way `mint` resolves it: by its
 * provider snapshot id, in the referenced organization and configuration,
 * else in the target device's organization. Null unless exactly one row
 * matches. A failure propagates (the row is released, never delivered
 * without a decided block).
 */
async function findSnapshotForIntegrity(
  payload: Record<string, unknown>,
  ctx: DeliveryRefreshContext,
  deps: BrokeredReadDeps,
): Promise<StorageSnapshotRow | null> {
  const externalSnapshotId = typeof payload.snapshotId === 'string' ? payload.snapshotId : '';
  if (!externalSnapshotId) return null;
  let orgId: string | null;
  let configId: string | null = null;
  const ref = payload[PROVIDER_CONFIG_REF_FIELD];
  if (ref && typeof ref === 'object' && !Array.isArray(ref)) {
    const { configId: refConfig, orgId: refOrg } = ref as Record<string, unknown>;
    if (typeof refConfig !== 'string' || !UUID_PATTERN.test(refConfig) || typeof refOrg !== 'string' || !UUID_PATTERN.test(refOrg)) {
      return null;
    }
    orgId = refOrg;
    configId = refConfig;
  } else {
    orgId = await deps.lookupDeviceOrg(ctx.deviceId);
  }
  if (!orgId) return null;
  const scopedOrg = orgId;
  const candidates = await deps.inOrgContext(scopedOrg, () =>
    deps.store.findSnapshots({ orgId: scopedOrg, externalSnapshotId, configId }));
  return candidates.length === 1 && candidates[0]!.orgId === scopedOrg ? candidates[0]! : null;
}

function hasInlineDestination(payload: Record<string, unknown>): boolean {
  return 'providerConfig' in payload || 'providerConfigEnvelope' in payload;
}

async function decide(
  payload: Record<string, unknown>,
  ctx: DeliveryRefreshContext,
  deps: BrokeredReadDeps,
  resolved: StorageSnapshotRow | null,
): Promise<Decision> {
  if (!BROKERED_READ_COMMAND_TYPES.includes(ctx.type)) return { mode: 'unbrokered', reason: 'unsupported_type' };
  if (hasInlineDestination(payload)) {
    // Queued before destination references existed: its only way to be
    // delivered is its inline destination, which is never sent for a read.
    return { mode: 'unbrokered', reason: 'inline_destination' };
  }

  let orgId: string;
  let refConfigId: string | null = null;
  const hasRef = PROVIDER_CONFIG_REF_FIELD in payload;
  if (hasRef) {
    const ref = payload[PROVIDER_CONFIG_REF_FIELD] as Record<string, unknown> | null;
    const configId = ref && typeof ref === 'object' ? ref.configId : undefined;
    const refOrg = ref && typeof ref === 'object' ? ref.orgId : undefined;
    if (typeof configId !== 'string' || !UUID_PATTERN.test(configId) || typeof refOrg !== 'string' || !UUID_PATTERN.test(refOrg)) {
      return { mode: 'unbrokered', reason: 'malformed_reference' };
    }
    orgId = refOrg;
    refConfigId = configId;
  } else if (REF_TYPES.has(ctx.type)) {
    return { mode: 'unbrokered', reason: 'no_destination_ref' };
  } else {
    const deviceOrg = await deps.lookupDeviceOrg(ctx.deviceId);
    if (!deviceOrg) return { mode: 'unbrokered', reason: 'device_org_mismatch' };
    orgId = deviceOrg;
  }

  return deps.inOrgContext(orgId, () => mint(payload, ctx, deps, orgId, refConfigId, resolved));
}

async function mint(
  payload: Record<string, unknown>,
  ctx: DeliveryRefreshContext,
  deps: BrokeredReadDeps,
  orgId: string,
  refConfigId: string | null,
  resolved: StorageSnapshotRow | null,
): Promise<Decision> {
  const { store } = deps;
  const device = await store.loadDevice(ctx.deviceId);
  if (!device || device.orgId !== orgId) return { mode: 'unbrokered', reason: 'device_org_mismatch' };

  const externalSnapshotId = typeof payload.snapshotId === 'string' ? payload.snapshotId : '';
  // Preserve the independent mint-time integrity recheck for privileged
  // restores. Verification commands only need their original lookup.
  const candidates = isPrivilegedRestoreCommandType(ctx.type) && externalSnapshotId
    ? await store.findSnapshots({ orgId, externalSnapshotId, configId: refConfigId })
    : resolved ? [resolved] : [];
  if (candidates.length === 1 && isPrivateCheckpoint(candidates[0]!)) {
    refuseRestore(ctx, deps, PRIVATE_CHECKPOINT.code, PRIVATE_CHECKPOINT.error);
  }
  // Attestation can backfill the v4 marker between the gate and mint.
  if (candidates.length === 1 && hasSegmentedManifest(candidates[0]!) && !(resolved && hasSegmentedManifest(resolved))) {
    await assertManifestDeliverable(ctx, deps);
  }
  // Decided before any other outcome, so a snapshot whose stored objects did
  // not match its attestation is never read, whatever else is true of the
  // helper or the destination (and never delivered as queued).
  if (candidates.length === 1 && snapshotIntegrityFailed(candidates[0]!)) {
    return { mode: 'unbrokered', reason: 'attestation_failed' };
  }

  const protocol = effectiveHelperProtocol(ctx.reportedBackupReadProtocolVersion, device.backupReadProtocolVersion);
  if (protocol === null) return { mode: 'unbrokered', reason: 'helper_unreported' };
  if (!(protocol >= MIN_BACKUP_READ_PROTOCOL_VERSION)) return { mode: 'unbrokered', reason: 'helper_unsupported' };

  // The helper only accepts a bare https origin equal to a server URL it is
  // configured with. Prefer the origin the device itself reported using, and
  // only when this deployment actually serves it.
  const configured = deps.publicOrigins().map(originOf).filter((o): o is string => o !== null);
  let baseUrl: string | null;
  if (device.agentServerUrl) {
    const reported = originOf(device.agentServerUrl);
    if (!reported || !configured.includes(reported)) return { mode: 'unbrokered', reason: 'server_origin_mismatch' };
    baseUrl = reported;
  } else {
    baseUrl = configured[0] ?? null;
  }
  if (!baseUrl) return { mode: 'unbrokered', reason: 'server_origin_unavailable' };
  if (!baseUrl.startsWith('https://')) return { mode: 'unbrokered', reason: 'insecure_server_origin' };

  if (!externalSnapshotId) return { mode: 'unbrokered', reason: 'snapshot_unresolved' };
  if (candidates.length !== 1) return { mode: 'unbrokered', reason: 'snapshot_unresolved' };
  const snapshot = candidates[0]!;
  if (!snapshot.configId || snapshot.orgId !== orgId) return { mode: 'unbrokered', reason: 'snapshot_unresolved' };
  // A key root (layout + prefix) this server does not understand is a
  // permanent property of the snapshot: its keys cannot be derived, so it is
  // refused, never guessed.
  if (!snapshotKeyRootOf(snapshot)) return { mode: 'unbrokered', reason: 'key_layout_unsupported' };
  // The snapshot id is agent-reported and every authorized key is built from
  // it: it must be a single segment of the object-key grammar.
  if (!isObjectKeySnapshotId(snapshot.snapshotId)) return { mode: 'unbrokered', reason: 'invalid_snapshot_key' };
  // Not final yet: an upload URL issued for this snapshot may still be usable.
  if (store.isSnapshotSealing && (await store.isSnapshotSealing(snapshot.snapshotId))) {
    return { mode: 'unbrokered', reason: 'snapshot_sealing' };
  }

  const destination = await store.resolveConfig(snapshot.configId, orgId);
  if (!destination) return { mode: 'unbrokered', reason: 'snapshot_unresolved' };
  if (hasRefProviderMismatch(payload, destination.provider)) return { mode: 'unbrokered', reason: 'provider_changed' };
  if (destination.provider !== 's3') return { mode: 'unbrokered', reason: 'provider_not_s3' };
  if (!httpsEndpoint(destination.providerConfig)) return { mode: 'unbrokered', reason: 'insecure_endpoint' };
  const identity = normalizeStorageIdentity(destination.provider, destination.providerConfig);
  if (!snapshot.storageIdentity) return { mode: 'unbrokered', reason: 'storage_identity_unrecorded' };
  if (snapshot.storageIdentity !== identity) return { mode: 'unbrokered', reason: 'storage_identity_mismatch' };

  let controlKeys: string[];
  let useFileIndex: boolean;
  let authorizedKeyCount: number;
  if (MSSQL_TYPES.has(ctx.type)) {
    const fileName = mssqlBackupFileName(snapshot.metadata);
    // A permanent property of the snapshot, not a pending index: refused.
    if (!isSinglePathComponent(fileName)) return { mode: 'unbrokered', reason: 'invalid_backup_file' };
    const fileKey = `snapshots/${snapshot.snapshotId}/files/${fileName}`;
    if (classifyBackupObjectKey(fileKey, snapshot.snapshotId)?.kind !== 'own') {
      return { mode: 'unbrokered', reason: 'invalid_backup_file' };
    }
    controlKeys = [`snapshots/${snapshot.snapshotId}/manifest.json`, fileKey];
    useFileIndex = false;
    authorizedKeyCount = controlKeys.length;
  } else {
    // Hydration already refused to build an index from the stored manifest
    // because its bytes are not the attested ones: permanent, not pending.
    if (snapshot.fileIndexStatus === 'failed' && indexFailedOnAttestation(snapshot.fileIndexError)) {
      return { mode: 'unbrokered', reason: 'manifest_differs_from_attestation' };
    }
    if (!indexMatchesAttestation(snapshot, snapshot.attestation)) {
      // Ask for a server-verified index so the next delivery attempt can be
      // brokered; this one is deferred. A complete index that was not built
      // from the manifest bytes the snapshot's attestation names is never
      // used: hydration rebuilds it (or refuses to). Queue-only, started
      // after the delivery transaction closes (no DB connection, no Redis
      // round trip while it is held); a failure to queue is logged and the
      // deferral stands.
      await deps.requestIndexHydration(snapshot.id).catch((err: unknown) => {
        console.warn('[backupStorageSessions] could not request file-index hydration', {
          snapshotDbId: snapshot.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      return {
        mode: 'unbrokered',
        reason: snapshot.fileIndexStatus === 'complete' ? 'index_attestation_mismatch' : 'index_unavailable',
      };
    }
    controlKeys = controlKeysFor(snapshot.snapshotId);
    useFileIndex = true;
    authorizedKeyCount = controlKeys.length + (await store.countIndexedFiles(snapshot.id));
  }

  const now = deps.now();
  // Measured from the claim (device_commands.executed_at), the instant the
  // stale-command reaper and the verification timeout also measure from, so
  // the session never outlives its command. The refresher runs after the
  // claim, seconds after on a heartbeat that claims several commands; the
  // mint instant is used only when there is no claim.
  const base = ctx.claimedAt ?? now;
  const deadline = new Date(Math.floor((base.getTime() + getCommandTimeoutMs(ctx.type, payload)) / 1000) * 1000);
  const expiresAt = new Date(Math.min(Math.floor((now.getTime() + STORAGE_SESSION_LEASE_MS) / 1000) * 1000, deadline.getTime()));
  if (expiresAt.getTime() <= now.getTime()) return { mode: 'unbrokered', reason: 'deadline_passed' };

  const token = deps.randomToken();
  if (!TOKEN_PATTERN.test(token)) throw new Error('storage session token generator produced an invalid token');
  if (hasSegmentedManifest(snapshot)) authorizedKeyCount += MANIFEST_SEGMENT_LIMIT;
  // Restore progress adds refresh rounds only as the deadline advances.
  const budgets = storageSessionBudgets(authorizedKeyCount, (deadline.getTime() - now.getTime()) / 1000);
  const row: StorageSessionRow = {
    id: randomUUID(),
    orgId,
    commandId: ctx.commandId,
    deviceId: ctx.deviceId,
    sourceDeviceId: snapshot.deviceId,
    snapshotId: snapshot.id,
    configId: snapshot.configId,
    storageIdentity: identity,
    scope: 'snapshot_read',
    controlKeys,
    useFileIndex,
    tokenHash: hashStorageSessionToken(token),
    generation: await store.nextGeneration(ctx.commandId),
    maxCalls: budgets.maxCalls,
    maxResolvedObjects: budgets.maxResolvedObjects,
    expiresAt,
    deadline,
    revokedAt: null,
    callCount: 0,
    resolvedObjectCount: 0,
    rateCallsAvailable: STORAGE_SESSION_CALL_BURST,
    rateObjectsAvailable: STORAGE_SESSION_OBJECT_BURST,
    rateRefilledAt: now,
  };
  await store.insertSession(row);

  const out = stripDestination(payload);
  if (REF_TYPES.has(ctx.type) || out.provider !== undefined) out.provider = 's3';
  // The canonical (provider-side) snapshot id the key set was built for.
  out.snapshotId = snapshot.snapshotId;
  out.storageSession = {
    version: STORAGE_SESSION_PROTOCOL_VERSION,
    sessionId: row.id,
    token,
    baseUrl,
    expiresAt: rfc3339(expiresAt),
    expiresIn: urlExpiresIn(expiresAt, now),
    deadline: rfc3339(deadline),
    deadlineIn: urlExpiresIn(deadline, now),
    // File restore progress advances the server deadline. The lease still
    // requires renewal and every read still checks the live command.
    ...(ctx.type === CommandTypes.BACKUP_RESTORE ? { rollingDeadline: true } : {}),
    capabilities: [...STORAGE_SESSION_CAPABILITIES],
    maxBatch: STORAGE_SESSION_MAX_BATCH,
    controlRate: storageSessionControlRate(),
  };
  return { mode: 'brokered', payload: out, snapshot };
}

function hasRefProviderMismatch(payload: Record<string, unknown>, provider: string): boolean {
  return PROVIDER_CONFIG_REF_FIELD in payload && payload.provider !== undefined && payload.provider !== provider;
}

// ── Use (agent endpoints) ───────────────────────────────────────────────────

export type StorageSessionAuthResult =
  | { ok: true; session: StorageSessionRow }
  | { ok: false; status: 401 | 403 | 404 | 410; error: string };

/** The call being authenticated; only `renew` can be exempt from a lapsed lease. */
export type StorageSessionCallOp = 'renew' | 'resolve' | 'object' | 'write';

/**
 * Authenticates one storage-session call. The caller has already passed normal
 * agent authentication; `agent` is that authenticated identity, which must be
 * the session's executing device in the session's organization. `op` is the
 * call being made; absent means no lapsed-lease exemption for a read session.
 */
export async function authenticateStorageSession(
  input: {
    sessionId: string;
    token: string | undefined | null;
    agent: { deviceId: string; orgId: string };
    op?: StorageSessionCallOp;
  },
  deps: BrokeredReadDeps = defaultBrokeredReadDeps,
): Promise<StorageSessionAuthResult> {
  if (!UUID_PATTERN.test(input.sessionId)) return { ok: false, status: 404, error: 'Unknown storage session' };
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  if (!TOKEN_PATTERN.test(token)) return { ok: false, status: 401, error: 'Missing or invalid storage session token' };

  const session = await deps.store.loadSession(input.sessionId);
  if (!session) return { ok: false, status: 404, error: 'Unknown storage session' };

  const presented = Buffer.from(hashStorageSessionToken(token), 'hex');
  const stored = Buffer.from(session.tokenHash, 'hex');
  if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) {
    return { ok: false, status: 401, error: 'Invalid storage session token' };
  }
  if (session.orgId !== input.agent.orgId || session.deviceId !== input.agent.deviceId) {
    return { ok: false, status: 403, error: 'Storage session belongs to another device' };
  }
  if (session.revokedAt) return { ok: false, status: 410, error: 'Storage session has been revoked' };
  const now = deps.now().getTime();
  if (now >= session.deadline.getTime()) {
    return { ok: false, status: 410, error: 'Storage session has expired' };
  }
  const leaseLapsed = now >= session.expiresAt.getTime();
  // A lapsed read session can only be a queued verification's renew; whether
  // it is one needs its command, checked below after the liveness check.
  const queuedRenewCandidate = leaseLapsed && input.op === 'renew' && isUnstartedReadSession(session);
  if (leaseLapsed && !isUnstartedWriteSession(session) && !queuedRenewCandidate) {
    return { ok: false, status: 410, error: 'Storage session has expired' };
  }

  // A write session is bound to its backup job, not to a command; the write
  // endpoints check the job and the snapshot id reservation on every call
  // (backupStorageWriteSessions.ensureWriteSessionLive).
  if (session.scope === 'snapshot_write') return { ok: true, session };

  const command = session.commandId ? await deps.store.loadCommand(session.commandId) : null;
  if (!command || !LIVE_COMMAND_STATUSES.has(command.status) || command.deviceId !== session.deviceId) {
    await deps.store.revokeSession(session.id, command ? `command_${command.status}` : 'command_missing');
    return { ok: false, status: 410, error: 'Storage session has ended with its command' };
  }
  if (queuedRenewCandidate && !QUEUED_RENEW_COMMAND_TYPES.has(command.type)) {
    return { ok: false, status: 410, error: 'Storage session has expired' };
  }
  return { ok: true, session };
}

/**
 * A session that has not been used yet: no charged call (call_count,
 * last_used_at), no resume and no issued URL. Shared by the write and read
 * exemptions below.
 */
function isUnusedSession(session: StorageSessionRow): boolean {
  return session.callCount === 0
    && !session.lastUsedAt
    && !session.resumedAt
    && !session.urlHorizonAt;
}

/**
 * A read session that has not been used yet, whose lapsed lease a renew may
 * re-arm (#11813) when its command is a backup_verify or backup_test_restore
 * (QUEUED_RENEW_COMMAND_TYPES, checked by authenticateStorageSession once it
 * has loaded the command).
 *
 * The agent runs verifications on their own worker lane, a bounded number at
 * a time, and a bulk verify parks the rest there before the helper sees them.
 * A parked verification reaches the helper after its 15-minute lease has
 * lapsed; until its first call the lease is not a liveness window (nothing
 * has run yet), so the session stays renewable up to its deadline. The
 * helper's first call is a renew (it renews any lease with under a third left
 * before using the session, judged on the absolute expiresAt it was
 * delivered), which grants a lease from now; from then on the lease lapses as
 * for any running session.
 *
 * Narrow on purpose: only a renew (a resolve or object call on a lapsed lease
 * is still refused), only those two command types (a restore's longer
 * deadline is not stretched), and only after revocation, the deadline, the
 * device and organization binding and the command's liveness (pending or
 * sent, on this device) have all been checked.
 */
function isUnstartedReadSession(session: StorageSessionRow): boolean {
  return session.scope === 'snapshot_read' && isUnusedSession(session);
}

/**
 * A write session that has not been used yet (#11012). Dispatch mints one for
 * every job of a schedule batch at once and the helper runs the jobs one at a
 * time, so a job parked behind a long one starts after its 15-minute lease
 * has lapsed. Until the session's first call the lease is not a liveness
 * window (nothing has run yet), so the session stays usable up to its
 * deadline. Its first call is a renew (the helper renews any lease with under
 * a third left before using the session), which grants a lease from now; from
 * then on the lease lapses as for any running session.
 *
 * Revocation and the deadline still end it (checked before this); ending the
 * job revokes it (trigger); and every write call re-checks
 * (ensureWriteSessionLive, in backupStorageWriteSessions.ts) that its backup
 * job is still pending or running and that the snapshot id reservation is
 * still reserved for that job at the session's write generation. A read
 * session has its own, narrower exemption (isUnstartedReadSession).
 *
 * Every charged call raises call_count and stamps last_used_at; a resume or
 * an issued URL leaves its own mark too. Any of them counts as used.
 */
function isUnstartedWriteSession(session: StorageSessionRow): boolean {
  return session.scope === 'snapshot_write' && isUnusedSession(session);
}

export type ResolvedObject = {
  key: string;
  method: 'GET';
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
  /** Whole seconds the URL has left, on the server clock when the answer is built. */
  expiresIn: number;
};

/**
 * Whole seconds a presigned URL has left at `now` (server clock), never
 * negative. Sent as `expiresIn` beside every URL's absolute `expiresAt`, so a
 * helper whose clock is skewed can time its cutoff from local receipt.
 */
export function urlExpiresIn(expiresAt: Date, now: Date): number {
  return Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
}

export type ResolveResult =
  | { status: 200; body: { objects: ResolvedObject[]; denied: string[] } }
  | { status: 429; retryAfterSeconds: number }
  | { status: 410; error: string };

/**
 * Exchanges exact keys for presigned GET URLs. Every distinct requested key is
 * answered exactly once, in `objects` or in `denied`, in request order.
 */
export async function resolveStorageSessionObjects(
  session: StorageSessionRow,
  requestedKeys: string[],
  deps: BrokeredReadDeps = defaultBrokeredReadDeps,
): Promise<ResolveResult> {
  const { store } = deps;
  const keys = [...new Set(requestedKeys)];
  if (session.scope !== 'snapshot_read' || !session.snapshotId) {
    return { status: 410, error: 'Storage session is not a read session' };
  }

  // Re-validate what the session was pinned to on every call: a snapshot or
  // destination that moved, disappeared or was re-pointed ends the session.
  const snapshot = await store.loadSnapshotById(session.snapshotId);
  if (snapshot && isPrivateCheckpoint(snapshot)) {
    await store.revokeSession(session.id, PRIVATE_CHECKPOINT.code);
    return { status: 410, error: PRIVATE_CHECKPOINT.error };
  }
  const destination = snapshot ? await store.resolveConfig(session.configId, session.orgId) : null;
  // Every granted key is presigned under the snapshot's recorded key root.
  const ownRoot = snapshot ? snapshotKeyRootOf(snapshot) : null;
  if (
    !snapshot
    || snapshot.orgId !== session.orgId
    || snapshot.deviceId !== session.sourceDeviceId
    || snapshot.storageIdentity !== session.storageIdentity
    || !ownRoot
    || !destination
    || destination.provider !== 's3'
    || !httpsEndpoint(destination.providerConfig)
    || normalizeStorageIdentity(destination.provider, destination.providerConfig) !== session.storageIdentity
  ) {
    await store.revokeSession(session.id, 'storage_changed');
    return { status: 410, error: 'The snapshot or its storage destination changed' };
  }

  // A snapshot that failed its integrity check since the session was minted
  // ends every session reading it, index-based or not (the verifier leaves
  // its index 'failed', so the index check below would not see it).
  if (snapshotIntegrityFailed(snapshot)) {
    await store.revokeSession(session.id, 'attestation_failed');
    return { status: 410, error: 'The snapshot did not match its integrity record' };
  }

  // An index that no longer matches the snapshot's attestation (an
  // attestation recorded after the index was built names other manifest
  // bytes, or the attestation did not match) ends the session. An index that
  // is merely being rebuilt only stops granting file keys (below).
  if (
    session.useFileIndex
    && snapshot.fileIndexStatus === 'complete'
    && !indexMatchesAttestation(snapshot, snapshot.attestation)
  ) {
    await store.revokeSession(session.id, 'index_attestation_mismatch');
    return { status: 410, error: "The snapshot's file index no longer matches its integrity record" };
  }

  const granted = new Set<string>();
  const control = new Set(session.controlKeys);
  const indexCandidates: string[] = [];
  for (const key of keys) {
    if (!key || key.length > MAX_KEY_LENGTH || key.includes('\0')) continue;
    // Manifest parts are control objects. Even a verified external origin
    // in the file index cannot authorize another snapshot's segments.
    if (/^snapshots\/[^/]+\/manifest-parts\//.test(key)) {
      if (hasSegmentedManifest(snapshot) && manifestSegmentSnapshotId(key) === snapshot.snapshotId) granted.add(key);
    } else if (control.has(key)) {
      granted.add(key);
    } else if (session.useFileIndex) {
      indexCandidates.push(key);
    }
  }

  if (indexCandidates.length > 0 && snapshot.fileIndexStatus === 'complete') {
    const members = await store.filterIndexedKeys(snapshot.id, indexCandidates, snapshot.fileIndexManifestSha256);
    const external = new Map<string, string[]>();
    for (const key of indexCandidates) {
      if (!members.has(key)) continue;
      // Index rows are grammar-checked where they are written, but a grant is
      // decided here: a row that is not a well-formed object key is never
      // granted, whichever snapshot's prefix it sits under.
      const scope = classifyBackupObjectKey(key, snapshot.snapshotId);
      if (!scope) continue;
      if (scope.kind === 'own') {
        granted.add(key);
        continue;
      }
      const list = external.get(scope.originSnapshotId) ?? [];
      list.push(key);
      external.set(scope.originSnapshotId, list);
    }
    if (external.size > 0) {
      const origins = await store.loadVerifiedOrigins(snapshot.id, [...external.keys()]);
      for (const origin of origins) {
        if (
          origin.originOrgId !== session.orgId
          || origin.originDeviceId !== session.sourceDeviceId
          || origin.originStorageIdentity !== session.storageIdentity
          // A dedupe chain never spans key roots (I4): an external ref is
          // served under the snapshot's own root only when the origin's
          // recorded root is the same one.
          || !originKeyRootAllows(ownRoot, origin.originKeyRoot)
        ) continue;
        for (const key of external.get(origin.originSnapshotId) ?? []) granted.add(key);
      }
    }
  }

  const now = deps.now();
  const budget = await store.consumeBudget(session.id, { calls: 1, objects: granted.size }, now);
  if (!budget) return { status: 410, error: 'Storage session has been revoked' };
  if (budget.kind === 'throttled') return { status: 429, retryAfterSeconds: budget.retryAfterSeconds };
  if (budget.kind === 'exhausted') {
    await store.revokeSession(session.id, 'budget_exhausted');
    return { status: 410, error: 'Storage session has used its entire resolution allowance' };
  }

  const remainingSeconds = Math.floor((session.deadline.getTime() - now.getTime()) / 1000);
  const ttl = Math.min(STORAGE_OBJECT_URL_TTL_SECONDS, remainingSeconds);
  if (ttl < 1) return { status: 410, error: 'Storage session has expired' };

  const objects: ResolvedObject[] = [];
  const denied: string[] = [];
  const expiry = new Date(now.getTime() + ttl * 1000);
  const batch = createPresignBatch(destination.providerConfig, false);
  try {
    for (const key of keys) {
      if (!granted.has(key)) {
        denied.push(key);
        continue;
      }
      const url = await deps.presignGet({ batch, providerConfig: destination.providerConfig, key: physicalKeyFor(ownRoot, key), expiresInSeconds: ttl });
      objects.push({ key, method: 'GET', url, headers: {}, expiresAt: rfc3339(expiry), expiresIn: 0 });
    }
  } finally {
    batch.destroy();
  }
  // Remaining lifetime as of the answer, after every URL has been signed.
  const answeredAt = deps.now();
  for (const o of objects) o.expiresIn = urlExpiresIn(expiry, answeredAt);
  return { status: 200, body: { objects, denied } };
}

export type RenewResult =
  | { status: 200; body: { expiresAt: string; expiresIn: number; usage?: { calls: number; resolvedObjects: number } } }
  | { status: 429; retryAfterSeconds: number }
  | { status: 410; error: string };

/**
 * Extends the lease by STORAGE_SESSION_LEASE_MS, never past the deadline.
 * Each renew is one call against the session's call budget (no objects), like
 * every other operation: a helper renews when a third of the lease is left, so
 * normal renewal is a handful of calls per hour, far inside the budget.
 */
export async function renewStorageSession(
  session: StorageSessionRow,
  deps: BrokeredReadDeps = defaultBrokeredReadDeps,
): Promise<RenewResult> {
  const now = deps.now();
  if (session.scope === 'snapshot_read' && session.snapshotId) {
    const snapshot = await deps.store.loadSnapshotById(session.snapshotId);
    if (snapshot && isPrivateCheckpoint(snapshot)) {
      await deps.store.revokeSession(session.id, PRIVATE_CHECKPOINT.code);
      return { status: 410, error: PRIVATE_CHECKPOINT.error };
    }
  }
  const target = new Date(Math.min(
    Math.floor((now.getTime() + STORAGE_SESSION_LEASE_MS) / 1000) * 1000,
    session.deadline.getTime(),
  ));
  if (target.getTime() <= now.getTime()) return { status: 410, error: 'Storage session has reached its deadline' };
  const budget = await deps.store.consumeBudget(session.id, { calls: 1, objects: 0 }, now);
  if (!budget) return { status: 410, error: 'Storage session has been revoked' };
  if (budget.kind === 'throttled') return { status: 429, retryAfterSeconds: budget.retryAfterSeconds };
  if (budget.kind === 'exhausted') {
    await deps.store.revokeSession(session.id, 'budget_exhausted');
    return { status: 410, error: 'Storage session has used its entire call allowance' };
  }
  const stored = await deps.store.extendLease(session.id, target);
  if (!stored || stored.getTime() <= now.getTime()) return { status: 410, error: 'Storage session has been revoked' };
  const clamped = new Date(Math.min(stored.getTime(), session.deadline.getTime()));
  return {
    status: 200,
    body: {
      expiresAt: rfc3339(clamped),
      expiresIn: urlExpiresIn(clamped, now),
      ...(session.scope === 'snapshot_write' && session.seedSlice ? {
        usage: { calls: budget.next.callCount, resolvedObjects: budget.next.resolvedObjectCount },
      } : {}),
    },
  };
}
