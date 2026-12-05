/**
 * A partner-wide device group is an execution target only once its members
 * have been evaluated, in every organization, against its current rules.
 */
import './setup';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroups } from '../../db/schema';
import * as filterEngine from '../../services/filterEngine';
import { resolveExecutionSafeGroupIds } from '../../services/executionTargetGating';
import { processPartnerGroupEvaluation } from '../../jobs/partnerGroupEvaluationJobs';
import { closeRedis } from '../../services/redis';
import { fixture, members } from './partnerDeviceGroupEvaluation.helpers';

const runDb = it.runIf(!!process.env.DATABASE_URL);
afterEach(() => vi.restoreAllMocks());
afterAll(() => closeRedis());

const linuxFilter: filterEngine.FilterConditionGroup = {
  operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }],
};

async function evaluate(groupId: string) {
  return processPartnerGroupEvaluation({
    type: 'partner-group-evaluation', groupId, revision: null, afterOrgId: null,
    failedOrgs: 0, evaluatedOrgs: 0, reason: 'target_test', queuedAt: new Date().toISOString(),
  }, { enqueue: vi.fn().mockResolvedValue(undefined), pageSize: 50 });
}

const judge = (groupId: string) => withSystemDbAccessContext(() => resolveExecutionSafeGroupIds([groupId]));

const pending = (groupId: string) => ({
  allowedGroupIds: [],
  refusedGroups: [{ id: groupId, refusedFields: [], reason: 'evaluation_pending', causeGroupId: groupId }],
});

describe('partner-wide device group targets and evaluation', () => {
  runDb('are refused between a rule change and its evaluation, and allowed once it is evaluated', async () => {
    const f = await fixture(linuxFilter);

    // Created, not yet evaluated.
    expect(await judge(f.group.id)).toEqual(pending(f.group.id));
    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 0 });
    expect(await judge(f.group.id)).toEqual({ allowedGroupIds: [f.group.id], refusedGroups: [] });

    // A rule change, as the write path stores it; its evaluation is queued, not run.
    await withSystemDbAccessContext(() => db.update(deviceGroups).set({
      filterConditions: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] },
      filterFieldsUsed: ['osType'],
      filterRevision: sql`${deviceGroups.filterRevision} + 1`,
    }).where(eq(deviceGroups.id, f.group.id)));
    expect((await members(f.group.id)).length).toBe(2);
    expect(await judge(f.group.id)).toEqual(pending(f.group.id));

    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 0 });
    expect(await members(f.group.id)).toEqual([]);
    expect(await judge(f.group.id)).toEqual({ allowedGroupIds: [f.group.id], refusedGroups: [] });
  });

  runDb('stay refused after an evaluation that failed in one organization, until one succeeds', async () => {
    const f = await fixture(linuxFilter);
    const original = filterEngine.evaluateFilter;
    vi.spyOn(filterEngine, 'evaluateFilter').mockImplementation(async (filter, opts) => {
      if (opts.orgId === f.a.orgId) {
        await db.execute(sql`SELECT set_config('statement_timeout', '20ms', true)`);
        await db.execute(sql`SELECT pg_sleep(0.1)`);
      }
      return original(filter, opts);
    });

    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 1 });
    expect(await judge(f.group.id)).toEqual(pending(f.group.id));

    vi.restoreAllMocks();
    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 0 });
    expect(await judge(f.group.id)).toEqual({ allowedGroupIds: [f.group.id], refusedGroups: [] });
  });
});
