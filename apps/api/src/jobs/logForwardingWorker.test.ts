import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { processorRef, callOrder, dbDepth } = vi.hoisted(() => ({
  processorRef: { current: null as null | ((job: any) => Promise<unknown>) },
  callOrder: [] as string[],
  dbDepth: { value: 0 },
}));

const { closeMock } = vi.hoisted(() => ({ closeMock: vi.fn() }));

vi.mock('bullmq', () => ({
  Queue: class {
    close = closeMock;
  },
  Worker: class {
    close = closeMock;
    on = vi.fn();
    constructor(_name: string, processor: (job: any) => Promise<unknown>) {
      processorRef.current = processor;
    }
  },
  Job: class {},
  UnrecoverableError: class UnrecoverableError extends Error {},
}));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

// Records whether a DB context is open at the moment each step runs, so the
// processor tests can assert the outbound send never happens inside one.
vi.mock('../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db')>()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    dbDepth.value += 1;
    callOrder.push('db:enter');
    try {
      return await fn();
    } finally {
      dbDepth.value -= 1;
      callOrder.push('db:exit');
    }
  }),
}));

vi.mock('../services/bullmqUtils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/bullmqUtils')>()),
  enqueueOrReplaceStale: vi.fn(async () => ({ id: 'job' })),
}));
vi.mock('../services/logForwardingCursor', () => ({
  forgetSwitchedOff: vi.fn(async () => 0),
  measureForwarding: vi.fn(async () => 0),
  organizationsToForward: vi.fn(async () => []),
  forwardOrganization: vi.fn(async () => ({ outcome: 'done', sent: 3, refused: 0 })),
}));

vi.mock('../services/logForwarding', () => {
  const config = { enabled: true, elasticsearchUrl: 'https://sink.example', indexPrefix: 'breeze-logs' };
  const readConfig = vi.fn(async (_orgId: string) => {
    callOrder.push(`config:read@depth${dbDepth.value}`);
    return config;
  });
  const send = vi.fn(async (_config: unknown, docs: unknown[]) => {
    callOrder.push(`network:send@depth${dbDepth.value}`);
    return { indexed: docs.length, errors: 0 };
  });
  return {
    getOrgForwardingConfig: readConfig,
    // Device-bound read: only a device of the job's org gets a destination.
    getDeviceForwardingConfig: vi.fn(async (orgId: string, deviceId: string) =>
      (deviceId.startsWith('foreign-') ? null : readConfig(orgId))),
    sendEventLogs: send,
    indexDay: (at: Date) => at.toISOString().slice(0, 10),
    clearClientCache: vi.fn(),
  };
});

import { UnrecoverableError } from 'bullmq';
import {
  assertBulkDelivered,
  initializeLogForwardingWorker,
  queueForwarding,
  shutdownLogForwardingWorker,
} from './logForwardingWorker';
import { sendEventLogs, getOrgForwardingConfig } from '../services/logForwarding';
import { enqueueOrReplaceStale } from '../services/bullmqUtils';
import { forgetSwitchedOff, forwardOrganization, measureForwarding, organizationsToForward } from '../services/logForwardingCursor';

const ctx = { deviceId: 'd1', orgId: 'o1' };

describe('assertBulkDelivered', () => {
  it('throws UnrecoverableError when the whole batch was dropped (terminal, no retry)', () => {
    expect(() => assertBulkDelivered({ indexed: 0, errors: 5 }, ctx)).toThrow(UnrecoverableError);
  });

  it('does not throw on full success', () => {
    expect(() => assertBulkDelivered({ indexed: 5, errors: 0 }, ctx)).not.toThrow();
  });

  it('does not throw on partial success (some indexed, some poison)', () => {
    expect(() => assertBulkDelivered({ indexed: 3, errors: 2 }, ctx)).not.toThrow();
  });

  it('does not throw on an empty/no-op result', () => {
    expect(() => assertBulkDelivered({ indexed: 0, errors: 0 }, ctx)).not.toThrow();
  });
});

describe('queueForwarding', () => {
  beforeEach(() => {
    vi.mocked(organizationsToForward).mockReset();
    vi.mocked(enqueueOrReplaceStale).mockReset().mockResolvedValue({ id: 'job' });
  });

  it('queues one job per organization that has events to forward, without the events', async () => {
    vi.mocked(organizationsToForward).mockResolvedValue(['org-1', 'org-2']);
    expect(await queueForwarding()).toBe(2);
    expect(vi.mocked(enqueueOrReplaceStale).mock.calls.map((call) => call.slice(1, 5))).toEqual(['org-1', 'org-2'].map((orgId) => [
      'forward-org', `forward-org-${orgId}`, { orgId, fromPosition: true }, { attempts: 1, removeOnComplete: true, removeOnFail: true },
    ]));
  });

  it('forwards although the positions could not be tidied or measured', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(forgetSwitchedOff).mockRejectedValueOnce(new Error('statement timeout'));
    vi.mocked(measureForwarding).mockRejectedValueOnce(new Error('statement timeout'));
    vi.mocked(organizationsToForward).mockResolvedValue(['org-1']);
    expect(await queueForwarding()).toBe(1);
    expect(enqueueOrReplaceStale).toHaveBeenCalledOnce();
  });

  it('touches the queue only when there is something to forward', async () => {
    vi.mocked(organizationsToForward).mockResolvedValue([]);
    expect(await queueForwarding()).toBe(0);
    expect(enqueueOrReplaceStale).not.toHaveBeenCalled();
  });
});

describe('log forwarding worker processor', () => {
  const event = (i: number) => ({
    category: 'system',
    level: 'error',
    source: 'svc',
    message: `m${i}`,
    timestamp: '2026-01-01T00:00:00.000Z',
  });

  beforeEach(async () => {
    callOrder.length = 0;
    dbDepth.value = 0;
    processorRef.current = null;
    vi.mocked(sendEventLogs).mockClear();
    await initializeLogForwardingWorker();
  });

  afterEach(async () => {
    await shutdownLogForwardingWorker();
  });

  it('a job that names an organization forwards from its position', async () => {
    expect(await processorRef.current!({ data: { orgId: 'org-1', fromPosition: true } })).toMatchObject({ outcome: 'done', sent: 3 });
    expect(forwardOrganization).toHaveBeenCalledExactlyOnceWith('org-1');
    expect(sendEventLogs).not.toHaveBeenCalled();
  });

  it('a job of an earlier version is still sent, into the index of the day it was queued', async () => {
    await processorRef.current!({
      timestamp: Date.parse('2027-03-01T23:59:00Z'),
      data: { orgId: 'org-1', deviceId: 'device-1', hostname: 'h', events: [event(1)] },
    });
    const placeOf = vi.mocked(sendEventLogs).mock.calls.at(-1)![3]!;
    expect(placeOf(0)).toEqual({ day: '2027-03-01' });
  });

  it('reads the forwarding config in a DB context and sends with no DB context held', async () => {
    const result = await processorRef.current!({
      data: { orgId: 'org-1', deviceId: 'device-1', hostname: 'h', events: [event(1)] },
    });

    expect(result).toEqual({ indexed: 1, errors: 0 });
    expect(callOrder).toContain('config:read@depth1');
    const sends = callOrder.filter((e) => e.startsWith('network:send'));
    expect(sends).toEqual(['network:send@depth0']);
    expect(callOrder.indexOf('network:send@depth0')).toBeGreaterThan(callOrder.lastIndexOf('db:exit'));
  });

  it('forwards nothing for a device that does not belong to the job org', async () => {
    const result = await processorRef.current!({
      data: { orgId: 'org-1', deviceId: 'foreign-device', hostname: 'h', events: [event(1)] },
    });

    expect(result).toEqual({ indexed: 0, errors: 0 });
    expect(sendEventLogs).not.toHaveBeenCalled();
  });

  it('sends nothing when forwarding is not configured', async () => {
    vi.mocked(getOrgForwardingConfig).mockResolvedValueOnce(null);

    const result = await processorRef.current!({
      data: { orgId: 'org-1', deviceId: 'device-1', hostname: 'h', events: [event(1)] },
    });

    expect(result).toEqual({ indexed: 0, errors: 0 });
    expect(callOrder.filter((e) => e.startsWith('network:send'))).toEqual([]);
  });

  it('bounds the documents sent per job even when the stored job is larger', async () => {
    const events = Array.from({ length: 800 }, (_, i) => event(i));

    await processorRef.current!({
      data: { orgId: 'org-1', deviceId: 'device-1', hostname: 'h', events },
    });

    const sent = vi.mocked(sendEventLogs).mock.calls.at(-1)?.[1] as unknown[];
    expect(sent).toHaveLength(500);
  });

  it('still fails the job without retry when the whole batch is dropped', async () => {
    vi.mocked(sendEventLogs).mockImplementationOnce(async () => {
      callOrder.push(`network:send@depth${dbDepth.value}`);
      return { indexed: 0, errors: 1 };
    });

    await expect(processorRef.current!({
      data: { orgId: 'org-1', deviceId: 'device-1', hostname: 'h', events: [event(1)] },
    })).rejects.toBeInstanceOf(UnrecoverableError);
  });
});
