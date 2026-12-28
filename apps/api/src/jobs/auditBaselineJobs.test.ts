import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getJobMock, addMock, closeMock } = vi.hoisted(() => ({
  getJobMock: vi.fn(),
  addMock: vi.fn(),
  closeMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    getJob = getJobMock;
    add = addMock;
    close = closeMock;
  },
  Worker: class {
    close = closeMock;
    on = vi.fn();
  },
  Job: class {},
}));

vi.mock('../db', () => ({
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {},
}));

vi.mock('../db/schema', () => ({
  auditBaselines: {},
  devices: {},
}));

vi.mock('../services/commandQueue', () => ({
  queueCommandForExecution: vi.fn(),
}));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/auditBaselineService', () => ({
  evaluateAuditBaselineDrift: vi.fn(),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('../services/unassignedPool/selectorPredicate', () => ({
  notParkedDeviceCondition: vi.fn(() => undefined),
}));

import * as dbModule from '../db';
import { queueCommandForExecution } from '../services/commandQueue';
import { captureException } from '../services/sentry';
import {
  enqueueAuditDriftEvaluation,
  enqueueAuditPolicyCollection,
  processCollectAuditPolicy,
  shutdownAuditBaselineJobs,
} from './auditBaselineJobs';

describe('audit baseline queue helpers', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-31T12:00:00.000Z'));
    getJobMock.mockReset();
    addMock.mockReset();
    closeMock.mockReset();
    getJobMock.mockResolvedValue(null);
    addMock.mockResolvedValue({ id: 'queue-job-1' });
    await shutdownAuditBaselineJobs();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses a stable BullMQ job id for audit policy collection requests', async () => {
    await enqueueAuditPolicyCollection('org-1');

    expect(addMock).toHaveBeenCalledWith(
      'audit-policy-collection',
      expect.objectContaining({ orgId: 'org-1' }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^audit-policy-collection-org-1-[a-z0-9]+$/),
      }),
    );
  });

  it('reuses an active audit drift evaluation job within the dedupe window', async () => {
    getJobMock.mockResolvedValue({
      id: 'existing-job',
      getState: vi.fn().mockResolvedValue('waiting'),
    });

    const jobId = await enqueueAuditDriftEvaluation('org-1');

    expect(jobId).toBe('existing-job');
    expect(addMock).not.toHaveBeenCalled();
  });
});

describe('audit policy collection sweep', () => {
  it('skips a device whose organization or partner is not active quietly, and still queues the next device', async () => {
    const rows = [{ id: 'dev-refused' }, { id: 'dev-ok' }];
    const chain: any = Promise.resolve(rows);
    chain.from = () => chain;
    chain.innerJoin = () => chain;
    chain.where = () => chain;
    (dbModule.db as any).selectDistinct = vi.fn(() => chain);
    vi.mocked(queueCommandForExecution).mockImplementation(async (deviceId: string) => (
      deviceId === 'dev-refused'
        ? { error: 'Organization or partner is not active', refusal: 'tenant_inactive' }
        : { command: { id: 'cmd-1' } }
    ) as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      const result = await processCollectAuditPolicy({ type: 'audit-policy-collection' } as never);

      expect(result).toEqual({ attempted: 2, queued: 1, skipped: 1 });
      expect(queueCommandForExecution).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('dev-refused'));
    } finally {
      warn.mockRestore();
      debug.mockRestore();
    }
  });

  it('still warns for any other skip', async () => {
    const chain: any = Promise.resolve([{ id: 'dev-gone' }]);
    chain.from = () => chain;
    chain.innerJoin = () => chain;
    chain.where = () => chain;
    (dbModule.db as any).selectDistinct = vi.fn(() => chain);
    vi.mocked(queueCommandForExecution).mockResolvedValue({ error: 'Device not found' } as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await processCollectAuditPolicy({ type: 'audit-policy-collection' } as never);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('dev-gone'));
    } finally {
      warn.mockRestore();
    }
  });
});
