import type { PresignBatch } from './backupStoragePresign';
import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { createGuardedS3Client } from './guardedS3Client';
import { openApiLocalBackupObject } from './apiLocalBackupStorage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { checkpointRestoreRefusal, coerceS3EndpointUrl, deriveS3RegionFromEndpoint } from '@breeze/shared';
import { and, eq, ne } from 'drizzle-orm';
import { db } from '../db';
import { backupSnapshotOrigins, backupSnapshots, recoveryTokens } from '../db/schema';
import { backupSnapshotAttestations } from '../db/schema/backupSnapshotAttestations';
import { resolveSnapshotPhysicalKey, snapshotKeyRootOf } from './backupKeyLayout';
import { loadOriginKeyRoots } from './backupOriginKeyRoots';
import { boundIndexCondition, indexMatchesAttestation } from './backupRestoreIntegrity';
import { disableJitForIndexReads, snapshotIndexEntries } from './backupSnapshotIndexEntries';
import { classifyBackupObjectKey, hasMembershipCapability } from './backupObjectKey';
import {
  asRecord,
  computeRecoveryDownloadExpiry,
  getStringValue,
  resolveSnapshotProviderConfig,
} from './recoveryBootstrap';
import { RECOVERY_REFUSAL_MESSAGES } from './recoveryCapabilities';
import { normalizeStorageIdentity } from '../jobs/backupRetention';

type RecoveryDownloadRow = Pick<
  typeof recoveryTokens.$inferSelect,
  'id' | 'orgId' | 'deviceId' | 'snapshotId' | 'status' | 'authenticatedAt' | 'expiresAt' | 'negotiatedCapabilities'
>;

/**
 * Whether `key` is an object of the snapshot's file index, for a recovery
 * download (authorizeExternalReference). Membership is read in one statement
 * with the index state it was approved on: entries of an index being rebuilt,
 * or rebuilt from other bytes since the caller checked it, never count.
 * Exported, unexecuted, so a test can EXPLAIN this exact statement
 * (backupSnapshotIndexPlans.integration.test.ts).
 */
export function referenceMembershipQuery(
  snapshotDbId: string,
  key: string,
  boundDigest: string | null,
  executor: Pick<typeof db, 'select'> = db,
) {
  const entries = snapshotIndexEntries(snapshotDbId);
  return executor
    .select({ backupPath: entries.backupPath })
    .from(entries)
    .innerJoin(backupSnapshots, eq(backupSnapshots.id, entries.snapshotDbId))
    .leftJoin(backupSnapshotAttestations, eq(backupSnapshotAttestations.snapshotDbId, backupSnapshots.id))
    .where(and(
      eq(entries.backupPath, key),
      // A content-less row (directory or symlink entry, #11235) names no
      // object: its empty backup_path is never a key.
      ne(entries.backupPath, ''),
      boundIndexCondition(boundDigest),
    ))
    .limit(1);
}

/**
 * W09 (#6464) Task 6 — the download-time half of the exact-membership
 * contract. First confirms the TOKEN snapshot's file index is fully built
 * (`file_index_status = 'complete'` — an `agent`/`failed` index is
 * incomplete or untrustworthy and must never authorize an external
 * reference), then runs two indexed EXISTS-shaped checks: is this exact key
 * a member of the TOKEN snapshot's server-verified file index, and is its
 * origin snapshot verified against the SAME org/device/storage identity as
 * the token. All queries run inside the caller's `runInRecoveryOrgContext`
 * — RLS on both tables (Task 2) additionally enforces the org boundary
 * independent of the explicit `orgId` equality checks here.
 */
export async function authorizeExternalReference(
  dbHandle: typeof import('../db').db,
  args: { tokenId: string; snapshotDbId: string; key: string; originSnapshotId: string; orgId: string; deviceId: string; pinnedStorageIdentity: string },
): Promise<{ ok: true; originStoragePrefix: string | null } | { ok: false; reason: string }> {
  // The four internal refusal reasons below collapse into one identical
  // public string at the call site (never leak which gate tripped to an
  // unauthenticated client) — this is the only place an operator can tell
  // "index not built yet" apart from "poisoned manifest in a shared
  // bucket" apart from "cross-org key guess".
  const refuse = (reason: string): { ok: false; reason: string } => {
    console.warn(
      `[authorizeExternalReference] refused token ${args.tokenId}:`,
      { tokenId: args.tokenId, snapshotDbId: args.snapshotDbId, key: args.key, reason },
    );
    return { ok: false, reason };
  };

  const [tokenSnapshot] = await dbHandle
    .select({
      fileIndexStatus: backupSnapshots.fileIndexStatus,
      fileIndexManifestSha256: backupSnapshots.fileIndexManifestSha256,
      integrityStatus: backupSnapshots.integrityStatus,
      attestation: {
        status: backupSnapshotAttestations.status,
        manifestSha256: backupSnapshotAttestations.manifestSha256,
      },
    })
    .from(backupSnapshots)
    .leftJoin(backupSnapshotAttestations, eq(backupSnapshotAttestations.snapshotDbId, backupSnapshots.id))
    .where(eq(backupSnapshots.id, args.snapshotDbId))
    .limit(1);
  if (!tokenSnapshot || tokenSnapshot.fileIndexStatus !== 'complete') {
    return refuse('file index not complete');
  }
  // The index authorizes only when it was built from exactly the manifest
  // bytes the snapshot's attestation names (services/backupRestoreIntegrity.ts).
  const attestation = tokenSnapshot.attestation
    && typeof tokenSnapshot.attestation.status === 'string'
    && typeof tokenSnapshot.attestation.manifestSha256 === 'string'
    ? { status: tokenSnapshot.attestation.status, manifestSha256: tokenSnapshot.attestation.manifestSha256 }
    : null;
  const boundDigest = tokenSnapshot.fileIndexManifestSha256 ?? null;
  if (!indexMatchesAttestation(
    { fileIndexStatus: tokenSnapshot.fileIndexStatus, fileIndexManifestSha256: boundDigest, integrityStatus: tokenSnapshot.integrityStatus ?? null },
    attestation,
  )) {
    return refuse('file index does not match the snapshot attestation');
  }

  await disableJitForIndexReads(dbHandle);
  const [membership] = await referenceMembershipQuery(args.snapshotDbId, args.key, boundDigest, dbHandle);
  if (!membership) {
    return refuse('key is not a member of the snapshot file index');
  }

  const [origin] = await dbHandle
    .select({
      originOrgId: backupSnapshotOrigins.originOrgId,
      originDeviceId: backupSnapshotOrigins.originDeviceId,
      originStorageIdentity: backupSnapshotOrigins.originStorageIdentity,
      originStoragePrefix: backupSnapshotOrigins.originStoragePrefix,
    })
    .from(backupSnapshotOrigins)
    .where(and(eq(backupSnapshotOrigins.snapshotDbId, args.snapshotDbId), eq(backupSnapshotOrigins.originSnapshotId, args.originSnapshotId)))
    .limit(1);
  if (!origin) {
    return refuse('no verified origin record for this snapshot reference');
  }
  if (
    origin.originOrgId !== args.orgId ||
    origin.originDeviceId !== args.deviceId ||
    origin.originStorageIdentity !== args.pinnedStorageIdentity
  ) {
    return refuse('origin identity does not match the recovery token');
  }

  return { ok: true, originStoragePrefix: origin.originStoragePrefix };
}

function isDownloadEligibleStatus(status: string, authenticatedAt: Date | null): boolean {
  return status === 'authenticated' || (status === 'active' && authenticatedAt !== null);
}

function buildS3Client(config: {
  region: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
}) {
  // These configs may have been persisted before endpoint validation existed
  // (validateS3Details in routes/backup/schemas.ts), so a scheme-less
  // endpoint here would otherwise reach the SDK and fail opaquely inside
  // @smithy/core's endpoint resolver instead of pointing at the actual
  // problem (Sentry BREEZE-P). See coerceS3EndpointUrl for the two distinct
  // failure modes a scheme-less value produces.
  const endpoint = coerceS3EndpointUrl(config.endpoint);
  return createGuardedS3Client({
    region: config.region,
    endpoint,
    forcePathStyle: Boolean(endpoint),
    credentials:
      config.accessKeyId && config.secretAccessKey
        ? {
            accessKeyId: config.accessKeyId,
            secretAccessKey: config.secretAccessKey,
            sessionToken: config.sessionToken,
          }
        : undefined,
  });
}

function snapshotGetClient(config: Record<string, unknown>) {
  const providerConfig = asRecord(config);
  const bucket = getStringValue(providerConfig, 'bucket') || getStringValue(providerConfig, 'bucketName');
  const region =
    getStringValue(providerConfig, 'region')?.trim() ||
    deriveS3RegionFromEndpoint(getStringValue(providerConfig, 'endpoint'));
  if (!bucket || !region) {
    throw new Error('Snapshot storage is misconfigured.');
  }
  const client = buildS3Client({
    region,
    endpoint: getStringValue(providerConfig, 'endpoint') ?? undefined,
    accessKeyId: getStringValue(providerConfig, 'accessKey') || getStringValue(providerConfig, 'accessKeyId') || undefined,
    secretAccessKey: getStringValue(providerConfig, 'secretKey') || getStringValue(providerConfig, 'secretAccessKey') || undefined,
    sessionToken: getStringValue(providerConfig, 'sessionToken') ?? undefined,
  });
  return { bucket, client };
}

/**
 * Presigned GET for ONE exact object key of an S3 backup destination, built
 * with the same tenant-configuration client as the recovery download path.
 * The key is used verbatim: it is the PHYSICAL key, which the caller composes
 * from the snapshot's recorded key root (#7081, backupKeyLayout.ts
 * physicalKeyFor); this function never applies the destination's prefix. The
 * caller is responsible for authorizing the key and for bounding
 * `expiresInSeconds` (clamped here to 1..300).
 */
export async function presignSnapshotObjectGet(args: {
  providerConfig: Record<string, unknown>;
  batch?: PresignBatch;
  key: string;
  expiresInSeconds: number;
}): Promise<string> {
  const { client, bucket } = args.batch?.forConfig(args.providerConfig, snapshotGetClient)
    ?? snapshotGetClient(args.providerConfig);
  const expiresIn = Math.max(1, Math.min(300, Math.floor(args.expiresInSeconds)));
  return (getSignedUrl as any)(client, new GetObjectCommand({ Bucket: bucket, Key: args.key }), { expiresIn });
}

/**
 * A recorded `storagePrefix` is a snapshot's FULL root. Today's writers
 * (Hyper-V/MSSQL helpers in agent/cmd/breeze-backup/exec_hyperv.go, reconcile
 * adoption in backupSnapshotReconcile.ts) record the bare `snapshots/<id>`;
 * older rows may carry a base in front of it (`<base>/snapshots/<id>`, or an
 * `s3://<bucket>/` URI). The logical key already carries `snapshots/<id>/`, so
 * only that `<base>` relocates it. A value whose last segments are not
 * `snapshots/<id>` does not name this snapshot's root and leaves the key
 * verbatim, the same way for a snapshot's own keys and for an external
 * reference to it, so one object never resolves to two physical keys.
 */
function keyUnderRecordedRoot(normalizedRemotePath: string, storagePrefix: string | null, snapshotId: string | null): string {
  if (!storagePrefix || !snapshotId) return normalizedRemotePath;
  const marker = `snapshots/${snapshotId}`;
  const normalizedStoragePrefix = storagePrefix.replace(/^s3:\/\/[^/]+\//, '').replace(/^\/+|\/+$/g, '');
  if (normalizedStoragePrefix === marker) return normalizedRemotePath;
  if (!normalizedStoragePrefix.endsWith(`/${marker}`)) return normalizedRemotePath;
  const basePrefix = normalizedStoragePrefix.slice(0, -marker.length).replace(/\/+$/g, '');
  return basePrefix ? `${basePrefix}/${normalizedRemotePath}` : normalizedRemotePath;
}

function deriveRemoteStorageKey(
  normalizedRemotePath: string,
  snapshotMetadata: Record<string, unknown>,
  origin?: { snapshotId: string; storagePrefix: string | null } | null
) {
  // W09 (#6464) Task 6: an external reference is served from the ORIGIN
  // snapshot's own verified storage prefix, never the token snapshot's —
  // origin.originStoragePrefix was captured and verified by
  // hydrateSnapshotFileIndex (Task 4) at index-build time. It is a verbatim
  // copy of the origin's metadata.storagePrefix, so it is the origin's full
  // root and is resolved against the origin's id (#8665: prepending it
  // doubled the key to snapshots/<o>/snapshots/<o>/...).
  if (origin?.storagePrefix) {
    return keyUnderRecordedRoot(normalizedRemotePath, origin.storagePrefix, origin.snapshotId);
  }
  // #6398: the destination's configured `prefix` is deliberately NOT applied.
  // This path serves legacy_flat snapshots only, whose objects are at
  // `snapshots/<id>/...` whatever the destination's prefix is now; presigning
  // `<prefix>/snapshots/...` for them once 404'd every token-mode recovery
  // (bmr-recover, bare-metal / Restore-as-VM rebuild, DR). A snapshot written
  // under a destination prefix records `prefixed_flat` and its keys are mapped
  // through that recorded root instead (#7081; see the caller). Only a
  // per-snapshot recorded storagePrefix that names the snapshot's root
  // relocates a legacy snapshot's keys (keyUnderRecordedRoot).
  const snapshotId = typeof snapshotMetadata.snapshotId === 'string' ? snapshotMetadata.snapshotId : null;
  return keyUnderRecordedRoot(normalizedRemotePath, getStringValue(snapshotMetadata, 'storagePrefix'), snapshotId);
}

export async function getAuthenticatedRecoveryDownloadTarget(
  tokenRow: RecoveryDownloadRow,
  remotePath: string
) {
  if (tokenRow.status === 'revoked' || tokenRow.status === 'expired' || tokenRow.status === 'used') {
    return { unavailable: true, reason: `Token is ${tokenRow.status}` } as const;
  }

  const downloadExpiry = computeRecoveryDownloadExpiry(tokenRow.authenticatedAt, tokenRow.expiresAt);
  if (
    !isDownloadEligibleStatus(tokenRow.status, tokenRow.authenticatedAt) ||
    !tokenRow.authenticatedAt ||
    !downloadExpiry ||
    downloadExpiry.getTime() <= Date.now()
  ) {
    return { unavailable: true, reason: 'Recovery session has expired. Re-authenticate to continue.' } as const;
  }

  // D17 (2026-10-15-140004): recovery_tokens.snapshot_id is now ON DELETE SET
  // NULL, so a still-eligible-for-download token can point at a snapshot
  // retention already deleted. Nothing is downloadable in that case — same
  // "unavailable" shape every other guard in this function returns.
  const snapshotDbId = tokenRow.snapshotId;
  if (!snapshotDbId) {
    return { unavailable: true, reason: 'Recovery snapshot lineage is unavailable.' } as const;
  }

  const [lineage] = await db
    .select({
      orgId: backupSnapshots.orgId,
      deviceId: backupSnapshots.deviceId,
      coverageKind: backupSnapshots.coverageKind,
      keyLayout: backupSnapshots.keyLayout,
      keyPrefix: backupSnapshots.keyPrefix,
    })
    .from(backupSnapshots)
    .where(and(
      eq(backupSnapshots.id, snapshotDbId),
      eq(backupSnapshots.orgId, tokenRow.orgId),
    ))
    .limit(1);
  if (!lineage || lineage.orgId !== tokenRow.orgId || lineage.deviceId !== tokenRow.deviceId) {
    return { unavailable: true, reason: 'Recovery snapshot lineage is unavailable.' } as const;
  }
  if (lineage.coverageKind === 'seed_checkpoint') {
    return { unavailable: true, reason: checkpointRestoreRefusal(lineage, 'full').code } as const;
  }
  // Object keys are derived from the snapshot's recorded key root (#7081);
  // one this server does not understand is refused rather than guessed.
  const keyRoot = snapshotKeyRootOf(lineage);
  if (!keyRoot) {
    return { unavailable: true, reason: 'This backup was written in a storage format this server version cannot read.' } as const;
  }

  const resolved = await resolveSnapshotProviderConfig(snapshotDbId);
  if (!resolved?.snapshot || !resolved.providerType || !resolved.providerConfig) {
    return { unavailable: true, reason: 'Recovery snapshot storage is unavailable.' } as const;
  }

  // #6490: resolveSnapshotProviderConfig prefers the LIVE backup_configs row
  // over snapshot-pinned metadata, so a destination changed after this
  // snapshot was written would stream every key — own-prefix or external —
  // from the wrong bucket/root. Authenticate/exchange already refuse that
  // drift up front (negotiateRecoveryCapabilities); this re-checks on every
  // object because the destination can change mid-session. A legacy
  // snapshot with no pinned identity (NULL) has nothing to compare against;
  // an empty string is not "no identity" and fails closed.
  const pinnedStorageIdentity = resolved.snapshot.storageIdentity ?? null;
  if (pinnedStorageIdentity !== null) {
    const resolvedStorageIdentity = normalizeStorageIdentity(resolved.providerType, asRecord(resolved.providerConfig));
    if (resolvedStorageIdentity !== pinnedStorageIdentity) {
      console.warn(
        `[getAuthenticatedRecoveryDownloadTarget] refused token ${tokenRow.id}: storage identity drift`,
        { tokenId: tokenRow.id, snapshotDbId, pinnedStorageIdentity, resolvedStorageIdentity },
      );
      return { unavailable: true, reason: RECOVERY_REFUSAL_MESSAGES.storage_identity_drift } as const;
    }
  }

  const ownSnapshotId = resolved.snapshot.snapshotId;
  // No leading-slash stripping: the shared object-key contract
  // (`agent/internal/backup/bmr/testdata/object-key-vectors.json`) treats a
  // leading slash as invalid, not as a `snapshots/...`-scoped key to be
  // silently rewritten into scope. Stripping it here previously let a
  // `/snapshots/a/x` request from an odd client normalize into a valid own-
  // prefix key instead of being refused.
  const scope = classifyBackupObjectKey(String(remotePath || ''), ownSnapshotId);
  if (!scope) {
    return { unavailable: true, reason: 'Requested path is outside the allowed snapshot scope.' } as const;
  }

  let origin: { snapshotId: string; storagePrefix: string | null } | null = null;
  if (scope.kind === 'external') {
    if (!hasMembershipCapability(tokenRow.negotiatedCapabilities)) {
      return {
        unavailable: true,
        reason: 'Requested path references an object this recovery is not authorized to read.',
      } as const;
    }
    const authorization = await authorizeExternalReference(db, {
      tokenId: tokenRow.id,
      snapshotDbId,
      key: scope.key,
      originSnapshotId: scope.originSnapshotId,
      orgId: tokenRow.orgId,
      deviceId: tokenRow.deviceId,
      pinnedStorageIdentity: pinnedStorageIdentity ?? '',
    });
    if (!authorization.ok) {
      return {
        unavailable: true,
        reason: 'Requested path references an object this recovery is not authorized to read.',
      } as const;
    }
    origin = { snapshotId: scope.originSnapshotId, storagePrefix: authorization.originStoragePrefix };
  }
  const normalizedRemotePath = scope.key;

  const providerConfig = asRecord(resolved.providerConfig);
  const snapshotMetadata = {
    ...asRecord(resolved.snapshot.metadata),
    snapshotId: resolved.snapshot.snapshotId,
  };

  if (resolved.providerType === 's3') {
    const bucket = getStringValue(providerConfig, 'bucket') || getStringValue(providerConfig, 'bucketName');
    const region = getStringValue(providerConfig, 'region');
    if (!bucket || !region) {
      return { unavailable: true, reason: 'Snapshot storage is misconfigured.' } as const;
    }

    const client = buildS3Client({
      region,
      endpoint: getStringValue(providerConfig, 'endpoint') ?? undefined,
      accessKeyId: getStringValue(providerConfig, 'accessKey') || getStringValue(providerConfig, 'accessKeyId') || undefined,
      secretAccessKey: getStringValue(providerConfig, 'secretKey') || getStringValue(providerConfig, 'secretAccessKey') || undefined,
      sessionToken: getStringValue(providerConfig, 'sessionToken') ?? undefined,
    });
    let key: string | null;
    if (keyRoot.layout === 'legacy_flat') {
      // Snapshots written before key roots were recorded: the physical key
      // comes from the recorded storagePrefix (own, or the origin's for an
      // external reference, #8665).
      key = deriveRemoteStorageKey(normalizedRemotePath, snapshotMetadata, origin);
    } else {
      // A recorded root is the only source of the physical key (I1):
      // metadata.storagePrefix and origin_storage_prefix are never read. An
      // external ref resolves through its origin's recorded root, which must
      // be this snapshot's own (I4); anything else is refused.
      const originRoots = scope.kind === 'external' && pinnedStorageIdentity !== null
        ? await loadOriginKeyRoots({
          orgId: tokenRow.orgId,
          storageIdentity: pinnedStorageIdentity,
          originSnapshotIds: [scope.originSnapshotId],
        })
        : new Map();
      key = resolveSnapshotPhysicalKey({
        ownRoot: keyRoot,
        ownSnapshotId,
        logicalKey: normalizedRemotePath,
        originRoots,
      });
      if (key === null) {
        console.warn(
          `[getAuthenticatedRecoveryDownloadTarget] refused token ${tokenRow.id}: key outside the snapshot key root`,
          { tokenId: tokenRow.id, snapshotDbId, key: normalizedRemotePath },
        );
        return {
          unavailable: true,
          reason: 'Requested path references an object this recovery is not authorized to read.',
        } as const;
      }
    }
    const expiresInSeconds = Math.max(
      1,
      Math.min(300, Math.floor((downloadExpiry.getTime() - Date.now()) / 1000))
    );
    const url = await (getSignedUrl as any)(
      client,
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
      }),
      { expiresIn: expiresInSeconds }
    );
    return {
      unavailable: false,
      type: 'redirect' as const,
      url,
      contentType: normalizedRemotePath.endsWith('.json') ? 'application/json' : 'application/octet-stream',
    };
  }

  // Local destinations always record the legacy root (#7081 I7).
  if (resolved.providerType === 'local' && keyRoot.layout === 'legacy_flat') {
    const rootPath = getStringValue(providerConfig, 'path') || getStringValue(providerConfig, 'basePath');
    if (!rootPath) {
      return { unavailable: true, reason: 'Snapshot storage is misconfigured.' } as const;
    }

    // Opened once; the response streams from this handle.
    const object = await openApiLocalBackupObject(
      origin ? keyUnderRecordedRoot(normalizedRemotePath, origin.storagePrefix, origin.snapshotId) : normalizedRemotePath,
      tokenRow.orgId,
      resolved.config?.orgId === tokenRow.orgId ? resolved.localConfigId : undefined
    );
    const fileName = normalizedRemotePath.split('/').pop() || 'recovery-object';
    const contentType = normalizedRemotePath.endsWith('.json') ? 'application/json' : 'application/octet-stream';

    // #6489: agent/internal/backup/providers/local.go gzip-compresses on
    // Upload and gunzips again on Download, keyed purely off a `.gz` key
    // suffix — S3 keys, by contrast, hold raw bytes even when the recorded
    // key ends in `.gz` (W09 plan Part 0, "never add or strip .gz": the
    // suffix is just part of the manifest-recorded key there). Token-mode
    // recovery reads local-provider storage directly rather than through the
    // agent, so without mirroring the agent's gunzip here a bare-metal
    // recovery against a local backend would count compressed bytes as
    // "restored" bytes. Decision recorded on the issue: the SERVER gunzips.
    // The decompressed length isn't knowable without decompressing the
    // object, so this branch deliberately omits a fixed Content-Length and
    // streams instead (see the route handler in routes/backup/bmr.ts, which
    // only sets the header when contentLength is non-null).
    if (normalizedRemotePath.endsWith('.gz')) {
      const rawStream = object.handle.createReadStream({ autoClose: true });
      const gunzip = createGunzip();
      // `pipeline` (not a bare `.pipe()`) so a failure on EITHER side closes
      // the other: a corrupt/truncated gzip payload destroys `gunzip` but
      // `.pipe()` alone never destroys its *source* in response, which would
      // otherwise leak the open file descriptor behind the read stream
      // until GC finalization — the exact case the "corrupt gzip" test
      // below exercises. The callback below only needs to swallow the
      // already-consumer-visible error (surfaced via `gunzip`'s own 'error'
      // event, forwarded by the route handler's ReadableStream), not
      // re-report it.
      pipeline(rawStream, gunzip, () => {});
      return {
        unavailable: false,
        type: 'stream' as const,
        fileName,
        contentLength: null,
        contentType,
        stream: gunzip,
      };
    }

    return {
      unavailable: false,
      type: 'stream' as const,
      fileName,
      contentLength: object.size,
      contentType,
      stream: object.handle.createReadStream({ autoClose: true }),
    };
  }

  return {
    unavailable: true,
    reason: `Snapshot downloads are not supported for provider ${resolved.providerType}.`,
  } as const;
}
