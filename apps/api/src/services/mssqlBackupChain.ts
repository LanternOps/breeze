import { and, eq, inArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { db } from '../db';
import { backupJobs, backupSnapshots } from '../db/schema';
import { backupChains } from '../db/schema/applicationBackup';

/**
 * Tracks which full backup the differential and log backups of a SQL Server
 * database build on.
 *
 * A differential or log backup reports, as `baseCheckpointLsn`, the
 * `checkpointLsn` of the full backup it names as its base. Only a differential
 * is judged by it: a log backup continues the log, whichever full backup came
 * last, and can be restored on top of an earlier one.
 *
 * A chain holds its full backup back from retention (`chainHoldsSnapshot`)
 * until the next full backup has taken its place, also when it is broken.
 * Results can arrive in any order, so a full backup that is not the newest is
 * held beside the one the chain points at (`heldFullSnapshotIds`) and released
 * with it. What the backups already stored need after that is held for them
 * one by one (services/mssqlNeededBackups.ts).
 */

export type Metadata = Record<string, unknown>;

const LSN_KEYS = ['firstLsn', 'lastLsn', 'checkpointLsn', 'baseCheckpointLsn'] as const;

/** A numeric(25,0) in canonical form, kept as text: it does not fit a JS number. */
export function parseLsn(value: unknown): string | null {
  return typeof value === 'string' && /^\d{1,25}$/.test(value) ? BigInt(value).toString() : null;
}

/** The position a chain can be compared on. 0 is what SQL Server reports for "none". */
export function parseBaseLsn(value: unknown): string | null {
  const lsn = parseLsn(value);
  return lsn === '0' ? null : lsn;
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function firstString(metadata: Metadata, keys: string[]): string | null {
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

export const isMssql = (metadata: Metadata) =>
  metadata.backupKind === 'mssql_database' || metadata.backupKind === 'mssql_backup';

/** The database a backup is of, and its type; null when it does not name the database. */
export function mssqlBackupTarget(metadata: Metadata): { instance: string; database: string; type: string } | null {
  const instance = firstString(metadata, ['instance', 'instanceName']);
  const database = firstString(metadata, ['database', 'databaseName']);
  const type = firstString(metadata, ['backupSubtype', 'mssqlBackupType']) ?? 'full';
  return instance && database ? { instance, database, type } : null;
}

/**
 * What the advisory lock is taken on under which the backups of one database
 * are applied to its chain, and removed. One for all destinations: two of them
 * can be the same storage, and there backups are restored across them.
 */
export function mssqlDatabaseLockKey(of: { orgId: string; deviceId: string; instance: string; database: string }): string {
  return JSON.stringify(['mssql-database', of.orgId, of.deviceId, of.instance, of.database]);
}

/** When the server knows a backup to have been requested and stored. */
interface BackupBounds {
  jobCreatedAt: Date | null;
  snapshotAt: Date | null;
}

const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * SQL Server's own finish time, if it fits what the server knows. One before
 * the job existed comes from a clock that was set back; one after the snapshot
 * was not converted correctly.
 */
export function plausibleFinish(value: unknown, { jobCreatedAt, snapshotAt }: BackupBounds): Date | null {
  const finished = parseDate(value);
  if (!finished) return null;
  if (snapshotAt && finished.getTime() > snapshotAt.getTime() + CLOCK_SKEW_MS) return null;
  if (jobCreatedAt && finished.getTime() < jobCreatedAt.getTime() - CLOCK_SKEW_MS) return null;
  return finished;
}

/**
 * The metadata of a SQL Server backup without values that are not known to be
 * right. Agents that do not report `checkpointLsn` read other columns of the
 * backup header (a date, the sort order, the computer name) into the other
 * position keys, and some of those are digits only, so without a valid
 * `checkpointLsn` no position is kept. `databaseBackupLsn` is never kept: only
 * those agents send it. Other backups pass unchanged.
 */
export function withVerifiedMssqlMetadata(metadata: Metadata, bounds: BackupBounds): Metadata {
  if (!isMssql(metadata)) return metadata;
  const verified = parseLsn(metadata.checkpointLsn) !== null;
  const { databaseBackupLsn: _unverified, ...result } = metadata;
  for (const key of LSN_KEYS) {
    const lsn = verified ? parseLsn(metadata[key]) : null;
    if (lsn === null) delete result[key];
    else result[key] = lsn;
  }
  if (!plausibleFinish(metadata.backupFinishDate, bounds)) delete result.backupFinishDate;
  return result;
}

/**
 * When a backup was taken. `finishedAt` is SQL Server's own time. `snapshotAt`
 * is stamped after the upload, so two backups whose uploads overlap can carry
 * it in the wrong order, but every agent reports it.
 */
export interface BackupTime {
  finishedAt: Date | null;
  snapshotAt: Date | null;
}

/** Compares like with like; an unknown time is never "older". */
export function isOlder(a: BackupTime, b: BackupTime): boolean {
  if (a.finishedAt && b.finishedAt && a.finishedAt.getTime() !== b.finishedAt.getTime()) {
    return a.finishedAt < b.finishedAt;
  }
  return a.snapshotAt !== null && b.snapshotAt !== null && a.snapshotAt < b.snapshotAt;
}

interface FullBackup {
  id: string;
  /** Its `checkpointLsn`; null when it is not known. */
  position: string | null;
  firstLsn: string | null;
  lastLsn: string | null;
  time: BackupTime;
}

/** The base that a differential names, and when it was taken. */
interface Differential {
  base: string | null;
  time: BackupTime;
}

const heldIds = (metadata: Metadata): string[] =>
  Array.isArray(metadata.heldFullSnapshotIds)
    ? metadata.heldFullSnapshotIds.filter((id): id is string => typeof id === 'string')
    : [];

/** True for a `backup_chains` row that holds the snapshot back from retention. */
export function chainHoldsSnapshot(snapshotId: string | SQLWrapper, deviceId: string | null | SQLWrapper): SQL | undefined {
  return and(
    eq(backupChains.isActive, true),
    or(
      eq(backupChains.fullSnapshotId, snapshotId),
      // By device, so that both halves can use an index.
      deviceId === null ? undefined : and(
        eq(backupChains.deviceId, deviceId),
        sql`${backupChains.chainMetadata} -> 'heldFullSnapshotIds' ? (${snapshotId})::text`,
      ),
    ),
  );
}

/** The stored full backups of a chain, its current one last. Deleted ones are left out. */
async function loadFulls(orgId: string, deviceId: string, ids: string[]): Promise<FullBackup[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      id: backupSnapshots.id,
      metadata: backupSnapshots.metadata,
      snapshotAt: backupSnapshots.timestamp,
      jobCreatedAt: backupJobs.createdAt,
    })
    .from(backupSnapshots)
    .leftJoin(backupJobs, eq(backupSnapshots.jobId, backupJobs.id))
    .where(and(eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.deviceId, deviceId), inArray(backupSnapshots.id, ids)));
  return rows
    .map((row) => {
      const metadata = asMetadata(row.metadata);
      // An earlier server stored positions as they came.
      const verified = parseLsn(metadata.checkpointLsn) !== null;
      return {
        id: row.id,
        position: parseBaseLsn(metadata.checkpointLsn),
        firstLsn: verified ? parseLsn(metadata.firstLsn) : null,
        lastLsn: verified ? parseLsn(metadata.lastLsn) : null,
        time: { finishedAt: plausibleFinish(metadata.backupFinishDate, row), snapshotAt: row.snapshotAt },
      };
    })
    .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
}

export const newestOf = <T extends { time: BackupTime }>(fulls: T[]): T | undefined =>
  fulls.length === 0 ? undefined : fulls.reduce((a, b) => (isOlder(b.time, a.time) ? a : b));

/**
 * The full backup the chain goes on from: `candidate`, unless a differential
 * that is not older than it names another stored one. That is proof, whatever
 * the order of arrival.
 */
function currentFull(fulls: FullBackup[], candidate: FullBackup | undefined, last: Differential): FullBackup | undefined {
  if (!candidate || last.base === null || isOlder(last.time, candidate.time)) return candidate;
  if (candidate.position === last.base) return candidate;
  return fulls.filter((full) => full.position === last.base).at(-1) ?? candidate;
}

const MISMATCH = { health: 'broken', continuity: 'database_backup_lsn_mismatch' };
const MISSING = { health: 'broken', continuity: 'missing_full_backup' };
const HEALTHY = { health: 'active', continuity: 'ok' };

function storedCode(metadata: Metadata, key: string): string | null {
  const value = metadata[key];
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * The state of a chain as people and the assistant are told it. Deleting a full
 * backup clears the pointer to it and leaves the stored state as it was, so
 * without a pointer the stored state is old. Null when nothing was stored.
 */
export function mssqlChainState(chain: { fullSnapshotId: string | null; chainMetadata: unknown }): {
  health: string | null;
  continuity: string | null;
} {
  if (chain.fullSnapshotId === null) return MISSING;
  const metadata = asMetadata(chain.chainMetadata);
  return { health: storedCode(metadata, 'health'), continuity: storedCode(metadata, 'continuity') };
}

/**
 * Applies one persisted SQL Server backup to its chain. `metadata` must come
 * from `withVerifiedMssqlMetadata`. Run it in a transaction: the lock below is
 * held until that ends.
 *
 * There is deliberately no check for a gap between consecutive log backups.
 * Results can arrive late and out of order, so a gap can mean a log backup that
 * is still on its way.
 */
export async function reconcileMssqlBackupChain(params: {
  orgId: string;
  deviceId: string;
  configId: string | null;
  snapshotDbId: string;
  timestamp: Date;
  metadata: Metadata;
}): Promise<void> {
  const { orgId, deviceId, configId, snapshotDbId, timestamp, metadata } = params;
  if (!isMssql(metadata) || !configId) return;

  const target = mssqlBackupTarget(metadata);
  if (!target) return;
  const { instance, database, type } = target;

  const isFull = type === 'full';
  // A copy-only full backup is outside the chain: nothing ever builds on it.
  if (isFull && metadata.isCopyOnly === true) return;

  // Two results of one database can be applied at the same time. Whichever
  // comes second has to see the row the first one wrote. Retention takes the
  // same lock before it removes a backup of the database.
  const lockKey = mssqlDatabaseLockKey({ orgId, deviceId, instance, database });
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

  const [existing] = await db
    .select({
      id: backupChains.id,
      isActive: backupChains.isActive,
      fullSnapshotId: backupChains.fullSnapshotId,
      chainMetadata: backupChains.chainMetadata,
    })
    .from(backupChains)
    .where(
      and(
        eq(backupChains.orgId, orgId),
        eq(backupChains.deviceId, deviceId),
        eq(backupChains.configId, configId),
        eq(backupChains.chainType, 'mssql'),
        eq(backupChains.targetName, database),
        eq(backupChains.targetId, instance)
      )
    )
    .limit(1);

  // Dropped: the base that earlier versions stored here was never a position.
  const { baseDatabaseBackupLsn: _dropped, ...previous } = asMetadata(existing?.chainMetadata);
  const time: BackupTime = { finishedAt: parseDate(metadata.backupFinishDate), snapshotAt: timestamp };
  const finished = time.finishedAt?.toISOString() ?? null;
  const lsn = (key: (typeof LSN_KEYS)[number]) => parseLsn(metadata[key]);

  // The last differential, by when it was taken and not by when it arrived.
  let last: Differential = {
    base: parseBaseLsn(previous.lastDifferentialBaseLsn),
    time: { finishedAt: parseDate(previous.lastDifferentialFinishedAt), snapshotAt: parseDate(previous.lastDifferentialAt) },
  };
  const isLastDifferential = type === 'differential' && !isOlder(time, last.time);
  if (isLastDifferential) last = { base: parseBaseLsn(metadata.baseCheckpointLsn), time };

  const pointer = existing?.fullSnapshotId ?? null;
  const known = [...heldIds(previous), ...(pointer ? [pointer] : [])];
  const isNewFull = isFull && !known.includes(snapshotDbId);
  const fulls = await loadFulls(orgId, deviceId, isNewFull ? [...known, snapshotDbId] : known);
  const newest = newestOf(fulls);
  const full = currentFull(fulls, isNewFull ? newest : fulls.find((f) => f.id === pointer) ?? newest, last);

  // The next full backup releases the ones before it, once it is in their place.
  const releases = isNewFull && full?.id === snapshotDbId && newest?.id === snapshotDbId;
  const held = releases ? [] : fulls.filter((f) => f.id !== full?.id).map((f) => f.id);

  const isMismatch = full !== undefined && full.position !== null && last.base !== null
    && last.base !== full.position && !isOlder(last.time, full.time);
  const unchanged = {
    health: typeof previous.health === 'string' ? previous.health : 'active',
    continuity: typeof previous.continuity === 'string' ? previous.continuity : 'ok',
  };
  let state: { health: string; continuity: string };
  if (existing && !isNewFull && type !== 'differential') {
    // A log backup, or the result of a full backup that is applied again.
    state = unchanged;
  } else if (!full) {
    state = MISSING;
  } else if (isMismatch) {
    state = MISMATCH;
  } else {
    // A broken chain is only repaired by another full backup under it: with the
    // same one, what broke the chain is still in its history.
    state = previous.health === 'broken' && full.id === pointer ? unchanged : HEALTHY;
  }

  // A late result does not replace what is known of the latest backup. What an
  // earlier version stored of that one came unverified, and is dropped.
  const isLatest = !isOlder(time, { finishedAt: parseDate(previous.lastBackupFinishedAt), snapshotAt: parseDate(previous.lastBackupAt) });
  const lastPositionsVerified = parseLsn(previous.lastCheckpointLsn) !== null;
  const chainMetadata = {
    ...previous,
    ...state,
    instance,
    database,
    ...(isLatest
      ? { lastBackupAt: timestamp.toISOString(), lastBackupFinishedAt: finished, lastBackupType: type }
      : {}),
    ...(isLatest || !lastPositionsVerified
      ? {
          lastFirstLsn: isLatest ? lsn('firstLsn') : null,
          lastLastLsn: isLatest ? lsn('lastLsn') : null,
          lastCheckpointLsn: isLatest ? lsn('checkpointLsn') : null,
          lastDatabaseBackupLsn: isLatest ? lsn('baseCheckpointLsn') : null,
        }
      : {}),
    ...(isLastDifferential
      ? { lastDifferentialAt: timestamp.toISOString(), lastDifferentialFinishedAt: finished, lastDifferentialBaseLsn: last.base }
      : {}),
    baseCheckpointLsn: full?.position ?? null,
    fullBackupAt: full?.time.snapshotAt?.toISOString() ?? null,
    fullBackupFinishedAt: full?.time.finishedAt?.toISOString() ?? null,
    fullFirstLsn: full?.firstLsn ?? null,
    fullLastLsn: full?.lastLsn ?? null,
    heldFullSnapshotIds: held,
  };

  const values = {
    orgId,
    deviceId,
    configId,
    chainType: 'mssql',
    targetName: database,
    targetId: instance,
    // Only a chain without a full backup has nothing to hold.
    isActive: full !== undefined || (state === unchanged && existing?.isActive === true),
    fullSnapshotId: full?.id ?? null,
    chainMetadata,
    updatedAt: new Date(),
  };

  if (existing) {
    await db.update(backupChains).set(values).where(eq(backupChains.id, existing.id));
    return;
  }
  await db.insert(backupChains).values({ ...values, createdAt: new Date() });
}

export function asMetadata(value: unknown): Metadata {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Metadata) : {};
}
