import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  onVolumeForecastsComputed: vi.fn(),
  capture: vi.fn(),
  queue: { getJob: vi.fn(), add: vi.fn() },
  held: false,
}));

vi.mock('../../volumeForecastRun', () => ({ onVolumeForecastsComputed: mocks.onVolumeForecastsComputed }));
vi.mock('../../../jobs/alertWorker', () => ({ getAlertQueue: () => mocks.queue }));
vi.mock('../../sentry', () => ({ captureException: mocks.capture }));
vi.mock('../../../db', () => ({ hasDbAccessContext: () => mocks.held }));

import {
  __resetDiskRunwayForecastHookForTests,
  enqueueDiskRunwayEvaluation,
  registerDiskRunwayForecastHook,
} from './forecastHook';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const DAY = '2027-03-01';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.held = false;
  __resetDiskRunwayForecastHookForTests();
  mocks.queue.getJob.mockResolvedValue(undefined);
  mocks.queue.add.mockImplementation(async (_name: string, _data: unknown, opts: { jobId: string }) => ({ id: opts.jobId }));
});

describe('disk_runway forecast hook (#13090)', () => {
  it('registers one named handler however often it is called', () => {
    registerDiskRunwayForecastHook();
    registerDiskRunwayForecastHook();
    expect(mocks.onVolumeForecastsComputed).toHaveBeenCalledTimes(1);
    // The forecast job reports a throwing handler by its function name.
    expect(mocks.onVolumeForecastsComputed.mock.calls[0]![0]).toBe(enqueueDiskRunwayEvaluation);
    expect(enqueueDiskRunwayEvaluation.name).toBe('enqueueDiskRunwayEvaluation');
  });

  it('enqueues one job per org and day', async () => {
    await enqueueDiskRunwayEvaluation(ORG, DAY);
    expect(mocks.queue.getJob).toHaveBeenCalledWith(`alert-disk-runway-${ORG}-${DAY}`);
    expect(mocks.queue.add).toHaveBeenCalledExactlyOnceWith(
      'evaluate-disk-runway',
      { type: 'evaluate-disk-runway', orgId: ORG, today: DAY },
      expect.objectContaining({ jobId: `alert-disk-runway-${ORG}-${DAY}`, removeOnComplete: true }),
    );
  });

  it('a job already waiting for the same org and day is left alone (a retried forecast adds no second one)', async () => {
    mocks.queue.getJob.mockResolvedValue({ id: 'x', getState: async () => 'waiting', remove: vi.fn() });
    await enqueueDiskRunwayEvaluation(ORG, DAY);
    expect(mocks.queue.add).not.toHaveBeenCalled();
  });

  it('a failed job for the same org and day is replaced, so a retried forecast re-runs the pass', async () => {
    const remove = vi.fn(async () => undefined);
    mocks.queue.getJob.mockResolvedValue({ id: 'x', getState: async () => 'failed', remove });
    await enqueueDiskRunwayEvaluation(ORG, DAY);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(mocks.queue.add).toHaveBeenCalledTimes(1);
  });

  it('a failed enqueue is reported and never thrown into the forecast job', async () => {
    mocks.queue.add.mockRejectedValueOnce(new Error('redis down'));
    await expect(enqueueDiskRunwayEvaluation(ORG, DAY)).resolves.toBeUndefined();
    expect(mocks.capture).toHaveBeenCalledWith(expect.any(Error), undefined,
      expect.objectContaining({ area: 'monitors', issue: 'disk_runway_enqueue_failed', orgId: ORG }));
  });

  it('refuses to enqueue inside a held DB context (reported, not thrown)', async () => {
    mocks.held = true;
    await expect(enqueueDiskRunwayEvaluation(ORG, DAY)).resolves.toBeUndefined();
    expect(mocks.queue.getJob).not.toHaveBeenCalled();
    expect(mocks.capture).toHaveBeenCalledWith(expect.any(Error), undefined,
      expect.objectContaining({ issue: 'disk_runway_enqueue_failed' }));
  });
});
