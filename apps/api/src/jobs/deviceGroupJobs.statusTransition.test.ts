/**
 * `requestStatusTransitionReevaluation` — the request every `devices.status`
 * writer makes after its write commits, so a dynamic group whose rule uses
 * `status` follows the device online/offline instead of waiting for the next
 * unrelated change.
 *
 * The queue is mocked the same way as deviceGroupJobs.test.ts. The real queue,
 * worker, coalescing and per-group evaluation are covered by
 * __tests__/integration/groupStatusFreshness.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockQueueAdd, mockQueueGetJob, mockRunAfterDbContextCommit, mockCaptureException } = vi.hoisted(() => ({
  mockCaptureException: vi.fn(),
  mockQueueAdd: vi.fn(),
  mockQueueGetJob: vi.fn(),
  mockRunAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { void work(); }),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = mockQueueAdd;
    getJob = mockQueueGetJob;
    close = vi.fn().mockResolvedValue(undefined);
  },
  Worker: class {
    on = vi.fn();
    close = vi.fn().mockResolvedValue(undefined);
  },
  Job: class {},
}));

vi.mock('../services/sentry', () => ({ captureException: mockCaptureException }));

vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({})),
}));

vi.mock('./workerObservability', () => ({
  attachWorkerObservability: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runAfterDbContextCommit: mockRunAfterDbContextCommit,
}));

vi.mock('../db/schema', () => ({
  devices: { id: 'id', orgId: 'orgId' },
}));

vi.mock('../events/deviceEvents', () => ({
  emitDeviceChange: vi.fn().mockResolvedValue(undefined),
  initializeDeviceEventHandlers: vi.fn(),
  createDeviceChangeEvent: vi.fn(),
}));

import {
  requestStatusTransitionReevaluation,
  shutdownDeviceGroupJobs,
} from './deviceGroupJobs';

const DEVICE_ID = 'dddd0001-dddd-dddd-dddd-dddddddddddd';
const ORG_ID = 'aaaa0000-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(async () => {
  await shutdownDeviceGroupJobs();
  vi.clearAllMocks();
  mockQueueAdd.mockResolvedValue({ id: 'job-new' });
  mockQueueGetJob.mockResolvedValue(undefined);
  mockRunAfterDbContextCommit.mockImplementation((_label: string, work: () => unknown) => { void work(); });
});

describe('requestStatusTransitionReevaluation', () => {
  it('no-op when from equals to', async () => {
    requestStatusTransitionReevaluation({ deviceId: DEVICE_ID, orgId: ORG_ID, from: 'online', to: 'online' });
    await flush();

    expect(mockRunAfterDbContextCommit).not.toHaveBeenCalled();
    expect(mockQueueGetJob).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it('requests changedFields [\'status\'] on a transition', async () => {
    requestStatusTransitionReevaluation({ deviceId: DEVICE_ID, orgId: ORG_ID, from: 'online', to: 'offline' });
    await flush();

    // Through the after-commit mechanism: the enqueue waits for the writer's
    // outermost transaction, and runs at once when none is held.
    expect(mockRunAfterDbContextCommit).toHaveBeenCalledTimes(1);
    expect(mockRunAfterDbContextCommit.mock.calls[0]![0]).toBe('deviceGroupReevaluation.status_transition');
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    const [, payload, options] = mockQueueAdd.mock.calls[0]!;
    expect(payload).toEqual(expect.objectContaining({
      type: 'group-reevaluation',
      deviceId: DEVICE_ID,
      orgId: ORG_ID,
      eventType: 'device.updated',
      changedFields: ['status'],
      reason: 'status_transition',
    }));
    expect(options).toEqual(expect.objectContaining({ jobId: `group-reeval-${DEVICE_ID}` }));
  });

  it('requests a re-evaluation when the previous status is unknown (null)', async () => {
    requestStatusTransitionReevaluation({ deviceId: DEVICE_ID, orgId: ORG_ID, from: null, to: 'online' });
    await flush();

    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    expect(mockQueueAdd.mock.calls[0]![1].changedFields).toEqual(['status']);
  });

  it('defers the enqueue until the caller\'s transaction commits', async () => {
    let deferred: (() => unknown) | undefined;
    mockRunAfterDbContextCommit.mockImplementationOnce((_label: string, work: () => unknown) => { deferred = work; });

    requestStatusTransitionReevaluation({ deviceId: DEVICE_ID, orgId: ORG_ID, from: 'offline', to: 'online' });
    await flush();
    expect(mockQueueAdd).not.toHaveBeenCalled();

    await deferred!();
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
  });

  it('a lost enqueue is reported once to the exception reporter and does not reach the writer', async () => {
    const failure = new Error('redis unavailable');
    mockQueueAdd.mockRejectedValueOnce(failure);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(() => requestStatusTransitionReevaluation({ deviceId: DEVICE_ID, orgId: ORG_ID, from: 'online', to: 'offline' }))
      .not.toThrow();
    await flush();

    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException.mock.calls[0]![0]).toBe(failure);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
