/**
 * #13592: a process whose job schedulers vanish from Redis restores the ones it
 * registered through `registerScheduler`, and stops reporting ready if any other
 * is gone. Real Redis, because the bug is Redis state disappearing under a live
 * process; a mocked queue cannot lose it.
 */
import './setup';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { getFleetRemediationDispatchQueue } from '../../jobs/fleetRemediationDispatch';
import { registerScheduler, removeLegacyRepeatables } from '../../jobs/registerScheduler';
import { createJobSchedulerLossDetector, type JobSchedulerLossDetector } from '../../services/jobSchedulerLoss';
import { createReadinessEvaluator } from '../../services/readiness';
import { REDIS_CLIENT_BASE_OPTIONS } from '../../services/redis';
import { createWorkerReadinessRegistry, type WorkerReadinessRegistry } from '../../services/workerReadinessRegistry';

const { captureMessage } = vi.hoisted(() => ({ captureMessage: vi.fn() }));
vi.mock('../../services/sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/sentry')>()),
  captureMessage,
}));

const REDIS_URL = process.env.REDIS_URL || 'redis://:breeze_test@localhost:6380';
const EVERY = { every: 60_000 };

describe('job scheduler loss detection', () => {
  let redis: Redis;
  let registry: WorkerReadinessRegistry;
  let detector: JobSchedulerLossDetector;
  let closers: Array<() => Promise<unknown>>;
  let consoleError: ReturnType<typeof vi.spyOn>;

  /** A queue with a live consumer, as a worker init leaves it. */
  const startWorker = async (name: string): Promise<Queue> => {
    const queue = new Queue(name, { connection: redis });
    const worker = new Worker(name, async () => undefined, { connection: redis });
    closers.push(() => worker.close(), () => queue.close());
    registry.attach(name, worker);
    await worker.waitUntilReady();
    return queue;
  };

  const ready = async () =>
    (await createReadinessEvaluator({
      checkDb: async () => true,
      checkRedis: async () => (await redis.ping()) === 'PONG',
      workerRegistry: registry,
      workersInitialized: () => true,
      isShuttingDown: () => false,
      requireRedis: true,
      ttlMs: 0,
      probeTimeoutMs: 5_000,
    }).get()).ready;

  const lossLogs = () => consoleError.mock.calls.filter((call: unknown[]) => call[0] === '[CRITICAL] [jobSchedulerLoss]');

  beforeEach(async () => {
    closers = [];
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    captureMessage.mockClear();
    redis = new Redis(REDIS_URL, { ...REDIS_CLIENT_BASE_OPTIONS, maxRetriesPerRequest: null });
    registry = createWorkerReadinessRegistry();
    detector = createJobSchedulerLossDetector({ redis, registry, confirmDelayMs: 200 });
    await detector.arm();
  });

  afterEach(async () => {
    detector.stop();
    for (const close of closers) await close();
    await redis.quit();
    consoleError.mockRestore();
  });

  it('is not ready one check after a flush, and logs the loss once', async () => {
    const queue = await startWorker(`jsl-flush-${Date.now()}`);
    await queue.upsertJobScheduler('tick', EVERY);
    await queue.add('legacy-tick', {}, { repeat: EVERY });
    await detector.check();
    await vi.waitFor(async () => expect(await ready()).toBe(true));

    await redis.flushdb();
    // Another process restoring part of the queue must not hide the rest.
    await queue.upsertJobScheduler('tick', EVERY);
    await detector.check();
    await detector.check();

    expect(await ready()).toBe(false);
    expect(lossLogs()).toHaveLength(1);
    expect(lossLogs()[0]![1]).toContain(`process ${process.pid}`);
  });

  it('stays ready after a flush when this process owns no schedulers, and logs it once', async () => {
    await startWorker(`jsl-none-${Date.now()}`);
    await detector.check();

    await redis.flushdb();
    await detector.check();
    await detector.check();

    expect(await ready()).toBe(true);
    expect(lossLogs()).toHaveLength(0);
    const logs = consoleError.mock.calls.filter((call: unknown[]) => String(call[0]).includes('registered no schedulers'));
    expect(logs).toHaveLength(1);
  });

  it('restores helper schedulers after each flush and stays ready', async () => {
    const queue = await startWorker(`jsl-restore-${Date.now()}`);
    const job = { name: 'scan', data: { source: 'boot' }, opts: { removeOnComplete: { count: 10 } } };
    await registerScheduler(queue, 'nightly', { pattern: '17 3 * * *', tz: 'America/Denver' }, job);
    await registerScheduler(queue, 'tick', EVERY, job);
    const definitions = async () =>
      (await queue.getJobSchedulers(0, -1, true)).map(({ key, name, pattern, tz, every, template }) =>
        ({ key, name, pattern, tz, every, template })).sort((a, b) => a.key.localeCompare(b.key));
    const before = await definitions();
    expect(before).toHaveLength(2);
    await detector.check();

    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (let flush = 0; flush < 2; flush += 1) {
      await redis.flushdb();
      await detector.check();
      await detector.check();
      expect(await definitions()).toEqual(before);
      expect(await queue.getDelayedCount()).toBeGreaterThan(0);
    }
    await vi.waitFor(async () => expect(await ready()).toBe(true));
    expect(lossLogs()).toHaveLength(0);
    expect(consoleWarn.mock.calls.filter(([line]) => String(line).includes('registered 2 again'))).toHaveLength(2);
    expect(consoleWarn.mock.calls.filter(([line]) => String(line).startsWith('[jobSchedulerLoss]'))).toHaveLength(2);
    expect(captureMessage).toHaveBeenCalledTimes(2);
    expect(captureMessage.mock.calls[0]![1]).toMatchObject({ eventCode: 'job_schedulers_restored' });
    consoleWarn.mockRestore();
  });

  it('retries a restore that hit a Redis error on the next check and stays ready', async () => {
    const queue = await startWorker(`jsl-retry-${Date.now()}`);
    await registerScheduler(queue, 'tick', EVERY, { name: 'tick', data: {} });
    await detector.check();
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await redis.flushdb();
    vi.spyOn(queue, 'upsertJobScheduler').mockRejectedValueOnce(new Error('connection lost'));
    await detector.check();
    expect(await queue.getJobScheduler('tick')).toBeUndefined();
    expect(await ready()).toBe(true);

    await detector.check();
    expect(await queue.getJobScheduler('tick')).toBeDefined();
    expect(await ready()).toBe(true);
    expect(lossLogs()).toHaveLength(0);
    expect(captureMessage).toHaveBeenCalledTimes(1);
    consoleWarn.mockRestore();
  });

  it('is not ready when a restore fails twice', async () => {
    const queue = await startWorker(`jsl-retry-fail-${Date.now()}`);
    await registerScheduler(queue, 'tick', EVERY, { name: 'tick', data: {} });
    await detector.check();

    await redis.flushdb();
    vi.spyOn(queue, 'upsertJobScheduler').mockRejectedValue(new Error('connection lost'));
    await detector.check();
    await detector.check();

    expect(await ready()).toBe(false);
    expect(lossLogs()).toHaveLength(1);
  });

  it('is not ready when only some of the lost schedulers could be restored', async () => {
    const queue = await startWorker(`jsl-partial-${Date.now()}`);
    await registerScheduler(queue, 'tick', EVERY, { name: 'tick', data: {} });
    await queue.add('legacy-tick', {}, { repeat: EVERY });
    await detector.check();

    await redis.flushdb();
    await detector.check();

    expect(await queue.getJobScheduler('tick')).toBeDefined();
    expect(await ready()).toBe(false);
    expect(lossLogs()[0]![1]).toContain(`not restored: ${queue.name}`);
  });

  it('stays ready when a flush takes a running fleet remediation poll, and names it', async () => {
    const queue = await startWorker(getFleetRemediationDispatchQueue().name);
    closers.push(() => getFleetRemediationDispatchQueue().close());
    await queue.upsertJobScheduler('poll', EVERY);
    await detector.check();
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await redis.flushdb();
    await detector.check();

    expect(await ready()).toBe(true);
    expect(lossLogs()).toHaveLength(0);
    expect(String(captureMessage.mock.calls[0]![0])).toContain(`not restored, runtime: ${queue.name}:poll`);
    consoleWarn.mockRestore();
  });

  it('removes a legacy repeatable and keeps a scheduler with the same job name', async () => {
    const queue = await startWorker(`jsl-legacy-${Date.now()}`);
    await queue.add('scan', {}, { repeat: EVERY });
    await registerScheduler(queue, 'scan', EVERY, { name: 'scan', data: {} });

    expect(await removeLegacyRepeatables(queue, ['scan'])).toBe(1);
    expect((await queue.getJobSchedulers()).map(({ key }) => key)).toEqual(['scan']);
    expect(await removeLegacyRepeatables(queue, ['scan'])).toBe(0);
  });

  it('is not ready one check after a single queue loses its schedulers', async () => {
    const kept = await startWorker(`jsl-kept-${Date.now()}`);
    const lost = await startWorker(`jsl-lost-${Date.now()}`);
    await kept.upsertJobScheduler('tick', EVERY);
    await lost.add('legacy-tick', {}, { repeat: EVERY });
    await detector.check();

    await redis.del(lost.toKey('repeat'));
    await detector.check();

    expect(await ready()).toBe(false);
    expect(lossLogs()[0]![1]).toContain(lost.name);
    expect(lossLogs()[0]![1]).not.toContain(kept.name);
  });

  it('stays ready when another process replaces a scheduler during its boot', async () => {
    const queue = await startWorker(`jsl-reregister-${Date.now()}`);
    await queue.upsertJobScheduler('tick', EVERY);
    await detector.check();

    await queue.removeJobScheduler('tick');
    const check = detector.check();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await queue.upsertJobScheduler('tick', EVERY);
    await check;

    await vi.waitFor(async () => expect(await ready()).toBe(true));
  });

  it('stays ready when the last fleet remediation run removes its poll scheduler', async () => {
    const queue = await startWorker(getFleetRemediationDispatchQueue().name);
    closers.push(() => getFleetRemediationDispatchQueue().close());
    await queue.upsertJobScheduler('poll', EVERY);
    await detector.check();

    await queue.removeJobScheduler('poll');
    await detector.check();

    await vi.waitFor(async () => expect(await ready()).toBe(true));
  });
});
