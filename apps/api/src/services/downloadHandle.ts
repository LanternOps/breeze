import { randomBytes } from 'crypto';
import { getRedis } from './redis';
import { warnRedisStoreError } from './redisStoreWarning';

const HANDLE_TTL_SECONDS = 300; // 5 minutes
const PREFIX = 'dlh_';

export async function issueDownloadHandle(rawEnrollmentKey: string): Promise<string> {
  const redis = getRedis();
  if (!redis) {
    throw new Error('Redis unavailable; cannot issue download handle');
  }
  const handle = PREFIX + randomBytes(16).toString('hex');
  await redis.set(`download-handle:${handle}`, rawEnrollmentKey, 'EX', HANDLE_TTL_SECONDS);
  return handle;
}

export async function consumeDownloadHandle(handle: string): Promise<string | null> {
  if (!handle.startsWith(PREFIX)) return null;
  const redis = getRedis();
  if (!redis) {
    console.error('[downloadHandle] Redis unavailable — treating handle as invalid');
    return null;
  }
  // Atomic get-and-delete (Redis 6.2+). Prevents the race where two
  // concurrent consumes both observe the value before either deletes it.
  const key = `download-handle:${handle}`;
  return redis.getdel(key).catch((error: unknown) => {
    warnRedisStoreError('[downloadHandle] Redis consume failed', error);
    return null;
  });
}

/**
 * Read a handle without spending it, for a HEAD request (#13820): a link
 * scanner or prefetch that probes the download must leave the handle for the
 * person who clicks. Same failure posture as consumeDownloadHandle.
 */
export async function peekDownloadHandle(handle: string): Promise<string | null> {
  if (!handle.startsWith(PREFIX)) return null;
  const redis = getRedis();
  if (!redis) {
    console.error('[downloadHandle] Redis unavailable — treating handle as invalid');
    return null;
  }
  return redis.get(`download-handle:${handle}`).catch((error: unknown) => {
    warnRedisStoreError('[downloadHandle] Redis peek failed', error);
    return null;
  });
}
