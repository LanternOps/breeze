/**
 * Time-relative group rules (#13184 W1a, contract C5), against real Postgres
 * as `breeze_app`.
 *
 *   1. `TIME_RELATIVE_GROUP_SQL` and `filterHasTimeRelativeRule` agree on the
 *      same rules.
 *   2. A device whose last heartbeat ages past a `notWithinLast 7 days` rule
 *      joins the group on the next sweep, with nothing written about it.
 */
import './setup';

import { afterAll, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroups, devices } from '../../db/schema';
import { filterHasTimeRelativeRule, TIME_RELATIVE_GROUP_SQL } from '../../services/groupFilterRefs';
import { processOrgGroupEvaluation, shutdownOrgGroupEvaluationJobs } from '../../jobs/orgGroupEvaluationJobs';
import { runTimeRelativeGroupSweep } from '../../jobs/timeRelativeGroupSweep';
import { closeRedis } from '../../services/redis';
import { HAS_DB, call, members, setup, sorted, unique } from './deviceGroupSaveFixtures';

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
});
