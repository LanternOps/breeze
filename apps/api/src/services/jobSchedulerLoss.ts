/**
 * Detects that Redis lost this process's BullMQ job schedulers, and restores them (#13592).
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
 * On a loss, the schedulers registered through `registerScheduler` are written
 * back, and the loss reaches Sentry as a warning: a flush also drops queued and
 * delayed jobs. A runtime scheduler (fleet remediation poll) cannot be replayed,
 * so one that is gone is named in that warning without failing readiness. If any
 * other scheduler seen before the loss is still missing, because it was
 * registered another way, the loss is logged once and fails readiness until the
 * process restarts, which registers everything again. A Redis error while
 * restoring is retried once on the next check. A process that has seen no
 * schedulers logs a lost sentinel and stays ready.
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Redis } from 'ioredis';
import { breezeRole } from '../config/env';
import { replaySchedulers } from '../jobs/registerScheduler';
import { getRedisConnection } from './redis';
import { captureException, captureMessage } from './sentry';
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

/** The replay ran, and some scheduler is still gone: retrying cannot help. */
class NotRestored extends Error {}

export function createJobSchedulerLossDetector(options: {
  redis: Redis;
  registry: WorkerReadinessRegistry;
  confirmDelayMs?: number;
}) {
  const { redis, registry, confirmDelayMs = CONFIRM_DELAY_MS } = options;
  const sentinelKey = `breeze:job-schedulers:sentinel:${randomUUID()}`;
  /** Scheduler keys by queue, as last read while Redis still had them. */
  const known = new Map<string, string[]>();
  let armed = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let checking: Promise<void> | null = null;
  /** A loss whose restore hit an error, retried once on the next check. */
  let retrying: string | null = null;

  const arm = async (): Promise<void> => {
    await redis.set(sentinelKey, '1', 'EX', SENTINEL_TTL_SECONDS);
    armed = true;
  };

  const readSchedulers = async (): Promise<Map<string, string[]>> => {
    const current = new Map<string, string[]>();
    for (const worker of registry.attachedWorkers()) {
      current.set(worker.name, await redis.zrange(worker.toKey('repeat'), 0, -1));
    }
    return current;
  };

  const emptied = (current: Map<string, string[]>): string[] =>
    [...current].filter(([queue, keys]) =>
      keys.length === 0 && known.get(queue)?.length && !RUNTIME_SCHEDULER_QUEUES.has(queue),
    ).map(([queue]) => queue);

  const findLoss = async (): Promise<string | null> => {
    // Read before the sentinel: if that is still there, this read was complete.
    const current = await readSchedulers();
    // A sentinel that was never written proves nothing by being absent.
    if (!armed) await arm();
    else if (!(await redis.expire(sentinelKey, SENTINEL_TTL_SECONDS))) {
      if ([...known.values()].some((keys) => keys.length > 0)) return 'Redis lost its data';
      console.error(`[jobSchedulerLoss] Redis lost its data; ${breezeRole()} process ${process.pid} registered no schedulers and stays ready`);
      await arm();
      return null;
    }
    const suspects = emptied(current);
    for (const [queue, keys] of current) if (!suspects.includes(queue)) known.set(queue, keys);
    if (suspects.length === 0) return null;
    await new Promise((resolve) => setTimeout(resolve, confirmDelayMs).unref());
    if (stopped) return null;
    const lost = emptied(await readSchedulers()).filter((queue) => suspects.includes(queue));
    return lost.length > 0 ? `Redis lost the schedulers of ${lost.join(', ')}` : null;
  };

  /** Throws unless every non-runtime scheduler known before the loss is back; returns the runtime ones that are not. */
  const recover = async (): Promise<{ replayed: number; runtimeLost: string[] }> => {
    await arm();
    const replayed = await replaySchedulers();
    const current = await readSchedulers();
    const gone = [...known].flatMap(([queue, keys]) =>
      keys.filter((key) => !current.get(queue)?.includes(key)).map((key) => ({ queue, key })));
    const missing = [...new Set(gone.filter(({ queue }) => !RUNTIME_SCHEDULER_QUEUES.has(queue)).map(({ queue }) => queue))];
    if (missing.length > 0) throw new NotRestored(`not restored: ${missing.join(', ')}`);
    for (const [queue, keys] of current) known.set(queue, keys);
    return { replayed, runtimeLost: gone.map(({ queue, key }) => `${queue}:${key}`) };
  };

  const stop = (): void => {
    stopped = true;
    clearInterval(timer);
  };

  const check = async (): Promise<void> => {
    const loss = retrying ?? (await findLoss());
    if (!loss || stopped) return;
    let cause: unknown;
    try {
      const { replayed, runtimeLost } = await recover();
      retrying = null;
      const lostPolls = runtimeLost.length > 0 ? `; not restored, runtime: ${runtimeLost.join(', ')}` : '';
      const message = `[jobSchedulerLoss] ${loss}; registered ${replayed} again${lostPolls}`;
      console.warn(message);
      captureMessage(message, { eventCode: 'job_schedulers_restored', fingerprint: ['jobSchedulerLoss', 'restored'] });
      return;
    } catch (error) {
      cause = error;
    }
    if (stopped) return;
    if (!retrying && !(cause instanceof NotRestored)) {
      retrying = loss;
      console.error(`[jobSchedulerLoss] ${loss}; restoring failed, retrying on the next check:`, cause);
      return;
    }
    stop();
    const error = new JobSchedulersLost(
      `${loss}; recurring jobs have stopped (${cause instanceof Error ? cause.message : cause}). Restart ${breezeRole()} process ${process.pid} on ${hostname()} to register them again`,
      { cause },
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
