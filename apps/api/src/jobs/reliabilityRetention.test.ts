import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  addMock,
  getRepeatableJobsMock,
  removeRepeatableByKeyMock,
  queueCloseMock,
  workerCloseMock,
  withSystemDbAccessContextMock,
  dbExecuteMock,
  capturedWorkerProcessor,
} = vi.hoisted(() => ({
  addMock: vi.fn(),
  getRepeatableJobsMock: vi.fn(),
  removeRepeatableByKeyMock: vi.fn(),
  queueCloseMock: vi.fn(),
  workerCloseMock: vi.fn(),
  withSystemDbAccessContextMock: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  dbExecuteMock: vi.fn(),
  capturedWorkerProcessor: { current: null as null | ((job: { data: Record<string, unknown> }) => Promise<unknown>) },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = (...args: unknown[]) => addMock(...(args as []));
    getRepeatableJobs = () => getRepeatableJobsMock();
    removeRepeatableByKey = (...args: unknown[]) => removeRepeatableByKeyMock(...(args as []));
    close = () => queueCloseMock();
  },
  Worker: class {
    constructor(_name: string, processor: (job: { data: Record<string, unknown> }) => Promise<unknown>) {
      capturedWorkerProcessor.current = processor;
    }
    on = vi.fn();
    close = () => workerCloseMock();
  },
  Job: class {},
}));

vi.mock('../db', () => ({
  db: {
    execute: (...args: unknown[]) => dbExecuteMock(...(args as [])),
  },
  withSystemDbAccessContext: (fn: () => Promise<unknown>) => withSystemDbAccessContextMock(fn),
}));

vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

import {
  __testOnly,
  createReliabilityRetentionWorker,
  initializeReliabilityRetention,
  shutdownReliabilityRetention,
} from './reliabilityRetention';

describe('reliability retention worker', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    withSystemDbAccessContextMock.mockImplementation(async (fn: () => Promise<unknown>) => fn());
    getRepeatableJobsMock.mockResolvedValue([]);
    removeRepeatableByKeyMock.mockResolvedValue(undefined);
    addMock.mockResolvedValue(undefined);
    queueCloseMock.mockResolvedValue(undefined);
    workerCloseMock.mockResolvedValue(undefined);
    dbExecuteMock.mockResolvedValue({ rowCount: 0 });
    capturedWorkerProcessor.current = null;
  });

  afterEach(async () => {
    await shutdownReliabilityRetention();
  });

  it('registers a repeatable pruning job with a stable jobId', async () => {
    await initializeReliabilityRetention();

    expect(addMock).toHaveBeenCalledWith(
      __testOnly.JOB_NAME,
      expect.objectContaining({
        retentionDays: expect.any(Number),
        batchSize: __testOnly.BATCH_SIZE,
        maxBatches: __testOnly.MAX_BATCHES,
      }),
      expect.objectContaining({
        jobId: __testOnly.REPEAT_JOB_ID,
        // Staggered daily slot, not an epoch-anchored interval (scheduleRegistry.ts).
        repeat: { pattern: '3 14 * * *' },
      }),
    );
  });

  it('prunes reliability history in bounded batches inside system DB context', async () => {
    dbExecuteMock
      .mockResolvedValueOnce({ rowCount: 4 })
      .mockResolvedValueOnce({ rowCount: 1 });
    createReliabilityRetentionWorker();

    const result = await capturedWorkerProcessor.current!({
      data: { retentionDays: 400, batchSize: 4, maxBatches: 3 },
    });

    expect(withSystemDbAccessContextMock).toHaveBeenCalledTimes(1);
    expect(dbExecuteMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      retentionDays: 400,
      deleted: 5,
      batches: 2,
      batchSize: 4,
      maxBatches: 3,
      hasMore: false,
    });
  });

  it('reports hasMore when every allowed batch is full', async () => {
    dbExecuteMock
      .mockResolvedValueOnce({ rowCount: 4 })
      .mockResolvedValueOnce({ rowCount: 4 });
    createReliabilityRetentionWorker();

    const result = await capturedWorkerProcessor.current!({
      data: { retentionDays: 400, batchSize: 4, maxBatches: 2 },
    });

    expect(dbExecuteMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      deleted: 8,
      batches: 2,
      hasMore: true,
    });
  });

  // #4343: hasMore was only ever reported into an info-level log line, so a job
  // that never caught up looked identical to one that did.
  it('warns loudly when the batch cap leaves a backlog behind', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    dbExecuteMock
      .mockResolvedValueOnce({ rowCount: 4 })
      .mockResolvedValueOnce({ rowCount: 4 });
    createReliabilityRetentionWorker();

    await capturedWorkerProcessor.current!({
      data: { retentionDays: 400, batchSize: 4, maxBatches: 2 },
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('device_reliability_history');
    warn.mockRestore();
  });

  it('stays silent when the sweep drained the backlog', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    dbExecuteMock.mockResolvedValueOnce({ rowCount: 1 });
    createReliabilityRetentionWorker();

    await capturedWorkerProcessor.current!({
      data: { retentionDays: 400, batchSize: 4, maxBatches: 2 },
    });

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
  // A longer window is always kept as asked: no cap shortens it. Only a value
  // past any date a row could carry is held at the representable bound, which
  // deletes exactly the same rows (none older than that bound exist).
  it('keeps a job\'s window above ten years as asked, and a window past any real date without failing', async () => {
    dbExecuteMock.mockResolvedValue({ rowCount: 0 });
    createReliabilityRetentionWorker();

    const long = await capturedWorkerProcessor.current!({ data: { retentionDays: 5000, batchSize: 4, maxBatches: 1 } });
    expect(long).toMatchObject({ retentionDays: 5000 });

    const huge = await capturedWorkerProcessor.current!({ data: { retentionDays: 1e12, batchSize: 4, maxBatches: 1 } });
    expect((huge as { retentionDays: number }).retentionDays).toBeGreaterThanOrEqual(365_000);
  });
});
