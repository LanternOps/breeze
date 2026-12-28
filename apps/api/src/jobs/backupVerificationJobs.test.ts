import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const queueAdd = vi.fn();
  const queueAddBulk = vi.fn();
  const getRepeatableJobs = vi.fn().mockResolvedValue([]);
  const removeRepeatableByKey = vi.fn();
  return {
    queueAdd,
    queueAddBulk,
    getRepeatableJobs,
    removeRepeatableByKey,
    QueueMockCtor: vi.fn(function QueueMock() {
      return { add: queueAdd, addBulk: queueAddBulk, getRepeatableJobs, removeRepeatableByKey, close: vi.fn() };
    }),
    WorkerMockCtor: vi.fn(function WorkerMock() {
      return { on: vi.fn(), close: vi.fn() };
    }),
    planScheduledTestRestores: vi.fn(),
    dispatchScheduledTestRestore: vi.fn(),
    recalculateReadinessScores: vi.fn(async () => 0),
  };
});

vi.mock('bullmq', () => ({ Queue: mocks.QueueMockCtor, Worker: mocks.WorkerMockCtor }));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('../db', () => ({ withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()) }));
vi.mock('../routes/backup/verificationService', () => ({
  ensurePostBackupIntegrityChecks: vi.fn(async () => 0),
  recalculateReadinessScores: mocks.recalculateReadinessScores,
  timeoutStaleVerifications: vi.fn(async () => 0),
  planScheduledTestRestores: mocks.planScheduledTestRestores,
  dispatchScheduledTestRestore: mocks.dispatchScheduledTestRestore,
}));

import { initializeBackupVerificationJobs, shutdownBackupVerificationJobs } from './backupVerificationJobs';
import { jobSchedule } from './scheduleRegistry';
import { TEST_RESTORE_DISPATCH_WINDOW_MS } from '../routes/backup/testRestoreSampling';

type Processor = (job: { id?: string; data: Record<string, unknown> }) => Promise<unknown>;

function processor(): Processor {
  const calls = mocks.WorkerMockCtor.mock.calls as unknown as Array<[unknown, Processor]>;
  return calls[calls.length - 1]![1];
}

function target(i: number) {
  return {
    orgId: `org-${i % 3}`,
    deviceId: `device-${i}`,
    backupJobId: `job-${i}`,
    plannedAt: '2026-12-04T03:38:00.000Z',
  };
}

describe('backup verification jobs: scheduled test restore', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.getRepeatableJobs.mockResolvedValue([
      { name: 'weekly-test-restore', key: 'legacy-weekly' },
      { name: 'unrelated', key: 'other' },
    ]);
    await initializeBackupVerificationJobs();
  });

  afterEach(async () => {
    await shutdownBackupVerificationJobs();
  });

  it('runs the sampler daily and removes the legacy weekly repeatable', () => {
    expect(jobSchedule('backup-test-restore-sampler')).toMatch(/^\d+ \d+ \* \* \*$/);
    expect(mocks.removeRepeatableByKey).toHaveBeenCalledWith('legacy-weekly');
    expect(mocks.removeRepeatableByKey).not.toHaveBeenCalledWith('other');
    expect(mocks.queueAdd).toHaveBeenCalledWith(
      'test-restore-sampler',
      expect.objectContaining({ type: 'test-restore-sampler' }),
      expect.objectContaining({ repeat: { pattern: jobSchedule('backup-test-restore-sampler') } }),
    );
    expect(mocks.queueAdd).not.toHaveBeenCalledWith('weekly-test-restore', expect.anything(), expect.anything());
  });

  it('the sampler enqueues one delayed dispatch per target, spread over the window and deduped per device and day', async () => {
    const targets = Array.from({ length: 1_200 }, (_, i) => target(i));
    mocks.planScheduledTestRestores.mockResolvedValue({
      targets,
      stats: { organizations: 3, devices: 5_000, due: 2_000, selected: targets.length },
    });

    const result = await processor()({ data: { type: 'test-restore-sampler', queuedAt: '' } });

    expect(mocks.planScheduledTestRestores).toHaveBeenCalledTimes(1);
    // Nothing is dispatched inline: the pass only enqueues.
    expect(mocks.dispatchScheduledTestRestore).not.toHaveBeenCalled();
    const jobs = mocks.queueAddBulk.mock.calls.flatMap(([batch]) => batch as Array<{ name: string; data: any; opts: any }>);
    // Bounded Redis round trips: batches, not one call per job or one giant call.
    expect(mocks.queueAddBulk.mock.calls.length).toBeGreaterThan(1);
    for (const [batch] of mocks.queueAddBulk.mock.calls) expect((batch as unknown[]).length).toBeLessThanOrEqual(500);
    expect(jobs).toHaveLength(targets.length);
    expect(jobs[0]).toMatchObject({
      name: 'test-restore-dispatch',
      data: { type: 'test-restore-dispatch', target: targets[0] },
      opts: { jobId: 'test-restore-dispatch-device-0-2026-12-04' },
    });
    for (const job of jobs) {
      expect(job.opts.jobId).not.toContain(':');
      expect(job.opts.removeOnComplete).toEqual({ age: expect.any(Number) });
      expect(job.opts.delay).toBeGreaterThanOrEqual(0);
      expect(job.opts.delay).toBeLessThan(TEST_RESTORE_DISPATCH_WINDOW_MS);
    }
    expect(new Set(jobs.map((j) => Math.floor(j.opts.delay / 3_600_000))).size).toBeGreaterThan(10);
    expect(result).toMatchObject({ planned: targets.length, devices: 5_000 });
  });

  it('a dispatch job dispatches its one target', async () => {
    mocks.dispatchScheduledTestRestore.mockResolvedValue(true);
    const result = await processor()({ data: { type: 'test-restore-dispatch', target: target(7) } });
    expect(mocks.dispatchScheduledTestRestore).toHaveBeenCalledWith(target(7));
    expect(result).toEqual({ dispatched: true });
  });

  it('a legacy weekly job still in the queue at deploy runs the sampler, not the readiness recalculation', async () => {
    mocks.planScheduledTestRestores.mockResolvedValue({ targets: [], stats: { organizations: 0, devices: 0, due: 0, selected: 0 } });
    await processor()({ data: { type: 'weekly-test-restore', queuedAt: '' } });
    expect(mocks.planScheduledTestRestores).toHaveBeenCalledTimes(1);
    expect(mocks.recalculateReadinessScores).not.toHaveBeenCalled();
  });
});
