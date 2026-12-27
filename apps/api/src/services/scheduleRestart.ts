/**
 * Whether a process may end itself because a recurring job cannot be registered
 * again (`jobSchedulerLoss.ts`). Docker, or another supervisor, starts it again.
 *
 * The count lives in Redis, because it must outlast the process: the first
 * restart is allowed at once, the second 30 minutes after it, the third 2 hours
 * after that, and then none until a day has passed. The host name keeps the count
 * per container, and a container that a person recreates starts a new one. Only
 * one process on this Redis ends itself in 10 minutes.
 *
 * Every refusal and every error means no restart: a Redis that is away, full or
 * read-only would leave the next process in the same place.
 */
import { hostname } from 'node:os';
import type { Redis } from 'ioredis';

const MINUTE_MS = 60_000;
const WAIT_BEFORE_RESTART_MS = [0, 30 * MINUTE_MS, 120 * MINUTE_MS];
const COUNT_TTL_SECONDS = 24 * 60 * 60;
const TURN_KEY = 'breeze:job-schedulers:restart-turn';
const TURN_TTL_SECONDS = 10 * 60;

export const scheduleRestartKey = (host: string): string => `breeze:job-schedulers:restarts:${host}`;

export async function claimScheduleRestart(redis: Redis, now = Date.now(), host = hostname()): Promise<boolean> {
  try {
    const key = scheduleRestartKey(host);
    const [count, lastAt] = (await redis.hmget(key, 'count', 'lastAt')).map(Number) as [number, number];
    const wait = WAIT_BEFORE_RESTART_MS[count];
    if (wait === undefined || now - lastAt < wait) return false;
    if (!(await redis.set(TURN_KEY, host, 'EX', TURN_TTL_SECONDS, 'NX'))) return false;
    await redis.hset(key, { count: count + 1, lastAt: now });
    await redis.expire(key, COUNT_TTL_SECONDS);
    return true;
  } catch (error) {
    console.error('[scheduleRestart] Redis does not take the restart count, so this process stays:', error);
    return false;
  }
}
