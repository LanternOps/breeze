/**
 * Per-device group re-evaluation holds the organization's partner-export lock
 * only for its writes (#13870). Real Postgres: the read phase, run inside a
 * READ ONLY transaction, writes nothing and takes no export lock; jobs of one
 * organization overlap their read phases while another job holds the lock.
 */
import './setup';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices, groupMembershipLog } from '../../db/schema';
import {
  runDeviceGroupReevaluationJob, shutdownDeviceGroupJobs, type DeviceGroupReevaluationEventType,
} from '../../jobs/deviceGroupJobs';
import * as peripheralJobs from '../../jobs/peripheralJobs';
import { shutdownPeripheralJobs } from '../../jobs/peripheralJobs';
import { closeRedis } from '../../services/redis';
import * as ownership from '../../services/deviceGroupOwnership';
import * as filterEngine from '../../services/filterEngine';
import { DEVICE_REEVALUATION_LOCK_CLASS, planDeviceMembershipChanges, readEvaluationDevice } from '../../services/deviceMembershipDiff';
import { updateOrgDeviceGroup } from '../../services/deviceGroupSave';
import { evaluateGroupMembership, pinDeviceToGroup } from '../../services/groupMembership';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import type { FilterConditionGroup } from '../../services/filterEngine';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { backendPid, gate, seedDevice, waitForBlock, waitForStart } from './partnerDeviceGroupEvaluation.helpers';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await shutdownDeviceGroupJobs(); await shutdownPeripheralJobs(); await closeRedis(); });

/** The seeded device is `srv-partner`, linux. */
const matching: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'srv-' }] };
const notMatching: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'nope-' }] };

async function seedOrgWithDevice() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const deviceId = await seedDevice(org.id, site.id);
  return { partnerId: partner.id, orgId: org.id, siteId: site.id, deviceId };
}

async function seedOrgGroups(orgId: string, filters: FilterConditionGroup[], ids?: string[]) {
  return withSystemDbAccessContext(() => db.insert(deviceGroups).values(filters.map((filter, i) => ({
    ...(ids ? { id: ids[i] } : {}),
    orgId, name: `Lock hold ${i}`, type: 'dynamic' as const, filterConditions: filter,
    filterFieldsUsed: [...new Set(filterEngine.extractFieldsFromFilter(filter))],
  }))).returning());
}

const osTypeIs = (osType: string): FilterConditionGroup => ({ operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: osType }] });

/** Exactly what the BullMQ worker runs for one job. */
function runJob(deviceId: string, orgId: string, eventType: DeviceGroupReevaluationEventType = 'device.updated',
  changedFields: string[] = ['hostname', 'osType']) {
  return runDeviceGroupReevaluationJob({
    type: 'group-reevaluation', deviceId, orgId, eventType, changedFields, reason: 'lock-hold-test', queuedAt: new Date().toISOString(),
  });
}

/**
 * Pause the FIRST caller of acquireMembershipExportOrgLock, either just
 * before it requests the lock (after its read phase) or just after it holds
 * it. Later callers pass straight through.
 */
function pauseFirstExportLock(at: 'before' | 'after') {
  const reached = gate();
  const release = gate();
  let pid = 0;
  let first = true;
  const orgIds: string[] = [];
  const real = ownership.acquireMembershipExportOrgLock;
  vi.spyOn(ownership, 'acquireMembershipExportOrgLock').mockImplementation(async (orgId, executor) => {
    orgIds.push(orgId);
    if (!first) return real(orgId, executor);
    first = false;
    if (at === 'after') await real(orgId, executor);
    pid = await backendPid();
    reached.release();
    await release.promise;
    if (at === 'before') await real(orgId, executor);
  });
  return { reached: reached.promise, release: release.release, pid: () => pid, orgIds };
}

/**
 * Filter evaluations per device (one per filter, whether evaluated alone or
 * in a deviceMatchesFilters call), and the backend pid that made the first one.
 */
function countFilterCalls() {
  const real = filterEngine.deviceMatchesFilter;
  const realMany = filterEngine.deviceMatchesFilters;
  const calls = new Map<string, number>();
  const pids = new Map<string, number>();
  const count = async (deviceId: string, n: number) => {
    if (!pids.has(deviceId)) pids.set(deviceId, await backendPid());
    calls.set(deviceId, (calls.get(deviceId) ?? 0) + n);
  };
  vi.spyOn(filterEngine, 'deviceMatchesFilter').mockImplementation(async (deviceId, filter, options) => {
    await count(deviceId, 1);
    return real(deviceId, filter, options);
  });
  vi.spyOn(filterEngine, 'deviceMatchesFilters').mockImplementation(async (deviceId, filters, options) => {
    await count(deviceId, filters.length);
    return realMany(deviceId, filters, options);
  });
  return { calls: (deviceId: string) => calls.get(deviceId) ?? 0, pid: (deviceId: string) => pids.get(deviceId) ?? 0 };
}

async function memberGroupIds(deviceId: string) {
  const rows = await withSystemDbAccessContext(() => db.select().from(deviceGroupMemberships)
    .where(eq(deviceGroupMemberships.deviceId, deviceId)));
  return rows.map((row) => row.groupId).sort();
}

async function logRows(deviceId: string) {
  return withSystemDbAccessContext(() => db.select().from(groupMembershipLog).where(eq(groupMembershipLog.deviceId, deviceId)));
}

/** The pid waiting, not yet granted, on a per-device re-evaluation key. */
async function waitForDeviceKeyWaiter(): Promise<number> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const [row] = await getTestDb().execute<{ pid: number }>(sql`SELECT pid FROM pg_locks
      WHERE locktype = 'advisory' AND classid = ${DEVICE_REEVALUATION_LOCK_CLASS} AND objsubid = 2 AND NOT granted LIMIT 1`);
    if (row) return row.pid;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('no backend waits on a per-device re-evaluation key');
}

/** The backend of this database that waits on a lock the paused job holds; fails if `save` finishes first. */
async function waitForSaveBackend(save: Promise<unknown>, jobPid: number): Promise<number> {
  let settled = false;
  save.then(() => { settled = true; }, () => { settled = true; });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const [row] = await getTestDb().execute<{ pid: number }>(sql`SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND ${jobPid}::integer = ANY(pg_blocking_pids(pid)) ORDER BY pid LIMIT 1`);
    if (row) return row.pid;
    if (settled) throw new Error('the save finished without waiting on a lock');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the save never waited on a lock');
}

function outcome(s: PromiseSettledResult<unknown>): string {
  if (s.status === 'fulfilled') return 'ok';
  const err = s.reason as { code?: string; cause?: { code?: string } };
  return err?.cause?.code ?? err?.code ?? String(s.reason);
}

describe('the read phase', () => {
  runDb('the read phase runs in a READ ONLY transaction and takes no export lock', async () => {
    const f = await seedOrgWithDevice();
    const groups = await seedOrgGroups(f.orgId, [matching, matching, matching, notMatching, notMatching]);
    // The two non-matching groups hold a rule-added row, so the plan removes them.
    await withSystemDbAccessContext(() => db.insert(deviceGroupMemberships).values(groups.slice(3).map((group) => ({
      groupId: group.id, deviceId: f.deviceId, orgId: f.orgId, addedBy: 'dynamic_rule' as const,
    }))));

    const observed = await withSystemDbAccessContext(async () => {
      const [before] = await db.execute<{ xid: string | null }>(sql`SELECT pg_current_xact_id_if_assigned()::text AS xid`);
      await db.execute(sql`SET TRANSACTION READ ONLY`);
      const device = await readEvaluationDevice(f.deviceId);
      if (!device) throw new Error('missing device');
      const plan = await planDeviceMembershipChanges(device, groups, { collectFailures: false });
      const [locks] = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND classid = 1000201 AND objsubid = 2 AND pid = pg_backend_pid()`);
      const [after] = await db.execute<{ xid: string | null }>(sql`SELECT pg_current_xact_id_if_assigned()::text AS xid`);
      return { plan, before: before?.xid ?? null, after: after?.xid ?? null, exportLocks: locks?.n };
    });

    expect(observed.plan.changed).toBe(true);
    expect(Object.fromEntries(observed.plan.desired)).toEqual(Object.fromEntries(groups.map((group, i) =>
      [group.id, i < 3 ? 'match' : 'miss'])));
    expect(observed.exportLocks).toBe(0);
    expect(observed.before).toBeNull();
    expect(observed.after).toBeNull();
    // Nothing was written: the two rows are still there and no others were added.
    const rows = await withSystemDbAccessContext(() => db.select().from(deviceGroupMemberships).where(and(
      eq(deviceGroupMemberships.deviceId, f.deviceId), inArray(deviceGroupMemberships.groupId, groups.map((g) => g.id)))));
    expect(rows.map((row) => row.groupId).sort()).toEqual(groups.slice(3).map((g) => g.id).sort());
  }, 20000);
});

describe('jobs of one organization', () => {
  runDb('two jobs of one organization: the second finishes its read phase while the first holds the export lock', async () => {
    const f = await seedOrgWithDevice();
    const deviceB = await seedDevice(f.orgId, f.siteId);
    const groups = await seedOrgGroups(f.orgId, Array.from({ length: 10 }, () => matching));
    const paused = pauseFirstExportLock('after');
    const filterCalls = countFilterCalls();

    const jobA = runJob(f.deviceId, f.orgId);
    let jobB: Promise<unknown> | undefined;
    try {
      await waitForStart(paused.reached, jobA);
      expect(filterCalls.calls(f.deviceId)).toBe(10);
      jobB = runJob(deviceB, f.orgId);
      // B evaluates all ten groups, then waits on the lock A holds.
      const deadline = Date.now() + 5000;
      while (filterCalls.pid(deviceB) === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      await waitForBlock(filterCalls.pid(deviceB), paused.pid());
      expect(filterCalls.calls(deviceB)).toBe(10);
    } finally {
      paused.release();
    }
    const settled = await Promise.allSettled([jobA, jobB!]);
    expect(settled.map(outcome)).toEqual(['ok', 'ok']);
    const ids = groups.map((g) => g.id).sort();
    expect(await memberGroupIds(f.deviceId)).toEqual(ids);
    expect(await memberGroupIds(deviceB)).toEqual(ids);
    // A fresh whole-group evaluation of each group finds nothing to change.
    for (const g of groups) {
      const summary = await withSystemDbAccessContext(() => evaluateGroupMembership(g.id));
      expect({ added: summary.added, removed: summary.removed }).toEqual({ added: 0, removed: 0 });
    }
  }, 30000);

  runDb('the read phase holds no export lock, then the apply waits for a reader', async () => {
    const f = await seedOrgWithDevice();
    const groups = await seedOrgGroups(f.orgId, [matching, matching, matching]);
    const paused = pauseFirstExportLock('before');
    const job = runJob(f.deviceId, f.orgId);
    const readerHolding = gate();
    const readerRelease = gate();
    let readerPid = 0;
    let reader: Promise<unknown> | undefined;
    try {
      await waitForStart(paused.reached, job);
      const [held] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND classid = 1000201 AND objsubid = 2 AND pid = ${paused.pid()}`);
      expect(held?.n).toBe(0);
      // An export reader: the partner's shared lock, then the organization's shared snapshot lock.
      reader = getTestDb().transaction(async (tx) => {
        await tx.execute(sql`SELECT public.breeze_partner_export_lock_partners_shared(ARRAY[${f.partnerId}]::uuid[])`);
        await tx.execute(sql`SELECT public.breeze_partner_export_lock_orgs_shared_snapshot(ARRAY[${f.orgId}]::uuid[])`);
        const [row] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        readerPid = row!.pid;
        readerHolding.release();
        await readerRelease.promise;
      });
      await waitForStart(readerHolding.promise, reader);
      paused.release();
      await waitForBlock(paused.pid(), readerPid);
      expect(await memberGroupIds(f.deviceId)).toEqual([]);
    } finally {
      paused.release();
      readerRelease.release();
    }
    const settled = await Promise.allSettled([job, reader!]);
    expect(settled.map(outcome)).toEqual(['ok', 'ok']);
    expect(await memberGroupIds(f.deviceId)).toEqual(groups.map((g) => g.id).sort());
  }, 30000);
});

describe('one device', () => {
  runDb('same-device follow-up runs its read phase after the first job commits', async () => {
    const f = await seedOrgWithDevice();
    const [linuxGroup] = await seedOrgGroups(f.orgId, [osTypeIs('linux')]);
    const paused = pauseFirstExportLock('before');
    const filterCalls = countFilterCalls();
    const job1 = runJob(f.deviceId, f.orgId);
    let job2: Promise<unknown> | undefined;
    try {
      await waitForStart(paused.reached, job1);
      const firstJobCalls = filterCalls.calls(f.deviceId);
      expect(firstJobCalls).toBe(1);
      job2 = runJob(f.deviceId, f.orgId);
      const waiter = await waitForDeviceKeyWaiter();
      await waitForBlock(waiter, paused.pid());
      expect(filterCalls.calls(f.deviceId)).toBe(firstJobCalls);
      // A change the second job is for, committed while the first one waits.
      await withSystemDbAccessContext(() => db.update(devices).set({ osType: 'windows' }).where(eq(devices.id, f.deviceId)));
    } finally {
      paused.release();
    }
    const settled = await Promise.allSettled([job1, job2!]);
    expect(settled.map(outcome)).toEqual(['ok', 'ok']);
    // The first job added the device from its (older) read; the follow-up removed it.
    expect(await memberGroupIds(f.deviceId)).toEqual([]);
    expect((await logRows(f.deviceId)).filter((row) => row.groupId === linuxGroup!.id).map((row) => row.action).sort())
      .toEqual(['added', 'removed']);
  }, 30000);

  runDb('group reference: a group that excludes another group follows that group\'s write in the same job', async () => {
    const f = await seedOrgWithDevice();
    // The referencing group's id sorts first, so id order alone would evaluate it first.
    const [refId, baseId] = [randomUUID(), randomUUID()].sort();
    await seedOrgGroups(f.orgId, [
      { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] },
    ], [baseId!]);
    await seedOrgGroups(f.orgId, [
      { operator: 'AND', conditions: [{ field: 'groupId', operator: 'notIn', value: [baseId!] }] },
    ], [refId!]);
    // The device is linux: not in the base group, so in the referencing group.
    await withSystemDbAccessContext(() => db.insert(deviceGroupMemberships).values({
      groupId: refId!, deviceId: f.deviceId, orgId: f.orgId, addedBy: 'dynamic_rule',
    }));
    await withSystemDbAccessContext(() => db.update(devices).set({ osType: 'windows' }).where(eq(devices.id, f.deviceId)));

    await runJob(f.deviceId, f.orgId, 'device.created', []);

    expect(await memberGroupIds(f.deviceId)).toEqual([baseId]);
  }, 30000);

  runDb('move during the wait: the job writes nothing', async () => {
    const f = await seedOrgWithDevice();
    const target = await createOrganization({ partnerId: f.partnerId });
    const targetSite = await createSite({ orgId: target.id });
    const user = await createUser({ partnerId: f.partnerId, email: `mover-${randomUUID()}@example.com` });
    await seedOrgGroups(f.orgId, [matching, matching]);
    const paused = pauseFirstExportLock('before');
    const job = runJob(f.deviceId, f.orgId);
    let logsAfterMove: unknown[] = [];
    try {
      await waitForStart(paused.reached, job);
      await withSystemDbAccessContext(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
        deviceId: f.deviceId, sourceOrgId: f.orgId, targetOrgId: target.id, targetSiteId: targetSite.id,
        targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
        actor: { userId: user.id, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
      })));
      logsAfterMove = await logRows(f.deviceId);
    } finally {
      paused.release();
    }
    await expect(job).resolves.toMatchObject({ evaluated: true });
    expect(await memberGroupIds(f.deviceId)).toEqual([]);
    expect(await logRows(f.deviceId)).toEqual(logsAfterMove);
    // The job asked only for the organization it planned in, never the new one.
    expect(paused.orgIds).toEqual([f.orgId]);
  }, 30000);

  runDb('filter saved during the wait: the save waits for the job, and membership follows the saved filter', async () => {
    const f = await seedOrgWithDevice();
    const [saved, other] = await seedOrgGroups(f.orgId, [matching, matching]);
    const paused = pauseFirstExportLock('before');
    const job = runJob(f.deviceId, f.orgId);
    let save: ReturnType<typeof updateOrgDeviceGroup> | undefined;
    try {
      await waitForStart(paused.reached, job);
      // The job holds the saved group's membership key from before its read
      // phase (#13917): the save waits for it instead of committing between
      // the job's read and its write.
      save = withSystemDbAccessContext(() => updateOrgDeviceGroup({ ...saved!, orgId: f.orgId }, { filterConditions: notMatching }));
      await waitForSaveBackend(save, paused.pid());
    } finally {
      paused.release();
    }
    await expect(job).resolves.toMatchObject({ evaluated: true });
    await expect(save).resolves.toMatchObject({ ok: true });
    expect(await memberGroupIds(f.deviceId)).toEqual([other!.id]);
  }, 30000);

  runDb('a row added by another writer during the wait is neither inserted twice nor logged by the job', async () => {
    const f = await seedOrgWithDevice();
    const [group] = await seedOrgGroups(f.orgId, [matching]);
    const paused = pauseFirstExportLock('before');
    const job = runJob(f.deviceId, f.orgId);
    try {
      await waitForStart(paused.reached, job);
      await withSystemDbAccessContext(() => db.insert(deviceGroupMemberships).values({
        groupId: group!.id, deviceId: f.deviceId, orgId: f.orgId, addedBy: 'manual',
      }));
    } finally {
      paused.release();
    }
    await expect(job).resolves.toMatchObject({ evaluated: true });
    const rows = await withSystemDbAccessContext(() => db.select().from(deviceGroupMemberships)
      .where(eq(deviceGroupMemberships.deviceId, f.deviceId)));
    expect(rows.map((row) => [row.groupId, row.addedBy])).toEqual([[group!.id, 'manual']]);
    expect(await logRows(f.deviceId)).toEqual([]);
  }, 30000);

  runDb('pin during the wait: the pinned row survives and is not logged as removed', async () => {
    const f = await seedOrgWithDevice();
    const [group] = await seedOrgGroups(f.orgId, [notMatching]);
    await withSystemDbAccessContext(() => db.insert(deviceGroupMemberships).values({
      groupId: group!.id, deviceId: f.deviceId, orgId: f.orgId, addedBy: 'dynamic_rule',
    }));
    const paused = pauseFirstExportLock('before');
    const job = runJob(f.deviceId, f.orgId);
    try {
      await waitForStart(paused.reached, job);
      await withSystemDbAccessContext(() => pinDeviceToGroup(group!.id, f.deviceId, true, f.orgId));
    } finally {
      paused.release();
    }
    await expect(job).resolves.toMatchObject({ evaluated: true });
    const rows = await withSystemDbAccessContext(() => db.select().from(deviceGroupMemberships)
      .where(and(eq(deviceGroupMemberships.deviceId, f.deviceId), eq(deviceGroupMemberships.groupId, group!.id))));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.isPinned).toBe(true);
    expect((await logRows(f.deviceId)).filter((row) => row.action === 'removed')).toEqual([]);
  }, 30000);

  runDb('peripheral enqueue starts after commit, once', async () => {
    const f = await seedOrgWithDevice();
    await seedOrgGroups(f.orgId, [matching, matching, matching, matching, matching]);
    const seen: Array<{ deviceId: string; reason: string; members: number }> = [];
    vi.spyOn(peripheralJobs, 'schedulePeripheralPolicyDevice').mockImplementation(async (deviceId, reason) => {
      const [row] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n
        FROM device_group_memberships WHERE device_id = ${deviceId}`);
      seen.push({ deviceId, reason: String(reason), members: row!.n });
      return 'job';
    });
    await runJob(f.deviceId, f.orgId);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    // Give any second request a chance to show up before asserting there is none.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(seen).toEqual([{ deviceId: f.deviceId, reason: 'dynamic_membership_changed', members: 5 }]);
  }, 30000);
});
