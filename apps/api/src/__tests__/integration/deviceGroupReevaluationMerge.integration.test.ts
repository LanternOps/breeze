/**
 * Concurrent group re-evaluation requests for one device, from any number of
 * processes, all reach an evaluation (#14248, #13656 W4b).
 *
 * Two logical API instances run in this one process: graph A is the one this
 * file imports statically, graph B a fresh module graph (vi.resetModules) with
 * its own queue object, Redis clients and in-process enqueue chain, against
 * the same Redis. The queue, the job states, the pending record and the worker
 * are real. The worker runs in A. Each evaluation is observed by an extra
 * device-change handler beside the production ones, which still run against
 * real Postgres.
 *
 * Where a race is needed it is forced, not hoped for: `race` holds each
 * producer between its real reads of the job and whatever it does next.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/deviceGroupReevaluationMerge.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import type { Job, Worker } from 'bullmq';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import { onDeviceChange, resetDeviceEventHandlersForTests, type DeviceChangeEvent } from '../../events/deviceEvents';
import * as jobsA from '../../jobs/deviceGroupJobs';
import {
  PENDING_TTL_MS,
  pendingReevaluationErrors,
  pendingReevaluationKey,
} from '../../jobs/deviceGroupReevaluationPending';
import * as redisA from '../../services/redis';
import { setupTestEnvironment } from './db-utils';

type Jobs = typeof jobsA;
type Request = jobsA.DeviceGroupReevaluationRequest;
type Evaluation = { type: string; fields: string[] };

let jobsB: Jobs;
let redisB: typeof redisA;
let worker: Worker | null = null;
let orgId: string;
let siteId: string;
let deviceId: string;
let evaluations: Evaluation[];
/** Runs inside each evaluation, after it was recorded. */
let duringEvaluation: (evaluation: Evaluation, index: number) => Promise<void>;

beforeAll(async () => {
  vi.resetModules();
  redisB = await import('../../services/redis');
  jobsB = await import('../../jobs/deviceGroupJobs');
  expect(jobsB.getDeviceGroupReevaluationQueue()).not.toBe(jobsA.getDeviceGroupReevaluationQueue());
  expect(redisB.getRedisConnection()).not.toBe(redisA.getRedisConnection());
});

beforeEach(async () => {
  evaluations = [];
  duringEvaluation = async () => {};
  resetDeviceEventHandlersForTests();
  const observe = async (event: DeviceChangeEvent) => {
    const evaluation = { type: event.type, fields: [...event.changedFields].sort() };
    evaluations.push(evaluation);
    await duringEvaluation(evaluation, evaluations.length - 1);
  };
  onDeviceChange('device.updated', observe);
  onDeviceChange('device.created', observe);

  const env = await setupTestEnvironment();
  orgId = env.organization.id;
  siteId = env.site.id;
  deviceId = await withSystemDbAccessContext(async () => {
    const [row] = await db.insert(devices).values({
      orgId, siteId, agentId: `agent-${randomUUID()}`, hostname: 'wks-merge', osType: 'windows',
      osVersion: '10', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
    }).returning({ id: devices.id });
    return row!.id;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await worker?.close();
  worker = null;
  await jobsA.getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {});
});

afterAll(async () => {
  resetDeviceEventHandlersForTests();
  await jobsB.shutdownDeviceGroupJobs();
  await redisB.closeRedis();
  await jobsA.shutdownDeviceGroupJobs();
  await redisA.closeRedis();
});

const queueA = () => jobsA.getDeviceGroupReevaluationQueue();
const request = (changedFields: string[], eventType: Request['eventType'] = 'device.updated'): Request =>
  ({ deviceId, orgId, eventType, changedFields, reason: 'merge-test' });
const updated = (...fields: string[]): Evaluation => ({ type: 'device.updated', fields: fields.sort() });
const pendingKey = () => pendingReevaluationKey(deviceId);

function startWorker(): void {
  worker = jobsA.createDeviceGroupReevaluationWorker();
}

async function waitFor(check: () => Promise<boolean> | boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; evaluations: ${JSON.stringify(evaluations)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Run every job to its end, retries and follow-ups included, without waiting out the delay. */
async function runAll(): Promise<void> {
  if (!worker) startWorker();
  await waitFor(async () => {
    for (const job of await queueA().getDelayed()) await job.promote().catch(() => {});
    const counts = await queueA().getJobCounts('delayed', 'waiting', 'active');
    return counts.delayed === 0 && counts.waiting === 0 && counts.active === 0;
  }, 'the queue to run empty');
}

/** Start the device's pending job and return once its evaluation has begun; `release` lets it end. */
async function holdEvaluation(): Promise<{ release: () => void }> {
  const index = evaluations.length;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const previous = duringEvaluation;
  duringEvaluation = async (evaluation, at) => {
    if (at === index) await gate;
    else await previous(evaluation, at);
  };
  if (!worker) startWorker();
  for (const job of await queueA().getDelayed()) await job.promote();
  await waitFor(() => evaluations.length > index, 'the evaluation to begin');
  return { release };
}

type Producer = { jobs: Jobs; request: Request };
const inA = (changedFields: string[], eventType?: Request['eventType']): Producer => ({ jobs: jobsA, request: request(changedFields, eventType) });
const inB = (changedFields: string[], eventType?: Request['eventType']): Producer => ({ jobs: jobsB, request: request(changedFields, eventType) });

/**
 * The lost-update race, in a fixed order: both producers read the fixed-id job
 * and its state, then `first` finishes its request, then `second` acts on what
 * it read before.
 */
async function race(first: Producer, second: Producer): Promise<void> {
  let reads = 0;
  let bothRead!: () => void;
  let firstDone!: () => void;
  const readsDone = new Promise<void>((resolve) => { bothRead = resolve; });
  const firstFinished = new Promise<void>((resolve) => { firstDone = resolve; });
  const held = ({ jobs }: Producer, until: Promise<void>) => {
    const queue = jobs.getDeviceGroupReevaluationQueue();
    const getJob = queue.getJob.bind(queue);
    const hold = async () => {
      reads += 1;
      if (reads === 2) bothRead();
      await until;
    };
    vi.spyOn(queue, 'getJob').mockImplementationOnce(async (id: string) => {
      const job = await getJob(id);
      if (!job) {
        await hold();
        return job;
      }
      const getState = job.getState.bind(job);
      job.getState = async () => {
        const state = await getState();
        await hold();
        return state;
      };
      return job;
    });
  };
  held(first, readsDone);
  held(second, firstFinished);
  await Promise.all([
    first.jobs.scheduleDeviceGroupReevaluation(first.request).finally(firstDone),
    second.jobs.scheduleDeviceGroupReevaluation(second.request),
  ]);
}

async function evaluatedFields(): Promise<string[]> {
  return [...new Set(evaluations.flatMap((evaluation) => evaluation.fields))].sort();
}

async function pendingErrors(operation: string): Promise<number> {
  const metric = await pendingReevaluationErrors.get();
  return metric.values.find((value) => value.labels.operation === operation)?.value ?? 0;
}

describe('group re-evaluation requests from several processes (#14248)', () => {
  it('two producers in separate module graphs racing on one device keep both field sets', async () => {
    // End to end: A reports the hostname, B the tags, and a group on each
    // must gain the device.
    const groupIds = await withSystemDbAccessContext(async () => {
      await db.update(devices).set({ hostname: 'srv-merge', tags: ['merge'] }).where(eq(devices.id, deviceId));
      const rows = await db.insert(deviceGroups).values([
        { field: 'hostname', operator: 'startsWith', value: 'srv-' },
        { field: 'tags', operator: 'hasAny', value: ['merge'] },
      ].map((condition) => ({
        orgId, name: `merge ${condition.field}`, type: 'dynamic' as const,
        filterConditions: { operator: 'AND', conditions: [condition] },
        filterFieldsUsed: [condition.field],
      }))).returning({ id: deviceGroups.id });
      return rows.map((row) => row.id).sort();
    });

    await race(inA(['hostname']), inB(['tags']));
    expect(await queueA().getDelayedCount()).toBe(1);
    const ttl = await redisA.getRedis()!.pttl(pendingKey());
    await runAll();

    expect(evaluations).toEqual([updated('hostname', 'tags')]);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(PENDING_TTL_MS);
    const memberships = await withSystemDbAccessContext(() => db
      .select({ groupId: deviceGroupMemberships.groupId }).from(deviceGroupMemberships)
      .where(eq(deviceGroupMemberships.deviceId, deviceId)));
    expect(memberships.map((row) => row.groupId).sort()).toEqual(groupIds);
    expect(await redisA.getRedis()!.exists(pendingKey())).toBe(0);
  });

  it('two producers racing on a delayed job keep both field sets', async () => {
    await jobsA.scheduleDeviceGroupReevaluation(request(['osVersion']));
    await race(inA(['hostname']), inB(['tags']));
    await runAll();
    expect(evaluations).toEqual([updated('hostname', 'osVersion', 'tags')]);
  });

  it('two producers racing on an active job keep both field sets', async () => {
    await jobsA.scheduleDeviceGroupReevaluation(request(['osVersion']));
    const { release } = await holdEvaluation();
    await race(inA(['hostname']), inB(['tags']));
    release();
    await runAll();
    expect(evaluations[0]).toEqual(updated('osVersion'));
    expect(evaluations).toHaveLength(3);
    expect(await evaluatedFields()).toEqual(['hostname', 'osVersion', 'tags']);
  });

  it('a completed record does not swallow a later request', async () => {
    await jobsA.scheduleDeviceGroupReevaluation(request(['osVersion']));
    await runAll();
    const record = await queueA().getJob(jobsA.deviceGroupReevaluationJobId(deviceId));
    expect(await record!.getState()).toBe('completed');

    // Both see the spent record, so B removes the job A has just queued.
    await race(inA(['hostname']), inB(['tags']));
    await runAll();
    expect(evaluations).toEqual([updated('osVersion'), updated('hostname', 'tags')]);
  });

  it('a spent record that cannot be removed does not swallow a later request', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await jobsA.scheduleDeviceGroupReevaluation(request(['osVersion']));
    await runAll();
    const read = queueA().getJob.bind(queueA());
    vi.spyOn(queueA(), 'getJob').mockImplementationOnce(async (id: string) => {
      const job = await read(id) as Job;
      job.remove = async () => { throw new Error('connection reset'); };
      return job;
    });
    await jobsA.scheduleDeviceGroupReevaluation(request(['hostname']));
    await runAll();
    expect(evaluations).toEqual([updated('osVersion'), updated('hostname')]);
  });

  it('a request while the job is active is evaluated by a follow-up', async () => {
    await jobsA.scheduleDeviceGroupReevaluation(request(['hostname']));
    const { release } = await holdEvaluation();

    // B reports a new field and the one being evaluated right now, then dies
    // before it queues anything: only its record is left.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(jobsB.getDeviceGroupReevaluationQueue(), 'getJob').mockRejectedValueOnce(new Error('connection reset'));
    expect(await jobsB.requestDeviceGroupReevaluation(request(['hostname', 'tags']))).toBeNull();

    release();
    await runAll();
    expect(evaluations).toEqual([updated('hostname'), updated('hostname', 'tags')]);
    expect(await redisA.getRedis()!.exists(pendingKey())).toBe(0);
  });

  it('a follow-up that cannot be queued fails the job, and its retry evaluates every remaining request', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await jobsA.scheduleDeviceGroupReevaluation(request(['hostname']));
    const { release } = await holdEvaluation();
    // B records an enrolment and dies before it queues anything.
    vi.spyOn(jobsB.getDeviceGroupReevaluationQueue(), 'getJob').mockRejectedValueOnce(new Error('connection reset'));
    expect(await jobsB.requestDeviceGroupReevaluation(request([], 'device.created'))).toBeNull();
    vi.spyOn(queueA(), 'add').mockRejectedValueOnce(new Error('connection reset'));
    release();
    await runAll();
    expect(evaluations).toEqual([updated('hostname'), { type: 'device.created', fields: ['hostname'] }]);
    expect(await redisA.getRedis()!.exists(pendingKey())).toBe(0);
  });

  it('a device.created request recorded during an evaluation gets a follow-up for every group', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await jobsA.scheduleDeviceGroupReevaluation(request(['hostname']));
    const { release } = await holdEvaluation();
    vi.spyOn(jobsB.getDeviceGroupReevaluationQueue(), 'getJob').mockRejectedValueOnce(new Error('connection reset'));
    expect(await jobsB.requestDeviceGroupReevaluation(request([], 'device.created'))).toBeNull();
    release();
    await runAll();
    expect(evaluations).toEqual([updated('hostname'), { type: 'device.created', fields: [] }]);
  });

  it('a failed evaluation keeps its fields for the retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    duringEvaluation = async (_evaluation, index) => {
      if (index === 0) throw new Error('deadlock detected');
    };
    await race(inA(['hostname']), inB(['tags']));
    await runAll();
    expect(evaluations).toEqual([updated('hostname', 'tags'), updated('hostname', 'tags')]);
  });

  it('a device.created request keeps its precedence over a later field change', async () => {
    await race(inA([], 'device.created'), inB(['tags']));
    await runAll();
    expect(evaluations).toEqual([{ type: 'device.created', fields: ['tags'] }]);
  });

  it('a device.created request that loses the race still evaluates every group', async () => {
    await race(inA(['tags']), inB([], 'device.created'));
    await runAll();
    expect(evaluations).toEqual([{ type: 'device.created', fields: ['tags'] }]);
  });

  it('a Redis error on SADD falls back to a full evaluation request, never drops', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = await pendingErrors('record');
    // A real command failure: every hash command on this key is WRONGTYPE.
    await redisA.getRedis()!.set(pendingKey(), 'not a hash');

    const ids = [];
    for (const field of ['hostname', 'tags']) ids.push(await jobsA.requestDeviceGroupReevaluation(request([field])));
    expect(new Set(ids).size).toBe(2);
    await runAll();

    expect(await evaluatedFields()).toEqual(['hostname', 'tags']);
    expect(await pendingErrors('record')).toBe(before + 2);
    expect(logged.mock.calls.filter(([message]) => String(message).includes('pending re-evaluation record failed'))).toHaveLength(1);
  });

  it('a job that cannot read the pending record evaluates every group', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = await pendingErrors('read');
    await jobsA.scheduleDeviceGroupReevaluation(request(['hostname']));
    await redisA.getRedis()!.set(pendingKey(), 'not a hash');
    await runAll();
    expect(evaluations).toEqual([{ type: 'device.created', fields: ['hostname'] }]);
    expect(await pendingErrors('read')).toBe(before + 1);
  });

  it('a pending record that cannot be cleared does not fail the job', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = await pendingErrors('clear');
    await jobsA.scheduleDeviceGroupReevaluation(request(['hostname']));
    duringEvaluation = async () => { await redisA.getRedis()!.set(pendingKey(), 'not a hash'); };
    await runAll();
    expect(evaluations).toEqual([updated('hostname')]);
    expect(await queueA().getFailedCount()).toBe(0);
    expect(await pendingErrors('clear')).toBe(before + 1);
  });

  it('one process: a sequence of requests reaches the same evaluations as before #14248', async () => {
    const producer = jobsA.scheduleDeviceGroupReevaluation;
    // Coalesced while delayed.
    await producer(request(['hostname']));
    await producer(request(['tags']));
    // Reported while active: one follow-up per request, and no more than that.
    const { release } = await holdEvaluation();
    await producer(request(['osVersion']));
    await producer(request(['hostname']));
    release();
    await runAll();
    expect(evaluations[0]).toEqual(updated('hostname', 'tags'));
    expect(evaluations.slice(1).sort((x, y) => x.fields[0]!.localeCompare(y.fields[0]!)))
      .toEqual([updated('hostname'), updated('osVersion')]);

    // After completion, and with an enrolment in the window.
    evaluations.length = 0;
    await producer(request(['displayName']));
    await runAll();
    await producer(request([], 'device.created'));
    await producer(request(['tags']));
    await runAll();
    expect(evaluations).toEqual([updated('displayName'), { type: 'device.created', fields: ['tags'] }]);
  });
});
