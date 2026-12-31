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

const {
  mockQueueAdd, mockQueueGetJob, mockRunAfterDbContextCommit, mockCaptureException,
  mockKnownAbsent, mockReadPresence, mockRecordAbsent, mockForgetAbsent, mockWithSystem, mockSelect, mockEmit,
} = vi.hoisted(() => ({
  mockCaptureException: vi.fn(),
  mockKnownAbsent: vi.fn(),
  mockReadPresence: vi.fn(),
  mockRecordAbsent: vi.fn(),
  mockForgetAbsent: vi.fn(),
  mockWithSystem: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  mockSelect: vi.fn(),
  mockEmit: vi.fn(),
  mockQueueAdd: vi.fn(),
  mockQueueGetJob: vi.fn(),
  mockRunAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { void work(); }),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = mockQueueAdd;
    getJob = mockQueueGetJob;
    close = vi.fn().mockResolvedValue(undefined);
    // The pending record (#14248): accepts every write, holds nothing. The real
    // one is covered by deviceGroupReevaluationMerge.integration.test.ts.
    client = Promise.resolve({
      multi: () => ({ hset: () => ({ pexpire: () => ({ exec: async () => [[null, 1], [null, 1]] }) }) }),
      eval: async () => [],
    });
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
  db: { select: mockSelect },
  withSystemDbAccessContext: mockWithSystem,
  runAfterDbContextCommit: mockRunAfterDbContextCommit,
}));

vi.mock('../services/statusGroupPresence', () => ({
  statusGroupsKnownAbsent: mockKnownAbsent,
  readStatusGroupPresence: mockReadPresence,
  recordStatusGroupsAbsent: mockRecordAbsent,
  forgetStatusGroupsAbsent: mockForgetAbsent,
}));

vi.mock('../db/schema', () => ({
  devices: { id: 'id', orgId: 'orgId' },
}));

vi.mock('../events/deviceEvents', () => ({
  emitDeviceChange: mockEmit,
  initializeDeviceEventHandlers: vi.fn(),
  createDeviceChangeEvent: vi.fn(),
}));

import { metricsRegistry } from '../services/metricsRegistry';
import {
  DEVICE_GROUP_STATUS_REEVAL_SKIPPED_METRIC,
  requestStatusTransitionReevaluation,
  runDeviceGroupReevaluationJob,
  shutdownDeviceGroupJobs,
  type DeviceGroupReevaluationJobData,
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
  mockKnownAbsent.mockResolvedValue(false);
  mockReadPresence.mockResolvedValue({ generation: 'gen-1', absent: false });
  mockRecordAbsent.mockResolvedValue(undefined);
  mockForgetAbsent.mockResolvedValue(undefined);
  mockWithSystem.mockImplementation(async (fn: () => Promise<unknown>) => fn());
  mockEmit.mockResolvedValue(undefined);
  deviceRow({ orgId: ORG_ID, statusGroups: false });
});

/** The processor's one device read, `select(...).from(...).where(...).limit(1)`. */
function deviceRow(row: Record<string, unknown> | undefined) {
  mockSelect.mockImplementation(() => ({
    from: () => ({ where: () => ({ limit: async () => (row ? [row] : []) }) }),
  }));
}

function job(overrides: Partial<DeviceGroupReevaluationJobData> = {}): DeviceGroupReevaluationJobData {
  return {
    type: 'group-reevaluation', deviceId: DEVICE_ID, orgId: ORG_ID, eventType: 'device.updated',
    changedFields: ['status'], reason: 'status_transition', queuedAt: new Date().toISOString(), ...overrides,
  };
}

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

describe('#13956: no job where no group can use status', () => {
  it('skips the enqueue when the organization is known to have no status group', async () => {
    mockKnownAbsent.mockResolvedValue(true);
    requestStatusTransitionReevaluation({ deviceId: DEVICE_ID, orgId: ORG_ID, from: 'online', to: 'offline' });
    await flush();

    expect(mockKnownAbsent).toHaveBeenCalledWith(ORG_ID);
    expect(mockQueueGetJob).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it('checks only after the writer\'s transaction commits', async () => {
    let deferred: (() => unknown) | undefined;
    mockRunAfterDbContextCommit.mockImplementationOnce((_label: string, work: () => unknown) => { deferred = work; });
    requestStatusTransitionReevaluation({ deviceId: DEVICE_ID, orgId: ORG_ID, from: 'offline', to: 'online' });
    await flush();
    expect(mockKnownAbsent).not.toHaveBeenCalled();

    await deferred!();
    expect(mockKnownAbsent).toHaveBeenCalledTimes(1);
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
  });

  it('queues when the check itself fails', async () => {
    mockKnownAbsent.mockRejectedValue(new Error('boom'));
    requestStatusTransitionReevaluation({ deviceId: DEVICE_ID, orgId: ORG_ID, from: 'online', to: 'offline' });
    await flush();
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
  });

  it('worker: a status-only job in an organization known to have none opens no transaction', async () => {
    mockReadPresence.mockResolvedValue({ generation: 'gen-1', absent: true });
    const result = await runDeviceGroupReevaluationJob(job());

    expect(result).toEqual({ evaluated: false, orgId: null });
    expect(mockWithSystem).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('worker: a job that also carries another field is evaluated, absence or not', async () => {
    mockReadPresence.mockResolvedValue({ generation: 'gen-1', absent: true });
    deviceRow({ orgId: ORG_ID, statusGroups: false });
    const result = await runDeviceGroupReevaluationJob(job({ changedFields: ['status', 'hostname'] }));

    expect(result).toEqual({ evaluated: true, orgId: ORG_ID });
    expect(mockWithSystem).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  it('worker: a device.created job is never skipped, even if its read reported no status group', async () => {
    mockReadPresence.mockResolvedValue({ generation: 'gen-1', absent: true });
    deviceRow({ orgId: ORG_ID, statusGroups: false });
    await runDeviceGroupReevaluationJob(job({ eventType: 'device.created', changedFields: ['status'] }));
    expect(mockWithSystem).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  it('worker: a job with no changed fields is not treated as status-only', async () => {
    mockReadPresence.mockResolvedValue({ generation: 'gen-1', absent: true });
    deviceRow({ orgId: ORG_ID, statusGroups: false });
    await runDeviceGroupReevaluationJob(job({ changedFields: [] }));
    expect(mockWithSystem).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  it('a skip check that throws synchronously still queues, and later requests for the device still run', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockKnownAbsent.mockImplementationOnce(() => { throw new Error('sync boom'); });
    requestStatusTransitionReevaluation({ deviceId: DEVICE_ID, orgId: ORG_ID, from: 'online', to: 'offline' });
    await flush();
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    requestStatusTransitionReevaluation({ deviceId: DEVICE_ID, orgId: ORG_ID, from: 'offline', to: 'online' });
    await flush();
    expect(mockQueueAdd).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('counts each skip by stage', async () => {
    const skipped = async (stage: string) => {
      const metric = metricsRegistry.getSingleMetric(DEVICE_GROUP_STATUS_REEVAL_SKIPPED_METRIC)!;
      const values = (await metric.get()).values;
      return values.find((v) => v.labels.stage === stage)?.value ?? 0;
    };
    const enqueueBefore = await skipped('enqueue');
    const workerBefore = await skipped('worker');

    mockKnownAbsent.mockResolvedValue(true);
    requestStatusTransitionReevaluation({ deviceId: DEVICE_ID, orgId: ORG_ID, from: 'online', to: 'offline' });
    await flush();
    expect(await skipped('enqueue')).toBe(enqueueBefore + 1);

    mockReadPresence.mockResolvedValue({ generation: 'gen-1', absent: true });
    await runDeviceGroupReevaluationJob(job());
    expect(await skipped('worker')).toBe(workerBefore + 1);
  });

  it('worker: a status-only job whose query finds no status group records absence under the generation read before it', async () => {
    deviceRow({ orgId: ORG_ID, statusGroups: false });
    const result = await runDeviceGroupReevaluationJob(job());

    // Nothing to evaluate: the handlers are not run.
    expect(mockEmit).not.toHaveBeenCalled();
    expect(result).toEqual({ evaluated: false, orgId: ORG_ID });
    expect(mockReadPresence.mock.invocationCallOrder[0]).toBeLessThan(mockWithSystem.mock.invocationCallOrder[0]!);
    expect(mockRecordAbsent).toHaveBeenCalledWith(ORG_ID, 'gen-1');
  });

  it('worker: a status group found evaluates as before and records nothing', async () => {
    deviceRow({ orgId: ORG_ID, statusGroups: true });
    const result = await runDeviceGroupReevaluationJob(job());

    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ evaluated: true, orgId: ORG_ID });
    expect(mockRecordAbsent).not.toHaveBeenCalled();
    expect(mockForgetAbsent).not.toHaveBeenCalled();
  });

  it('worker: a status group found while absence is recorded clears it', async () => {
    // Read as absent, but the job carries another field so it still runs.
    mockReadPresence.mockResolvedValue({ generation: 'gen-1', absent: true });
    deviceRow({ orgId: ORG_ID, statusGroups: true });
    await runDeviceGroupReevaluationJob(job({ changedFields: ['status', 'hostname'] }));
    expect(mockForgetAbsent).toHaveBeenCalledWith(ORG_ID);
  });

  it('worker: records nothing when the device now belongs to another organization', async () => {
    deviceRow({ orgId: 'ffff0000-ffff-ffff-ffff-ffffffffffff', statusGroups: false });
    await runDeviceGroupReevaluationJob(job());
    expect(mockRecordAbsent).not.toHaveBeenCalled();
  });

  it('worker: with Redis unavailable the job is evaluated exactly as before', async () => {
    mockReadPresence.mockResolvedValue(null);
    deviceRow({ orgId: ORG_ID, statusGroups: true });
    const result = await runDeviceGroupReevaluationJob(job());
    expect(result).toEqual({ evaluated: true, orgId: ORG_ID });
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  it('worker: a job without status never touches the presence keys', async () => {
    deviceRow({ orgId: ORG_ID, statusGroups: null });
    await runDeviceGroupReevaluationJob(job({ changedFields: ['hostname'], reason: 'heartbeat' }));
    expect(mockReadPresence).not.toHaveBeenCalled();
    expect(mockRecordAbsent).not.toHaveBeenCalled();
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });
});
