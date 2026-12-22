/**
 * The metrics-style sweepers (device metrics, process samples, service and
 * process check results) delete in ctid batches. Each batch must commit in
 * its own short system transaction, and one run must stop after a bounded
 * number of batches, reporting the rest as backlog, instead of draining a
 * whole table inside one transaction that holds every lock until the end.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { executeMock, contextOpens, capturedProcessor } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  contextOpens: { count: 0 },
  capturedProcessor: { current: null as null | ((job: { data: Record<string, unknown> }) => Promise<unknown>) },
}));
vi.hoisted(() => {
  // Pacing has its own suite (retentionPacing.test.ts); do not wait for real pauses here.
  process.env.DEVICE_METRICS_RETENTION_BATCH_PAUSE_MS = '0';
  process.env.PROCESS_SAMPLE_RETENTION_BATCH_PAUSE_MS = '0';
});

vi.mock('bullmq', () => ({
  Queue: class {
    add = vi.fn();
    getRepeatableJobs = vi.fn(async () => []);
    removeRepeatableByKey = vi.fn();
    close = vi.fn();
  },
  Worker: class {
    constructor(_name: string, processor: (job: { data: Record<string, unknown> }) => Promise<unknown>) {
      capturedProcessor.current = processor;
    }
    on = vi.fn();
    close = vi.fn();
  },
  Job: class {},
}));
vi.mock('../db', () => ({
  db: { execute: (...args: unknown[]) => executeMock(...(args as [])) },
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => {
    contextOpens.count += 1;
    return fn();
  },
  runOutsideDbContext: (fn: () => unknown) => fn(),
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}) }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('../services/retentionMetrics', () => ({ recordRetentionRun: vi.fn() }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

const SWEEPERS: Array<[string, () => Promise<() => unknown>]> = [
  ['deviceMetricsRetention', async () => (await import('./deviceMetricsRetention')).createDeviceMetricsRetentionWorker],
  ['processSampleRetention', async () => (await import('./processSampleRetention')).createProcessSampleRetentionWorker],
  ['serviceProcessCheckRetention', async () => (await import('./serviceProcessCheckRetention')).createServiceProcessCheckRetentionWorker],
];

async function processorFor(load: () => Promise<() => unknown>) {
  (await load())();
  return capturedProcessor.current!;
}

describe.each(SWEEPERS)('%s', (_name, load) => {
  beforeEach(() => {
    vi.resetAllMocks();
    contextOpens.count = 0;
    capturedProcessor.current = null;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('commits each batch in its own system transaction', async () => {
    const run = await processorFor(load);
    executeMock
      .mockResolvedValueOnce({ rowCount: 10_000 })
      .mockResolvedValueOnce({ rowCount: 10_000 })
      .mockResolvedValueOnce({ rowCount: 3 });

    const result = await run({ data: {} });

    expect(executeMock).toHaveBeenCalledTimes(3);
    expect(contextOpens.count).toBe(3);
    expect(result).toMatchObject({ deleted: 20_003, hasMore: false });
  });

  it('stops after a bounded number of batches and reports the backlog', async () => {
    const run = await processorFor(load);
    // Always a full batch. Fail fast instead of hanging if nothing bounds the loop.
    executeMock.mockImplementation(async () => {
      if (executeMock.mock.calls.length > 50_000) throw new Error('unbounded delete loop');
      return { rowCount: 10_000 };
    });

    const result = await run({ data: {} });

    expect(result).toMatchObject({ hasMore: true });
    expect(executeMock.mock.calls.length).toBeLessThanOrEqual(5_000);
  });
});
