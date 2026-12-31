import { beforeEach, describe, expect, it, vi } from 'vitest';

const { addMock, getJobMock } = vi.hoisted(() => ({
  addMock: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ id: 'added' })),
  getJobMock: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
}));

vi.mock('bullmq', () => ({
  Queue: class MockQueue {
    add = addMock;
    getJob = getJobMock;
  },
}));
vi.mock('./redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));

import {
  INBOUND_WAKE_TIMEOUT_MS, isStoredInboundEmailJob, queueStoredInboundEmail, unwrapInboundEmailJob,
} from './inboundEmailQueue';

const ID = '44444444-4444-4444-8444-444444444444';
const email = {
  provider: 'm365' as const,
  providerMessageId: 'graph-1',
  to: 'support@example.com',
  from: 'customer@example.net',
  subject: 'Help',
  text: 'Printer is down',
  attachments: [],
  raw: {},
};

describe('queueStoredInboundEmail (#15358)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    addMock.mockImplementation(async () => ({ id: 'added' }));
    getJobMock.mockImplementation(async () => undefined);
  });

  it('queues only the id, under one job id per message, and keeps no finished or failed job', async () => {
    expect(await queueStoredInboundEmail(ID)).toBe(true);
    expect(addMock).toHaveBeenCalledWith('process', { intakeId: ID }, expect.objectContaining({
      jobId: `inbound-email-${ID}`, attempts: 3, removeOnComplete: true, removeOnFail: true,
    }));
  });

  it('leaves a live job alone and replaces a spent one', async () => {
    const remove = vi.fn(async () => {});
    getJobMock.mockResolvedValueOnce({ id: 'live', getState: async () => 'active', remove });
    expect(await queueStoredInboundEmail(ID)).toBe(true);
    expect(addMock).not.toHaveBeenCalled();
    getJobMock.mockResolvedValueOnce({ id: 'spent', getState: async () => 'failed', remove });
    expect(await queueStoredInboundEmail(ID)).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(addMock).toHaveBeenCalledTimes(1);
  });

  it('answers false, and does not throw, when Redis refuses', async () => {
    addMock.mockRejectedValueOnce(new Error('redis down'));
    expect(await queueStoredInboundEmail(ID)).toBe(false);
  });

  it('gives up on a Redis that does not answer', async () => {
    vi.useFakeTimers();
    try {
      getJobMock.mockImplementationOnce(() => new Promise(() => {}));
      const queued = queueStoredInboundEmail(ID);
      await vi.advanceTimersByTimeAsync(INBOUND_WAKE_TIMEOUT_MS);
      expect(await queued).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('job shapes', () => {
  it('tells a stored message from the two shapes that carry the message', () => {
    expect(isStoredInboundEmailJob({ intakeId: ID })).toBe(true);
    expect(isStoredInboundEmailJob({ email })).toBe(false);
    expect(isStoredInboundEmailJob(email)).toBe(false);
    expect(unwrapInboundEmailJob(email)).toEqual({ email });
    expect(unwrapInboundEmailJob({ email })).toEqual({ email });
  });
});
