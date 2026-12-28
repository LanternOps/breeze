/**
 * Compares retention with the rule it extends: one restore point per device
 * and configuration (`ordinaryRetired` below, written out from the rule and
 * not from the code), over several cleanups with the days going by, new
 * backups, results that change, and policies that are assigned and unassigned.
 * The ordinary rule has its own world: what it retired is gone there.
 *
 *   - everything the ordinary rule still has is still there;
 *   - what is there in addition is the newest complete backup of a selection
 *     that a policy covers, at most one for each selection;
 *   - every such newest complete backup is there;
 *   - the snapshot list marks exactly the expired ones of them.
 *
 * Seeded, so a failure reproduces. Real Postgres.
 */
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import { backupJobs, backupSnapshots, configPolicyAssignments } from '../../db/schema';
import { cleanupExpiredSnapshots } from '../../jobs/backupRetention';
import { resolveRetentionBlockers } from '../../services/backupRetentionBlockers';
import { addBackupPolicy, addDestination, addDevice, DAY, daysLater, FILES, HYPER_V, seedRetentionTenant, SQL_SERVER, sqlDatabase, virtualMachine } from './backupRetentionFixtures';

const SEED = 20261224;
const DEVICES = 45;
const RUNS = 4;

function seededRandom(seed: number) {
  let x = seed >>> 0;
  return () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 4294967296; };
}

type Row = {
  id: string; jobId: string; group: string; deviceId: string; covers: boolean;
  /** Days before now. */
  age: number; expiresIn: number; immutableFor: number;
  refused: boolean; readable: boolean; held: boolean; partial: boolean; maxVersions: number | null;
  /** The selection it is a backup of; null when it is a run of none. */
  selection: string | null;
};

const usable = (row: Row) => !row.refused && row.readable;
const expired = (row: Row) => row.expiresIn < 0;
const restorePoint = (rows: Row[]) => rows.find(row => usable(row) && !expired(row)) ?? rows.find(usable);

/** The ordinary rule for one device and configuration, newest first: the ids it retires. */
function ordinaryRetired(rows: Row[]): Set<string> {
  const retired = new Set<string>();
  const removable = (row: Row, keeper: Row | undefined) => row.readable && !row.held && row.immutableFor <= 0 && row !== keeper;
  const keeper = restorePoint(rows);
  for (const row of rows) if (expired(row) && removable(row, keeper)) retired.add(row.id);

  const left = rows.filter(row => !retired.has(row.id));
  const later = restorePoint(left);
  const counted = left.filter(row => !(expired(row) && row === keeper));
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

function byGroup(rows: Row[]): Row[][] {
  const groups = new Map<string, Row[]>();
  for (const row of rows) groups.set(row.group, [...groups.get(row.group) ?? [], row]);
  return [...groups.values()].map(group => group.sort((a, b) => a.age - b.age));
}

it('keeps everything the ordinary rule still has, and one complete backup per selection beside it', async () => {
  const db = getTestDb();
  const random = seededRandom(SEED);
  const pick = <T>(...values: T[]): T => values[Math.floor(random() * values.length)]!;
  const chance = (p: number) => random() < p;
  const t = await seedRetentionTenant();
  const configIds = [t.configId, await addDestination(t)];
  const fleet: Array<{ deviceId: string; policy: { policyId: string; linkId: string }; earlier: { linkId: string }; limits: Array<number | null>; covered: boolean }> = [];
  for (let i = 0; i < DEVICES; i++) {
    const deviceId = await addDevice(t);
    const run = { ...t, deviceId, configId: configIds[0]! };
    const limits = [pick(null, 1, 2, 4), pick(null, 1, 3)];
    const retention = (limit: number | null | undefined) => ({ retention: limit ? { maxVersions: limit } : {} });
    const covered = !chance(0.25);
    const selections = { ...FILES, system_image: { enabled: true }, ...SQL_SERVER, ...HYPER_V };
    fleet.push({ deviceId, limits, covered,
      policy: await addBackupPolicy(run, { ...retention(limits[0]), ...(covered ? {} : { assign: null }), selections }),
      earlier: await addBackupPolicy(run, { ...retention(limits[1]), assign: null }) });
  }

  const known = new Map<string, Row>();
  /** What the ordinary rule alone would still have. */
  const ordinary = new Set<string>();
  const addBackups = async (atMost: number, oldest: number) => {
    const jobs: Array<typeof backupJobs.$inferInsert> = [];
    const snapshots: Array<typeof backupSnapshots.$inferInsert> = [];
    for (const { deviceId, policy, earlier, limits } of fleet) {
      for (let i = 1 + Math.floor(random() * atMost); i > 0; i--) {
        const configId = chance(0.85) ? configIds[0]! : configIds[1]!;
        const [linkId, limit] = chance(0.8) ? [policy.linkId, limits[0]!] : chance(0.5) ? [earlier.linkId, limits[1]!] : [null, null];
        const mode = pick('file', 'file', 'system_image', 'mssql', 'hyperv') as 'file' | 'system_image' | 'mssql' | 'hyperv';
        const named = mode === 'mssql' || mode === 'hyperv';
        const target = pick('A', 'B');
        const subtype = chance(0.8) ? 'full' : 'log';
        const says = chance(0.9);
        const byHand = named && chance(0.1);
        const id = randomUUID();
        const row: Row = {
          id, jobId: randomUUID(), group: `${deviceId}/${configId}`, deviceId, covers: configId === configIds[0], age: random() * oldest, expiresIn: random() * 40 - 25,
          immutableFor: chance(0.08) ? random() * 20 : 0, refused: chance(0.1), readable: !chance(0.05), held: chance(0.04), partial: chance(0.5), maxVersions: limit,
          selection: byHand || (named && !says) || (mode === 'mssql' && subtype !== 'full') ? null : `${deviceId}/${configId}/${mode}${named ? `/${target}` : ''}`,
        };
        known.set(id, row);
        ordinary.add(id);
        const at = new Date(Date.now() - row.age * DAY);
        const backupType = mode === 'mssql' ? 'database' as const : mode === 'hyperv' ? 'application' as const : mode;
        jobs.push({
          id: row.jobId, orgId: t.orgId, deviceId, configId, featureLinkId: linkId, status: row.partial ? 'partial' : pick('completed', 'completed_with_errors'),
          startedAt: at, completedAt: at, createdAt: at, backupType, backupMode: byHand || chance(0.4) ? null : mode, modeTargets: byHand ? { onDemand: true } : null,
        });
        snapshots.push({
          id, jobId: row.jobId, orgId: t.orgId, deviceId, configId, snapshotId: `s-${id}`, storageIdentity: `local::/tmp/${configId}`, timestamp: at, backupType,
          metadata: !says ? {} : mode === 'mssql' ? sqlDatabase(target, subtype) : mode === 'hyperv' ? virtualMachine(target) : {},
          expiresAt: new Date(Date.now() + row.expiresIn * DAY), integrityStatus: row.refused ? 'attestation_failed' : 'unattested_legacy', keyLayout: row.readable ? 'legacy_flat' : 'device_scoped',
          legalHold: row.held, isImmutable: row.immutableFor > 0, immutableUntil: row.immutableFor > 0 ? new Date(Date.now() + row.immutableFor * DAY) : null,
        });
      }
    }
    await db.insert(backupJobs).values(jobs);
    await db.insert(backupSnapshots).values(snapshots);
  };

  const totals = { extra: 0, extraNotExpired: 0, retired: 0 };
  await addBackups(16, 90);
  for (let run = 0; run < RUNS; run++) {
    if (run > 0) {
      const days = pick(3, 10, 25);
      await daysLater(t.orgId, days);
      for (const row of known.values()) { row.age += days; row.expiresIn -= days; row.immutableFor -= days; }
      if (run < RUNS - 1) await addBackups(3, days);
      for (const row of known.values()) {
        if (chance(0.03)) { row.refused = true; await db.update(backupSnapshots).set({ integrityStatus: 'attestation_failed' }).where(eq(backupSnapshots.id, row.id)); }
        else if (chance(0.03)) { row.held = !row.held; await db.update(backupSnapshots).set({ legalHold: row.held }).where(eq(backupSnapshots.id, row.id)); }
        else if (chance(0.03)) { row.partial = !row.partial; await db.update(backupJobs).set({ status: row.partial ? 'partial' : 'completed' }).where(eq(backupJobs.id, row.jobId)); }
      }
      for (const device of fleet) {
        if (!chance(0.15)) continue;
        device.covered = !device.covered;
        if (device.covered) await db.insert(configPolicyAssignments).values({ configPolicyId: device.policy.policyId, level: 'device', targetId: device.deviceId });
        else await db.delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, device.policy.policyId));
      }
    }
    const present = async () => new Set((await db.select({ id: backupSnapshots.id }).from(backupSnapshots).where(eq(backupSnapshots.orgId, t.orgId))).map(row => row.id));
    const before = await present();
    const covered = new Set(fleet.filter(device => device.covered).map(device => device.deviceId));
    const newestComplete = new Map<string, Row>();
    const restorePoints: string[] = [];
    const retired: string[] = [];
    for (const group of byGroup([...known.values()].filter(row => before.has(row.id)))) {
      const own = group.filter(row => ordinary.has(row.id));
      retired.push(...ordinaryRetired(own));
      const keeper = restorePoint(own) ?? restorePoint(group);
      if (keeper && expired(keeper)) restorePoints.push(keeper.id);
      for (const row of group) {
        if (row.selection && row.covers && covered.has(row.deviceId) && !row.partial && usable(row) && !newestComplete.has(row.selection)) newestComplete.set(row.selection, row);
      }
    }

    const listed = await db.select().from(backupSnapshots).where(eq(backupSnapshots.orgId, t.orgId));
    const marks = async (narrowed: boolean) => {
      const blockers = await withSystemDbAccessContext(() => resolveRetentionBlockers(t.orgId, fleet.map(device => device.deviceId), narrowed ? { listedSnapshots: listed } : {}));
      return { restorePoints: [...blockers!.keptRestorePointIds].sort(), complete: [...blockers!.keptCompleteIds].sort() };
    };
    const expectedMarks = {
      restorePoints: restorePoints.sort(),
      complete: [...newestComplete.values()].filter(row => expired(row) && !restorePoints.includes(row.id)).map(row => row.id).sort(),
    };
    expect(await marks(false)).toEqual(expectedMarks);
    expect(await marks(true)).toEqual(expectedMarks);

    expect((await cleanupExpiredSnapshots(t.orgId)).failed).toBe(0);
    for (const id of retired) ordinary.delete(id);
    const left = await present();
    expect([...ordinary].filter(id => !left.has(id))).toEqual([]);
    expect([...newestComplete.values()].filter(row => !left.has(row.id))).toEqual([]);
    const extra = [...left].filter(id => !ordinary.has(id)).map(id => known.get(id)!);
    const allowed = new Set([...newestComplete.values(), ...restorePoints.map(id => known.get(id)!)]);
    // A kept backup that a policy no longer covers waits while a hold or its immutability lasts, as any other.
    expect(extra.filter(row => !allowed.has(row) && !row.held && row.immutableFor <= 0)).toEqual([]);
    totals.extra += extra.length;
    totals.extraNotExpired += extra.filter(row => !expired(row)).length;
    totals.retired += before.size - left.size;
  }

  process.stderr.write(`[retention selections] seed ${SEED}: ${known.size} snapshots of ${DEVICES} devices, ${RUNS} cleanups: ${JSON.stringify(totals)}\n`);
  // The generator must reach what is compared.
  expect(totals.retired).toBeGreaterThan(100);
  expect(totals.extra).toBeGreaterThan(50);
  expect(totals.extraNotExpired).toBeGreaterThan(3);
}, 120_000);
