import { beforeEach, describe, expect, it, vi } from 'vitest';

const { addMock, compareMock, workerCapture } = vi.hoisted(() => ({
  addMock: vi.fn(async () => ({ id: 'queued-job-1', repeatJobKey: 'planner-key' })),
  compareMock: vi.fn(async (_input: unknown) => ({ baselineId: 'baseline-1' })),
  workerCapture: { processor: undefined as undefined | ((job: unknown) => Promise<unknown>) },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = addMock;
    getJob = vi.fn(async () => undefined);
    getRepeatableJobs = vi.fn(async () => []);
    removeRepeatableByKey = vi.fn(async () => undefined);
    close = vi.fn(async () => undefined);
  },
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<unknown>) {
      workerCapture.processor = processor;
    }
    on = vi.fn();
    close = vi.fn(async () => undefined);
  },
  Job: class {},
}));

vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({})),
}));

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  discoveryJobs: {},
  discoveryProfiles: {},
  networkBaselines: {},
  networkChangeEvents: {},
}));

vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/networkBaseline', () => ({
  compareBaselineScan: compareMock,
  normalizeBaselineScanSchedule: vi.fn(),
}));
vi.mock('./discoveryWorker', () => ({ enqueueDiscoveryScanAfterCommit: vi.fn() }));
vi.mock('../services/discoveryJobCreation', () => ({ createDiscoveryJobIfIdle: vi.fn() }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import * as worker from './networkBaselineWorker';

describe('networkBaselineWorker compare-baseline jobs', () => {
  beforeEach(async () => {
    addMock.mockClear();
    compareMock.mockClear();
    await worker.initializeNetworkBaselineWorker();
  });

  // A scan is compared in the transaction that stores it, so no comparison is queued.
  it('exposes no comparison producer', () => {
    expect(worker).not.toHaveProperty('enqueueBaselineComparison');
  });

  // An earlier release queued comparisons that carried a host list; such a job is
  // still consumed, and only its ids reach the comparison.
  it('consumes a comparison an earlier release queued, without its host list', async () => {
    await workerCapture.processor!({
      id: 'old-compare',
      name: 'compare-baseline',
      data: {
        type: 'compare-baseline',
        baselineId: 'baseline-1',
        jobId: 'job-1',
        orgId: 'org-1',
        siteId: 'site-1',
        hosts: [{ ip: '10.0.0.9' }],
      },
    });

    expect(compareMock).toHaveBeenCalledTimes(1);
    // It runs after the scan committed, from rows a later scan may have
    // re-stamped, so it reports no device as disappeared.
    expect(compareMock).toHaveBeenCalledWith({
      baselineId: 'baseline-1', orgId: 'org-1', siteId: 'site-1', jobId: 'job-1', reportDisappeared: false,
    });
  });
});
