import './setup';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { backupConfigs, backupJobs, backupSnapshots, devices, organizations, partners, sites } from '../../db/schema';
import { backupChains } from '../../db/schema/applicationBackup';
import { cleanupExpiredSnapshots } from '../../jobs/backupRetention';
import { applyBackupCommandResultToJob } from '../../services/backupResultPersistence';

// SQL Server chains, driven through the real result path. Positions are
// numeric(25,0): these differ only past the precision of a float or an int64.
const lsn = (n: number) => `4611686018427387904${String(n).padStart(6, '0')}`;
const T0 = Date.now() - 24 * 60 * 60 * 1000;
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

type Tenant = { orgId: string; deviceId: string; configId: string; identity: string };
type Backup = {
  type: 'full' | 'differential' | 'log';
  /** When SQL Server finished the backup, in minutes. */
  finished: number;
  /** When the upload was done and the snapshot stamped; defaults to a minute later. */
  uploaded?: number;
  checkpoint?: number;
  base?: number;
  first?: number;
  last?: number;
  /** Extra metadata, or overrides of the above. */
  extra?: Record<string, unknown>;
};

/** What a helper that reads the columns by name reports. */
function report(b: Backup): Record<string, unknown> {
  return {
    firstLsn: lsn(b.first ?? b.finished), lastLsn: lsn(b.last ?? b.finished + 1),
    checkpointLsn: lsn(b.checkpoint ?? b.finished), databaseBackupLsn: lsn(b.base ?? 1),
    backupFinishDate: at(b.finished).toISOString(), ...b.extra,
  };
}

/** What an older helper reports under the same keys: a date, the sort order and the computer name. */
const olderReport = (computer = 'SQLHOST') => ({ firstLsn: '2026-05-06 07:09:10.000', lastLsn: '52', databaseBackupLsn: computer });

let tenant: Tenant;
let sequence = 0;

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  tenant = await withSystemDbAccessContext(async () => {
    const [partner] = await db.insert(partners).values({ name: `P ${unique}`, slug: `p-${unique}`, type: 'msp', plan: 'pro', status: 'active' }).returning({ id: partners.id });
    const [org] = await db.insert(organizations).values({ currencyCode: 'USD', partnerId: partner!.id, name: `O ${unique}`, slug: `o-${unique}`, type: 'customer', status: 'active' }).returning({ id: organizations.id });
    const [site] = await db.insert(sites).values({ orgId: org!.id, name: `S ${unique}` }).returning({ id: sites.id });
    const [device] = await db.insert(devices).values({ orgId: org!.id, siteId: site!.id, agentId: `a-${unique}`, hostname: `h-${unique}`, osType: 'windows', osVersion: '11', architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online' }).returning({ id: devices.id });
    const [config] = await db.insert(backupConfigs).values({ orgId: org!.id, name: `C ${unique}`, type: 'file', provider: 'local', providerConfig: { path: `/tmp/chain-${unique}` } }).returning({ id: backupConfigs.id });
    return { orgId: org!.id, deviceId: device!.id, configId: config!.id, identity: `local::/tmp/chain-${unique}` };
  });
});

async function send(type: Backup['type'], uploaded: number, positions: Record<string, unknown>, replayOf?: { jobId: string; key: string }, beforeCommit?: () => Promise<void>) {
  const jobId = replayOf?.jobId ?? await withSystemDbAccessContext(async () => {
    const [job] = await db.insert(backupJobs).values({
      orgId: tenant.orgId, configId: tenant.configId, deviceId: tenant.deviceId, status: 'running',
      createdAt: new Date(T0 - 60 * 60_000), startedAt: at(0), lastProgressAt: new Date(), storageIdentity: tenant.identity,
    }).returning({ id: backupJobs.id });
    return job!.id;
  });
  const key = replayOf?.key ?? `mssql-${++sequence}-${jobId}`;
  const applied = await withSystemDbAccessContext(async () => {
    const outcome = await applyBackupCommandResultToJob({
    jobId, orgId: tenant.orgId, deviceId: tenant.deviceId, resultStatus: 'completed',
    ...(replayOf ? { source: 'reconcile' as const } : {}),
    result: {
      snapshotId: key, filesBackedUp: 1, backupType: 'database',
      metadata: { backupKind: 'mssql_database', instance: 'MSSQLSERVER', database: 'payroll', backupSubtype: type, ...positions },
      snapshot: { id: key, timestamp: at(uploaded).toISOString(), size: 1, files: [] },
    },
    });
    await beforeCommit?.();
    return outcome;
  });
  expect(applied.applied).toBe(true);
  return { id: applied.snapshotDbId!, jobId, key };
}

const backup = (b: Backup) => send(b.type, b.uploaded ?? b.finished + 1, report(b));
const olderBackup = (type: Backup['type'], uploaded: number, computer?: string) => send(type, uploaded, olderReport(computer));

async function chain() {
  const rows = await withSystemDbAccessContext(() => db.select().from(backupChains).where(eq(backupChains.deviceId, tenant.deviceId)));
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  const metadata = row.chainMetadata as Record<string, unknown>;
  return { row, metadata, state: { active: row.isActive, full: row.fullSnapshotId, health: metadata.health, continuity: metadata.continuity } };
}
const healthy = (full: string) => ({ active: true, full, health: 'active', continuity: 'ok' });
const mismatch = (full: string) => ({ active: false, full, health: 'broken', continuity: 'database_backup_lsn_mismatch' });

describe.runIf(!!process.env.DATABASE_URL)('SQL Server backup chain', () => {
  it('keeps full, differential and log backups that build on each other in one healthy chain', async () => {
    const full = await backup({ type: 'full', finished: 10, checkpoint: 500, base: 100 });
    expect((await chain()).metadata).toMatchObject({ baseCheckpointLsn: lsn(500) });
    await backup({ type: 'differential', finished: 20, base: 500 });
    expect((await chain()).state).toEqual(healthy(full.id));
    await backup({ type: 'log', finished: 30, first: 501, last: 700, base: 500 });
    const { state, metadata } = await chain();
    expect(state).toEqual(healthy(full.id));
    expect(metadata).toMatchObject({
      lastBackupType: 'log', lastFirstLsn: lsn(501), lastLastLsn: lsn(700), lastDatabaseBackupLsn: lsn(500),
      baseCheckpointLsn: lsn(500), lastBackupAt: at(31).toISOString(),
    });
  });

  it('notices a full backup made by another tool, and only a new full repairs the chain', async () => {
    const first = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'differential', finished: 20, base: 501 });
    expect((await chain()).state).toEqual(mismatch(first.id));
    await backup({ type: 'differential', finished: 25, base: 500 });
    expect((await chain()).state).toEqual(mismatch(first.id));
    const second = await backup({ type: 'full', finished: 30, checkpoint: 900, base: 501 });
    expect((await chain()).state).toEqual(healthy(second.id));
    await backup({ type: 'differential', finished: 40, base: 900 });
    expect((await chain()).state).toEqual(healthy(second.id));
  });

  it('does not call a chain broken because the computer was renamed', async () => {
    const full = await olderBackup('full', 10, 'OLDNAME');
    await olderBackup('differential', 20, 'NEWNAME');
    expect((await chain()).state).toEqual(healthy(full.id));
    // A computer name made of digits is not a position either.
    await olderBackup('log', 30, '20260506');
    const { state, metadata } = await chain();
    expect(state).toEqual(healthy(full.id));
    expect(metadata).toMatchObject({ baseCheckpointLsn: null, lastFirstLsn: null, lastLastLsn: null, lastDatabaseBackupLsn: null });
    expect(JSON.stringify(metadata)).not.toMatch(/NAME|"52"/);
  });

  it('compares nothing when either side comes from an older agent', async () => {
    const olderFull = await olderBackup('full', 10);
    await backup({ type: 'differential', finished: 20, base: 500 });
    expect((await chain()).state).toEqual(healthy(olderFull.id));
    const newerFull = await backup({ type: 'full', finished: 30, checkpoint: 900 });
    await olderBackup('differential', 40);
    expect((await chain()).state).toEqual(healthy(newerFull.id));
    await backup({ type: 'log', finished: 50, base: 900 });
    expect((await chain()).state).toEqual(healthy(newerFull.id));
    // An older agent again: the base of the previous full must not stay behind.
    const last = await olderBackup('full', 60);
    await backup({ type: 'differential', finished: 70, base: 1200 });
    expect((await chain()).state).toEqual(healthy(last.id));
  });

  it('never stores or compares a value that is not a whole number', async () => {
    const full = await backup({ type: 'full', finished: 10, checkpoint: 500, extra: { firstLsn: '4.6E+24', lastLsn: 42 } });
    expect((await chain()).metadata).toMatchObject({ fullFirstLsn: null, fullLastLsn: null, baseCheckpointLsn: lsn(500) });
    await backup({ type: 'differential', finished: 20, extra: { databaseBackupLsn: '4,611' } });
    expect((await chain()).state).toEqual(healthy(full.id));
    const next = await backup({ type: 'full', finished: 30, extra: { checkpointLsn: '9'.repeat(26) } });
    await backup({ type: 'differential', finished: 40, base: 1 });
    const { state, metadata } = await chain();
    expect(state).toEqual(healthy(next.id));
    expect(metadata.baseCheckpointLsn).toBeNull();
    const [row] = await withSystemDbAccessContext(() => db.select({ metadata: backupSnapshots.metadata }).from(backupSnapshots).where(eq(backupSnapshots.id, full.id)));
    expect(row!.metadata).not.toHaveProperty('firstLsn');
    expect(row!.metadata).toHaveProperty('checkpointLsn', lsn(500));
  });

  it('heals a chain an earlier version marked broken with the next full, not with a differential', async () => {
    const full = await olderBackup('full', 10);
    const { row } = await chain();
    await withSystemDbAccessContext(() => db.update(backupChains).set({
      isActive: false,
      chainMetadata: { health: 'broken', continuity: 'database_backup_lsn_mismatch', baseDatabaseBackupLsn: 'OLDNAME', lastBackupAt: at(12).toISOString(), lastBackupType: 'differential' },
    }).where(eq(backupChains.id, row.id)));
    await backup({ type: 'differential', finished: 20, base: 500 });
    const broken = await chain();
    expect(broken.state).toEqual(mismatch(full.id));
    expect(broken.metadata).not.toHaveProperty('baseDatabaseBackupLsn');
    const next = await backup({ type: 'full', finished: 30, checkpoint: 900 });
    expect((await chain()).state).toEqual(healthy(next.id));
  });

  it('does not make a copy-only full the base', async () => {
    const full = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'full', finished: 20, checkpoint: 700, base: 500, extra: { isCopyOnly: true } });
    await backup({ type: 'differential', finished: 30, base: 500 });
    expect((await chain()).state).toEqual(healthy(full.id));
  });

  it('keeps the newer full, and its protection from retention, when an earlier one reports late', async () => {
    // The earlier full is stamped after its long upload, so only the time SQL Server finished tells them apart.
    const newer = await backup({ type: 'full', finished: 30, uploaded: 35, checkpoint: 900 });
    const earlier = await backup({ type: 'full', finished: 10, uploaded: 60, checkpoint: 500 });
    const { state, metadata } = await chain();
    expect(state).toEqual(healthy(newer.id));
    expect(metadata).toMatchObject({ baseCheckpointLsn: lsn(900), lastCheckpointLsn: lsn(900), lastBackupAt: at(35).toISOString() });
    await backup({ type: 'differential', finished: 70, base: 900 });
    expect((await chain()).state).toEqual(healthy(newer.id));

    await withSystemDbAccessContext(() => db.update(backupSnapshots).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(backupSnapshots.deviceId, tenant.deviceId)));
    // Something newer and unexpired, so only the chain can hold the full.
    await withSystemDbAccessContext(async () => {
      const [job] = await db.insert(backupJobs).values({ orgId: tenant.orgId, configId: tenant.configId, deviceId: tenant.deviceId, status: 'completed', completedAt: new Date() }).returning({ id: backupJobs.id });
      await db.insert(backupSnapshots).values({ orgId: tenant.orgId, jobId: job!.id, deviceId: tenant.deviceId, configId: tenant.configId, snapshotId: `newest-${job!.id}`, backupType: 'file', storageIdentity: tenant.identity, timestamp: new Date(), expiresAt: new Date(Date.now() + 86_400_000) });
    });
    const swept = await cleanupExpiredSnapshots(tenant.orgId);
    expect(swept.skippedChainBase).toBe(1);
    const left = await withSystemDbAccessContext(() => db.select({ id: backupSnapshots.id }).from(backupSnapshots).where(eq(backupSnapshots.deviceId, tenant.deviceId)));
    expect(left.map((r) => r.id)).toContain(newer.id);
    expect(left.map((r) => r.id)).not.toContain(earlier.id);
  });

  it('orders older agents by snapshot time', async () => {
    const newer = await olderBackup('full', 30);
    await olderBackup('full', 10);
    expect((await chain()).state).toEqual(healthy(newer.id));
  });

  it('leaves the chain alone when a backup from before its full, or before its last backup, arrives late', async () => {
    const full = await backup({ type: 'full', finished: 30, checkpoint: 900 });
    await backup({ type: 'log', finished: 20, base: 500 });
    expect((await chain()).state).toEqual(healthy(full.id));
    await backup({ type: 'log', finished: 50, last: 1000, base: 900 });
    await backup({ type: 'log', finished: 40, last: 950, base: 900 });
    const { state, metadata } = await chain();
    expect(state).toEqual(healthy(full.id));
    expect(metadata).toMatchObject({ lastLastLsn: lsn(1000), lastBackupAt: at(51).toISOString() });
  });

  it('judges the chain again when a full arrives after the differential that builds on it', async () => {
    const first = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'differential', finished: 30, base: 900 });
    expect((await chain()).state).toEqual(mismatch(first.id));
    const second = await backup({ type: 'full', finished: 20, uploaded: 60, checkpoint: 900 });
    const { state, metadata } = await chain();
    expect(state).toEqual(healthy(second.id));
    expect(metadata).toMatchObject({ lastBackupType: 'differential', lastBackupAt: at(31).toISOString() });
    // One that does not build on it stays broken.
    await backup({ type: 'differential', finished: 80, base: 1500 });
    const third = await backup({ type: 'full', finished: 70, uploaded: 90, checkpoint: 1400 });
    expect((await chain()).state).toEqual(mismatch(third.id));
  });

  it('does not heal a broken chain when the result of its full is applied again', async () => {
    const full = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'differential', finished: 20, base: 501 });
    await send('full', 11, report({ type: 'full', finished: 10, checkpoint: 500 }), full);
    const { state, metadata } = await chain();
    expect(state).toEqual(mismatch(full.id));
    expect(metadata.lastBackupType).toBe('differential');
  });

  it('reopens a chain that was closed without being broken, so its full is protected again', async () => {
    const full = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    // What the install boundary does to an active chain.
    const { row } = await chain();
    await withSystemDbAccessContext(() => db.update(backupChains).set({ isActive: false }).where(eq(backupChains.id, row.id)));
    await backup({ type: 'differential', finished: 20, base: 500 });
    expect((await chain()).state).toEqual(healthy(full.id));
  });

  it('applies two results that arrive together as one chain', async () => {
    let applied!: () => void;
    let commit!: () => void;
    const isApplied = new Promise<void>((resolve) => { applied = resolve; });
    const mayCommit = new Promise<void>((resolve) => { commit = resolve; });
    const first = send('full', 35, report({ type: 'full', finished: 30, checkpoint: 900 }), undefined, async () => { applied(); await mayCommit; });
    await isApplied;
    const second = backup({ type: 'full', finished: 10, uploaded: 60, checkpoint: 500 });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    commit();
    const [newer] = await Promise.all([first, second]);
    expect((await chain()).state).toEqual(healthy(newer.id));
  });
});
