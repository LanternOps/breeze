import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db';
import { backupJobs, backupSnapshots } from '../db/schema';
import { backupSnapshotAttestations } from '../db/schema/backupSnapshotAttestations';
import { attestationJoinColumns, evaluateRestoreIntegrity, joinedAttestation } from './backupRestoreIntegrity';
import { restoreGateRefusesSnapshot } from './backupRestoreGate';
import {
  asMetadata, isMssql, isOlder, mssqlBackupTarget, mssqlDatabaseLockKey, newestOf, parseBaseLsn, parseLsn, plausibleFinish,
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
 * An expired backup that stays for its own legal hold or immutability has not
 * expired in this sense: what is protected must also be restorable. One that
 * the version count is about to remove has.
 *
 * After a database was put back to an earlier state its positions repeat, and
 * a backup taken before that may not lead to one taken after it, although the
 * positions fit. Agents do not report which it is. So where that shows (see
 * `addNeeded`), nothing takes over that is not known to lead there.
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
  /** What it needs is kept: it has not expired, or stays for a reason of its own. */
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
const byPosition = (a: StoredBackup, b: StoredBackup) =>
  a.last === b.last || a.last === null || b.last === null ? 0 : a.last < b.last ? -1 : 1;
const hasPositions = (b: StoredBackup) => b.first !== null && b.last !== null;

/** In the order of the log. A backup without positions (an older agent) goes where its time puts it. */
function inLogOrder(backups: StoredBackup[]): StoredBackup[] {
  const ordered = backups.filter((b) => b.last !== null).sort((a, b) => byPosition(a, b) || byTime(a, b));
  const others = backups.filter((b) => b.last === null).sort(byTime);
  if (others.length === 0) return ordered;
  // Before the first one that is later, wherever its position has put that.
  const result: StoredBackup[] = [];
  for (const backup of ordered) {
    while (others.length > 0 && timeOf(others[0]!) < timeOf(backup)) result.push(others.shift()!);
    result.push(backup);
  }
  return [...result, ...others];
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
 * What a stored backup is restored after. On a sure route (all positions known,
 * all backups known to be usable) that is the last backup that every way to it
 * goes through, if there is one. Otherwise it is all that may be the way.
 */
type Route = { sure: boolean; after: StoredBackup[]; /** Of a sure route. */ length: number };

/** Adds what the live ones of `ordered` need, read as taken in this order. */
function addNeeded(needed: Set<string>, ordered: StoredBackup[], fulls: StoredBackup[], isOrderInTime: boolean): void {
  const routes = new Map<StoredBackup, Route>(fulls.map((full) => [full, { sure: true, after: [], length: 1 }]));
  const index = new Map(ordered.map((backup, i) => [backup, i]));
  const byEnd = ordered.filter((b) => b.last !== null && !b.copyOnly).sort(byPosition);

  // A backup that ends before the one taken before it did was taken after the
  // database was put back to an earlier state. So was a log backup that begins
  // before the last one ended. No older backup that ends behind `backTo[i]` is
  // known to lead to backup `i` or a later one.
  const backTo = ordered.map((backup) => backup.last);
  let end: bigint | null = null;
  let logEnd: bigint | null = null;
  let since: number | null = null;
  ordered.forEach(({ type, first, last }, i) => {
    if (last === null) return;
    if (type === 'log') {
      if (first !== null && logEnd !== null && first < logEnd) backTo[since ?? i] = first;
      logEnd = last;
      since = null;
    } else if (end !== null && last < end) {
      since ??= i;
    }
    end = last;
  });

  /** The backups before `log` after which it can be applied, by its positions; the latest first. */
  const leadingTo = (log: StoredBackup, i: number): StoredBackup[] => {
    if (!hasPositions(log)) return [];
    let next = 0;
    for (let until = byEnd.length; next < until;) {
      const middle = (next + until) >> 1;
      if (byEnd[middle]!.last! < log.first!) next = middle + 1;
      else until = middle;
    }
    const found: StoredBackup[] = [];
    for (; next < byEnd.length && byEnd[next]!.last! <= log.last!; next++) {
      if (index.get(byEnd[next]!)! < i && routes.has(byEnd[next]!)) found.push(byEnd[next]!);
    }
    return found.sort((a, b) => index.get(b)! - index.get(a)!);
  };
  /** Those of `found`, the latest first, of which nothing says that the database was put back in between. */
  const withoutReturn = (found: StoredBackup[], i: number): StoredBackup[] => {
    let lowest: bigint | null = null;
    return found.filter((backup) => {
      for (; i > index.get(backup)!; i--) {
        const to = backTo[i]!;
        if (to !== null && (lowest === null || to < lowest)) lowest = to;
      }
      return lowest === null || lowest >= backup.last!;
    });
  };
  /** The last backup on the way to both. */
  const shared = (a: StoredBackup | undefined, b: StoredBackup | undefined): StoredBackup | undefined => {
    const length = (backup: StoredBackup | undefined) => (backup ? routes.get(backup)!.length : 0);
    while (a !== b) {
      if (length(a) >= length(b)) a = routes.get(a!)!.after[0];
      else b = routes.get(b!)!.after[0];
    }
    return a;
  };
  const setSure = (backup: StoredBackup, ways: StoredBackup[]) => {
    const last = ways.reduce<StoredBackup | undefined>(shared, ways[0]);
    routes.set(backup, { sure: true, after: last ? [last] : [], length: last ? routes.get(last)!.length + 1 : 1 });
  };

  // What the next log backup goes on from where the positions do not tell, and
  // where that ends. Several, while the last one may turn out to be of no use.
  let before: StoredBackup[] = [];
  let reached: bigint | null = null;
  ordered.forEach((backup, i) => {
    if (backup.copyOnly) return;
    if (backup.type === 'log') {
      const found = leadingTo(backup, i);
      const ways = isOrderInTime ? withoutReturn(found, i) : found;
      const sure = backup.unsure ? [] : ways.filter((way) => !way.unsure && routes.get(way)!.sure);
      const follows = reached === null || !hasPositions(backup) || continues(backup, reached) ? before : [];
      if (sure.length > 0) {
        setSure(backup, sure);
      } else {
        const after = follows.length > 0 && ways.length === found.length ? follows : [...new Set([...found, ...follows])];
        if (after.length === 0) return;
        routes.set(backup, { sure: false, after, length: 0 });
      }
      before = [backup];
    } else {
      const base = backup.type === 'differential' ? baseOf(backup, fulls) : undefined;
      if (backup.type === 'differential') {
        if (!base) return;
        const named = backup.unsure || backup.base === null ? [] : fulls.filter((f) => !f.unsure && f.checkpoint === backup.base);
        if (named.length > 0) setSure(backup, named);
        else routes.set(backup, { sure: false, after: [base], length: 0 });
        // Whether the logs before it can go would be a guess, so it does not
        // take over from them: the next log may go on from either.
        if (backup.last === null) {
          before = [...before, backup];
          return;
        }
      }
      before = backup.unsure || base?.unsure ? [...before, backup] : [backup];
    }
    reached = backup.last;
  });

  const held = new Set<StoredBackup>();
  // Nothing tells what a log backup without positions continues.
  const open = ordered.filter((backup) => backup.live && (backup.type !== 'log' || hasPositions(backup)));
  while (open.length > 0) {
    for (const backup of routes.get(open.pop()!)?.after ?? []) {
      if (held.has(backup)) continue;
      held.add(backup);
      open.push(backup);
    }
  }
  for (const { id } of held) needed.add(id);
}

/** The ids of the backups without which a live one of `backups`, all of one database in one storage, cannot be restored. */
export function neededBackups(backups: StoredBackup[]): Set<string> {
  const needed = new Set<string>();
  const fulls = backups.filter((b) => b.type === 'full' && !b.copyOnly);
  // A time can be wrong too: it is the end of the upload when SQL Server's own
  // is not known. So a backup goes only when neither order needs it.
  const byClock = [...backups].sort((a, b) => byTime(a, b) || byPosition(a, b));
  const byLog = inLogOrder(backups);
  addNeeded(needed, byClock, fulls, true);
  if (byLog.some((backup, i) => backup !== byClock[i])) addNeeded(needed, byLog, fulls, false);
  return needed;
}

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
      immutableUntil: backupSnapshots.immutableUntil,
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
  row: Awaited<ReturnType<typeof storedBackupsQuery>>[number], cutoff: Date, { keepers, leaving }: Pick<ReadMssqlBackups, 'keepers' | 'leaving'>,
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
  const protectedItself = row.legalHold === true || (row.isImmutable === true && row.immutableUntil !== null && row.immutableUntil > cutoff);
  const hasExpired = leaving.has(row.id) || (row.expiresAt !== null && row.expiresAt < cutoff);
  return [{
    id: row.id,
    type,
    copyOnly: type === 'full' && metadata.isCopyOnly === true,
    checkpoint: parseBaseLsn(metadata.checkpointLsn),
    base: verified ? parseBaseLsn(metadata.baseCheckpointLsn) : null,
    first: position('firstLsn'),
    last: position('lastLsn'),
    time: { finishedAt: plausibleFinish(metadata.backupFinishDate, row), snapshotAt: row.snapshotAt },
    live: !hasExpired || protectedItself || keepers.has(row.id),
    unsure: row.storageIdentity === null || restoreGateRefusesSnapshot(integrity),
    protectedItself,
  }];
}

/**
 * What one pass of a cleanup run goes by, and what it has read for the device
 * it is at. A database can have hundreds of expired log backups that are all
 * still needed, and reading it for each of them would read it hundreds of times.
 *
 * That the pass removes a backup is not told to it: it removes only what no
 * other backup needs. Where the way to one is a guess that can still release
 * another, which then goes in the next run.
 */
export class ReadMssqlBackups {
  private deviceId: string | null = null;
  private held = new Set<string>();

  /**
   * `keepers`: the kept restore point of each device and configuration. What
   * they need is kept, across destinations: two can be the same storage.
   * `leaving`: backups that this pass removes although they have not expired.
   * They need nothing.
   */
  constructor(readonly keepers: ReadonlySet<string>, readonly leaving: ReadonlySet<string> = new Set()) {}

  add(deviceId: string, backups: StoredBackup[], needed: ReadonlySet<string>): void {
    if (this.deviceId !== deviceId) this.held = new Set();
    this.deviceId = deviceId;
    for (const { id, type, protectedItself } of backups) {
      // Full backups and backups with a protection of their own are few, and
      // always get the whole check that counts them by its reason.
      if (needed.has(id) && type !== 'full' && !protectedItself) this.held.add(id);
      else this.held.delete(id);
    }
  }

  /**
   * True when what was read says that this differential or log backup is still
   * needed. Another process can have changed that since: then it stays until
   * the next run. False decides nothing.
   */
  keeps(id: string): boolean {
    return this.held.has(id);
  }
}

/**
 * Whether retention has to keep this snapshot for another SQL Server backup.
 * False for a snapshot that is not one.
 *
 * Called under the snapshot's row lock. A result that is being applied holds
 * the lock of its database until it commits (`reconcileMssqlBackupChain`), so
 * once this has that lock, either the arriving backup is visible here, or its
 * result finds this snapshot gone. Two cleanups of one database cannot each
 * leave the other's backup as the way back either. The lock is only tried: a
 * result that is applied again holds it and wants the row this caller has.
 * While another has it the snapshot stays, and the next run decides.
 *
 * That a snapshot may go is always decided on what is read here, under the lock.
 */
export async function mssqlBackupIsNeeded(
  row: Candidate, cutoff: Date, read: ReadMssqlBackups,
): Promise<boolean> {
  const metadata: Metadata = asMetadata(row.metadata);
  const target = isMssql(metadata) ? mssqlBackupTarget(metadata) : null;
  if (!target) return false;
  const key = mssqlDatabaseLockKey({ ...row, ...target });
  const [lock] = await db.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked`);
  if (!lock?.locked) return true;
  const rows = await storedBackupsQuery(row, target);
  const backups = rows.flatMap((stored) => toStoredBackup(stored, cutoff, read));
  const needed = neededBackups(backups);
  read.add(row.deviceId, backups, needed);
  return needed.has(row.id);
}
