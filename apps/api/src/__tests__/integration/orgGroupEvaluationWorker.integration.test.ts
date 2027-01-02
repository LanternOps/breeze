/**
 * The org-group evaluation queue run by a real BullMQ worker against real
 * Redis and Postgres as `breeze_app` (#13430 items 1, 3, 4, 2 and 6).
 *
 *   1. A queued evaluation runs in the worker: the group's members follow its
 *      rule, the group is stamped, and the group whose rule references it is
 *      queued and evaluated by the same worker.
 *   2. A fan-out lost to a failed enqueue stays owed on the group row: the next
 *      evaluation of the group (the software sweep's retry) fans out although
 *      it changes nothing.
 *   3. A mark left by a job that ran out of attempts is picked up by the
 *      time-relative sweep's backstop, and the worker completes the fan-out.
 *   4. A failed evaluation is recorded on the group and returned as
 *      `evaluation.failedAt`; the next evaluation that succeeds clears it.
 *   5. A failure is not recorded over an evaluation that succeeded after the
 *      failed attempt began.
 *   6. The status backstop finds an org group whose rule uses Status and that
 *      no whole evaluation stamped within the hour, and only that one.
 */
import './setup';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import type { Worker } from 'bullmq';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroups } from '../../db/schema';
import {
  createOrgGroupEvaluationWorker, processOrgGroupEvaluation, requestOrgGroupEvaluation, shutdownOrgGroupEvaluationJobs,
  type OrgGroupEvaluationJobData,
} from '../../jobs/orgGroupEvaluationJobs';
import { runTimeRelativeGroupSweep } from '../../jobs/timeRelativeGroupSweep';
import { clearOrgGroupFanOutMark, recordOrgGroupEvaluationFailure } from '../../services/orgGroupEvaluation';
import { closeRedis } from '../../services/redis';
import {
  BAD_VERSION_RULE, HAS_DB, WEB_RULE, call, groupRow, memberOf, members, setup, sorted, unique, type Fixture,
} from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);
const STATUS_RULE = { operator: 'AND' as const, conditions: [{ field: 'status', operator: 'equals', value: 'online' }] };

let worker: Worker<OrgGroupEvaluationJobData> | null = null;

beforeAll(() => {
  if (HAS_DB) worker = createOrgGroupEvaluationWorker();
});

afterAll(async () => {
  if (worker) await worker.close();
  await shutdownOrgGroupEvaluationJobs();
  await closeRedis();
});

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** A dynamic org group inserted as-is, never evaluated: what the queue is for. */
async function insertGroup(f: Fixture, name: string, filterConditions: unknown, filterFieldsUsed: string[]): Promise<string> {
  const [row] = await withSystemDbAccessContext(() => db.insert(deviceGroups).values({
    orgId: f.env.organization.id, name: unique(name), type: 'dynamic', filterConditions, filterFieldsUsed,
  }).returning({ id: deviceGroups.id }));
  return row!.id;
}

/** A web group and a group whose rule references it. */
async function referencedPair(f: Fixture): Promise<{ web: string; ref: string }> {
  const web = await insertGroup(f, 'web', WEB_RULE, ['hostname']);
  const ref = await insertGroup(f, 'member of web', memberOf(web), ['groupId']);
  return { web, ref };
}

describe('org group evaluation in a real queue worker', () => {
  runDb('a queued evaluation runs in the worker, stamps the group and fans out to the group that references it', async () => {
    const f = await setup();
    const { web, ref } = await referencedPair(f);
    await requestOrgGroupEvaluation(web, 'refresh');

    await waitFor(() => members(ref), (ids) => ids.length === 2, 'the referencing group to be evaluated by the worker');
    expect(await members(web)).toEqual(sorted([f.web1, f.web2]));
    expect(await members(ref)).toEqual(sorted([f.web1, f.web2]));
    const row = await groupRow(web);
    expect(row!.evaluatedAt).not.toBeNull();
    expect(row!.evaluatedRevision).toBe(row!.filterRevision);
    expect(row!.evaluationFailedAt).toBeNull();
    // Every referencing group was queued, so the mark is cleared.
    expect(row!.fanOutOwedAt).toBeNull();
    expect((await call(f, 'GET', `/groups/${web}`)).body.data.evaluation).toMatchObject({ state: 'current', failedAt: null });
  }, 90_000);

  runDb('a fan-out lost to a failed enqueue stays owed on the row, and the next evaluation fans out although it changes nothing', async () => {
    const f = await setup();
    const { web, ref } = await referencedPair(f);
    const lost = new Error('redis unavailable');
    await expect(processOrgGroupEvaluation({ groupId: web, reason: 'periodic_sweep' }, { enqueue: async () => { throw lost; } }))
      .rejects.toMatchObject({ name: 'AggregateError', errors: [lost] });
    // The members change committed with the mark; the evaluation did not fail.
    expect(await members(web)).toEqual(sorted([f.web1, f.web2]));
    const marked = await groupRow(web);
    expect(marked!.fanOutOwedAt).not.toBeNull();
    expect(marked!.evaluationFailedAt).toBeNull();
    expect(await members(ref)).toEqual([]);

    // The software sweep's retry: nothing left to change, the fan-out is still owed.
    const queued: string[] = [];
    const retry = await processOrgGroupEvaluation({ groupId: web, reason: 'periodic_sweep' },
      { enqueue: async (groupId) => { queued.push(groupId); } });
    expect(retry).toMatchObject({ status: 'evaluated', added: 0, removed: 0, referencingEnqueued: 1 });
    expect(queued).toEqual([ref]);
    expect((await groupRow(web))!.fanOutOwedAt).toBeNull();
  });

  runDb('a mark left by a job out of attempts is queued by the sweep backstop, and the worker completes the fan-out', async () => {
    const f = await setup();
    const { web, ref } = await referencedPair(f);
    await expect(processOrgGroupEvaluation({ groupId: web, reason: 'refresh' }, { enqueue: async () => { throw new Error('redis unavailable'); } }))
      .rejects.toThrow();
    // The job used its attempts minutes ago.
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      // Written by SQL, with microseconds: the clear must still match it.
      .set({ fanOutOwedAt: sql`now() - interval '10 minutes'` }).where(eq(deviceGroups.id, web)));

    const queued: Array<[string, string]> = [];
    const result = await runTimeRelativeGroupSweep({
      // Only this test's group goes to the real queue; other files' groups stay out of the run.
      enqueueOrg: async (groupId, reason) => {
        queued.push([groupId, reason]);
        if (groupId === web) await requestOrgGroupEvaluation(groupId, reason);
      },
      enqueuePartner: async () => undefined,
      pendingBatchLimit: 100_000,
      backstopBatchLimit: 100_000,
    });
    expect(queued).toContainEqual([web, 'fan_out_backstop']);
    expect(result.fanOutGroups).toBeGreaterThanOrEqual(1);

    await waitFor(() => members(ref), (ids) => ids.length === 2, 'the worker to fan out from the mark');
    expect(await members(ref)).toEqual(sorted([f.web1, f.web2]));
    await waitFor(async () => (await groupRow(web))!.fanOutOwedAt, (mark) => mark === null, 'the mark to be cleared');
  }, 90_000);

  runDb('a clear for an older mark leaves a newer one; a clear for the stored mark removes it', async () => {
    const f = await setup();
    const web = await insertGroup(f, 'web', WEB_RULE, ['hostname']);
    const older = new Date(Date.now() - 2000);
    // Written by SQL, with microseconds, like any mark not written by this code.
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ fanOutOwedAt: sql`now()` }).where(eq(deviceGroups.id, web)));
    const stored = (await groupRow(web))!.fanOutOwedAt!;
    await clearOrgGroupFanOutMark(web, older);
    expect((await groupRow(web))!.fanOutOwedAt).not.toBeNull();
    await clearOrgGroupFanOutMark(web, stored);
    expect((await groupRow(web))!.fanOutOwedAt).toBeNull();
  });

  runDb('the fan-out backstop leaves a mark younger than its grace: its job may still be fanning out', async () => {
    const f = await setup();
    const web = await insertGroup(f, 'web', WEB_RULE, ['hostname']);
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ fanOutOwedAt: sql`now() - interval '1 minute'` }).where(eq(deviceGroups.id, web)));
    const queued: string[] = [];
    await runTimeRelativeGroupSweep({
      enqueueOrg: async (groupId) => { queued.push(groupId); },
      enqueuePartner: async () => undefined,
      pendingBatchLimit: 100_000,
      backstopBatchLimit: 100_000,
    });
    // It reads pending too (never evaluated): the pending backstop may queue it, the fan-out one must not.
    expect(queued.filter((id) => id === web).length).toBeLessThanOrEqual(1);
    await processOrgGroupEvaluation({ groupId: web, reason: 'refresh' }, { enqueue: async () => undefined });
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ fanOutOwedAt: sql`now() - interval '1 minute'` }).where(eq(deviceGroups.id, web)));
    const second: Array<[string, string]> = [];
    await runTimeRelativeGroupSweep({
      enqueueOrg: async (groupId, reason) => { second.push([groupId, reason]); },
      enqueuePartner: async () => undefined,
      pendingBatchLimit: 100_000,
      backstopBatchLimit: 100_000,
    });
    expect(second.map(([id]) => id)).not.toContain(web);
  });

  runDb('a failing evaluation still repays the fan-out an earlier one left owed', async () => {
    const f = await setup();
    const { web, ref } = await referencedPair(f);
    await expect(processOrgGroupEvaluation({ groupId: web, reason: 'refresh' }, { enqueue: async () => { throw new Error('redis unavailable'); } }))
      .rejects.toThrow();
    expect((await groupRow(web))!.fanOutOwedAt).not.toBeNull();
    // The group's rule now fails to evaluate.
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ filterConditions: BAD_VERSION_RULE, filterFieldsUsed: ['software.version'] }).where(eq(deviceGroups.id, web)));
    const queued: string[] = [];
    await expect(processOrgGroupEvaluation({ groupId: web, reason: 'fan_out_backstop' },
      { enqueue: async (groupId) => { queued.push(groupId); } })).rejects.toThrow();
    expect(queued).toEqual([ref]);
    const row = await groupRow(web);
    expect(row!.fanOutOwedAt).toBeNull();
    expect(row!.evaluationFailedAt).not.toBeNull();
  });

  runDb('a failed evaluation is recorded on the group and returned; the next evaluation that succeeds clears it', async () => {
    const f = await setup();
    const bad = await insertGroup(f, 'bad version', BAD_VERSION_RULE, ['software.version']);
    await requestOrgGroupEvaluation(bad, 'refresh');

    const failed = await waitFor(async () => (await groupRow(bad))!.evaluationFailedAt, (at) => at !== null,
      'the worker to record the failed evaluation');
    const evaluation = (await call(f, 'GET', `/groups/${bad}`)).body.data.evaluation;
    expect(evaluation.failedAt).toBe(failed!.toISOString());
    expect(evaluation.evaluatedAt).toBeNull();

    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ filterConditions: WEB_RULE, filterFieldsUsed: ['hostname'] }).where(eq(deviceGroups.id, bad)));
    await processOrgGroupEvaluation({ groupId: bad, reason: 'refresh' }, { enqueue: async () => undefined });
    const row = await groupRow(bad);
    expect(row!.evaluationFailedAt).toBeNull();
    expect(row!.evaluatedAt).not.toBeNull();
    expect((await call(f, 'GET', `/groups/${bad}`)).body.data.evaluation.failedAt).toBeNull();
  }, 90_000);

  runDb('a failure is not recorded over an evaluation that succeeded after the failed attempt began', async () => {
    const f = await setup();
    const web = await insertGroup(f, 'web', WEB_RULE, ['hostname']);
    const attemptStartedAt = new Date();
    // A follow-up evaluation succeeds while the failed attempt's write waits.
    await processOrgGroupEvaluation({ groupId: web, reason: 'refresh' }, { enqueue: async () => undefined });
    await recordOrgGroupEvaluationFailure(web, attemptStartedAt);
    expect((await groupRow(web))!.evaluationFailedAt).toBeNull();
    // An attempt that began after the last success records its failure.
    await recordOrgGroupEvaluationFailure(web, new Date(Date.now() + 1000));
    expect((await groupRow(web))!.evaluationFailedAt).not.toBeNull();
  });

  runDb('the status backstop queues an org group whose rule uses Status not evaluated within the hour, unless it failed within the hour', async () => {
    const f = await setup();
    const stale = await insertGroup(f, 'online stale', STATUS_RULE, ['status']);
    const fresh = await insertGroup(f, 'online fresh', STATUS_RULE, ['status']);
    const noStatus = await insertGroup(f, 'web stale', WEB_RULE, ['hostname']);
    const failing = await insertGroup(f, 'online failing', STATUS_RULE, ['status']);
    const failedLongAgo = await insertGroup(f, 'online failed long ago', STATUS_RULE, ['status']);
    const unreadable = await insertGroup(f, 'online unreadable', STATUS_RULE, ['status']);
    for (const id of [stale, fresh, noStatus, failing, failedLongAgo, unreadable]) {
      await processOrgGroupEvaluation({ groupId: id, reason: 'refresh' }, { enqueue: async () => undefined });
    }
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ evaluatedAt: sql`now() - interval '2 hours'` })
      .where(sql`${deviceGroups.id} in (${stale}, ${noStatus}, ${failing}, ${failedLongAgo}, ${unreadable})`));
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ evaluationFailedAt: sql`now() - interval '90 minutes'` }).where(eq(deviceGroups.id, failedLongAgo)));
    // Its stored rule is no longer a rule: it is never stamped again, so it must not be queued every run.
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ filterConditions: {} }).where(eq(deviceGroups.id, unreadable)));
    // Its evaluation failed ten minutes ago: it waits for a later run.
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ evaluationFailedAt: sql`now() - interval '10 minutes'` }).where(eq(deviceGroups.id, failing)));

    const queued: Array<[string, string]> = [];
    await runTimeRelativeGroupSweep({
      enqueueOrg: async (groupId, reason) => { queued.push([groupId, reason]); },
      enqueuePartner: async () => undefined,
      pendingBatchLimit: 100_000,
      backstopBatchLimit: 100_000,
    });
    expect(queued).toContainEqual([stale, 'status_backstop']);
    expect(queued.map(([id]) => id)).not.toContain(fresh);
    // Every other org group has the same limit, under its own reason.
    expect(queued).toContainEqual([noStatus, 'age_backstop']);
    expect(queued.map(([id]) => id)).not.toContain(failing);
    expect(queued).toContainEqual([failedLongAgo, 'status_backstop']);
    expect(queued.map(([id]) => id)).not.toContain(unreadable);
  });
});
