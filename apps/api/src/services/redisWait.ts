/**
 * Bounded waiting for Redis.
 *
 * The connection that publishes events and adds jobs is the BullMQ connection.
 * It keeps every command until Redis is back (`maxRetriesPerRequest: null`), and
 * its callers can hold a database transaction. These helpers end the WAIT after a
 * bounded time; they do not cancel a command that was already handed over.
 *
 * Redis counts as away when the connection has not been ready for
 * REDIS_WAIT_MS. The first caller waits that long. Once that time has passed, the
 * next ones do not wait at all.
 *
 * LEAF: type imports only.
 */
import type Redis from 'ioredis';

export const REDIS_WAIT_MS = 5_000;
const CHECK_MS = 100;

export class RedisUnavailableError extends Error {
  override readonly name = 'RedisUnavailableError';
  constructor(what: string, options?: { cause?: unknown }) {
    super(`Redis is not available: ${what}`, options);
  }
}

export function isRedisUnavailable(error: unknown): error is RedisUnavailableError {
  return error instanceof RedisUnavailableError;
}

type Connection = Pick<Redis, 'status' | 'once'>;

// A connection without a status is a test double; treat it as ready.
const isReady = (connection: Connection): boolean => connection.status === undefined || connection.status === 'ready';

/** When each connection was first seen not ready. */
const awaySince = new WeakMap<Connection, number>();

/** True when the connection has not been ready for REDIS_WAIT_MS. */
export function isRedisAway(connection: Connection): boolean {
  if (isReady(connection)) {
    awaySince.delete(connection);
    return false;
  }
  const since = awaySince.get(connection);
  if (since === undefined) {
    awaySince.set(connection, Date.now());
    // Nobody may look while it is back, so the next absence must start anew.
    connection.once('ready', () => awaySince.delete(connection));
    return false;
  }
  return Date.now() - since >= REDIS_WAIT_MS;
}

/** Resolves once the connection is ready; rejects when Redis stays away. Nothing is sent before. */
export async function waitForRedis(connection: Connection, what: string): Promise<void> {
  while (!isReady(connection)) {
    if (isRedisAway(connection)) throw new RedisUnavailableError(what);
    await new Promise((resolve) => setTimeout(resolve, CHECK_MS));
  }
}

/**
 * Waits for `work`, but not longer than Redis stays away and never longer than
 * `maxMs`. `work` itself goes on: a command that was queued is still sent when
 * the connection returns, so it must be safe to repeat.
 */
export async function withinRedisWait<T>(
  connection: Connection,
  what: string,
  work: Promise<T>,
  maxMs: number = REDIS_WAIT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setInterval> | undefined;
  const startedAt = Date.now();
  const giveUp = new Promise<never>((_resolve, reject) => {
    timer = setInterval(() => {
      if (isRedisAway(connection)) reject(new RedisUnavailableError(what));
      else if (Date.now() - startedAt >= maxMs) reject(new RedisUnavailableError(`${what} did not finish within ${maxMs} ms`));
    }, CHECK_MS);
  });
  try {
    return await Promise.race([work, giveUp]);
  } finally {
    clearInterval(timer);
    // Whoever gave up does not see a later failure; it must not go unhandled.
    work.catch(() => undefined);
  }
}
