import './setup';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { backupConfigs, backupJobs, backupSnapshots, devices, organizations, partners, sites } from '../../db/schema';
import { backupChains } from '../../db/schema/applicationBackup';
import { cleanupExpiredSnapshots } from '../../jobs/backupRetention';
import { applyBackupCommandResultToJob } from '../../services/backupResultPersistence';
import { reconcileMssqlBackupChain as reconcileOnV0133 } from './mssqlChainServerV0133.fixture';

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
  /** When the job was created; defaults to an hour before the first backup. */
  created?: number;
  /** Extra metadata, or overrides of the above. */
  extra?: Record<string, unknown>;
};

/** What a helper that reads the columns by name reports. */
function report(b: Backup): Record<string, unknown> {
  return {
    firstLsn: lsn(b.first ?? b.finished), lastLsn: lsn(b.last ?? b.finished + 1),
    checkpointLsn: lsn(b.checkpoint ?? b.finished),
    ...(b.type === 'full' ? {} : { baseCheckpointLsn: lsn(b.base ?? 1) }),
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

async function send(type: Backup['type'], uploaded: number, positions: Record<string, unknown>, replayOf?: { jobId: string; key: string }, options: { beforeCommit?: () => Promise<void>; created?: number } = {}) {
  const jobId = replayOf?.jobId ?? await withSystemDbAccessContext(async () => {
    const [job] = await db.insert(backupJobs).values({
      orgId: tenant.orgId, configId: tenant.configId, deviceId: tenant.deviceId, status: 'running',
      createdAt: at(options.created ?? -60), startedAt: at(0), lastProgressAt: new Date(), storageIdentity: tenant.identity,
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
    await options.beforeCommit?.();
    return outcome;
  });
  expect(applied.applied).toBe(true);
  return { id: applied.snapshotDbId!, jobId, key };
}

const backup = (b: Backup) => send(b.type, b.uploaded ?? b.finished + 1, report(b), undefined, { created: b.created });
const olderBackup = (type: Backup['type'], uploaded: number, computer?: string) => send(type, uploaded, olderReport(computer));

async function chain() {
  const rows = await withSystemDbAccessContext(() => db.select().from(backupChains).where(eq(backupChains.deviceId, tenant.deviceId)));
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  const metadata = row.chainMetadata as Record<string, unknown>;
  return { row, metadata, state: { active: row.isActive, full: row.fullSnapshotId, health: metadata.health, continuity: metadata.continuity } };
}
const healthy = (full: string) => ({ active: true, full, health: 'active', continuity: 'ok' });
const mismatch = (full: string) => ({ active: true, full, health: 'broken', continuity: 'database_backup_lsn_mismatch' });

const ids = (...snapshots: { id: string }[]) => snapshots.map((s) => s.id).sort();

/** Runs the real cleanup with every SQL Server snapshot expired. Returns those that are left. */
async function keptByRetention(): Promise<string[]> {
  await withSystemDbAccessContext(async () => {
    await db.update(backupSnapshots).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(backupSnapshots.deviceId, tenant.deviceId));
    // Something newer and unexpired, so only a chain can hold a snapshot.
    const [job] = await db.insert(backupJobs).values({ orgId: tenant.orgId, configId: tenant.configId, deviceId: tenant.deviceId, status: 'completed', completedAt: new Date() }).returning({ id: backupJobs.id });
    await db.insert(backupSnapshots).values({ orgId: tenant.orgId, jobId: job!.id, deviceId: tenant.deviceId, configId: tenant.configId, snapshotId: `newest-${job!.id}`, backupType: 'file', storageIdentity: tenant.identity, timestamp: new Date(), expiresAt: new Date(Date.now() + 86_400_000) });
  });
  await cleanupExpiredSnapshots(tenant.orgId);
  const left = await withSystemDbAccessContext(() => db.select({ id: backupSnapshots.id }).from(backupSnapshots).where(eq(backupSnapshots.backupType, 'database')));
  return left.map((row) => row.id).sort();
}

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
    await backup({ type: 'differential', finished: 20, extra: { baseCheckpointLsn: '4,611' } });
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

    expect(await keptByRetention()).toEqual(ids(newer, earlier));
    // Both until the next full takes their place.
    const next = await backup({ type: 'full', finished: 80, checkpoint: 1400 });
    expect(await keptByRetention()).toEqual(ids(next));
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
    expect(metadata).toMatchObject({
      lastBackupType: 'differential', lastBackupAt: at(31).toISOString(),
      fullBackupAt: at(60).toISOString(), fullBackupFinishedAt: at(20).toISOString(),
    });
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

  it('does not heal a broken chain when an earlier full arrives late', async () => {
    const full = await backup({ type: 'full', finished: 30, checkpoint: 900 });
    await backup({ type: 'differential', finished: 40, base: 501 });
    await backup({ type: 'differential', finished: 50, base: 900 });
    expect((await chain()).state).toEqual(mismatch(full.id));
    await backup({ type: 'full', finished: 10, uploaded: 60, checkpoint: 500 });
    expect((await chain()).state).toEqual(mismatch(full.id));
  });

  it('reopens a chain that was closed without being broken, so its full is protected again', async () => {
    const full = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    // What the install boundary does to an active chain.
    const { row } = await chain();
    await withSystemDbAccessContext(() => db.update(backupChains).set({ isActive: false }).where(eq(backupChains.id, row.id)));
    await backup({ type: 'differential', finished: 20, base: 500 });
    expect((await chain()).state).toEqual(healthy(full.id));
  });

  // ── What retention keeps ──────────────────────────────────────────────────

  it('keeps the only stored full when the upload of the next one was lost', async () => {
    const first = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    // A second full succeeded in SQL Server (900) and never reached the server.
    await backup({ type: 'differential', finished: 30, base: 900 });
    expect((await chain()).state).toEqual(mismatch(first.id));
    expect(await keptByRetention()).toEqual(ids(first));
  });

  it("keeps the full when another tool made one, until our next full", async () => {
    const first = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'log', finished: 20, base: 501 });
    await backup({ type: 'differential', finished: 30, base: 501 });
    expect(await keptByRetention()).toEqual(ids(first));
    const next = await backup({ type: 'full', finished: 40, checkpoint: 900 });
    expect(await keptByRetention()).toEqual(ids(next));
  });

  it('keeps a full that arrives after a differential that names another one', async () => {
    await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'differential', finished: 30, base: 1300 });
    const second = await backup({ type: 'full', finished: 20, uploaded: 60, checkpoint: 900 });
    expect((await chain()).state).toEqual(mismatch(second.id));
    expect(await keptByRetention()).toEqual(ids(second));
  });

  it('releases the previous full once the next one has taken its place', async () => {
    const first = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'differential', finished: 20, base: 500 });
    expect(await keptByRetention()).toEqual(ids(first));
    const second = await backup({ type: 'full', finished: 30, checkpoint: 900 });
    expect((await chain()).state).toEqual(healthy(second.id));
    expect(await keptByRetention()).toEqual(ids(second));
  });

  it('stays with the full the last differential names when a later full arrives after it', async () => {
    const named = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'differential', finished: 30, base: 500 });
    const other = await backup({ type: 'full', finished: 20, uploaded: 60, checkpoint: 400 });
    expect((await chain()).state).toEqual(healthy(named.id));
    expect(await keptByRetention()).toEqual(ids(named, other));
    const next = await backup({ type: 'full', finished: 70, checkpoint: 900 });
    expect(await keptByRetention()).toEqual(ids(next));
  });

  it('goes back to an earlier full that the last differential names', async () => {
    const other = await backup({ type: 'full', finished: 20, checkpoint: 400 });
    await backup({ type: 'differential', finished: 30, base: 500 });
    expect((await chain()).state).toEqual(mismatch(other.id));
    const named = await backup({ type: 'full', finished: 10, uploaded: 60, checkpoint: 500 });
    expect((await chain()).state).toEqual(healthy(named.id));
    expect(await keptByRetention()).toEqual(ids(named, other));
  });

  it('moves to another full it holds when a later differential names that one', async () => {
    const named = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'differential', finished: 30, base: 500 });
    const other = await backup({ type: 'full', finished: 20, uploaded: 60, checkpoint: 400 });
    expect((await chain()).state).toEqual(healthy(named.id));
    expect((await chain()).metadata).toMatchObject({ heldFullSnapshotIds: [other.id], baseCheckpointLsn: lsn(500) });

    await backup({ type: 'differential', finished: 70, base: 400 });
    const { state, metadata } = await chain();
    expect(state).toEqual(healthy(other.id));
    expect(metadata).toMatchObject({ heldFullSnapshotIds: [named.id], baseCheckpointLsn: lsn(400), fullBackupAt: at(60).toISOString() });
    // The one it left is still needed by the differential that builds on it.
    expect(await keptByRetention()).toEqual(ids(named, other));
  });

  it('protects the full of a chain an earlier version closed as broken, from the next log on', async () => {
    const full = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    const { row } = await chain();
    await withSystemDbAccessContext(() => db.update(backupChains).set({ isActive: false, chainMetadata: { health: 'broken', continuity: 'database_backup_lsn_mismatch' } }).where(eq(backupChains.id, row.id)));
    await backup({ type: 'log', finished: 20, base: 500 });
    expect((await chain()).state).toEqual(mismatch(full.id));
  });

  it('keeps holding a late full when the result of the current one is applied again', async () => {
    const current = await backup({ type: 'full', finished: 30, checkpoint: 900 });
    const late = await backup({ type: 'full', finished: 10, uploaded: 60, checkpoint: 500 });
    await send('full', 31, report({ type: 'full', finished: 30, checkpoint: 900 }), current);
    expect(await keptByRetention()).toEqual(ids(current, late));
  });

  it('goes on with a late full when the newer one was deleted', async () => {
    const newer = await backup({ type: 'full', finished: 30, checkpoint: 900 });
    const late = await backup({ type: 'full', finished: 10, uploaded: 60, checkpoint: 500 });
    await withSystemDbAccessContext(() => db.delete(backupSnapshots).where(eq(backupSnapshots.id, newer.id)));
    await backup({ type: 'log', finished: 70, base: 900 });
    expect((await chain()).state).toEqual(healthy(late.id));
    await backup({ type: 'differential', finished: 80, base: 900 });
    expect((await chain()).state).toEqual(mismatch(late.id));
    expect(await keptByRetention()).toEqual(ids(late));
  });

  it('takes an earlier full when the newer one was deleted before it arrived', async () => {
    const newer = await backup({ type: 'full', finished: 30, checkpoint: 900 });
    await withSystemDbAccessContext(() => db.delete(backupSnapshots).where(eq(backupSnapshots.id, newer.id)));
    const late = await backup({ type: 'full', finished: 10, uploaded: 60, checkpoint: 500 });
    expect((await chain()).state).toEqual(healthy(late.id));
    expect(await keptByRetention()).toEqual(ids(late));
  });

  it('holds the full that arrived last in every order of arrival, and the newest', async () => {
    const set: (Backup & { name: string })[] = [
      { name: 'F1', type: 'full', finished: 10, checkpoint: 500 },
      { name: 'D1', type: 'differential', finished: 20, base: 500 },
      { name: 'F2', type: 'full', finished: 30, checkpoint: 900 },
      { name: 'D2', type: 'differential', finished: 40, base: 900 },
    ];
    const orders = (items: typeof set): (typeof set)[] =>
      items.length < 2 ? [items] : items.flatMap((item) => orders(items.filter((i) => i !== item)).map((rest) => [item, ...rest]));
    const names = new Map<string, string>();
    const expected: Record<string, string> = {};
    for (const order of orders(set)) {
      const database = order.map((b) => b.name).join(' ');
      for (const b of order) {
        // Every result reports late; only the time SQL Server finished tells them apart.
        const sent = await backup({ ...b, uploaded: 60 + order.indexOf(b), extra: { database } });
        if (b.type === 'full') names.set(sent.id, `${database}: ${b.name}`);
      }
      const fulls = order.filter((b) => b.type === 'full').map((b) => b.name);
      expected[database] = fulls[1] === 'F2' ? 'F2' : 'F1 F2';
    }
    const kept = new Set((await keptByRetention()).map((id) => names.get(id)));
    const actual = Object.fromEntries(Object.keys(expected).map((database) =>
      [database, ['F1', 'F2'].filter((name) => kept.has(`${database}: ${name}`)).join(' ')]));
    expect(actual).toEqual(expected);
    const states = await withSystemDbAccessContext(() => db.select().from(backupChains).where(eq(backupChains.deviceId, tenant.deviceId)));
    expect(states).toHaveLength(24);
    for (const row of states) expect(row).toMatchObject({ isActive: true, chainMetadata: { continuity: 'ok', baseCheckpointLsn: lsn(900) } });
  });

  // ── Logs ──────────────────────────────────────────────────────────────────

  it('does not judge the chain by a log backup', async () => {
    const full = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'log', finished: 20, base: 501, first: 490, last: 600 });
    const { state, metadata } = await chain();
    expect(state).toEqual(healthy(full.id));
    expect(metadata).toMatchObject({ lastBackupType: 'log', lastDatabaseBackupLsn: lsn(501), lastFirstLsn: lsn(490), lastLastLsn: lsn(600) });
    await backup({ type: 'differential', finished: 30, base: 501 });
    await backup({ type: 'log', finished: 40, base: 500 });
    expect((await chain()).state).toEqual(mismatch(full.id));
  });

  it('leaves health and reason to the next differential when the full is gone', async () => {
    const full = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'differential', finished: 20, base: 501 });
    await withSystemDbAccessContext(() => db.delete(backupSnapshots).where(eq(backupSnapshots.id, full.id)));
    await backup({ type: 'log', finished: 30, base: 500 });
    expect((await chain()).state).toMatchObject({ full: null, health: 'broken', continuity: 'database_backup_lsn_mismatch' });
    await backup({ type: 'differential', finished: 40, base: 500 });
    expect((await chain()).state).toEqual({ active: false, full: null, health: 'broken', continuity: 'missing_full_backup' });
  });

  it('judges a late full by the last differential, whatever log came after that', async () => {
    await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'differential', finished: 30, base: 1300 });
    await backup({ type: 'log', finished: 40, base: 900 });
    const second = await backup({ type: 'full', finished: 20, uploaded: 60, checkpoint: 900 });
    expect((await chain()).state).toEqual(mismatch(second.id));
  });

  it('is broken and inactive while no full is stored', async () => {
    await backup({ type: 'log', finished: 40, base: 500 });
    expect((await chain()).state).toEqual({ active: false, full: null, health: 'broken', continuity: 'missing_full_backup' });
    await backup({ type: 'differential', finished: 50, base: 500 });
    expect((await chain()).state).toEqual({ active: false, full: null, health: 'broken', continuity: 'missing_full_backup' });
    const full = await backup({ type: 'full', finished: 10, uploaded: 60, checkpoint: 500 });
    expect((await chain()).state).toEqual(healthy(full.id));
  });

  // ── Older servers and agents ──────────────────────────────────────────────

  it('stays active on a server of v0.133.0 with what a new agent sends', async () => {
    const [snapshot] = [await send('full', 1, {}, undefined)];
    await withSystemDbAccessContext(() => db.delete(backupChains).where(eq(backupChains.deviceId, tenant.deviceId)));
    const apply = (b: Backup, more: Record<string, unknown> = {}) => withSystemDbAccessContext(() => reconcileOnV0133({
      orgId: tenant.orgId, deviceId: tenant.deviceId, configId: tenant.configId, snapshotDbId: snapshot.id, timestamp: at(b.finished),
      metadata: { backupKind: 'mssql_database', instance: 'MSSQLSERVER', database: 'payroll', backupSubtype: b.type, ...report(b), ...more },
    }));
    await apply({ type: 'full', finished: 10, checkpoint: 500 });
    expect((await chain()).state).toEqual(healthy(snapshot.id));
    await apply({ type: 'differential', finished: 20, base: 500 });
    expect((await chain()).state).toEqual(healthy(snapshot.id));
    await apply({ type: 'log', finished: 30, base: 500 });
    expect((await chain()).state).toEqual(healthy(snapshot.id));
    // The same values under the key that server compares: why they have one of their own.
    await apply({ type: 'full', finished: 40, checkpoint: 900 }, { databaseBackupLsn: lsn(500) });
    await apply({ type: 'differential', finished: 50, base: 900 }, { databaseBackupLsn: lsn(900) });
    expect((await chain()).state).toEqual({ ...mismatch(snapshot.id), active: false });
  });

  it('ignores databaseBackupLsn', async () => {
    const full = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    const next = await backup({ type: 'differential', finished: 20, extra: { baseCheckpointLsn: undefined, databaseBackupLsn: lsn(700) } });
    expect((await chain()).state).toEqual(healthy(full.id));
    const [row] = await withSystemDbAccessContext(() => db.select({ metadata: backupSnapshots.metadata }).from(backupSnapshots).where(eq(backupSnapshots.id, next.id)));
    expect(row!.metadata).not.toHaveProperty('databaseBackupLsn');
  });

  it('drops positions an earlier server stored unverified', async () => {
    await olderBackup('full', 10);
    const { row } = await chain();
    await withSystemDbAccessContext(() => db.update(backupChains).set({ chainMetadata: {
      health: 'active', continuity: 'ok', lastBackupAt: at(40).toISOString(), lastBackupType: 'differential',
      lastFirstLsn: '2026-05-06 07:09:10.000', lastLastLsn: '1', lastDatabaseBackupLsn: '52', fullFirstLsn: '2026-05-06', fullLastLsn: '52',
    } }).where(eq(backupChains.id, row.id)));
    const full = await backup({ type: 'full', finished: 20, checkpoint: 900 });
    // Nor is the full judged by them.
    expect((await chain()).state).toEqual(healthy(full.id));
    expect((await chain()).metadata).toMatchObject({
      lastBackupType: 'differential', lastFirstLsn: null, lastLastLsn: null, lastDatabaseBackupLsn: null, fullFirstLsn: lsn(20), fullLastLsn: lsn(21),
    });
  });

  it('does not compare with the base of a full the chain no longer points at', async () => {
    const first = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    const second = await olderBackup('full', 20);
    // An earlier server that ran in between moves the pointer and keeps the rest.
    await withSystemDbAccessContext(() => db.update(backupChains).set({
      chainMetadata: { health: 'active', continuity: 'ok', baseCheckpointLsn: lsn(500), baseSnapshotId: first.id, fullFirstLsn: lsn(10) },
    }).where(eq(backupChains.fullSnapshotId, second.id)));
    await backup({ type: 'differential', finished: 30, base: 900 });
    const { state, metadata } = await chain();
    expect(state).toEqual(healthy(second.id));
    expect(metadata).toMatchObject({ baseCheckpointLsn: null, fullFirstLsn: null });
  });

  // ── Times ─────────────────────────────────────────────────────────────────

  it.each([
    ['a differential', false],
    ['a log and a differential', true],
  ])('takes %s after the clock of the device was set back two hours', async (_name, withLog) => {
    const full = await backup({ type: 'full', finished: 100, checkpoint: 500, created: 99 });
    if (withLog) {
      await backup({ type: 'log', finished: 140 - 120, created: 139, last: 700, base: 500 });
      expect((await chain()).metadata).toMatchObject({ lastBackupType: 'log', lastLastLsn: lsn(700) });
    }
    await backup({ type: 'differential', finished: 160 - 120, created: 159, base: 501 });
    const { state, metadata } = await chain();
    expect(state).toEqual(mismatch(full.id));
    expect(metadata).toMatchObject({ lastBackupType: 'differential', lastBackupFinishedAt: null });
  });

  it('takes a full after the clock of the device was set back two hours', async () => {
    await backup({ type: 'full', finished: 100, checkpoint: 500, created: 99 });
    const next = await backup({ type: 'full', finished: 160 - 120, checkpoint: 900, created: 159 });
    expect((await chain()).state).toEqual(healthy(next.id));
    expect(await keptByRetention()).toEqual(ids(next));
  });

  it.each([
    ['five minutes before the job', { finished: 95, created: 100 }, true],
    ['earlier than that', { finished: 94, created: 100 }, false],
    ['five minutes after the snapshot', { finished: 106, uploaded: 101, created: 99 }, true],
    ['later than that', { finished: 107, uploaded: 101, created: 99 }, false],
    ['not a date', { finished: 100, created: 99, extra: { backupFinishDate: 'yesterday' } }, false],
  ])('believes a finish time only near its job and snapshot: %s', async (_name, times, believed) => {
    const full = await backup({ type: 'full', checkpoint: 500, ...times });
    expect((await chain()).metadata.lastBackupFinishedAt).toBe(believed ? at(times.finished).toISOString() : null);
    const [row] = await withSystemDbAccessContext(() => db.select({ metadata: backupSnapshots.metadata }).from(backupSnapshots).where(eq(backupSnapshots.id, full.id)));
    expect(Object.hasOwn(row!.metadata as object, 'backupFinishDate')).toBe(believed);
  });

  it("orders by the full's finish time, and by its snapshot time when it has none", async () => {
    await backup({ type: 'full', finished: 10, uploaded: 60, checkpoint: 500 });
    // Later than the full by finish time, although its snapshot is older.
    await backup({ type: 'differential', finished: 20, uploaded: 30, base: 501 });
    expect((await chain()).state.health).toBe('broken');
    const older = await olderBackup('full', 80);
    await backup({ type: 'differential', finished: 65, uploaded: 70, base: 501 });
    expect((await chain()).metadata.lastBackupType).toBe('full');
    expect((await chain()).state).toEqual(healthy(older.id));
  });

  it('ignores a differential older than the last one, and applies one that only a log overtook', async () => {
    const full = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    await backup({ type: 'differential', finished: 30, base: 500 });
    await backup({ type: 'log', finished: 50, last: 700, base: 500 });
    await backup({ type: 'differential', finished: 20, base: 501 });
    expect((await chain()).state).toEqual(healthy(full.id));
    await backup({ type: 'differential', finished: 40, base: 501 });
    const { state, metadata } = await chain();
    expect(state).toEqual(mismatch(full.id));
    expect(metadata).toMatchObject({ lastBackupType: 'log', lastLastLsn: lsn(700), lastBackupAt: at(51).toISOString() });
  });

  // ── Positions ─────────────────────────────────────────────────────────────

  it('compares positions as numbers, and never position 0', async () => {
    const full = await backup({ type: 'full', finished: 10, extra: { checkpointLsn: '0500' } });
    await backup({ type: 'differential', finished: 20, extra: { baseCheckpointLsn: '00500' } });
    expect((await chain()).state).toEqual(healthy(full.id));
    expect((await chain()).metadata).toMatchObject({ baseCheckpointLsn: '500', lastDatabaseBackupLsn: '500' });
    await backup({ type: 'differential', finished: 25, extra: { baseCheckpointLsn: '0' } });
    expect((await chain()).state).toEqual(healthy(full.id));
    const zero = await backup({ type: 'full', finished: 30, extra: { checkpointLsn: '0' } });
    await backup({ type: 'differential', finished: 40, base: 900 });
    expect((await chain()).state).toEqual(healthy(zero.id));
  });

  // ── One chain per organization, configuration, instance and database ──────

  it('keeps one chain for each configuration, instance, database and organization', async () => {
    const first = await backup({ type: 'full', finished: 10, checkpoint: 500 });
    const instance = await backup({ type: 'full', finished: 20, extra: { instance: 'OTHER' } });
    const database = await backup({ type: 'full', finished: 30, extra: { database: 'other' } });
    const saved = tenant.configId;
    tenant.configId = await withSystemDbAccessContext(async () => {
      const [config] = await db.insert(backupConfigs).values({ orgId: tenant.orgId, name: 'second', type: 'file', provider: 'local', providerConfig: { path: '/tmp/second' } }).returning({ id: backupConfigs.id });
      return config!.id;
    });
    const config = await backup({ type: 'full', finished: 40 });
    tenant.configId = saved;
    const list = () => withSystemDbAccessContext(() => db.select({ id: backupChains.id, orgId: backupChains.orgId, full: backupChains.fullSnapshotId }).from(backupChains).where(eq(backupChains.deviceId, tenant.deviceId)));
    expect((await list()).map((r) => r.full).sort()).toEqual(ids(first, instance, database, config));

    // The device's rows of another organization are not this organization's chain.
    const otherOrg = await withSystemDbAccessContext(async () => {
      const [partner] = await db.select({ id: organizations.partnerId }).from(organizations).where(eq(organizations.id, tenant.orgId));
      const [org] = await db.insert(organizations).values({ currencyCode: 'USD', partnerId: partner!.id, name: 'other', slug: `other-${Date.now()}`, type: 'customer', status: 'active' }).returning({ id: organizations.id });
      await db.update(backupChains).set({ orgId: org!.id }).where(eq(backupChains.deviceId, tenant.deviceId));
      return org!.id;
    });
    const own = await backup({ type: 'full', finished: 50 });
    const rows = await list();
    expect(rows.filter((r) => r.orgId === tenant.orgId).map((r) => r.full)).toEqual([own.id]);
    expect(rows.filter((r) => r.orgId === otherOrg)).toHaveLength(4);
    await withSystemDbAccessContext(() => db.delete(backupChains).where(inArray(backupChains.id, rows.map((r) => r.id))));
  });

  it('does not make one database wait for another', async () => {
    let applied!: () => void;
    let commit!: () => void;
    const isApplied = new Promise<void>((resolve) => { applied = resolve; });
    const mayCommit = new Promise<void>((resolve) => { commit = resolve; });
    const first = send('full', 11, report({ type: 'full', finished: 10 }), undefined, { beforeCommit: async () => { applied(); await mayCommit; } });
    await isApplied;
    const second = backup({ type: 'full', finished: 10, extra: { database: 'other' } });
    const outcome = await Promise.race([second.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 5000))]);
    commit();
    await Promise.all([first, second]);
    expect(outcome).toBe('done');
  });

  it('applies two results that arrive together as one chain', async () => {
    let applied!: () => void;
    let commit!: () => void;
    const isApplied = new Promise<void>((resolve) => { applied = resolve; });
    const mayCommit = new Promise<void>((resolve) => { commit = resolve; });
    const first = send('full', 35, report({ type: 'full', finished: 30, checkpoint: 900 }), undefined, { beforeCommit: async () => { applied(); await mayCommit; } });
    await isApplied;
    const second = backup({ type: 'full', finished: 10, uploaded: 60, checkpoint: 500 });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    commit();
    const [newer] = await Promise.all([first, second]);
    expect((await chain()).state).toEqual(healthy(newer.id));
  });
});
