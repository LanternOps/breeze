/**
 * Whether a process may end itself because a recurring job cannot be registered
 * again (`jobSchedulerLoss.ts`). Docker, or another supervisor, starts it again.
 *
 * Only when that can help. A new connection first tries what registering needs:
 * if Redis refuses that too (full, read-only, no permission), a new process would
 * fail the same way, and would not even know its schedules, while this one has
 * them all recorded and registers them as soon as Redis takes them.
 *
 * The count lives in Redis, because it must outlast the process: the first
 * restart is allowed at once, the second 30 minutes after it, the third 2 hours
 * after that, and then none until a day has passed. The host name keeps the count
 * per container, and a container that a person recreates starts a new one. Only
 * one process on this Redis ends itself in 10 minutes.
 *
 * Every refusal and every error means no restart.
 */
import { hostname } from 'node:os';
import type { Redis } from 'ioredis';

const MINUTE_MS = 60_000;
const WAIT_BEFORE_RESTART_MS = [0, 30 * MINUTE_MS, 120 * MINUTE_MS];
const COUNT_TTL_SECONDS = 24 * 60 * 60;
const TURN_KEY = 'breeze:job-schedulers:restart-turn';
const TURN_TTL_SECONDS = 10 * 60;

export const scheduleRestartKey = (host: string): string => `breeze:job-schedulers:restarts:${host}`;

export type RestartAnswer =
  | 'allowed'
  | 'the last one was too recent'
  | 'it already did three times in a day'
  | 'another process just did'
  | 'Redis would refuse a new process too';

/** A script that writes, over a new connection, as BullMQ does to register a schedule. */
async function redisTakesSchedules(redis: Redis, host: string): Promise<boolean> {
  const connection = redis.duplicate({ maxRetriesPerRequest: 1, retryStrategy: () => null, connectTimeout: 5_000, commandTimeout: 5_000 });
  connection.on('error', () => undefined); // The command below rejects as well.
  try {
    const script = "redis.call('ZADD', KEYS[1], 1, 'x') return redis.call('DEL', KEYS[1])";
    return (await connection.eval(script, 1, `breeze:job-schedulers:restart-probe:${host}`)) === 1;
  } finally {
    connection.disconnect();
  }
}

export async function claimScheduleRestart(redis: Redis, now = Date.now(), host = hostname()): Promise<RestartAnswer> {
  try {
    const key = scheduleRestartKey(host);
    const [count, lastAt] = (await redis.hmget(key, 'count', 'lastAt')).map(Number) as [number, number];
    const wait = WAIT_BEFORE_RESTART_MS[count];
    if (wait === undefined) return 'it already did three times in a day';
    if (now - lastAt < wait) return 'the last one was too recent';
    if (!(await redisTakesSchedules(redis, host))) return 'Redis would refuse a new process too';
    if (!(await redis.set(TURN_KEY, host, 'EX', TURN_TTL_SECONDS, 'NX'))) return 'another process just did';
    await redis.hset(key, { count: count + 1, lastAt: now });
    await redis.expire(key, COUNT_TTL_SECONDS);
    return 'allowed';
  } catch {
    return 'Redis would refuse a new process too';
  }
}
