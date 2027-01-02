import './setup';

import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { backupJobs, backupSnapshotRetirements, backupSnapshots } from '../../db/schema';
import { backupChains } from '../../db/schema/applicationBackup';
import { backupSnapshotAttestations } from '../../db/schema/backupSnapshotAttestations';
import { cleanupExpiredSnapshots } from '../../jobs/backupRetention';
import { applyBackupCommandResultToJob } from '../../services/backupResultPersistence';
import { controlObjectKey } from '../../services/backupRestoreIntegrity';
import { mssqlBackupIsNeeded, ReadMssqlBackups } from '../../services/mssqlNeededBackups';
import {
  addBackupPolicy, addDestination, addDevice, addSnapshot, DAY, daysLater, namesLeft, seedRetentionTenant, sqlDatabase, SQL_SERVER, type RetentionTenant,
} from './backupRetentionFixtures';
import { getTestDb } from './setup';

// Retention keeps a SQL Server backup while another stored one cannot be
// restored without it. Every case runs the real cleanup job on real rows.
const lsn = (n: number) => `4611686018427387904${String(n).padStart(6, '0')}`;

type Positions = { first?: number; last?: number; checkpoint?: number; base?: number };
type Options = {
  age: number;
  /** Default: kept for 30 days. */
  expired?: boolean;
  database?: string;
  extra?: Record<string, unknown>;
  snapshot?: Partial<typeof backupSnapshots.$inferInsert>;
  tenant?: RetentionTenant;
};

let t: RetentionTenant;
beforeEach(async () => { t = await seedRetentionTenant(); });

const finishedAt = (age: number) => new Date(Date.now() - age * DAY).toISOString();

/** What an agent that reads the positions reports. A full backup ends one after its checkpoint. */
function positions(type: string, p: Positions) {
  const checkpoint = p.checkpoint ?? p.first ?? 1;
  return {
    firstLsn: lsn(p.first ?? checkpoint), lastLsn: lsn(p.last ?? checkpoint + 1), checkpointLsn: lsn(checkpoint),
    ...(type === 'full' ? {} : { baseCheckpointLsn: lsn(p.base ?? 1) }),
  };
}

function add(name: string, type: 'full' | 'differential' | 'log', p: Positions | null, o: Options) {
  return addSnapshot(o.tenant ?? t, name, {
    ageDays: o.age, expired: o.expired ?? o.age > 30, mode: 'mssql',
    metadata: {
      ...sqlDatabase(o.database ?? 'payroll', type),
      // An older agent: other columns of the header under the same names.
      ...(p ? { ...positions(type, p), backupFinishDate: finishedAt(o.age) } : { firstLsn: '2026-05-06', lastLsn: '52' }),
      ...o.extra,
    },
    snapshot: {
      ...(o.expired === undefined ? { expiresAt: new Date(Date.now() + (30 - o.age) * DAY) } : {}),
      ...o.snapshot,
    },
  });
}
const full = (name: string, checkpoint: number, o: Options) => add(name, 'full', { checkpoint }, o);
const differential = (name: string, base: number, at: number, o: Options) => add(name, 'differential', { base, checkpoint: at }, o);
const log = (name: string, first: number, last: number, o: Options) => add(name, 'log', { first, last }, o);

const attest = (row: Awaited<ReturnType<typeof full>>, status: 'pending' | 'mismatch') => getTestDb().insert(backupSnapshotAttestations).values({
  snapshotDbId: row.id, orgId: t.orgId, deviceId: t.deviceId, jobId: row.jobId, providerSnapshotId: row.snapshotId,
  storageIdentity: row.storageIdentity!, keyLayout: 'legacy_flat', manifestKey: controlObjectKey(row.snapshotId, 'manifest'), manifestSha256: 'a'.repeat(64), manifestSize: 1,
  verificationMode: 'server_fetched', acceptedVia: 'agent_result', resultReceivedAt: new Date(), formatVersion: 1, statement: '{}',
  statementSha256: 'b'.repeat(64), status,
});

const addChain = (fullSnapshotId: string, isActive: boolean) => getTestDb().insert(backupChains).values({
  orgId: t.orgId, deviceId: t.deviceId, configId: t.configId, chainType: 'mssql', targetName: 'payroll', targetId: 'MSSQLSERVER',
  isActive, fullSnapshotId, chainMetadata: {},
});

const left = () => namesLeft(t.deviceId);
const cleanup = () => cleanupExpiredSnapshots(t.orgId);

describe.runIf(!!process.env.DATABASE_URL)('retention of the SQL Server backups others are restored on', () => {
  it('keeps a full backup until the last differential on it has expired, and then lets it go', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    await full('F1', 100, { age: 34 });
    await differential('D1', 100, 110, { age: 33 });
    await differential('D2', 100, 120, { age: 29 });
    await full('F2', 200, { age: 27 });
    const result = await cleanup();
    expect(await left()).toEqual(['F2', 'D2', 'F1']);
    expect(result).toMatchObject({ deleted: 1, skippedNeededBackup: 1, skippedChainBase: 0 });
    expect(logged.mock.calls.flat().join('\n')).toContain('1 (needed by another SQL Server backup)');

    await daysLater(t.orgId, 2);
    expect(await cleanup()).toMatchObject({ deleted: 2, skippedNeededBackup: 0 });
    expect(await left()).toEqual(['F2']);
  });

  it('keeps the full backup and every log backup in between for a log backup that has not expired', async () => {
    await full('F1', 100, { age: 34 });
    await log('L1', 95, 110, { age: 33 });
    await log('L2', 110, 120, { age: 32 });
    await log('L3', 120, 130, { age: 29 });
    await full('F2', 129, { age: 27 });
    await log('L4', 130, 140, { age: 26 });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 3 });
    await daysLater(t.orgId, 2);
    // L4 starts from F2, so nothing before F2 is needed any more.
    expect(await cleanup()).toMatchObject({ deleted: 4, skippedNeededBackup: 0 });
    expect(await left()).toEqual(['L4', 'F2']);
  });

  it('keeps a differential instead of the logs before it once those have expired', async () => {
    await full('F1', 100, { age: 35 });
    await log('L1', 95, 110, { age: 34 });
    await differential('D1', 100, 111, { age: 33 });
    await log('L2', 110, 120, { age: 32 });
    await log('L3', 120, 130, { age: 29 });
    await full('F2', 200, { age: 28 });
    expect(await cleanup()).toMatchObject({ deleted: 1, skippedNeededBackup: 3 });
    expect(await left()).toEqual(['F2', 'L3', 'L2', 'D1', 'F1']);
  });

  it('does not keep a differential while the full backup and all logs are there', async () => {
    await full('F1', 100, { age: 35 });
    await log('L1', 95, 110, { age: 34, expired: false });
    await differential('D1', 100, 111, { age: 33 });
    await log('L2', 110, 120, { age: 29 });
    await full('F2', 200, { age: 28 });
    expect(await cleanup()).toMatchObject({ deleted: 1, skippedNeededBackup: 1 });
    expect(await left()).toEqual(['F2', 'L2', 'L1', 'F1']);
  });

  it('holds nothing for a log backup behind a gap', async () => {
    await full('F1', 100, { age: 35 });
    await log('L1', 95, 110, { age: 34 });
    await log('L3', 120, 130, { age: 29 });
    await full('F2', 200, { age: 28 });
    expect(await cleanup()).toMatchObject({ deleted: 2, skippedNeededBackup: 0 });
  });

  it('reads a database once for all the log backups it keeps', async () => {
    await full('F1', 100, { age: 36 });
    for (let i = 0; i < 12; i++) await log(`L${i}`, i === 0 ? 95 : 100 + 10 * i, 110 + 10 * i, { age: 35 - i / 10 });
    await log('LAST', 220, 230, { age: 29 });
    await full('F2', 300, { age: 28 });
    const read = vi.spyOn(ReadMssqlBackups.prototype, 'add');
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 13 });
    expect(read).toHaveBeenCalledTimes(1);
    read.mockRestore();
  });

  it('decides for each database by itself', async () => {
    for (const database of ['payroll', 'stock']) {
      await full(`${database}-F1`, 100, { age: 35, database });
      await differential(`${database}-D1`, 100, 110, { age: 32, expired: database === 'stock', database });
      await full(`${database}-F2`, 200, { age: 28, database });
    }
    expect(await cleanup()).toMatchObject({ deleted: 2, skippedNeededBackup: 1 });
    expect((await left()).sort()).toEqual(['payroll-D1', 'payroll-F1', 'payroll-F2', 'stock-F2']);
  });

  it('holds no copy-only full backup, lets none take over, and holds nothing for one made by another tool', async () => {
    await full('F1', 100, { age: 35 });
    await full('COPY', 110, { age: 34, extra: { isCopyOnly: true } });
    await log('L1', 95, 130, { age: 29 });
    // Its base was made by another tool, and is not stored.
    await differential('FOREIGN', 150, 160, { age: 28 });
    await full('F2', 200, { age: 27 });
    expect(await cleanup()).toMatchObject({ deleted: 1, skippedNeededBackup: 1 });
    expect(await left()).toEqual(['F2', 'FOREIGN', 'L1', 'F1']);
  });

  it('compares only backups in the same storage', async () => {
    const elsewhere = { ...t, configId: await addDestination(t) };
    await full('F1', 100, { age: 35 });
    await full('ELSEWHERE', 115, { age: 34, tenant: elsewhere });
    await log('L1', 95, 130, { age: 29 });
    await full('F2', 200, { age: 28 });
    await full('F3', 200, { age: 28, tenant: elsewhere });
    expect(await cleanup()).toMatchObject({ deleted: 1, skippedNeededBackup: 1 });
    expect(await left()).toEqual(expect.arrayContaining(['F1', 'L1', 'F2', 'F3']));
  });

  it.each(['whose name differs only in case', 'of another instance', 'of another device'])('lets no full backup of a database %s take over', async (which) => {
    const other: Partial<Options> = which.endsWith('case') ? { database: 'PAYROLL' }
      : which.endsWith('instance') ? { extra: { instance: 'SECOND', instanceName: 'SECOND' } }
        : { tenant: { ...t, deviceId: await addDevice(t) } };
    await full('F1', 100, { age: 35 });
    await full('OTHER', 115, { age: 34, expired: false, ...other });
    await log('L1', 95, 130, { age: 29 });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 1 });
  });

  it('keeps what the last restore point of another destination in the same storage needs', async () => {
    const sameStorage = { ...t, configId: await addDestination(t) };
    await full('F1', 100, { age: 50 });
    await differential('D1', 100, 110, { age: 49, tenant: sameStorage, snapshot: { storageIdentity: `local::/tmp/${t.configId}` } });
    await full('OTHER', 100, { age: 40, database: 'stock' });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedLastRestorable: 2, skippedNeededBackup: 1 });
  });

  it('counts a backup that also stays for a reason of its own by that reason', async () => {
    await full('F1', 100, { age: 36 });
    await log('L1', 95, 110, { age: 35 });
    await log('HELD', 110, 120, { age: 34, snapshot: { legalHold: true } });
    await log('L2', 120, 130, { age: 33, expired: false });
    await addChain((await full('F2', 200, { age: 32 })).id, true);
    await differential('D2', 200, 210, { age: 28 });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 2, skippedLegalHold: 1, skippedChainBase: 1 });
  });

  it('counts a backup whose storage was never recorded with those of its destination', async () => {
    await full('F1', 100, { age: 35 });
    await differential('D1', 100, 110, { age: 29, snapshot: { storageIdentity: null } });
    await full('F2', 200, { age: 28 });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 1 });
  });

  it('holds the newest full backup before a differential of an older agent, and only while that is stored', async () => {
    await add('F0', 'full', null, { age: 41 });
    await add('F1', 'full', null, { age: 35 });
    await add('D1', 'differential', null, { age: 29 });
    await add('F2', 'full', null, { age: 28 });
    expect(await cleanup()).toMatchObject({ deleted: 1, skippedNeededBackup: 1 });
    expect(await left()).toEqual(['F2', 'D1', 'F1']);
    await getTestDb().delete(backupSnapshots).where(sql`snapshot_id like 'D1--%'`);
    expect(await cleanup()).toMatchObject({ deleted: 1, skippedNeededBackup: 0 });
    expect(await left()).toEqual(['F2']);
  });

  it('holds the full backup of an older agent for a differential that names a base', async () => {
    await add('F1', 'full', null, { age: 35 });
    await differential('D1', 100, 110, { age: 29 });
    await full('F2', 200, { age: 28 });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 1 });
  });

  it('holds the logs of an older agent only for a later log that has its positions', async () => {
    await add('F1', 'full', null, { age: 40 });
    await add('L1', 'log', null, { age: 39 });
    await add('F2', 'full', null, { age: 35 });
    await add('L2', 'log', null, { age: 34 });
    await add('L3', 'log', null, { age: 1 });
    await log('L4', 100, 110, { age: 0.5 });
    expect(await cleanup()).toMatchObject({ deleted: 2, skippedNeededBackup: 2 });
    expect(await left()).toEqual(['L4', 'L3', 'L2', 'F2']);
    await getTestDb().delete(backupSnapshots).where(sql`snapshot_id like 'L4--%'`);
    expect(await cleanup()).toMatchObject({ deleted: 2, skippedNeededBackup: 0 });
  });

  it('keeps the newest full backup by its chain, and what the last restore point needs', async () => {
    const f1 = await full('F1', 100, { age: 50 });
    await getTestDb().insert(backupChains).values({
      orgId: t.orgId, deviceId: t.deviceId, configId: t.configId, chainType: 'mssql', targetName: 'payroll', targetId: 'MSSQLSERVER',
      isActive: true, fullSnapshotId: f1.id, chainMetadata: {},
    });
    expect(await cleanup()).toMatchObject({ skippedLastRestorable: 1 });
    await differential('D1', 100, 110, { age: 49 });
    await differential('D2', 100, 120, { age: 48 });
    // D2 is the last restore point. F1 stays for the chain, which counts it.
    expect(await cleanup()).toMatchObject({ deleted: 1, skippedLastRestorable: 1, skippedChainBase: 1, skippedNeededBackup: 0 });
    // Without the chain F1 stays as long as D2 is the last restore point.
    await getTestDb().update(backupChains).set({ isActive: false });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedLastRestorable: 1, skippedChainBase: 0, skippedNeededBackup: 1 });
    expect(await left()).toEqual(['D2', 'F1']);
  });

  it('counts a hold or immutability first, and does not outlast them', async () => {
    await full('HELD', 100, { age: 36, snapshot: { legalHold: true } });
    await differential('D1', 100, 110, { age: 29 });
    await full('LOCKED', 120, { age: 35, snapshot: { isImmutable: true, immutableUntil: new Date(Date.now() + DAY / 2) } });
    await differential('D2', 120, 130, { age: 29 });
    await full('F2', 200, { age: 28 });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedLegalHold: 1, skippedImmutable: 1, skippedNeededBackup: 0 });
    await getTestDb().update(backupSnapshots).set({ legalHold: false });
    await getTestDb().update(backupSnapshots).set({ immutableUntil: new Date(Date.now() - 1000) }).where(eq(backupSnapshots.isImmutable, true));
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedLegalHold: 0, skippedImmutable: 0, skippedNeededBackup: 2 });
  });

  it('keeps what a backup needs that stays for its own legal hold or immutability, and no longer', async () => {
    await full('F1', 100, { age: 50 });
    await log('L1', 95, 110, { age: 49 });
    await log('HELD', 110, 120, { age: 48, snapshot: { legalHold: true } });
    await full('F2', 200, { age: 45 });
    await differential('LOCKED', 200, 210, { age: 44, snapshot: { isImmutable: true, immutableUntil: new Date(Date.now() + DAY / 2) } });
    await full('F3', 300, { age: 5 });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedLegalHold: 1, skippedImmutable: 1, skippedNeededBackup: 3 });
    // An immutability that has ended protects nothing any more.
    await getTestDb().update(backupSnapshots).set({ immutableUntil: new Date(Date.now() - 1000) }).where(eq(backupSnapshots.isImmutable, true));
    expect(await cleanup()).toMatchObject({ deleted: 2, skippedLegalHold: 1, skippedNeededBackup: 2 });
    await getTestDb().update(backupSnapshots).set({ legalHold: false });
    expect(await cleanup()).toMatchObject({ deleted: 3, skippedNeededBackup: 0 });
    expect(await left()).toEqual(['F3']);
  });

  it('is not released by a full backup whose integrity check is still running', async () => {
    await full('F1', 100, { age: 35 });
    await attest(await full('F2', 115, { age: 33, expired: false }), 'pending');
    await log('L1', 95, 130, { age: 29 });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 1 });
  });

  it('is not released by a full backup of which nobody recorded the storage', async () => {
    await full('F1', 100, { age: 35 });
    await full('F2', 115, { age: 33, expired: false, snapshot: { storageIdentity: null } });
    await log('L1', 95, 130, { age: 29 });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 1 });
  });

  it('is released when a log backup in between did not match its integrity record', async () => {
    await full('F1', 100, { age: 35 });
    await attest(await log('L1', 95, 110, { age: 34, expired: false }), 'mismatch');
    await log('L2', 110, 120, { age: 29 });
    expect(await cleanup()).toMatchObject({ deleted: 1, skippedNeededBackup: 0 });
  });

  it('is not released by a full backup that did not match its integrity record', async () => {
    await full('F1', 100, { age: 35 });
    const f2 = await full('F2', 115, { age: 33, expired: false });
    await attest(f2, 'mismatch');
    await log('L1', 95, 130, { age: 29 });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 1 });
  });

  it('keeps them against the version count too', async () => {
    const { linkId } = await addBackupPolicy(t, { selections: SQL_SERVER, retention: { maxVersions: 3 } });
    await full('F1', 100, { age: 5 });
    await differential('D1', 100, 110, { age: 4 });
    await differential('D2', 100, 120, { age: 3 });
    await full('F2', 200, { age: 2 });
    await getTestDb().update(backupJobs).set({ featureLinkId: linkId });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 1 });
    expect(await left()).toEqual(['F2', 'D2', 'D1', 'F1']);
  });

  it('gives an expired backup that others need no place in the version count', async () => {
    const { linkId } = await addBackupPolicy(t, { selections: SQL_SERVER, retention: { maxVersions: 4 } });
    // Kept longer than the others, of any kind: one count for the device and destination.
    await full('MONTHLY', 10, { age: 60, expired: false });
    await addSnapshot(t, 'FILES', { ageDays: 50, expired: false });
    await full('F1', 100, { age: 34 });
    await log('L1', 95, 110, { age: 33 });
    await log('L2', 110, 120, { age: 29 });
    await full('F2', 200, { age: 27 });
    await getTestDb().update(backupJobs).set({ featureLinkId: linkId });
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 2 });
    expect(await left()).toEqual(['F2', 'L2', 'L1', 'F1', 'FILES', 'MONTHLY']);
  });

  it('keeps a differential instead of the logs before it against the version count too', async () => {
    const { linkId } = await addBackupPolicy(t, { selections: SQL_SERVER, retention: { maxVersions: 2 } });
    await full('F1', 100, { age: 9 });
    await log('L1', 95, 110, { age: 8 });
    await log('L2', 110, 120, { age: 7 });
    await differential('D1', 100, 121, { age: 6 });
    await log('L3', 120, 130, { age: 5 });
    await log('L4', 130, 140, { age: 4 });
    await log('L5', 140, 150, { age: 3 });
    await getTestDb().update(backupJobs).set({ featureLinkId: linkId });
    // F1 is counted as the newest complete backup of the database.
    expect(await cleanup()).toMatchObject({ prunedByMaxVersions: 2, skippedNeededBackup: 2, skippedNewestComplete: 1 });
    expect(await left()).toEqual(['L5', 'L4', 'L3', 'D1', 'F1']);
    expect(await cleanup()).toMatchObject({ deleted: 0, skippedNeededBackup: 2, skippedNewestComplete: 1 });
  });

  it('lets the version count remove a whole sequence that nothing needs in one run', async () => {
    const { linkId } = await addBackupPolicy(t, { selections: SQL_SERVER, retention: { maxVersions: 3 } });
    await full('F1', 100, { age: 9 });
    for (let i = 1; i <= 5; i++) await log(`L${i}`, i === 1 ? 95 : 100 + 10 * i, 110 + 10 * i, { age: 9 - i });
    await full('F2', 165, { age: 3 });
    await log('L6', 160, 170, { age: 2 });
    await log('L7', 170, 180, { age: 1 });
    await getTestDb().update(backupJobs).set({ featureLinkId: linkId });
    expect(await cleanup()).toMatchObject({ prunedByMaxVersions: 6, skippedNeededBackup: 0 });
    expect(await left()).toEqual(['L7', 'L6', 'F2']);
  });
});

describe.runIf(!!process.env.DATABASE_URL)('a differential that arrives while cleanup decides about its full backup', () => {
  async function arrive(beforeCommit?: () => Promise<void>, configId = t.configId) {
    const key = `D1--${randomUUID()}`;
    const [job] = await getTestDb().insert(backupJobs).values({
      orgId: t.orgId, configId, deviceId: t.deviceId, status: 'running', startedAt: new Date(), lastProgressAt: new Date(),
      storageIdentity: `local::/tmp/${t.configId}`,
    }).returning();
    await withSystemDbAccessContext(async () => {
      const outcome = await applyBackupCommandResultToJob({
        jobId: job!.id, orgId: t.orgId, deviceId: t.deviceId, resultStatus: 'completed',
        result: {
          snapshotId: key, filesBackedUp: 1, backupType: 'database',
          metadata: { ...sqlDatabase('payroll', 'differential'), ...positions('differential', { base: 100, checkpoint: 110 }), backupFinishDate: new Date().toISOString() },
          snapshot: { id: key, timestamp: new Date().toISOString(), size: 1, files: [] },
        },
      });
      expect(outcome.applied).toBe(true);
      await beforeCommit?.();
    });
  }

  const chain = async () => (await getTestDb().select().from(backupChains))[0]!;

  it('keeps the full backup when the differential comes first', async () => {
    // The chain goes on from F2 and has released F1; the differential on F1 is late.
    await full('F1', 100, { age: 35 });
    const f2 = await full('F2', 200, { age: 1 });
    await addChain(f2.id, true);
    // On another connection, the result is applied and not yet committed.
    await arrive(async () => {
      expect(await runOutsideDbContext(cleanup)).toMatchObject({ deleted: 0, skippedNeededBackup: 1 });
    });
    expect(await cleanup()).toMatchObject({ deleted: 0 });
    expect(await left()).toEqual(['D1', 'F2', 'F1']);
  });

  it('keeps it too when the differential comes through another destination in the same storage', async () => {
    await full('F1', 100, { age: 35 });
    const f2 = await full('F2', 200, { age: 1 });
    await addChain(f2.id, true);
    await arrive(async () => {
      expect(await runOutsideDbContext(cleanup)).toMatchObject({ deleted: 0, skippedNeededBackup: 1 });
    }, await addDestination(t));
    expect(await left()).toEqual(['D1', 'F2', 'F1']);
  });

  it('does not let two cleanups each rely on the backup the other one removes', async () => {
    // L2 can be restored through L1 or D1.
    const sameStorage = { ...t, configId: await addDestination(t) };
    const storageIdentity = `local::/tmp/${t.configId}`;
    await full('F1', 100, { age: 35 });
    const l1 = await log('L1', 95, 110, { age: 34 });
    const d1 = await differential('D1', 100, 111, { age: 33, tenant: sameStorage, snapshot: { storageIdentity } });
    await log('L2', 110, 120, { age: 20 });
    const isNeeded = (row: typeof l1) => withSystemDbAccessContext(() =>
      mssqlBackupIsNeeded({ ...row, storageIdentity }, new Date(), new ReadMssqlBackups(new Set())));
    expect([await isNeeded(l1), await isNeeded(d1)]).toEqual([false, false]);
    await withSystemDbAccessContext(async () => {
      expect(await mssqlBackupIsNeeded({ ...l1, storageIdentity }, new Date(), new ReadMssqlBackups(new Set()))).toBe(false);
      expect(await runOutsideDbContext(() => isNeeded(d1))).toBe(true);
    });
  });

  it('shows the differential that its full backup is gone when cleanup comes first', async () => {
    // A chain that holds nothing, and still points at F1.
    const f1 = await full('F1', 100, { age: 35 });
    await full('KEEPER', 500, { age: 1, database: 'other' });
    await addChain(f1.id, false);
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let ready!: () => void;
    const blocking = new Promise<void>((resolve) => { ready = resolve; });
    // Holds the cleanup after its decision and before its commit: the same
    // retirement is being written on another connection, and is taken back.
    const blocker = getTestDb().transaction(async (tx) => {
      await tx.insert(backupSnapshotRetirements).values({
        orgId: t.orgId, configId: t.configId, deviceId: t.deviceId, snapshotId: f1.snapshotId, storageIdentity: f1.storageIdentity!, backupType: 'database', reason: 'manual',
      });
      ready();
      await released;
      tx.rollback();
    }).catch(() => undefined);
    await blocking;
    const waiting = (what: string) => vi.waitFor(async () => {
      const rows = await getTestDb().execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike ${`%${what}%`} and pid <> pg_backend_pid()`);
      expect(rows.length).toBeGreaterThan(0);
    }, { timeout: 10_000, interval: 50 });

    const cleaning = cleanup();
    await waiting('backup_snapshot_retirements');
    const arriving = arrive();
    await waiting('pg_advisory_xact_lock');
    release();
    await blocker;
    expect(await cleaning).toMatchObject({ deleted: 1 });
    await arriving;
    expect(await left()).toEqual(['D1', 'KEEPER']);
    const { fullSnapshotId, chainMetadata } = await chain();
    expect({ fullSnapshotId, chainMetadata }).toMatchObject({
      fullSnapshotId: null, chainMetadata: { health: 'broken', continuity: 'missing_full_backup' },
    });
  });
});
