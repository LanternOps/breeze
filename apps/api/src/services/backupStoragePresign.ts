/**
 * Server-side S3 operations for brokered backup writes
 * (services/backupStorageWriteSessions.ts).
 *
 * Only two operations are ever handed to a device, as presigned URLs: a
 * single-object PUT and a multipart UploadPart. Each URL is bound to one key,
 * signs its exact size, and — for a PUT when the destination supports it —
 * a create-only condition (`If-None-Match: *`), so it can create that object
 * but never replace one. Server-side encryption is signed as headers. The
 * returned `headers` are exactly what the device must send.
 *
 * Everything else (create/complete/abort a multipart upload, list, delete)
 * runs here with the destination's own credential, after the write session
 * has authorized the exact key.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { buildS3StorageClient } from './backupSnapshotStorage';
import { keyRootForNewSnapshot, physicalKeyFor } from './backupKeyLayout';

export type StorageProviderConfig = Record<string, unknown>;

/** Server-side encryption a brokered write must carry (the enqueue-time plan). */
export type WriteSse =
  | { mode: 'disabled' }
  | { mode: 's3-sse-s3' }
  | { mode: 's3-sse-kms'; keyId: string };

/** S3 limits (single PUT, multipart part size and count). */
export const MAX_SINGLE_PUT_BYTES = 5 * 1024 ** 3;
export const MIN_PART_BYTES = 5 * 1024 ** 2;
export const MAX_PARTS = 10_000;
/** Hard ceiling for every presigned write URL. */
export const MAX_WRITE_URL_TTL_SECONDS = 300;
export const CAPABILITY_PROBE_PREFIX = 'breeze-capability-probe/';
/** Upper bound for one server-side storage request (a completion may take longer). */
export const STORAGE_CALL_TIMEOUT_MS = 30_000;
export const MULTIPART_COMPLETE_TIMEOUT_MS = 15 * 60 * 1000;
/** Keys per DeleteObjects call (the S3 maximum). */
export const DELETE_OBJECTS_BATCH_KEYS = 1000;

function bounded(ms: number = STORAGE_CALL_TIMEOUT_MS): { abortSignal: AbortSignal } {
  return { abortSignal: AbortSignal.timeout(ms) };
}

/** A create-only write found the object already present (HTTP 412). */
export class ObjectExistsError extends Error {
  constructor(key: string) {
    super(`object already exists: ${key}`);
    this.name = 'ObjectExistsError';
  }
}

export type PresignedWrite = { url: string; headers: Record<string, string>; expiresAt: Date };

function httpStatusOf(err: unknown): number | null {
  const meta = (err as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata;
  return typeof meta?.httpStatusCode === 'number' ? meta.httpStatusCode : null;
}

function errorName(err: unknown): string {
  return (err as { name?: unknown; Code?: unknown } | null)?.name as string
    ?? String((err as { Code?: unknown } | null)?.Code ?? '');
}

function isPreconditionFailed(err: unknown): boolean {
  return httpStatusOf(err) === 412 || errorName(err) === 'PreconditionFailed';
}

function ttlSeconds(requested: number): number {
  if (!Number.isFinite(requested)) return MAX_WRITE_URL_TTL_SECONDS;
  return Math.max(1, Math.min(MAX_WRITE_URL_TTL_SECONDS, Math.floor(requested)));
}

function assertSize(size: number, max: number): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > max) {
    throw new Error(`object size ${size} is outside the allowed range`);
  }
}

function sseInput(sse: WriteSse): { ServerSideEncryption?: 'AES256' | 'aws:kms'; SSEKMSKeyId?: string } {
  if (sse.mode === 's3-sse-s3') return { ServerSideEncryption: 'AES256' };
  if (sse.mode === 's3-sse-kms') {
    if (!sse.keyId) throw new Error('KMS encryption requires a key id');
    return { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: sse.keyId };
  }
  return {};
}

function sseHeaders(sse: WriteSse): Record<string, string> {
  if (sse.mode === 's3-sse-s3') return { 'x-amz-server-side-encryption': 'AES256' };
  if (sse.mode === 's3-sse-kms') {
    return {
      'x-amz-server-side-encryption': 'aws:kms',
      'x-amz-server-side-encryption-aws-kms-key-id': sse.keyId,
    };
  }
  return {};
}

function client(cfg: StorageProviderConfig) {
  return buildS3StorageClient(cfg);
}

/**
 * The client used for presigning device uploads. The SDK otherwise computes a
 * body checksum while signing — of the EMPTY body a presign request carries —
 * and signs it into the URL, so the store would refuse every real upload.
 * The device sends the body; only the size is signed by default. An explicit
 * digest comes from the device, never the SDK.
 */
function presignClient(cfg: StorageProviderConfig) {
  return buildS3StorageClient(cfg, { requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
}

// One authorized destination per request. Mixed GET/upload batches use the
// upload checksum options even when the first signed URL is a GET.
export function createPresignBatch(cfg: StorageProviderConfig, uploads = true) {
  let storage: ReturnType<typeof presignClient> | undefined;
  return {
    forConfig(config: StorageProviderConfig, getClient?: typeof presignClient) {
      if (config !== cfg) throw new Error('Signing stopped because the storage configuration changed. Retry the batch.');
      return storage ??= uploads || !getClient ? presignClient(cfg) : getClient(cfg);
    },
    destroy() {
      storage?.client.destroy();
    },
  };
}

export type PresignBatch = ReturnType<typeof createPresignBatch>;

async function presign(
  s3: ReturnType<typeof presignClient>['client'],
  command: PutObjectCommand | UploadPartCommand,
  headers: Record<string, string>,
  expiresInSeconds: number,
): Promise<PresignedWrite> {
  const expiresIn = ttlSeconds(expiresInSeconds);
  const names = new Set(Object.keys(headers));
  const url = await (getSignedUrl as (...args: unknown[]) => Promise<string>)(s3, command, {
    expiresIn,
    // Every header the device must send is signed, and stays a header (an
    // x-amz-* header would otherwise be hoisted into the query string).
    signableHeaders: names,
    unhoistableHeaders: names,
  });
  return { url, headers: { ...headers }, expiresAt: new Date(Date.now() + expiresIn * 1000) };
}

export type PutDigest = { sha256: string; md5?: never } | { md5: string; sha256?: never } | { sha256?: never; md5?: never };
export type CompletedPart = { partNumber: number; etag: string; sha256?: string };

export async function presignPutObject(
  cfg: StorageProviderConfig,
  key: string,
  size: number,
  sse: WriteSse,
  opts: { expiresInSeconds: number; ifNoneMatch: boolean } & PutDigest,
  batch?: PresignBatch,
): Promise<PresignedWrite> {
  assertSize(size, MAX_SINGLE_PUT_BYTES);
  const { bucket, client: s3 } = batch?.forConfig(cfg) ?? presignClient(cfg);
  const headers: Record<string, string> = { 'content-length': String(size), ...sseHeaders(sse) };
  if (opts.ifNoneMatch) headers['if-none-match'] = '*';
  if (opts.sha256) headers['x-amz-checksum-sha256'] = opts.sha256;
  if (opts.md5) headers['content-md5'] = opts.md5;
  const command = new PutObjectCommand({
    ...(opts.sha256 ? { ChecksumSHA256: opts.sha256 } : {}),
    ...(opts.md5 ? { ContentMD5: opts.md5 } : {}),
    Bucket: bucket,
    Key: key,
    ContentLength: size,
    ...sseInput(sse),
    ...(opts.ifNoneMatch ? { IfNoneMatch: '*' } : {}),
  });
  return presign(s3, command, headers, opts.expiresInSeconds);
}

export async function presignUploadPart(
  cfg: StorageProviderConfig,
  key: string,
  uploadId: string,
  partNumber: number,
  size: number,
  expiresInSeconds: number,
  sha256?: string,
  batch?: PresignBatch,
): Promise<PresignedWrite> {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) {
    throw new Error(`part number ${partNumber} is outside the allowed range`);
  }
  assertSize(size, MAX_SINGLE_PUT_BYTES);
  const { bucket, client: s3 } = batch?.forConfig(cfg) ?? presignClient(cfg);
  const command = new UploadPartCommand({
    Bucket: bucket,
    Key: key,
    UploadId: uploadId,
    PartNumber: partNumber,
    ...(sha256 ? { ChecksumSHA256: sha256 } : {}),
    ContentLength: size,
  });
  const headers: Record<string, string> = { 'content-length': String(size) };
  if (sha256) headers['x-amz-checksum-sha256'] = sha256;
  return presign(s3, command, headers, expiresInSeconds);
}

/** Server-side encryption as storage reported it for a new object or upload (null: not reported). */
export type ConfirmedSse = { algorithm: string | null; kmsKeyId: string | null };

function confirmedSseOf(out: { ServerSideEncryption?: unknown; SSEKMSKeyId?: unknown }): ConfirmedSse {
  return {
    algorithm: typeof out.ServerSideEncryption === 'string' && out.ServerSideEncryption ? out.ServerSideEncryption : null,
    kmsKeyId: typeof out.SSEKMSKeyId === 'string' && out.SSEKMSKeyId ? out.SSEKMSKeyId : null,
  };
}

/**
 * Creates a multipart upload with the planned encryption and reports the
 * encryption STORAGE confirmed for it.
 *
 * Some stores (MinIO) encrypt an upload created with SSE but say nothing about
 * it in the CreateMultipartUpload answer; they do report it on every
 * UploadPart. When encryption was requested and the create answer is silent,
 * the upload's encryption is read from a zero-byte probe part of the same
 * upload, before any device data is sent to it. The probe takes the last part
 * number: a completion never lists it unless the device's own part of that
 * number has replaced it, and an abort discards it. A silent probe stays
 * unconfirmed, and a create that reported encryption (the same or another) is
 * never probed. If the probe fails, the upload is aborted and the error thrown.
 */
export async function createMultipartUpload(
  cfg: StorageProviderConfig,
  key: string,
  sse: WriteSse,
  checksumAlgorithm?: 'SHA256',
): Promise<{ uploadId: string; encryption: ConfirmedSse }> {
  const { bucket, client: s3 } = client(cfg);
  const out = await s3.send(new CreateMultipartUploadCommand({
    Bucket: bucket, Key: key, ...sseInput(sse),
    ...(checksumAlgorithm ? { ChecksumAlgorithm: checksumAlgorithm } : {}),
  }), bounded());
  if (!out.UploadId) throw new Error('storage did not return a multipart upload id');
  const uploadId = out.UploadId;
  let encryption = confirmedSseOf(out);
  if (sse.mode !== 'disabled' && !encryption.algorithm) {
    try {
      // Sent like a device part: no SDK body checksum.
      const { client: probeClient } = presignClient(cfg);
      const part = await probeClient.send(new UploadPartCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: MAX_PARTS,
        ContentLength: 0,
        ...(checksumAlgorithm ? { ChecksumSHA256: createHash('sha256').digest('base64') } : {}),
        Body: new Uint8Array(0),
      }), bounded());
      encryption = confirmedSseOf(part);
    } catch (err) {
      await abortMultipartUpload(cfg, key, uploadId).catch(() => undefined);
      throw err;
    }
  }
  return { uploadId, encryption };
}

export async function completeMultipartUpload(
  cfg: StorageProviderConfig,
  key: string,
  uploadId: string,
  parts: CompletedPart[],
  opts: { ifNoneMatch: boolean },
): Promise<void> {
  const { bucket, client: s3 } = client(cfg);
  const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  try {
    await s3.send(new CompleteMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: {
        Parts: ordered.map((p) => ({
          PartNumber: p.partNumber, ETag: p.etag,
          ...(p.sha256 ? { ChecksumSHA256: p.sha256 } : {}),
        })),
      },
      ...(opts.ifNoneMatch ? { IfNoneMatch: '*' } : {}),
    }), bounded(MULTIPART_COMPLETE_TIMEOUT_MS));
  } catch (err) {
    if (isPreconditionFailed(err)) throw new ObjectExistsError(key);
    throw err;
  }
}

/** Aborts one multipart upload. An upload that no longer exists counts as aborted. */
export async function abortMultipartUpload(cfg: StorageProviderConfig, key: string, uploadId: string): Promise<void> {
  const { bucket, client: s3 } = client(cfg);
  try {
    await s3.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }), bounded());
  } catch (err) {
    if (errorName(err) === 'NoSuchUpload' || httpStatusOf(err) === 404) return;
    throw err;
  }
}

// S3 can answer 403 for a missing key when the credential cannot list the bucket.
export function isHeadForbidden(err: unknown): boolean {
  return httpStatusOf(err) === 403;
}

export type HeadReader = ((key: string, signal?: AbortSignal) => Promise<HeadMetadata | null>) & { destroy?: () => void };

export type HeadMetadata = { size: number; etag: string | null; sha256: string | null };

/** Reuse one client across the batch. Preserve the provider's ETag and composite suffix verbatim. */
export function createHeadReader(cfg: StorageProviderConfig): HeadReader {
  const { bucket, client: s3 } = client(cfg);
  const read = async (key: string, signal?: AbortSignal): Promise<HeadMetadata | null> => {
    try {
      const out = await s3.send(new HeadObjectCommand({
        Bucket: bucket, Key: key, ChecksumMode: 'ENABLED',
      }), signal ? { abortSignal: signal } : bounded());
      const size = out.ContentLength;
      if (size === undefined || !Number.isSafeInteger(size) || size < 0) throw new Error('Invalid HEAD content length');
      return { size, etag: out.ETag ?? null, sha256: out.ChecksumSHA256 ?? null };
    } catch (err) {
      if (httpStatusOf(err) === 404) return null;
      throw err;
    }
  };
  return Object.assign(read, { destroy: () => s3.destroy() });
}

export async function listMultipartUploads(
  cfg: StorageProviderConfig,
  prefix: string,
): Promise<Array<{ key: string; uploadId: string }>> {
  if (!prefix.endsWith('/')) throw new Error('multipart listing prefix must end with "/"');
  const { bucket, client: s3 } = client(cfg);
  const out: Array<{ key: string; uploadId: string }> = [];
  let keyMarker: string | undefined;
  let uploadIdMarker: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const res = await s3.send(new ListMultipartUploadsCommand({
      Bucket: bucket,
      Prefix: prefix,
      ...(keyMarker ? { KeyMarker: keyMarker } : {}),
      ...(uploadIdMarker ? { UploadIdMarker: uploadIdMarker } : {}),
    }), bounded());
    for (const u of res.Uploads ?? []) {
      if (u.Key && u.UploadId && u.Key.startsWith(prefix)) out.push({ key: u.Key, uploadId: u.UploadId });
    }
    if (!res.IsTruncated) break;
    keyMarker = res.NextKeyMarker;
    uploadIdMarker = res.NextUploadIdMarker;
    if (!keyMarker && !uploadIdMarker) break;
  }
  return out;
}

export async function listKeysUnderPrefix(
  cfg: StorageProviderConfig,
  prefix: string,
  opts: { maxKeys: number; continuationToken?: string | null },
): Promise<{ keys: string[]; nextToken: string | null }> {
  if (!prefix.endsWith('/')) throw new Error('listing prefix must end with "/"');
  const { bucket, client: s3 } = client(cfg);
  const res = await s3.send(new ListObjectsV2Command({
    Bucket: bucket,
    Prefix: prefix,
    MaxKeys: Math.max(1, Math.min(1000, Math.floor(opts.maxKeys))),
    ...(opts.continuationToken ? { ContinuationToken: opts.continuationToken } : {}),
  }), bounded());
  const keys = (res.Contents ?? [])
    .map((o) => o.Key)
    .filter((k): k is string => typeof k === 'string' && k.startsWith(prefix));
  return { keys, nextToken: res.IsTruncated && res.NextContinuationToken ? res.NextContinuationToken : null };
}

export async function deleteKeys(
  cfg: StorageProviderConfig,
  keys: string[],
): Promise<{ deleted: string[]; failed: Array<{ key: string; code: string }> }> {
  const { bucket, client: s3 } = client(cfg);
  const deleted: string[] = [];
  const failed: Array<{ key: string; code: string }> = [];
  for (let i = 0; i < keys.length; i += DELETE_OBJECTS_BATCH_KEYS) {
    const batch = keys.slice(i, i + DELETE_OBJECTS_BATCH_KEYS);
    const res = await s3.send(new DeleteObjectsCommand({
      Bucket: bucket,
      Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: false },
    }), bounded());
    for (const d of res.Deleted ?? []) if (d.Key) deleted.push(d.Key);
    for (const e of res.Errors ?? []) if (e.Key) failed.push({ key: e.Key, code: e.Code ?? 'unknown' });
  }
  return { deleted, failed };
}

export type ConditionalWriteProbeResult = {
  supported: boolean;
  /** precondition_enforced | condition_ignored | probe_write_failed | unexpected_response | invalid_destination_prefix */
  reason:
    | 'precondition_enforced'
    | 'condition_ignored'
    | 'probe_write_failed'
    | 'unexpected_response'
    | 'invalid_destination_prefix';
};

/**
 * Whether the destination honours a create-only condition: writes one probe
 * object, then writes it again with `If-None-Match: *`. Only a 412 on the
 * second write proves support; a second write that succeeds (the condition
 * was ignored) or any error means "not supported", with the reason. Every
 * call is time-bounded. The probe object is removed by the version id each
 * write returned (on a versioned or object-lock bucket a plain delete would
 * only add a delete marker), best effort.
 *
 * The probe object is written where this destination writes new snapshots
 * (#7081): under `<prefix>/` when it has a valid key prefix — a credential
 * scoped to `bucket/<prefix>/*` cannot write at the bucket root — and at the
 * bucket root otherwise. `<prefix>/breeze-capability-probe/` is outside
 * `<prefix>/snapshots/`, so storage GC never lists it. A destination whose
 * stored prefix is invalid writes nowhere (mint refuses it), so it is
 * reported unsupported without any storage call — never probed at the
 * bucket root in its place.
 */
export async function probeConditionalWrites(cfg: StorageProviderConfig): Promise<ConditionalWriteProbeResult> {
  const writes = keyRootForNewSnapshot('s3', cfg);
  if (!writes.ok) return { supported: false, reason: 'invalid_destination_prefix' };
  const { bucket, client: s3 } = client(cfg);
  const key = physicalKeyFor(writes.root, `${CAPABILITY_PROBE_PREFIX}${randomUUID()}`);
  const versions: Array<string | undefined> = [];
  let result: ConditionalWriteProbeResult;
  try {
    const first = await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: 'probe', IfNoneMatch: '*' }), bounded());
    versions.push(first.VersionId);
    try {
      const second = await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: 'probe', IfNoneMatch: '*' }), bounded());
      versions.push(second.VersionId);
      result = { supported: false, reason: 'condition_ignored' };
    } catch (err) {
      result = isPreconditionFailed(err)
        ? { supported: true, reason: 'precondition_enforced' }
        : { supported: false, reason: 'unexpected_response' };
    }
  } catch {
    result = { supported: false, reason: 'probe_write_failed' };
  }
  const distinct = [...new Set(versions)];
  for (const versionId of distinct) {
    await s3.send(
      new DeleteObjectCommand({ Bucket: bucket, Key: key, ...(versionId ? { VersionId: versionId } : {}) }),
      bounded(),
    ).catch(() => undefined);
  }
  return result;
}
