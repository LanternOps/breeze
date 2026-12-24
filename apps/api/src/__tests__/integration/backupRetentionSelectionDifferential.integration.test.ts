/**
 * Compares retention with the rule it extends: one restore point per device
 * and configuration (`ordinaryRetired` below, written out from the rule and
 * not from the code). Random devices with several selections, databases and
 * machines, partial, refused, unreadable, held and immutable snapshots, version
 * limits, backups started by hand and policies that no longer apply.
 *
 *   - everything the ordinary rule keeps is still there;
 *   - what is there in addition is the newest complete backup of a selection
 *     that a policy covers, at most one for each selection and target;
 *   - every such newest complete backup is there;
 *   - the snapshot list marks exactly the expired ones of them.
 *
 * Seeded, so a failure reproduces. Real Postgres.
 */
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import { backupJobs, backupSnapshots } from '../../db/schema';
import { cleanupExpiredSnapshots } from '../../jobs/backupRetention';
import { resolveRetentionBlockers } from '../../services/backupRetentionBlockers';
import { addBackupPolicy, addDestination, addDevice, DAY, FILES, HOUR, HYPER_V, seedRetentionTenant, SQL_SERVER, sqlDatabase, virtualMachine } from './backupRetentionFixtures';

const SEED = 20261224;
const DEVICES = 70;

function seededRandom(seed: number) {
  let x = seed >>> 0;
  return () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 4294967296; };
}

type Row = {
  id: string; group: string; at: number; expired: boolean; refused: boolean; readable: boolean; protectedRow: boolean;
  maxVersions: number | null;
  /** The covered selection and target it is a complete backup of. */
  completeOf: string | null;
};

const usable = (row: Row) => !row.refused && row.readable;
const restorePoint = (rows: Row[]) => rows.find(row => usable(row) && !row.expired) ?? rows.find(usable);

/** The ordinary rule for one device and configuration, newest first: the ids it retires. */
function ordinaryRetired(rows: Row[]): Set<string> {
  const retired = new Set<string>();
  const removable = (row: Row, keeper: Row | undefined) => row.readable && !row.protectedRow && row !== keeper;
  const keeper = restorePoint(rows);
  for (const row of rows) if (row.expired && removable(row, keeper)) retired.add(row.id);

  const left = rows.filter(row => !retired.has(row.id));
  const later = restorePoint(left);
  const counted = left.filter(row => !(row.expired && row === keeper));
  const limit = counted[0]?.maxVersions;
  if (!limit) return retired;
  let slots = 0;
  counted.forEach((row, index) => {
    const beyond = row.refused ? index >= limit : slots >= limit;
    if (!row.refused && !beyond) slots++;
    if (beyond && removable(row, later)) retired.add(row.id);
  });
  return retired;
}

it('keeps everything the ordinary rule keeps, and one complete backup per selection beside it', async () => {
  const db = getTestDb();
  const random = seededRandom(SEED);
  const pick = <T>(...values: T[]): T => values[Math.floor(random() * values.length)]!;
  const chance = (p: number) => random() < p;
  const t = await seedRetentionTenant();
  const configIds = [t.configId, await addDestination(t)];
  const rows: Row[] = [];
  const jobs: Array<typeof backupJobs.$inferInsert> = [];
  const snapshots: Array<typeof backupSnapshots.$inferInsert> = [];

  for (let d = 0; d < DEVICES; d++) {
    const deviceId = await addDevice(t);
    const run = { ...t, deviceId, configId: configIds[0]! };
    const limits = [pick(null, 1, 2, 4), pick(null, 1, 3)];
    const retention = (limit: number | null) => ({ retention: limit ? { maxVersions: limit } : {} });
    const covered = !chance(0.25);
    const policy = await addBackupPolicy(run, {
      ...retention(limits[0]!), ...(covered ? {} : { assign: null }), selections: { ...FILES, system_image: { enabled: true }, ...SQL_SERVER, ...HYPER_V },
    });
    const earlier = await addBackupPolicy(run, { ...retention(limits[1]!), assign: null });
    const count = 4 + Math.floor(random() * 14);
    let age = Math.floor(random() * 30) * DAY + HOUR;
    for (let i = 0; i < count; i++) {
      age += (1 + Math.floor(random() * 5)) * DAY;
      const configId = chance(0.85) ? configIds[0]! : configIds[1]!;
      const [linkId, limit] = chance(0.8) ? [policy.linkId, limits[0]!] : chance(0.5) ? [earlier.linkId, limits[1]!] : [null, null];
      const selection = pick('file', 'file', 'system_image', 'mssql', 'hyperv') as 'file' | 'system_image' | 'mssql' | 'hyperv';
      const target = pick('A', 'B');
      const subtype = chance(0.8) ? 'full' : 'log';
      const known = chance(0.9);
      const metadata = !known ? {} : selection === 'mssql' ? sqlDatabase(target, subtype) : selection === 'hyperv' ? virtualMachine(target) : {};
      const named = selection === 'mssql' || selection === 'hyperv';
      const byHand = named && chance(0.1);
      const status = pick('completed', 'completed', 'completed_with_errors', 'partial', 'partial', 'partial') as 'completed' | 'partial';
      const refused = chance(0.12);
      const readable = !chance(0.05);
      const expired = chance(0.65);
      const held = chance(0.04);
      const immutable = chance(0.08);
      const jobId = randomUUID();
      const id = randomUUID();
      const at = new Date(Date.now() - age);
      const backupType = selection === 'mssql' ? 'database' as const : selection === 'hyperv' ? 'application' as const : selection;
      jobs.push({
        id: jobId, orgId: t.orgId, deviceId, configId, featureLinkId: linkId, status, startedAt: at, completedAt: at, createdAt: at, backupType,
        backupMode: byHand || (named && chance(0.5)) ? null : selection, modeTargets: byHand ? { onDemand: true } : null,
      });
      snapshots.push({
        id, jobId, orgId: t.orgId, deviceId, configId, snapshotId: `s-${id}`, storageIdentity: `local::/tmp/${configId}`, timestamp: at, backupType, metadata,
        expiresAt: new Date(Date.now() + (expired ? -DAY : DAY)), integrityStatus: refused ? 'attestation_failed' : 'unattested_legacy',
        keyLayout: readable ? 'legacy_flat' : 'device_scoped', legalHold: held, isImmutable: immutable, immutableUntil: immutable ? new Date(Date.now() + DAY) : null,
      });
      const runs = covered && linkId === policy.linkId && configId === configIds[0] && !byHand;
      rows.push({
        id, group: `${deviceId}/${configId}`, at: +at, expired, refused, readable, protectedRow: held || immutable, maxVersions: limit,
        completeOf: !runs || status === 'partial' || (named && !known) || (selection === 'mssql' && subtype !== 'full') ? null
          : `${deviceId}/${selection}${named ? `/${target}` : ''}`,
      });
    }
  }
  for (let i = 0; i < jobs.length; i += 500) {
    await db.insert(backupJobs).values(jobs.slice(i, i + 500));
    await db.insert(backupSnapshots).values(snapshots.slice(i, i + 500));
  }

  const ordinary = new Set<string>();
  const newestComplete = new Map<string, Row>();
  const restorePoints = new Set<string>();
  const groups = new Map<string, Row[]>();
  for (const row of rows) groups.set(row.group, [...groups.get(row.group) ?? [], row]);
  for (const group of groups.values()) {
    group.sort((a, b) => b.at - a.at);
    for (const id of ordinaryRetired(group)) ordinary.add(id);
    const keeper = restorePoint(group);
    if (keeper?.expired) restorePoints.add(keeper.id);
    for (const row of group) {
      if (row.completeOf && usable(row) && !newestComplete.has(row.completeOf)) newestComplete.set(row.completeOf, row);
    }
  }

  const listed = await db.select().from(backupSnapshots).where(eq(backupSnapshots.orgId, t.orgId));
  const deviceIds = [...new Set(listed.map(row => row.deviceId))];
  const marks = async (narrowed: boolean) => {
    const blockers = await withSystemDbAccessContext(() => resolveRetentionBlockers(t.orgId, deviceIds, narrowed ? { listedSnapshots: listed } : {}));
    return { restorePoints: [...blockers!.keptRestorePointIds].sort(), complete: [...blockers!.keptCompleteIds].sort() };
  };
  const expectedMarks = {
    restorePoints: [...restorePoints].sort(),
    complete: [...newestComplete.values()].filter(row => row.expired && !restorePoints.has(row.id)).map(row => row.id).sort(),
  };
  expect(await marks(false)).toEqual(expectedMarks);
  expect(await marks(true)).toEqual(expectedMarks);

  const result = await cleanupExpiredSnapshots(t.orgId);
  expect(result.failed).toBe(0);
  const present = new Set((await db.select({ id: backupSnapshots.id }).from(backupSnapshots)
    .where(inArray(backupSnapshots.orgId, [t.orgId]))).map(row => row.id));

  const missing = rows.filter(row => !ordinary.has(row.id) && !present.has(row.id));
  const extra = rows.filter(row => ordinary.has(row.id) && present.has(row.id));
  expect(missing).toEqual([]);
  expect(extra.filter(row => !row.completeOf || newestComplete.get(row.completeOf) !== row)).toEqual([]);
  expect(new Set(extra.map(row => row.completeOf)).size).toBe(extra.length);
  expect([...newestComplete.values()].filter(row => !present.has(row.id))).toEqual([]);
  expect(result.skippedNewestComplete).toBe(extra.length);

  process.stderr.write(`[retention selections] seed ${SEED}: ${rows.length} snapshots of ${DEVICES} devices; the ordinary rule retires ${ordinary.size}, `
    + `${extra.length} of them are kept as the newest complete backup (${newestComplete.size} covered selections and targets), 0 kept by it are gone\n`);
  // The generator must reach what is compared.
  expect(ordinary.size).toBeGreaterThan(100);
  expect(extra.length).toBeGreaterThan(20);
  expect(extra.some(row => !row.expired)).toBe(true);
}, 120_000);
