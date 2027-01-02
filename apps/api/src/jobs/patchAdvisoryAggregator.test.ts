import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  addMock,
  getRepeatableJobsMock,
  removeRepeatableByKeyMock,
  queueCloseMock,
  workerCloseMock,
  runMock,
  captureExceptionMock,
  attachWorkerObservabilityMock,
  capturedWorkerProcessor,
  callOrder,
} = vi.hoisted(() => ({
  addMock: vi.fn(),
  getRepeatableJobsMock: vi.fn(),
  removeRepeatableByKeyMock: vi.fn(),
  queueCloseMock: vi.fn(),
  workerCloseMock: vi.fn(),
  runMock: vi.fn(),
  captureExceptionMock: vi.fn(),
  attachWorkerObservabilityMock: vi.fn(),
  capturedWorkerProcessor: { current: null as null | (() => Promise<unknown>) },
  callOrder: [] as string[],
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = (...args: unknown[]) => { callOrder.push('add'); return addMock(...(args as [])); };
    getRepeatableJobs = () => { callOrder.push('getRepeatableJobs'); return getRepeatableJobsMock(); };
    removeRepeatableByKey = (...args: unknown[]) => { callOrder.push('remove'); return removeRepeatableByKeyMock(...(args as [])); };
    close = () => queueCloseMock();
  },
  Worker: class {
    constructor(_name: string, processor: () => Promise<unknown>) {
      capturedWorkerProcessor.current = processor;
    }
    on = vi.fn();
    close = () => workerCloseMock();
  },
}));

vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/sentry', () => ({ captureException: (...a: unknown[]) => captureExceptionMock(...(a as [])) }));
vi.mock('./workerObservability', () => ({
  attachWorkerObservability: (...a: unknown[]) => attachWorkerObservabilityMock(...(a as [])),
}));
vi.mock('../services/patchAdvisories/aggregate', () => ({
  runAdvisoryAggregation: (...a: unknown[]) => runMock(...(a as [])),
}));

import {
  PATCH_ADVISORY_AGGREGATOR_EVERY_MS,
  PATCH_ADVISORY_AGGREGATOR_QUEUE,
  initializePatchAdvisoryAggregatorWorker,
  runPatchAdvisoryAggregatorJob,
  shutdownPatchAdvisoryAggregatorWorker,
} from './patchAdvisoryAggregator';

describe('patch advisory aggregator job (#14135)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    callOrder.length = 0;
    delete process.env.PATCH_ADVISORY_AGGREGATION_ENABLED;
    getRepeatableJobsMock.mockResolvedValue([
      { name: 'patch-advisory-aggregator', key: 'old-key' },
      { name: 'patch-advisory-aggregator', key: 'stale-key' },
    ]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(async () => {
    await shutdownPatchAdvisoryAggregatorWorker();
    vi.restoreAllMocks();
    delete process.env.PATCH_ADVISORY_AGGREGATION_ENABLED;
  });

  it('every 15 minutes on its own queue, replacing any earlier repeatable', async () => {
    expect(PATCH_ADVISORY_AGGREGATOR_QUEUE).toBe('patch-advisory-aggregator');
    expect(PATCH_ADVISORY_AGGREGATOR_EVERY_MS).toBe(15 * 60_000);
    await initializePatchAdvisoryAggregatorWorker();
    expect(removeRepeatableByKeyMock.mock.calls.map((c) => c[0])).toEqual(['old-key', 'stale-key']);
    expect(addMock).toHaveBeenCalledTimes(1);
    expect(addMock.mock.calls[0]![2]).toMatchObject({
      jobId: 'patch-advisory-aggregator',
      repeat: { every: 15 * 60_000 },
    });
    expect(callOrder.lastIndexOf('remove')).toBeLessThan(callOrder.indexOf('add'));
    expect(attachWorkerObservabilityMock).toHaveBeenCalledWith(expect.anything(), 'patchAdvisoryAggregator');
  });

  it('the kill switch removes the repeatable and schedules nothing', async () => {
    process.env.PATCH_ADVISORY_AGGREGATION_ENABLED = 'false';
    await initializePatchAdvisoryAggregatorWorker();
    expect(removeRepeatableByKeyMock).toHaveBeenCalledTimes(2);
    expect(addMock).not.toHaveBeenCalled();
  });

  it('a job that fires while switched off does nothing', async () => {
    process.env.PATCH_ADVISORY_AGGREGATION_ENABLED = 'off';
    expect(await runPatchAdvisoryAggregatorJob()).toEqual({ skipped: 'disabled' });
    expect(runMock).not.toHaveBeenCalled();
  });

  it('runs the aggregation through the worker', async () => {
    runMock.mockResolvedValue({ created: 1, renewed: 0, activated: 0, expired: 0 });
    await initializePatchAdvisoryAggregatorWorker();
    expect(await capturedWorkerProcessor.current!()).toEqual({ created: 1, renewed: 0, activated: 0, expired: 0 });
    expect(runMock).toHaveBeenCalledTimes(1);
  });

  it('a failed run is logged and rethrown, so the job is marked failed and the worker reports it', async () => {
    const err = new Error('db down');
    runMock.mockRejectedValue(err);
    await expect(runPatchAdvisoryAggregatorJob()).rejects.toBe(err);
    expect(console.error).toHaveBeenCalled();
    // Reported once, by attachWorkerObservability's failure handler, not here too.
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('a scheduling failure closes the worker and rethrows', async () => {
    getRepeatableJobsMock.mockRejectedValue(new Error('redis down'));
    await expect(initializePatchAdvisoryAggregatorWorker()).rejects.toThrow('redis down');
    expect(workerCloseMock).toHaveBeenCalled();
  });
});
