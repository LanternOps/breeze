/**
 * Run one event handler and wait for it for a bounded time.
 *
 * A handler that queues a job waits as long as Redis is away, and a handler can
 * hang for reasons of its own. Neither may hold up the publisher or the pass over
 * the owed deliveries. The WAIT ends; the handler itself goes on.
 */
import type Redis from 'ioredis';
import { isRedisAway, isRedisUnavailable, withinRedisWait } from './redisWait';
import type { BreezeEvent, EventHandler } from './eventBus';

/** The handler has not failed, but nobody waits for it any more. */
export class HandlerUnfinishedError extends Error {
  override readonly name = 'HandlerUnfinishedError';
  constructor(event: BreezeEvent, waitMs: number, readonly work: Promise<void>, readonly redisAway: boolean, cause: unknown) {
    super(redisAway ? `the handler of ${event.type} waits for Redis` : `the handler of ${event.type} did not finish within ${waitMs} ms`, { cause });
  }
}

export async function runEventHandler(redis: Redis, handler: EventHandler, event: BreezeEvent, waitMs: number): Promise<void> {
  const work = handler(event);
  let ended = false;
  const end = (): void => { ended = true; };
  work.then(end, end);
  try {
    await withinRedisWait(redis, `a handler of ${event.type}`, work, waitMs);
  } catch (error) {
    // The handler's own error, unless it is the wait that ended.
    if (ended || !isRedisUnavailable(error)) throw error;
    throw new HandlerUnfinishedError(event, waitMs, work, isRedisAway(redis), error);
  }
}

/** Tell how a handler ended that nobody waited for. Never rejects. */
export function whenHandlerEnds(
  error: unknown, event: Pick<BreezeEvent, 'id' | 'type' | 'orgId'>, subscriberId: string, onSuccess: () => Promise<void>,
): void {
  if (!(error instanceof HandlerUnfinishedError)) return;
  const log = (what: string) => (late: unknown): void => console.error(`[EventBus] ${what}`, JSON.stringify({
    errorId: 'EVENT_HANDLER_LATE', eventId: event.id, eventType: event.type, orgId: event.orgId, subscriberId,
    error: late instanceof Error ? late.message : String(late),
  }));
  void error.work.then(
    () => onSuccess().catch(log('a handler finished late, and that could not be noted; it runs again')),
    log('a handler nobody waited for failed'),
  );
}
