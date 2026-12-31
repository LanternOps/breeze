/**
 * Links made by the version before `mail_links`, which kept them in Redis only.
 *
 * They still work: every reader looks in `mail_links` first and then at the old
 * Redis key. Nothing writes those keys any more. They expire by themselves:
 *   password reset, sign-up, portal password reset   1 hour
 *   portal access request                            30 minutes
 *   staff and portal invitations                     7 days
 * so seven days after a server first ran this version none is left on it.
 *
 * REMOVE FROM 2027-04-01: the Redis readers (search for `redisLinks`), the
 * one-time sealing step (services/cachedInviteSealing*.ts) and the two old job
 * kinds in jobs/authEmailWorker.ts. A server that skips every version until then
 * loses at most the invitations of its last seven days; staff send them again.
 */
import { getRedis } from '../redis';

/**
 * Whether the previous version wrote a link for the same person at or after
 * `since`. It does so beside this version during a deploy, and after a rollback,
 * and does not know the links in `mail_links`. `indexKey` names a person's newest
 * link and is removed when a link is stored in `mail_links`, so in practice one
 * that is there was written later; its age decides for one that Redis kept because
 * it was away then. The two clocks may differ and Redis counts whole seconds: a
 * second in doubt counts as newer.
 */
export async function replacedInRedis(
  redis: { ttl: (key: string) => Promise<number> },
  indexKey: string,
  lifetimeSeconds: number,
  since: Date,
): Promise<boolean> {
  const secondsLeft = await redis.ttl(indexKey);
  if (secondsLeft < 0) return false;
  const writtenAt = Date.now() - (lifetimeSeconds - secondsLeft) * 1000;
  return writtenAt + 1000 >= since.getTime();
}

type Remover = { del: (...keys: string[]) => Promise<unknown> };

/**
 * Remove old links when a new one replaces them. Best effort: while Redis is away
 * they cannot be used, and when it comes back with them the readers find the newer
 * link in `mail_links` and refuse them (`replacedSince`).
 */
export async function dropRedisLinks(find: (redis: NonNullable<ReturnType<typeof getRedis>>) => Promise<string[]>): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    const keys = await find(redis);
    if (keys.length > 0) await (redis as Remover).del(...keys);
  } catch (err) {
    console.warn('[mail-links] could not end a link of the previous version:', err instanceof Error ? err.name : 'unknown');
  }
}
