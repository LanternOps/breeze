import Redis from 'ioredis';
import type { RedisOptions } from 'ioredis';
import type { ConnectionOptions } from 'bullmq';
import { readFileSync } from 'node:fs';

/**
 * Explicitly pin the wire protocol to RESP2 on every ioredis client this
 * process creates. ioredis 5.x (current) has no RESP3 support at all — this
 * `protocol` option isn't in its runtime or its `RedisOptions` type, so it is
 * a silent no-op today and the `as Partial<RedisOptions>` cast below is load
 * bearing, not a workaround. ioredis 6 DOES declare `protocol` on
 * `RedisOptions` and defaults to negotiating RESP3 via `HELLO 3` when the
 * server supports it. Pinning now means that future ioredis 6 upgrade won't
 * silently flip every client's wire protocol — it'll already be locked to
 * RESP2, matching current (tested) behavior, until protocol 3 is adopted
 * deliberately.
 */
export const REDIS_CLIENT_BASE_OPTIONS = { protocol: 2 } as Partial<RedisOptions>;

let redisClient: Redis | null = null;
let redisAvailable = true;
let warnedAboutInsecureProdRedis = false;

function isProductionEnv(): boolean {
  // Tolerant match: `Production`, `prod`, `PRODUCTION` all count.
  // The pre-2026-05 exact-string match against `production` silently
  // downgraded misconfigured deploys to dev gates without surfacing
  // anything — a foot-gun for self-hosters.
  const raw = (process.env.NODE_ENV ?? 'development').trim().toLowerCase();
  return raw === 'production' || raw === 'prod';
}

/**
 * The hosted signal, read with the same vocabulary as `isHosted()` in
 * config/env.ts (kept inline: this module stays a leaf).
 */
function isHostedSaas(): boolean {
  return ['1', 'true', 'yes', 'on'].includes((process.env.IS_HOSTED ?? '').trim().toLowerCase());
}

function allowUnauthenticatedRedisOverride(): boolean {
  return (process.env.BREEZE_ALLOW_UNAUTH_REDIS ?? '').toLowerCase() === 'true';
}

function hasPasswordInRedisUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.password.length > 0;
  } catch {
    return false;
  }
}

const INSECURE_REDIS_GUIDANCE =
  'Set REDIS_PASSWORD (openssl rand -hex 32) and ensure REDIS_URL is redis://:<password>@host:port. See https://breezermm.com/deploy/production#redis-authentication';

const SELF_HOSTED_OPT_OUT_GUIDANCE =
  'If your deployment intentionally runs Redis on a private network without auth, set BREEZE_ALLOW_UNAUTH_REDIS=true to acknowledge the risk.';

function failOrWarnAboutInsecureRedis(reason: string): void {
  // Hosted SaaS: always fail-closed, whatever NODE_ENV says. A hosted process
  // started without NODE_ENV=production must not fall back to open Redis.
  if (isHostedSaas()) {
    throw new Error(`[Redis] ${reason}. ${INSECURE_REDIS_GUIDANCE}`);
  }

  if (!isProductionEnv()) {
    return;
  }

  // Self-hosted prod: fail-closed by default. An explicit opt-out env
  // (`BREEZE_ALLOW_UNAUTH_REDIS=true`) downgrades to warn-once for
  // private-network deployments where the operator owns the risk. Mirrors
  // the `ENROLLMENT_SECRET_ENFORCEMENT_MODE=warn` pattern.
  if (!allowUnauthenticatedRedisOverride()) {
    throw new Error(`[Redis] ${reason}. ${INSECURE_REDIS_GUIDANCE} ${SELF_HOSTED_OPT_OUT_GUIDANCE}`);
  }

  if (warnedAboutInsecureProdRedis) {
    return;
  }
  warnedAboutInsecureProdRedis = true;
  console.warn(
    `[Redis] ${reason} (allowed via BREEZE_ALLOW_UNAUTH_REDIS=true). ${INSECURE_REDIS_GUIDANCE}`
  );
}

function readRedisPasswordFile(): string | undefined {
  const passwordFile = process.env.REDIS_PASSWORD_FILE?.trim();
  if (!passwordFile) {
    return undefined;
  }

  try {
    const password = readFileSync(passwordFile, 'utf8').trim();
    return password || undefined;
  } catch (err) {
    throw new Error(
      `REDIS_PASSWORD_FILE is set but could not be read: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function resolveRedisUrl(): string {
  const explicitUrl = process.env.REDIS_URL?.trim();
  if (explicitUrl) {
    if (!hasPasswordInRedisUrl(explicitUrl)) {
      failOrWarnAboutInsecureRedis(
        'REDIS_URL must include a password (redis://:<password>@host:port) in production'
      );
    }
    return explicitUrl;
  }

  const host = process.env.REDIS_HOST?.trim() || 'localhost';
  const port = process.env.REDIS_PORT?.trim() || '6379';
  const password = readRedisPasswordFile() || process.env.REDIS_PASSWORD?.trim();

  if (password) {
    return `redis://:${encodeURIComponent(password)}@${host}:${port}`;
  }

  failOrWarnAboutInsecureRedis(
    'REDIS_PASSWORD is not configured in production; falling back to unauthenticated Redis'
  );

  return `redis://${host}:${port}`;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 5000;
let warnedAboutCommandTimeout = false;

function sharedCommandTimeoutMs(): number {
  const raw = process.env.REDIS_COMMAND_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_COMMAND_TIMEOUT_MS;
  const value = Number(raw);
  if (/^\d+$/.test(raw.trim()) && value >= 250 && value <= 60000) return value;

  if (!warnedAboutCommandTimeout) {
    warnedAboutCommandTimeout = true;
    console.warn(`[Redis] REDIS_COMMAND_TIMEOUT_MS must be an integer from 250 to 60000. Using ${DEFAULT_COMMAND_TIMEOUT_MS} ms.`);
  }
  return DEFAULT_COMMAND_TIMEOUT_MS;
}

export function getRedis(): Redis | null {
  if (!redisAvailable) {
    return null;
  }

  if (!redisClient) {
    const url = resolveRedisUrl();
    redisClient = new Redis(url, {
      ...REDIS_CLIENT_BASE_OPTIONS,
      maxRetriesPerRequest: 3,
      retryStrategy(times) {
        // Exponential backoff with 30s cap - never stop retrying so recovery is possible
        const delay = Math.min(times * 1000, 30000);
        if (!redisAvailable) {
          console.log(`[Redis] Attempting reconnection (attempt ${times}, next retry in ${delay}ms)`);
        }
        return delay;
      },
      lazyConnect: true
    });

    // ioredis gives URL query options precedence over constructor options. Set the validated deadline after parsing.
    redisClient.options.commandTimeout = sharedCommandTimeoutMs();

    redisClient.on('error', (err: Error & { code?: string }) => {
      if (err.code === 'ECONNREFUSED') {
        if (redisAvailable) {
          console.error('Redis unavailable - features degraded, will keep retrying');
        }
        redisAvailable = false;
      } else {
        console.error('Redis connection error:', err);
      }
    });

    redisClient.on('connect', () => {
      if (!redisAvailable) {
        console.log('[Redis] Reconnected successfully - resuming normal operation');
      }
      redisAvailable = true;
      console.log('Redis connected');
    });
  }

  return redisClient;
}

export function isRedisAvailable(): boolean {
  return redisAvailable;
}

export async function closeRedis(): Promise<void> {
  // A stalled peer can still hold the socket after QUIT times out.
  const client = redisClient;
  if (client) {
    try {
      await client.quit();
    } catch (err) {
      client.disconnect();
      console.warn('[redis] closeRedis: disconnected shared client after QUIT failed:', err);
    }
    if (redisClient === client) redisClient = null;
  }
  if (bullmqConnection) {
    try {
      await bullmqConnection.quit();
    } catch (err) {
      console.warn('[redis] closeRedis: bullmqConnection.quit() failed (connection already closed?):', err);
    }
    bullmqConnection = null;
  }
  const blocking = blockingConnections.splice(0, blockingConnections.length);
  for (const conn of blocking) {
    try {
      await conn.quit();
    } catch (err) {
      console.warn('[redis] closeRedis: blocking connection quit() failed (connection already closed?):', err);
    }
  }
}

let bullmqConnection: Redis | null = null;
let bullmqAvailable = false;

/**
 * Get a shared Redis connection for BullMQ queues and workers.
 * BullMQ requires maxRetriesPerRequest: null for blocking operations.
 * Returns a singleton — all queues/workers share the same connection.
 */
export function getRedisConnection(): Redis {
  if (!redisAvailable) {
    throw new Error('Redis connection required but not available');
  }

  if (!bullmqConnection) {
    const url = resolveRedisUrl();

    // BullMQ workers derive blocking connections here and manage their own wait times.
    bullmqConnection = new Redis(url, {
      ...REDIS_CLIENT_BASE_OPTIONS,
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
      retryStrategy(times) {
        const delay = Math.min(times * 1000, 30000);
        return delay;
      }
    });

    bullmqConnection.on('error', (err: Error) => {
      if (bullmqAvailable) {
        console.error('BullMQ Redis connection lost — background jobs may stall:', err.message);
      }
      bullmqAvailable = false;
    });

    bullmqConnection.on('connect', () => {
      if (!bullmqAvailable) {
        console.log('[BullMQ Redis] Connected');
      }
      bullmqAvailable = true;
    });
  }

  return bullmqConnection;
}

const blockingConnections: Redis[] = [];

/**
 * Create a DEDICATED connection for a long-blocking read loop
 * (`BRPOP`/`BLPOP`/`XREAD BLOCK`/`BZPOPMIN`).
 *
 * Redis serves one command per connection at a time, and ioredis queues
 * everything else behind the in-flight command. So a single consumer sitting
 * in `brpop(queue, 5)` on the connection returned by `getRedisConnection()`
 * does not just slow itself down — it adds up to a FULL BLOCK TIMEOUT of
 * latency to every other command on that connection, including every BullMQ
 * `Queue` write issued from an HTTP request path. That is not theoretical:
 * `POST /fleet/findings/:id/remediate` measured 8-27s end-to-end (a bare
 * `PING` on the shared connection took 4.6-5.2s) purely because the retired Redis-list webhook
 * delivery worker's 5-second `BRPOP` owned the socket, while Redis's own
 * SLOWLOG stayed empty and event-loop lag stayed under 50ms.
 *
 * Each caller gets its OWN connection — deliberately not a shared "blocking
 * singleton", which would just recreate the same head-of-line blocking
 * between two blocking consumers. Callers should create one at startup and
 * cache it, never per iteration. Duplicated off the BullMQ connection so it
 * inherits `maxRetriesPerRequest: null`, which blocking commands require.
 */
export function createBlockingRedisConnection(connectionName: string): Redis {
  // Blocking consumers use their Redis command's block interval.
  const conn = getRedisConnection().duplicate({ connectionName });
  conn.on('error', (err: Error) => {
    console.error(`[Redis] Blocking connection '${connectionName}' error:`, err.message);
  });
  blockingConnections.push(conn);
  return conn;
}

/**
 * Get BullMQ-compatible connection options.
 * Wraps getRedisConnection() with the ConnectionOptions type that
 * BullMQ Queue/Worker constructors expect.
 */
export function getBullMQConnection(): ConnectionOptions {
  return getRedisConnection() as unknown as ConnectionOptions;
}

export function isBullMQAvailable(): boolean {
  return bullmqAvailable;
}

/**
 * Whether the queue connection was made and has been lost, or was never reached.
 * A queue call then waits until Redis is back. False before the first use: the
 * call itself makes the connection.
 */
export function isBullMQConnectionDown(): boolean {
  return !redisAvailable || ['reconnecting', 'close', 'end'].includes(bullmqConnection?.status ?? '');
}
