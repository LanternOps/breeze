import { z } from 'zod';
import { hasSlaTarget, SLA_EMPTY_SCOPE_MESSAGE } from '../../services/backupSlaSummary';
import { BACKUP_HEALTH_SORTS, EXTERNAL_BACKUP_STATUSES, RESTORE_TARGET_PATH_MAX_LENGTH, coerceS3EndpointUrl, deriveS3RegionFromEndpoint, optionalQueryBoolean, HYPERV_BACKUP_METHODS } from '@breeze/shared';
import {
  backupRetentionSchema as sharedBackupRetentionSchema,
  backupRetentionUpdateSchema as sharedBackupRetentionUpdateSchema,
  backupScheduleSchema as sharedBackupScheduleSchema,
  backupDestinationPrefixReasonMessage,
  normalizeBackupDestinationPrefix,
} from '@breeze/shared/validators';
import { drRestoreConfigSchema } from '../../services/drBareMetalRebuildStep';
// Pool-free leaf (imports only zod) — this module must stay pool-free at load.
import { hypervOptionsSchema, isAbsoluteRebuildPath } from '../../services/bareMetalRebuildSchemas';
import { BACKUP_HEALTH_MAX_LIMIT } from '../../services/backupHealthCursor';
// Pool-free leaf (secretCrypto only).
import { findCiphertextShapedValue } from '../../services/backupProviderConfigSealing';
import {
  isSupportedLocalStorePath,
  localDestinationTargetError,
  LOCAL_STORE_PATH_UNSUPPORTED_MESSAGE,
  SMB_VAULT_UNSUPPORTED_MESSAGE,
} from '../../services/localStoreTargets';

export const idParamSchema = z.object({ id: z.string().guid() });
export const deviceIdParamSchema = z.object({ deviceId: z.string().guid() });
export const snapshotIdParamSchema = z.object({ snapshotId: z.string().guid() });

const queryBoolean = z.preprocess((value) => {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return value;
}, z.boolean());

/**
 * Validates s3-provider details and reports missing bucket/region.
 * Region may be omitted when it can be derived from the endpoint
 * (e.g. s3.us-west-004.backblazeb2.com) — S3-compatible providers like
 * Backblaze B2 reject requests signed with a mismatched region, so a
 * blanket default is never safe. Returns the resolved region so callers
 * can persist it.
 *
 * Also validates and normalizes the destination key prefix
 * (`normalizeBackupDestinationPrefix`, #7081). Callers persist the returned
 * `prefix` (and drop the key when it is null) so a stored prefix is always in
 * normalized form.
 *
 * On an update, pass the stored prefix as `storedPrefix`: a stored prefix the
 * update leaves unchanged is not re-validated (`keepStoredPrefix: true`, the
 * caller leaves it as is), so an edit to another field of a destination saved
 * before validation existed is not refused. A new or changed prefix always
 * is. Backups to a destination whose stored prefix is invalid are refused at
 * mint (`invalid_destination_prefix`), never written to the bucket root.
 */
export function validateS3Details(
  details: Record<string, unknown>,
  opts: { storedPrefix?: unknown } = {},
): {
  error: string | null;
  region: string | null;
  endpoint: string | undefined;
  prefix: string | null;
  keepStoredPrefix?: true;
} {
  const bucket = typeof details.bucket === 'string' ? details.bucket.trim() : '';
  if (!bucket) {
    return { error: 'S3 bucket is required', region: null, endpoint: undefined, prefix: null };
  }
  const normalizedPrefix = normalizeBackupDestinationPrefix(details.prefix);
  const keepStoredPrefix = !normalizedPrefix.ok
    && 'storedPrefix' in opts
    && opts.storedPrefix !== undefined
    && details.prefix === opts.storedPrefix;
  if (!normalizedPrefix.ok && !keepStoredPrefix) {
    return {
      error: `Invalid key prefix: ${backupDestinationPrefixReasonMessage(normalizedPrefix.reason)}`,
      region: null,
      endpoint: undefined,
      prefix: null,
    };
  }
  const prefix = normalizedPrefix.ok ? normalizedPrefix.prefix : null;
  const keep = keepStoredPrefix ? { keepStoredPrefix: true as const } : {};
  const explicitRegion = typeof details.region === 'string' ? details.region.trim() : '';
  const endpoint = typeof details.endpoint === 'string' ? details.endpoint : undefined;

  // Reject an endpoint the AWS SDK can't parse *before* it's persisted —
  // otherwise it survives into a stored config and only surfaces later as an
  // opaque `TypeError: Invalid URL` from deep inside @smithy/core's endpoint
  // resolver the first time something calls S3 with it (Sentry BREEZE-P).
  //
  // The coerced value is RETURNED so callers persist the normalized form.
  // Storing the raw string instead would leave every consumer responsible for
  // re-coercing it, and the Go agent (agent/internal/backup/providers/s3.go)
  // does NOT — it passes providerConfig.endpoint to the AWS Go SDK verbatim.
  // A scheme-less endpoint would then pass this API's own connectivity test
  // while every real backup run kept failing on the device: a green test that
  // lies. Normalize once, here, at the boundary.
  let normalizedEndpoint: string | undefined;
  if (endpoint !== undefined) {
    try {
      normalizedEndpoint = coerceS3EndpointUrl(endpoint);
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : 'S3 endpoint is not a valid URL',
        region: null,
        endpoint: undefined,
        prefix,
        ...keep,
      };
    }
  }

  const region = explicitRegion || deriveS3RegionFromEndpoint(endpoint);
  if (!region) {
    return {
      error: 'S3 region is required (set it explicitly or use an endpoint that includes it, e.g. s3.us-west-004.backblazeb2.com)',
      region: null,
      endpoint: normalizedEndpoint,
      prefix,
      ...keep,
    };
  }
  return { error: null, region, endpoint: normalizedEndpoint, prefix, ...keep };
}

/**
 * Canonicalizes S3 credential field names to accessKey/secretKey — the ONLY
 * spelling the Go agent reads (agent/cmd/breeze-backup/exec_backup.go). This
 * API's own S3 config validator/connectivity probe (buildS3StorageClient in
 * services/backupSnapshotStorage.ts) has long accepted the AWS-idiomatic
 * accessKeyId/secretAccessKey spelling too, so a config saved under only
 * that spelling validated, persisted, and dispatched — then every upload on
 * the agent ran with empty credentials, falling through to the SDK's
 * default credential chain and stalling on IMDS/DNS (#6511).
 *
 * Mutates `details` in place (matching the region/endpoint normalization
 * this file already does at the same call sites) so whichever spelling was
 * submitted ends up stored under the canonical name. Canonical values win
 * when both spellings are present. A no-op when neither alt field exists.
 */
export function canonicalizeS3CredentialFields(details: Record<string, unknown>): void {
  const accessKey =
    (typeof details.accessKey === 'string' && details.accessKey) ||
    (typeof details.accessKeyId === 'string' ? details.accessKeyId : undefined);
  const secretKey =
    (typeof details.secretKey === 'string' && details.secretKey) ||
    (typeof details.secretAccessKey === 'string' ? details.secretAccessKey : undefined);

  if (accessKey !== undefined) details.accessKey = accessKey;
  if (secretKey !== undefined) details.secretKey = secretKey;
  delete details.accessKeyId;
  delete details.secretAccessKey;
}

// A destination setting can't be submitted in the stored (sealed) format:
// the server would open it as if it had sealed it itself. See
// findCiphertextShapedValue.
const DETAILS_IN_STORED_FORMAT_MESSAGE = 'Destination settings cannot contain values in the internal encrypted format';

export const configSchema = z.object({
  name: z.string().min(1),
  provider: z.enum(['s3', 'local']),
  enabled: z.boolean().optional(),
  encryption: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  details: z.record(z.string(), z.any()).refine(
    (val) => JSON.stringify(val).length <= 65536,
    { message: 'Object too large (max 64KB)' }
  ).refine(
    (val) => findCiphertextShapedValue(val) === null,
    { message: DETAILS_IN_STORED_FORMAT_MESSAGE }
  ).optional()
}).superRefine((data, ctx) => {
  const targetError = localDestinationTargetError(data.provider, data.details);
  if (targetError) {
    ctx.addIssue({ code: 'custom', message: targetError, path: ['details', 'path'] });
  }
  if (data.provider !== 's3') return;
  const { error } = validateS3Details(data.details ?? {});
  if (error) {
    ctx.addIssue({ code: 'custom', message: error, path: ['details'] });
  }
});

export const configUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  encryption: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  details: z.record(z.string(), z.any()).refine(
    (val) => JSON.stringify(val).length <= 65536,
    { message: 'Object too large (max 64KB)' }
  ).refine(
    (val) => findCiphertextShapedValue(val) === null,
    { message: DETAILS_IN_STORED_FORMAT_MESSAGE }
  ).optional()
});

export const policyTargetsSchema = z.object({
  deviceIds: z.array(z.string()).optional(),
  siteIds: z.array(z.string()).optional(),
  groupIds: z.array(z.string()).optional()
});

export const policyScheduleSchema = sharedBackupScheduleSchema;

export const policyRetentionSchema = sharedBackupRetentionSchema;

export const policySchema = z.object({
  name: z.string().min(1),
  configId: z.string().min(1),
  enabled: z.boolean().optional(),
  targets: policyTargetsSchema.optional(),
  schedule: policyScheduleSchema,
  retention: policyRetentionSchema.optional()
});

export const policyUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  configId: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  targets: policyTargetsSchema.partial().optional(),
  schedule: policyScheduleSchema.partial().optional(),
  retention: sharedBackupRetentionUpdateSchema.optional()
});

export const jobListSchema = z.object({
  // The real backup_status enum values, plus the two legacy misspellings
  // ('queued'/'canceled') this schema has always accepted, kept so an existing
  // caller does not start 400ing. They are NOT enum members — the list route
  // maps them to 'pending'/'cancelled' before building the condition, because
  // passing one through to a pgEnum comparison makes Postgres raise
  // `invalid input value for enum backup_status` (a 500, not an empty list).
  status: z.enum([
    'pending', 'running', 'completed', 'completed_with_errors', 'failed', 'cancelled', 'partial',
    'queued', 'canceled',
  ]).optional(),
  device: z.string().optional(),
  deviceId: z.string().optional(),
  date: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional()
});

export const snapshotListSchema = z.object({
  deviceId: z.string().optional(),
  configId: z.string().optional(),
  // Bare-metal recovery W04a: the recovery-creation panel needs "which
  // snapshots CAN start a bare-metal recovery" without pulling every
  // snapshot and filtering client-side.
  bareMetalRestorable: optionalQueryBoolean,
});

export const snapshotProtectionReasonSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});

export const snapshotImmutabilityApplySchema = snapshotProtectionReasonSchema.extend({
  immutableDays: z.number().int().min(1).max(3650).optional(),
  extendUntil: z.string().datetime({ offset: true }).optional(),
  enforcement: z.enum(['application', 'provider']).default('application'),
}).superRefine((value, ctx) => {
  if (!value.immutableDays && !value.extendUntil) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['immutableDays'],
      message: 'immutableDays or extendUntil is required',
    });
  }
});

export const usageHistoryQuerySchema = z.object({
  days: z.coerce.number().int().min(3).max(90).optional()
});

/**
 * Confirmation fields every privileged-restore request may carry
 * (routes/backup/restoreIntegrityGate.ts): a step-up grant for operation
 * `backup_unattested_restore`, or — only on a deployment running with
 * two-factor authentication disabled — an explicit confirmation.
 */
export const restoreIntegrityConfirmationFields = {
  stepUpGrant: z.string().uuid().optional(),
  confirmUnattestedRestore: z.boolean().optional(),
};

export const restoreSchema = z.object({
  ...restoreIntegrityConfirmationFields,
  snapshotId: z.string().min(1),
  deviceId: z.string().min(1).optional(),
  targetPath: z.string().max(RESTORE_TARGET_PATH_MAX_LENGTH).optional(),
  /**
   * #12638: the operator asked to write the files back over their originals.
   * A target that is a volume root (`C:\`, `/`, a share root) needs it; see
   * isVolumeRootRestoreTarget. The backup helper also refuses, without it,
   * any target whose destinations would land on an original.
   */
  allowOverwriteOriginals: z.boolean().optional(),
  selectedPaths: z.array(z.string().max(4096)).max(10_000).optional(),
  restoreType: z.enum(['full', 'selective']).default('full'),
}).superRefine((value, ctx) => {
  if (value.allowOverwriteOriginals && !value.targetPath?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'allowOverwriteOriginals needs a targetPath: a restore to the staging folder never overwrites anything',
      path: ['allowOverwriteOriginals'],
    });
  }
  if (value.restoreType === 'selective' && (!value.selectedPaths || value.selectedPaths.length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'selectedPaths is required for selective restores',
      path: ['selectedPaths'],
    });
  }
});

export const restoreListSchema = z.object({
  deviceId: z.string().optional(),
  snapshotId: z.string().optional(),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'partial', 'cancelled']).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const verificationRunSchema = z.object({
  deviceId: z.string().min(1),
  backupJobId: z.string().min(1).optional(),
  snapshotId: z.string().min(1).optional(),
  verificationType: z.enum(['integrity', 'test_restore']).optional(),
});

export const verificationListSchema = z.object({
  deviceId: z.string().optional(),
  backupJobId: z.string().optional(),
  verificationType: z.enum(['integrity', 'test_restore']).optional(),
  status: z.enum(['pending', 'running', 'passed', 'failed', 'partial']).optional(),
  /** Failed and partial checks that no later passed check of the same device and kind has replaced. */
  currentFailures: queryBoolean.optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional()
});

export const backupHealthQuerySchema = z.object({
  refresh: queryBoolean.optional()
});

/** Comma-separated enum list in a query string: `?health=critical,warning`. */
const csvEnum = <T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess(
    (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : v),
    z.array(z.enum(values)).min(1),
  );

export const backupHealthDevicesQuerySchema = z.object({
  orgId: z.string().uuid().optional(),
  source: csvEnum(['breeze', 'provider'] as const).optional(),
  health: csvEnum(['healthy', 'warning', 'critical', 'unknown'] as const).optional(),
  status: csvEnum([...EXTERNAL_BACKUP_STATUSES] as unknown as [string, ...string[]]).optional(),
  /** The last result and the age of the newest backup, as the summary counts them (`byStatus`, `byRecency`). */
  lastStatus: csvEnum([...EXTERNAL_BACKUP_STATUSES] as unknown as [string, ...string[]]).optional(),
  recency: csvEnum(['under_24h', 'under_48h', 'over_48h', 'never'] as const).optional(),
  withBackup: queryBoolean.optional(),
  search: z.string().trim().max(200).optional(),
  cursor: z.string().max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(BACKUP_HEALTH_MAX_LIMIT).optional(),
  /** Without it the rows come by name, and `order` changes nothing. */
  sort: z.enum(BACKUP_HEALTH_SORTS).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});

export const recoveryReadinessQuerySchema = z.object({
  refresh: queryBoolean.optional(),
  deviceId: z.string().optional()
});

// ── Encryption key schemas ───────────────────────────────────────────────────

export const createEncryptionKeySchema = z.object({
  name: z.string().min(1).max(200),
  keyType: z.enum(['aes_256', 'rsa_2048']).default('aes_256'),
  publicKeyPem: z.string().optional(),
  encryptedPrivateKey: z.string().trim().min(16).max(65536),
  keyHash: z.string().min(16).max(128),
});

export const rotateEncryptionKeySchema = z.object({
  newKeyHash: z.string().min(16).max(128),
  newPublicKeyPem: z.string().optional(),
  newEncryptedPrivateKey: z.string().trim().min(16).max(65536),
});

// ── Extended policy schemas (GFS, legal hold, bandwidth) ─────────────────────

export const gfsConfigSchema = z.object({
  daily: z.number().int().min(1).max(365).optional(),
  weekly: z.number().int().min(1).max(52).optional(),
  monthly: z.number().int().min(1).max(120).optional(),
  yearly: z.number().int().min(1).max(10).optional(),
  weeklyDay: z.number().int().min(0).max(6).optional(),
});

export const extendedPolicySchema = policySchema.extend({
  gfsConfig: gfsConfigSchema.optional(),
  legalHold: z.boolean().optional(),
  legalHoldReason: z.string().max(500).optional(),
  bandwidthLimitMbps: z.number().int().min(1).max(10000).optional(),
  backupWindowStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  backupWindowEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  priority: z.number().int().min(1).max(100).optional(),
});

export const extendedPolicyUpdateSchema = policyUpdateSchema.extend({
  gfsConfig: gfsConfigSchema.optional(),
  legalHold: z.boolean().optional(),
  legalHoldReason: z.string().max(500).optional(),
  bandwidthLimitMbps: z.number().int().min(1).max(10000).optional(),
  backupWindowStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  backupWindowEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  priority: z.number().int().min(1).max(100).optional(),
});

// ── BMR / Recovery Token schemas ────────────────────────────────────

// The recovery helper reads `targetPaths` (top level, or under
// `providerConfig`) as an object mapping an original path — a file, or a
// folder covering everything below it — to its target on the recovery
// machine. Older helpers silently ignored any other shape and restored in
// place, so anything else is refused here (#12650). Absent or null = none.
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function targetPathsShapeIssue(value: unknown, where: string): string | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    return `${where} must be an object mapping original paths to target paths, e.g. {"/home": "/restore/home"}`;
  }
  for (const [source, target] of Object.entries(value)) {
    if (!source.trim() || typeof target !== 'string' || !target.trim()) {
      return `${where} entry "${source}" must map a non-empty original path to a non-empty target path string`;
    }
  }
  return null;
}

export const bmrCreateTokenSchema = z.object({
  ...restoreIntegrityConfirmationFields,
  snapshotId: z.string().guid(),
  restoreType: z.enum(['full', 'selective', 'bare_metal']),
  targetConfig: z
    .record(z.string(), z.any())
    .refine((val) => JSON.stringify(val).length <= 65536, {
      message: 'targetConfig too large (max 64KB)',
    })
    .superRefine((val, ctx) => {
      const top = targetPathsShapeIssue(val.targetPaths, 'targetConfig.targetPaths');
      if (top) ctx.addIssue({ code: 'custom', path: ['targetPaths'], message: top });
      if (isPlainObject(val.providerConfig)) {
        const nested = targetPathsShapeIssue(
          val.providerConfig.targetPaths,
          'targetConfig.providerConfig.targetPaths',
        );
        if (nested) ctx.addIssue({ code: 'custom', path: ['providerConfig', 'targetPaths'], message: nested });
      }
    })
    .optional(),
  expiresInHours: z.number().int().min(1).max(168).default(24),
});

// The snapshot integrity protocol the recovery client implements (2 = checks
// every restored byte against the snapshot attestation). Optional in the
// schema so an older client gets an actionable refusal, not a 400.
const recoveryIntegrityProtocolVersion = z.number().int().min(0).max(1000).optional();

export const bmrAuthenticateSchema = z.object({
  token: z.string().min(1),
  capabilities: z.array(z.string().min(1).max(64)).max(16).optional(),
  integrityProtocolVersion: recoveryIntegrityProtocolVersion,
  // #12566: the session renewal credential a previous successful sign-in
  // with this token returned. Optional; it only selects the rate-limit bucket.
  sessionRenewal: z.string().min(1).max(128).optional(),
});

export const bmrRecoveryDownloadSchema = z.object({
  token: z.string().min(1),
  path: z.string().min(1).max(4096),
});

// Recovery-token-authenticated (not session-authenticated): the shipped
// run-recovery.sh/.ps1 launch script only ever holds the plaintext recovery
// token, the same credential /bmr/recover/authenticate already accepts —
// there is no user session to gate this behind requirePermission the way
// /bmr/signing-key and /bmr/media/:id/signature are.
export const bmrRecoveryBinarySignatureSchema = z.object({
  token: z.string().min(1),
  platform: z.enum(['linux', 'windows']),
  architecture: z.string().min(1).max(20),
});

// ── Bare-metal recovery schemas (W04a) ──────────────────────────────

export const bmrRecoveryCreateSchema = z.object({
  ...restoreIntegrityConfirmationFields,
  snapshotId: z.string().guid(),
  identity: z.enum(['original', 'new']).default('original'),
});

// W05a: POST /bmr/recoveries/:id/cancel — body is optional.
export const bmrRecoveryCancelSchema = z
  .object({
    reason: z.string().trim().min(1).max(500).optional(),
    /** A recovery whose code was used meanwhile goes on: answered with `invalid_state`. */
    onlyIfNotBegun: z.boolean().optional(),
  })
  .default({});

export const bmrRecoveryListSchema = z.object({
  deviceId: z.string().guid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

// Deliberately generous bound (1..32): the code is normalized/validated by
// normalizeRecoveryCode() regardless of exact input shape (dashes, spaces,
// case), so this schema only needs to keep the request body itself small.
export const bmrExchangeSchema = z.object({
  code: z.string().min(1).max(32),
  capabilities: z.array(z.string().min(1).max(64)).max(16).optional(),
  // #5629: the recovery console's own version, so the server can refuse a
  // too-old ISO before the one-time code is claimed. Optional — media that
  // predates this field is still gated only by the console after exchange.
  helperVersion: z.string().min(1).max(64).optional(),
  // W07a: the OS the recovery media boots, so a code issued for the other
  // platform is refused (409 media_platform_mismatch) before it is claimed.
  mediaPlatform: z.enum(['linux', 'windows']).optional(),
  integrityProtocolVersion: recoveryIntegrityProtocolVersion,
});

// W09a (#6464) Task 6: bound the agent-reported `result` payload so an
// unbounded or malformed report never reaches the handler. 768 KiB matches
// the agent's own total-body bound (see Part 0 "Bounded reporting") so a
// maximally-sized agent report is never rejected by the server, while
// `failedFilesSample` is capped independently at 50 entries — the agent
// itself only ever samples up to that many, so a larger array indicates a
// non-conforming or malicious client.
const bmrProgressResultSchema = z
  .any()
  .superRefine((value, ctx) => {
    if (JSON.stringify(value ?? null).length > 768 * 1024) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'result payload too large (max 768KB serialized)' });
    }
  })
  .refine(
    (value) => {
      if (!value || typeof value !== 'object' || !('failedFilesSample' in value)) return true;
      const sample = (value as Record<string, unknown>).failedFilesSample;
      return Array.isArray(sample) && sample.length <= 50 && sample.every((entry) => typeof entry === 'string' && entry.length <= 4096);
    },
    { message: 'failedFilesSample must be at most 50 string entries of at most 4096 characters each' },
  );

export const bmrProgressSchema = z.object({
  token: z.string().min(1),
  status: z.enum(['media_booted', 'planned', 'restoring', 'validated', 'rebooted', 'failed', 'refused']),
  target: z.record(z.string(), z.any()).optional(),
  plan: z.any().optional(),
  result: bmrProgressResultSchema.optional(),
  reason: z.string().max(2000).optional(),
  warnings: z.array(z.string().max(2000)).max(64).optional(),
});

export const bmrTokenListSchema = z.object({
  status: z.enum(['active', 'authenticated', 'used', 'expired', 'revoked']).optional(),
  deviceId: z.string().guid().optional(),
  snapshotId: z.string().guid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const bmrCompleteSchema = z.object({
  token: z.string().min(1),
  result: z.object({
    status: z.enum(['completed', 'failed', 'partial']),
    filesRestored: z.number().int().optional(),
    bytesRestored: z.number().refine(Number.isInteger, 'expected integer').optional(),
    stateApplied: z.boolean().optional(),
    driversInjected: z.number().int().optional(),
    validated: z.boolean().optional(),
    // D14: a completion report for a large recovery hit the global 1MB
    // body-size limit ("Request body too large") over an unbounded warnings
    // array — one 10,047-file bare-metal recovery sent ~9,900 entries. The
    // agent-side helper is being capped at 51 entries, but the API contract
    // needs its own hard ceiling independent of any given agent build: 200
    // entries x 2000 chars is a generous multiple of that intended cap while
    // keeping the worst case comfortably bounded.
    warnings: z.array(z.string().max(2000)).max(200).optional(),
    error: z.string().optional(),
    // Per-file restore failures in a partially-successful recovery, mirroring
    // errorCount on the ordinary backup-result path (resultSchemas.ts). Optional
    // and omitted (not zero) by an agent that doesn't report it.
    failedFiles: z.number().int().nonnegative().optional(),
    // Stable, machine-readable outcome reason from the recovery helper:
    // `system_state_requires_rebuild` when a Windows recovery restored files
    // only (system state is applied by a bare-metal rebuild), or an integrity
    // check code. Omitted by helpers that predate it.
    code: z.string().max(64).optional(),
  }),
});

export const bmrMediaCreateSchema = z.object({
  tokenId: z.string().guid(),
  platform: z.enum(['linux', 'darwin', 'windows']),
  architecture: z.enum(['amd64', 'arm64']),
});

export const bmrMediaListSchema = z.object({
  tokenId: z.string().guid().optional(),
  snapshotId: z.string().guid().optional(),
  status: z.enum(['pending', 'building', 'ready', 'ready_signed', 'legacy_unsigned', 'failed', 'expired']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

// Restore-as-VM (W05a): two engines behind one route. `hyperv` is the
// existing Hyper-V path (fields verbatim); `rebuild` drives the rebuild
// engine on a helper host of the snapshot's platform (Linux or Windows) and
// produces a VHDX. The rebuild variant is strict
// and carries NO `identity` field — the server always creates the recovery
// with `identity: 'new'` (spec §9: a rehearsal image can never resume the
// production identity), so a client cannot even ask.
const bmrVmRestoreHypervSchema = z.object({
  ...restoreIntegrityConfirmationFields,
  engine: z.literal('hyperv'),
  snapshotId: z.string().guid(),
  targetDeviceId: z.string().guid(),
  hypervisor: z.literal('hyperv'),
  vmName: z.string().min(1).max(200),
  switchName: z.string().min(1).max(200).optional(),
  vmSpecs: z
    .object({
      memoryMb: z.number().int().min(512).optional(),
      cpuCount: z.number().int().min(1).optional(),
      diskSizeGb: z.number().int().min(1).optional(),
    })
    .optional(),
});

export const rebuildVhdxOutputPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (p) => isAbsoluteRebuildPath(p) && p.toLowerCase().endsWith('.vhdx'),
    'absolute .vhdx path required (POSIX or a Windows drive letter, no UNC)',
  );

const bmrVmRestoreRebuildSchema = z
  .object({
    ...restoreIntegrityConfirmationFields,
    engine: z.literal('rebuild'),
    snapshotId: z.string().guid(),
    rebuildHostDeviceId: z.string().guid(),
    outputPath: rebuildVhdxOutputPathSchema,
    imageSizeGb: z.number().int().min(1).optional(),
    // W06d: create a Hyper-V VM after the rebuild — Windows rebuild hosts only
    // (400 hyperv_requires_windows_host otherwise, checked where the host is known).
    hyperv: hypervOptionsSchema,
  })
  .strict();

// zod 4 does not apply a `.default()` on the discriminator when the key is
// absent (the union matches on the raw value first), so the legacy Hyper-V
// payload — every existing wizard/tool/integration caller sends no `engine`
// — is defaulted in a preprocess step instead.
export const bmrVmRestoreSchema = z.preprocess(
  (value) =>
    value && typeof value === 'object' && !Array.isArray(value) && !('engine' in value)
      ? { ...(value as Record<string, unknown>), engine: 'hyperv' }
      : value,
  z.discriminatedUnion('engine', [bmrVmRestoreHypervSchema, bmrVmRestoreRebuildSchema]),
);
export type BmrVmRestoreInput = z.infer<typeof bmrVmRestoreSchema>;

export const instantBootSchema = z.object({
  ...restoreIntegrityConfirmationFields,
  snapshotId: z.string().guid(),
  targetDeviceId: z.string().guid(),
  vmName: z.string().min(1).max(200),
  vmSpecs: z
    .object({
      memoryMb: z.number().int().min(512).optional(),
      cpuCount: z.number().int().min(1).optional(),
      diskSizeGb: z.number().int().min(10).optional(),
    })
    .optional(),
});

// ── Hyper-V VM backup schemas ─────────────────────────────────────────

export const hypervBackupSchema = z.object({
  deviceId: z.string().guid(),
  vmName: z.string().min(1).max(256),
  consistencyType: z.enum(['application', 'crash']).default('application'),
  // #13125 W07a: omitted = the device policy's method. An explicit
  // `checkpoint` for an organization the rollout flag does not allow is
  // refused (409 hyperv_checkpoint_disabled), never silently exported.
  method: z.enum(HYPERV_BACKUP_METHODS).optional(),
});

export const hypervRestoreSchema = z.object({
  ...restoreIntegrityConfirmationFields,
  deviceId: z.string().guid(),
  snapshotId: z.string().guid(),
  vmName: z.string().min(1).max(256).optional(),
  generateNewId: z.boolean().default(true),
});

export const hypervCheckpointSchema = z.object({
  action: z.enum(['create', 'delete', 'apply']),
  checkpointName: z.string().max(256).optional(),
});

export const hypervVmStateSchema = z.object({
  state: z.enum(['start', 'stop', 'force_stop', 'pause', 'resume', 'save']),
});

export const hypervVmListSchema = z.object({
  deviceId: z.string().guid().optional(),
  state: z.string().optional(),
});

// ── SLA config schemas ─────────────────────────────────────────────────────

const seedOverdueGraceDays = z.number().int().min(1).max(365).optional();

export const slaConfigCreateSchema = z.object({
  name: z.string().min(1).max(200),
  rpoTargetMinutes: z.number().int().min(1),
  rtoTargetMinutes: z.number().int().min(1),
  seedOverdueGraceDays,
  targetDevices: z.array(z.string().guid()).optional(),
  targetGroups: z.array(z.string().guid()).optional(),
  alertOnBreach: z.boolean().optional(),
  isActive: z.boolean().optional(),
}).refine((v) => hasSlaTarget(v.targetDevices, v.targetGroups), {
  // An SLA that targets nothing measures nothing (#12335). There is no
  // "all devices" scope: the worker only evaluates the listed devices/groups.
  message: SLA_EMPTY_SCOPE_MESSAGE,
  path: ['targetDevices'],
});

export const slaConfigUpdateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  rpoTargetMinutes: z.number().int().min(1).optional(),
  rtoTargetMinutes: z.number().int().min(1).optional(),
  seedOverdueGraceDays,
  targetDevices: z.array(z.string().guid()).optional(),
  targetGroups: z.array(z.string().guid()).optional(),
  alertOnBreach: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

export const slaEventsQuerySchema = z.object({
  configId: z.string().guid().optional(),
  deviceId: z.string().guid().optional(),
  eventType: z.string().optional(),
  /** Not resolved yet, or resolved. Without it: both. */
  state: z.enum(['open', 'resolved']).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

// ── DR plan schemas ────────────────────────────────────────────────────────

// In every DR plan and group body, `null` clears an optional value and an
// omitted key leaves it as it is.
const drPlanDescriptionSchema = z.string().max(2000).nullable().optional();
const drPlanTargetMinutesSchema = z.number().int().min(1).nullable().optional();

export const drGroupCreateSchema = z.object({
  name: z.string().min(1).max(200),
  sequence: z.number().int().min(0).optional(),
  dependsOnGroupId: z.string().guid().nullable().optional(),
  devices: z.array(z.string().guid()).optional(),
  restoreConfig: drRestoreConfigSchema.optional(),
  estimatedDurationMinutes: z.number().int().min(0).nullable().optional(),
});

/** Most groups one plan-create request may carry. */
export const DR_PLAN_CREATE_GROUPS_MAX = 200;

/**
 * A group sent together with its new plan. No group has an id yet, so the
 * predecessor is named by its position in the same list. Strict, so a
 * `dependsOnGroupId` sent here is refused instead of dropped.
 */
const drPlanCreateGroupSchema = drGroupCreateSchema
  .omit({ dependsOnGroupId: true })
  .extend({ dependsOnIndex: z.number().int().min(0).nullable().optional() })
  .strict();

export const drPlanCreateSchema = z.object({
  name: z.string().min(1).max(200),
  description: drPlanDescriptionSchema,
  rpoTargetMinutes: drPlanTargetMinutesSchema,
  rtoTargetMinutes: drPlanTargetMinutesSchema,
  groups: z.array(drPlanCreateGroupSchema).max(DR_PLAN_CREATE_GROUPS_MAX).optional(),
}).superRefine((plan, ctx) => {
  plan.groups?.forEach((group, index) => {
    if (typeof group.dependsOnIndex === 'number' && group.dependsOnIndex >= index) {
      ctx.addIssue({
        code: 'custom',
        message: 'dependsOnIndex must be the position of an earlier group in this request',
        path: ['groups', index, 'dependsOnIndex'],
      });
    }
  });
});

export const drPlanUpdateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: drPlanDescriptionSchema,
  status: z.enum(['draft', 'active', 'archived']).optional(),
  rpoTargetMinutes: drPlanTargetMinutesSchema,
  rtoTargetMinutes: drPlanTargetMinutesSchema,
});

export const drGroupUpdateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  sequence: z.number().int().min(0).optional(),
  dependsOnGroupId: z.string().guid().nullable().optional(),
  devices: z.array(z.string().guid()).optional(),
  restoreConfig: drRestoreConfigSchema.optional(),
  estimatedDurationMinutes: z.number().int().min(0).nullable().optional(),
});

export const drExecutionTriggerSchema = z.object({
  executionType: z.enum(['rehearsal', 'failover', 'failback']),
  // The `updatedAt` of the plan the caller read. A plan changed since then is not started.
  updatedAt: z.string().datetime({ offset: true }).optional(),
});

export const drExecutionsQuerySchema = z.object({
  planId: z.string().guid().optional(),
  status: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  // The `page.nextCursor` of an earlier answer: go on with the executions older than that page.
  cursor: z.string().min(1).max(512).optional(),
});

// ── Local vault schemas ─────────────────────────────────────────────────────

// SMB share vaults and vaults on a network share are not supported (see
// services/localStoreTargets.ts); the vault service refuses them as well.
const vaultTypeSchema = z.enum(['local', 'usb'], {
  error: (issue) => (issue.input === 'smb' ? SMB_VAULT_UNSUPPORTED_MESSAGE : undefined),
});

export const vaultCreateSchema = z.object({
  deviceId: z.string().guid(),
  vaultPath: z.string().min(1).max(1024)
    .refine(val => !val.includes('..'), { message: 'Path traversal not allowed' })
    .refine(val => !val.includes('\0'), { message: 'Null bytes not allowed in path' })
    .refine(val => isSupportedLocalStorePath(val), { message: LOCAL_STORE_PATH_UNSUPPORTED_MESSAGE }),
  vaultType: vaultTypeSchema.default('local'),
  retentionCount: z.number().int().min(1).max(100).default(3),
});

export const vaultUpdateSchema = z.object({
  vaultPath: z.string().min(1).max(1024)
    .refine(val => isSupportedLocalStorePath(val), { message: LOCAL_STORE_PATH_UNSUPPORTED_MESSAGE })
    .optional(),
  vaultType: vaultTypeSchema.optional(),
  retentionCount: z.number().int().min(1).max(100).optional(),
  isActive: z.boolean().optional(),
});

export const vaultListSchema = z.object({
  deviceId: z.string().guid().optional(),
});

export const vaultSyncSchema = z.object({
  snapshotId: z.string().min(1).max(200).optional(),
});
