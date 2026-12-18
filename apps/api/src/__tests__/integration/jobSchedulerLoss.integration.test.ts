/**
 * #13592: a process whose job schedulers vanish from Redis stops reporting
 * ready. Real Redis, because the bug is Redis state disappearing under a live
 * process; a mocked queue cannot lose it.
 */
import './setup';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { getFleetRemediationDispatchQueue } from '../../jobs/fleetRemediationDispatch';
import { createJobSchedulerLossDetector, type JobSchedulerLossDetector } from '../../services/jobSchedulerLoss';
import { createReadinessEvaluator } from '../../services/readiness';
import { REDIS_CLIENT_BASE_OPTIONS } from '../../services/redis';
import { createWorkerReadinessRegistry, type WorkerReadinessRegistry } from '../../services/workerReadinessRegistry';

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
    await detector.check();
    await vi.waitFor(async () => expect(await ready()).toBe(true));

    await redis.flushdb();
    // Another process restarting first must not hide this process's loss.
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
