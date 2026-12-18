import { tolerateUnparseableAbortDate } from './guardedS3Client';
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { PassThrough, type Readable } from 'node:stream';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { coerceS3EndpointUrl } from '@breeze/shared';
import { createReadStream, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

let s3Client: S3Client | null = null;

/**
 * Object storage is misconfigured (missing/unparseable env var). The operator
 * has to change `.env` — retrying will never help. Callers map this to a 503,
 * matching the existing `isS3Configured()` gate.
 *
 * `message` may quote the offending env var VALUE (credential-redacted) so the
 * fault is diagnosable in Sentry and the API log. Callers returning anything to
 * an HTTP client must use `clientMessage`, which names the env var and never
 * its value — see the S3_ENDPOINT case in `getS3Client`.
 */
export class S3ConfigError extends Error {
  /** Curated text safe for an API response body: names the env var, never its value. */
  readonly clientMessage: string;

  constructor(message: string, clientMessage?: string) {
    super(message);
    this.name = 'S3ConfigError';
    this.clientMessage = clientMessage ?? message;
  }
}

/**
 * An object storage request reached the provider (or tried to) and failed.
 * `message` is a curated, operator-actionable hint — safe to return in an API
 * response body. Callers map this to a 502.
 */
export class S3OperationError extends Error {
  readonly failureCode: S3FailureCode;
  readonly operation: string;

  constructor(operation: string, classification: S3FailureClassification, cause: unknown) {
    super(classification.message, { cause });
    this.name = 'S3OperationError';
    this.failureCode = classification.code;
    this.operation = operation;
  }
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new S3ConfigError(`Missing required env var: ${name}`);
  return value;
}

function requireBucket(): string {
  return requireEnv('S3_BUCKET');
}

/**
 * Strip `user:password@` userinfo out of any URL-ish substring so a
 * credential-bearing endpoint can't ride along inside an error message. Keeps
 * the rest of the value, which is the part that makes the fault diagnosable
 * (wrong scheme, stray quote, trailing slash).
 *
 * Matches on `<scheme>://<userinfo>@` rather than parsing, because the values
 * that reach here are by definition the ones `new URL()` refused.
 */
function redactUrlCredentials(text: string): string {
  return text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s@]*@/g, '$1***@');
}

function getS3Client(): S3Client {
  if (!s3Client) {
    const accessKeyId = requireEnv('S3_ACCESS_KEY');
    const secretAccessKey = requireEnv('S3_SECRET_KEY');

    // A scheme-less S3_ENDPOINT would otherwise reach the SDK and fail
    // opaquely inside @smithy/core's endpoint resolver the first time it's
    // used, instead of naming the misconfigured env var (Sentry BREEZE-P).
    // Two distinct failure modes depending on the shape — a bare host throws
    // `TypeError: Invalid URL`, a `host:port` parses to an empty host and
    // fails later as a connection error. See coerceS3EndpointUrl.
    let endpoint: string | undefined;
    try {
      endpoint = coerceS3EndpointUrl(process.env.S3_ENDPOINT);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // `coerceS3EndpointUrl` quotes the raw endpoint back in its message, and
      // an endpoint can carry inline credentials (`s3://key:secret@host`).
      // Two layers here: `redactUrlCredentials` strips the userinfo so no
      // secret sits in the Error at all (it would otherwise reach Sentry and
      // any `err.message` logger), and the client-facing variant drops the
      // value entirely so an API caller only learns which env var is wrong.
      throw new S3ConfigError(
        `Invalid S3_ENDPOINT env var: ${redactUrlCredentials(detail)}`,
        'The S3_ENDPOINT env var is not a valid URL. Expected a host (s3.example.com) or host:port (minio.local:9000), optionally prefixed with http:// or https://.'
      );
    }

    s3Client = tolerateUnparseableAbortDate(new S3Client({
      endpoint,
      region: process.env.S3_REGION || 'us-east-1',
      credentials: { accessKeyId, secretAccessKey },
      // Required for MinIO and other S3-compatible providers that use path-style URLs
      forcePathStyle: true,
    }));
  }
  return s3Client;
}

/** Test seam: the real cached platform client, and a reset so a test can rebuild it from env. */
export function __getS3ClientForTests(): S3Client {
  return getS3Client();
}
export function __resetS3ClientForTests(): void {
  s3Client = null;
}

export function isS3Configured(): boolean {
  return !!(process.env.S3_BUCKET && process.env.S3_ACCESS_KEY && process.env.S3_SECRET_KEY);
}

// Distinguishes a genuine "object not present" from a transport/auth fault.
// Only NotFound/NoSuchKey mean the key is absent; anything else (timeouts,
// AccessDenied, DNS, 5xx) is a real fault that callers must surface instead of
// masking as a 404 / silent disk fallback (#1807, #1808).
export function isS3NotFound(err: unknown): boolean {
  const errName = (err as { name?: string }).name;
  return errName === 'NotFound' || errName === 'NoSuchKey';
}

// ---------------------------------------------------------------------------
// Object storage failure classification (#2794)
//
// Every S3 fault used to escape as a bare `500 Internal Server Error`, so a
// self-hoster had no path from "Failed to upload version" to a cause. These
// map the codes the AWS SDK / Node net+TLS layers actually produce onto hints
// that name the env var to go fix.
// ---------------------------------------------------------------------------

export type S3FailureCode =
  | 'credentials_invalid'
  | 'credentials_signature'
  | 'bucket_missing'
  | 'access_denied'
  | 'region_mismatch'
  | 'clock_skew'
  | 'endpoint_refused'
  | 'endpoint_dns'
  | 'endpoint_unreachable'
  | 'endpoint_tls'
  | 'provider_error'
  | 'unknown';

export interface S3FailureClassification {
  /** Stable short code for logs, tests, and support triage. */
  code: S3FailureCode;
  /** Operator-actionable hint. Curated text only — never raw provider output. */
  message: string;
}

const S3_FAILURE_RULES: ReadonlyArray<{
  codes: readonly string[];
  code: S3FailureCode;
  message: string;
}> = [
  {
    codes: ['InvalidAccessKeyId', 'InvalidAccessKeyID', 'InvalidSecurity', 'InvalidClientTokenId'],
    code: 'credentials_invalid',
    message:
      'Object storage rejected the access key. Check that S3_ACCESS_KEY names a key that exists on the storage provider.',
  },
  {
    codes: ['SignatureDoesNotMatch'],
    code: 'credentials_signature',
    message:
      'Object storage rejected the request signature. Check S3_SECRET_KEY for a typo, a truncated value, or trailing whitespace.',
  },
  {
    codes: ['NoSuchBucket'],
    code: 'bucket_missing',
    message:
      'The configured bucket does not exist on the storage provider. Check S3_BUCKET, and create the bucket if it has not been created yet.',
  },
  {
    codes: ['AccessDenied', 'AllAccessDisabled'],
    code: 'access_denied',
    message:
      'Object storage denied access to the bucket. The credentials are valid but are not allowed to write here — grant s3:PutObject on this bucket. Some providers also return this when the bucket does not exist.',
  },
  {
    codes: ['PermanentRedirect', 'AuthorizationHeaderMalformed', 'IllegalLocationConstraintException'],
    code: 'region_mismatch',
    message:
      'Object storage reported a region mismatch for the bucket. Check that S3_REGION matches the region the bucket was created in.',
  },
  {
    codes: ['RequestTimeTooSkewed'],
    code: 'clock_skew',
    message:
      'Object storage rejected the request because the API server clock is too far from the storage provider clock. Check time sync (NTP) on the API host.',
  },
  {
    codes: ['ECONNREFUSED'],
    code: 'endpoint_refused',
    message:
      'The API server could not connect to the object storage endpoint (connection refused). Check the host and port in S3_ENDPOINT and that the storage service is running.',
  },
  {
    codes: ['ENOTFOUND', 'EAI_AGAIN'],
    code: 'endpoint_dns',
    message:
      'The object storage endpoint hostname could not be resolved. Check S3_ENDPOINT for a typo, and that the name resolves from inside the API container.',
  },
  {
    codes: ['ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'TimeoutError', 'RequestTimeout'],
    code: 'endpoint_unreachable',
    message:
      'The connection to object storage timed out or was reset. Check network reachability and any firewall between the API server and S3_ENDPOINT.',
  },
  {
    codes: [
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'SELF_SIGNED_CERT_IN_CHAIN',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'EPROTO',
    ],
    code: 'endpoint_tls',
    message:
      'The TLS connection to object storage failed. If the endpoint uses a private or self-signed certificate, add its CA to the API container trust store; also check whether S3_ENDPOINT should be http:// rather than https://.',
  },
];

/** Codes only recognisable by prefix, e.g. every OpenSSL `CERT_*` variant. */
const TLS_CODE_PREFIXES = ['CERT_'] as const;

/**
 * Collect every plausible error code from an error and its `cause` chain. The
 * SDK surfaces service faults on `name`/`Code` but wraps socket and TLS faults,
 * where the useful code sits on `code` one or more levels down.
 */
function collectErrorCodes(err: unknown, depth = 0): string[] {
  if (!err || typeof err !== 'object' || depth > 4) return [];
  const e = err as { name?: unknown; code?: unknown; Code?: unknown; cause?: unknown };
  const own: string[] = [];
  for (const raw of [e.name, e.code, e.Code]) {
    if (typeof raw === 'string' && raw !== '') own.push(raw);
  }
  return [...own, ...collectErrorCodes(e.cause, depth + 1)];
}

function findHttpStatus(err: unknown, depth = 0): number | undefined {
  if (!err || typeof err !== 'object' || depth > 4) return undefined;
  const e = err as { $metadata?: { httpStatusCode?: unknown }; cause?: unknown };
  const status = e.$metadata?.httpStatusCode;
  if (typeof status === 'number') return status;
  return findHttpStatus(e.cause, depth + 1);
}

/**
 * Provider error codes are a fixed vocabulary, not user or credential data, so
 * echoing one is safe — but clamp the shape anyway so a hostile or malformed
 * value can't inject newlines into a log line or smuggle text into a response.
 */
function sanitizeCode(code: string | undefined): string | undefined {
  if (!code) return undefined;
  const cleaned = code.replace(/[^A-Za-z0-9_.:-]/g, '');
  return cleaned === '' ? undefined : cleaned.slice(0, 64);
}

/**
 * Map an object storage failure onto an operator-actionable hint.
 *
 * The returned message is deliberately built from curated strings plus (at
 * most) a sanitized provider error code. It never includes the raw SDK/provider
 * message: `SignatureDoesNotMatch` and `AccessDenied` responses can echo the
 * access key id and the string-to-sign, and this text is returned to an API
 * caller.
 */
export function classifyS3Failure(err: unknown): S3FailureClassification {
  const codes = collectErrorCodes(err);

  for (const candidate of codes) {
    const rule = S3_FAILURE_RULES.find((r) => r.codes.includes(candidate));
    if (rule) return { code: rule.code, message: rule.message };
    if (TLS_CODE_PREFIXES.some((prefix) => candidate.startsWith(prefix))) {
      const tls = S3_FAILURE_RULES.find((r) => r.code === 'endpoint_tls')!;
      return { code: 'endpoint_tls', message: tls.message };
    }
  }

  const httpStatus = findHttpStatus(err);
  if (typeof httpStatus === 'number' && httpStatus >= 500) {
    return {
      code: 'provider_error',
      message: `Object storage returned a server error (HTTP ${httpStatus}). The storage provider is unhealthy or throttling; check its own logs.`,
    };
  }

  // `name` is first in the collected list, so it is the most descriptive code
  // available for an unmapped fault (e.g. MinIO's XMinio* codes).
  const label = sanitizeCode(codes.find((c) => c !== 'Error' && c !== 'TypeError'));
  return {
    code: 'unknown',
    message: label
      ? `Object storage rejected the request (${label}). Check the API server logs for the full error.`
      : 'Object storage rejected the request for an unrecognized reason. Check the API server logs for the full error.',
  };
}

/**
 * Bucket + endpoint HOST for log lines. `URL.host` intentionally drops any
 * userinfo, path, and query, so an endpoint carrying embedded credentials or a
 * signed URL cannot leak through this.
 */
function describeS3Endpoint(): string {
  const raw = process.env.S3_ENDPOINT;
  if (!raw) return 'aws-default';
  try {
    const coerced = coerceS3EndpointUrl(raw);
    return coerced ? new URL(coerced).host : 'aws-default';
  } catch {
    return 'unparseable';
  }
}

/**
 * Log an object storage fault with enough context to grep for in
 * `docker logs breeze-api`, then wrap it for the caller.
 *
 * What is logged: our failure code, the sanitized provider code, the HTTP
 * status, the bucket, the endpoint host, and the key PREFIX. What is
 * deliberately not logged: the raw provider message (can echo the access key
 * id and string-to-sign) and the object's final path segment (an
 * operator-supplied filename, i.e. untrusted log input). The original error is
 * preserved as `cause` so Sentry still receives full detail.
 */
function wrapS3Failure(
  operation: string,
  bucket: string,
  s3Key: string,
  err: unknown
): S3OperationError {
  const classification = classifyS3Failure(err);
  const providerCode = sanitizeCode(collectErrorCodes(err).find((c) => c !== 'Error')) ?? 'unknown';
  const httpStatus = findHttpStatus(err) ?? 'none';
  const keyPrefix = s3Key.slice(0, s3Key.lastIndexOf('/') + 1).replace(/[^A-Za-z0-9_./:-]/g, '');
  // S3_BUCKET is operator-set rather than request input, but it lands in the
  // same log line as the sanitized fields — clamp it identically so no env
  // value can break the line format.
  const safeBucket = bucket.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);

  console.error(
    `[s3Storage] ${operation} failed: reason=${classification.code} ` +
      `providerCode=${providerCode} httpStatus=${httpStatus} ` +
      `bucket=${safeBucket} endpoint=${describeS3Endpoint()} keyPrefix=${keyPrefix}`
  );

  return new S3OperationError(operation, classification, err);
}

async function computeFileChecksum(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  await pipeline(stream, hash);
  return hash.digest('hex');
}

async function getRemoteObjectState(
  bucket: string,
  key: string
): Promise<{ exists: boolean; checksum: string | null; size: number | null }> {
  try {
    const client = getS3Client();
    const resp = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return {
      exists: true,
      checksum: resp.Metadata?.sha256 ?? null,
      size: typeof resp.ContentLength === 'number' ? resp.ContentLength : null,
    };
  } catch (err: unknown) {
    const code = (err as { name?: string }).name;
    if (code === 'NotFound' || code === 'NoSuchKey') {
      return { exists: false, checksum: null, size: null };
    }
    throw err;
  }
}

export async function uploadBinary(localPath: string, s3Key: string, checksum?: string): Promise<void> {
  const bucket = requireBucket();
  const client = getS3Client();
  // Stat first: a missing file throws here, before any stream exists (#14327).
  const stat = statSync(localPath);
  const source = createReadStream(localPath);
  // The SDK checksums and frames the body from its own listeners on the stream
  // it is given. When that stream errors part-way, the SDK's checksum promise
  // rejects with nothing awaiting it, and the request waits forever on a body
  // that never ends. So the SDK gets a relay that never errors, and a failed
  // open or read aborts the request instead; the caller sees the read error.
  // Ending the relay without an error releases anything still reading it.
  const body = new PassThrough();
  const abort = new AbortController();
  let sourceError: unknown;
  source.on('error', (err) => {
    sourceError ??= err;
    abort.abort(err);
    body.destroy();
  });
  source.pipe(body);

  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: s3Key,
        Body: body,
        ContentLength: stat.size,
        ContentType: 'application/octet-stream',
        Metadata: checksum ? { sha256: checksum } : undefined,
      }),
      { abortSignal: abort.signal }
    );
  } catch (err) {
    // Bare `client.send` used to let every storage fault reach the global error
    // handler as an opaque 500 (#2794). Classify + log here so both the API
    // caller and `docker logs breeze-api` get something actionable.
    throw wrapS3Failure('uploadBinary', bucket, s3Key, sourceError ?? err);
  } finally {
    source.destroy();
    body.destroy();
  }
}

/**
 * Put an in-memory buffer with a real content type (W08 #3902). `uploadBinary`
 * only streams a LOCAL PATH as `application/octet-stream`, which is wrong for
 * ticket attachments: the stored ContentType is what the authenticated content
 * route echoes back, and octet-stream would turn every inline image into a
 * download. `sha256` is stored as object metadata so an operator can verify an
 * object against its row without reading the bytes.
 */
export async function putObjectBuffer(
  key: string,
  body: Buffer,
  contentType: string,
  sha256: string,
): Promise<void> {
  const bucket = requireBucket();
  const client = getS3Client();
  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentLength: body.length,
        ContentType: contentType,
        Metadata: { sha256 },
      })
    );
  } catch (err) {
    throw wrapS3Failure('putObjectBuffer', bucket, key, err);
  }
}

/**
 * Open an object for streaming (W08 #3902). A genuinely absent key resolves to
 * `{ body: null }` so the caller can 404; every other fault (timeout,
 * AccessDenied, DNS, 5xx) is classified and thrown, never masked as a 404
 * (#1807, #1808).
 */
export async function getObjectStream(
  key: string,
  signal?: AbortSignal,
): Promise<{ body: Readable | null; contentLength: number | null }> {
  if (staleObjectKeys.has(key)) return { body: null, contentLength: null };
  const bucket = requireBucket();
  const client = getS3Client();
  try {
    // `signal` also governs the body once it is streaming: aborting it later
    // destroys the stream.
    const resp = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key }),
      signal ? { abortSignal: signal } : undefined,
    );
    return {
      body: (resp.Body as unknown as Readable) ?? null,
      contentLength: typeof resp.ContentLength === 'number' ? resp.ContentLength : null,
    };
  } catch (err) {
    if (isS3NotFound(err)) return { body: null, contentLength: null };
    throw wrapS3Failure('getObjectStream', bucket, key, err);
  }
}

/** S3 caps a single DeleteObjects request at 1000 keys. */
const DELETE_OBJECTS_BATCH = 1000;

/**
 * Batch-delete object keys (W08 #3902), <=1000 per request.
 *
 * THROWS when the provider reports a per-key error. This is load-bearing for
 * the org-erasure contract (spec D9): erasure deletes objects BEFORE rows, so a
 * silently-swallowed partial failure would leave customer bytes in the bucket
 * with no row left to find them by. Erasure is rerunnable precisely because
 * this throws and the rows survive.
 */
export async function deleteObjects(keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return; // never send a zero-key delete
  const bucket = requireBucket();
  const client = getS3Client();
  for (let i = 0; i < keys.length; i += DELETE_OBJECTS_BATCH) {
    const chunk = keys.slice(i, i + DELETE_OBJECTS_BATCH);
    let resp: { Errors?: Array<{ Key?: string; Code?: string; Message?: string }> };
    try {
      resp = await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
        })
      );
    } catch (err) {
      throw wrapS3Failure('deleteObjects', bucket, chunk[0] ?? '', err);
    }
    const errors = resp?.Errors ?? [];
    if (errors.length > 0) {
      const first = errors[0]!;
      throw wrapS3Failure(
        'deleteObjects',
        bucket,
        first.Key ?? chunk[0] ?? '',
        Object.assign(new Error(`${errors.length} object(s) failed to delete: ${first.Code ?? 'unknown'} ${first.Message ?? ''}`.trim()), {
          name: first.Code ?? 'DeleteObjectsPartialFailure',
        }),
      );
    }
  }
}

/**
 * Best-effort compensating delete for a key that was successfully uploaded
 * but whose owning DB row never got created (e.g. the chunked-upload
 * `/complete` route's version insert fails after `uploadBinary` already
 * wrote the object). Callers should not let a failure here mask the
 * original error — log it (captureException) and still surface the
 * original fault to the client.
 */
export async function deleteBinary(s3Key: string): Promise<void> {
  const bucket = requireBucket();
  const client = getS3Client();
  try {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: s3Key }));
  } catch (err) {
    throw wrapS3Failure('deleteBinary', bucket, s3Key, err);
  }
}

let presignTtlWarned = false;

export async function getPresignedUrl(
  s3Key: string,
  ttlSeconds?: number,
  signal?: AbortSignal,
): Promise<string> {
  if (staleObjectKeys.has(s3Key)) throw staleObjectNotFound(s3Key);
  const bucket = requireBucket();
  const client = getS3Client();
  const rawTtl = parseInt(process.env.S3_PRESIGN_TTL || '900', 10);
  if (process.env.S3_PRESIGN_TTL && (!Number.isFinite(rawTtl) || rawTtl <= 0) && !presignTtlWarned) {
    console.warn(`[s3Storage] Invalid S3_PRESIGN_TTL="${process.env.S3_PRESIGN_TTL}", using default 900`);
    presignTtlWarned = true;
  }
  const ttl = ttlSeconds ?? (Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 900);

  // Presigned URLs are valid even for non-existent keys, so verify first
  await client.send(
    new HeadObjectCommand({ Bucket: bucket, Key: s3Key }),
    signal ? { abortSignal: signal } : undefined,
  );

  return (getSignedUrl as any)(client, new GetObjectCommand({ Bucket: bucket, Key: s3Key }), {
    expiresIn: ttl,
  });
}

export interface SyncResult {
  uploaded: number;
  skipped: number;
  errors: string[];
  /**
   * Keys whose upload still failed after retrying (#7574). Each is tombstoned
   * for this process (readers treat it as missing and fall back to disk) and
   * its previous object is deleted best-effort. Callers should alert on it.
   */
  failedKeys: string[];
  /** True when the directory itself could not be read, so nothing was synced. */
  readFailed?: boolean;
}

export interface SyncDirectoryOptions {
  /** Attempts per file before giving up (default 3). */
  attempts?: number;
  /** Delay between attempts (default 1000 ms). */
  retryDelayMs?: number;
  /**
   * What a key whose upload failed does with the object already there.
   * true (the default): tombstone and delete it, because under an
   * unversioned key it is a previous release's object (#7574). false: keep
   * it, for keys that only ever hold one release's bytes (the kept
   * `<prefix>/versions/<version>/` copies, #12843), where the existing object
   * is the only copy of that release and a transient fault must not destroy it.
   */
  evictOnFailure?: boolean;
}

// #7574: keys whose S3 object is known NOT to hold the bytes staged on disk —
// the current release's upload failed, so whatever sits at the key (if
// anything) is a previous release's object. agent_versions already advertises
// the staged file's checksum, so presigning that object would hand agents old
// bytes under the new checksum (the #7516 checksum-loop shape). The readers
// below treat a tombstoned key exactly like a missing object, which every
// download path already handles by serving the staged file from disk.
//
// In-process only: the compensating delete in syncDirectory is what protects
// other API replicas; this set covers the case where that delete fails too.
const staleObjectKeys = new Set<string>();

/** Stands in for a provider 404 on a tombstoned key — `isS3NotFound` is true. */
function staleObjectNotFound(key: string): Error {
  const err = new Error(
    `S3 object ${key} is stale (its upload for the current release failed); treating it as missing`,
  );
  err.name = 'NotFound';
  return err;
}

export async function syncDirectory(
  localDir: string,
  s3Prefix: string,
  options: SyncDirectoryOptions = {},
): Promise<SyncResult> {
  const bucket = requireBucket();
  const attempts = Math.max(1, options.attempts ?? 3);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 1000);
  const result: SyncResult = { uploaded: 0, skipped: 0, errors: [], failedKeys: [] };

  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(localDir, { withFileTypes: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(`Failed to read directory ${localDir}: ${msg}`);
    result.readFailed = true;
    return result;
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;

    const filePath = join(localDir, entry.name);
    const s3Key = `${s3Prefix}/${entry.name}`;

    // Boot awaits this sync. Once one file has exhausted its retries, S3 is
    // probably down rather than flaky: give the rest a single attempt so an
    // outage costs one retry cycle per prefix, not one per file.
    const fileAttempts = result.failedKeys.length > 0 ? 1 : attempts;
    let lastError: unknown;
    let synced = false;
    for (let attempt = 1; attempt <= fileAttempts && !synced; attempt++) {
      if (attempt > 1 && retryDelayMs > 0) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, retryDelayMs));
      }
      try {
        const localChecksum = await computeFileChecksum(filePath);
        const localSize = statSync(filePath).size;
        const remote = await getRemoteObjectState(bucket, s3Key);

        if (remote.exists && remote.checksum === localChecksum && remote.size === localSize) {
          result.skipped++;
        } else {
          await uploadBinary(filePath, s3Key, localChecksum);
          result.uploaded++;
        }
        staleObjectKeys.delete(s3Key);
        synced = true;
      } catch (err) {
        lastError = err;
      }
    }
    if (synced) continue;

    result.failedKeys.push(s3Key);
    const reason = lastError instanceof Error ? lastError.message : String(lastError);
    if (options.evictOnFailure === false) {
      result.errors.push(`${entry.name}: upload failed after ${fileAttempts} attempt(s): ${reason}; existing object kept`);
      continue;
    }

    // The key may still hold a previous release's object. Tombstone it first
    // (cannot fail), then try to remove the object so other replicas — and
    // this one after a restart — miss in S3 and serve from disk too.
    staleObjectKeys.add(s3Key);
    let deleteNote = 'previous object deleted';
    try {
      await deleteBinary(s3Key);
    } catch (err) {
      deleteNote =
        `previous object NOT deleted (${err instanceof Error ? err.message : String(err)}); ` +
        'other API replicas may still serve it until a sync succeeds';
    }
    result.errors.push(`${entry.name}: upload failed after ${fileAttempts} attempt(s): ${reason}; ${deleteNote}`);
  }

  return result;
}
