import { beforeEach, describe, expect, it, vi } from 'vitest';

const shared = vi.hoisted(() => ({
  getJobMock: vi.fn(),
  addMock: vi.fn(),
  closeMock: vi.fn(),
  workerProcessor: undefined as undefined | ((job: any) => Promise<unknown>),
  reconcileMock: vi.fn(),
  now: 1_900_000_000_000,
  // Order-tracking spy for the pool-double-hold regression test: records
  // when the ambient system context is open/closed relative to when the
  // commands of the tick are sent.
  events: [] as string[],
}));

vi.mock('bullmq', () => ({
  Queue: class {
    getJob = shared.getJobMock;
    add = shared.addMock;
    close = shared.closeMock;
  },
  Worker: class {
    on = vi.fn();
    close = vi.fn();
    constructor(_queue: string, processor: (job: any) => Promise<unknown>) {
      shared.workerProcessor = processor;
    }
  },
  Job: class {},
  DelayedError: class DelayedError extends Error {},
  UnrecoverableError: class extends Error {},
}));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../db', () => ({
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    shared.events.push('ctx:enter');
    try {
      return await fn();
    } finally {
      shared.events.push('ctx:exit');
    }
  }),
  assertOutsideHeldDbContext: vi.fn(),
}));

vi.mock('../services/drExecutionService', () => ({
  reconcileDrExecution: shared.reconcileMock,
}));

import {
  enqueueDrExecutionReconcile,
  offerDrExecutionReconcile,
  processDrExecutionReconcileJob,
  shutdownDrExecutionWorker,
} from './drExecutionWorker';
import { DelayedError } from 'bullmq';
import { z } from 'zod';

describe('dr execution queueing', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    shared.getJobMock.mockResolvedValue(null);
    shared.addMock.mockResolvedValue({ id: 'queue-job-1' });
    shared.workerProcessor = undefined;
    shared.reconcileMock.mockReset();
    shared.events = [];
    vi.spyOn(Date, 'now').mockReturnValue(shared.now);
    await shutdownDrExecutionWorker();
  });

  it('uses a stable BullMQ job id for DR execution reconcile', async () => {
    await enqueueDrExecutionReconcile('exec-1', 1234);

    expect(shared.addMock).toHaveBeenCalledWith(
      'reconcile-execution',
      expect.objectContaining({
        type: 'reconcile-execution',
        executionId: 'exec-1',
        meta: expect.objectContaining({ actorType: 'system' }),
        limits: 1,
      }),
      expect.objectContaining({
        jobId: 'dr-execution-exec-1',
        delay: 1234,
        attempts: 3,
      }),
    );
  });

  it('reuses an active DR execution reconcile job for the same execution id', async () => {
    const changeDelay = vi.fn().mockResolvedValue(undefined);
    shared.getJobMock.mockResolvedValue({
      id: 'existing-job',
      getState: vi.fn().mockResolvedValue('delayed'),
      changeDelay,
    });

    const jobId = await enqueueDrExecutionReconcile('exec-1');

    expect(shared.addMock).not.toHaveBeenCalled();
    expect(jobId).toBe('existing-job');
  });

  it('wakes an existing delayed reconcile instead of leaving result work asleep', async () => {
    const changeDelay = vi.fn().mockResolvedValue(undefined);
    shared.getJobMock.mockResolvedValue({
      id: 'existing-job',
      getState: vi.fn().mockResolvedValue('delayed'),
      changeDelay,
    });

    await enqueueDrExecutionReconcile('exec-1');

    expect(changeDelay).toHaveBeenCalledWith(0);
    expect(shared.addMock).not.toHaveBeenCalled();
  });

  it.each([
    ['active', false], ['delayed', false], ['waiting', false], ['failed', true], ['completed', true],
  ])('the sweep leaves a job that is %s alone, or replaces it: %s', async (state, replaced) => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const changeDelay = vi.fn();
    shared.getJobMock.mockResolvedValue({ id: 'existing-job', getState: vi.fn().mockResolvedValue(state), remove, changeDelay, data: { limits: 1 } });
    await offerDrExecutionReconcile('exec-1');
    expect(remove).toHaveBeenCalledTimes(replaced ? 1 : 0);
    expect(changeDelay).not.toHaveBeenCalled();
    expect(shared.addMock).toHaveBeenCalledTimes(replaced ? 1 : 0);
    if (replaced) {
      expect(shared.addMock).toHaveBeenCalledWith(
        'reconcile-execution', expect.objectContaining({ executionId: 'exec-1' }), expect.objectContaining({ jobId: 'dr-execution-exec-1', attempts: 3 }),
      );
    }
  });

  // v0.134.0 takes this shape and nothing else, and it starts a step however late it is.
  const V0_134_SCHEMA = z.object({ type: z.literal('reconcile-execution'), executionId: z.string().min(1), meta: z.any().optional() }).strict();

  it('queues an entry that a worker without the time limits of a run refuses', async () => {
    await enqueueDrExecutionReconcile('exec-1');
    await offerDrExecutionReconcile('exec-1');
    expect(shared.addMock).toHaveBeenCalledTimes(2);
    for (const [, data] of shared.addMock.mock.calls) expect(V0_134_SCHEMA.safeParse(data).success).toBe(false);
  });

  it.each(['delayed', 'waiting', 'active'])('the sweep marks an entry of the earlier version that is %s', async (state) => {
    const updateData = vi.fn();
    const data = { type: 'reconcile-execution', executionId: 'exec-1' };
    shared.getJobMock.mockResolvedValue({ id: 'existing-job', getState: vi.fn().mockResolvedValue(state), data, updateData });
    await offerDrExecutionReconcile('exec-1');
    expect(updateData).toHaveBeenCalledExactlyOnceWith({ ...data, limits: 1 });
    expect(shared.addMock).not.toHaveBeenCalled();
  });

  it('takes an entry of the earlier version and marks it before it waits for the next turn', async () => {
    const order: string[] = [];
    const data = { type: 'reconcile-execution', executionId: 'exec-1' };
    shared.reconcileMock.mockResolvedValue({ execution: { id: 'exec-1', status: 'running' }, nextDelayMs: 10_000, deliveries: [] });
    await expect(processDrExecutionReconcileJob({
      id: 'dr-execution-exec-1', name: 'reconcile-execution', token: 'worker-token', data,
      updateData: async (next: unknown) => { order.push('mark'); expect(next).toEqual({ ...data, limits: 1 }); },
      moveToDelayed: async () => { order.push('delay'); },
    } as any)).rejects.toBeInstanceOf(DelayedError);
    expect(order).toEqual(['mark', 'delay']);
  });

  it('moves its active stable job to delayed only after reconcile commits', async () => {
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    shared.reconcileMock.mockResolvedValue({
      execution: { id: 'exec-1', status: 'running' },
      nextDelayMs: 10_000,
      deliveries: [],
    });
    await expect(processDrExecutionReconcileJob({
      id: 'dr-execution-exec-1',
      name: 'reconcile-execution',
      token: 'worker-token',
      data: {
        type: 'reconcile-execution',
        executionId: 'exec-1',
        meta: { actorType: 'system', actorId: null, source: 'test' },
      },
      moveToDelayed,
      updateData: vi.fn(),
    } as any)).rejects.toBeInstanceOf(DelayedError);

    expect(shared.reconcileMock).toHaveBeenCalledWith('exec-1');
    expect(moveToDelayed).toHaveBeenCalledWith(shared.now + 10_000, 'worker-token');
  });

  it('does not schedule another cycle for a durably denied execution', async () => {
    const moveToDelayed = vi.fn();
    shared.reconcileMock.mockResolvedValue({
      execution: { id: 'exec-1', status: 'failed', authorizationState: 'denied' },
      nextDelayMs: null,
      deliveries: [],
    });
    await expect(processDrExecutionReconcileJob({
      id: 'dr-execution-exec-1',
      name: 'reconcile-execution',
      token: 'worker-token',
      data: {
        type: 'reconcile-execution',
        executionId: 'exec-1',
        meta: { actorType: 'system', actorId: null, source: 'test' },
      },
      moveToDelayed,
      updateData: vi.fn(),
    } as any)).resolves.toEqual({ executionId: 'exec-1', status: 'failed' });

    expect(moveToDelayed).not.toHaveBeenCalled();
  });

  it('rejects malformed DR execution jobs before enqueueing', async () => {
    await expect(enqueueDrExecutionReconcile('')).rejects.toThrow();
    expect(shared.addMock).not.toHaveBeenCalled();
  });

  // #242 pool-double-hold regression: dispatch must never run while the
  // reconcile tick's ambient system context is still open — that shape held
  // two pooled connections at once and produced #2417 and #6671.
  it('sends the commands of a tick only after its transaction has closed', async () => {
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    shared.reconcileMock.mockResolvedValue({
      execution: { id: 'exec-1', status: 'running' },
      nextDelayMs: 10_000,
      deliveries: ['device-1', 'device-2'].map((device) => async () => { shared.events.push(`send:${device}`); }),
    });

    await expect(processDrExecutionReconcileJob({
      id: 'dr-execution-exec-1',
      name: 'reconcile-execution',
      token: 'worker-token',
      data: {
        type: 'reconcile-execution',
        executionId: 'exec-1',
        meta: { actorType: 'system', actorId: null, source: 'test' },
      },
      moveToDelayed,
      updateData: vi.fn(),
    } as any)).rejects.toBeInstanceOf(DelayedError);

    expect(shared.events).toEqual(['ctx:enter', 'ctx:exit', 'send:device-1', 'send:device-2']);
  });

  it('sends nothing when the tick wrote no command', async () => {
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    shared.reconcileMock.mockResolvedValue({
      execution: { id: 'exec-1', status: 'running' },
      nextDelayMs: 2_000,
      deliveries: [],
    });

    await expect(processDrExecutionReconcileJob({
      id: 'dr-execution-exec-1',
      name: 'reconcile-execution',
      token: 'worker-token',
      data: {
        type: 'reconcile-execution',
        executionId: 'exec-1',
        meta: { actorType: 'system', actorId: null, source: 'test' },
      },
      moveToDelayed,
      updateData: vi.fn(),
    } as any)).rejects.toBeInstanceOf(DelayedError);

    expect(shared.events).toEqual(['ctx:enter', 'ctx:exit']);
  });
});
