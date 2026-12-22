/**
 * Phase 4 wiring (#13085 W01b, spec §5.4): the SNMP worker hands the printer phase the server's receipt time
 * (the result job's enqueue time), the device's org for the failure log, and only polls that stored a value.
 *
 * The writer itself is covered by services/networkPrinterReadings.test.ts and the integration suite; those call
 * `processPollResults` directly, so they cannot see what the BullMQ processor passes in. This file drives the
 * processor `createSnmpWorker` registers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// These tests run a result for the poll the device is waiting on; the
// pending-poll rule itself is covered by snmpWorker.pendingPoll.test.ts.
vi.mock('../services/snmpPendingPoll', () => ({
  newSnmpPollId: (deviceId: string) => `snmp-${deviceId}-test`,
  consumePendingSnmpPoll: vi.fn(async () => true),
  countRefusedSnmpPollResult: vi.fn(),
}));

const { recordPrinterPollMock, workerProcessors, order } = vi.hoisted(() => ({
  recordPrinterPollMock: vi.fn(),
  workerProcessors: [] as Array<(job: unknown) => Promise<unknown>>,
  order: [] as string[],
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = vi.fn();
    getJob = vi.fn();
    close = vi.fn();
  },
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<unknown>) {
      workerProcessors.push(processor);
    }
  },
  Job: class {},
}));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../routes/agentWs', () => ({
  sendCommandToAgent: vi.fn(),
  isAgentConnected: vi.fn(),
}));

vi.mock('../services/networkPrinterReadings', () => ({
  recordPrinterPoll: (...args: unknown[]) => {
    order.push('printer');
    return recordPrinterPollMock(...args);
  },
}));

vi.mock('../db', () => {
  const selectChain = () => {
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = () => chain;
    chain.limit = () => Promise.resolve([{ orgId: 'org-1', templateId: null }]);
    return chain;
  };
  return {
    db: {
      select: () => selectChain(),
      insert: () => ({
        values: () => {
          order.push('insert');
          return Promise.resolve();
        },
      }),
      update: () => ({
        set: () => ({
          where: () => {
            order.push('update');
            return Promise.resolve();
          },
        }),
      }),
    },
    withSystemDbAccessContext: undefined,
    assertOutsideHeldDbContext: vi.fn(),
  };
});

import { createSnmpWorker } from './snmpWorker';

const DEVICE = 'dev-1';
const AGENT_TS = '2027-12-03T12:00:00.000Z'; // a year ahead: must never be the reading time

function resultJob(timestamp: number, metrics: unknown[]) {
  return { timestamp, data: { type: 'process-poll-results', pollId: 'poll-1', deviceId: DEVICE, protocol: 2, metrics } };
}

const LEVEL_METRIC = {
  oid: '1.3.6.1.2.1.43.11.1.1.9.1.1',
  baseOid: '1.3.6.1.2.1.43.11.1.1.9',
  instance: '1.1',
  name: 'prtMarkerSuppliesLevel',
  value: 37,
  timestamp: AGENT_TS,
};

function processor() {
  workerProcessors.length = 0;
  createSnmpWorker();
  expect(workerProcessors).toHaveLength(1);
  return workerProcessors[0]!;
}

beforeEach(() => {
  recordPrinterPollMock.mockReset();
  recordPrinterPollMock.mockResolvedValue('written');
  order.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('SNMP worker — printer phase wiring', () => {
  it('passes the job enqueue time (not the agent timestamp, not now), the org, and runs after the raw write', async () => {
    const enqueuedAt = Date.parse('2026-12-02T23:59:00.000Z');
    await processor()(resultJob(enqueuedAt, [LEVEL_METRIC]));

    expect(recordPrinterPollMock).toHaveBeenCalledTimes(1);
    const input = recordPrinterPollMock.mock.calls[0]![0] as { observedAt: Date; snmpDeviceId: string; orgId: string };
    expect(input.observedAt.toISOString()).toBe('2026-12-02T23:59:00.000Z');
    expect(input.snmpDeviceId).toBe(DEVICE);
    expect(input.orgId).toBe('org-1');
    // Phase 4 starts only after the raw insert and the device stamp.
    expect(order).toEqual(['insert', 'update', 'printer']);
  });

  it('falls back to the server clock when the job has no usable timestamp', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T08:00:00.000Z'));
    await processor()(resultJob(Number.NaN, [LEVEL_METRIC]));

    const input = recordPrinterPollMock.mock.calls[0]![0] as { observedAt: Date };
    expect(input.observedAt.toISOString()).toBe('2026-12-03T08:00:00.000Z');
  });

  it('skips the printer phase when every row is an error', async () => {
    await processor()(resultJob(Date.now(), [{ ...LEVEL_METRIC, value: null, error: 'noSuchObject' }]));
    expect(recordPrinterPollMock).not.toHaveBeenCalled();
    expect(order).toEqual(['insert', 'update']);
  });

  it('does not fail the job when the printer phase reports a failure', async () => {
    recordPrinterPollMock.mockResolvedValue('failed');
    await expect(processor()(resultJob(Date.now(), [LEVEL_METRIC]))).resolves.toEqual({ metricsWritten: 1 });
  });
});
