import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, inArray, lt } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import {
  backupConfigs,
  backupJobs,
  backupSnapshots,
  devices,
  recoveryMediaArtifacts,
  recoveryTokens,
  restoreJobs,
} from '../db/schema';
import { getGithubReleasePageUrl, getPairedBinariesVersion } from './binarySource';
import { getSecretDerivedKeyMaterials } from './secretCrypto';
import { snapshotRequiresMembershipCapability } from './recoveryCapabilities';

export const BMR_BOOTSTRAP_VERSION = 1;
// The recovery helper ships with the agent binaries, so a server-only image
// (paired with an older binaries release) must require that release's helper,
// not its own server version — otherwise every recovery ISO it serves is
// rejected as too old. Full-release images: pairing empty, unchanged.
export const BMR_MIN_HELPER_VERSION =
  getPairedBinariesVersion() ??
  (process.env.BREEZE_VERSION ||
    process.env.BINARY_VERSION ||
    '0.5.0');

// Parse a helper version exactly like the recovery console's parseVersion
// (agent/internal/recoveryconsole/console.go): strip one leading "v", split
// on ".", and treat any non-integer component (e.g. "1-rc1", "dev") as 0.
function parseHelperVersion(value: string): number[] {
  return value
    .trim()
    .replace(/^v/, '')
    .split('.')
    .map((part) => {
      const trimmed = part.trim();
      if (!/^[+-]?\d+$/.test(trimmed)) return 0;
      const n = Number.parseInt(trimmed, 10);
      // Go's Atoi errors (→ 0) on int64 overflow; treat anything past the
      // safe-integer range the same way rather than as a huge number.
      return Number.isSafeInteger(n) ? n : 0;
    });
}

// #5629: the exchange route refuses a too-old helper BEFORE claiming the
// one-time code. This must agree case-for-case with the console's own
// post-exchange versionAtLeast check — if the server let through a helper
// the console then refuses, the code would be spent for nothing again.
export function isHelperVersionAtLeast(have: string, want: string): boolean {
  const h = parseHelperVersion(have);
  const w = parseHelperVersion(want);
  for (let i = 0; i < h.length || i < w.length; i++) {
    const hv = h[i] ?? 0;
    const wv = w[i] ?? 0;
    if (hv !== wv) return hv > wv;
  }
  return true;
}

export const RECOVERY_DOWNLOAD_SESSION_TTL_MS = 60 * 60 * 1000;
export const RECOVERY_TOKEN_REGEX = /^brz_rec_[a-f0-9]{64}$/;

export function hashRecoveryToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateRecoveryToken(): string {
  return `brz_rec_${randomBytes(32).toString('hex')}`;
}

export function isValidRecoveryTokenFormat(token: string): boolean {
  return RECOVERY_TOKEN_REGEX.test(token);
}

// #12566 — the session renewal credential. A successful sign-in
// (authenticate or exchange) returns it; a later authenticate that carries it
// is a renewal by a client that already signed in with this token, and is
// charged to its own per-token bucket instead of the first-sign-in bucket.
// That keeps other sign-ins with the same token (a browser Preview, a retried
// helper start) from using up the allowance a running restore needs to renew
// its download session. Helpers that predate the credential do not send it
// and renew on the first-sign-in bucket, as before.
//
// It only selects a rate-limit bucket. It is not an authorization: every
// authenticate still runs the full token checks (expiry, status, snapshot,
// integrity, capabilities). It is stateless (an HMAC over the token hash
// under a key derived from the API's secret-encryption key, so key rotation
// is honoured through the retained keys) and can only be learned from a
// successful sign-in, which already proves the token. A guessed or unknown
// token has no credential and stays on the first-sign-in bucket.
const RECOVERY_SESSION_RENEWAL_DOMAIN = 'bmr-recovery-session-renewal:v1';
const RECOVERY_SESSION_RENEWAL_PREFIX = 'brz_rsr_';
const RECOVERY_SESSION_RENEWAL_REGEX = /^brz_rsr_([A-Za-z0-9_-]{43})$/;

function recoverySessionRenewalMac(key: Buffer, tokenHash: string): Buffer {
  return createHmac('sha256', key).update(`${RECOVERY_SESSION_RENEWAL_DOMAIN}.${tokenHash}`).digest();
}

/** The renewal credential for this token, or null when the key cannot be derived. */
export function issueRecoverySessionRenewal(tokenHash: string): string | null {
  try {
    const { key } = getSecretDerivedKeyMaterials(RECOVERY_SESSION_RENEWAL_DOMAIN).active;
    return `${RECOVERY_SESSION_RENEWAL_PREFIX}${recoverySessionRenewalMac(key, tokenHash).toString('base64url')}`;
  } catch (err) {
    console.warn('[bmr] recovery session renewal credential unavailable:', err instanceof Error ? err.message : err);
    return null;
  }
}

/** Whether credential is this token's renewal credential (constant-time; never throws). */
export function verifyRecoverySessionRenewal(tokenHash: string, credential: string): boolean {
  const match = RECOVERY_SESSION_RENEWAL_REGEX.exec(credential);
  if (!match) return false;
  const supplied = Buffer.from(match[1]!, 'base64url');
  if (supplied.length !== 32 || supplied.toString('base64url') !== match[1]) return false;
  try {
    return getSecretDerivedKeyMaterials(RECOVERY_SESSION_RENEWAL_DOMAIN).retained.some(({ key }) =>
      timingSafeEqual(supplied, recoverySessionRenewalMac(key, tokenHash))
    );
  } catch (err) {
    console.warn('[bmr] recovery session renewal credential could not be checked:', err instanceof Error ? err.message : err);
    return false;
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

export function asNullableRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : null;
}

export function getStringValue(record: Record<string, unknown> | null, key: string): string | null {
  if (!record) return null;
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function toIsoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function resolveServerUrl(requestUrl?: string): string {
  return (
    process.env.BREEZE_SERVER ||
    process.env.PUBLIC_API_URL ||
    (requestUrl ? new URL(requestUrl).origin : 'http://localhost:3001')
  ).replace(/\/+$/, '');
}

export function computeRecoveryDownloadExpiry(
  authenticatedAt: Date | string | null | undefined,
  tokenExpiresAt: Date | string | null | undefined
): Date | null {
  if (!authenticatedAt || !tokenExpiresAt) return null;

  const authenticated = authenticatedAt instanceof Date ? authenticatedAt : new Date(authenticatedAt);
  const tokenExpiry = tokenExpiresAt instanceof Date ? tokenExpiresAt : new Date(tokenExpiresAt);
  if (Number.isNaN(authenticated.getTime()) || Number.isNaN(tokenExpiry.getTime())) return null;

  return new Date(
    Math.min(
      authenticated.getTime() + RECOVERY_DOWNLOAD_SESSION_TTL_MS,
      tokenExpiry.getTime()
    )
  );
}

export function buildRecoveryDownloadDescriptor(args: {
  requestUrl?: string;
  providerSnapshotId: string;
  authenticatedAt?: Date | string | null;
  tokenExpiresAt?: Date | string | null;
  capabilities?: string[];
}) {
  const serverUrl = resolveServerUrl(args.requestUrl);
  const expiresAt = computeRecoveryDownloadExpiry(args.authenticatedAt, args.tokenExpiresAt);
  const advertiseQueryToken =
    process.env.BMR_RECOVERY_ADVERTISE_QUERY_TOKEN === '1' ||
    process.env.BMR_RECOVERY_ADVERTISE_QUERY_TOKEN === 'true';

  return {
    type: 'breeze_proxy',
    method: 'GET',
    url: `${serverUrl}/api/v1/backup/bmr/recover/download`,
    ...(advertiseQueryToken ? { tokenQueryParam: 'token' } : {}),
    tokenHeaderName: 'authorization',
    tokenHeaderFormat: 'Bearer <recovery-token>',
    pathQueryParam: 'path',
    requiresAuthentication: true,
    pathPrefix: `snapshots/${args.providerSnapshotId}`,
    expiresAt: expiresAt?.toISOString() ?? null,
    ...(args.capabilities && args.capabilities.length > 0 ? { capabilities: args.capabilities } : {}),
  };
}

/**
 * #7081 R19: refusal for a recovery bootstrap that cannot serve the snapshot's
 * key root. A `prefixed_flat` snapshot's objects live under `<prefix>/`,
 * which only the API's token-mode download (`bootstrap.download`: logical
 * paths, mapped through the snapshot's recorded root) resolves; the helper's
 * direct mode reads bare logical keys from the bucket and would miss them.
 */
export const RECOVERY_REQUIRES_TOKEN_MODE = {
  error: 'recovery_requires_token_mode',
  code: 'recovery_requires_token_mode',
  message: 'This snapshot uses a key prefix and can only be recovered with token-mode download. Update the recovery media.',
} as const;

/**
 * Whether a built bootstrap may be returned for a snapshot with this recorded
 * key layout: every layout but `legacy_flat` (an unreadable one included)
 * requires the token-mode download descriptor. The builder issues one for
 * every snapshot today, so this guards against a regression, not a live path.
 */
export function bootstrapServesKeyLayout(
  keyLayout: unknown,
  payload: { bootstrap: { download: unknown } },
): boolean {
  if (keyLayout === 'legacy_flat') return true;
  return payload.bootstrap.download != null;
}

export async function expireUnusedRecoveryTokens(): Promise<void> {
  // System-scoped on purpose (D9): this is a housekeeping sweep of expired
  // tokens across ALL orgs, and its most important callers are the public,
  // token-authenticated BMR recovery routes (bmr.ts `bmrPublicRoutes`),
  // which run before ANY org is known — there is no org to scope to yet.
  // The write is safe to run system-wide: it's a blind UPDATE gated only by
  // status + expiry, reads and returns nothing caller-supplied, and cannot
  // leak cross-org data. When this already runs inside an existing DB access
  // context (e.g. an authenticated `bmrRoutes` request), withDbAccessContext
  // joins that context instead of widening it — see db/index.ts.
  await withSystemDbAccessContext(() =>
    db
      .update(recoveryTokens)
      .set({ status: 'expired' })
      .where(
        and(
          inArray(recoveryTokens.status, ['active', 'authenticated']),
          lt(recoveryTokens.expiresAt, new Date())
        )
      )
  );
}

export async function syncExpiredRecoveryMediaArtifacts(orgId?: string): Promise<void> {
  const inactiveTokens = await db
    .select({ id: recoveryTokens.id })
    .from(recoveryTokens)
    .where(
      orgId
        ? and(
            eq(recoveryTokens.orgId, orgId),
            inArray(recoveryTokens.status, ['expired', 'revoked', 'used'])
          )
        : inArray(recoveryTokens.status, ['expired', 'revoked', 'used'])
    );

  const tokenIds = inactiveTokens.map((row) => row.id);
  if (tokenIds.length === 0) return;

  await db
    .update(recoveryMediaArtifacts)
    .set({ status: 'expired' })
    .where(
      and(
        inArray(recoveryMediaArtifacts.tokenId, tokenIds),
        inArray(recoveryMediaArtifacts.status, ['pending', 'building', 'ready', 'failed'])
      )
    );
}

// snapshotDbId accepts null/undefined so callers reading a nullable FK
// (recovery_tokens.snapshot_id since 2026-10-15-140004 / D17 — ON DELETE SET
// NULL so a token outlives its snapshot's retention deletion) can pass the
// value straight through instead of each re-deriving "no snapshot" as a
// separate branch. Resolves the same way an unknown id already did: null,
// which every existing caller already treats as "snapshot not found".
export async function resolveSnapshotProviderConfig(snapshotDbId: string | null | undefined) {
  if (!snapshotDbId) return null;

  const [snapshot] = await db
    .select({
      id: backupSnapshots.id,
      orgId: backupSnapshots.orgId,
      jobId: backupSnapshots.jobId,
      deviceId: backupSnapshots.deviceId,
      snapshotId: backupSnapshots.snapshotId,
      configId: backupSnapshots.configId,
      label: backupSnapshots.label,
      location: backupSnapshots.location,
      timestamp: backupSnapshots.timestamp,
      size: backupSnapshots.size,
      fileCount: backupSnapshots.fileCount,
      metadata: backupSnapshots.metadata,
      backupType: backupSnapshots.backupType,
      hardwareProfile: backupSnapshots.hardwareProfile,
      systemStateManifest: backupSnapshots.systemStateManifest,
      isIncremental: backupSnapshots.isIncremental,
      storageIdentity: backupSnapshots.storageIdentity,
      coverageKind: backupSnapshots.coverageKind,
      keyLayout: backupSnapshots.keyLayout,
    })
    .from(backupSnapshots)
    .where(eq(backupSnapshots.id, snapshotDbId))
    .limit(1);

  if (!snapshot) return null;

  const metadata = asRecord(snapshot.metadata);
  let configId = snapshot.configId ?? getStringValue(metadata, 'configId');
  let configSource: 'snapshot' | 'job' | 'metadata' = snapshot.configId ? 'snapshot' : 'metadata';
  if (!configId && snapshot.jobId) {
    const [job] = await db
      .select({ configId: backupJobs.configId })
      .from(backupJobs)
      .where(and(eq(backupJobs.id, snapshot.jobId), eq(backupJobs.orgId, snapshot.orgId)))
      .limit(1);
    configId = job?.configId ?? null;
    configSource = 'job';
  }

  if (!configId) {
    return {
      snapshot,
      config: null,
      localConfigId: undefined as string | undefined,
      providerType:
        getStringValue(metadata, 'provider') ||
        getStringValue(metadata, 'providerType') ||
        getStringValue(metadata, 'storageProvider'),
      providerConfig:
        asNullableRecord(metadata.providerConfig) ||
        asNullableRecord(metadata.providerDetails) ||
        asNullableRecord(metadata.storageConfig),
    };
  }

  const [config] = await db
    .select({
      id: backupConfigs.id,
      orgId: backupConfigs.orgId,
      name: backupConfigs.name,
      type: backupConfigs.type,
      provider: backupConfigs.provider,
      providerConfig: backupConfigs.providerConfig,
      schedule: backupConfigs.schedule,
      retention: backupConfigs.retention,
      isActive: backupConfigs.isActive,
    })
    .from(backupConfigs)
    .where(eq(backupConfigs.id, configId))
    .limit(1);

  return {
    snapshot,
    config: config ?? null,
    localConfigId: config && config.orgId === snapshot.orgId && configSource !== 'metadata' ? config.id : undefined,
    providerType:
      config?.provider ||
      getStringValue(metadata, 'provider') ||
      getStringValue(metadata, 'providerType') ||
      getStringValue(metadata, 'storageProvider'),
    providerConfig:
      asNullableRecord(config?.providerConfig) ||
      asNullableRecord(metadata.providerConfig) ||
      asNullableRecord(metadata.providerDetails) ||
      asNullableRecord(metadata.storageConfig),
  };
}

export async function resolveRecoveryTokenPresentation(orgId: string, tokenId: string, requestUrl?: string) {
  const [row] = await db
    .select()
    .from(recoveryTokens)
    .where(and(eq(recoveryTokens.id, tokenId), eq(recoveryTokens.orgId, orgId)))
    .limit(1);

  if (!row) return null;

  const resolvedSnapshot = await resolveSnapshotProviderConfig(row.snapshotId);
  const snapshot = resolvedSnapshot?.snapshot ?? null;
  const config = resolvedSnapshot?.config ?? null;

  const [device] = await db
    .select({
      id: devices.id,
      hostname: devices.hostname,
      osType: devices.osType,
      architecture: devices.architecture,
      displayName: devices.displayName,
    })
    .from(devices)
    .where(eq(devices.id, row.deviceId))
    .limit(1);

  const [restoreJob] = await db
    .select({
      id: restoreJobs.id,
      status: restoreJobs.status,
      createdAt: restoreJobs.createdAt,
      startedAt: restoreJobs.startedAt,
      completedAt: restoreJobs.completedAt,
      restoredFiles: restoreJobs.restoredFiles,
      restoredSize: restoreJobs.restoredSize,
      targetConfig: restoreJobs.targetConfig,
    })
    .from(restoreJobs)
    .where(eq(restoreJobs.recoveryTokenId, row.id))
    .orderBy(desc(restoreJobs.createdAt))
    .limit(1);

  // #12566: tells the web whether a browser Preview can ever succeed.
  const snapshotJobId = getStringValue(asNullableRecord(snapshot), 'jobId');
  const [snapshotJob] = snapshotJobId
    ? await db
        .select({ referencedFiles: backupJobs.referencedFiles })
        .from(backupJobs)
        .where(eq(backupJobs.id, snapshotJobId))
        .limit(1)
    : [];

  const serverUrl = resolveServerUrl(requestUrl);
  const sessionStatus =
    row.status === 'revoked' || row.status === 'expired'
      ? row.status
      : row.completedAt || row.status === 'used'
        ? 'completed'
        : row.status === 'authenticated' || row.authenticatedAt || row.usedAt
          ? 'authenticated'
          : 'pending';

  return {
    id: row.id,
    deviceId: row.deviceId,
    snapshotId: row.snapshotId,
    restoreType: row.restoreType,
    status: row.status,
    sessionStatus,
    createdAt: toIsoString(row.createdAt),
    expiresAt: toIsoString(row.expiresAt),
    authenticatedAt: toIsoString(row.authenticatedAt),
    completedAt: toIsoString(row.completedAt),
    usedAt: toIsoString(row.usedAt),
    requiresRecoveryHelper: snapshotRequiresMembershipCapability(snapshotJob?.referencedFiles),
    targetConfig: asNullableRecord(row.targetConfig),
    device: device
      ? {
          id: device.id,
          hostname: device.hostname,
          displayName: device.displayName ?? null,
          osType: device.osType,
          architecture: device.architecture,
        }
      : null,
    snapshot: snapshot
      ? {
          id: snapshot.id,
          orgId: snapshot.orgId,
          jobId: snapshot.jobId,
          deviceId: snapshot.deviceId,
          configId: snapshot.configId ?? null,
          snapshotId: snapshot.snapshotId,
          label: snapshot.label,
          location: snapshot.location,
          timestamp: toIsoString(snapshot.timestamp),
          size: snapshot.size,
          fileCount: snapshot.fileCount,
          hardwareProfile: snapshot.hardwareProfile,
          systemStateManifest: snapshot.systemStateManifest,
          backupType: snapshot.backupType,
          isIncremental: snapshot.isIncremental,
          metadata: asRecord(snapshot.metadata),
        }
      : null,
    linkedRestoreJob: restoreJob
      ? {
          id: restoreJob.id,
          status: restoreJob.status,
          createdAt: toIsoString(restoreJob.createdAt),
          startedAt: toIsoString(restoreJob.startedAt),
          completedAt: toIsoString(restoreJob.completedAt),
          restoredFiles: restoreJob.restoredFiles,
          restoredSize: restoreJob.restoredSize,
          result: asRecord(restoreJob.targetConfig).result ?? null,
        }
      : null,
    bootstrap: {
      version: BMR_BOOTSTRAP_VERSION,
      minHelperVersion: BMR_MIN_HELPER_VERSION,
      serverUrl,
      releaseUrl: getGithubReleasePageUrl(),
      commandTemplate: `breeze-backup bmr-recover --token <recovery-token> --server "${serverUrl}"`,
      prerequisites: [
        'Boot the target machine into a compatible recovery environment.',
        'Ensure the environment can reach the Breeze server and backup storage.',
        'Download the current breeze-backup helper before starting recovery.',
        'Have storage or network drivers ready if the target hardware needs them.',
      ],
      restoreType: row.restoreType,
      providerType: resolvedSnapshot?.providerType ?? null,
      backupConfig: config
        ? {
            id: config.id,
            orgId: config.orgId,
            name: config.name,
            type: config.type,
            provider: config.provider,
            isActive: config.isActive,
          }
        : null,
      download:
        snapshot?.snapshotId
          ? buildRecoveryDownloadDescriptor({
              requestUrl,
              providerSnapshotId: snapshot.snapshotId,
              authenticatedAt: row.authenticatedAt,
              tokenExpiresAt: row.expiresAt,
            })
          : null,
    },
  };
}

// Bare-metal recovery W04a: the binding echoed on `bootstrap.recovery` (both
// the exchange and authenticate responses share this shape). `nonce` is only
// ever populated by the exchange handler, which holds the plaintext nonce
// in memory for the single response that generated it — it is never
// persisted (only its hash is), so no later authenticate call can leak it.
export interface AuthenticatedBootstrapRecovery {
  id: string;
  identity: 'original' | 'new';
  deviceId: string;
  snapshotId: string | null;
  nonce?: string;
}

export function buildAuthenticatedBootstrapPayload(args: {
  tokenId: string;
  deviceId: string;
  snapshotId: string;
  restoreType: string;
  targetConfig: unknown;
  authenticatedAt: Date;
  device: Record<string, unknown> | null;
  snapshot: Record<string, unknown> | null;
  providerType: string | null | undefined;
  config: Record<string, unknown> | null | undefined;
  requestUrl?: string;
  tokenExpiresAt?: Date | string | null;
  recovery?: AuthenticatedBootstrapRecovery | null;
  grantedCapabilities?: string[];
  fileIndex?: { status: 'complete'; manifestSha256: string; externalCount: number; originSnapshotIds: string[] } | null;
  /**
   * The snapshot's integrity expectation (services/backupRestoreIntegrity.ts
   * integrityPayload), on the envelope and on the nested bootstrap. Omitted
   * when there is none.
   */
  integrity?: Record<string, unknown> | null;
  /**
   * #12566: the session renewal credential (issueRecoverySessionRenewal), on
   * the envelope and on the nested bootstrap. Omitted when there is none.
   */
  sessionRenewal?: string | null;
}) {
  const integrity = args.integrity ? { integrity: args.integrity } : {};
  const sessionRenewal = args.sessionRenewal ? { sessionRenewal: args.sessionRenewal } : {};
  const providerSnapshotId =
    getStringValue(asNullableRecord(args.snapshot), 'snapshotId') ?? args.snapshotId;
  const download = providerSnapshotId
    ? buildRecoveryDownloadDescriptor({
        requestUrl: args.requestUrl,
        providerSnapshotId,
        authenticatedAt: args.authenticatedAt,
        tokenExpiresAt: args.tokenExpiresAt,
        capabilities: args.grantedCapabilities,
      })
    : null;
  const bootstrap = {
    version: BMR_BOOTSTRAP_VERSION,
    minHelperVersion: BMR_MIN_HELPER_VERSION,
    tokenId: args.tokenId,
    device: args.device,
    snapshot: args.fileIndex && args.snapshot ? { ...args.snapshot, fileIndex: args.fileIndex } : args.snapshot,
    restoreType: args.restoreType,
    targetConfig: args.targetConfig ?? null,
    providerType: args.providerType ?? null,
    backupConfig: args.config
      ? {
          id: args.config.id ?? null,
          name: args.config.name ?? null,
          type: args.config.type ?? null,
          provider: args.config.provider ?? null,
          isActive: args.config.isActive ?? null,
        }
      : null,
    download,
    ...(args.recovery ? { recovery: args.recovery } : {}),
    ...integrity,
    ...sessionRenewal,
  };

  return {
    version: BMR_BOOTSTRAP_VERSION,
    minHelperVersion: BMR_MIN_HELPER_VERSION,
    tokenId: args.tokenId,
    deviceId: args.deviceId,
    snapshotId: args.snapshotId,
    restoreType: args.restoreType,
    targetConfig: args.targetConfig ?? null,
    device: args.device,
    // W09a Task 7 fix: the outer envelope's own `snapshot` field must carry
    // `fileIndex` too, not only the nested `bootstrap.snapshot` — Part 0 §1's
    // wire contract puts `fileIndex` on "the existing bootstrap object"'s
    // `snapshot`, and callers (agent + this integration test) read it off
    // the top-level response, not the doubly-nested `bootstrap.bootstrap`.
    snapshot: args.fileIndex && args.snapshot ? { ...args.snapshot, fileIndex: args.fileIndex } : args.snapshot,
    authenticatedAt: args.authenticatedAt.toISOString(),
    ...integrity,
    ...sessionRenewal,
    bootstrap,
  };
}
