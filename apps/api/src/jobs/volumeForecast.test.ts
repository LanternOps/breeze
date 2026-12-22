import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { schedule, addBulk, attach, compute, onComputed, select, workers } = vi.hoisted(() => ({
  schedule: vi.fn(), addBulk: vi.fn(), attach: vi.fn(), compute: vi.fn(), onComputed: vi.fn(), select: vi.fn(),
  workers: [] as Array<{ processor: (job: { name: string; data: unknown }) => Promise<unknown>; opts: Record<string, unknown> }>,
}));
vi.mock('bullmq', () => ({
  Queue: class { upsertJobScheduler = schedule; addBulk = addBulk; close = vi.fn(); },
  Worker: class {
    on = vi.fn(); close = vi.fn();
    constructor(_name: string, processor: (job: { name: string; data: unknown }) => Promise<unknown>, opts: Record<string, unknown>) {
      workers.push({ processor, opts });
    }
  },
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: attach }));
vi.mock('../services/volumeForecastRun', () => ({
  computeOrgVolumeForecasts: compute, onVolumeForecastsComputed: onComputed,
}));
vi.mock('../db', () => ({
  db: { selectDistinct: select },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

import * as jobModule from './volumeForecast';
import { initializeVolumeForecastWorker, shutdownVolumeForecastWorker } from './volumeForecast';
import * as serviceModule from '../services/volumeForecastRun';
import { jobSchedule } from './scheduleRegistry';

/** `db.selectDistinct(...).from(...)` resolving to `rows`. */
function orgRows(rows: Array<{ orgId: string }>) {
  select.mockReturnValue({ from: vi.fn().mockResolvedValue(rows) });
}

describe('volume forecast job', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    workers.length = 0;
    await shutdownVolumeForecastWorker();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses its registry slot: daily at 00:33 UTC', () => {
    expect(jobSchedule('volume-forecast')).toBe('33 0 * * *');
  });

  it('registers the daily scan on its registry slot, one org at a time, and attaches observability', async () => {
    await initializeVolumeForecastWorker();
    expect(schedule).toHaveBeenCalledWith('volume-forecast', { pattern: jobSchedule('volume-forecast') },
      expect.objectContaining({ name: 'scan-orgs' }));
    expect(attach).toHaveBeenCalledWith(expect.anything(), 'volumeForecast');
    expect(workers).toHaveLength(1);
    expect(workers[0]!.opts).toMatchObject({ concurrency: 1 });
  });

  it('the scan enqueues one compute job per org, keyed by org and day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T00:33:00Z'));
    orgRows([{ orgId: 'o1' }, { orgId: 'o2' }]);
    await initializeVolumeForecastWorker();

    await expect(workers[0]!.processor({ name: 'scan-orgs', data: {} })).resolves.toEqual({ queued: 2, today: '2026-12-03' });

    expect(addBulk).toHaveBeenCalledWith([
      { name: 'compute-org', data: { orgId: 'o1', today: '2026-12-03' },
        opts: expect.objectContaining({ jobId: 'volume-forecast-o1-2026-12-03', attempts: 2, backoff: { type: 'exponential', delay: 60_000 } }) },
      { name: 'compute-org', data: { orgId: 'o2', today: '2026-12-03' },
        opts: expect.objectContaining({ jobId: 'volume-forecast-o2-2026-12-03', attempts: 2 }) },
    ]);
  });

  it('a scan with no orgs enqueues nothing', async () => {
    orgRows([]);
    await initializeVolumeForecastWorker();
    await workers[0]!.processor({ name: 'scan-orgs', data: {} });
    expect(addBulk).not.toHaveBeenCalled();
  });

  it('a compute job runs the org with the day it was scanned for, and rejects when the org fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T01:10:00Z'));
    await initializeVolumeForecastWorker();
    compute.mockResolvedValueOnce({ computed: 3, cleared: 1 });

    await expect(workers[0]!.processor({ name: 'compute-org', data: { orgId: 'o1', today: '2026-12-02' } }))
      .resolves.toEqual({ computed: 3, cleared: 1 });
    expect(compute).toHaveBeenCalledWith('o1', '2026-12-02');

    compute.mockRejectedValueOnce(new Error('org failed'));
    await expect(workers[0]!.processor({ name: 'compute-org', data: { orgId: 'o1', today: '2026-12-02' } }))
      .rejects.toThrow('org failed');
  });

  it('refuses a compute job without an org or a day, and an unknown job name', async () => {
    await initializeVolumeForecastWorker();
    await expect(workers[0]!.processor({ name: 'compute-org', data: { orgId: 'o1' } })).rejects.toThrow();
    await expect(workers[0]!.processor({ name: 'compute-org', data: { today: '2026-12-02' } })).rejects.toThrow();
    await expect(workers[0]!.processor({ name: 'nope', data: {} })).rejects.toThrow(/unknown job/);
    expect(compute).not.toHaveBeenCalled();
  });

  it('re-exports the C4 functions', () => {
    expect(jobModule.computeOrgVolumeForecasts).toBe(serviceModule.computeOrgVolumeForecasts);
    expect(jobModule.onVolumeForecastsComputed).toBe(serviceModule.onVolumeForecastsComputed);
  });
});
