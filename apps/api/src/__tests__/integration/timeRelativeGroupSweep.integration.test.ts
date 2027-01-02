/**
 * Time-relative group rules (#13184 W1a, contract C5), against real Postgres
 * as `breeze_app`.
 *
 *   1. `TIME_RELATIVE_GROUP_SQL` and `filterHasTimeRelativeRule` agree on the
 *      same rules.
 *   2. A device whose last heartbeat ages past a `notWithinLast 7 days` rule
 *      joins the group on the next sweep, with nothing written about it.
 *   3. The same sweep queues every org group that reads `pending`, so a group
 *      whose queued evaluation was lost is picked up again after the one-time
 *      initial stamp has run.
 */
import './setup';

import { afterAll, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroups, devices } from '../../db/schema';
import { filterHasTimeRelativeRule, TIME_RELATIVE_GROUP_SQL } from '../../services/groupFilterRefs';
import {
  ORG_GROUP_INITIAL_STAMP_DONE_KEY, processOrgGroupEvaluation, runOrgGroupInitialStamp, shutdownOrgGroupEvaluationJobs,
} from '../../jobs/orgGroupEvaluationJobs';
import { runTimeRelativeGroupSweep } from '../../jobs/timeRelativeGroupSweep';
import { closeRedis, getRedis } from '../../services/redis';
import { HAS_DB, WEB_RULE, call, groupRow, members, setup, sorted, unique } from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);

afterAll(async () => {
  await shutdownOrgGroupEvaluationJobs();
  await closeRedis();
});

const DAYS = (amount: number) => ({ amount, unit: 'days' });
const group = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

const FIXTURES: Array<[string, unknown]> = [
  ['withinLast', group({ field: 'lastSeenAt', operator: 'withinLast', value: DAYS(7) })],
  ['notWithinLast', group({ field: 'enrolledAt', operator: 'notWithinLast', value: DAYS(30) })],
  ['daysSinceLastSeen', group({ field: 'daysSinceLastSeen', operator: 'greaterThan', value: 7 })],
  ['daysSinceEnrolled', group({ field: 'daysSinceEnrolled', operator: 'lessThan', value: 3 })],
  ['logShippingFailing', group({ field: 'logShippingFailing', operator: 'equals', value: true })],
  ['nested', group({ field: 'osType', operator: 'equals', value: 'windows' }, { operator: 'OR', conditions: [
    { field: 'hostname', operator: 'startsWith', value: 'web-' },
    { operator: 'AND', conditions: [{ field: 'lastSeenAt', operator: 'notWithinLast', value: DAYS(1) }] },
  ] })],
  ['absolute date', group({ field: 'lastSeenAt', operator: 'before', value: '2026-01-01' })],
  ['status', group({ field: 'status', operator: 'equals', value: 'offline' })],
  ['custom field named like one', group({ field: 'custom.daysSinceLastSeen', operator: 'equals', value: 3 })],
  ['nested without one', group({ operator: 'OR', conditions: [{ field: 'hostname', operator: 'contains', value: 'withinLast' }] })],
];

describe('time-relative rules', () => {
  runDb('TIME_RELATIVE_GROUP_SQL and filterHasTimeRelativeRule agree', async () => {
    const f = await setup();
    const ids = await withSystemDbAccessContext(async () => {
      const rows = await db.insert(deviceGroups).values(FIXTURES.map(([name, filter]) => ({
        orgId: f.env.organization.id, name: unique(name), type: 'dynamic' as const, filterConditions: filter,
      }))).returning({ id: deviceGroups.id, filterConditions: deviceGroups.filterConditions });
      return rows;
    });
    const matched = await withSystemDbAccessContext(() => db.select({ id: deviceGroups.id }).from(deviceGroups)
      .where(and(inArray(deviceGroups.id, ids.map((row) => row.id)), TIME_RELATIVE_GROUP_SQL)));
    const bySql = new Set(matched.map((row) => row.id));
    const expected = ids.filter((row) => filterHasTimeRelativeRule(row.filterConditions)).map((row) => row.id);
    expect(expected).toHaveLength(6);
    expect(sorted([...bySql])).toEqual(sorted(expected));
  });

  runDb('a device whose last heartbeat ages past 7 days joins a notWithinLast group on the next sweep', async () => {
    const f = await setup();
    const now = Date.now();
    await withSystemDbAccessContext(() => db.update(devices)
      .set({ lastSeenAt: new Date(now - 6 * 86_400_000) })
      .where(inArray(devices.id, [f.web1, f.web2, f.db1])));
    const res = await call(f, 'POST', '/groups', {
      name: unique('stale'), type: 'dynamic',
      filterConditions: group({ field: 'lastSeenAt', operator: 'notWithinLast', value: DAYS(7) }),
    });
    expect(res.status).toBe(201);
    const id = res.body.data.id as string;
    expect(await members(id)).toEqual([]);

    // Time passes for one device: its last heartbeat is now eight days old.
    // Nothing re-evaluates it until the sweep.
    await withSystemDbAccessContext(() => db.update(devices)
      .set({ lastSeenAt: new Date(now - 8 * 86_400_000) }).where(eq(devices.id, f.db1)));
    expect(await members(id)).toEqual([]);

    const queued: string[] = [];
    const result = await runTimeRelativeGroupSweep({
      enqueueOrg: async (groupId) => { queued.push(groupId); },
      enqueuePartner: async () => undefined,
    });
    expect(queued).toContain(id);
    expect(result.orgGroups).toBeGreaterThanOrEqual(1);
    await processOrgGroupEvaluation({ groupId: id, reason: 'time_relative_sweep' });
    expect(await members(id)).toEqual([f.db1]);
  });

  runDb('the sweep finds no group without a time-relative rule', async () => {
    const f = await setup();
    const res = await call(f, 'POST', '/groups', {
      name: unique('plain'), type: 'dynamic', filterConditions: group({ field: 'hostname', operator: 'startsWith', value: 'web-' }),
    });
    const id = res.body.data.id as string;
    const queued: string[] = [];
    await runTimeRelativeGroupSweep({ enqueueOrg: async (groupId) => { queued.push(groupId); }, enqueuePartner: async () => undefined });
    expect(queued).not.toContain(id);
  });

  runDb('a device change whose own evaluation was lost reaches the group within the hour', async () => {
    const f = await setup();
    const res = await call(f, 'POST', '/groups', {
      name: unique('plain'), type: 'dynamic', filterConditions: group({ field: 'hostname', operator: 'startsWith', value: 'moved-' }),
    });
    const id = res.body.data.id as string;
    // The new name is stored, and nothing asked for an evaluation.
    await withSystemDbAccessContext(() => db.update(devices).set({ hostname: 'moved-1' }).where(eq(devices.id, f.db1)));
    const reasons = async () => {
      const queued: Array<[string, string]> = [];
      await runTimeRelativeGroupSweep({ enqueueOrg: async (groupId, reason) => { queued.push([groupId, reason]); }, enqueuePartner: async () => undefined });
      return queued.filter(([groupId]) => groupId === id).map(([, reason]) => reason);
    };
    const evaluatedMinutesAgo = (minutes: number) => withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ evaluatedAt: new Date(Date.now() - minutes * 60_000) }).where(eq(deviceGroups.id, id)));

    await evaluatedMinutesAgo(59);
    expect(await reasons()).toEqual([]);
    await evaluatedMinutesAgo(61);
    expect(await reasons()).toEqual(['age_backstop']);
    await processOrgGroupEvaluation({ groupId: id, reason: 'age_backstop' });
    expect(await members(id)).toEqual([f.db1]);
    // Evaluated just now, by a second job as well: nothing left to do.
    expect(await processOrgGroupEvaluation({ groupId: id, reason: 'age_backstop' })).toMatchObject({ added: 0, removed: 0 });
    expect(await reasons()).toEqual([]);
  });

  runDb('a group that reads pending is queued by the sweep after the initial stamp has already run', async () => {
    const f = await setup();
    const [inserted] = await withSystemDbAccessContext(() => db.insert(deviceGroups).values({
      orgId: f.env.organization.id, name: unique('never stamped'), type: 'dynamic', filterConditions: WEB_RULE, filterFieldsUsed: ['hostname'],
    }).returning());
    const id = inserted!.id;
    expect((await call(f, 'GET', `/groups/${id}`)).body.data.evaluation.state).toBe('pending');

    const redis = getRedis()!;
    const previousMarker = await redis.get(ORG_GROUP_INITIAL_STAMP_DONE_KEY);
    await redis.set(ORG_GROUP_INITIAL_STAMP_DONE_KEY, new Date().toISOString());
    try {
      const stampQueued: string[] = [];
      expect(await runOrgGroupInitialStamp({ enqueue: async (groupId) => { stampQueued.push(groupId); } }))
        .toMatchObject({ skipped: true });
      expect(stampQueued).not.toContain(id);

      const queued: Array<[string, string]> = [];
      const result = await runTimeRelativeGroupSweep({
        enqueueOrg: async (groupId, reason) => { queued.push([groupId, reason]); },
        enqueuePartner: async () => undefined,
        pendingBatchLimit: 100_000,
      });
      expect(queued).toContainEqual([id, 'pending_backstop']);
      expect(result.pendingGroups).toBeGreaterThanOrEqual(1);
    } finally {
      if (previousMarker === null) await redis.del(ORG_GROUP_INITIAL_STAMP_DONE_KEY);
      else await redis.set(ORG_GROUP_INITIAL_STAMP_DONE_KEY, previousMarker);
    }

    await processOrgGroupEvaluation({ groupId: id, reason: 'pending_backstop' });
    expect((await call(f, 'GET', `/groups/${id}`)).body.data.evaluation.state).toBe('current');
    const row = await groupRow(id);
    expect(row!.evaluatedRevision).toBe(row!.filterRevision);
  });
});
