import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  add: vi.fn(), getJob: vi.fn(), close: vi.fn(), worker: vi.fn(),
  evaluate: vi.fn(), referencing: vi.fn(), afterCommit: vi.fn(), recordFailure: vi.fn(), clearFanOut: vi.fn(), readMark: vi.fn(),
  redisSet: vi.fn(), redisGet: vi.fn(), select: vi.fn(),
  context: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  outside: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../db', () => ({
  db: { select: mocks.select },
  withSystemDbAccessContext: mocks.context, runOutsideDbContext: mocks.outside,
  runAfterDbContextCommit: mocks.afterCommit,
}));
vi.mock('../services/orgGroupEvaluation', () => ({
  evaluateOrgGroupUnderRowLock: mocks.evaluate,
  orgGroupsReferencing: mocks.referencing,
  recordOrgGroupEvaluationFailure: mocks.recordFailure,
  clearOrgGroupFanOutMark: mocks.clearFanOut,
  readOrgGroupFanOutMark: mocks.readMark,
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}), getRedis: () => ({ set: mocks.redisSet, get: mocks.redisGet }) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('bullmq', () => ({
  Queue: class { add = mocks.add; getJob = mocks.getJob; close = mocks.close; },
  Worker: class { constructor(...args: unknown[]) { mocks.worker(...args); } on = vi.fn(); close = mocks.close; },
  UnrecoverableError: class extends Error {},
}));

import {
  createOrgGroupEvaluationWorker, orgGroupEvaluationJobId, processOrgGroupEvaluation, requestOrgGroupEvaluation,
  requestOrgGroupEvaluationAfterCommit, runOrgGroupInitialStamp, shutdownOrgGroupEvaluationJobs,
  type OrgGroupEvaluationJobData,
} from './orgGroupEvaluationJobs';

const GROUP = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const MARK = new Date('2026-12-06T10:00:01.000Z');

function data(overrides: Partial<OrgGroupEvaluationJobData> = {}): OrgGroupEvaluationJobData {
  return { type: 'org-group-evaluation', groupId: GROUP, reason: 'refresh', queuedAt: '2026-12-06T10:00:00.000Z', ...overrides };
}

function existingJob(state: string) {
  return { id: orgGroupEvaluationJobId(GROUP), getState: vi.fn().mockResolvedValue(state), remove: vi.fn().mockResolvedValue(undefined) };
}

beforeEach(async () => {
  await shutdownOrgGroupEvaluationJobs();
  vi.clearAllMocks();
  mocks.getJob.mockResolvedValue(undefined);
  mocks.add.mockResolvedValue({ id: 'queued' });
  mocks.recordFailure.mockResolvedValue(undefined);
  mocks.clearFanOut.mockResolvedValue(undefined);
  mocks.readMark.mockResolvedValue(null);
});

describe('org group evaluation queue (C3)', () => {
  it('uses one job id per group, which BullMQ accepts', () => {
    expect(orgGroupEvaluationJobId(GROUP)).toBe(`org-group-eval-${GROUP}`);
    expect(orgGroupEvaluationJobId(GROUP)).not.toContain(':');
  });

  it('coalesces by group id: a request while one is waiting adds nothing', async () => {
    await requestOrgGroupEvaluation(GROUP, 'refresh');
    expect(mocks.add).toHaveBeenCalledTimes(1);
    expect(mocks.add).toHaveBeenCalledWith('org-group-evaluation', expect.objectContaining({ groupId: GROUP, reason: 'refresh' }),
      expect.objectContaining({ jobId: `org-group-eval-${GROUP}`, attempts: 3, backoff: expect.objectContaining({ type: 'exponential' }) }));

    mocks.getJob.mockResolvedValueOnce(existingJob('delayed'));
    await requestOrgGroupEvaluation(GROUP, 'time_relative_sweep');
    expect(mocks.add).toHaveBeenCalledTimes(1);
  });

  it('adds a follow-up when the group is being evaluated, since the running job may have read it already', async () => {
    mocks.getJob.mockResolvedValueOnce(existingJob('active')).mockResolvedValueOnce(undefined);
    await requestOrgGroupEvaluation(GROUP, 'refresh');
    expect(mocks.add).toHaveBeenCalledTimes(1);
    expect(mocks.add.mock.calls[0]![2].jobId).toBe(`org-group-eval-${GROUP}-follow-up`);
  });

  it('replaces a finished job record under the group id', async () => {
    const finished = existingJob('completed');
    mocks.getJob.mockResolvedValueOnce(finished);
    await requestOrgGroupEvaluation(GROUP, 'refresh');
    expect(finished.remove).toHaveBeenCalled();
    expect(mocks.add).toHaveBeenCalledTimes(1);
  });

  it('the after-commit request enqueues only from the commit hook', async () => {
    requestOrgGroupEvaluationAfterCommit(GROUP, 'conversion');
    expect(mocks.add).not.toHaveBeenCalled();
    expect(mocks.afterCommit).toHaveBeenCalledTimes(1);
    await mocks.afterCommit.mock.calls[0]![1]();
    expect(mocks.add).toHaveBeenCalledTimes(1);
  });
});

describe('processOrgGroupEvaluation', () => {
  it('runs the whole-group evaluation under the row lock', async () => {
    mocks.evaluate.mockResolvedValue({ status: 'evaluated', orgId: ORG, added: 0, removed: 0, fanOutOwedAt: null });
    const result = await processOrgGroupEvaluation(data());
    expect(mocks.evaluate).toHaveBeenCalledWith(GROUP);
    expect(result).toMatchObject({ status: 'evaluated', referencingEnqueued: 0 });
  });

  it('enqueues the org groups whose rules reference the group when its members changed', async () => {
    mocks.evaluate.mockResolvedValue({ status: 'evaluated', orgId: ORG, added: 1, removed: 0, fanOutOwedAt: MARK });
    mocks.referencing.mockResolvedValue(['b-group', 'c-group']);
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const result = await processOrgGroupEvaluation(data(), { enqueue });
    expect(mocks.referencing).toHaveBeenCalledWith(ORG, GROUP);
    expect(enqueue.mock.calls).toEqual([['b-group', 'referenced_group_changed'], ['c-group', 'referenced_group_changed']]);
    expect(result.referencingEnqueued).toBe(2);
  });

  it('enqueues nothing when the members did not change', async () => {
    mocks.evaluate.mockResolvedValue({ status: 'evaluated', orgId: ORG, added: 0, removed: 0, fanOutOwedAt: null });
    const enqueue = vi.fn();
    await processOrgGroupEvaluation(data(), { enqueue });
    expect(mocks.referencing).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('a group that is gone or has no rule enqueues nothing', async () => {
    const enqueue = vi.fn();
    for (const status of ['gone', 'no_rule'] as const) {
      mocks.evaluate.mockResolvedValueOnce({ status, orgId: null, added: 0, removed: 0, fanOutOwedAt: null });
      expect((await processOrgGroupEvaluation(data(), { enqueue })).status).toBe(status);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('a failed evaluation fails the job, so BullMQ retries it', async () => {
    mocks.evaluate.mockRejectedValue(new Error('deadlock detected'));
    await expect(processOrgGroupEvaluation(data())).rejects.toThrow('deadlock detected');
  });
});

describe('a failed evaluation is recorded on the group (#13430 item 1)', () => {
  beforeEach(() => {
    mocks.evaluate.mockReset();
    mocks.referencing.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('records the failure time and still fails the job, so BullMQ retries it', async () => {
    mocks.evaluate.mockRejectedValue(new Error('deadlock detected'));
    const before = Date.now();
    await expect(processOrgGroupEvaluation(data())).rejects.toThrow('deadlock detected');
    // With the attempt's start, so a success that landed since is not overwritten.
    expect(mocks.recordFailure).toHaveBeenCalledWith(GROUP, expect.any(Date));
    const startedAt = (mocks.recordFailure.mock.calls[0]![1] as Date).getTime();
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(startedAt).toBeLessThanOrEqual(Date.now());
  });

  it('a failing evaluation still repays the fan-out an earlier evaluation left owed, then fails', async () => {
    mocks.evaluate.mockRejectedValue(new Error('invalid filter'));
    mocks.readMark.mockResolvedValue({ orgId: ORG, fanOutOwedAt: MARK });
    mocks.referencing.mockResolvedValue(['b-group']);
    const enqueue = vi.fn().mockResolvedValue(undefined);
    await expect(processOrgGroupEvaluation(data(), { enqueue })).rejects.toThrow('invalid filter');
    expect(enqueue.mock.calls).toEqual([['b-group', 'referenced_group_changed']]);
    expect(mocks.clearFanOut).toHaveBeenCalledWith(GROUP, MARK);
  });

  it('a failed repayment keeps the mark and the evaluation error is what the caller sees', async () => {
    mocks.evaluate.mockRejectedValue(new Error('invalid filter'));
    mocks.readMark.mockResolvedValue({ orgId: ORG, fanOutOwedAt: MARK });
    mocks.referencing.mockResolvedValue(['b-group']);
    await expect(processOrgGroupEvaluation(data(), { enqueue: vi.fn().mockRejectedValue(new Error('redis unavailable')) }))
      .rejects.toThrow('invalid filter');
    expect(mocks.clearFanOut).not.toHaveBeenCalled();
  });

  it('a failure to record it does not hide the evaluation error', async () => {
    mocks.evaluate.mockRejectedValue(new Error('deadlock detected'));
    mocks.recordFailure.mockRejectedValueOnce(new Error('connection reset'));
    await expect(processOrgGroupEvaluation(data())).rejects.toThrow('deadlock detected');
  });

  it('a failed fan-out is not an evaluation failure: the group\'s own members are current', async () => {
    mocks.evaluate.mockResolvedValue({ status: 'evaluated', orgId: ORG, added: 1, removed: 0, fanOutOwedAt: MARK });
    mocks.referencing.mockRejectedValue(new Error('connection reset'));
    await expect(processOrgGroupEvaluation(data())).rejects.toThrow('connection reset');
    expect(mocks.recordFailure).not.toHaveBeenCalled();
  });
});

describe('fan-out to referencing groups is owed until done, on the group row (#13430 items 3, 4)', () => {
  beforeEach(() => {
    mocks.evaluate.mockReset();
    mocks.referencing.mockReset();
  });

  /** A BullMQ job as the worker sees it. */
  function mockJob(overrides: Partial<OrgGroupEvaluationJobData> = {}) {
    return { id: orgGroupEvaluationJobId(GROUP), data: data(overrides) as OrgGroupEvaluationJobData, updateData: vi.fn() };
  }

  function workerProcessor(): (job: ReturnType<typeof mockJob>) => Promise<unknown> {
    createOrgGroupEvaluationWorker();
    return mocks.worker.mock.calls.at(-1)![1] as (job: ReturnType<typeof mockJob>) => Promise<unknown>;
  }

  function enqueuedGroupIds(): string[] {
    return mocks.add.mock.calls.map((call) => (call[1] as OrgGroupEvaluationJobData).groupId);
  }

  it('fans out from the stored mark even when its own evaluation changes nothing (a retry, the sweep or the backstop)', async () => {
    const process = workerProcessor();
    mocks.evaluate.mockResolvedValueOnce({ status: 'evaluated', orgId: ORG, added: 0, removed: 0, fanOutOwedAt: MARK });
    mocks.referencing.mockResolvedValueOnce(['b-group']);
    await process(mockJob());
    expect(enqueuedGroupIds()).toEqual(['b-group']);
    expect(mocks.add.mock.calls[0]![1]).toMatchObject({ groupId: 'b-group', reason: 'referenced_group_changed' });
    expect(mocks.clearFanOut).toHaveBeenCalledWith(GROUP, MARK);
  });

  it('a direct caller with no job (the software sweep) fans out from the stored mark on its retry', async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    mocks.evaluate.mockResolvedValueOnce({ status: 'evaluated', orgId: ORG, added: 0, removed: 0, fanOutOwedAt: MARK });
    mocks.referencing.mockResolvedValueOnce(['b-group']);
    const result = await processOrgGroupEvaluation({ groupId: GROUP, reason: 'periodic_sweep' }, { enqueue });
    expect(enqueue.mock.calls).toEqual([['b-group', 'referenced_group_changed']]);
    expect(result.referencingEnqueued).toBe(1);
    expect(mocks.clearFanOut).toHaveBeenCalledWith(GROUP, MARK);
  });

  it('the worker keeps no fan-out state on the job: the row holds it', async () => {
    const process = workerProcessor();
    const job = mockJob();
    mocks.evaluate.mockResolvedValueOnce({ status: 'evaluated', orgId: ORG, added: 1, removed: 0, fanOutOwedAt: MARK });
    mocks.referencing.mockResolvedValueOnce([]);
    await process(job);
    expect(job.updateData).not.toHaveBeenCalled();
    expect(mocks.clearFanOut).toHaveBeenCalledWith(GROUP, MARK);
  });

  it('no stored mark and no change: nothing to fan out and nothing to clear', async () => {
    const process = workerProcessor();
    mocks.evaluate.mockResolvedValueOnce({ status: 'evaluated', orgId: ORG, added: 0, removed: 0, fanOutOwedAt: null });
    await process(mockJob());
    expect(mocks.referencing).not.toHaveBeenCalled();
    expect(mocks.add).not.toHaveBeenCalled();
    expect(mocks.clearFanOut).not.toHaveBeenCalled();
  });

  it('a failed referencing enqueue fails the job after trying every group, and the mark stays for the retry', async () => {
    const process = workerProcessor();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.evaluate.mockResolvedValueOnce({ status: 'evaluated', orgId: ORG, added: 0, removed: 2, fanOutOwedAt: MARK });
    mocks.referencing.mockResolvedValueOnce(['b-group', 'c-group']);
    const failure = new Error('redis unavailable');
    mocks.add.mockRejectedValueOnce(failure).mockResolvedValueOnce({ id: 'queued' });
    await expect(process(mockJob())).rejects.toMatchObject({ name: 'AggregateError', errors: [failure] });
    expect(enqueuedGroupIds()).toEqual(['b-group', 'c-group']);
    expect(mocks.clearFanOut).not.toHaveBeenCalled();
  });

  it('a failure to clear the mark does not fail the job: it only costs a redundant fan-out later', async () => {
    const process = workerProcessor();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.evaluate.mockResolvedValueOnce({ status: 'evaluated', orgId: ORG, added: 1, removed: 0, fanOutOwedAt: MARK });
    mocks.referencing.mockResolvedValueOnce(['b-group']);
    mocks.clearFanOut.mockRejectedValueOnce(new Error('connection reset'));
    await expect(process(mockJob())).resolves.toMatchObject({ referencingEnqueued: 1 });
    // An error, not a warning: a clear that keeps failing repeats the fan-out every sweep.
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`fan-out mark of ${GROUP}`), expect.any(Error));
  });

  it('a job queued before the mark moved to the row still fans out from its job data', async () => {
    const process = workerProcessor();
    mocks.evaluate.mockResolvedValueOnce({ status: 'evaluated', orgId: ORG, added: 0, removed: 0, fanOutOwedAt: null });
    mocks.referencing.mockResolvedValueOnce(['b-group']);
    await process(mockJob({ fanOutOwed: true }));
    expect(enqueuedGroupIds()).toEqual(['b-group']);
  });

  it('never fans out to the group itself', async () => {
    const process = workerProcessor();
    mocks.evaluate.mockResolvedValueOnce({ status: 'evaluated', orgId: ORG, added: 1, removed: 0, fanOutOwedAt: MARK });
    mocks.referencing.mockResolvedValueOnce([GROUP, 'b-group']);
    await process(mockJob());
    expect(enqueuedGroupIds()).toEqual(['b-group']);
  });
});

describe('initial stamp', () => {
  function discovered(ids: string[]) {
    const where = vi.fn().mockResolvedValue(ids.map((id) => ({ id })));
    mocks.select.mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where }) });
  }

  it('enqueues every dynamic org group never evaluated, then sets the done marker', async () => {
    mocks.redisGet.mockResolvedValue(null);
    mocks.redisSet.mockResolvedValue('OK');
    discovered(['g1', 'g2']);
    const enqueue = vi.fn().mockResolvedValue(undefined);
    expect(await runOrgGroupInitialStamp({ enqueue })).toEqual({ skipped: false, enqueued: 2, failed: 0 });
    expect(enqueue.mock.calls).toEqual([['g1', 'initial_stamp'], ['g2', 'initial_stamp']]);
    expect(mocks.context).toHaveBeenCalled();
    expect(mocks.redisSet).toHaveBeenCalledTimes(1);
  });

  it('a failed enqueue leaves the marker unset, so the next start runs it again', async () => {
    mocks.redisGet.mockResolvedValue(null);
    discovered(['g1', 'g2']);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const enqueue = vi.fn().mockRejectedValueOnce(new Error('redis down')).mockResolvedValue(undefined);
    expect(await runOrgGroupInitialStamp({ enqueue })).toEqual({ skipped: false, enqueued: 1, failed: 1 });
    expect(mocks.redisSet).not.toHaveBeenCalled();
  });

  it('runs once: a done marker skips discovery', async () => {
    mocks.redisGet.mockResolvedValue('2026-12-06T10:00:00.000Z');
    const enqueue = vi.fn();
    expect(await runOrgGroupInitialStamp({ enqueue })).toEqual({ skipped: true, enqueued: 0, failed: 0 });
    expect(mocks.select).not.toHaveBeenCalled();
  });
});
