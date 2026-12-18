/**
 * Detects that Redis lost this process's BullMQ job schedulers (#13592).
 *
 * Each worker's `init()` registers its recurring jobs once, and they live only
 * in Redis. If Redis loses them while the process keeps running (volume
 * recreated, FLUSHALL, failover to a stale replica), every recurring job stops
 * until a restart, while the workers reconnect and look healthy.
 *
 * Two signals, read every 30 s:
 * - a per-process sentinel key, written before any `init()`, is gone: Redis
 *   lost everything, even if another process has registered schedulers since;
 * - a queue this process consumes had schedulers and now has none: a partial
 *   loss that kept the sentinel. Losing only some of a queue's schedulers is
 *   not detected.
 *
 * A loss is logged once and fails readiness until the process restarts, which
 * registers everything again. Nothing is re-registered here. A process that
 * has seen no schedulers logs a lost sentinel and stays ready.
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Redis } from 'ioredis';
import { breezeRole } from '../config/env';
import { getRedisConnection } from './redis';
import { captureException } from './sentry';
import { workerReadinessRegistry, type WorkerReadinessRegistry } from './workerReadinessRegistry';

const SENTINEL_TTL_SECONDS = 24 * 60 * 60;
const CHECK_INTERVAL_MS = 30_000;
/** Another process booting removes a queue's schedulers just before adding them back. */
const CONFIRM_DELAY_MS = 5_000;
/** Queues whose schedulers come and go at runtime, so an empty one is normal. */
const RUNTIME_SCHEDULER_QUEUES = new Set(['fleet-remediation-dispatch']);

class JobSchedulersLost extends Error {
  override name = 'JobSchedulersLost';
}

export function createJobSchedulerLossDetector(options: {
  redis: Redis;
  registry: WorkerReadinessRegistry;
  confirmDelayMs?: number;
}) {
  const { redis, registry, confirmDelayMs = CONFIRM_DELAY_MS } = options;
  const sentinelKey = `breeze:job-schedulers:sentinel:${randomUUID()}`;
  /** Queue name by the Redis key of its schedulers, once seen with any. */
  const seen = new Map<string, string>();
  let armed = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let checking: Promise<void> | null = null;

  const arm = async (): Promise<void> => {
    await redis.set(sentinelKey, '1', 'EX', SENTINEL_TTL_SECONDS);
    armed = true;
  };

  const emptyQueues = async (): Promise<string[]> => {
    const empty: string[] = [];
    for (const worker of registry.attachedWorkers()) {
      if (RUNTIME_SCHEDULER_QUEUES.has(worker.name)) continue;
      const key = worker.toKey('repeat');
      if (await redis.exists(key)) seen.set(key, worker.name);
      else if (seen.has(key)) empty.push(worker.name);
    }
    return empty;
  };

  const findLoss = async (): Promise<string | null> => {
    // A sentinel that was never written proves nothing by being absent.
    if (!armed) await arm();
    else if (!(await redis.expire(sentinelKey, SENTINEL_TTL_SECONDS))) {
      if (seen.size > 0) return 'Redis lost its data';
      console.error(`[jobSchedulerLoss] Redis lost its data; ${breezeRole()} process ${process.pid} registered no schedulers and stays ready`);
      await arm();
      return null;
    }
    const suspects = await emptyQueues();
    if (suspects.length === 0) return null;
    await new Promise((resolve) => setTimeout(resolve, confirmDelayMs).unref());
    if (stopped) return null;
    const lost = (await emptyQueues()).filter((queue) => suspects.includes(queue));
    return lost.length > 0 ? `Redis lost the schedulers of ${lost.join(', ')}` : null;
  };

  const stop = (): void => {
    stopped = true;
    clearInterval(timer);
  };

  const check = async (): Promise<void> => {
    const loss = await findLoss();
    if (!loss || stopped) return;
    stop();
    const error = new JobSchedulersLost(
      `${loss}; recurring jobs have stopped. Restart ${breezeRole()} process ${process.pid} on ${hostname()} to register them again`,
    );
    console.error('[CRITICAL] [jobSchedulerLoss]', error.message);
    captureException(error);
    // A terminal failure in the registry: only a new process clears it.
    registry.expect('jobSchedulers', true);
    registry.recordInitializationFailure('jobSchedulers', error);
  };

  return {
    arm,
    stop,
    /** Runs one check at a time. A Redis error is not a loss; the next check decides. */
    check(): Promise<void> {
      if (stopped) return Promise.resolve();
      checking ??= check()
        .catch((error) => console.error('[jobSchedulerLoss] Check failed:', error))
        .finally(() => {
          checking = null;
        });
      return checking;
    },
    /** Checks now and every 30 s. Call after the worker inits have settled. */
    start(): void {
      timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS).unref();
      void this.check();
    },
  };
}

export type JobSchedulerLossDetector = ReturnType<typeof createJobSchedulerLossDetector>;

/**
 * Creates this process's detector and writes its sentinel. Not awaited: ioredis
 * keeps call order on the shared connection, so the SET still reaches Redis
 * before the schedulers registered next, and a slow Redis never gates boot.
 */
export function armJobSchedulerLossDetector(): JobSchedulerLossDetector {
  const detector = createJobSchedulerLossDetector({
    redis: getRedisConnection(),
    registry: workerReadinessRegistry,
  });
  detector.arm().catch((error) => console.error('[jobSchedulerLoss] Could not write the sentinel:', error));
  return detector;
}
