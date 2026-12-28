import { getRedis } from '../redis';
import { warnRedisStoreError } from '../redisStoreWarning';
import { sharedStateUsesRedis } from '../sharedStateBackend';

/**
 * Customer-portal state backend + rate limiter.
 *
 * Lives in the SERVICES layer on purpose. `services/portal/reportsSelfService`
 * rate-limits report generation, and a service importing
 * `routes/portal/helpers` for it dragged `routes/auth/helpers` → the services
 * barrel → the command-queue graph → the discovery worker into every module
 * graph that touches portal flags (#4562 W10 broke `orgPortalSettings.test.ts`
 * that way). Routes keep importing these names from `routes/portal/helpers` /
 * `routes/portal/schemas`, which re-export them.
 */

/**
 * Sessions, tokens and rate-limit buckets live in Redis in production and
 * whenever Redis is configured, so every API process sees them. Outside
 * production PORTAL_STATE_BACKEND overrides that: `redis` forces it, `memory`
 * keeps the state in this process.
 */
export const PORTAL_USE_REDIS =
  process.env.NODE_ENV === 'production'
  || process.env.PORTAL_STATE_BACKEND === 'redis'
  || (process.env.PORTAL_STATE_BACKEND !== 'memory' && sharedStateUsesRedis());

export const PORTAL_RATE_BUCKET_CAP = 50000;
export const RATE_LIMIT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export const PORTAL_RATE_LIMIT_REDIS_KEYS = {
  attempts: (key: string) => `portal:rl:attempts:${key}`,
  block: (key: string) => `portal:rl:block:${key}`,
};

/**
 * Account-scoped rate-limit key for a pre-auth portal identifier lookup
 * (login, forgot-password). Keyed on the normalized email ALONE. At the point
 * this key is built, any caller-supplied `orgId` is still unvalidated — no DB
 * lookup has run — so folding it into the key let a fresh, syntactically
 * valid `orgId` on every request always miss the bucket, defeating the
 * account-scoped brake while the sibling IP-keyed bucket stayed unaffected.
 * Both callers of this helper must use it identically.
 */
export function portalAccountRateLimitKey(prefix: 'login' | 'forgot', normalizedEmail: string): string {
  return `portal:${prefix}:account:${normalizedEmail}`;
}

/**
 * Rate-limit key for one address asked about from one source (login,
 * forgot-password). This is the bucket every request counts against, so a
 * caller repeating requests for someone else's address is refused without
 * refusing the owner of the address, who arrives from another source.
 *
 * Like `portalAccountRateLimitKey`, no `orgId` ever shapes it. The source key
 * (`rateLimitIpKey`) never contains `|`, so the separator keeps two different
 * (source, address) pairs from producing the same key.
 */
export function portalAccountSourceRateLimitKey(
  prefix: 'login' | 'forgot',
  normalizedEmail: string,
  sourceKey: string,
): string {
  return `portal:${prefix}:account-source:${sourceKey}|${normalizedEmail}`;
}

export const portalRateLimitBuckets = new Map<string, {
  count: number;
  resetAtMs: number;
  blockedUntilMs: number;
  lastSeenAtMs: number;
}>();

let lastRateLimitSweepAtMs = 0;

// ============================================
// Map cap / sweep helpers
// ============================================

export function capMapByOldest<T>(
  map: Map<string, T>,
  cap: number,
  getAgeMs: (value: T) => number
) {
  if (map.size <= cap) {
    return;
  }

  const overflow = map.size - cap;
  const entries = Array.from(map.entries())
    .sort(([, left], [, right]) => getAgeMs(left) - getAgeMs(right));

  for (let i = 0; i < overflow; i++) {
    const key = entries[i]?.[0];
    if (key) {
      map.delete(key);
    }
  }
}

function sweepRateLimitBuckets(nowMs: number = Date.now()) {
  if (nowMs - lastRateLimitSweepAtMs < RATE_LIMIT_SWEEP_INTERVAL_MS) {
    return;
  }

  lastRateLimitSweepAtMs = nowMs;

  for (const [key, bucket] of portalRateLimitBuckets.entries()) {
    const stale = bucket.resetAtMs <= nowMs && bucket.blockedUntilMs <= nowMs;
    const idleTooLong = nowMs - bucket.lastSeenAtMs > RATE_LIMIT_SWEEP_INTERVAL_MS * 6;
    if (stale || idleTooLong) {
      portalRateLimitBuckets.delete(key);
    }
  }

  capMapByOldest(portalRateLimitBuckets, PORTAL_RATE_BUCKET_CAP, (bucket) => bucket.lastSeenAtMs);
}

// ============================================
// Rate limiting
// ============================================

export async function checkRateLimit(
  key: string,
  config: { windowMs: number; maxAttempts: number; blockMs: number },
  nowMs: number = Date.now()
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  if (PORTAL_USE_REDIS) {
    const redis = getRedis();
    if (redis) {
      try {
        const blockKey = PORTAL_RATE_LIMIT_REDIS_KEYS.block(key);
        const blockTtl = await redis.ttl(blockKey);
        if (blockTtl > 0) {
          return { allowed: false, retryAfterSeconds: blockTtl };
        }

        const attemptsKey = PORTAL_RATE_LIMIT_REDIS_KEYS.attempts(key);
        const windowSeconds = Math.ceil(config.windowMs / 1000);
        // NX preserves the first attempt's deadline and sets one on persistent counters.
        const result = await redis.multi([
          ['incr', attemptsKey],
          ['expire', attemptsKey, windowSeconds, 'NX'],
        ]).exec();
        const failure = result?.find(([error]) => error);
        if (failure) throw failure[0];
        const count = result?.[0]?.[1];
        if (result?.length !== 2 || typeof count !== 'number') throw new Error('Unexpected Redis transaction result');

        if (count > config.maxAttempts) {
          const blockSeconds = Math.ceil(config.blockMs / 1000);
          await redis.setex(blockKey, blockSeconds, '1');
          return { allowed: false, retryAfterSeconds: blockSeconds };
        }

        return { allowed: true, retryAfterSeconds: 0 };
      } catch (error) {
        warnRedisStoreError('[portal] Rate limit store failed', error);
      }
    }
    return { allowed: false, retryAfterSeconds: 60 };
  }

  sweepRateLimitBuckets(nowMs);

  let bucket = portalRateLimitBuckets.get(key);
  if (!bucket || bucket.resetAtMs <= nowMs) {
    bucket = {
      count: 0,
      resetAtMs: nowMs + config.windowMs,
      blockedUntilMs: 0,
      lastSeenAtMs: nowMs
    };
  }

  if (bucket.blockedUntilMs > nowMs) {
    bucket.lastSeenAtMs = nowMs;
    portalRateLimitBuckets.set(key, bucket);
    capMapByOldest(portalRateLimitBuckets, PORTAL_RATE_BUCKET_CAP, (entry) => entry.lastSeenAtMs);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((bucket.blockedUntilMs - nowMs) / 1000))
    };
  }

  bucket.count += 1;
  bucket.lastSeenAtMs = nowMs;

  if (bucket.count > config.maxAttempts) {
    bucket.blockedUntilMs = nowMs + config.blockMs;
    portalRateLimitBuckets.set(key, bucket);
    capMapByOldest(portalRateLimitBuckets, PORTAL_RATE_BUCKET_CAP, (entry) => entry.lastSeenAtMs);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil(config.blockMs / 1000))
    };
  }

  portalRateLimitBuckets.set(key, bucket);
  capMapByOldest(portalRateLimitBuckets, PORTAL_RATE_BUCKET_CAP, (entry) => entry.lastSeenAtMs);
  return { allowed: true, retryAfterSeconds: 0 };
}

// Give back one attempt unless a block is already in force. One atomic step,
// so a release racing other attempts on the same key never loses a count.
const RELEASE_ATTEMPT_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 1 then return -1 end
local n = redis.call('DECR', KEYS[1])
if n <= 0 then redis.call('DEL', KEYS[1]) end
return n
`;

/**
 * Give back one attempt that `checkRateLimit` counted on `key`. A caller
 * counts the attempt BEFORE checking a credential (so concurrent guesses each
 * take their own slot) and releases it once the credential proved correct, so
 * the bucket measures failed credentials only. A block already in force is
 * never lifted, and the count never goes below zero.
 */
export async function releaseRateLimitAttempt(key: string, nowMs: number = Date.now()): Promise<void> {
  if (PORTAL_USE_REDIS) {
    const redis = getRedis();
    if (!redis) return;
    try {
      await redis.eval(
        RELEASE_ATTEMPT_SCRIPT,
        2,
        PORTAL_RATE_LIMIT_REDIS_KEYS.attempts(key),
        PORTAL_RATE_LIMIT_REDIS_KEYS.block(key),
      );
    } catch (err) {
      // Not releasing only leaves the attempt counted, the stricter outcome.
      console.error('[portal] rate-limit release failed', err);
    }
    return;
  }

  const bucket = portalRateLimitBuckets.get(key);
  if (!bucket || bucket.resetAtMs <= nowMs || bucket.blockedUntilMs > nowMs) return;
  bucket.count = Math.max(0, bucket.count - 1);
  bucket.lastSeenAtMs = nowMs;
}
