/**
 * An organization group save and a per-device group re-evaluation job of the
 * same organization are ordered by the group's (group, organization) advisory
 * key (#13917): the job holds it shared for each candidate group, from before
 * its read phase until it commits; a save holds it exclusively for the saved
 * group and every group that references it, from before it reads any
 * membership until it commits. So a job's result is never computed from a
 * rule, or from a referenced group's membership, that a save replaces before
 * the job commits.
 *
 * Real Postgres. No sleeps order anything: a transaction is held at its first
 * write by a row lock the test takes on the device (`holdDeviceRow`), and the
 * test waits until the other party blocks on a lock (`blockedOn`).
 */
import './setup';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { NoopLogger } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups } from '../../db/schema';
import { runDeviceGroupReevaluationJob, shutdownDeviceGroupJobs, type DeviceGroupReevaluationEventType } from '../../jobs/deviceGroupJobs';
import { shutdownPeripheralJobs } from '../../jobs/peripheralJobs';
import { closeRedis } from '../../services/redis';
import { ERROR_CODES } from '@breeze/shared';
import { extractFieldsFromFilter, type FilterConditionGroup } from '../../services/filterEngine';
import { createConvertedOrgDeviceGroup, updateOrgDeviceGroup } from '../../services/deviceGroupSave';
import { acquireGroupOrgMembershipLocks } from '../../services/deviceGroupOwnership';
import { evaluateGroupMembership } from '../../services/groupMembership';
import { evaluateOrgGroupUnderRowLock } from '../../services/orgGroupEvaluation';
import { createOrganization, createPartner, createSite } from './db-utils';
import { gate, seedDevice } from './partnerDeviceGroupEvaluation.helpers';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await shutdownDeviceGroupJobs(); await shutdownPeripheralJobs(); await closeRedis(); });

/** The seeded device is `srv-partner`, linux. */
const matching: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'srv-' }] };
const notMatching: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'nope-' }] };
const inGroupOnLinux = (groupId: string): FilterConditionGroup => ({ operator: 'AND', conditions: [
  { field: 'groupId', operator: 'in', value: [groupId] },
  { field: 'osType', operator: 'equals', value: 'linux' },
] });

async function seedOrgWithDevice() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const deviceId = await seedDevice(org.id, site.id);
  return { orgId: org.id, siteId: site.id, deviceId };
}

async function seedOrgGroup(orgId: string, filter: FilterConditionGroup, name = 'Ordering') {
  const [group] = await withSystemDbAccessContext(() => db.insert(deviceGroups).values({
    orgId, name, type: 'dynamic', filterConditions: filter, filterFieldsUsed: [...new Set(extractFieldsFromFilter(filter))],
  }).returning());
  if (!group) throw new Error('missing group');
  return { ...group, orgId };
}

async function addRuleRow(groupId: string, deviceId: string, orgId: string) {
  await withSystemDbAccessContext(() => db.insert(deviceGroupMemberships).values({ groupId, deviceId, orgId, addedBy: 'dynamic_rule' }));
}

async function memberGroupIds(deviceId: string) {
  const rows = await withSystemDbAccessContext(() => db.select({ groupId: deviceGroupMemberships.groupId })
    .from(deviceGroupMemberships).where(eq(deviceGroupMemberships.deviceId, deviceId)));
  return rows.map((row) => row.groupId).sort();
}

/** Exactly what the BullMQ worker runs for one job. */
function runJob(deviceId: string, orgId: string, changedFields: string[], eventType: DeviceGroupReevaluationEventType = 'device.updated') {
  return runDeviceGroupReevaluationJob({
    type: 'group-reevaluation', deviceId, orgId, eventType, changedFields, reason: 'save-job-ordering-test', queuedAt: new Date().toISOString(),
  });
}

/**
 * Holds the device row FOR UPDATE on its own connection. A membership write
 * for the device (its foreign key check, or the statement trigger that stamps
 * the device's export watermark) waits on it, so whoever writes the device's
 * membership first is held right before that write, with every lock it took
 * before it.
 */
async function holdDeviceRow(deviceId: string) {
  const held = gate();
  const release = gate();
  let pid = 0;
  const done = getTestDb().transaction(async (tx) => {
    const [row] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
    pid = row!.pid;
    await tx.execute(sql`SELECT id FROM devices WHERE id = ${deviceId} FOR UPDATE`);
    held.release();
    await release.promise;
  });
  await held.promise;
  return { pid, release: release.release, done };
}

/**
 * The backend (other than `known`) that waits on a lock `blocker` holds.
 * Rejects if `operation` settles first: it never reached the wait.
 */
async function blockedOn(blocker: number, operation: Promise<unknown>, known: readonly number[] = []): Promise<number> {
  let settled = false;
  operation.then(() => { settled = true; }, () => { settled = true; });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const rows = await getTestDb().execute<{ pid: number }>(sql`SELECT pid FROM pg_stat_activity
      WHERE ${blocker}::integer = ANY(pg_blocking_pids(pid)) ORDER BY pid`);
    const pid = rows.map((row) => row.pid).find((candidate) => !known.includes(candidate));
    if (pid !== undefined) return pid;
    if (settled) throw new Error(`the operation finished without waiting on backend ${blocker}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no backend waits on backend ${blocker}`);
}

function outcome(s: PromiseSettledResult<unknown>): string {
  if (s.status === 'fulfilled') return 'ok';
  const err = s.reason as { code?: string; cause?: { code?: string } };
  return err?.cause?.code ?? err?.code ?? String(s.reason);
}

describe('organization group save and per-device job ordering', () => {
  runDb('a save that changes no members waits for a job that read the old rule; the job\'s result does not stay', async () => {
    const f = await seedOrgWithDevice();
    // The device matches the rule and is not a member yet: the job adds it.
    const group = await seedOrgGroup(f.orgId, matching);
    const holder = await holdDeviceRow(f.deviceId);
    const job = runJob(f.deviceId, f.orgId, ['hostname']);
    let save: Promise<Awaited<ReturnType<typeof updateOrgDeviceGroup>>> | undefined;
    let saveWaitedForJob = false;
    try {
      // The job has read the rule and computed its result, and waits right
      // before writing it.
      const jobPid = await blockedOn(holder.pid, job);
      // The new rule leaves the device out. Against the committed rows (no
      // member) the save's own evaluation changes nothing.
      save = withSystemDbAccessContext(() => updateOrgDeviceGroup(group, { filterConditions: notMatching }));
      saveWaitedForJob = await Promise.race([
        save.then(() => false),
        blockedOn(jobPid, save).then(() => true),
      ]);
    } finally {
      holder.release();
      await holder.done;
    }
    await expect(job).resolves.toMatchObject({ evaluated: true });
    await expect(save).resolves.toMatchObject({ ok: true });
    // The membership follows the saved rule.
    expect(await memberGroupIds(f.deviceId)).toEqual([]);
    expect(saveWaitedForJob).toBe(true);
  }, 30000);

  runDb('a job evaluating a group that references the saved group waits for the save, then reads its new members', async () => {
    const f = await seedOrgWithDevice();
    const base = await seedOrgGroup(f.orgId, matching, 'Base');
    await seedOrgGroup(f.orgId, inGroupOnLinux(base.id), 'Referencing');
    // The device is in the base group. Its osType has just become linux, so
    // its job (osType changed) evaluates the referencing group only, and the
    // base group is not one of its candidates.
    await addRuleRow(base.id, f.deviceId, f.orgId);
    const holder = await holdDeviceRow(f.deviceId);
    const save = withSystemDbAccessContext(() => updateOrgDeviceGroup(base, { filterConditions: notMatching }));
    let job: ReturnType<typeof runJob> | undefined;
    try {
      // The save removes the device from the base group and waits right before that write.
      const savePid = await blockedOn(holder.pid, save);
      job = runJob(f.deviceId, f.orgId, ['osType']);
      await blockedOn(savePid, job);
    } finally {
      holder.release();
      await holder.done;
    }
    await expect(save).resolves.toMatchObject({ ok: true });
    await expect(job).resolves.toMatchObject({ evaluated: true });
    // Out of the base group, so out of the group that requires it.
    expect(await memberGroupIds(f.deviceId)).toEqual([]);
  }, 30000);

  /**
   * A save of a group another group references, a job of a device in both and
   * the whole-group sweep of the referencing group, with each one first to
   * reach its first membership write (held there) while the other two queue
   * behind it. All three finish, none fails on a deadlock, and the membership
   * equals a fresh evaluation of both groups.
   */
  for (const first of ['job', 'save', 'sweep'] as const) {
    runDb(`save, job and whole-group sweep of one organization: ${first} first, no deadlock`, async () => {
      const f = await seedOrgWithDevice();
      const other = await seedDevice(f.orgId, f.siteId);
      const base = await seedOrgGroup(f.orgId, matching, 'Base');
      const referencing = await seedOrgGroup(f.orgId, inGroupOnLinux(base.id), 'Referencing');
      // Members before: both devices in the base group, neither in the
      // referencing group yet (both are linux), so whichever party runs first
      // writes the held device's membership: the job and the sweep add it to
      // the referencing group, the save removes it from the base group.
      await addRuleRow(base.id, f.deviceId, f.orgId);
      await addRuleRow(base.id, other, f.orgId);
      const holder = await holdDeviceRow(f.deviceId);
      const start = {
        job: () => runJob(f.deviceId, f.orgId, [], 'device.created'),
        // Leaves both devices out of the base group, so the save changes members.
        save: () => withSystemDbAccessContext(() => updateOrgDeviceGroup(base, { filterConditions: notMatching })),
        sweep: () => evaluateOrgGroupUnderRowLock(referencing.id),
      };
      const order = [first, ...(['job', 'save', 'sweep'] as const).filter((party) => party !== first)];
      const running: Promise<unknown>[] = [];
      const pids: number[] = [holder.pid];
      try {
        for (const [index, party] of order.entries()) {
          const operation = start[party]();
          running.push(operation);
          // The first party waits on the held device row. Each later one is
          // started once the one before it waits on something, so it arrives
          // while every lock taken before it is still held.
          if (index === 0) pids.push(await blockedOn(holder.pid, operation));
          else pids.push(await waitingBackend(operation, pids));
        }
      } finally {
        holder.release();
        await holder.done;
      }
      const settled = await Promise.allSettled(running);
      expect(settled.map(outcome)).toEqual(['ok', 'ok', 'ok']);
      for (const result of settled) {
        if (result.status === 'fulfilled' && result.value && typeof result.value === 'object' && 'ok' in result.value) {
          expect(result.value).toMatchObject({ ok: true });
        }
      }
      // Nothing is left to change: a fresh evaluation of each group writes nothing.
      for (const groupId of [base.id, referencing.id]) {
        const fresh = await withSystemDbAccessContext(() => evaluateGroupMembership(groupId));
        expect({ groupId, added: fresh.added, removed: fresh.removed }).toEqual({ groupId, added: 0, removed: 0 });
      }
      expect(await memberGroupIds(f.deviceId)).toEqual([]);
      expect(await memberGroupIds(other)).toEqual([]);
    }, 60000);
  }
});

describe('(group, org) membership keys', () => {
  /** Holds one (group, org) key exclusively on its own connection until released. */
  async function holdKey(groupId: string, orgId: string) {
    const held = gate();
    const release = gate();
    let pid = 0;
    const done = getTestDb().transaction(async (tx) => {
      const [row] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      pid = row!.pid;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`device_group_membership:${groupId}:${orgId}`}, 0))`);
      held.release();
      await release.promise;
    });
    await held.promise;
    return { pid, release: release.release, done };
  }

  runDb('one statement takes the keys in ascending bigint order: a waiter holds exactly the keys below the one it waits for', async () => {
    const orgId = randomUUID();
    const pairs = Array.from({ length: 5 }, () => ({ groupId: randomUUID(), orgId }));
    const keys = await getTestDb().execute<{ group_id: string; key: string }>(sql`SELECT group_id::text,
      hashtextextended('device_group_membership:' || group_id::text || ':' || ${orgId}, 0)::text AS key
      FROM unnest(${sql.raw(`ARRAY[${pairs.map((p) => `'${p.groupId}'`).join(',')}]::uuid[]`)}) AS group_id`);
    const sorted = [...keys].sort((a, b) => (BigInt(a.key) < BigInt(b.key) ? -1 : 1));
    const middle = sorted[2]!;
    const holder = await holdKey(middle.group_id, orgId);
    let waiterPid = 0;
    const waiter = withSystemDbAccessContext(async () => {
      waiterPid = (await db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;
      await acquireGroupOrgMembershipLocks(pairs, 'shared');
    });
    try {
      await blockedOn(holder.pid, waiter);
      // Single-bigint advisory keys: high 32 bits in classid, low 32 in objid, objsubid 1.
      const held = await getTestDb().execute<{ key: string; granted: boolean }>(sql`SELECT
          ((l.classid::bigint << 32) | l.objid::bigint)::text AS key, l.granted
        FROM pg_locks l WHERE l.pid = ${waiterPid} AND l.locktype = 'advisory' AND l.objsubid = 1`);
      const asSigned = (raw: string) => BigInt.asIntN(64, BigInt(raw)).toString();
      expect(held.filter((row) => row.granted).map((row) => asSigned(row.key)).sort())
        .toEqual(sorted.slice(0, 2).map((row) => row.key).sort());
      expect(held.filter((row) => !row.granted).map((row) => asSigned(row.key))).toEqual([middle.key]);
    } finally {
      holder.release();
      await holder.done;
    }
    await waiter;
  }, 30000);

  runDb('a saved-filter conversion does not wait for a held key: it answers retry and writes nothing', async () => {
    const f = await seedOrgWithDevice();
    const id = randomUUID();
    // A re-evaluation job evaluating a group with this id holds its key shared.
    const holder = await holdKey(id, f.orgId);
    try {
      const result = await withSystemDbAccessContext(() => createConvertedOrgDeviceGroup({
        id, orgId: f.orgId, partnerId: null, name: 'Converted', description: null, createdBy: null,
        createdAt: new Date(), updatedAt: new Date(), filterConditions: matching,
      }));
      expect(result).toMatchObject({ ok: false, refusal: { status: 409, body: { code: ERROR_CODES.GROUP_SAVE_RETRY } } });
    } finally {
      holder.release();
      await holder.done;
    }
    const rows = await withSystemDbAccessContext(() => db.select({ id: deviceGroups.id }).from(deviceGroups).where(eq(deviceGroups.id, id)));
    expect(rows).toEqual([]);
    expect(await memberGroupIds(f.deviceId)).toEqual([]);
  }, 30000);
});

describe('what the keys cost a job', () => {
  /** Every statement drizzle sends while `run` runs (each one is logged to the session's logger first). */
  async function statementsOf(run: () => Promise<unknown>): Promise<string[]> {
    const statements: string[] = [];
    const spy = vi.spyOn(NoopLogger.prototype, 'logQuery').mockImplementation((...args: unknown[]) => { statements.push(String(args[0])); });
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return statements;
  }

  async function jobStatements(groupCount: number) {
    const f = await seedOrgWithDevice();
    for (let i = 0; i < groupCount; i += 1) await seedOrgGroup(f.orgId, i % 2 === 0 ? matching : notMatching, `Cost ${i}`);
    // Rows as the rules say, so the job's plan changes nothing and it writes nothing.
    await withSystemDbAccessContext(async () => {
      const groups = await db.select({ id: deviceGroups.id }).from(deviceGroups).where(eq(deviceGroups.orgId, f.orgId));
      for (const { id } of groups) await evaluateGroupMembership(id);
    });
    return statementsOf(() => runJob(f.deviceId, f.orgId, ['hostname']));
  }

  runDb('a job takes every candidate\'s key in one statement and reads the candidates once more, whatever the number of groups', async () => {
    const few = await jobStatements(3);
    const many = await jobStatements(20);
    const keyStatements = (statements: string[]) => statements.filter((q) => q.includes('pg_advisory_xact_lock_shared'));
    expect(keyStatements(few)).toHaveLength(1);
    expect(keyStatements(many)).toHaveLength(1);
    // 3 and 20 groups fit one filter chunk: the same statements, whatever the count.
    expect(many.length).toBe(few.length);
    // Pinned at 12: the access context, the job's org read, the device key,
    // the device read, discovery, the keys, the candidate refresh, the
    // membership read, and the filter chunk with its three statement-timeout
    // statements. The keys and the refresh are #13917's two; before it an
    // org-only job issued 10.
    expect(many).toHaveLength(12);
  }, 60000);
});

/** A new backend (not in `known`) that is waiting on any lock, started by `operation`. */
async function waitingBackend(operation: Promise<unknown>, known: readonly number[]): Promise<number> {
  let settled = false;
  operation.then(() => { settled = true; }, () => { settled = true; });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const rows = await getTestDb().execute<{ pid: number }>(sql`SELECT pid FROM pg_stat_activity
      WHERE cardinality(pg_blocking_pids(pid)) > 0 ORDER BY pid`);
    const pid = rows.map((row) => row.pid).find((candidate) => !known.includes(candidate));
    if (pid !== undefined) return pid;
    if (settled) throw new Error('the operation finished without waiting on a lock');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the operation never waited on a lock');
}
