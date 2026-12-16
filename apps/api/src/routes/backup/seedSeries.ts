import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getManyValues, isMany, none } from 'stream-chain/core';
import * as streamJsonParser from 'stream-json/parser.js';
import { z } from 'zod';
import { db, withDbTransaction } from '../../db';
import { backupJobs, backupSeedSeries, backupSnapshots, backupSnapshotAttestations, devices, IN_FLIGHT_BACKUP_JOB_STATUSES } from '../../db/schema';
import { removeQueuedBackupDispatch } from '../../jobs/backupEnqueue';
import { zValidator } from '../../lib/validation';
import { requireMfa, requirePermission, requireScope } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import { physicalKeyFor, snapshotKeyRootOf } from '../../services/backupKeyLayout';
import { checkManifestDepth, MANIFEST_TOKEN_BATCH_SIZE, scanManifest } from '../../services/backupManifestScanner';
import { backupSnapshotManifestKey, MANIFEST_STREAM_MAX_BYTES, openBackupObjectStream } from '../../services/backupSnapshotStorage';
import { normalizeStorageIdentity } from '../../services/backupStorageIdentity';
import { queueBackupStopCommand } from '../../services/commandQueue';
import { PERMISSIONS } from '../../services/permissions';
import { rateLimiter } from '../../services/rate-limit';
import { getRedis } from '../../services/redis';
import { resolveSnapshotProviderConfig } from '../../services/recoveryBootstrap';
import { normalizeSiteAllowlist } from '../../services/siteAllowlist';
import { resolveScopedOrgId } from './helpers';

export const seedSeriesRoutes = new Hono();
const idSchema = z.object({ id: z.string().uuid() });

type Series = typeof backupSeedSeries.$inferSelect;

function view(s: Series) {
  return {
    id: s.id, deviceId: s.deviceId, configId: s.configId, featureLinkId: s.featureLinkId,
    backupMode: s.backupMode, phase: s.phase, hold: s.hold, holdReason: s.holdReason,
    epoch: s.epoch, nextOrdinal: s.nextOrdinal, baseSnapshotDbId: s.baseSnapshotDbId,
    pendingSince: s.pendingSince, lastAdvanceAt: s.lastAdvanceAt, openedAt: s.openedAt,
    stalledSince: s.stalledSince, nextEligibleAt: s.nextEligibleAt, restartedFromBytes: s.restartedFromBytes,
    filesInventoried: s.filesInventoried, bytesInventoried: s.bytesInventoried, inventoryComplete: s.inventoryComplete,
    filesCovered: s.filesCovered, bytesCovered: s.bytesCovered, outstandingFiles: s.outstandingFiles,
    unknownSubtrees: s.unknownSubtrees, liveRoots: s.liveRoots,
  };
}

function deviceSiteCondition(allowedSiteIds: readonly string[] | undefined) {
  return allowedSiteIds === undefined ? undefined : inArray(devices.siteId, [...allowedSiteIds]);
}

seedSeriesRoutes.get('/seed-series',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('query', z.object({ deviceId: z.string().uuid() })),
  async c => {
    const orgId = resolveScopedOrgId(c.get('auth'), c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required for this scope' }, 400);
    const { deviceId } = c.req.valid('query');
    const allowedSiteIds = normalizeSiteAllowlist(c.get('permissions')?.allowedSiteIds);
    const [device] = await db.select({ id: devices.id }).from(devices)
      .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId), deviceSiteCondition(allowedSiteIds))).limit(1);
    if (!device) return c.json({ error: 'Device not found or access denied' }, 403);
    const rows = await db.select().from(backupSeedSeries).where(and(
      eq(backupSeedSeries.orgId, orgId), eq(backupSeedSeries.deviceId, deviceId), isNull(backupSeedSeries.closedAt),
    ));
    return c.json({ data: rows.map(view) });
  },
);

async function scopedSeries(c: Context) {
  const allowedSiteIds = normalizeSiteAllowlist(c.get('permissions')?.allowedSiteIds);
  const orgId = resolveScopedOrgId(c.get('auth'), c.req.query('orgId'));
  if (!orgId) return c.json({ error: 'orgId is required for this scope' }, 400);
  const [row] = await db.select({ series: backupSeedSeries })
    .from(backupSeedSeries).innerJoin(devices, and(eq(devices.id, backupSeedSeries.deviceId), eq(devices.orgId, orgId)))
    .where(and(eq(backupSeedSeries.orgId, orgId), eq(backupSeedSeries.id, c.req.param('id')!), deviceSiteCondition(allowedSiteIds))).limit(1);
  if (!row) return c.json({ error: 'Series not found' }, 404);
  return row.series;
}

seedSeriesRoutes.post('/seed-series/:id/pause',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(), zValidator('param', idSchema), async c => changeHold(c, 'pause', await scopedSeries(c)),
);
seedSeriesRoutes.post('/seed-series/:id/resume',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(), zValidator('param', idSchema), async c => changeHold(c, 'resume', await scopedSeries(c)),
);

async function changeHold(c: Context, action: 'pause' | 'resume', series: Series | Response) {
  if (series instanceof Response) return series;
  const { id, orgId, deviceId, hold } = series;
  const pause = action === 'pause';
  const [row] = await db.update(backupSeedSeries).set({
    hold: pause ? 'paused' : null, holdReason: pause ? 'operator' : null, updatedAt: new Date(),
    ...(!pause && (hold === 'stalled' || series.stalledSince) ? { stalledSince: null, windowSecondsSinceAdvance: 0, reconcileAttempts: 0 } : {}),
  }).where(and(
    eq(backupSeedSeries.id, id), eq(backupSeedSeries.orgId, orgId), eq(backupSeedSeries.deviceId, deviceId),
    isNull(backupSeedSeries.closedAt),
    hold === null ? isNull(backupSeedSeries.hold) : eq(backupSeedSeries.hold, hold),
    pause ? undefined : inArray(backupSeedSeries.hold, ['paused', 'stalled', 'unsupported_destination']),
  )).returning();
  if (!row) return c.json({ error: 'Series cannot be changed in its current state' }, 409);

  let jobId: string | undefined;
  let stopQueued = false;
  if (pause) {
    // The ordinal distinguishes a dispatched slice from a queued continuation.
    const [job] = await db.select({
      id: backupJobs.id, status: backupJobs.status, catchUpUntil: backupJobs.catchUpUntil,
    }).from(backupJobs).where(and(
      eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId), eq(backupJobs.seedSeriesId, id),
      inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES), isNotNull(backupJobs.seedOrdinal),
    )).limit(1);
    // As in job cancel, never signal a pending dispatch that was removed or
    // is waiting for its device. Leave publication open for an in-flight slice.
    let removed = false;
    if (job?.status === 'pending') {
      try {
        removed = await removeQueuedBackupDispatch(job.id);
      } catch (err) {
        console.warn('[BackupSeed] Could not remove queued dispatch', { jobId: job.id, err });
      }
    }
    if (job && removed) {
      // No worker remains to settle this pending job after queue removal.
      const now = new Date();
      await db.update(backupJobs).set({
        status: 'cancelled', completedAt: now, updatedAt: now, errorLog: 'Series paused by user',
      }).where(and(
        eq(backupJobs.id, job.id), eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId),
        eq(backupJobs.seedSeriesId, id), eq(backupJobs.status, 'pending'),
      ));
    } else if (job && (job.status !== 'pending' || job.catchUpUntil == null)) {
      jobId = job.id;
      try {
        const result = await withDbTransaction(() => queueBackupStopCommand(deviceId, {
          userId: c.get('auth').user.id, jobId: job.id,
        }));
        stopQueued = !result.error;
      } catch (err) {
        console.warn('[BackupSeed] Could not deliver stop', { jobId, err });
      }
    }
  }
  writeRouteAudit(c, {
    orgId, action: pause ? 'backup.seed.pause' : 'backup.seed.resume',
    resourceType: 'backup_seed_series', resourceId: id, details: { deviceId, jobId, stopQueued },
  });
  return c.json({
    data: view(row),
    ...(jobId && !stopQueued ? { warning: 'Series paused but the running slice could not be stopped.' } : {}),
  });
}

// Registered OUTSIDE the auth middleware. Authorization and provider resolution
// run inside the request transaction. Only after it commits do we fetch bytes,
// so even a multi-GB manifest never pins a connection during the download.
class UnsupportedManifest extends Error {}
const reads = new WeakMap<Context, { fallback: Response; read: () => Promise<Response> }>();
function deferOutstanding(c: Context, read: () => Promise<Response>) {
  const fallback = c.json({ error: 'Checkpoint reader unavailable' }, 503);
  reads.set(c, { fallback, read });
  return fallback;
}

export const finishOutstandingRead: MiddlewareHandler = async (c, next) => {
  await next();
  const pending = reads.get(c);
  // Never replace an error produced by authorization or by the transaction.
  if (!pending || c.error || c.res.body !== pending.fallback.body) return;
  try {
    c.res = await pending.read();
  } catch (err) {
    c.res = err instanceof UnsupportedManifest
      ? c.json({ error: 'This manifest format is not supported yet. Expected a single manifest with a files array.' }, 422)
      : c.json({ error: 'Unable to verify checkpoint manifest' }, 502);
  }
};

seedSeriesRoutes.get('/seed-series/:id/outstanding',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('param', idSchema),
  async c => {
    const series = await scopedSeries(c);
    if (series instanceof Response) return series;
    const { baseSnapshotDbId, orgId, deviceId, id, storageIdentity } = series;
    if (series.epoch === 0) {
      return deferOutstanding(c, async () => c.json({ data: [], truncated: false }));
    }
    if (!baseSnapshotDbId) return c.json({ error: 'No verified base available' }, 409);
    const [base] = await db.select({
      keyLayout: backupSnapshots.keyLayout, keyPrefix: backupSnapshots.keyPrefix,
      snapshotId: backupSnapshots.snapshotId, manifestSha256: backupSnapshotAttestations.manifestSha256,
    }).from(backupSnapshots).innerJoin(backupSnapshotAttestations, and(
      eq(backupSnapshotAttestations.snapshotDbId, backupSnapshots.id),
      eq(backupSnapshotAttestations.jobId, backupSnapshots.jobId),
      eq(backupSnapshotAttestations.orgId, orgId), eq(backupSnapshotAttestations.deviceId, deviceId),
      eq(backupSnapshotAttestations.status, 'verified'),
    )).where(and(
      eq(backupSnapshots.id, baseSnapshotDbId), eq(backupSnapshots.orgId, orgId),
      eq(backupSnapshots.deviceId, deviceId), eq(backupSnapshots.seedSeriesId, id),
      eq(backupSnapshots.storageIdentity, storageIdentity), eq(backupSnapshots.integrityStatus, 'attested'),
      isNotNull(backupSnapshots.seedPromotedAt), isNull(backupSnapshots.seedDroppedAt),
    )).limit(1);
    const root = base && snapshotKeyRootOf(base);
    if (!base || !root) return c.json({ error: 'No verified base available' }, 409);
    const resolved = await resolveSnapshotProviderConfig(baseSnapshotDbId);
    if (resolved?.providerType !== 's3' || !resolved.providerConfig ||
        normalizeStorageIdentity('s3', resolved.providerConfig) !== storageIdentity) {
      return c.json({ error: 'Storage destination unavailable' }, 409);
    }
    const userId = c.get('auth').user.id;
    return deferOutstanding(c, async () => {
      const limit = await rateLimiter(getRedis(), `backup-seed-outstanding:${orgId}:${userId}`,
        2, 300, 1, { refundOnReject: true });
      if (!limit.allowed) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((limit.resetAt.getTime() - Date.now()) / 1000))));
        return c.json({ error: 'Too many checkpoint reads. Try again shortly.' }, 429);
      }
      const stream = await openBackupObjectStream({
        provider: 's3', providerConfig: resolved.providerConfig, orgId,
        key: physicalKeyFor(root, backupSnapshotManifestKey(base.snapshotId)), maxBytes: MANIFEST_STREAM_MAX_BYTES,
      });
      return c.json(await outstanding(stream, base.snapshotId, base.manifestSha256, series.outstandingFiles));
    });
  },
);

const entry = z.object({
  path: z.string().min(1).max(32768),
  reason: z.enum(['too_large_for_session', 'unreadable', 'set_aside_after_crashes']),
});

// scanManifest validates the complete manifest but exposes only top-level
// scalars and files[]. Observe the same byte stream with its unpacked tokenizer
// to retain only coverage.outstanding[].{path,reason}. Never pack arbitrary
// strings, even keys. The bare tokenizer is missing from the 3.7.0 typings.
async function outstanding(source: NodeJS.ReadableStream, id: string, digest: string, count: number | null) {
  const parse = (streamJsonParser as unknown as {
    jsonParser(opts: { packValues: false; streamValues: true }): (input: string | typeof none) => unknown;
  }).jsonParser({ packValues: false, streamValues: true });
  const hash = createHash('sha256');
  const decoder = new StringDecoder('utf8');
  const data: z.infer<typeof entry>[] = [];
  let depth = 0, key = '', value = '', readingKey = false, coverage = false, files = false;
  let current: Record<string, string> | undefined;
  const seen = new Set<string>();
  let truncated = false, hasFilesArray = false, expectingFiles = false;

  function observe(text: string) {
    const result = parse(text);
    if (result === none) return;
    const tokens = (isMany(result as never) ? getManyValues(result as never) : [result]) as { name: string; value: string }[];
    for (const token of tokens) {
      if (expectingFiles) {
        if (token.name !== 'startArray') throw new UnsupportedManifest();
        hasFilesArray = true;
        expectingFiles = false;
      }
      switch (token.name) {
        case 'startKey': key = ''; readingKey = true; break;
        case 'endKey':
          readingKey = false;
          expectingFiles = depth === 1 && key === 'files';
          if ((depth === 1 && key === 'coverage') || (depth === 2 && coverage && key === 'outstanding') ||
              (depth === 4 && current && (key === 'path' || key === 'reason'))) {
            if (seen.has(key)) throw Error('Repeated coverage field');
            seen.add(key);
          }
          break;
        case 'startString': value = ''; break;
        case 'stringChunk':
          if (readingKey && key.length < 16) key += token.value.slice(0, 16);
          else if (!readingKey && depth === 4 && current && (key === 'path' || key === 'reason')) {
            value += token.value;
            if (value.length > 32768) throw Error('Invalid outstanding file');
          }
          break;
        case 'endString':
          if (depth === 4 && current && (key === 'path' || key === 'reason')) current[key] = value;
          break;
        case 'startArray':
        case 'startObject':
          depth++;
          checkManifestDepth(depth);
          if (depth === 2) coverage = key === 'coverage' && token.name === 'startObject';
          if (depth === 3) files = coverage && key === 'outstanding' && token.name === 'startArray';
          if (depth === 4 && files) {
            if (data.length === 100) truncated = true;
            else current = {};
          }
          break;
        case 'endArray':
        case 'endObject':
          if (depth === 4 && current) {
            data.push(entry.parse(current));
            current = undefined;
            seen.delete('path');
            seen.delete('reason');
          }
          depth--;
      }
    }
  }

  async function* checkedBytes() {
    for await (const chunk of source) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      // Throwing here closes the Readable iterator and destroys the object
      // stream without waiting for the digest or reading the remaining bytes.
      for (let i = 0; i < bytes.length; i += MANIFEST_TOKEN_BATCH_SIZE) {
        const part = bytes.subarray(i, i + MANIFEST_TOKEN_BATCH_SIZE);
        observe(decoder.write(part));
        hash.update(part);
        yield part;
      }
    }
    parse(none);
  }
  const scanned = await scanManifest(checkedBytes(), { onEntry: () => {} }, { fields: ['formatVersion'] });
  if (!hasFilesArray || Number(scanned.fields?.formatVersion) === 4) throw new UnsupportedManifest();
  if (scanned.id !== id || hash.digest('hex') !== digest) throw Error('Manifest mismatch');
  // Only a positive count from promotion can corroborate a complete list.
  return { data, truncated: truncated || !count || count !== data.length };
}
