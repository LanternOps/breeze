/**
 * Re-registers BullMQ job schedulers after Redis loses its data (#13592).
 *
 * Each worker's `init()` registers its recurring jobs once, with
 * `queue.add(name, data, { repeat })` or `queue.upsertJobScheduler(...)`, and
 * the schedulers live only in Redis. If Redis loses its data while the process
 * keeps running (volume recreated, FLUSHALL, failover to a replica that had
 * not caught up), every recurring job stops until the next restart, and
 * nothing reports it: workers reconnect and readiness stays green.
 *
 * Those calls are spread over 200+ call sites, so this records them at the
 * `Queue` prototype instead. Every successful registration is kept per queue
 * and scheduler key; removing the scheduler, obliterating or closing the queue
 * drops it. A per-process sentinel key, written before the workers start,
 * stands for "Redis still holds what this process registered". A check every
 * 30 s refreshes its TTL; when the key is gone, Redis lost its data, and the
 * recorded registrations are replayed. Both calls are idempotent by key.
 *
 * Not covered: a partial loss that keeps the sentinel (a single queue's keys
 * deleted by hand). One-off delayed jobs and retries lost with the data are
 * not recorded and stay lost.
 */
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { getRedisConnection } from './redis';

type Replay = () => Promise<unknown>;

const SENTINEL_TTL_SECONDS = 24 * 60 * 60;
const CHECK_INTERVAL_MS = 30_000;

const registrations = new Map<Queue, Map<string, Replay>>();
const sentinelKey = `breeze:job-schedulers:sentinel:${randomUUID()}`;
let installed = false;
let redis: Redis | null = null;
let timer: NodeJS.Timeout | null = null;
let checking: Promise<void> | null = null;

function record(queue: Queue, key: string, replay: Replay): void {
  const forQueue = registrations.get(queue) ?? new Map<string, Replay>();
  registrations.set(queue, forQueue.set(key, replay));
}

function installRecorder(): void {
  if (installed) return;
  installed = true;
  const proto = Queue.prototype;
  const { add, upsertJobScheduler, removeJobScheduler, removeRepeatableByKey, obliterate, close } = proto;

  proto.add = async function (this: Queue, ...args: Parameters<Queue['add']>) {
    const job = await add.apply(this, args);
    const [name, , opts] = args;
    if (opts?.repeat && job) {
      record(this, job.repeatJobKey ?? `${name}:${JSON.stringify(opts.repeat)}`, () => add.apply(this, args));
    }
    return job;
  };
  proto.upsertJobScheduler = async function (this: Queue, ...args: Parameters<Queue['upsertJobScheduler']>) {
    const job = await upsertJobScheduler.apply(this, args);
    record(this, args[0], () => upsertJobScheduler.apply(this, args));
    return job;
  };
  proto.removeJobScheduler = async function (this: Queue, id: string) {
    registrations.get(this)?.delete(id);
    return removeJobScheduler.call(this, id);
  };
  proto.removeRepeatableByKey = async function (this: Queue, key: string) {
    registrations.get(this)?.delete(key);
    return removeRepeatableByKey.call(this, key);
  };
  proto.obliterate = async function (this: Queue, ...args: Parameters<Queue['obliterate']>) {
    registrations.delete(this);
    return obliterate.apply(this, args);
  };
  proto.close = async function (this: Queue) {
    registrations.delete(this);
    return close.call(this);
  };
}

async function armSentinel(): Promise<void> {
  await redis?.set(sentinelKey, '1', 'EX', SENTINEL_TTL_SECONDS);
}

async function replayIfLost(): Promise<void> {
  if (!redis || registrations.size === 0) return;
  if ((await redis.expire(sentinelKey, SENTINEL_TTL_SECONDS)) === 1) return;
  const replays = [...registrations.values()].flatMap((forQueue) => [...forQueue.values()]);
  const results = await Promise.allSettled(replays.map((replay) => replay()));
  const failed = results.filter((r) => r.status === 'rejected');
  console.warn(
    `[JobSchedulerRecovery] Redis lost its data; re-registered ${replays.length - failed.length} of ${replays.length} job schedulers`,
  );
  if (failed.length > 0) {
    // Leave the sentinel unset so the next check retries; every call is idempotent.
    console.error('[JobSchedulerRecovery] Re-registration failed:', (failed[0] as PromiseRejectedResult).reason);
    return;
  }
  await armSentinel();
}

/** Re-registers the recorded schedulers if Redis lost its data. Runs one check at a time. */
export function checkJobSchedulers(): Promise<void> {
  checking ??= replayIfLost()
    .catch((error) => console.error('[JobSchedulerRecovery] Check failed:', error))
    .finally(() => {
      checking = null;
    });
  return checking;
}

/**
 * Starts recording scheduler registrations and checking for data loss. Call it
 * before any worker `init()` runs, so the sentinel predates every scheduler.
 */
export function startJobSchedulerRecovery(connection: Redis = getRedisConnection()): void {
  installRecorder();
  redis = connection;
  // Not awaited: ioredis sends commands in call order, so the SET still reaches
  // Redis before any scheduler the workers register next.
  void armSentinel().catch((error) => console.error('[JobSchedulerRecovery] Could not write the sentinel:', error));
  timer ??= setInterval(() => void checkJobSchedulers(), CHECK_INTERVAL_MS).unref();
}

/** Stops the checks. The sentinel is left to expire: Redis may already be closing. */
export function stopJobSchedulerRecovery(): void {
  if (timer) clearInterval(timer);
  timer = null;
  redis = null;
}
