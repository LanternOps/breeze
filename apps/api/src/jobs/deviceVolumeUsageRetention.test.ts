import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  getRepeatableJobs: vi.fn(),
  removeRepeatableByKey: vi.fn(),
  prune: vi.fn(),
  recordRetentionRun: vi.fn(),
  processor: { current: null as null | ((job: { data: Record<string, unknown> }) => Promise<unknown>) },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = (...args: unknown[]) => mocks.add(...args);
    getRepeatableJobs = () => mocks.getRepeatableJobs();
    removeRepeatableByKey = (...args: unknown[]) => mocks.removeRepeatableByKey(...args);
    close = vi.fn();
  },
  Worker: class {
    constructor(_name: string, processor: (job: { data: Record<string, unknown> }) => Promise<unknown>) {
      mocks.processor.current = processor;
    }
    on = vi.fn();
    close = vi.fn();
  },
  Job: class {},
}));

vi.mock('../db', () => ({ db: { execute: vi.fn() }, withSystemDbAccessContext: vi.fn(), runOutsideDbContext: (fn: () => unknown) => fn() }));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('../services/retentionMetrics', () => ({ recordRetentionRun: (...args: unknown[]) => mocks.recordRetentionRun(...args) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('./retentionBatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./retentionBatch')>();
  return { ...actual, pruneInCtidBatches: (...args: unknown[]) => mocks.prune(...args) };
});

import { jobSchedule } from './scheduleRegistry';
import {
  __testOnly,
  createDeviceVolumeUsageRetentionWorker,
  initializeDeviceVolumeUsageRetention,
  resolveVolumeUsageRetentionDays,
} from './deviceVolumeUsageRetention';

const dialect = new PgDialect();
const render = (where: SQL) => dialect.sqlToQuery(where);

describe('resolveVolumeUsageRetentionDays', () => {
  beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [undefined, 1095],
    ['', 1095],
    ['abc', 1095],
    ['30', 365],
    ['5000', 3650],
    ['730', 730],
    [400, 400],
    [10, 365],
  ] as const)('%s -> %s', (raw, expected) => {
    expect(resolveVolumeUsageRetentionDays(raw)).toBe(expected);
  });

  it('warns when a configured value is raised to the floor', () => {
    resolveVolumeUsageRetentionDays('30');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('365'));
  });
});

describe('device volume usage retention worker', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T01:53:00.000Z'));
    mocks.prune.mockReset();
    mocks.recordRetentionRun.mockReset();
    mocks.add.mockReset().mockResolvedValue(undefined);
    mocks.getRepeatableJobs.mockReset().mockResolvedValue([]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function run(data: Record<string, unknown> = {}) {
    createDeviceVolumeUsageRetentionWorker();
    return mocks.processor.current!({ data });
  }

  it('prunes history older than the window, then catalog rows left with no history', async () => {
    mocks.prune
      .mockResolvedValueOnce({ deleted: 40, batches: 1, hasMore: false })
      .mockResolvedValueOnce({ deleted: 2, batches: 1, hasMore: false });

    await run({ retentionDays: 1095 });

    expect(mocks.prune).toHaveBeenCalledTimes(2);
    const [history] = mocks.prune.mock.calls[0]!;
    expect(history).toMatchObject({ table: 'device_volume_usage_daily', batchSize: __testOnly.BATCH_SIZE, maxBatches: __testOnly.MAX_BATCHES });
    // 2026-12-03 minus 1095 days.
    expect(render(history.where)).toMatchObject({ sql: 'sample_day < $1::date', params: ['2023-12-04'] });

    const [catalog] = mocks.prune.mock.calls[1]!;
    expect(catalog.table).toBe('device_volumes');
    const rendered = render(catalog.where);
    expect(rendered.params).toEqual(['2023-12-04']);
    expect(rendered.sql.replace(/\s+/g, ' ').trim()).toBe(
      'last_recorded_on < $1::date AND NOT EXISTS ( SELECT 1 FROM device_volume_usage_daily h WHERE h.volume_id = device_volumes.id )',
    );
  });

  it('keeps the server window when a job payload asks for a shorter one', async () => {
    mocks.prune.mockResolvedValue({ deleted: 0, batches: 1, hasMore: false });
    await run({ retentionDays: 30 });
    // 2026-12-03 minus the 1095-day server window, not minus 30.
    expect(render(mocks.prune.mock.calls[0]![0].where).params).toEqual(['2023-12-04']);
  });

  it('records the run with the rows deleted and whether more remain', async () => {
    mocks.prune
      .mockResolvedValueOnce({ deleted: 10_000, batches: 200, hasMore: true })
      .mockResolvedValueOnce({ deleted: 3, batches: 1, hasMore: false });

    await expect(run()).resolves.toMatchObject({ deletedCount: 10_003, hasMore: true });
    expect(mocks.recordRetentionRun).toHaveBeenCalledWith('device_volume_usage_retention', { rowsDeleted: 10_003, incomplete: true });
  });

  it('registers on its own daily schedule slot', async () => {
    await initializeDeviceVolumeUsageRetention();
    expect(mocks.add).toHaveBeenCalledWith(
      'cleanup',
      expect.objectContaining({ retentionDays: 1095 }),
      expect.objectContaining({ repeat: { pattern: jobSchedule('device-volume-usage-retention') } }),
    );
    expect(__testOnly.QUEUE_NAME).toBe('device-volume-usage-retention');
  });
});
