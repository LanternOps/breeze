import { expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { initializeBackupSeedMonitor, closeBackupSeedMonitor, processSeedMonitor } from './backupSeedMonitor';

const {selectRows, settle, create, enqueue} = vi.hoisted(() => ({
  selectRows: vi.fn(), settle: vi.fn(), create: vi.fn(), enqueue: vi.fn(),
}));
const indexRequests = vi.hoisted(() => ({query: vi.fn(async () => [] as {id: string}[]), enqueue: vi.fn()}));
vi.mock('./backupSnapshotFileIndexWorker', () => ({enqueueSnapshotFileIndexHydration: indexRequests.enqueue}));
let held = false;
const transaction = vi.hoisted(() => vi.fn());
vi.mock('../db', () => ({
  withSystemDbAccessContext: async (fn: () => unknown) => {
    held = true;
    try { return await fn(); } finally { held = false; }
  },
  db: {execute: indexRequests.query, transaction, update: () => ({set: () => ({where: vi.fn()})}), select: () => ({from: () => ({innerJoin: () => ({where: selectRows})})})},
}));
vi.mock('../services/backupJobCreation', () => ({createSeedContinuation: create}));
vi.mock('../services/backupSeedPromotion', () => ({settlePendingSeedSnapshot: settle}));
vi.mock('./backupEnqueue', () => ({enqueueBackupDispatch: enqueue}));
const alerts = vi.hoisted(() => ({publish: vi.fn(), capture: vi.fn(), drain: vi.fn()}));
vi.mock('../services/sentry', () => ({captureException: alerts.capture}));
vi.mock('./backupSlaWorker', () => ({deliverClosedSeedBreaches: alerts.drain, seedGraceDays: async () => 1, releaseHeldSeedBreaches: vi.fn()}));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}), getRedisConnection: () => ({expire: vi.fn(), set: async () => 'OK', eval: vi.fn()}) }));
vi.mock('../services/eventBus', () => ({getEventBus: () => ({publish: alerts.publish})}));
const lifecycle = vi.hoisted(() => ({
  attach: vi.fn(), schedule: vi.fn(), workerClose: vi.fn(), queueClose: vi.fn(),
}));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: lifecycle.attach }));
vi.mock('bullmq', () => ({
  Queue: class {
    upsertJobScheduler = lifecycle.schedule;
    close = lifecycle.queueClose;
  },
  Worker: class {
    close = lifecycle.workerClose;
  },
}));

it('guards the scan against parked devices and settles pending snapshots before attempting continuation', async () => {
  const a = {id: 'a', pendingSnapshotDbId: 'pending'};
  const b = {id: 'b', pendingSnapshotDbId: null};
  selectRows.mockResolvedValue([a, b]);
  create.mockResolvedValueOnce(null).mockResolvedValueOnce({id: 'job', configId: 'config', orgId: 'org', deviceId: 'device'});
  await processSeedMonitor();
  const sql = new PgDialect().sqlToQuery(selectRows.mock.calls[0]![0]);
  expect(sql.sql).toContain('NOT EXISTS');
  expect(sql.sql).toContain('unassigned_pool');
  expect(settle).toHaveBeenCalledExactlyOnceWith('a', 'pending', 'monitor');
  expect(settle.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]!);
  expect(create).toHaveBeenCalledTimes(2);
  expect(enqueue).toHaveBeenCalledExactlyOnceWith('job', 'config', 'org', 'device', undefined, {seedSeriesId: 'b'});
});

it('requests a missing index for an ordinary backup that finished a series', async () => {
  selectRows.mockResolvedValueOnce([]);
  indexRequests.query.mockResolvedValueOnce([{id: 'ordinary'}]);
  indexRequests.enqueue.mockImplementationOnce(() => { expect(held).toBe(false); });
  await processSeedMonitor();
  expect(indexRequests.enqueue).toHaveBeenCalledExactlyOnceWith('ordinary', 'result_brokered_read');
});

it('registers one bounded five-minute scheduler and shuts down consumer before queue', async () => {
  await initializeBackupSeedMonitor();
  expect(lifecycle.attach).toHaveBeenCalledWith(expect.anything(), 'backupSeedMonitor');
  expect(lifecycle.schedule).toHaveBeenCalledExactlyOnceWith('seed-monitor', { every: 300_000 }, {
    name: 'seed-monitor', data: {}, opts: { removeOnComplete: 10, removeOnFail: 20 },
  });
  await closeBackupSeedMonitor();
  expect(lifecycle.workerClose).toHaveBeenCalledOnce();
  expect(lifecycle.queueClose).toHaveBeenCalledOnce();
  expect(lifecycle.workerClose.mock.invocationCallOrder[0]).toBeLessThan(lifecycle.queueClose.mock.invocationCallOrder[0]!);
});

it('commits and enqueues before failed publication and retries the overdue alert next pass', async () => {
  const order: string[] = [];
  const error = new Error('Redis unavailable');
  const row = {id: 'seed', openedAt: new Date(0), updatedAt: new Date(), windowSecondsSinceAdvance: 0, hold: null, orgId: 'org', deviceId: 'device'};
  selectRows.mockResolvedValue([row]);
  create.mockImplementation(async (_, now, check) => {
    await check(row, now, true);
    order.push('commit');
    return {id: 'slice'};
  });
  enqueue.mockImplementation(() => order.push(held ? 'still in transaction' : 'enqueue'));
  alerts.publish.mockImplementationOnce(() => { order.push('publish'); throw error; });
  await processSeedMonitor();
  expect(order).toEqual(['commit', 'enqueue', 'publish']);
  expect(alerts.capture).toHaveBeenCalledWith(error, undefined, expect.objectContaining({seriesId: row.id}));
  await processSeedMonitor();
  expect(alerts.publish).toHaveBeenCalledTimes(2);
  expect(alerts.publish.mock.calls[0]![4].eventId).toBe(alerts.publish.mock.calls[1]![4].eventId);
});

it('delivers already released SLA notifications even with no open selections', async () => {
  selectRows.mockResolvedValue([]);
  alerts.drain.mockClear();
  await processSeedMonitor();
  expect(alerts.drain).toHaveBeenCalledOnce();
});

it('targets just the promoted series without sweeping other alerts', async () => {
  alerts.drain.mockClear();
  selectRows.mockResolvedValue([]);
  await processSeedMonitor('series');
  const query = new PgDialect().sqlToQuery(selectRows.mock.calls.at(-1)![0]);
  expect(query.params).toContain('series');
  expect(alerts.drain).not.toHaveBeenCalled();
});

it('creates one continuation and reuses its dispatch id when an event races a tick', async () => {
  const {createSeedContinuation} = await vi.importActual<typeof import('../services/backupJobCreation')>('../services/backupJobCreation');
  const series = {id: 'series', orgId: 'org', deviceId: 'device', configId: 'config', pendingSnapshotDbId: null,
    hold: null, holdReason: null, reconcileAttempts: 0, windowSecondsSinceAdvance: 0, openedAt: new Date(), updatedAt: new Date()};
  selectRows.mockResolvedValue([series]);
  const jobs: object[] = [];
  const locks = new Map<string, Promise<void>>();
  const dialect = new PgDialect();
  // Use the lock key from the actual SQL. Different keys do not serialize.
  transaction.mockImplementation(async fn => {
    let unlock: (() => void) | undefined;
    try {
      return await fn({
        execute: async (query: Parameters<PgDialect['sqlToQuery']>[0]) => {
          const key = JSON.stringify(dialect.sqlToQuery(query).params);
          const previous = locks.get(key);
          locks.set(key, new Promise<void>(resolve => { unlock = resolve; }));
          await previous;
        },
        select: () => ({from: () => ({
          innerJoin: () => ({where: () => ({for: () => [{series, capability: 1, status: 'online'}]})}),
          where: () => ({limit: () => [...jobs], orderBy: () => ({limit: () => []})}),
        })}),
        insert: () => ({values: (values: object) => ({returning: () => {
          const row = {...values, id: String(jobs.length)};
          jobs.push(row);
          return [row];
        }})}),
      });
    } finally {
      unlock?.();
    }
  });
  create.mockImplementation(createSeedContinuation);
  enqueue.mockReset();
  alerts.drain.mockClear();
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  try {
    await Promise.all([processSeedMonitor(series.id), processSeedMonitor()]);
    expect(jobs).toHaveLength(1);
    expect(enqueue.mock.calls.map(([id]) => id)).toEqual(['0', '0']);
    expect(locks.size).toBe(1);
    expect(alerts.drain).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllEnvs();
  }
});
