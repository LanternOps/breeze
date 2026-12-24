import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db';
import { backupJobs, backupSnapshots } from '../db/schema';
import { backupSnapshotAttestations } from '../db/schema/backupSnapshotAttestations';
import { attestationJoinColumns, evaluateRestoreIntegrity, joinedAttestation } from './backupRestoreIntegrity';
import { restoreGateRefusesSnapshot } from './backupRestoreGate';
import {
  asMetadata, isMssql, isOlder, mssqlBackupTarget, mssqlChainLockKey, newestOf, parseBaseLsn, parseLsn, plausibleFinish,
  type BackupTime, type Metadata,
} from './mssqlBackupChain';

/**
 * Which stored SQL Server backups retention has to keep because another stored
 * backup cannot be restored without them.
 *
 * Breeze restores one file at a time, so what a backup needs is what SQL Server
 * asks for:
 *   - a differential needs the full backup whose checkpoint it names;
 *   - a log backup needs somewhere to start (a full backup, or a differential
 *     together with its full backup) and every log backup from there on. Two
 *     fit together when the second begins at or before the position where the
 *     first ends, and ends at or after it.
 *
 * The rule: a backup is needed when a stored backup that has not expired can be
 * restored with it and not without it. So another full backup, or a
 * differential on one, takes over for the logs after it; and a differential is
 * not needed while the full backup and all logs are there. A gap in the logs
 * ends the sequence: nothing is held for a backup behind it.
 *
 * Backups of older agents do not say their positions. A differential among
 * them needs the newest full backup before it in time. A log backup among them
 * needs nothing, because nothing tells what it continues; but between a start
 * and a later log backup that has its positions it counts, by its time.
 *
 * A copy-only full backup is outside the chain (services/mssqlBackupChain.ts):
 * it is not held, and takes over for nothing.
 *
 * Every hold hangs on a stored backup with an expiry of its own, so it ends by
 * itself. The newest full backup of a database is held by its chain row
 * instead (`chainHoldsSnapshot`), also when no further one ever comes.
 */

export interface StoredBackup {
  id: string;
  type: 'full' | 'differential' | 'log';
  copyOnly: boolean;
  checkpoint: string | null;
  base: string | null;
  first: bigint | null;
  last: bigint | null;
  time: BackupTime;
  /** What it needs is kept: it has not expired, or is itself kept as the last restore point. */
  live: boolean;
  /**
   * It may turn out to be of no use: its integrity check has not ended, or it
   * is not known which storage it is in. It releases nothing.
   */
  unsure: boolean;
  /** It has a legal hold or immutability of its own, by which it is counted. */
  protectedItself?: boolean;
}

const timeOf = ({ time }: StoredBackup) => (time.finishedAt ?? time.snapshotAt)?.getTime() ?? 0;
const byTime = (a: StoredBackup, b: StoredBackup) => timeOf(a) - timeOf(b);

/** In the order of the log. A backup without positions (an older agent) goes where its time puts it. */
function inLogOrder(backups: StoredBackup[]): StoredBackup[] {
  const ordered = backups.filter((b) => b.last !== null)
    .sort((a, b) => (a.last === b.last ? byTime(a, b) : a.last! < b.last! ? -1 : 1));
  for (const backup of backups.filter((b) => b.last === null).sort(byTime)) {
    const next = ordered.findIndex((b) => timeOf(b) > timeOf(backup));
    ordered.splice(next === -1 ? ordered.length : next, 0, backup);
  }
  return ordered;
}

/**
 * The stored full backup a differential builds on. When it names none, or the
 * full backup before it does not say its position, that is the newest full
 * backup before it in time. Undefined when it names one that is not stored,
 * such as one made by another tool.
 */
function baseOf(differential: StoredBackup, fulls: StoredBackup[]): StoredBackup | undefined {
  if (differential.base !== null) {
    const named = fulls.filter((full) => full.checkpoint === differential.base).at(-1);
    if (named) return named;
  }
  const before = newestOf(fulls.filter((full) => !isOlder(differential.time, full.time)));
  return differential.base === null || before?.checkpoint === null ? before : undefined;
}

const continues = (log: StoredBackup, reached: bigint) =>
  log.first !== null && log.last !== null && log.first <= reached && log.last >= reached;

/**
 * The backups whose shortest way back uses `id`: from the last backup before
 * them that can start a restore. Where a position is missing the order counts.
 */
function restoredThrough(id: string, ordered: StoredBackup[], fulls: StoredBackup[]): StoredBackup[] {
  const through: StoredBackup[] = [];
  let started = false;
  let reached: bigint | null = null;
  let used = false;
  for (const backup of ordered) {
    if (backup.type === 'log') {
      const known = reached !== null && backup.first !== null && backup.last !== null;
      if (!started || (known && !continues(backup, reached!))) continue;
    } else {
      const base = backup.type === 'full' ? backup : baseOf(backup, fulls);
      if (!base || backup.copyOnly) continue;
      if (backup.type === 'differential' && backup.last === null) {
        // Whether the logs before it can go would be a guess, so it does not
        // take over from them, and is not needed itself.
        if (base.id === id) through.push(backup);
        continue;
      }
      started = true;
      // One that may be of no use is a way back beside the earlier one.
      used = base.id === id || ((backup.unsure || base.unsure) && used);
    }
    reached = backup.last;
    if (backup.id === id) used = true;
    else if (used && (backup.type !== 'log' || (backup.first !== null && backup.last !== null))) through.push(backup);
  }
  return through;
}

/** The backups that can be restored without `id`, by positions that are all known. */
function restorableWithout(id: string, ordered: StoredBackup[], fulls: StoredBackup[]): Set<string> {
  const restorable = new Set<string>();
  let reached: bigint | null = null;
  for (const backup of ordered) {
    if (backup.id === id || backup.unsure || backup.copyOnly) continue;
    if (backup.type === 'log') {
      if (reached === null || !continues(backup, reached)) continue;
    } else if (backup.type === 'differential' && !fulls.some((full) =>
      full.id !== id && !full.unsure && full.checkpoint !== null && full.checkpoint === backup.base)) {
      continue;
    }
    restorable.add(backup.id);
    if (backup.last !== null) reached = backup.last;
  }
  return restorable;
}

/** The backups of one database in one storage, in the orders they are read in. */
type DatabaseBackups = { orders: StoredBackup[][]; fulls: StoredBackup[] };

function inOrder(backups: StoredBackup[]): DatabaseBackups {
  // After a database was put back to an earlier state its positions repeat, and
  // only the time tells the two runs of the log apart. A time can be wrong too:
  // it is the end of the upload when SQL Server's own is not known. So a backup
  // goes only when neither order needs it.
  const byLog = inLogOrder(backups);
  const byClock = [...backups].sort(byTime);
  return {
    orders: byLog.every((backup, i) => backup === byClock[i]) ? [byLog] : [byLog, byClock],
    fulls: backups.filter((b) => b.type === 'full' && !b.copyOnly),
  };
}

function isNeededIn(id: string, { orders, fulls }: DatabaseBackups): boolean {
  return orders.some((ordered) => {
    const through = restoredThrough(id, ordered, fulls).filter((b) => b.live);
    if (through.length === 0) return false;
    const otherwise = restorableWithout(id, ordered, fulls);
    return through.some((b) => !otherwise.has(b.id));
  });
}

/** Whether a live one of `backups`, all of one database in one storage, cannot be restored without `id`. */
export const isNeededForRestore = (id: string, backups: StoredBackup[]): boolean => isNeededIn(id, inOrder(backups));

const TYPES: Record<string, StoredBackup['type'] | undefined> = { full: 'full', differential: 'differential', log: 'log' };

const metadataText = (...keys: string[]) => sql<string | null>`coalesce(${sql.join(
  keys.map((key) => sql`nullif(${backupSnapshots.metadata}->>${key}, '')`), sql`, `)})`;

type Candidate = {
  id: string; orgId: string; deviceId: string; configId: string | null; storageIdentity: string; metadata: unknown;
};

/** The stored backups of the candidate's database, on its device and in its storage. */
export function storedBackupsQuery(row: Candidate, target: { instance: string; database: string }) {
  return db
    .select({
      id: backupSnapshots.id,
      deviceId: backupSnapshots.deviceId,
      jobId: backupSnapshots.jobId,
      snapshotId: backupSnapshots.snapshotId,
      storageIdentity: backupSnapshots.storageIdentity,
      keyLayout: backupSnapshots.keyLayout,
      integrityStatus: backupSnapshots.integrityStatus,
      expiresAt: backupSnapshots.expiresAt,
      snapshotAt: backupSnapshots.timestamp,
      legalHold: backupSnapshots.legalHold,
      isImmutable: backupSnapshots.isImmutable,
      metadata: backupSnapshots.metadata,
      jobCreatedAt: backupJobs.createdAt,
      attestation: attestationJoinColumns(),
    })
    .from(backupSnapshots)
    .leftJoin(backupJobs, eq(backupSnapshots.jobId, backupJobs.id))
    .leftJoin(backupSnapshotAttestations, eq(backupSnapshotAttestations.snapshotDbId, backupSnapshots.id))
    .where(and(
      eq(backupSnapshots.deviceId, row.deviceId),
      eq(backupSnapshots.orgId, row.orgId),
      or(
        eq(backupSnapshots.storageIdentity, row.storageIdentity),
        // Which storage it is in was never recorded: the same destination counts.
        row.configId === null ? undefined : and(isNull(backupSnapshots.storageIdentity), eq(backupSnapshots.configId, row.configId)),
      ),
      sql`${backupSnapshots.metadata}->>'backupKind' in ('mssql_database', 'mssql_backup')`,
      sql`${metadataText('database', 'databaseName')} = ${target.database}`,
      sql`${metadataText('instance', 'instanceName')} = ${target.instance}`,
    ));
}

function toStoredBackup(
  row: Awaited<ReturnType<typeof storedBackupsQuery>>[number], cutoff: Date, keeperId: string | null,
): StoredBackup[] {
  const metadata = asMetadata(row.metadata);
  const type = TYPES[mssqlBackupTarget(metadata)?.type ?? ''];
  const integrity = evaluateRestoreIntegrity(row, joinedAttestation(row.attestation));
  // It did not match its integrity record, and is never restored again.
  if (!type || (integrity.mode === 'unattested' && integrity.reason === 'attestation_failed')) return [];
  // An older agent reports other things under these names (see withVerifiedMssqlMetadata).
  const verified = parseLsn(metadata.checkpointLsn) !== null;
  const position = (key: string) => {
    const lsn = verified ? parseLsn(metadata[key]) : null;
    return lsn === null ? null : BigInt(lsn);
  };
  return [{
    id: row.id,
    type,
    copyOnly: type === 'full' && metadata.isCopyOnly === true,
    checkpoint: parseBaseLsn(metadata.checkpointLsn),
    base: verified ? parseBaseLsn(metadata.baseCheckpointLsn) : null,
    first: position('firstLsn'),
    last: position('lastLsn'),
    time: { finishedAt: plausibleFinish(metadata.backupFinishDate, row), snapshotAt: row.snapshotAt },
    live: row.expiresAt === null || row.expiresAt >= cutoff || row.id === keeperId,
    unsure: row.storageIdentity === null || restoreGateRefusesSnapshot(integrity),
    protectedItself: row.legalHold === true || row.isImmutable === true,
  }];
}

/**
 * What one cleanup run has read, for the device it is at. A database can have
 * hundreds of expired log backups that are all still needed, and reading it for
 * each of them would read it hundreds of times.
 */
export class ReadMssqlBackups {
  private deviceId: string | null = null;
  private byBackup = new Map<string, { backup: StoredBackup; keeperId: string | null; database: DatabaseBackups }>();

  add(deviceId: string, keeperId: string | null, backups: StoredBackup[], database: DatabaseBackups): void {
    if (this.deviceId !== deviceId) this.byBackup = new Map();
    this.deviceId = deviceId;
    for (const backup of backups) this.byBackup.set(backup.id, { backup, keeperId, database });
  }

  /** One of its database's backups was removed, so what was read of that database no longer holds. */
  forget(id: string): void {
    const database = this.byBackup.get(id)?.database;
    for (const [other, known] of this.byBackup) if (known.database === database) this.byBackup.delete(other);
  }

  /**
   * True when what was read says that this differential or log backup is still
   * needed. Another process can have changed that since: then it stays until
   * the next run. False decides nothing. Full backups and backups with a protection of their own
   * are few, and always get the whole check that counts them by its reason.
   */
  keeps(id: string, keeperId: string | null): boolean {
    const known = this.byBackup.get(id);
    return known !== undefined && known.keeperId === keeperId && known.backup.type !== 'full'
      && !known.backup.protectedItself && isNeededIn(id, known.database);
  }
}

/**
 * Whether retention has to keep this snapshot for another SQL Server backup.
 * False for a snapshot that is not one.
 *
 * Called under the snapshot's row lock. A result that is being applied holds
 * its chain's lock until it commits (`reconcileMssqlBackupChain`), so once this
 * has the lock of its own chain, either the arriving backup is visible here, or its result finds
 * this snapshot gone. (A chain is of one destination.) The lock is only tried: a result that is applied again
 * holds the chain's lock and wants the row this caller has. While a result is
 * being applied the snapshot stays, and the next run decides.
 *
 * That a snapshot may go is always decided on what is read here, under the lock.
 */
export async function mssqlBackupIsNeeded(
  row: Candidate, cutoff: Date, keeperId: string | null, read: ReadMssqlBackups,
): Promise<boolean> {
  const metadata: Metadata = asMetadata(row.metadata);
  const target = isMssql(metadata) ? mssqlBackupTarget(metadata) : null;
  if (!target) return false;
  if (row.configId) {
    const key = mssqlChainLockKey({ ...row, configId: row.configId, ...target });
    const [lock] = await db.execute<{ locked: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked`);
    if (!lock?.locked) return true;
  }
  const rows = await storedBackupsQuery(row, target);
  const backups = rows.flatMap((stored) => toStoredBackup(stored, cutoff, keeperId));
  const database = inOrder(backups);
  read.add(row.deviceId, keeperId, backups, database);
  return isNeededIn(row.id, database);
}
