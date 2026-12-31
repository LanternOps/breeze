import { isPrivateCheckpoint } from '../../services/backupSeedProtection';
import { Hono } from 'hono';
import { checkpointRestoreRefusal, type AuditResult } from '@breeze/shared';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { and, count, desc, eq, inArray, not } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  backupJobs,
  backupSnapshots,
  bareMetalRecoveries,
  devices,
  recoveryBootMediaArtifacts,
  recoveryMediaArtifacts,
  recoveryTokens,
  restoreJobs,
} from '../../db/schema';
import { requireMfa, requirePermission, requireScope } from '../../middleware/auth';
import { checkProvenSecondFactor, spendProvenSecondFactor } from '../../middleware/provenSecondFactor';
import { writeAuditEvent, writeRouteAudit } from '../../services/auditEvents';
import { recordAggregatedRefusal } from '../../services/refusalAuditAggregator';
import { credentialLookupSourceIdentity } from '../../services/credentialLookupSourceLimit';
import { enqueueRecoveryMediaBuild } from '../../jobs/recoveryMediaWorker';
import { PERMISSIONS } from '../../services/permissions';
import { externalReferencePreflight } from '../../services/bareMetalRecoveryService';
import { negotiateRecoveryCapabilities, snapshotRequiresMembershipCapability } from '../../services/recoveryCapabilities';
import { readSnapshotFileIndexState } from '../../services/backupSnapshotFileIndex';
import { enqueueSnapshotFileIndexHydration } from '../../jobs/backupSnapshotFileIndexWorker';
import { normalizeStorageIdentity } from '../../jobs/backupRetention';
import {
  getBinarySource,
  getGithubReleaseArtifactManifestUrl,
  getGithubReleasePageUrl,
  getGithubReleaseVersion,
} from '../../services/binarySource';
import { lookupReleaseManifestAssetForDisplay } from '../../services/releaseArtifactManifest';
import {
  BMR_BOOTSTRAP_VERSION,
  BMR_MIN_HELPER_VERSION,
  asRecord,
  bootstrapServesKeyLayout,
  buildAuthenticatedBootstrapPayload,
  expireUnusedRecoveryTokens,
  RECOVERY_REQUIRES_TOKEN_MODE,
  generateRecoveryToken,
  hashRecoveryToken,
  isValidRecoveryTokenFormat,
  issueRecoverySessionRenewal,
  verifyRecoverySessionRenewal,
  resolveRecoveryTokenPresentation,
  resolveServerUrl,
  resolveSnapshotProviderConfig,
  syncExpiredRecoveryMediaArtifacts,
  toIsoString,
} from '../../services/recoveryBootstrap';
import { getAuthenticatedRecoveryDownloadTarget } from '../../services/recoveryDownloadService';
import { evaluateRecoveryIntegrity } from '../../services/backupRecoveryIntegrityGate';
import { CommandTypes } from '../../services/commandTypes';
import { checkRestoreIntegrityRequest, recordRequestAuthorization, restoreIntegrityResponse } from './restoreIntegrityGate';
import {
  getRecoveryMediaArtifact,
  getRecoveryMediaDownloadTarget,
  getRecoveryMediaSignatureDownloadTarget,
  listRecoveryMediaArtifacts,
  normalizeRecoveryMediaStatus,
  toRecoveryMediaSigningDetails,
} from '../../services/recoveryMediaService';
import { getCurrentRecoverySigningKey, getRecoverySigningKey, getRecoverySigningKeys } from '../../services/recoverySigning';
import { getTrustedClientIp, rateLimitIpKey } from '../../services/clientIp';
import { rateLimiter, refundRateLimitEntries } from '../../services/rate-limit';
import { getRedis } from '../../services/redis';
import { resolveScopedOrgId } from './helpers';
import { tokenMadeFor } from './bmrTokenMadeFor';
import {
  authorizeRouteResilienceResources,
  resolveRouteAuthorizedDeviceIds,
} from './resilienceAuthorization';
import { captureRecoveryAuthorizationSubject } from '../../services/recoveryAuthorizationSubject';
import {
  bmrAuthenticateSchema,
  bmrCompleteSchema,
  bmrCreateTokenSchema,
  bmrMediaCreateSchema,
  bmrMediaListSchema,
  bmrRecoveryBinarySignatureSchema,
  bmrTokenListSchema,
} from './schemas';

export const bmrRoutes = new Hono();
export const bmrPublicRoutes = new Hono();

const idParamSchema = z.object({ id: z.string().guid() });
const signingKeyParamSchema = z.object({ id: z.string().min(1) });
const BMR_AUTHENTICATE_TOKEN_LIMIT = 3;
const BMR_AUTHENTICATE_TOKEN_WINDOW_SECONDS = 60 * 60;
// #12566: the per-token authenticate limit is three buckets of the same size,
// so one kind of caller cannot use up another's allowance:
//   - first sign-ins (no renewal credential): `bmr:authenticate:token:<hash>`,
//     charged before the token is looked up, punitive (rejections count);
//   - renewals by a client holding the session renewal credential a previous
//     successful sign-in returned: `bmr:authenticate-renewal:token:<hash>`,
//     with refundOnReject so an honoured Retry-After actually works;
//   - capability refusals on a proven-valid token (REFUND_TO_REFUSED_BUCKET):
//     moved out of the first-sign-in bucket into
//     `bmr:authenticate-refused:token:<hash>`, and left in it once that is full.
// Before this, two refused browser Previews plus the helper's own first
// sign-in used the whole hour, and the helper's 55-minute renewal (and its
// own refused retries) were rejected until the restore aborted. A helper
// that predates the credential renews on the first-sign-in bucket; for it,
// moving the refused Previews out of that bucket is what keeps the renewal
// possible. The three buckets together allow a valid token's holder up to
// 3 first sign-ins, 3 refused ones and 3 renewals an hour; an unknown or
// guessed token still gets only the first-sign-in bucket.
const BMR_AUTHENTICATE_RENEWAL_TOKEN_LIMIT = BMR_AUTHENTICATE_TOKEN_LIMIT;
const BMR_AUTHENTICATE_REFUSED_TOKEN_LIMIT = BMR_AUTHENTICATE_TOKEN_LIMIT;
// Negotiation refusals reached only after the token row was found, was
// neither expired, revoked nor used, matched its snapshot and passed the
// integrity gate: the token itself is proven valid, so not counting them as
// first sign-ins tells the caller nothing a token holder does not already
// know. A guessed or unknown token never gets this far.
const REFUND_TO_REFUSED_BUCKET: ReadonlySet<string> = new Set(['capability_downgrade', 'client_capability_required', 'client_manifest_segments_required']);
// D13: getAuthenticatedRecoveryDownloadTarget is fetched ONE OBJECT PER FILE, so
// a legitimate bare-metal recovery of a 10,000+-file snapshot makes that many
// requests against this per-token limit in the course of a normal restore — a
// 10,047-file recovery hit 429 after ~134 objects at the old 100/minute limit.
// Every request here is already authenticated (a valid, unrevoked recovery
// token) and path-scoped to that one token's own snapshot by
// getAuthenticatedRecoveryDownloadTarget, so the residual abuse case is a
// stolen token brute-forcing paths within that same snapshot — a case the path
// scoping already bounds regardless of how high this request-rate ceiling is.
// 10,000/minute comfortably covers the largest recoveries seen while still
// bounding runaway retry loops.
const BMR_DOWNLOAD_TOKEN_LIMIT = 10_000;
const BMR_DOWNLOAD_TOKEN_WINDOW_SECONDS = 60;
// A per-IP backstop alongside the per-token limit above: the token limiter
// alone never engages for a request carrying no token, a malformed token, or
// a random guess — exactly the anonymous flood this route is otherwise
// exposed to (each such request still ran the system-wide expiry sweep
// below). Set to the same order of magnitude as the token limit so it never
// becomes the bottleneck for one legitimate large recovery running from a
// single machine — it exists to bound a source sending garbage, not to
// second-guess a valid, path-scoped token's own request volume.
const BMR_DOWNLOAD_IP_LIMIT = 10_000;
// Same per-IP backstop shape as BMR_DOWNLOAD_IP_LIMIT above, for the
// token-authed phase-progress route (bmrRecoveries.ts): the per-token limiter
// there never engages for a request carrying no token, a malformed token, or
// a random guess, leaving an anonymous flood of that route otherwise
// unbounded. Exported so bmrRecoveries.ts can size its call the same way the
// download route sizes its own.
export const BMR_PROGRESS_IP_LIMIT = 10_000;
// Bounds how often the system-wide expired-token sweep actually runs. It was
// previously invoked unconditionally on every single request to this public,
// unauthenticated route (before even the per-IP/per-token checks or token
// format validation) — an anonymous flood turned into a flood of full-table
// UPDATEs. The sweep itself is idempotent housekeeping (see
// expireUnusedRecoveryTokens's own docblock), so skipping it when another
// request already ran it recently is always safe.
const BMR_EXPIRY_SWEEP_MIN_INTERVAL_SECONDS = 30;
// Download requests from one source that have not (yet) presented a token
// that exists. The recovery helper sends its token on every request, one file
// at a time, and its charge is given back as soon as the token row is found,
// so a restore holds at most a request or two of this budget; a source sending
// no, malformed or unknown tokens is refused after 120 a minute, before the
// token lookup. The 10,000/min backstop above still bounds proven traffic.
// Unresolved client addresses: see chargeUnverifiedDownload.
export const BMR_DOWNLOAD_UNVERIFIED_IP_LIMIT = 120;
const recoveryDownloadQuerySchema = z.object({
  token: z.string().min(1).optional(),
  path: z.string().min(1).max(4096),
});

async function resolveAllowedSnapshotIds(orgId: string, allowedDeviceIds: string[]): Promise<string[]> {
  if (allowedDeviceIds.length === 0) return [];
  const snapshots = await db
    .select({ id: backupSnapshots.id })
    .from(backupSnapshots)
    .where(and(eq(backupSnapshots.orgId, orgId), inArray(backupSnapshots.deviceId, allowedDeviceIds)));
  return snapshots.map((snapshot) => snapshot.id);
}

type RecoveryDownloadTokenSource = 'query' | 'authorization' | 'x-recovery-token' | 'missing';

function getSessionStatus(row: {
  status: string;
  authenticatedAt?: Date | null;
  usedAt?: Date | null;
  completedAt?: Date | null;
}) {
  if (row.status === 'revoked' || row.status === 'expired') return row.status;
  if (row.completedAt || row.status === 'used') return 'completed';
  if (row.status === 'authenticated' || row.authenticatedAt || row.usedAt) return 'authenticated';
  return 'pending';
}

export function toTokenSummary(row: {
  id: string;
  deviceId: string;
  // Nullable since 2026-10-15-140004 (D17): a recovery token outlives its
  // snapshot's retention deletion (ON DELETE SET NULL), so an old/terminal
  // token can legitimately report snapshotId: null here.
  snapshotId: string | null;
  restoreType: string;
  status: string;
  createdAt: Date;
  expiresAt: Date;
  authenticatedAt?: Date | null;
  completedAt?: Date | null;
  usedAt?: Date | null;
  // Left-joined device names (list route only). `undefined` means the caller
  // did not join devices, so no `device` key is emitted; null means the join
  // found no visible device.
  deviceHostname?: string | null;
  deviceDisplayName?: string | null;
}) {
  const joinedDevice = row.deviceHostname === undefined && row.deviceDisplayName === undefined
    ? {}
    : {
        device: row.deviceHostname == null && row.deviceDisplayName == null
          ? null
          : { hostname: row.deviceHostname ?? null, displayName: row.deviceDisplayName ?? null },
      };
  return {
    ...joinedDevice,
    id: row.id,
    deviceId: row.deviceId,
    snapshotId: row.snapshotId,
    restoreType: row.restoreType,
    status: row.status,
    sessionStatus: getSessionStatus(row),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    authenticatedAt: row.authenticatedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    usedAt: row.usedAt?.toISOString() ?? null,
  };
}

function extractBearerToken(headerValue: string | null | undefined): string | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(trimmed);
  return bearerMatch ? bearerMatch[1]!.trim() : null;
}

function resolveRecoveryDownloadToken(c: any, queryToken?: string | null): { token: string | null; source: RecoveryDownloadTokenSource } {
  const authHeader = extractBearerToken(c.req.header('authorization'));
  if (authHeader) {
    return { token: authHeader, source: 'authorization' };
  }

  const headerToken = c.req.header('x-recovery-token')?.trim();
  if (headerToken) {
    return { token: headerToken, source: 'x-recovery-token' };
  }

  if (queryToken && queryToken.trim()) {
    return { token: queryToken.trim(), source: 'query' };
  }

  return { token: null, source: 'missing' };
}

function allowRecoveryQueryToken(): boolean {
  const value = process.env.BMR_RECOVERY_ALLOW_QUERY_TOKEN?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

function writeRecoveryDownloadAudit(
  c: any,
  params: {
    orgId: string | null;
    result: AuditResult;
    resourceId?: string | null;
    snapshotId?: string | null;
    path?: string;
    tokenSource: RecoveryDownloadTokenSource;
    statusCode?: number;
    reason?: string;
    providerType?: string | null;
    transferType?: 'redirect' | 'stream';
  }
) {
  writeAuditEvent(c, {
    orgId: params.orgId,
    action: 'bmr.recovery.download',
    resourceType: 'recovery_token',
    resourceId: params.resourceId ?? null,
    details: {
      snapshotId: params.snapshotId ?? null,
      path: params.path ?? null,
      tokenSource: params.tokenSource,
      statusCode: params.statusCode ?? null,
      reason: params.reason ?? null,
      providerType: params.providerType ?? null,
      transferType: params.transferType ?? null,
    },
    result: params.result,
    errorMessage: params.reason ?? undefined,
  });
}

function toMediaResponse(row: {
  id: string;
  tokenId: string;
  snapshotId: string;
  platform: string;
  architecture: string;
  status: string;
  checksumSha256: string | null;
  signatureFormat?: string | null;
  signingKeyId?: string | null;
  signedAt?: Date | null;
  metadata: unknown;
  createdAt: Date;
  completedAt: Date | null;
  tokenStatus?: string | null;
}) {
  const effectiveStatus = normalizeRecoveryMediaStatus(row);
  const signing = toRecoveryMediaSigningDetails(row);
  return {
    id: row.id,
    tokenId: row.tokenId,
    snapshotId: row.snapshotId,
    platform: row.platform,
    architecture: row.architecture,
    status: effectiveStatus,
    checksumSha256: row.checksumSha256,
    signatureFormat: signing.signatureFormat,
    signingKeyId: signing.signingKeyId,
    signedAt: signing.signedAt,
    publicKey: signing.publicKey,
    publicKeyPath: signing.publicKeyPath,
    metadata: asRecord(row.metadata),
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    downloadPath:
      effectiveStatus === 'ready_signed' || effectiveStatus === 'legacy_unsigned'
        ? `/api/v1/backup/bmr/media/${row.id}/download`
        : null,
    signatureDownloadPath:
      effectiveStatus === 'ready_signed' ? `/api/v1/backup/bmr/media/${row.id}/signature` : null,
  };
}

function toDownloadStreamResponse(
  target: {
    stream: NodeJS.ReadableStream & { destroy(): void };
    fileName: string;
    contentLength: number;
  },
  contentType: string
) {
  const webStream = new ReadableStream({
    start(controller) {
      target.stream.on('data', (chunk: string | Buffer) => {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        controller.enqueue(new Uint8Array(bytes));
      });
      target.stream.on('end', () => controller.close());
      target.stream.on('error', (error) => controller.error(error));
    },
    cancel() {
      target.stream.destroy();
    },
  });

  return new Response(webStream, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${target.fileName}"`,
      'Content-Length': String(target.contentLength),
      'Cache-Control': 'no-cache',
    },
  });
}

async function expireTokenArtifacts(orgId: string) {
  await expireUnusedRecoveryTokens();
  await syncExpiredRecoveryMediaArtifacts(orgId);
}

// D9 — the public, token-authenticated recovery routes below (bmrPublicRoutes,
// mounted BEFORE authMiddleware in routes/backup/index.ts) have no ambient DB
// access context: the caller presents an opaque bearer token, not a JWT, so
// there is no org to scope to until the token row itself has been looked up.
// That initial lookup is therefore done inside `withSystemDbAccessContext`
// (see each handler below) — but everything AFTER the row is found (snapshot,
// device, provider-config, and any writes back to the token row) must run
// scoped to THAT token's own org, never left at system scope. This mirrors
// `runInOrg` in routes/backup/restore.ts, including the defensive
// `runOutsideDbContext` wrap: these routes have no ambient context in
// production, but the wrap keeps this helper safe to reuse even if that ever
// changes.
/**
 * A download refused before any token row is found (no, malformed, disabled,
 * rate-limited or unknown token): no org is known, so instead of one audit
 * row per request it is counted per source and written once per interval
 * (services/refusalAuditAggregator.ts), with the first path cut to the sample
 * bound.
 */
function recordUnprovenDownloadRefusal(
  c: any,
  reason: string,
  message: string,
  path: string,
  tokenSource: RecoveryDownloadTokenSource,
): void {
  recordAggregatedRefusal(c, {
    action: 'bmr.recovery.download',
    reason,
    resourceType: 'recovery_token',
    errorMessage: message,
    sample: { path, tokenSource },
  });
}

/**
 * A sign-in refused before any token row is found (its own per-source limit,
 * a malformed, rate-limited or unknown token): no org is known, so it is
 * counted per source like the download refusals above.
 */
function recordUnprovenAuthenticateRefusal(
  c: any,
  reason: string,
  message: string,
  sample?: Record<string, string>,
): void {
  recordAggregatedRefusal(c, {
    action: 'bmr.recovery.authenticate',
    reason,
    resourceType: 'recovery_token',
    errorMessage: message,
    ...(sample ? { sample } : {}),
  });
}

/**
 * Charge the per-source budget for download requests whose token has not been
 * found yet (BMR_DOWNLOAD_UNVERIFIED_IP_LIMIT). `release` gives the charge back
 * once the token row exists. An unresolved client is charged on its socket
 * peer, widened as the other public recovery buckets are; with no peer at all
 * it is charged to one shared `unresolved` bucket at the same widened limit.
 * A real restore always has a socket peer and gives its charge back once its
 * token is found. The bucket is chosen from the trust setting and the socket
 * peer only, never from a forwarded header the installation does not trust.
 */
async function chargeUnverifiedDownload(
  c: any,
): Promise<{ refused: Response | null; release: () => Promise<void> }> {
  const identity = credentialLookupSourceIdentity(c);
  const key = `bmr:download-unverified:${identity.key}`;
  const limit = identity.widened
    ? BMR_DOWNLOAD_UNVERIFIED_IP_LIMIT * BMR_UNRESOLVED_IP_LIMIT_MULTIPLIER
    : BMR_DOWNLOAD_UNVERIFIED_IP_LIMIT;
  const redis = getRedis();
  // Refused requests give their slot back: demand above the budget is
  // throttled to it rather than locking the source out.
  const check = await rateLimiter(redis, key, limit, 60, 1, { refundOnReject: true });
  if (!check.allowed) {
    const retryAfter = Math.max(1, Math.ceil((check.resetAt.getTime() - Date.now()) / 1000));
    c.header('Retry-After', String(retryAfter));
    return {
      refused: c.json({ error: 'Rate limit exceeded. Please wait before retrying.' }, 429),
      release: async () => undefined,
    };
  }
  return {
    refused: null,
    release: async () => {
      if (check.entries?.length) await refundRateLimitEntries(redis, key, check.entries);
    },
  };
}

export function runInRecoveryOrgContext<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() =>
    withDbAccessContext({ scope: 'organization', orgId, accessibleOrgIds: [orgId] }, fn)
  );
}

const BMR_UNRESOLVED_IP_LIMIT_MULTIPLIER = 20;
const BMR_UNRESOLVED_EXCHANGE_MULTIPLIER = 3;
let lastUnresolvedWarnAt = 0;

export async function enforcePublicRateLimit(
  c: any,
  action: 'authenticate' | 'complete' | 'exchange' | 'download' | 'progress' | 'binary-signature',
  limit: number
) {
  const ip = getTrustedClientIp(c);
  // #5409: an unresolvable client IP (proxy not in TRUSTED_PROXY_CIDRS, no
  // socket metadata) is the literal 'unknown' — every recovering machine would
  // then share one strict per-IP bucket. Use a distinct bucket with a widened
  // limit instead. authenticate/complete are also bounded per token (opaque
  // high-entropy bearer). exchange has NO effective per-token bound (the
  // limiter keys on the submitted guess), so it relies on the code's entropy
  // and TTL and gets only a small multiplier.
  const unresolved = ip === 'unknown';
  if (unresolved) {
    const now = Date.now();
    if (now - lastUnresolvedWarnAt > 5 * 60_000) {
      lastUnresolvedWarnAt = now;
      console.warn(
        `[bmr] client IP unresolved for public ${action} route — using shared unresolved rate-limit bucket; check TRUSTED_PROXY_CIDRS / TRUST_PROXY_HEADERS`
      );
    }
  }
  const key = unresolved ? `bmr:${action}:unresolved` : `bmr:${action}:${rateLimitIpKey(ip)}`;
  const multiplier = action === 'exchange' ? BMR_UNRESOLVED_EXCHANGE_MULTIPLIER : BMR_UNRESOLVED_IP_LIMIT_MULTIPLIER;
  const effectiveLimit = unresolved ? limit * multiplier : limit;
  // The recovery helper waits out a refused `complete` and sends it again, and
  // after a disaster many machines recover behind one address. A refused report
  // gives its slot back, so they are slowed to the limit, not locked out by
  // their own retries.
  const rateCheck = action === 'complete'
    ? await rateLimiter(getRedis(), key, effectiveLimit, 60, 1, { refundOnReject: true })
    : await rateLimiter(getRedis(), key, effectiveLimit, 60);
  if (rateCheck.allowed) return null;

  const retryAfter = Math.max(1, Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000));
  c.header('Retry-After', String(retryAfter));
  return c.json({ error: 'Rate limit exceeded. Please wait before retrying.' }, 429);
}

// Runs the expired-recovery-token sweep at most once per
// BMR_EXPIRY_SWEEP_MIN_INTERVAL_SECONDS, using the rate limiter as a shared
// "has anyone already done this recently" gate rather than a per-caller
// bucket (every caller shares one bucket key). Fails OPEN (still runs the
// sweep) on a Redis error — the sweep is safe to run redundantly; only its
// FREQUENCY is bounded here, so a Redis outage must not silently stop the
// housekeeping it gates.
async function expireUnusedRecoveryTokensThrottled(): Promise<void> {
  try {
    const redis = getRedis();
    const gate = await rateLimiter(redis, 'bmr:expire-sweep', 1, BMR_EXPIRY_SWEEP_MIN_INTERVAL_SECONDS);
    if (!gate.allowed) return;
  } catch (err) {
    console.error('[bmr] expiry-sweep throttle check failed (running sweep anyway):', err instanceof Error ? err.message : err);
  }
  await expireUnusedRecoveryTokens();
}

export async function enforceTokenRateLimit(
  c: any,
  action: 'authenticate' | 'download' | 'exchange' | 'progress' | 'reissue' | 'binary-signature',
  tokenHash: string,
  limit: number,
  windowSeconds: number
) {
  const rateCheck = await rateLimiter(getRedis(), `bmr:${action}:token:${tokenHash}`, limit, windowSeconds);
  if (rateCheck.allowed) return null;

  const retryAfter = Math.max(1, Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000));
  c.header('Retry-After', String(retryAfter));
  return c.json({ error: 'Rate limit exceeded. Please wait before retrying.' }, 429);
}

// #12566: the per-token authenticate charge, in the bucket the caller is
// entitled to (see BMR_AUTHENTICATE_RENEWAL_TOKEN_LIMIT). `entries` are the
// members the charge added, kept so a later capability refusal on a proven-
// valid token can move it out of the first-sign-in bucket.
async function chargeAuthenticateTokenLimit(
  c: any,
  tokenHash: string,
  isRenewal: boolean
): Promise<{ limited: Response | null; entries: string[] }> {
  const rateCheck = isRenewal
    ? await rateLimiter(
        getRedis(),
        `bmr:authenticate-renewal:token:${tokenHash}`,
        BMR_AUTHENTICATE_RENEWAL_TOKEN_LIMIT,
        BMR_AUTHENTICATE_TOKEN_WINDOW_SECONDS,
        1,
        { refundOnReject: true }
      )
    : await rateLimiter(
        getRedis(),
        `bmr:authenticate:token:${tokenHash}`,
        BMR_AUTHENTICATE_TOKEN_LIMIT,
        BMR_AUTHENTICATE_TOKEN_WINDOW_SECONDS
      );
  if (rateCheck.allowed) return { limited: null, entries: rateCheck.entries ?? [] };

  const retryAfter = Math.max(1, Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000));
  c.header('Retry-After', String(retryAfter));
  return { limited: c.json({ error: 'Rate limit exceeded. Please wait before retrying.' }, 429), entries: [] };
}

// #12566: charge the refused-sign-in bucket first and only then give back the
// first-sign-in slot. The first-sign-in slot is given back only when the
// refused bucket accepted the charge; if that bucket is full, or Redis fails
// at either step, the first-sign-in charge stays.
async function moveRefusedSignInCharge(tokenHash: string, entries: string[]): Promise<void> {
  if (entries.length === 0) return;
  try {
    const redis = getRedis();
    const refused = await rateLimiter(
      redis,
      `bmr:authenticate-refused:token:${tokenHash}`,
      BMR_AUTHENTICATE_REFUSED_TOKEN_LIMIT,
      BMR_AUTHENTICATE_TOKEN_WINDOW_SECONDS
    );
    if (!refused.allowed) return;
    await refundRateLimitEntries(redis, `bmr:authenticate:token:${tokenHash}`, entries);
  } catch (err) {
    console.warn('[bmr] could not move a refused sign-in out of the first-sign-in bucket:', err instanceof Error ? err.message : err);
  }
}

function isDownloadableRecoveryTokenStatus(status: string, authenticatedAt?: Date | null): boolean {
  return status === 'authenticated' || (status === 'active' && Boolean(authenticatedAt));
}

bmrRoutes.get(
  '/bmr/tokens',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('query', bmrTokenListSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const query = c.req.valid('query');
    const allowedDeviceIds = await resolveRouteAuthorizedDeviceIds(c, orgId);
    if (query.deviceId && allowedDeviceIds && !allowedDeviceIds.includes(query.deviceId)) {
      return c.json({ error: 'site_access_denied' }, 403);
    }
    if (allowedDeviceIds && allowedDeviceIds.length === 0) {
      return c.json({
        data: [],
        pagination: {
          limit: query.limit,
          offset: query.offset,
          count: 0,
          total: 0,
        },
      });
    }
    const allowedSnapshotIds = allowedDeviceIds ? await resolveAllowedSnapshotIds(orgId, allowedDeviceIds) : null;
    if (query.snapshotId && allowedSnapshotIds && !allowedSnapshotIds.includes(query.snapshotId)) {
      return c.json({ error: 'site_access_denied' }, 403);
    }
    if (allowedSnapshotIds && allowedSnapshotIds.length === 0) {
      return c.json({
        data: [],
        pagination: {
          limit: query.limit,
          offset: query.offset,
          count: 0,
          total: 0,
        },
      });
    }
    await expireTokenArtifacts(orgId);

    // Reads backup_snapshots, so both queries below join it.
    const listed = and(
      eq(recoveryTokens.orgId, orgId),
      not(isPrivateCheckpoint()),
      query.status ? eq(recoveryTokens.status, query.status) : undefined,
      query.deviceId ? eq(recoveryTokens.deviceId, query.deviceId) : undefined,
      query.snapshotId ? eq(recoveryTokens.snapshotId, query.snapshotId) : undefined,
      allowedDeviceIds ? inArray(recoveryTokens.deviceId, allowedDeviceIds) : undefined,
      allowedSnapshotIds ? inArray(recoveryTokens.snapshotId, allowedSnapshotIds) : undefined
    );
    const rows = await db
      .select({
        id: recoveryTokens.id,
        deviceId: recoveryTokens.deviceId,
        snapshotId: recoveryTokens.snapshotId,
        restoreType: recoveryTokens.restoreType,
        targetConfig: recoveryTokens.targetConfig,
        status: recoveryTokens.status,
        createdAt: recoveryTokens.createdAt,
        expiresAt: recoveryTokens.expiresAt,
        authenticatedAt: recoveryTokens.authenticatedAt,
        completedAt: recoveryTokens.completedAt,
        usedAt: recoveryTokens.usedAt,
        deviceHostname: devices.hostname,
        deviceDisplayName: devices.displayName,
      })
      .from(recoveryTokens)
      .leftJoin(backupSnapshots, eq(backupSnapshots.id, recoveryTokens.snapshotId))
      .leftJoin(devices, eq(devices.id, recoveryTokens.deviceId))
      .where(listed)
      .orderBy(desc(recoveryTokens.createdAt), desc(recoveryTokens.id))
      .limit(query.limit)
      .offset(query.offset);
    const [counted] = await db
      .select({ total: count() })
      .from(recoveryTokens)
      .leftJoin(backupSnapshots, eq(backupSnapshots.id, recoveryTokens.snapshotId))
      .where(listed);

    return c.json({
      // `targetConfig` itself stays here: it is free JSON.
      data: rows.map((row) => ({ ...toTokenSummary(row), madeFor: tokenMadeFor(row.restoreType, row.targetConfig) })),
      pagination: {
        limit: query.limit,
        offset: query.offset,
        count: rows.length,
        total: Number(counted?.total ?? rows.length),
      },
    });
  }
);

bmrRoutes.post(
  '/bmr/tokens',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_WRITE.resource, PERMISSIONS.BACKUP_WRITE.action),
  // A recovery token restores the snapshot's device: the same execute
  // permission as every other restore lane (restore.ts, vmrestore.ts).
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', bmrCreateTokenSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const payload = c.req.valid('json');
    const authorization = await authorizeRouteResilienceResources(c, orgId, [
      { kind: 'snapshot', id: payload.snapshotId, role: 'source' },
    ], 'token');
    if (!authorization.ok) return authorization.response;

    // The response carries the plaintext recovery credential: a second factor
    // the caller has proven, whatever the tenant's MFA policy. Checked once
    // the snapshot is known to be reachable; a step-up grant is spent just
    // before the token is created.
    const factorRefusal = await checkProvenSecondFactor(c, {
      operation: 'recovery_credential_mint',
      resource: { kind: 'bmr_token', snapshotId: payload.snapshotId },
    });
    if (factorRefusal) return factorRefusal;

    const [snapshot] = await db
      .select({
        id: backupSnapshots.id,
        deviceId: backupSnapshots.deviceId,
        referencedFiles: backupJobs.referencedFiles,
        storageIdentity: backupSnapshots.storageIdentity,
        coverageKind: backupSnapshots.coverageKind,
        bareMetalRestorable: backupSnapshots.bareMetalRestorable,
        bareMetalReasons: backupSnapshots.bareMetalReasons,
      })
      .from(backupSnapshots)
      .leftJoin(backupJobs, eq(backupJobs.id, backupSnapshots.jobId))
      .where(and(eq(backupSnapshots.id, payload.snapshotId), eq(backupSnapshots.orgId, orgId)))
      .limit(1);

    if (!snapshot) {
      return c.json({ error: 'Snapshot not found' }, 404);
    }

    // Even a selective recovery token grants snapshot-wide downloads.
    // targetConfig is a client hint, not an enforced list of indexed files.
    if (snapshot.coverageKind === 'seed_checkpoint') {
      const refusal = checkpointRestoreRefusal(snapshot, 'full');
      return c.json({ error: refusal.code, reasons: [refusal.error] }, 409);
    }

    // #6470: this route mints a token directly, without going through
    // createBareMetalRecovery, so it never applied the restorability guard
    // createBareMetalRecovery enforces (bareMetalRecoveryService.ts, the
    // `bareMetalRestorable !== true` branch). Mirrors that same 409 shape.
    if (payload.restoreType === 'bare_metal' && snapshot.bareMetalRestorable !== true) {
      return c.json(
        {
          error: 'snapshot_not_bare_metal_restorable',
          reasons: snapshot.bareMetalReasons ?? ['snapshot was not assessed for bare-metal restore'],
        },
        409
      );
    }

    // W09 (#6464): this route mints a token directly, without going through
    // createBareMetalRecovery, so it carries the same preflight. Only
    // bare-metal restores are confined to a single snapshot prefix —
    // file-level restores resolve objects through the provider and are
    // unaffected. A referenced snapshot with a known storage identity is
    // allowed; hydration is enqueued in the background (see Task 3/4).
    if (payload.restoreType === 'bare_metal') {
      const preflight = await externalReferencePreflight({
        referencedFiles: snapshot.referencedFiles,
        snapshotDbId: snapshot.id,
        storageIdentity: snapshot.storageIdentity ?? null,
      });
      if (preflight) {
        return c.json({ error: preflight.code, ...(preflight.details ?? {}) }, preflight.status);
      }
    }

    // Integrity (routes/backup/restoreIntegrityGate.ts): a recovery restores
    // the snapshot onto its own device. A snapshot without a usable
    // attestation needs a step-up; its authorization is bound to the token in
    // this request's transaction, and recovery authentication checks it.
    const integrityRequest = {
      orgId,
      snapshotDbId: snapshot.id,
      targetDeviceId: snapshot.deviceId,
      commandType: CommandTypes.BMR_RECOVER,
      stepUpGrant: payload.stepUpGrant,
      confirmUnattestedRestore: payload.confirmUnattestedRestore,
    };
    const integrityCheck = await checkRestoreIntegrityRequest(c, integrityRequest);
    if (!integrityCheck.ok) return restoreIntegrityResponse(c, integrityCheck);

    const notSpent = await spendProvenSecondFactor(c);
    if (notSpent) return notSpent;

    const plainToken = generateRecoveryToken();
    const tokenHash = hashRecoveryToken(plainToken);
    const expiresAt = new Date(Date.now() + payload.expiresInHours * 60 * 60 * 1000);

    const [row] = await db
      .insert(recoveryTokens)
      .values({
        orgId,
        deviceId: snapshot.deviceId,
        snapshotId: snapshot.id,
        tokenHash,
        restoreType: payload.restoreType,
        targetConfig: payload.targetConfig ?? null,
        status: 'active',
        createdBy: auth.user?.id ?? null,
        expiresAt,
      })
      .returning();

    if (!row) {
      return c.json({ error: 'Failed to create recovery token' }, 500);
    }
    if (integrityCheck.authorizationReason) {
      await recordRequestAuthorization(
        c,
        integrityRequest,
        integrityCheck.authorizationReason,
        { recoveryTokenId: row.id },
        { inCurrentTransaction: true, confirmationMethod: integrityCheck.confirmationMethod },
      );
    }

    const serverUrl = resolveServerUrl(c.req.url);

    writeRouteAudit(c, {
      orgId,
      action: 'bmr.token.create',
      resourceType: 'recovery_token',
      resourceId: row.id,
      details: {
        snapshotId: snapshot.id,
        deviceId: snapshot.deviceId,
        restoreType: payload.restoreType,
      },
    });

    return c.json(
      {
        ...toTokenSummary(row),
        token: plainToken,
        // #12566: the web disables Preview when only the helper can sign in.
        requiresRecoveryHelper: snapshotRequiresMembershipCapability(snapshot.referencedFiles),
        bootstrap: {
          version: BMR_BOOTSTRAP_VERSION,
          minHelperVersion: BMR_MIN_HELPER_VERSION,
          serverUrl,
          releaseUrl: getGithubReleasePageUrl(),
          command: `breeze-backup bmr-recover --token ${plainToken} --server "${serverUrl}"`,
          commandTemplate: `breeze-backup bmr-recover --token <recovery-token> --server "${serverUrl}"`,
          prerequisites: [
            'Boot the target machine into a compatible recovery environment.',
            'Download the current breeze-backup helper before starting recovery.',
            'Ensure the environment can reach the Breeze server and backup storage.',
            'Have storage or network drivers ready if the target hardware needs them.',
          ],
        },
      },
      201
    );
  }
);

bmrRoutes.get(
  '/bmr/tokens/:id',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { id } = c.req.valid('param');
    const authorization = await authorizeRouteResilienceResources(c, orgId, [
      { kind: 'recovery_token', id, role: 'source' },
      { kind: 'recovery_token', id, role: 'target' },
    ], 'read');
    if (!authorization.ok) return authorization.response;
    await expireTokenArtifacts(orgId);

    const payload = await resolveRecoveryTokenPresentation(orgId, id, c.req.url);
    if (!payload) {
      return c.json({ error: 'Recovery token not found' }, 404);
    }

    return c.json(payload);
  }
);

bmrRoutes.delete(
  '/bmr/tokens/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_WRITE.resource, PERMISSIONS.BACKUP_WRITE.action),
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { id } = c.req.valid('param');
    const authorization = await authorizeRouteResilienceResources(c, orgId, [
      { kind: 'recovery_token', id, role: 'source' },
      { kind: 'recovery_token', id, role: 'target' },
    ], 'revoke');
    if (!authorization.ok) return authorization.response;

    const [row] = await db
      .update(recoveryTokens)
      .set({ status: 'revoked' })
      .where(and(eq(recoveryTokens.id, id), eq(recoveryTokens.orgId, orgId)))
      .returning({ id: recoveryTokens.id });

    if (!row) {
      return c.json({ error: 'Recovery token not found' }, 404);
    }

    await db
      .update(recoveryMediaArtifacts)
      .set({ status: 'expired' })
      .where(eq(recoveryMediaArtifacts.tokenId, row.id));
    await db
      .update(recoveryBootMediaArtifacts)
      .set({ status: 'expired' })
      .where(eq(recoveryBootMediaArtifacts.tokenId, row.id));

    writeRouteAudit(c, {
      orgId,
      action: 'bmr.token.revoke',
      resourceType: 'recovery_token',
      resourceId: row.id,
    });

    return c.json({ id: row.id, status: 'revoked' });
  }
);

bmrRoutes.get(
  '/bmr/signing-key',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  async (c) => {
    const key = getCurrentRecoverySigningKey();
    if (!key) {
      return c.json({ error: 'Recovery signing key not found' }, 404);
    }
    return c.json(key);
  }
);

bmrRoutes.get(
  '/bmr/signing-keys',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  async (c) => {
    return c.json({ data: getRecoverySigningKeys() });
  }
);

bmrRoutes.get(
  '/bmr/signing-keys/:id',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('param', signingKeyParamSchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const key = getRecoverySigningKey(id);
    if (!key) {
      return c.json({ error: 'Recovery signing key not found' }, 404);
    }
    return c.json(key);
  }
);

bmrRoutes.get(
  '/bmr/media',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('query', bmrMediaListSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const query = c.req.valid('query');
    const authorizedDeviceIds = await resolveRouteAuthorizedDeviceIds(c, orgId);
    if (authorizedDeviceIds && authorizedDeviceIds.length === 0) {
      return c.json({ data: [], pagination: { limit: query.limit, offset: query.offset, count: 0 } });
    }
    await expireTokenArtifacts(orgId);
    const rows = await listRecoveryMediaArtifacts(orgId, { ...query, authorizedDeviceIds });
    return c.json({
      data: rows.map(toMediaResponse),
      pagination: {
        limit: query.limit,
        offset: query.offset,
        count: rows.length,
      },
    });
  }
);

bmrRoutes.post(
  '/bmr/media',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_WRITE.resource, PERMISSIONS.BACKUP_WRITE.action),
  requireMfa(),
  zValidator('json', bmrMediaCreateSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const payload = c.req.valid('json');
    const authorization = await authorizeRouteResilienceResources(c, orgId, [
      { kind: 'recovery_token', id: payload.tokenId, role: 'source' },
      { kind: 'recovery_token', id: payload.tokenId, role: 'target' },
    ], 'media');
    if (!authorization.ok) return authorization.response;
    await expireTokenArtifacts(orgId);

    const [token] = await db
      .select()
      .from(recoveryTokens)
      .where(and(eq(recoveryTokens.id, payload.tokenId), eq(recoveryTokens.orgId, orgId)))
      .limit(1);

    if (!token) {
      return c.json({ error: 'Recovery token not found' }, 404);
    }
    if (token.status !== 'active') {
      return c.json({ error: `Recovery token is ${token.status}` }, 409);
    }
    // D17 (2026-10-15-140004): recovery_tokens.snapshot_id is now ON DELETE
    // SET NULL, so a still-active token can point at a snapshot that
    // retention already deleted. There is nothing left to build media for.
    // Captured into a local so the narrowing survives the db.transaction
    // closure below — TS drops property narrowing across function
    // boundaries.
    const tokenSnapshotId = token.snapshotId;
    if (!tokenSnapshotId) {
      return c.json({ error: 'Recovery token\'s snapshot no longer exists (retention expiry)' }, 409);
    }

    const [existing] = await db
      .select()
      .from(recoveryMediaArtifacts)
      .where(
        and(
          eq(recoveryMediaArtifacts.tokenId, token.id),
          eq(recoveryMediaArtifacts.platform, payload.platform),
          eq(recoveryMediaArtifacts.architecture, payload.architecture)
        )
      )
      .limit(1);

    if (existing) {
      const existingStatus = normalizeRecoveryMediaStatus({ ...existing, tokenStatus: token.status });
      if (existingStatus === 'pending' || existingStatus === 'building') {
        return c.json(toMediaResponse({ ...existing, tokenStatus: token.status }), 202);
      }
      if (existingStatus === 'ready_signed' || existingStatus === 'legacy_unsigned') {
        return c.json(toMediaResponse({ ...existing, tokenStatus: token.status }), 200);
      }

      const subject = await captureRecoveryAuthorizationSubject(auth, orgId, 'media');
      // #5411: a rebuild must not carry the previous attempt's failure
      // metadata forward — `error` is dropped here so a rebuilt row never
      // shows a stale error next to a fresh pending/ready status.
      const { error: _staleError, ...metadataWithoutError } = asRecord(existing.metadata);
      const reset = await db.transaction(async (tx) => {
        const [row] = await tx.update(recoveryMediaArtifacts).set({
          status: 'pending',
          storageKey: null,
          checksumSha256: null,
          checksumStorageKey: null,
          signatureFormat: null,
          signatureStorageKey: null,
          signingKeyId: null,
          signedAt: null,
          metadata: {
            ...metadataWithoutError,
            restartedAt: new Date().toISOString(),
          },
          completedAt: null,
          ...subject,
        })
        .where(eq(recoveryMediaArtifacts.id, existing.id))
        .returning();
        return row!;
      });

      await enqueueRecoveryMediaBuild(reset.id);
      return c.json(toMediaResponse({ ...reset, tokenStatus: token.status }), 202);
    }

    const subject = await captureRecoveryAuthorizationSubject(auth, orgId, 'media');
    const row = await db.transaction(async (tx) => {
      const [created] = await tx.insert(recoveryMediaArtifacts).values({
        orgId,
        tokenId: token.id,
        snapshotId: tokenSnapshotId,
        platform: payload.platform,
        architecture: payload.architecture,
        status: 'pending',
        metadata: {
          requestedBy: auth.user?.id ?? null,
          requestedAt: new Date().toISOString(),
        },
        createdBy: auth.user?.id ?? null,
        ...subject,
      })
      .returning();
      return created;
    });

    if (!row) {
      return c.json({ error: 'Failed to create recovery media job' }, 500);
    }

    await enqueueRecoveryMediaBuild(row.id);

    writeRouteAudit(c, {
      orgId,
      action: 'bmr.media.create',
      resourceType: 'recovery_media_artifact',
      resourceId: row.id,
      details: {
        tokenId: token.id,
        snapshotId: token.snapshotId,
        platform: row.platform,
        architecture: row.architecture,
      },
    });

    return c.json(toMediaResponse({ ...row, tokenStatus: token.status }), 202);
  }
);

bmrRoutes.get(
  '/bmr/media/:id',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { id } = c.req.valid('param');
    const authorization = await authorizeRouteResilienceResources(c, orgId, [
      { kind: 'media_artifact', id, role: 'source' },
      { kind: 'media_artifact', id, role: 'target' },
    ], 'read');
    if (!authorization.ok) return authorization.response;
    await expireTokenArtifacts(orgId);
    const row = await getRecoveryMediaArtifact(orgId, id);
    if (!row) {
      return c.json({ error: 'Recovery media artifact not found' }, 404);
    }
    return c.json(toMediaResponse(row));
  }
);

bmrRoutes.get(
  '/bmr/media/:id/download',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { id } = c.req.valid('param');
    const authorization = await authorizeRouteResilienceResources(c, orgId, [
      { kind: 'media_artifact', id, role: 'source' },
      { kind: 'media_artifact', id, role: 'target' },
    ], 'media');
    if (!authorization.ok) return authorization.response;
    await expireTokenArtifacts(orgId);
    const target = await getRecoveryMediaDownloadTarget(orgId, id);
    if (!target) {
      return c.json({ error: 'Recovery media artifact not found' }, 404);
    }
    if (target.unavailable) {
      return c.json({ error: 'Recovery media artifact is no longer available' }, 410);
    }

    writeRouteAudit(c, {
      orgId,
      action: 'bmr.media.download',
      resourceType: 'recovery_media_artifact',
      resourceId: id,
    });

    if (target.type === 'redirect') {
      return c.redirect(target.url, 302);
    }

    return toDownloadStreamResponse(target, 'application/gzip');
  }
);

bmrRoutes.get(
  '/bmr/media/:id/signature',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { id } = c.req.valid('param');
    const authorization = await authorizeRouteResilienceResources(c, orgId, [
      { kind: 'media_artifact', id, role: 'source' },
      { kind: 'media_artifact', id, role: 'target' },
    ], 'media');
    if (!authorization.ok) return authorization.response;
    await expireTokenArtifacts(orgId);
    const target = await getRecoveryMediaSignatureDownloadTarget(orgId, id);
    if (!target) {
      return c.json({ error: 'Recovery media artifact not found' }, 404);
    }
    if (target.unavailable) {
      return c.json({ error: 'Recovery media signature is not available' }, 410);
    }

    writeRouteAudit(c, {
      orgId,
      action: 'bmr.media.signature.download',
      resourceType: 'recovery_media_artifact',
      resourceId: id,
    });

    if (target.type === 'redirect') {
      return c.redirect(target.url, 302);
    }

    return toDownloadStreamResponse(target, 'application/octet-stream');
  }
);

// Recovery media catalog (W04b): the per-token ISO builder above (POST
// /bmr/boot-media, GET /bmr/boot-media/:id, /download, /signature, and the
// service module that packaged them) is retired. Booting recovery media no
// longer requires building anything per-recovery: breeze-recovery-linux-
// {amd64,arm64}.iso is built once per release, signed by the release
// manifest, and served like any other component binary through
// registerComponentDownloadRoute (routes/agents/download.ts,
// /download/recovery-iso/linux/:arch). This route just advertises what's
// available. recovery_boot_media_artifacts (the table) is intentionally
// kept for one more release — see resilienceSiteAuthorization.ts's
// boot_media_artifact lineage, still resolved for legacy DR plan configs.
const RECOVERY_MEDIA_ARCHITECTURES = ['amd64', 'arm64'] as const;

bmrRoutes.get(
  '/bmr/boot-media',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const version = getGithubReleaseVersion();
    const manifestUrl = getGithubReleaseArtifactManifestUrl();
    const useManifest = getBinarySource() === 'github';

    const data = await Promise.all(
      RECOVERY_MEDIA_ARCHITECTURES.map(async (arch) => {
        const filename = `breeze-recovery-linux-${arch}.iso`;
        const manifestEntry = useManifest
          ? await lookupReleaseManifestAssetForDisplay(filename, manifestUrl)
          : null;
        return {
          platform: 'linux' as const,
          arch,
          version,
          filename,
          downloadUrl: `/api/v1/agents/download/recovery-iso/linux/${arch}`,
          sha256: manifestEntry?.sha256 ?? null,
          size: manifestEntry?.size ?? null,
        };
      })
    );

    return c.json({ data });
  }
);

bmrPublicRoutes.post(
  '/bmr/recover/authenticate',
  zValidator('json', bmrAuthenticateSchema),
  async (c) => {
    const rateLimited = await enforcePublicRateLimit(c, 'authenticate', 10);
    if (rateLimited) {
      recordUnprovenAuthenticateRefusal(c, 'rate_limited', 'rate_limited');
      return rateLimited;
    }

    await expireUnusedRecoveryTokens();

    const { token, sessionRenewal: presentedRenewal } = c.req.valid('json');
    if (!isValidRecoveryTokenFormat(token)) {
      recordUnprovenAuthenticateRefusal(c, 'invalid_token_format', 'Invalid recovery token');
      return c.json({ error: 'Invalid recovery token' }, 401);
    }

    const tokenHash = hashRecoveryToken(token);
    // A missing or wrong credential is an ordinary first sign-in: the same
    // bucket and the same punitive counting as before #12566.
    const isRenewal = presentedRenewal ? verifyRecoverySessionRenewal(tokenHash, presentedRenewal) : false;
    const tokenCharge = await chargeAuthenticateTokenLimit(c, tokenHash, isRenewal);
    if (tokenCharge.limited) {
      recordUnprovenAuthenticateRefusal(c, 'rate_limited_token', 'rate_limited_token', {
        sessionRenewal: String(isRenewal),
      });
      return tokenCharge.limited;
    }

    // System-scoped on purpose (D9): the caller presents an opaque bearer
    // token, not a JWT, so there is no org to scope to until this lookup
    // resolves the token's own org. This is the ONLY system-scoped query in
    // this handler — everything after `row` is found runs inside
    // runInRecoveryOrgContext(row.orgId, ...) below, never at system scope.
    const [row] = await withSystemDbAccessContext(() =>
      db
        .select()
        .from(recoveryTokens)
        .where(eq(recoveryTokens.tokenHash, tokenHash))
        .limit(1)
    );

    if (!row) {
      recordUnprovenAuthenticateRefusal(c, 'invalid_token', 'Invalid recovery token');
      return c.json({ error: 'Invalid recovery token' }, 401);
    }

    // Set inside the org context when a capability refusal on this proven-
    // valid token should not count as a first sign-in; acted on after the
    // context closes, so its Redis round-trips never hold a DB connection.
    let refusedAfterValidToken = false;
    const response = await runInRecoveryOrgContext(row.orgId, async () => {
      if (row.expiresAt < new Date()) {
        await db
          .update(recoveryTokens)
            .set({ status: 'expired' })
            .where(eq(recoveryTokens.id, row.id));
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.authenticate',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, reason: 'expired' },
          result: 'failure',
          errorMessage: 'Token has expired',
        });
        return c.json({ error: 'Token has expired' }, 401);
      }

      if (row.status === 'revoked' || row.status === 'expired') {
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.authenticate',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, reason: row.status },
          result: 'failure',
          errorMessage: `Token is ${row.status}`,
        });
        return c.json({ error: `Token is ${row.status}` }, 401);
      }

      if (row.status === 'used' && row.completedAt) {
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.authenticate',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, reason: 'used' },
          result: 'failure',
          errorMessage: 'Token is used',
        });
        return c.json({ error: 'Token is used' }, 401);
      }

      const resolvedSnapshot = await resolveSnapshotProviderConfig(row.snapshotId);
      const snapshot = resolvedSnapshot?.snapshot ?? null;
      const config = resolvedSnapshot?.config ?? null;

      if (!snapshot || snapshot.orgId !== row.orgId || snapshot.deviceId !== row.deviceId) {
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.authenticate',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, reason: 'snapshot_missing_or_mismatched' },
          result: 'failure',
          errorMessage: 'Recovery snapshot not found',
        });
        return c.json({ error: 'Recovery snapshot not found' }, 404);
      }

      if (!['active', 'authenticated', 'used'].includes(row.status)) {
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.authenticate',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, reason: row.status },
          result: 'failure',
          errorMessage: `Token is ${row.status}`,
        });
        return c.json({ error: `Token is ${row.status}` }, 401);
      }

      if (snapshot.coverageKind === 'seed_checkpoint') {
        const refusal = checkpointRestoreRefusal(snapshot, 'full');
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.authenticate',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, reason: refusal.code },
          result: 'failure',
          errorMessage: refusal.error,
        });
        return c.json({ error: refusal.code, message: refusal.error }, 409);
      }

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

      // Every successful authenticate call (re)starts the download session
      // window: the recovery download route only serves objects until
      // authenticated_at + RECOVERY_DOWNLOAD_SESSION_TTL and tells the client
      // to "Re-authenticate to continue" past that. Before this, a re-auth
      // kept the ORIGINAL authenticated_at, so the window never moved; a
      // 105k-file bare-metal rebuild on real hardware (W04b KIT proof,
      // 2026-09-12) ran past the hour, every download 401'd, the console's
      // per-file re-authenticate calls then burned BMR_AUTHENTICATE_TOKEN_LIMIT
      // and the run was dead. Sliding is bounded by the token's own
      // expires_at (24 h for exchange-minted tokens) and by the per-token
      // authenticate rate limit above.
      // Restore integrity (services/backupRecoveryIntegrityGate.ts): the
      // recovery client must check restored bytes against the snapshot
      // attestation, and a snapshot without a usable attestation needs a
      // confirmed authorization bound to this token or its recovery. Runs on
      // every (re-)authentication, before the status flips below, so a token
      // issued before this check existed is covered at its next call.
      const { capabilities: clientCapabilities, integrityProtocolVersion } = c.req.valid('json');
      const integrityOutcome = await evaluateRecoveryIntegrity({
        snapshotDbId: snapshot.id,
        targetDeviceId: row.deviceId,
        clientIntegrityProtocolVersion: integrityProtocolVersion,
        recoveryTokenId: row.id,
      });
      if (!integrityOutcome.ok) {
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.authenticate',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, reason: integrityOutcome.body.error },
          result: 'failure',
          errorMessage: integrityOutcome.body.error,
        });
        return c.json(integrityOutcome.body, integrityOutcome.status);
      }

      // W09 (#6464) Task 5: capability negotiation runs BEFORE the status
      // flips below. An incompatible or not-yet-ready client is refused
      // here, before authenticatedAt/status are ever written.
      // readSnapshotFileIndexState already resolves referencedFiles via the
      // snapshot's owning job (backupSnapshotFileIndex.ts loadReferencedFiles),
      // so a separate backupJobs query here would be redundant.
      const indexState = await readSnapshotFileIndexState(snapshot.id);
      // Use resolvedSnapshot.providerConfig directly — resolveSnapshotProviderConfig
      // already applies the live-config-first fallback (config row over
      // snapshot-pinned metadata), same as hydration
      // (backupSnapshotFileIndex.ts). Reaching through `config?.providerConfig`
      // here was a second, independent read of the same underlying data that
      // could silently diverge from the canonical resolution if that
      // fallback logic ever changes — the two identity gates (creation
      // preflight vs. hydration) must never be able to disagree.
      const resolvedIdentity = resolvedSnapshot?.providerType
        ? normalizeStorageIdentity(resolvedSnapshot.providerType, asRecord(resolvedSnapshot?.providerConfig))
        : null;
      const negotiation = negotiateRecoveryCapabilities({
        manifestFormatVersion: asRecord(snapshot.metadata).manifestFormatVersion === 4 ? 4 : null,
        clientCapabilities,
        previouslyNegotiated: row.negotiatedCapabilities ?? null,
        referencedFiles: indexState?.referencedFiles ?? null,
        storageIdentity: snapshot.storageIdentity ?? null,
        resolvedProviderIdentity: resolvedIdentity,
        fileIndex: {
          status: indexState?.status ?? 'none',
          manifestSha256: indexState?.manifestSha256 ?? null,
          externalCount: indexState?.externalCount ?? null,
          originSnapshotIds: indexState?.originSnapshotIds ?? [],
          error: indexState?.error ?? null,
          retryable: indexState?.retryable ?? false,
        },
      });
      if (negotiation.enqueueHydration) {
        await enqueueSnapshotFileIndexHydration(snapshot.id, 'authenticate');
      }
      if (!negotiation.ok) {
        refusedAfterValidToken = REFUND_TO_REFUSED_BUCKET.has(negotiation.error);
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.authenticate',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, reason: negotiation.error },
          result: 'failure',
          errorMessage: negotiation.error,
        });
        return c.json(
          {
            error: negotiation.error,
            message: negotiation.message,
            ...(negotiation.retryAfterSeconds !== undefined ? { retryAfterSeconds: negotiation.retryAfterSeconds } : {}),
            ...(negotiation.details ? { details: negotiation.details } : {}),
          },
          409
        );
      }

      const authenticatedAt = new Date();
      const nextStatus = row.status === 'active' || (row.status === 'used' && !row.completedAt)
        ? 'authenticated'
        : row.status;

      await db
        .update(recoveryTokens)
        .set({
          status: nextStatus,
          authenticatedAt,
          ...(negotiation.granted.length > 0 ? { negotiatedCapabilities: negotiation.granted } : {}),
        })
        .where(eq(recoveryTokens.id, row.id));

      const clientIp = getTrustedClientIp(c, 'unknown');
      const redis = getRedis();
      if (redis) {
        try {
          const authIpKey = `bmr:authenticate:last-ip:${row.id}`;
          const previousIp = await redis.get(authIpKey);
          if (previousIp && previousIp !== clientIp) {
            writeAuditEvent(c, {
              orgId: row.orgId,
              action: 'bmr.recovery.authenticate.anomaly',
              resourceType: 'recovery_token',
              resourceId: row.id,
              details: {
                snapshotId: row.snapshotId,
                previousIp,
                currentIp: clientIp,
                reason: 'reauthenticated_from_new_ip',
              },
              result: 'success',
            });
          }
          const ttlSeconds = Math.max(60, Math.ceil((row.expiresAt.getTime() - Date.now()) / 1000));
          await redis.set(authIpKey, clientIp, 'EX', ttlSeconds);
        } catch (error) {
          console.warn(`[bmr] Failed to update recovery authenticate IP tracking for token ${row.id}:`, error);
        }
      }

      writeAuditEvent(c, {
        orgId: row.orgId,
        action: 'bmr.recovery.authenticate',
        resourceType: 'recovery_token',
        resourceId: row.id,
        details: {
          snapshotId: row.snapshotId,
          deviceId: row.deviceId,
          restoreType: row.restoreType,
          authenticatedAt: authenticatedAt.toISOString(),
          sessionRenewal: isRenewal,
        },
        result: 'success',
      });

      // Bare-metal recovery W04a: when this token was minted by
      // POST /bmr/recover/exchange, echo the (nonce-less) recovery binding
      // on bootstrap.recovery so a re-authenticating helper can see the
      // recovery id/identity. This is deliberately the LAST db call before
      // the payload is built, so it never shifts the position of any
      // earlier select() in bmr.test.ts's mocked call sequence — every
      // existing authenticate test leaves it unmocked and gets the harness
      // default empty result, i.e. no `recovery` field. The nonce itself is
      // NEVER returned here: it only ever exists in plaintext for the
      // single exchange response that generated it, and is never
      // persisted — only its hash is stored on the recovery row — so there
      // is no plaintext left for a later authenticate call to leak.
      const [recoveryBinding] = await db
        .select({
          id: bareMetalRecoveries.id,
          identity: bareMetalRecoveries.identity,
          deviceId: bareMetalRecoveries.deviceId,
          snapshotId: bareMetalRecoveries.snapshotId,
        })
        .from(bareMetalRecoveries)
        .where(eq(bareMetalRecoveries.recoveryTokenId, row.id))
        .limit(1);

      const integrity = integrityOutcome.integrity;

      const authenticatedPayload = buildAuthenticatedBootstrapPayload({
        tokenId: row.id,
        deviceId: row.deviceId,
        // snapshot.id (not row.snapshotId) — TS can't narrow row.snapshotId
        // from the `!snapshot` guard above, but by construction they're the
        // same value: resolveSnapshotProviderConfig looked snapshot up BY
        // row.snapshotId, so a non-null `snapshot` proves it was non-null.
        // snapshot.id is properly typed non-null (backup_snapshots' PK).
        snapshotId: snapshot.id,
        restoreType: row.restoreType,
        targetConfig: row.targetConfig,
        authenticatedAt,
        device: device
          ? {
              id: device.id,
              hostname: device.hostname,
              displayName: device.displayName ?? null,
              osType: device.osType,
              architecture: device.architecture,
            }
          : null,
        snapshot: {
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
        },
        providerType: resolvedSnapshot?.providerType,
        config: config
          ? {
              id: config.id,
              orgId: config.orgId,
              name: config.name,
              type: config.type,
              provider: config.provider,
              providerConfig: config.providerConfig,
              schedule: config.schedule ?? null,
              retention: config.retention ?? null,
              isActive: config.isActive,
            }
          : null,
        requestUrl: c.req.url,
        tokenExpiresAt: row.expiresAt,
        recovery: recoveryBinding
          ? {
              id: recoveryBinding.id,
              identity: recoveryBinding.identity as 'original' | 'new',
              deviceId: recoveryBinding.deviceId,
              snapshotId: recoveryBinding.snapshotId,
            }
          : null,
        grantedCapabilities: negotiation.granted,
        fileIndex: negotiation.fileIndex,
        integrity,
        sessionRenewal: issueRecoverySessionRenewal(tokenHash),
      });

      // #7081 R19: a prefixed snapshot is recoverable only through the
      // token-mode download; never hand out a bootstrap without one. Checked
      // on the built payload (the guard is against a builder regression), so
      // the token is already authenticated here: the refusal is audited as
      // its own event rather than as a failed authentication.
      if (!bootstrapServesKeyLayout(snapshot.keyLayout, authenticatedPayload)) {
        console.error('[bmr] refused a recovery bootstrap: the snapshot uses a key prefix and no token-mode download was issued', {
          tokenId: row.id,
          snapshotId: snapshot.snapshotId,
          keyLayout: snapshot.keyLayout,
        });
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.bootstrap_refused',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, reason: RECOVERY_REQUIRES_TOKEN_MODE.code },
          result: 'failure',
          errorMessage: RECOVERY_REQUIRES_TOKEN_MODE.message,
        });
        return c.json({ ...RECOVERY_REQUIRES_TOKEN_MODE }, 409);
      }

      return c.json(authenticatedPayload);
    });

    if (refusedAfterValidToken && !isRenewal) {
      await moveRefusedSignInCharge(tokenHash, tokenCharge.entries);
    }
    return response;
  }
);

// Recovery-token-authenticated (same auth model as /bmr/recover/authenticate
// above, never a user session — the launch script only ever holds the
// plaintext recovery token) delivery of the per-binary minisign signature,
// so run-recovery.sh/.ps1 can verify the helper binary before executing it
// instead of trusting the archive's contents blindly. Detached signatures
// are not secrets; what this route guards is *which* artifact a caller may
// ask about — only a valid, non-terminal token for that exact artifact's
// own recovery token.
//
// Deliberately never returns the verification public key: the launch
// script's trust root is the key baked into its own bundle at build time
// (see recoveryMediaService.ts's buildLaunchScript), never anything this
// route hands back over the same connection the script is trying to
// verify. Verification must not depend on the server being verified, so a
// binary signed by any other key is refused no matter what this route
// returns.
bmrPublicRoutes.post(
  '/bmr/recover/binary-signature',
  zValidator('json', bmrRecoveryBinarySignatureSchema),
  async (c) => {
    const rateLimited = await enforcePublicRateLimit(c, 'binary-signature', 20);
    if (rateLimited) return rateLimited;

    const { token, platform, architecture } = c.req.valid('json');
    if (!isValidRecoveryTokenFormat(token)) {
      return c.json({ error: 'Invalid recovery token' }, 401);
    }

    const tokenHash = hashRecoveryToken(token);
    const tokenRateLimited = await enforceTokenRateLimit(
      c,
      'binary-signature',
      tokenHash,
      BMR_AUTHENTICATE_TOKEN_LIMIT,
      BMR_AUTHENTICATE_TOKEN_WINDOW_SECONDS
    );
    if (tokenRateLimited) return tokenRateLimited;

    // System-scoped lookup for the same reason authenticate's is: the
    // caller presents an opaque bearer token, not a JWT, so there is no org
    // to scope to until this resolves the token's own org. Everything after
    // is read inside runInRecoveryOrgContext(row.orgId, ...).
    const [row] = await withSystemDbAccessContext(() =>
      db
        .select({ id: recoveryTokens.id, orgId: recoveryTokens.orgId, status: recoveryTokens.status })
        .from(recoveryTokens)
        .where(eq(recoveryTokens.tokenHash, tokenHash))
        .limit(1)
    );
    if (!row) {
      return c.json({ error: 'Invalid recovery token' }, 401);
    }
    if (row.status === 'revoked' || row.status === 'expired') {
      return c.json({ error: `Token is ${row.status}` }, 401);
    }

    return runInRecoveryOrgContext(row.orgId, async () => {
      const [artifact] = await db
        .select({ metadata: recoveryMediaArtifacts.metadata, status: recoveryMediaArtifacts.status })
        .from(recoveryMediaArtifacts)
        .where(
          and(
            eq(recoveryMediaArtifacts.tokenId, row.id),
            eq(recoveryMediaArtifacts.platform, platform),
            eq(recoveryMediaArtifacts.architecture, architecture)
          )
        )
        .limit(1);

      if (!artifact || artifact.status !== 'ready') {
        return c.json({ error: 'Recovery media artifact not found' }, 404);
      }

      const metadata = asRecord(artifact.metadata);
      const signature = typeof metadata.binarySignatureBase64 === 'string' ? metadata.binarySignatureBase64 : null;
      const keyId = typeof metadata.binarySignatureKeyId === 'string' ? metadata.binarySignatureKeyId : null;
      if (!signature) {
        // Matches the artifact's own `legacy_unsigned` status vocabulary:
        // this build was produced without RECOVERY_SIGNING_* configured, so
        // there is nothing to verify against. The launch script fails
        // closed on this, by design — see the fixer record.
        return c.json({ error: 'No binary signature is available for this recovery media artifact' }, 404);
      }

      writeRouteAudit(c, {
        orgId: row.orgId,
        action: 'bmr.recover.binarySignature',
        resourceType: 'recovery_token',
        resourceId: row.id,
      });

      // No publicKey field, deliberately — see this route's doc comment.
      return c.json({ signature, keyId });
    });
  }
);

bmrPublicRoutes.get(
  '/bmr/recover/download',
  zValidator('query', recoveryDownloadQuerySchema),
  async (c) => {
    // Per-IP backstop FIRST — before the expiry sweep or any token
    // validation — so an anonymous flood of garbage requests is rejected
    // before it can trigger either.
    const ipRateLimited = await enforcePublicRateLimit(c, 'download', BMR_DOWNLOAD_IP_LIMIT);
    if (ipRateLimited) return ipRateLimited;

    await expireUnusedRecoveryTokensThrottled();

    const { token: queryToken, path } = c.req.valid('query');

    const unverified = await chargeUnverifiedDownload(c);
    if (unverified.refused) {
      recordUnprovenDownloadRefusal(
        c,
        'source_budget_exceeded',
        'Rate limit exceeded',
        path,
        resolveRecoveryDownloadToken(c, queryToken).source,
      );
      return unverified.refused;
    }

    if (queryToken?.trim() && !allowRecoveryQueryToken()) {
      recordUnprovenDownloadRefusal(c, 'query_token_disabled', 'Recovery token query parameter is disabled', path, 'query');
      return c.json({ error: 'Recovery token query parameter is disabled. Use Authorization: Bearer or X-Recovery-Token.' }, 400);
    }

    const { token, source: tokenSource } = resolveRecoveryDownloadToken(c, queryToken);
    if (!token) {
      recordUnprovenDownloadRefusal(c, 'token_missing', 'Recovery token is required', path, tokenSource);
      return c.json({ error: 'Recovery token is required' }, 400);
    }

    if (!isValidRecoveryTokenFormat(token)) {
      recordUnprovenDownloadRefusal(c, 'token_malformed', 'Invalid recovery token', path, tokenSource);
      return c.json({ error: 'Invalid recovery token' }, 401);
    }

    const tokenHash = hashRecoveryToken(token);
    const tokenRateLimited = await enforceTokenRateLimit(
      c,
      'download',
      tokenHash,
      BMR_DOWNLOAD_TOKEN_LIMIT,
      BMR_DOWNLOAD_TOKEN_WINDOW_SECONDS
    );
    if (tokenRateLimited) {
      recordUnprovenDownloadRefusal(c, 'token_rate_limited', 'Rate limit exceeded', path, tokenSource);
      return tokenRateLimited;
    }

    // System-scoped on purpose (D9): the caller presents an opaque bearer
    // token, not a JWT, so there is no org to scope to until this lookup
    // resolves the token's own org. This is the ONLY system-scoped query in
    // this handler — everything after `row` is found (including the
    // provider-config resolution and storage read inside
    // getAuthenticatedRecoveryDownloadTarget) runs inside
    // runInRecoveryOrgContext(row.orgId, ...) below, never at system scope.
    const [row] = await withSystemDbAccessContext(() =>
      db
        .select({
          id: recoveryTokens.id,
          orgId: recoveryTokens.orgId,
          deviceId: recoveryTokens.deviceId,
          snapshotId: recoveryTokens.snapshotId,
          status: recoveryTokens.status,
          authenticatedAt: recoveryTokens.authenticatedAt,
          expiresAt: recoveryTokens.expiresAt,
          negotiatedCapabilities: recoveryTokens.negotiatedCapabilities,
        })
        .from(recoveryTokens)
        .where(eq(recoveryTokens.tokenHash, tokenHash))
        .limit(1)
    );

    if (!row) {
      recordUnprovenDownloadRefusal(c, 'token_unknown', 'Invalid recovery token', path, tokenSource);
      return c.json({ error: 'Invalid recovery token' }, 401);
    }

    // The token exists: give its charge back, so proven traffic never spends
    // the unverified budget.
    await unverified.release();

    return runInRecoveryOrgContext(row.orgId, async () => {
      if (!isDownloadableRecoveryTokenStatus(row.status, row.authenticatedAt)) {
        const status =
          row.status === 'revoked' || row.status === 'expired' || row.status === 'used'
            ? 401
            : 409;
        writeRecoveryDownloadAudit(c, {
          orgId: row.orgId,
          resourceId: row.id,
          snapshotId: row.snapshotId,
          result: status === 409 ? 'denied' : 'failure',
          path,
          tokenSource,
          statusCode: status,
          reason: row.status === 'active' ? 'Recovery token has not been authenticated' : `Token is ${row.status}`,
        });
        return c.json({ error: row.status === 'active' ? 'Recovery token has not been authenticated' : `Token is ${row.status}` }, status);
      }

      let target;
      try {
        target = await getAuthenticatedRecoveryDownloadTarget(row, path);
      } catch (error) {
        // An absent object (e.g. no system-state/ folder in a file-only
        // snapshot) is a routine probe, not a server fault: answer 404 with a
        // generic body so the agent does not count the step as failed (#13337).
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const name = (error as { name?: string } | undefined)?.name;
        if (code === 'ENOENT' || code === 'ENOTDIR' || name === 'NotFound' || name === 'NoSuchKey') {
          writeRecoveryDownloadAudit(c, {
            orgId: row.orgId,
            resourceId: row.id,
            snapshotId: row.snapshotId,
            result: 'failure',
            path,
            tokenSource,
            statusCode: 404,
            reason: 'Recovery object not found',
          });
          return c.json({ error: 'Recovery object not found' }, 404);
        }
        writeRecoveryDownloadAudit(c, {
          orgId: row.orgId,
          resourceId: row.id,
          snapshotId: row.snapshotId,
          result: 'failure',
          path,
          tokenSource,
          statusCode: 500,
          reason: error instanceof Error ? error.message : 'Failed to resolve recovery download',
        });
        return c.json(
          { error: error instanceof Error ? error.message : 'Failed to resolve recovery download' },
          500
        );
      }

      if (target.unavailable) {
        const status =
          target.reason === 'Recovery session has expired. Re-authenticate to continue.'
            ? 401
            : target.reason?.startsWith('Token is ')
              ? 401
              : 409;
        writeRecoveryDownloadAudit(c, {
          orgId: row.orgId,
          resourceId: row.id,
          snapshotId: row.snapshotId,
          result: status === 409 ? 'denied' : 'failure',
          path,
          tokenSource,
          statusCode: status,
          reason: target.reason,
        });
        return c.json({ error: target.reason }, status);
      }

      if (target.type === 'redirect') {
        writeRecoveryDownloadAudit(c, {
          orgId: row.orgId,
          resourceId: row.id,
          snapshotId: row.snapshotId,
          result: 'success',
          path,
          tokenSource,
          statusCode: 302,
          transferType: 'redirect',
        });
        return c.redirect(target.url, 302);
      }

      writeRecoveryDownloadAudit(c, {
        orgId: row.orgId,
        resourceId: row.id,
        snapshotId: row.snapshotId,
        result: 'success',
        path,
        tokenSource,
        statusCode: 200,
        transferType: 'stream',
      });

      // The file/S3 stream construction below reads from disk (or a
      // pre-signed URL, in the redirect branch above), never from Postgres —
      // it's safe for this to keep streaming after the org-scoped DB
      // transaction above closes, since every DB read this handler needs
      // (the lineage check + provider config resolution inside
      // getAuthenticatedRecoveryDownloadTarget) already completed above.
      const webStream = new ReadableStream({
        start(controller) {
          target.stream.on('data', (chunk: string | Buffer) => {
            const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
            controller.enqueue(new Uint8Array(bytes));
          });
          target.stream.on('end', () => controller.close());
          target.stream.on('error', (error) => controller.error(error));
        },
        cancel() {
          target.stream.destroy();
        },
      });

      // #6489: a local-provider `.gz` object is decompressed on the fly
      // (getAuthenticatedRecoveryDownloadTarget), so its decompressed length
      // isn't known up front — that branch returns `contentLength: null`.
      // Sending a `Content-Length` header at all in that case would either
      // lie (the compressed size) or require buffering the whole object
      // first, so the header is only set when a real length is known.
      const streamHeaders: Record<string, string> = {
        'Content-Type': target.contentType,
        'Cache-Control': 'no-store',
      };
      if (target.contentLength != null) {
        streamHeaders['Content-Length'] = String(target.contentLength);
      }

      return new Response(webStream, {
        status: 200,
        headers: streamHeaders,
      });
    });
  }
);

bmrPublicRoutes.post(
  '/bmr/recover/complete',
  zValidator('json', bmrCompleteSchema),
  async (c) => {
    const rateLimited = await enforcePublicRateLimit(c, 'complete', 5);
    if (rateLimited) {
      writeAuditEvent(c, {
        orgId: null,
        action: 'bmr.recovery.complete',
        resourceType: 'recovery_token',
        details: { reason: 'rate_limited' },
        result: 'denied',
        errorMessage: 'rate_limited',
      });
      return rateLimited;
    }

    await expireUnusedRecoveryTokens();

    const { token, result } = c.req.valid('json');
    if (!isValidRecoveryTokenFormat(token)) {
      writeAuditEvent(c, {
        orgId: null,
        action: 'bmr.recovery.complete',
        resourceType: 'recovery_token',
        details: { reason: 'invalid_token_format' },
        result: 'failure',
        errorMessage: 'Invalid recovery token',
      });
      return c.json({ error: 'Invalid recovery token' }, 401);
    }
    const tokenHash = hashRecoveryToken(token);

    // System-scoped on purpose (D9): the caller presents an opaque bearer
    // token, not a JWT, so there is no org to scope to until this lookup
    // resolves the token's own org. This is the ONLY system-scoped query in
    // this handler — everything after `row` is found (including the nested
    // db.transaction(...) below, which runs as a SAVEPOINT inside the
    // org-scoped transaction and inherits its RLS GUCs) runs inside
    // runInRecoveryOrgContext(row.orgId, ...), never at system scope.
    const [row] = await withSystemDbAccessContext(() =>
      db
        .select()
        .from(recoveryTokens)
        .where(eq(recoveryTokens.tokenHash, tokenHash))
        .limit(1)
    );

    if (!row) {
      writeAuditEvent(c, {
        orgId: null,
        action: 'bmr.recovery.complete',
        resourceType: 'recovery_token',
        details: { reason: 'invalid_token' },
        result: 'failure',
        errorMessage: 'Invalid recovery token',
      });
      return c.json({ error: 'Invalid recovery token' }, 401);
    }

    return runInRecoveryOrgContext(row.orgId, async () => {
      if (row.status === 'revoked' || row.status === 'expired') {
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.complete',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, status: result.status, reason: row.status },
          result: 'failure',
          errorMessage: `Token is ${row.status}`,
        });
        return c.json({ error: `Token is ${row.status}` }, 401);
      }

      if (row.status === 'used' && row.completedAt) {
        const [existingRestoreJob] = await db
          .select({
            id: restoreJobs.id,
            status: restoreJobs.status,
          })
          .from(restoreJobs)
          .where(eq(restoreJobs.recoveryTokenId, row.id))
          .limit(1);

        return c.json({
          restoreJobId: existingRestoreJob?.id ?? null,
          status: existingRestoreJob?.status ?? 'completed',
          tokenConsumed: true,
        });
      }

      if (!row.authenticatedAt && !row.usedAt) {
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.complete',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, status: result.status, reason: 'not_authenticated' },
          result: 'failure',
          errorMessage: 'Recovery token has not been authenticated',
        });
        return c.json({ error: 'Recovery token has not been authenticated' }, 409);
      }

      if (!(row.status === 'authenticated' || (row.status === 'active' && row.authenticatedAt) || (row.status === 'used' && !row.completedAt))) {
        writeAuditEvent(c, {
          orgId: row.orgId,
          action: 'bmr.recovery.complete',
          resourceType: 'recovery_token',
          resourceId: row.id,
          details: { snapshotId: row.snapshotId, status: result.status, reason: row.status },
          result: 'failure',
          errorMessage: `Token is ${row.status}`,
        });
        return c.json({ error: `Token is ${row.status}` }, 401);
      }

      const restoreStatus =
        result.status === 'completed'
          ? 'completed'
          : result.status === 'partial'
            ? 'partial'
            : 'failed';

      // #5408: the token is consumed by the first completion that actually
      // restored the machine (`completed` or `partial`), not by a failed
      // attempt. The recovery binary reports every run here, including one
      // that died mid-download on a network drop; consuming the token on that
      // report meant the operator's retry answered "Token is used" and they
      // had to mint a new token from the console they were trying to recover.
      // A failed attempt is still recorded (restore job + audit event) and
      // leaves the token authenticated, so a retry within the token's TTL
      // re-authenticates with it. The single-use guarantee is unchanged: once
      // a completion consumes the token, authenticate/download/complete all
      // refuse it, and the token's expires_at stays the outer bound.
      const consumesToken = restoreStatus !== 'failed';
      const completionTime = new Date();
      const attemptTargetConfig = {
        ...asRecord(row.targetConfig),
        result: {
          status: result.status,
          filesRestored: result.filesRestored ?? null,
          bytesRestored: result.bytesRestored ?? null,
          stateApplied: result.stateApplied ?? null,
          driversInjected: result.driversInjected ?? null,
          validated: result.validated ?? null,
          warnings: result.warnings ?? [],
          error: result.error ?? null,
          // D14: per-file failure count for a partially-successful
          // recovery. Optional and left null (not 0) when an older agent
          // build doesn't report it.
          failedFiles: result.failedFiles ?? null,
          // Outcome code (e.g. system_state_requires_rebuild); null for
          // a helper that does not report one.
          code: result.code ?? null,
        },
      };
      const completion = await db.transaction(async (tx) => {
        const [restoreJob] = await tx
          .insert(restoreJobs)
          .values({
            orgId: row.orgId,
            snapshotId: row.snapshotId,
            deviceId: row.deviceId,
            restoreType: 'bare_metal',
            status: restoreStatus,
            targetConfig: attemptTargetConfig,
            recoveryTokenId: row.id,
            restoredSize: result.bytesRestored ?? null,
            restoredFiles: result.filesRestored ?? null,
            startedAt: row.authenticatedAt ?? row.usedAt ?? row.createdAt,
            completedAt: completionTime,
            createdAt: completionTime,
            updatedAt: completionTime,
          })
          .onConflictDoNothing({ target: restoreJobs.recoveryTokenId })
          .returning({
            id: restoreJobs.id,
            status: restoreJobs.status,
          });

        let persisted =
          restoreJob ??
          (
            await tx
              .select({
                id: restoreJobs.id,
                status: restoreJobs.status,
              })
              .from(restoreJobs)
              .where(eq(restoreJobs.recoveryTokenId, row.id))
              .limit(1)
          )[0];

        // restore_jobs is unique per recovery token, so a retry after a
        // failed attempt lands on that attempt's row: overwrite it with this
        // attempt's outcome. Only a `failed` row is overwritten (guarded in
        // the UPDATE itself, so a concurrent completion that already moved it
        // on wins); any other pre-existing row for the token — e.g. the
        // pending job a VM rebuild pre-creates — is returned untouched, as
        // before.
        if (!restoreJob && persisted?.status === 'failed') {
          const [overwritten] = await tx
            .update(restoreJobs)
            .set({
              status: restoreStatus,
              targetConfig: attemptTargetConfig,
              restoredSize: result.bytesRestored ?? null,
              restoredFiles: result.filesRestored ?? null,
              completedAt: completionTime,
              updatedAt: completionTime,
            })
            .where(and(eq(restoreJobs.id, persisted.id), eq(restoreJobs.status, 'failed')))
            .returning({
              id: restoreJobs.id,
              status: restoreJobs.status,
            });
          if (overwritten) {
            persisted = overwritten;
          } else {
            // Zero rows: a concurrent completion moved the row off `failed`
            // after our SELECT. Re-read it so the response reports the row
            // that actually won rather than the stale `failed` snapshot.
            const [current] = await tx
              .select({ id: restoreJobs.id, status: restoreJobs.status })
              .from(restoreJobs)
              .where(eq(restoreJobs.id, persisted.id))
              .limit(1);
            if (current) persisted = current;
          }
        }

        if (!persisted) return { job: null, tokenConsumed: false };

        if (consumesToken) {
          await tx
            .update(recoveryTokens)
            .set({
              status: 'used',
              completedAt: completionTime,
              usedAt: completionTime,
            })
            .where(eq(recoveryTokens.id, row.id));

          await tx
            .update(recoveryMediaArtifacts)
            .set({ status: 'expired' })
            .where(eq(recoveryMediaArtifacts.tokenId, row.id));
          return { job: persisted, tokenConsumed: true };
        }

        // This attempt failed, so it does not consume the token — but a
        // concurrent completion may already have. Report the token's actual
        // state rather than inferring it from this attempt's own result.
        if (restoreJob || persisted.status === 'failed') {
          return { job: persisted, tokenConsumed: false };
        }
        const [currentToken] = await tx
          .select({ status: recoveryTokens.status, completedAt: recoveryTokens.completedAt })
          .from(recoveryTokens)
          .where(eq(recoveryTokens.id, row.id))
          .limit(1);
        return {
          job: persisted,
          tokenConsumed: currentToken?.status === 'used' && currentToken.completedAt != null,
        };
      });

      const persistedRestoreJob = completion.job;
      const { tokenConsumed } = completion;
      writeAuditEvent(c, {
        orgId: row.orgId,
        action: 'bmr.recovery.complete',
        resourceType: 'recovery_token',
        resourceId: row.id,
        details: {
          snapshotId: row.snapshotId,
          restoreJobId: persistedRestoreJob?.id ?? null,
          status: result.status,
          tokenConsumed,
          ...(result.error ? { error: result.error.slice(0, 500) } : {}),
        },
        result: restoreStatus === 'failed' ? 'failure' : 'success',
        ...(restoreStatus === 'failed'
          ? {
              errorMessage: tokenConsumed
                ? 'Recovery attempt failed; token was already consumed by a concurrent completion'
                : 'Recovery attempt failed; token remains usable for a retry',
            }
          : {}),
      });

      return c.json({
        restoreJobId: persistedRestoreJob?.id ?? null,
        status: persistedRestoreJob?.status ?? restoreStatus,
        tokenConsumed,
      });
    });
  }
);
