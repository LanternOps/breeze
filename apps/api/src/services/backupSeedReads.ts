import { laterSeriesSql } from './backupSeedBlock';
import { isPrivateCheckpoint, laterSeriesOwners, openSeriesRestorePoints, PRIVATE_CHECKPOINT, selectionRestorePointAt } from './backupSeedProtection';
import { reportedBackupPhase } from './backupWriterPhase';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { getManyValues, isMany, none } from 'stream-chain/core';
import * as streamJsonParser from 'stream-json/parser.js';
import { z } from 'zod';
import { and, eq, getTableColumns, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { backupSeedSeries, backupSnapshots, backupSnapshotAttestations, devices } from '../db/schema';
import { physicalKeyFor, snapshotKeyRootOf } from './backupKeyLayout';
import { checkManifestDepth, MANIFEST_TOKEN_BATCH_SIZE, scanManifest } from './backupManifestScanner';
import { backupSnapshotManifestKey, MANIFEST_STREAM_MAX_BYTES, openBackupObjectStream } from './backupSnapshotStorage';
import { normalizeStorageIdentity } from './backupStorageIdentity';
import { rateLimiter } from './rate-limit';
import { getRedis } from './redis';
import { resolveSnapshotProviderConfig } from './recoveryBootstrap';

type Series = typeof backupSeedSeries.$inferSelect;

type ActiveSlice = {waiting?: boolean; phase: string | null; phaseFiles?: number; writerWaitUntil: string | null};

export function seedSeriesView(s: Series & {
  writerPhase?: string | null;
  activeJob?: ActiveSlice | null;
  filesCoveredOnly?: number | null;
  checkpointBytes?: number | null;
  privateBase?: boolean;
  laterSeries?: boolean;
  restorePointAt?: Date | null;
}) {
  const jobPhase = s.activeJob?.phase ?? undefined;
  const waiting = jobPhase ? jobPhase === 'waiting_for_previous_writer' : s.activeJob?.waiting || s.writerPhase === 'waiting_for_previous_writer';
  return {
    id: s.id, deviceId: s.deviceId, configId: s.configId, featureLinkId: s.featureLinkId,
    laterSeries: s.laterSeries, restorePointAt: s.restorePointAt,
    jobPhase,
    phaseFiles: jobPhase === 'checking' || jobPhase === 'scanning' ? s.activeJob?.phaseFiles : undefined,
    writerPhase: waiting ? 'waiting_for_previous_writer' : undefined,
    writerWaitUntil: waiting ? s.activeJob?.writerWaitUntil : undefined,
    backupMode: s.backupMode, phase: s.phase, hold: s.hold, holdReason: s.holdReason,
    epoch: s.epoch, nextOrdinal: s.nextOrdinal, baseSnapshotDbId: s.privateBase ? null : s.baseSnapshotDbId,
    pendingSince: s.pendingSince, lastAdvanceAt: s.lastAdvanceAt, openedAt: s.openedAt,
    stalledSince: s.stalledSince, nextEligibleAt: s.nextEligibleAt, restartedFromBytes: s.restartedFromBytes,
    filesInventoried: s.filesInventoried, bytesInventoried: s.bytesInventoried, inventoryComplete: s.inventoryComplete,
    filesCoveredOnly: s.filesCoveredOnly ?? undefined,
    filesCovered: s.filesCovered, bytesCovered: s.bytesCovered ?? s.checkpointBytes ?? null,
    bytesRecalculating: s.bytesCovered == null && s.checkpointBytes != null,
    outstandingFiles: s.outstandingFiles,
    unknownSubtrees: s.unknownSubtrees, liveRoots: s.liveRoots,
  };
}

function deviceSiteCondition(allowedSiteIds: readonly string[] | undefined) {
  return allowedSiteIds === undefined ? undefined : inArray(devices.siteId, [...allowedSiteIds]);
}

type Scope = { orgId: string; allowedSiteIds?: readonly string[]; deviceCondition?: SQL };

// Display only. A changed filter must leave the promotion floor unset.
const checkpointSize = sql`CASE WHEN ${backupSeedSeries.bytesCovered} IS NULL THEN (
  SELECT b.size FROM backup_snapshots b WHERE b.id = ${backupSeedSeries.baseSnapshotDbId}
    AND b.seed_series_id = ${backupSeedSeries.id} AND b.coverage_kind = 'seed_checkpoint'
    AND b.org_id = ${backupSeedSeries.orgId} AND b.device_id = ${backupSeedSeries.deviceId}
) END`;
// Nest the expression so Drizzle keeps outer column qualifiers in UPDATE RETURNING.
export const checkpointBytes = sql<number | null>`${checkpointSize}`.mapWith(Number);

const baseIsPrivate = sql`exists (
  select 1 from backup_snapshots where backup_snapshots.id = ${backupSeedSeries.baseSnapshotDbId}
    and ${isPrivateCheckpoint()}
)`;
export const privateBase = sql<boolean>`${baseIsPrivate}`;

// Only the promoted base job has the file count paired with this inventory.
// The series keeps all manifest entries for continuation decisions.
const baseFiles = sql`(
  SELECT j.seed_result->>'seedFilesCoveredOnly'
  FROM backup_snapshots b JOIN backup_jobs j ON j.id = b.job_id
    AND j.seed_series_id = b.seed_series_id AND j.org_id = b.org_id AND j.device_id = b.device_id
  WHERE b.id = ${backupSeedSeries.baseSnapshotDbId} AND b.seed_series_id = ${backupSeedSeries.id}
    AND b.org_id = ${backupSeedSeries.orgId} AND b.device_id = ${backupSeedSeries.deviceId}
)`;
export const filesCoveredOnly = sql<number | null>`${baseFiles}`.mapWith(Number);

const laterSeries = laterSeriesSql();
export const seriesDisplayColumns = {
  filesCoveredOnly, checkpointBytes, privateBase, laterSeries,
  restorePointAt: selectionRestorePointAt(laterSeries),
};

export async function listOpenSeedSeries(
  { orgId, allowedSiteIds, deviceCondition }: Scope, deviceId?: string, limit?: number,
) {
  const scope = and(eq(devices.orgId, orgId), deviceSiteCondition(allowedSiteIds), deviceCondition);
  if (deviceId) {
    const [device] = await db.select({ id: devices.id }).from(devices)
      .where(and(eq(devices.id, deviceId), scope)).limit(1);
    if (!device) return null;
  }
  const query = db.select({
    ...getTableColumns(backupSeedSeries),
    // The wait belongs to the active job. Keep the durable series phase intact.
    activeJob: sql<ActiveSlice | null>`(
      SELECT jsonb_build_object('phase', ${reportedBackupPhase(sql`j.seed_result`)},
        'phaseFiles', j.seed_result->'phaseFiles',
        'waiting', j.seed_result->>'seedPhase' = 'waiting_for_previous_writer',
        'writerWaitUntil', j.seed_result->>'writerWaitUntil')
      FROM backup_jobs j
      WHERE j.seed_series_id = ${backupSeedSeries.id} AND j.org_id = ${backupSeedSeries.orgId}
        AND j.device_id = ${backupSeedSeries.deviceId} AND j.status = 'running'
      ORDER BY j.created_at DESC, j.id DESC LIMIT 1
    )`,
    ...(deviceId ? seriesDisplayColumns : {
      filesCoveredOnly, checkpointBytes, privateBase,
      laterSeries: sql<boolean>`points.id is not null`,
      restorePointAt: sql<Date | null>`points.restore_at`.mapWith(value => new Date(value)),
    }),
  }).from(backupSeedSeries)
    .innerJoin(devices, eq(devices.id, backupSeedSeries.deviceId))
    .where(and(eq(backupSeedSeries.orgId, orgId), scope, isNull(backupSeedSeries.closedAt),
      deviceId ? eq(backupSeedSeries.deviceId, deviceId) : undefined));
  if (!deviceId) query.leftJoin(openSeriesRestorePoints(orgId, laterSeriesSql(laterSeriesOwners)),
    sql`points.id = ${backupSeedSeries.id}`);
  const rows = await (limit ? query.orderBy(backupSeedSeries.id).limit(limit) : query);
  return rows.map(seedSeriesView);
}

export async function findSeedSeries({ orgId, allowedSiteIds, deviceCondition }: Scope, id: string) {
  const [row] = await db.select({ series: backupSeedSeries })
    .from(backupSeedSeries).innerJoin(devices, and(eq(devices.id, backupSeedSeries.deviceId), eq(devices.orgId, orgId)))
    .where(and(eq(backupSeedSeries.orgId, orgId), eq(backupSeedSeries.id, id), deviceSiteCondition(allowedSiteIds), deviceCondition)).limit(1);
  return row?.series;
}

class UnsupportedManifest extends Error {}
class ReadLimit extends Error {
  constructor(readonly resetAt: Date) { super(); }
}

export function checkpointReadError(err: unknown) {
  if (err instanceof ReadLimit) return {
    status: 429 as const, error: 'Too many checkpoint reads. Try again shortly.',
    retryAfter: Math.max(1, Math.ceil((err.resetAt.getTime() - Date.now()) / 1000)),
  };
  if (err instanceof UnsupportedManifest) return {
    status: 422 as const, error: 'This manifest format is not supported yet. Expected a single manifest with a files array.',
  };
  return { status: 502 as const, error: 'Unable to verify checkpoint manifest' };
}

// Resolve the verified base under RLS. Invoke the returned function only after commit.
export async function prepareOutstanding(series: Series, userId: string, { includePendingRoots = false } = {}) {
  const { baseSnapshotDbId, orgId, deviceId, id, storageIdentity } = series;
  if (series.epoch === 0) {
    return async () => ({ data: [], truncated: false, pendingRoots: [], pendingRootsTruncated: false });
  }
  if (!baseSnapshotDbId) return { error: 'No verified base available' };
  const [base] = await db.select({
    privateCheckpoint: isPrivateCheckpoint(),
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
  if (base?.privateCheckpoint) return {error: PRIVATE_CHECKPOINT.error};
  const root = base && snapshotKeyRootOf(base);
  if (!base || !root) return { error: 'No verified base available' };
  const resolved = await resolveSnapshotProviderConfig(baseSnapshotDbId);
  if (resolved?.providerType !== 's3' || !resolved.providerConfig ||
      normalizeStorageIdentity('s3', resolved.providerConfig) !== storageIdentity) {
    return { error: 'Storage destination unavailable' };
  }
  return async () => {
    const limit = await rateLimiter(getRedis(), `backup-seed-outstanding:${orgId}:${userId}`,
      2, 300, 1, { refundOnReject: true });
    if (!limit.allowed) throw new ReadLimit(limit.resetAt);
    const stream = await openBackupObjectStream({
      provider: 's3', providerConfig: resolved.providerConfig, orgId,
      key: physicalKeyFor(root, backupSnapshotManifestKey(base.snapshotId)), maxBytes: MANIFEST_STREAM_MAX_BYTES,
    });
    return outstanding(stream, base.snapshotId, base.manifestSha256, series.outstandingFiles, includePendingRoots);
  };
}

const MAX_PATH_LENGTH = 32768;
const MAX_PENDING_ROOTS = 2000; // agent/internal/backup/seed_checkpoint.go coverageSampleLimit
// The manifest is device-written: the two limits above still allow 65 million characters.
const MAX_PENDING_ROOT_CHARS = 512 * 1024;
const entry = z.object({
  path: z.string().min(1).max(MAX_PATH_LENGTH),
  reason: z.enum(['too_large_for_session', 'unreadable', 'set_aside_after_crashes']),
});

// scanManifest validates the complete manifest but exposes only top-level
// scalars and files[]. Observe the same byte stream with its unpacked tokenizer
// to retain only coverage.outstanding[].{path,reason} and, for the restore
// view, pending folders. Never pack arbitrary strings, even keys.
// The bare tokenizer is missing from the 3.7.0 typings.
async function outstanding(
  source: NodeJS.ReadableStream, id: string, digest: string, count: number | null, includePendingRoots: boolean,
) {
  const parse = (streamJsonParser as unknown as {
    jsonParser(opts: { packValues: false; streamValues: true }): (input: string | typeof none) => unknown;
  }).jsonParser({ packValues: false, streamValues: true });
  const hash = createHash('sha256');
  const decoder = new StringDecoder('utf8');
  const data: z.infer<typeof entry>[] = [];
  const pendingRoots: string[] = [];
  let pendingRootsTruncated = false;
  let rootCount = 0, rootChars = 0, rootsOverBudget = false;
  let pendingField: 'pendingRoots' | 'pendingRootsTruncated' | undefined;
  let readingRoots = false;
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
      if (pendingField === 'pendingRoots') {
        if (token.name !== 'startArray') throw Error('Invalid pending folders');
        readingRoots = true;
        pendingField = undefined;
      } else if (pendingField === 'pendingRootsTruncated') {
        if (token.name !== 'trueValue' && token.name !== 'falseValue') throw Error('Invalid truncation flag');
        pendingRootsTruncated = token.name === 'trueValue';
        pendingField = undefined;
      } else if (readingRoots) {
        switch (token.name) {
          case 'startString': value = ''; break;
          case 'stringChunk':
            value += token.value;
            if (value.length > MAX_PATH_LENGTH) throw Error('Invalid pending folder');
            break;
          case 'endString':
            if (!value || ++rootCount > MAX_PENDING_ROOTS) throw Error('Invalid pending folder');
            // Kept apart from the agent's own flag, which may follow the list.
            rootsOverBudget ||= rootChars + value.length > MAX_PENDING_ROOT_CHARS;
            if (!rootsOverBudget) {
              pendingRoots.push(value);
              rootChars += value.length;
            }
            break;
          case 'endArray':
            readingRoots = false;
            depth--;
            break;
          default: throw Error('Invalid pending folder');
        }
        continue;
      }
      switch (token.name) {
        case 'startKey': key = ''; readingKey = true; break;
        case 'endKey':
          readingKey = false;
          expectingFiles = depth === 1 && key === 'files';
          if (includePendingRoots && depth === 2 && coverage && (key === 'pendingRoots' || key === 'pendingRootsTruncated')) {
            pendingField = key;
          }
          if (pendingField || (depth === 1 && key === 'coverage') || (depth === 2 && coverage && key === 'outstanding') ||
              (depth === 4 && current && (key === 'path' || key === 'reason'))) {
            if (seen.has(key)) throw Error('Repeated coverage field');
            seen.add(key);
          }
          break;
        case 'startString': value = ''; break;
        case 'stringChunk':
          if (readingKey && key.length < 24) key += token.value.slice(0, 24);
          else if (!readingKey && depth === 4 && current && (key === 'path' || key === 'reason')) {
            value += token.value;
            if (value.length > MAX_PATH_LENGTH) throw Error('Invalid outstanding file');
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
  return { data, truncated: truncated || !count || count !== data.length, pendingRoots, pendingRootsTruncated: pendingRootsTruncated || rootsOverBudget };
}
