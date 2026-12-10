/**
 * SNMP results are stored only against the poll the server is waiting on.
 *
 * Sending a poll writes its id to `snmp_devices.pending_poll_id`; a result is
 * stored only when it carries that id, and storing it clears the id, so each
 * poll's result is stored at most once. The rule for overlap: one pending poll
 * per device, the latest sent. A result for an earlier poll is refused.
 *
 * The fake table below evaluates the real compiled WHERE clauses (by their
 * bound parameters), so a consume that leaves out the id, the device or the org
 * matches rows it should not.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

vi.mock('bullmq', () => ({
  Queue: class { getJob = vi.fn(); add = vi.fn(); close = vi.fn(); },
  Worker: class {},
  Job: class {},
}));
vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));
vi.mock('../routes/agentWs', () => ({ sendCommandToAgent: vi.fn(), isAgentConnected: vi.fn() }));
vi.mock('../services/networkPrinterReadings', () => ({ recordPrinterPoll: vi.fn(async () => undefined) }));

interface FakeDeviceRow { id: string; orgId: string; templateId: string | null; pendingPollId: string | null }
const table = new Map<string, FakeDeviceRow>();
const inserted: Array<Record<string, unknown>> = [];
const statusWrites: Array<{ deviceId: string; set: Record<string, unknown> }> = [];
/** While positive, each metric insert throws (a failed write) and counts down. */
const insertFailures = { remaining: 0 };
const dialect = new PgDialect();

function params(condition: unknown): unknown[] {
  return condition ? dialect.sqlToQuery(condition as SQL).params : [];
}

/** Rows whose id is bound in the WHERE, and whose org and pending id are too when the WHERE names them. */
function matching(condition: unknown): FakeDeviceRow[] {
  const query = condition ? dialect.sqlToQuery(condition as SQL) : { sql: '', params: [] as unknown[] };
  return [...table.values()].filter((row) => {
    if (!query.params.includes(row.id)) return false;
    if (query.sql.includes('"org_id"') && !query.params.includes(row.orgId)) return false;
    if (query.sql.includes('"pending_poll_id"')) {
      if (row.pendingPollId === null || !query.params.includes(row.pendingPollId)) return false;
    }
    return true;
  });
}

vi.mock('../db', () => ({
  db: {
    select: () => {
      let where: unknown;
      const chain: Record<string, unknown> = {};
      chain.from = () => chain;
      chain.where = (condition: unknown) => { where = condition; return chain; };
      chain.limit = async () => matching(where).map((row) => ({ ...row }));
      return chain;
    },
    update: () => ({
      set: (set: Record<string, unknown>) => ({
        where: (condition: unknown) => {
          const apply = () => {
            const rows = matching(condition);
            for (const row of rows) {
              if ('pendingPollId' in set) row.pendingPollId = set.pendingPollId as string | null;
              if (!('pendingPollId' in set)) statusWrites.push({ deviceId: row.id, set });
            }
            return rows;
          };
          return {
            then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              Promise.resolve().then(apply).then(() => undefined).then(resolve, reject),
            returning: async () => apply().map((row) => ({ id: row.id, orgId: row.orgId, templateId: row.templateId })),
          };
        },
      }),
    }),
    insert: () => ({
      values: async (rows: Array<Record<string, unknown>>) => {
        if (insertFailures.remaining > 0) {
          insertFailures.remaining--;
          throw new Error('metric insert failed');
        }
        inserted.push(...rows);
      },
    }),
  },
  // A transaction: a throw inside it undoes its writes to the fake table.
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => {
    const pending = new Map([...table.values()].map((row) => [row.id, row.pendingPollId]));
    const insertedBefore = inserted.length;
    try {
      return await fn();
    } catch (err) {
      for (const [id, pendingPollId] of pending) {
        const row = table.get(id);
        if (row) row.pendingPollId = pendingPollId;
      }
      inserted.length = insertedBefore;
      throw err;
    }
  },
  assertOutsideHeldDbContext: vi.fn(),
}));

import { metricsRegistry } from '../services/metricsRegistry';
import { __testables, type SnmpMetricResult } from './snmpWorker';

const { processPollResults } = __testables;

const DEVICE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const METRICS: SnmpMetricResult[] = [{ oid: '1.3.6.1.2.1.1.3.0', name: 'sysUpTime', value: 42, timestamp: '2026-12-04T10:00:00.000Z' }];

function result(deviceId: string, pollId: string | undefined) {
  return { type: 'process-poll-results' as const, deviceId, pollId, protocol: 2, metrics: METRICS };
}

async function refusedCount(): Promise<number> {
  const metric = metricsRegistry.getSingleMetric('breeze_snmp_poll_results_refused_total');
  if (!metric) return 0;
  const { values } = await metric.get();
  return values.reduce((sum, v) => sum + v.value, 0);
}

beforeEach(() => {
  table.clear();
  inserted.length = 0;
  statusWrites.length = 0;
  insertFailures.remaining = 0;
  table.set(DEVICE_A, { id: DEVICE_A, orgId: ORG_A, templateId: null, pendingPollId: null });
  table.set(DEVICE_B, { id: DEVICE_B, orgId: ORG_B, templateId: null, pendingPollId: null });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('SNMP results are stored only against the pending poll', () => {
  it('stores the result of the pending poll and clears the pending id', async () => {
    table.get(DEVICE_A)!.pendingPollId = 'poll-a-1';

    const out = await processPollResults(result(DEVICE_A, 'poll-a-1'));

    expect(out).toEqual({ metricsWritten: 1 });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ deviceId: DEVICE_A, orgId: ORG_A });
    expect(table.get(DEVICE_A)!.pendingPollId).toBeNull();
  });

  it('refuses and counts a result with no poll id, and writes nothing', async () => {
    table.get(DEVICE_A)!.pendingPollId = 'poll-a-1';
    const before = await refusedCount();

    const out = await processPollResults(result(DEVICE_A, undefined));

    expect(out).toEqual({ metricsWritten: 0 });
    expect(inserted).toHaveLength(0);
    expect(statusWrites).toHaveLength(0);
    expect(table.get(DEVICE_A)!.pendingPollId).toBe('poll-a-1');
    expect(await refusedCount()).toBe(before + 1);
  });

  it('refuses a result when no poll is pending for the device', async () => {
    const before = await refusedCount();

    const out = await processPollResults(result(DEVICE_A, 'poll-a-1'));

    expect(out).toEqual({ metricsWritten: 0 });
    expect(inserted).toHaveLength(0);
    expect(statusWrites).toHaveLength(0);
    expect(await refusedCount()).toBe(before + 1);
  });

  it('two polls in flight: only the later poll is pending, so the earlier result is refused and the later one stored', async () => {
    // Poll 1 was sent, then poll 2 was sent before poll 1's result arrived.
    table.get(DEVICE_A)!.pendingPollId = 'poll-a-2';

    const first = await processPollResults(result(DEVICE_A, 'poll-a-1'));
    const second = await processPollResults(result(DEVICE_A, 'poll-a-2'));

    expect(first).toEqual({ metricsWritten: 0 });
    expect(second).toEqual({ metricsWritten: 1 });
    expect(inserted).toHaveLength(1);
  });

  it('a late result that arrives after the next poll was sent is refused', async () => {
    table.get(DEVICE_A)!.pendingPollId = 'poll-a-1';
    // The next poll is sent before poll 1's result is processed.
    table.get(DEVICE_A)!.pendingPollId = 'poll-a-2';

    const late = await processPollResults(result(DEVICE_A, 'poll-a-1'));

    expect(late).toEqual({ metricsWritten: 0 });
    expect(inserted).toHaveLength(0);
    expect(statusWrites).toHaveLength(0);
    // The next poll is still pending.
    expect(table.get(DEVICE_A)!.pendingPollId).toBe('poll-a-2');
  });

  it('a retry of the same result is stored once', async () => {
    table.get(DEVICE_A)!.pendingPollId = 'poll-a-1';

    const first = await processPollResults(result(DEVICE_A, 'poll-a-1'));
    const retry = await processPollResults(result(DEVICE_A, 'poll-a-1'));

    expect(first).toEqual({ metricsWritten: 1 });
    expect(retry).toEqual({ metricsWritten: 0 });
    expect(inserted).toHaveLength(1);
  });

  it('a result whose metric write fails leaves its poll pending, so a re-run of the job stores it', async () => {
    table.get(DEVICE_A)!.pendingPollId = 'poll-a-1';
    insertFailures.remaining = 1;

    await expect(processPollResults(result(DEVICE_A, 'poll-a-1'))).rejects.toThrow('metric insert failed');

    expect(inserted).toHaveLength(0);
    expect(table.get(DEVICE_A)!.pendingPollId).toBe('poll-a-1');

    const rerun = await processPollResults(result(DEVICE_A, 'poll-a-1'));

    expect(rerun).toEqual({ metricsWritten: 1 });
    expect(inserted).toHaveLength(1);
    expect(table.get(DEVICE_A)!.pendingPollId).toBeNull();
  });

  it('a result naming another organization\'s device with this device\'s pending id is refused', async () => {
    table.get(DEVICE_A)!.pendingPollId = 'poll-a-1';
    table.get(DEVICE_B)!.pendingPollId = 'poll-b-1';

    const out = await processPollResults(result(DEVICE_B, 'poll-a-1'));

    expect(out).toEqual({ metricsWritten: 0 });
    expect(inserted).toHaveLength(0);
    expect(statusWrites).toHaveLength(0);
    // Neither device's pending poll was consumed.
    expect(table.get(DEVICE_A)!.pendingPollId).toBe('poll-a-1');
    expect(table.get(DEVICE_B)!.pendingPollId).toBe('poll-b-1');
  });

  it('a result whose metrics could not be written stays pending, so a retry of it is stored', async () => {
    table.get(DEVICE_A)!.pendingPollId = 'poll-a-1';
    insertFailures.remaining = 1;

    await expect(processPollResults(result(DEVICE_A, 'poll-a-1'))).rejects.toThrow('metric insert failed');
    expect(inserted).toHaveLength(0);
    expect(table.get(DEVICE_A)!.pendingPollId).toBe('poll-a-1');

    const retry = await processPollResults(result(DEVICE_A, 'poll-a-1'));

    expect(retry).toEqual({ metricsWritten: 1 });
    expect(inserted).toHaveLength(1);
    expect(table.get(DEVICE_A)!.pendingPollId).toBeNull();
  });

  it('a result for a device that is gone is refused', async () => {
    const out = await processPollResults(result('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'poll-c-1'));

    expect(out).toEqual({ metricsWritten: 0 });
    expect(inserted).toHaveLength(0);
  });
});
