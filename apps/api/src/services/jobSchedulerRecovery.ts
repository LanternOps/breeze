/**
 * Re-registers BullMQ job schedulers after Redis loses its data (#13592).
 *
 * Each worker's `init()` registers its recurring jobs once, with
 * `queue.add(name, data, { repeat })` or `queue.upsertJobScheduler(...)`, and
 * the schedulers live only in Redis. If Redis loses its data while the process
 * keeps running (volume recreated, FLUSHALL, failover to a replica older
 * than this process), every recurring job stops until the next restart, and
 * nothing reports it: workers reconnect and readiness stays green.
 *
 * Those calls are spread over 200+ call sites, so this records them at the
 * `Queue` prototype instead, but only while `recordSchedulersDuring` runs
 * (each worker `init()`). The scope closes when `init()` settles, so a
 * scheduler a route or a processor creates later, which another process may
 * remove, is never recorded and cannot come back. A later update to a recorded
 * scheduler replaces its record, and a successful removal, `obliterate` or
 * `close` drops it.
 *
 * A per-process sentinel key, written before the workers start, stands for
 * "Redis still holds what this process registered". A check every 30 s
 * refreshes its TTL; when the key is gone, Redis lost its data, and the
 * recorded registrations replay. Both calls are idempotent by key. A replay
 * that fails is retried alone on the next check.
 *
 * Not covered: a partial loss that keeps the sentinel (one queue's keys deleted
 * by hand). One-off delayed jobs and retries lost with the data stay lost.
 * A replay restarts a scheduler's `limit` count and fires `immediately` ones.
 * The deprecated `removeRepeatable(name, opts)` does not drop a record.
 * BullMQ requires `noeviction`; under an evicting policy a lost sentinel only
 * causes a harmless replay.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { getRedisConnection } from './redis';

type Replay = () => Promise<unknown>;
type Registration = { queue: Queue; key: string; replay: Replay };

const SENTINEL_TTL_SECONDS = 24 * 60 * 60;
const CHECK_INTERVAL_MS = 30_000;

const recording = new AsyncLocalStorage<{ open: boolean }>();
const registrations = new Map<Queue, Map<string, Replay>>();
const sentinelKey = `breeze:job-schedulers:sentinel:${randomUUID()}`;
let installed = false;
let redis: Redis | null = null;
let timer: NodeJS.Timeout | null = null;
let checking: Promise<void> | null = null;
let retries: Registration[] = [];

function record(queue: Queue, key: string, replay: Replay): void {
  const forQueue = registrations.get(queue) ?? new Map<string, Replay>();
  if (!recording.getStore()?.open && !forQueue.has(key)) return;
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
  // Removals wait for a replay in flight, so the replay cannot undo them.
  proto.removeJobScheduler = async function (this: Queue, id: string) {
    await checking;
    const removed = await removeJobScheduler.call(this, id);
    registrations.get(this)?.delete(id);
    return removed;
  };
  proto.removeRepeatableByKey = async function (this: Queue, key: string) {
    await checking;
    const removed = await removeRepeatableByKey.call(this, key);
    registrations.get(this)?.delete(key);
    return removed;
  };
  proto.obliterate = async function (this: Queue, ...args: Parameters<Queue['obliterate']>) {
    await obliterate.apply(this, args);
    registrations.delete(this);
  };
  proto.close = async function (this: Queue) {
    registrations.delete(this);
    return close.call(this);
  };
}

/**
 * Records the schedulers `fn` registers until it settles, so they come back
 * after a Redis data loss. Workers and timers `fn` starts keep the async
 * context but not the open scope.
 */
export function recordSchedulersDuring<T>(fn: () => Promise<T>): Promise<T> {
  const scope = { open: true };
  return recording.run(scope, async () => {
    try {
      return await fn();
    } finally {
      scope.open = false;
    }
  });
}

async function armSentinel(): Promise<void> {
  await redis?.set(sentinelKey, '1', 'EX', SENTINEL_TTL_SECONDS);
}

async function replayIfLost(): Promise<void> {
  if (!redis) return;
  const lost = (await redis.expire(sentinelKey, SENTINEL_TTL_SECONDS)) === 0;
  if (lost) await armSentinel();
  if (!redis) return; // Stopped meanwhile: queues may be closing.
  const due = lost
    ? [...registrations].flatMap(([queue, forQueue]) => [...forQueue].map(([key, replay]) => ({ queue, key, replay })))
    : retries.filter(({ queue, key, replay }) => registrations.get(queue)?.get(key) === replay);
  retries = [];
  if (due.length === 0) return;
  const results = await Promise.allSettled(due.map(({ replay }) => replay()));
  retries = due.filter((_, i) => results[i]?.status === 'rejected');
  console.warn(
    `[JobSchedulerRecovery] ${lost ? 'Redis lost its data; re-registered' : 'Retried and re-registered'} ${due.length - retries.length} of ${due.length} job schedulers`,
  );
  const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failure) console.error('[JobSchedulerRecovery] Re-registration failed; retrying on the next check:', failure.reason);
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
  // Not awaited: on the shared connection ioredis keeps call order, so the SET
  // reaches Redis before the schedulers registered next. A queue on another
  // connection may beat it, which costs at most one harmless replay.
  void armSentinel().catch((error) => console.error('[JobSchedulerRecovery] Could not write the sentinel:', error));
  timer ??= setInterval(() => void checkJobSchedulers(), CHECK_INTERVAL_MS).unref();
}

/**
 * Stops the checks; a check in flight skips its replay. Not awaited, so a hung
 * Redis cannot hold up shutdown. The sentinel is left to expire.
 */
export function stopJobSchedulerRecovery(): void {
  if (timer) clearInterval(timer);
  timer = null;
  redis = null;
}
