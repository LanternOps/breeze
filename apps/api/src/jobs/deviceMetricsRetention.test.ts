import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { addMock, getJobsMock, dbExecuteMock, capturedWorkerProcessor } = vi.hoisted(() => ({
  addMock: vi.fn(),
  getJobsMock: vi.fn(),
  dbExecuteMock: vi.fn(),
  capturedWorkerProcessor: { current: null as null | ((job: { data: Record<string, unknown> }) => Promise<unknown>) },
}));
vi.hoisted(() => {
  // Pacing has its own suite (retentionPacing.test.ts); do not wait for real pauses here.
  process.env.DEVICE_METRICS_RETENTION_BATCH_PAUSE_MS = '0';
});

vi.mock('bullmq', () => ({
  Queue: class {
    add = (...args: unknown[]) => addMock(...(args as []));
    getJobs = (...args: unknown[]) => getJobsMock(...(args as []));
    getRepeatableJobs = async () => [];
    removeRepeatableByKey = async () => undefined;
    close = async () => undefined;
  },
  Worker: class {
    constructor(_name: string, processor: (job: { data: Record<string, unknown> }) => Promise<unknown>) {
      capturedWorkerProcessor.current = processor;
    }
    on = vi.fn();
    close = async () => undefined;
  },
  Job: class {},
}));

// Avoid real Redis/DB/Sentry side effects when importing the module under test.
vi.mock('../db', () => ({
  db: { execute: (...args: unknown[]) => dbExecuteMock(...(args as [])) },
  withSystemDbAccessContext: (fn: any) => fn(),
  runOutsideDbContext: (fn: any) => fn(),
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}) }));
vi.mock('../services/sentry', () => ({ captureException: () => {}, captureMessage: () => {} }));
vi.mock('../services/retentionMetrics', () => ({ recordRetentionRun: () => {} }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: () => {} }));

import {
  __testOnly,
  clampRetentionDays,
  createDeviceMetricsRetentionWorker,
  resolveRetentionDays,
  shutdownDeviceMetricsRetention,
} from './deviceMetricsRetention';

describe('clampRetentionDays', () => {
  it('keeps an in-range value untouched', () => {
    expect(clampRetentionDays(30)).toBe(30);
  });

  it('raises anything below one day to one day', () => {
    expect(clampRetentionDays(0)).toBe(1);
    expect(clampRetentionDays(-5)).toBe(1);
  });

  it('caps at one year so a typo cannot disable retention outright', () => {
    expect(clampRetentionDays(100000)).toBe(365);
  });
});

describe('resolveRetentionDays', () => {
  it('uses the configured value when it parses', () => {
    expect(resolveRetentionDays('45', 30)).toBe(45);
  });

  it('falls back when the value is unset', () => {
    expect(resolveRetentionDays(undefined, 30)).toBe(30);
    expect(resolveRetentionDays('', 30)).toBe(30);
  });

  // A clamp alone cannot save this: Math.max(1, NaN) is NaN, which reaches
  // `new Date(NaN).toISOString()` and throws RangeError on every run.
  it('falls back on unparseable input rather than producing NaN', () => {
    const result = resolveRetentionDays('nonsense', 30);
    expect(Number.isNaN(result)).toBe(false);
    expect(result).toBe(30);
  });

  // `=0` reads as "no retention"; clamping to 1 would delete almost everything.
  it('falls back on zero rather than clamping it to a one-day window', () => {
    expect(resolveRetentionDays('0', 30)).toBe(30);
  });

  it('still clamps an out-of-range configured value', () => {
    expect(resolveRetentionDays('100000', 30)).toBe(365);
    expect(resolveRetentionDays('-5', 30)).toBe(30);
  });
});

describe('device metrics retention run', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    addMock.mockResolvedValue(undefined);
    getJobsMock.mockResolvedValue([]);
    dbExecuteMock.mockResolvedValue({ rowCount: 0 });
    capturedWorkerProcessor.current = null;
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    warnSpy.mockRestore();
    logSpy.mockRestore();
    await shutdownDeviceMetricsRetention();
  });

  // One run removes at most BATCH_SIZE * MAX_BATCHES rows. A 10,000-device
  // fleet at a 60-second heartbeat adds 14.4M rows a day, so the daily run
  // alone falls behind; the chain lets a day's runs remove more than a day's
  // ingest at that size.
  it('removes more rows a day than a 10,000-device fleet adds at the default heartbeat', () => {
    const perRun = __testOnly.BATCH_SIZE * __testOnly.MAX_BATCHES;
    const perDay = perRun * (1 + __testOnly.MAX_FOLLOW_UPS);
    expect(perDay).toBeGreaterThan(10_000 * 1_440);
  });

  it('queues a follow-up run when rows remain after the batch cap', async () => {
    dbExecuteMock.mockResolvedValue({ rowCount: __testOnly.BATCH_SIZE });
    createDeviceMetricsRetentionWorker();

    const result = await capturedWorkerProcessor.current!({ data: { retentionDays: 90 } });

    expect(result).toMatchObject({ hasMore: true, followUpQueued: true });
    expect(addMock).toHaveBeenCalledTimes(1);
    const [name, data, opts] = addMock.mock.calls[0] as [string, Record<string, unknown>, Record<string, unknown>];
    expect(name).toBe('cleanup-follow-up');
    // The follow-up keeps the window its chain started with, whatever the
    // process that runs it is configured with.
    expect(data).toEqual({ followUp: 1, retentionDays: 90 });
    expect(opts).toMatchObject({
      jobId: 'device-metrics-retention-follow-up-1',
      delay: __testOnly.FOLLOW_UP_DELAY_MS,
      removeOnComplete: true,
      removeOnFail: true,
    });
  });

  it('does not start a second chain while a follow-up is already waiting', async () => {
    dbExecuteMock.mockResolvedValue({ rowCount: __testOnly.BATCH_SIZE });
    getJobsMock.mockResolvedValue([{ name: 'cleanup-follow-up', data: { followUp: 2 } }]);
    createDeviceMetricsRetentionWorker();

    const result = await capturedWorkerProcessor.current!({ data: {} });

    expect(result).toMatchObject({ hasMore: true, followUpQueued: false });
    expect(addMock).not.toHaveBeenCalled();
  });

  it('stops queueing follow-ups once the chain reaches its bound', async () => {
    dbExecuteMock.mockResolvedValue({ rowCount: __testOnly.BATCH_SIZE });
    createDeviceMetricsRetentionWorker();

    const result = await capturedWorkerProcessor.current!({ data: { followUp: __testOnly.MAX_FOLLOW_UPS } });

    expect(result).toMatchObject({ hasMore: true, followUpQueued: false });
    expect(addMock).not.toHaveBeenCalled();
  });

  it('does not queue a follow-up after a clean drain', async () => {
    dbExecuteMock.mockResolvedValueOnce({ rowCount: 5 });
    createDeviceMetricsRetentionWorker();

    const result = await capturedWorkerProcessor.current!({ data: {} });

    expect(result).toMatchObject({ hasMore: false, followUpQueued: false });
    expect(addMock).not.toHaveBeenCalled();
  });
});
