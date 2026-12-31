import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getJobMock, addMock, closeMock, worker, reads } = vi.hoisted(() => ({
  worker: { process: null as null | ((job: { data: unknown }) => Promise<unknown>) },
  /** What each `db.select` answers, in order; an error is thrown. */
  reads: [] as Array<unknown[] | Error>,
  getJobMock: vi.fn(),
  addMock: vi.fn(),
  closeMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    getJob = getJobMock;
    add = addMock;
    close = closeMock;
    getRepeatableJobs = vi.fn(async () => []);
    removeRepeatableByKey = vi.fn();
  },
  Worker: class {
    constructor(_name: string, process: (job: { data: unknown }) => Promise<unknown>) { worker.process = process; }
    close = closeMock;
    on = vi.fn();
  },
  Job: class {},
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => {
      const chain: Record<string, unknown> = {};
      for (const step of ['from', 'where', 'orderBy', 'limit', 'innerJoin', 'leftJoin']) chain[step] = () => chain;
      const answer = reads.shift() ?? [];
      chain.then = (resolve: (rows: unknown) => unknown, reject: (error: unknown) => unknown) =>
        (answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)).then(resolve, reject);
      return chain;
    }),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  cisBaselines: {},
  cisRemediationActions: {},
  devices: {},
}));

vi.mock('../services/commandQueue', () => ({
  queueCommand: vi.fn(),
}));

vi.mock('../services/cisHardening', () => ({
  normalizeCisSchedule: vi.fn(),
}));

vi.mock('../services/cisCatalog', () => ({
  seedDefaultCisCheckCatalog: vi.fn(async () => 0),
}));

vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

vi.mock('../services/eventBus', () => ({
  publishEvent: vi.fn(),
}));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

import { captureException } from '../services/sentry';
import { initializeCisJobs, scheduleCisRemediationWithResult, scheduleCisScan, shutdownCisJobs } from './cisJobs';

describe('scheduleCisScan', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-31T12:00:00.000Z'));
    getJobMock.mockReset();
    addMock.mockReset();
    closeMock.mockReset();
    getJobMock.mockResolvedValue(null);
    addMock.mockResolvedValue({ id: 'queue-job-1' });
    await shutdownCisJobs();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses a stable BullMQ job id for manual CIS scans and normalizes device ids', async () => {
    await scheduleCisScan('baseline-1', { deviceIds: ['device-2', 'device-1', 'device-2'] });

    expect(addMock).toHaveBeenCalledWith(
      'run-baseline-scan',
      expect.objectContaining({ baselineId: 'baseline-1', deviceIds: ['device-1', 'device-2'] }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^cis-manual-scan-baseline-1-device-1,device-2-[a-z0-9]+$/),
      }),
    );
  });

  it('reuses an active manual CIS scan job within the dedupe window', async () => {
    getJobMock.mockResolvedValue({
      id: 'existing-job',
      getState: vi.fn().mockResolvedValue('waiting'),
    });

    const jobId = await scheduleCisScan('baseline-1');

    expect(jobId).toBe('existing-job');
    expect(addMock).not.toHaveBeenCalled();
  });
});

describe('scheduleCisRemediationWithResult', () => {
  beforeEach(async () => {
    getJobMock.mockReset();
    addMock.mockReset();
    addMock.mockResolvedValue({ id: 'queue-job-1' });
    await shutdownCisJobs();
  });

  it('replaces a finished job for a re-approved action instead of silently keeping it', async () => {
    const removeMock = vi.fn().mockResolvedValue(undefined);
    getJobMock.mockResolvedValue({
      id: 'cis-remediation-action-1',
      getState: vi.fn().mockResolvedValue('completed'),
      remove: removeMock,
    });

    const result = await scheduleCisRemediationWithResult(['action-1']);

    expect(removeMock).toHaveBeenCalledOnce();
    expect(addMock).toHaveBeenCalledWith(
      'remediate-action',
      { type: 'remediate-action', actionId: 'action-1' },
      expect.objectContaining({ jobId: 'cis-remediation-action-1' }),
    );
    expect(result.queuedActionIds).toEqual(['action-1']);
  });
});

describe('the hourly tick', () => {
  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getJobMock.mockReset().mockResolvedValue(null);
    addMock.mockReset().mockResolvedValue({ id: 'queue-job-1' });
    reads.length = 0;
    await initializeCisJobs();
    addMock.mockClear();
  });
  afterEach(() => shutdownCisJobs());

  it('queues approved changes that were not sent, after the scans', async () => {
    reads.push([], [{ id: 'action-1' }]);
    await worker.process!({ data: { type: 'schedule-scans' } });
    expect(addMock.mock.calls.map(([name, data]) => [name, data])).toEqual([
      ['remediate-action', { type: 'remediate-action', actionId: 'action-1' }],
    ]);
  });

  it('queues all of them, a page at a time', async () => {
    const page = Array.from({ length: 500 }, (_, i) => ({ id: `action-${i}` }));
    reads.push([], page, [{ id: 'action-500' }]);
    await worker.process!({ data: { type: 'schedule-scans' } });
    expect(addMock).toHaveBeenCalledTimes(501);
  });

  it('stands although that failed', async () => {
    reads.push([], new Error('the database was away'));
    await expect(worker.process!({ data: { type: 'schedule-scans' } })).resolves.toBeDefined();
    expect(reads).toEqual([]);
    expect(captureException).toHaveBeenCalled();
  });

  it('queues them although the scans could not be read, and fails', async () => {
    reads.push(new Error('the database was away'), [{ id: 'action-1' }]);
    await expect(worker.process!({ data: { type: 'schedule-scans' } })).rejects.toThrow('the database was away');
    expect(addMock.mock.calls.map(([name]) => name)).toEqual(['remediate-action']);
  });
});
