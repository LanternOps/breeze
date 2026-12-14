/**
 * #13889 — the sliding-window `rateLimiter` exactly as it was on main before
 * W06 (commit 8b5b47473a), kept as the oracle for
 * rateLimiterEquivalence.integration.test.ts. Only the #1105 tripwire call is
 * left out (it observes the DB context and decides nothing). Do not "fix"
 * this file: its value is that it is the old behaviour, byte for byte.
 */
import type { Redis } from 'ioredis';
import type { RateLimiterOptions, RateLimitResult } from '../../services/rate-limit';

function failClosed(windowSeconds: number): RateLimitResult {
  return {
    allowed: false,
    remaining: 0,
    resetAt: new Date(Date.now() + windowSeconds * 1000)
  };
}

export async function rateLimiterMainReference(
  redis: Redis | null,
  key: string,
  limit: number,
  windowSeconds: number,
  cost = 1,
  options: RateLimiterOptions = {}
): Promise<RateLimitResult> {
  if (!redis) {
    console.error('[rate-limit] Redis unavailable, failing closed for key:', key);
    options.onStoreUnavailable?.(new Error('Rate limit Redis client unavailable'));
    return failClosed(windowSeconds);
  }

  const now = Date.now();
  const windowStart = now - windowSeconds * 1000;
  const safeCost = Number.isFinite(cost) ? Math.max(1, Math.floor(cost)) : 1;
  const zaddArgs: Array<string | number> = [];
  for (let i = 0; i < safeCost; i += 1) {
    zaddArgs.push(now, `${now}-${i}-${Math.random().toString(36).slice(2, 10)}`);
  }

  try {
    const results = await redis
      .multi()
      .zremrangebyscore(key, '-inf', windowStart)
      .zadd(key, ...zaddArgs)
      .zcard(key)
      .zrange(key, 0, 0, 'WITHSCORES')
      .expire(key, windowSeconds)
      .exec();

    if (!results) {
      throw new Error('Rate limit transaction returned no result');
    }
    if (options.onStoreUnavailable) {
      const commandError = results.find(([error]) => error)?.[0];
      if (commandError) throw commandError;
    }

    const countResult = results[2]?.[1];
    const count = typeof countResult === 'number' ? countResult : Number(countResult ?? 0);
    const oldestResult = results[3]?.[1];
    const oldestScore = Array.isArray(oldestResult) && oldestResult.length >= 2
      ? Number(oldestResult[1])
      : now;
    const resetAt = new Date(oldestScore + windowSeconds * 1000);
    const allowed = count <= limit;

    let refunded = false;
    if (!allowed && options.refundOnReject) {
      const members = zaddArgs.filter((_, i) => i % 2 === 1) as string[];
      try {
        await redis.zrem(key, ...members);
        refunded = true;
      } catch (err) {
        console.error('[rate-limit] refund failed for key:', key, err);
      }
    }

    const effectiveCount = refunded ? Math.max(0, count - safeCost) : count;

    return {
      allowed,
      remaining: Math.max(0, limit - effectiveCount),
      resetAt,
      ...(refunded ? {} : { entries: zaddArgs.filter((_, i) => i % 2 === 1) as string[] }),
    };
  } catch (err) {
    console.error('[rate-limit] Redis error for key:', key, err);
    options.onStoreUnavailable?.(err);
    return failClosed(windowSeconds);
  }
}
