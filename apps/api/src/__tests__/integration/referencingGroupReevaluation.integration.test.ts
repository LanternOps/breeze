/**
 * A dynamic group whose rule references another group ("is a member of group
 * A") follows the device when a per-device re-evaluation job changes the
 * device's membership of A (#13918), driven through the real job
 * (`runDeviceGroupReevaluationJob`) against real Postgres under the
 * unprivileged app role.
 *
 * The referencing groups' own fields never overlap the job's changed fields,
 * so they are not field candidates: the job adds them because a membership
 * they read changed, evaluates them after that membership is written, follows
 * references transitively up to MAX_DEPENDENT_GROUP_WALK groups, and stops on
 * a stored reference cycle.
 *
 * Coverage:
 *   1. B = "member of A": the device joins A and B in one job, then leaves both.
 *   2. B = "not a member of A": leaving A adds the device to B.
 *   3. The write phase finds the plan stale (A saved meanwhile): B still follows.
 *   4. A field candidate that references a group added by reference is
 *      evaluated after that group is written.
 *   5. A chain of MAX_DEPENDENT_GROUP_WALK groups, each referencing the one
 *      before it, all follow in one job; a group one past the bound does not,
 *      and the job logs that it stopped.
 *   6. A stored reference cycle among referencing groups terminates.
 *   7. An organization group whose stored rule references a partner-wide
 *      group follows that group; a partner-wide group is never added by
 *      reference.
 *   8. Statement-count pin: a job that changes no membership issues the same
 *      statements whether or not a group references the field candidate.
 *   9. A field candidate whose answer changes and that references a group
 *      added by reference is deferred with it: its read-phase answer is not
 *      written. Also when the plan is stale under the export lock, when
 *      another group references that candidate, when the candidate and
 *      the reached group form a stored cycle, when the group is reached two
 *      references away, and when the walk stops at MAX_DEPENDENT_GROUP_WALK.
 * The keys a job holds for the groups it adds, and saves interleaved with it,
 * are covered in deviceGroupSaveJobOrdering.integration.test.ts.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { PostgresJsPreparedQuery } from 'drizzle-orm/postgres-js/session';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import { runDeviceGroupReevaluationJob, shutdownDeviceGroupJobs } from '../../jobs/deviceGroupJobs';
import { extractFieldsFromFilter, type FilterConditionGroup } from '../../services/filterEngine';
import { MAX_DEPENDENT_GROUP_WALK } from '../../services/groupFilterRefs';
import * as ownership from '../../services/deviceGroupOwnership';
import { closeRedis } from '../../services/redis';
import { createOrganization, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await shutdownDeviceGroupJobs(); await closeRedis(); });

const HOSTNAME_SRV: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'hostname', operator: 'startsWith', value: 'srv-' }],
};

const memberOf = (...groupIds: string[]): FilterConditionGroup => ({
  operator: 'OR',
  conditions: groupIds.map((id) => ({ field: 'groupId', operator: 'equals', value: id })),
});

type Owner = { orgId: string } | { partnerId: string };

/** Inserted directly, as stored rows: a save would refuse some of these rules. */
async function seedGroup(owner: Owner, filter: FilterConditionGroup, id: string = randomUUID()): Promise<string> {
  await withSystemDbAccessContext(() => db.insert(deviceGroups).values({
    id,
    ...('orgId' in owner ? { orgId: owner.orgId, partnerId: null } : { orgId: null, partnerId: owner.partnerId }),
    name: `dyn ${id.slice(0, 8)}`,
    type: 'dynamic',
    filterConditions: filter,
    filterFieldsUsed: extractFieldsFromFilter(filter),
  }));
  return id;
}

async function seedDevice(orgId: string, siteId: string, hostname: string): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [row] = await db.insert(devices).values({
      orgId, siteId, agentId: `agent-${randomUUID()}`, hostname,
      osType: 'windows', osVersion: '10', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
    }).returning({ id: devices.id });
    return row!.id;
  });
}

async function setHostname(deviceId: string, hostname: string): Promise<void> {
  await withSystemDbAccessContext(() => db.update(devices).set({ hostname }).where(eq(devices.id, deviceId)));
}

/** The groups among `groupIds` the device has a row in. */
async function memberships(deviceId: string, groupIds: string[]): Promise<Set<string>> {
  const rows = await withSystemDbAccessContext(() => db.select({ groupId: deviceGroupMemberships.groupId })
    .from(deviceGroupMemberships)
    .where(and(eq(deviceGroupMemberships.deviceId, deviceId), inArray(deviceGroupMemberships.groupId, groupIds))));
  return new Set(rows.map((row) => row.groupId));
}

async function runHostnameJob(deviceId: string, orgId: string) {
  return runDeviceGroupReevaluationJob({
    type: 'group-reevaluation', deviceId, orgId, eventType: 'device.updated',
    changedFields: ['hostname'], reason: 'test', queuedAt: new Date().toISOString(),
  });
}

describe('groups that reference a group follow its membership changes (#13918)', () => {
  runDb('B = member of A: the device joins A and B in one job, and leaves both in one job', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    const b = await seedGroup({ orgId }, memberOf(a));
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [a, b])).toEqual(new Set([a, b]));

    await setHostname(deviceId, 'wks-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [a, b])).toEqual(new Set());
  }, 30_000);

  runDb('B = not a member of A: leaving A adds the device to B, and joining A removes it', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    const b = await seedGroup({ orgId }, {
      operator: 'AND', conditions: [{ field: 'groupId', operator: 'notEquals', value: a }],
    });
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [a, b])).toEqual(new Set([a]));

    await setHostname(deviceId, 'wks-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [a, b])).toEqual(new Set([b]));

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [a, b])).toEqual(new Set([a]));
  }, 30_000);

  runDb('a group added by reference follows when the plan is stale under the export lock', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    const b = await seedGroup({ orgId }, memberOf(a));
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');
    // A save of A (same rule, new revision) commits after the read phase,
    // before the job's export lock: the recheck finds A changed.
    const realExportLock = ownership.acquireMembershipExportOrgLock;
    let stale = 0;
    vi.spyOn(ownership, 'acquireMembershipExportOrgLock').mockImplementation(async (lockedOrgId) => {
      if (stale++ === 0) {
        await getTestDb().execute(sql`UPDATE device_groups SET filter_revision = filter_revision + 1 WHERE id = ${a}`);
      }
      await realExportLock(lockedOrgId);
    });

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(stale).toBeGreaterThan(0);
    expect(await memberships(deviceId, [a, b])).toEqual(new Set([a, b]));
  }, 30_000);

  runDb('a field candidate that references a group added by reference is evaluated after that group', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    const e = await seedGroup({ orgId }, memberOf(a));
    // P reads hostname, so it is a field candidate; it also reads E, which is not.
    const p = await seedGroup({ orgId }, {
      operator: 'AND',
      conditions: [...HOSTNAME_SRV.conditions, { field: 'groupId', operator: 'equals', value: e }],
    });
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');
    const tryShared = vi.spyOn(ownership, 'tryAcquireGroupOrgMembershipLocksShared');

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [a, e, p])).toEqual(new Set([a, e, p]));
    // Only E's key is tried: P is a field candidate, whose key the job holds already.
    expect(tryShared.mock.calls.map(([pairs]) => pairs.map((pair) => pair.groupId))).toEqual([[e]]);
  }, 30_000);

  /** C reads hostname (a field candidate) and "not a member of R"; R = member of A is not a candidate. */
  const srvNotMemberOf = (id: string): FilterConditionGroup => ({
    operator: 'AND',
    conditions: [...HOSTNAME_SRV.conditions, { field: 'groupId', operator: 'notEquals', value: id }],
  });

  runDb('a field candidate whose answer changes and that references a group added by reference is deferred with it', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    const r = await seedGroup({ orgId }, memberOf(a));
    const c = await seedGroup({ orgId }, srvNotMemberOf(r));
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');
    const tryShared = vi.spyOn(ownership, 'tryAcquireGroupOrgMembershipLocksShared');

    // In the read phase C matches (the device is not yet in R); once A and
    // then R are written, it does not.
    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [a, r, c])).toEqual(new Set([a, r]));
    // Only R's key is tried: C is a field candidate, whose key the job holds already.
    expect(tryShared.mock.calls.map(([pairs]) => pairs.map((pair) => pair.groupId))).toEqual([[r]]);

    await setHostname(deviceId, 'wks-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [a, r, c])).toEqual(new Set());
  }, 30_000);

  runDb('such a deferred field candidate follows when the plan is stale under the export lock', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    const r = await seedGroup({ orgId }, memberOf(a));
    const c = await seedGroup({ orgId }, srvNotMemberOf(r));
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');
    // A save of A (same rule, new revision) commits after the read phase,
    // before the job's export lock: the recheck finds A changed and evaluates
    // A and the groups that reference it again, C deferred after R. The
    // recheck defers C on its own (R is still to be written), so this passes
    // without the walk moving C too: it pins that the moved C, already
    // deferred when the recheck runs, still ends after R on this path.
    const realExportLock = ownership.acquireMembershipExportOrgLock;
    let stale = 0;
    vi.spyOn(ownership, 'acquireMembershipExportOrgLock').mockImplementation(async (lockedOrgId) => {
      if (stale++ === 0) {
        await getTestDb().execute(sql`UPDATE device_groups SET filter_revision = filter_revision + 1 WHERE id = ${a}`);
      }
      await realExportLock(lockedOrgId);
    });

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(stale).toBeGreaterThan(0);
    expect(await memberships(deviceId, [a, r, c])).toEqual(new Set([a, r]));
  }, 30_000);

  runDb('a group that references such a deferred field candidate follows its deferred answer', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    const r = await seedGroup({ orgId }, memberOf(a));
    const c = await seedGroup({ orgId }, srvNotMemberOf(r));
    const d = await seedGroup({ orgId }, memberOf(c));
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [a, r, c, d])).toEqual(new Set([a, r]));
  }, 30_000);

  runDb('a changed field candidate in a stored cycle with a group added by reference is evaluated in cycle order', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    // A cycle is entered at its lowest id; R < C makes the order A, R, then C.
    const [r, c] = [randomUUID(), randomUUID()].sort() as [string, string];
    // R = member of A or C; C = hostname srv- and not a member of R. Saves refuse a cycle; a stored one can exist.
    await seedGroup({ orgId }, memberOf(a, c), r);
    await seedGroup({ orgId }, srvNotMemberOf(r), c);
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    // R joins through A; C, evaluated after R, then misses.
    expect(await memberships(deviceId, [a, r, c])).toEqual(new Set([a, r]));
  }, 30_000);

  runDb('a changed field candidate that references a group reached two references away is deferred after it', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    const r1 = await seedGroup({ orgId }, memberOf(a));
    const r2 = await seedGroup({ orgId }, memberOf(r1));
    const c = await seedGroup({ orgId }, srvNotMemberOf(r2));
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [a, r1, r2, c])).toEqual(new Set([a, r1, r2]));
  }, 30_000);

  runDb(`a changed field candidate is deferred after a reached group when more than ${MAX_DEPENDENT_GROUP_WALK} groups reference the changed one`, async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    // One more group than the bound references A, so the walk stops while
    // groups it reached are still to be scanned for the groups that reference them.
    const fan: string[] = [];
    for (let i = 0; i <= MAX_DEPENDENT_GROUP_WALK; i++) fan.push(await seedGroup({ orgId }, memberOf(a)));
    // C misses when the device is in either of two of them: at least one is reached.
    const c = await seedGroup({ orgId }, {
      operator: 'AND',
      conditions: [...HOSTNAME_SRV.conditions,
        { field: 'groupId', operator: 'notEquals', value: fan[0]! },
        { field: 'groupId', operator: 'notEquals', value: fan[1]! }],
    });
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    const joined = await memberships(deviceId, [a, ...fan, c]);
    expect(joined.has(a)).toBe(true);
    expect(joined.has(fan[0]!) || joined.has(fan[1]!)).toBe(true);
    expect(fan.filter((id) => joined.has(id))).toHaveLength(MAX_DEPENDENT_GROUP_WALK);
    expect(joined.has(c)).toBe(false);
    expect(warn.mock.calls.some(([message]) => String(message).includes(deviceId))).toBe(true);
  }, 120_000);

  runDb(`a chain of ${MAX_DEPENDENT_GROUP_WALK} referencing groups follows in one job; one past the bound does not`, async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    const chain: string[] = [];
    for (let i = 0; i <= MAX_DEPENDENT_GROUP_WALK; i++) chain.push(await seedGroup({ orgId }, memberOf(chain[i - 1] ?? a)));
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    const joined = await memberships(deviceId, [a, ...chain]);
    expect(joined).toEqual(new Set([a, ...chain.slice(0, MAX_DEPENDENT_GROUP_WALK)]));
    expect(joined.has(chain[MAX_DEPENDENT_GROUP_WALK]!)).toBe(false);
    expect(warn.mock.calls.some(([message]) => String(message).includes(deviceId))).toBe(true);

    warn.mockClear();
    await setHostname(deviceId, 'wks-1');
    await runHostnameJob(deviceId, orgId);
    // The one past the bound has no row to remove; every row the chain gained is removed.
    expect(await memberships(deviceId, [a, ...chain])).toEqual(new Set());
  }, 120_000);

  runDb('a stored reference cycle among referencing groups terminates', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const a = await seedGroup({ orgId }, HOSTNAME_SRV);
    // A cycle is entered at its lowest id; B < C makes the order B, then C.
    const [b, c] = [randomUUID(), randomUUID()].sort() as [string, string];
    // B = member of A or C; C = member of B. Saves refuse a cycle; a stored one can exist.
    await seedGroup({ orgId }, memberOf(a, c), b);
    await seedGroup({ orgId }, memberOf(b), c);
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [a, b, c])).toEqual(new Set([a, b, c]));
  }, 30_000);

  runDb('an organization group referencing a partner-wide group follows it; a partner-wide group is never added by reference', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const partnerId = env.partner.id;
    const partnerSrv = await seedGroup({ partnerId }, HOSTNAME_SRV);
    const orgRefPartner = await seedGroup({ orgId }, memberOf(partnerSrv));
    const orgSrv = await seedGroup({ orgId }, HOSTNAME_SRV);
    const partnerRefOrg = await seedGroup({ partnerId }, memberOf(orgSrv));
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [partnerSrv, orgRefPartner, orgSrv, partnerRefOrg]))
      .toEqual(new Set([partnerSrv, orgRefPartner, orgSrv]));
  }, 30_000);

  runDb('a group of another organization that references the same partner-wide group is not added, and its key is not tried', async () => {
    const env = await setupTestEnvironment();
    const orgId = env.organization.id;
    const partnerId = env.partner.id;
    const sibling = await createOrganization({ partnerId });
    const partnerSrv = await seedGroup({ partnerId }, HOSTNAME_SRV);
    const ownRef = await seedGroup({ orgId }, memberOf(partnerSrv));
    const siblingRef = await seedGroup({ orgId: sibling.id }, memberOf(partnerSrv));
    const deviceId = await seedDevice(orgId, env.site.id, 'wks-1');
    const tryShared = vi.spyOn(ownership, 'tryAcquireGroupOrgMembershipLocksShared');

    await setHostname(deviceId, 'srv-1');
    await runHostnameJob(deviceId, orgId);
    expect(await memberships(deviceId, [partnerSrv, ownRef, siblingRef])).toEqual(new Set([partnerSrv, ownRef]));
    expect(tryShared.mock.calls.flatMap(([pairs]) => pairs)).toEqual([{ groupId: ownRef, orgId }]);
  }, 30_000);

  runDb('a job that changes no membership issues no added statements when a group references a candidate', async () => {
    /** The statements the job sends through drizzle, for an org with A only or with A and B = member of A. */
    const count = async (withReference: boolean) => {
      const env = await setupTestEnvironment();
      const orgId = env.organization.id;
      const a = await seedGroup({ orgId }, HOSTNAME_SRV);
      const b = withReference ? await seedGroup({ orgId }, memberOf(a)) : null;
      const deviceId = await seedDevice(orgId, env.site.id, 'srv-1');
      await runHostnameJob(deviceId, orgId);
      expect(await memberships(deviceId, b ? [a, b] : [a])).toEqual(new Set(b ? [a, b] : [a]));

      // Same hostname prefix: nothing changes for A, so nothing changes for B.
      await setHostname(deviceId, 'srv-2');
      const execute = vi.spyOn(PostgresJsPreparedQuery.prototype, 'execute');
      await runHostnameJob(deviceId, orgId);
      const statements = execute.mock.contexts.map((query) => (query as unknown as { queryString: string }).queryString);
      execute.mockRestore();
      expect(await memberships(deviceId, b ? [a, b] : [a])).toEqual(new Set(b ? [a, b] : [a]));
      return statements;
    };
    const without = await count(false);
    const withReference = await count(true);
    expect(without.length).toBeGreaterThan(0);
    // The same statements, and the groups are read twice: by the field-candidate
    // query and by the refresh under the candidates' keys (#13917); never by
    // the referencing-rule read, and no try-lock statement is issued.
    expect(withReference).toEqual(without);
    expect(withReference.filter((query) => query.includes('from "device_groups"'))).toHaveLength(2);
    expect(withReference.filter((query) => query.includes('jsonb_path_exists') || query.includes('pg_try_advisory'))).toEqual([]);
  }, 30_000);
});
