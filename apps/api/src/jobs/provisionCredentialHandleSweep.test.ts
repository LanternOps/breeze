import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  addMock,
  getRepeatableJobsMock,
  removeRepeatableByKeyMock,
  queueCloseMock,
  workerCloseMock,
  sweepMock,
  withSystemDbAccessContextMock,
  capturedWorkerProcessor,
} = vi.hoisted(() => ({
  addMock: vi.fn(),
  getRepeatableJobsMock: vi.fn(),
  removeRepeatableByKeyMock: vi.fn(),
  queueCloseMock: vi.fn(),
  workerCloseMock: vi.fn(),
  sweepMock: vi.fn(),
  withSystemDbAccessContextMock: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  capturedWorkerProcessor: { current: null as null | ((job: unknown) => Promise<unknown>) },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    name: string;
    constructor(name: string) {
      this.name = name;
    }
    add = (...args: unknown[]) => addMock(...(args as []));
    getRepeatableJobs = () => getRepeatableJobsMock();
    removeRepeatableByKey = (...args: unknown[]) => removeRepeatableByKeyMock(...(args as []));
    close = () => queueCloseMock();
  },
  Worker: class {
    name: string;
    constructor(name: string, processor: (job: unknown) => Promise<unknown>) {
      this.name = name;
      capturedWorkerProcessor.current = processor;
    }
    on = vi.fn();
    close = () => workerCloseMock();
  },
  Job: class {},
}));

vi.mock('../db', () => ({
  withSystemDbAccessContext: (fn: () => Promise<unknown>) => withSystemDbAccessContextMock(fn),
}));

vi.mock('../services/provisionCredentialHandle', () => ({
  sweepExpiredProvisionCredentialHandles: (...args: unknown[]) => sweepMock(...(args as [])),
}));

vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
}));

vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));

import {
  __testOnly,
  createProvisionCredentialHandleSweepWorker,
  initializeProvisionCredentialHandleSweepWorker,
  scheduleProvisionCredentialHandleSweep,
  shutdownProvisionCredentialHandleSweepWorker,
} from './provisionCredentialHandleSweep';

describe('provisionCredentialHandleSweep worker', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    withSystemDbAccessContextMock.mockImplementation(async (fn: () => Promise<unknown>) => fn());
    getRepeatableJobsMock.mockResolvedValue([]);
    addMock.mockResolvedValue(undefined);
    removeRepeatableByKeyMock.mockResolvedValue(undefined);
    queueCloseMock.mockResolvedValue(undefined);
    workerCloseMock.mockResolvedValue(undefined);
    sweepMock.mockResolvedValue({ handlesDeleted: 0, deviceCredentialsCleared: 0 });
    capturedWorkerProcessor.current = null;
  });

  afterEach(async () => {
    await shutdownProvisionCredentialHandleSweepWorker();
  });

  it('runs on a sub-hourly interval so an expired handle does not outlive its expiry by long', () => {
    expect(__testOnly.SWEEP_INTERVAL_MS).toBeLessThanOrEqual(15 * 60 * 1000);
    expect(__testOnly.QUEUE_NAME).not.toContain(':');
  });

  it('registers the repeatable with a stable jobId, replacing a prior registration', async () => {
    getRepeatableJobsMock.mockResolvedValue([
      { name: __testOnly.JOB_NAME, key: 'old-key' },
      { name: 'unrelated-job', key: 'other-key' },
    ]);
    await scheduleProvisionCredentialHandleSweep();
    expect(removeRepeatableByKeyMock).toHaveBeenCalledTimes(1);
    expect(removeRepeatableByKeyMock).toHaveBeenCalledWith('old-key');
    expect(addMock).toHaveBeenCalledTimes(1);
    const [name, data, opts] = addMock.mock.calls[0]!;
    expect(name).toBe(__testOnly.JOB_NAME);
    expect(data).toEqual({});
    expect(opts).toMatchObject({
      jobId: __testOnly.REPEAT_JOB_ID,
      repeat: { every: __testOnly.SWEEP_INTERVAL_MS },
    });
  });

  it('sweeps expired handles with no context around the whole run and reports the counts', async () => {
    sweepMock.mockResolvedValue({ handlesDeleted: 3, deviceCredentialsCleared: 2 });
    createProvisionCredentialHandleSweepWorker();
    const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME, id: 'j1' });

    // The sweep opens one system context per batch itself (provisionCredentialHandleSweep.batches.test.ts).
    expect(withSystemDbAccessContextMock).not.toHaveBeenCalled();
    expect(sweepMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ handlesDeleted: 3, deviceCredentialsCleared: 2 });
  });

  it('ignores unknown job names without touching the DB', async () => {
    createProvisionCredentialHandleSweepWorker();
    const result = await capturedWorkerProcessor.current!({ name: 'something-else', id: 'j2' });
    expect(sweepMock).not.toHaveBeenCalled();
    expect(withSystemDbAccessContextMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ skipped: true });
  });

  it('initialize creates the worker, schedules it, and shuts down idempotently', async () => {
    await initializeProvisionCredentialHandleSweepWorker();
    expect(addMock).toHaveBeenCalledTimes(1);
    await shutdownProvisionCredentialHandleSweepWorker();
    expect(workerCloseMock).toHaveBeenCalled();
    expect(queueCloseMock).toHaveBeenCalled();
    await shutdownProvisionCredentialHandleSweepWorker();
  });
});
