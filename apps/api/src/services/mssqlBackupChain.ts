import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { backupSnapshots } from '../db/schema';
import { backupChains } from '../db/schema/applicationBackup';

/**
 * Tracks which full backup the differential and log backups of a SQL Server
 * database build on.
 *
 * A differential or log backup carries, as `databaseBackupLsn`, the
 * `checkpointLsn` of the full backup it builds on. A full backup's own
 * `databaseBackupLsn` names the full backup BEFORE it, so it says nothing about
 * the chain that starts there.
 */

type Metadata = Record<string, unknown>;

const LSN_KEYS = ['firstLsn', 'lastLsn', 'checkpointLsn', 'databaseBackupLsn'] as const;

/** A numeric(25,0) in canonical form, kept as text: it does not fit a JS number. */
function parseLsn(value: unknown): string | null {
  return typeof value === 'string' && /^\d{1,25}$/.test(value) ? BigInt(value).toString() : null;
}

/** The position a chain can be compared on. 0 is what SQL Server reports for "none". */
function parseBaseLsn(value: unknown): string | null {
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

const isMssql = (metadata: Metadata) =>
  metadata.backupKind === 'mssql_database' || metadata.backupKind === 'mssql_backup';

/**
 * The metadata of a SQL Server backup without log positions that are not known
 * to be right. Agents that do not report `checkpointLsn` read other columns of
 * the backup header (a date, the sort order, the computer name) into the other
 * three keys, and some of those are digits only, so without a valid
 * `checkpointLsn` none of the four is kept. Other backups pass unchanged.
 */
export function withVerifiedMssqlPositions(metadata: Metadata): Metadata {
  if (!isMssql(metadata)) return metadata;
  const verified = parseLsn(metadata.checkpointLsn) !== null;
  const result = { ...metadata };
  for (const key of LSN_KEYS) {
    const lsn = verified ? parseLsn(metadata[key]) : null;
    if (lsn === null) delete result[key];
    else result[key] = lsn;
  }
  if (!parseDate(metadata.backupFinishDate)) delete result.backupFinishDate;
  return result;
}

/**
 * When a backup was taken. `finishedAt` is SQL Server's own time. `snapshotAt`
 * is stamped after the upload, so two backups whose uploads overlap can carry
 * it in the wrong order, but every agent reports it.
 */
interface BackupTime {
  finishedAt: Date | null;
  snapshotAt: Date | null;
}

// A finish time after the snapshot it belongs to was not converted correctly.
const FINISH_SKEW_MS = 5 * 60 * 1000;

function backupTime(finishedAt: unknown, snapshotAt: Date | null): BackupTime {
  const finished = parseDate(finishedAt);
  const plausible = finished && (!snapshotAt || finished.getTime() <= snapshotAt.getTime() + FINISH_SKEW_MS);
  return { finishedAt: plausible ? finished : null, snapshotAt };
}

/** Compares like with like; an unknown time is never "older". */
function isOlder(a: BackupTime, b: BackupTime): boolean {
  if (a.finishedAt && b.finishedAt && a.finishedAt.getTime() !== b.finishedAt.getTime()) {
    return a.finishedAt < b.finishedAt;
  }
  return a.snapshotAt !== null && b.snapshotAt !== null && a.snapshotAt < b.snapshotAt;
}

interface ChainHealth {
  health: string;
  continuity: string;
  isActive: boolean;
}

const HEALTHY: ChainHealth = { health: 'active', continuity: 'ok', isActive: true };
const broken = (continuity: string): ChainHealth => ({ health: 'broken', continuity, isActive: false });

const buildsOnAnotherFull = (base: string | null, databaseBackupLsn: string | null) =>
  base !== null && databaseBackupLsn !== null && base !== databaseBackupLsn;

/**
 * Applies one persisted SQL Server backup to its chain. Run it in a
 * transaction: the lock below is held until that ends.
 *
 * There is deliberately no check for a gap between consecutive log backups.
 * Results can arrive late and out of order, so a gap can mean a log backup that
 * is still on its way, and calling the chain broken for it would release its
 * full backup to retention.
 */
export async function reconcileMssqlBackupChain(params: {
  orgId: string;
  deviceId: string;
  configId: string | null;
  snapshotDbId: string;
  timestamp: Date;
  metadata: Metadata;
}): Promise<void> {
  const { orgId, deviceId, configId, snapshotDbId, timestamp } = params;
  if (!isMssql(params.metadata) || !configId) return;

  const metadata = withVerifiedMssqlPositions(params.metadata);
  const instance = firstString(metadata, ['instance', 'instanceName']);
  const database = firstString(metadata, ['database', 'databaseName']);
  const type = firstString(metadata, ['backupSubtype', 'mssqlBackupType']) ?? 'full';
  if (!instance || !database) return;

  const isFull = type === 'full';
  // A copy-only full backup is outside the chain: nothing ever builds on it.
  if (isFull && metadata.isCopyOnly === true) return;

  // Two results of one database can be applied at the same time. Whichever
  // comes second has to see the row the first one wrote.
  const lockKey = JSON.stringify(['mssql-chain', orgId, deviceId, configId, instance, database]);
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

  const [existing] = await db
    .select({
      id: backupChains.id,
      isActive: backupChains.isActive,
      fullSnapshotId: backupChains.fullSnapshotId,
      chainMetadata: backupChains.chainMetadata,
      fullTimestamp: backupSnapshots.timestamp,
      fullMetadata: backupSnapshots.metadata,
    })
    .from(backupChains)
    .leftJoin(backupSnapshots, eq(backupChains.fullSnapshotId, backupSnapshots.id))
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
  const isSameFull = isFull && existing?.fullSnapshotId === snapshotDbId;

  const time = backupTime(metadata.backupFinishDate, timestamp);
  // The full backup's own row knows its time, also on chains stored before
  // these fields existed. The copy on the chain outlives that row.
  const fullTime = existing?.fullSnapshotId
    ? backupTime(asMetadata(existing.fullMetadata).backupFinishDate, existing.fullTimestamp)
    : backupTime(previous.fullBackupFinishedAt, parseDate(previous.fullBackupAt));
  const lastTime = backupTime(previous.lastBackupFinishedAt, parseDate(previous.lastBackupAt));

  // A late result never takes the chain back: not to an earlier full backup,
  // and not to a state before the latest backup.
  const isOlderThanLast = isOlder(time, lastTime);
  if (!isSameFull && isOlder(time, fullTime)) return;
  if (!isFull && isOlderThanLast) return;

  const databaseBackupLsn = parseBaseLsn(metadata.databaseBackupLsn);
  // Positions on the chain written by an earlier version came unverified.
  const previousIsVerified = parseLsn(previous.lastCheckpointLsn) !== null;
  const base = isFull
    ? parseBaseLsn(metadata.checkpointLsn)
    : previous.baseSnapshotId === existing?.fullSnapshotId
      ? parseBaseLsn(previous.baseCheckpointLsn)
      : null;

  const unchanged: ChainHealth = {
    health: typeof previous.health === 'string' ? previous.health : 'active',
    continuity: typeof previous.continuity === 'string' ? previous.continuity : 'ok',
    isActive: existing?.isActive ?? true,
  };
  let state: ChainHealth;
  if (isSameFull) {
    state = unchanged;
  } else if (isFull) {
    // A new full backup repairs the chain, unless a backup taken after it has
    // already shown that it builds on another one.
    const last = isOlderThanLast && previousIsVerified && previous.lastBackupType !== 'full'
      ? parseBaseLsn(previous.lastDatabaseBackupLsn)
      : null;
    state = buildsOnAnotherFull(base, last) ? broken('database_backup_lsn_mismatch') : HEALTHY;
  } else if (!existing?.fullSnapshotId) {
    state = broken('missing_full_backup');
  } else if (buildsOnAnotherFull(base, databaseBackupLsn)) {
    state = broken('database_backup_lsn_mismatch');
  } else {
    // A broken chain is never repaired from here: its full backup was open to
    // retention, and what broke the chain is still in its history. One that was
    // only closed is in use again, so its full backup has to be kept.
    state = previous.health === 'broken' ? unchanged : HEALTHY;
  }

  const lsn = (key: (typeof LSN_KEYS)[number]) => parseLsn(metadata[key]);
  const chainMetadata = {
    ...previous,
    health: state.health,
    continuity: state.continuity,
    instance,
    database,
    ...(isOlderThanLast
      ? {}
      : {
          lastBackupAt: timestamp.toISOString(),
          lastBackupFinishedAt: time.finishedAt?.toISOString() ?? null,
          lastBackupType: type,
        }),
    // Kept only where they are still those of the last backup, and verified.
    ...(isOlderThanLast && previousIsVerified
      ? {}
      : {
          lastFirstLsn: isOlderThanLast ? null : lsn('firstLsn'),
          lastLastLsn: isOlderThanLast ? null : lsn('lastLsn'),
          lastCheckpointLsn: isOlderThanLast ? null : lsn('checkpointLsn'),
          lastDatabaseBackupLsn: isOlderThanLast ? null : lsn('databaseBackupLsn'),
        }),
    baseCheckpointLsn: base,
    ...(isFull
      ? {
          baseSnapshotId: snapshotDbId,
          fullBackupAt: timestamp.toISOString(),
          fullBackupFinishedAt: time.finishedAt?.toISOString() ?? null,
          fullFirstLsn: lsn('firstLsn'),
          fullLastLsn: lsn('lastLsn'),
        }
      : base === null
        ? { fullFirstLsn: null, fullLastLsn: null }
        : {}),
  };

  const values = {
    orgId,
    deviceId,
    configId,
    chainType: 'mssql',
    targetName: database,
    targetId: instance,
    isActive: state.isActive,
    fullSnapshotId: isFull ? snapshotDbId : existing?.fullSnapshotId ?? null,
    chainMetadata,
    updatedAt: new Date(),
  };

  if (existing) {
    await db.update(backupChains).set(values).where(eq(backupChains.id, existing.id));
    return;
  }
  await db.insert(backupChains).values({ ...values, createdAt: new Date() });
}

function asMetadata(value: unknown): Metadata {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Metadata) : {};
}
