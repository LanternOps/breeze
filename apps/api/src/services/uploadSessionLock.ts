/**
 * The cross-process half of the upload-session lock (#14253). Used only when the
 * upload directory is shared and any API process may take any request.
 *
 * A Redis lock per upload session: `SET NX PX` with a random token, renewed
 * while held, released only by its own token. Bounds:
 *   - TTL 30 s, renewed every 10 s. A holder that dies frees the session within
 *     one TTL.
 *   - A chunk write has no bound of its own (the client sets the pace), so the
 *     TTL is renewed rather than sized. Renewal stops after 1 h of holding.
 *   - Every Redis call has a 2 s deadline, and no attempt starts that could end
 *     after the 15 s wait budget.
 *
 * It SERIALISES, it does not fence: a holder that stalls past its TTL still runs.
 * The session row decides whose write counts (routes/softwareUploads.ts, "Shared
 * upload directory"). `lost` only stops a holder that is no longer useful.
 */
import { randomUUID } from 'node:crypto';
import { getRedis } from './redis';

export interface UploadLockOptions {
  ttlMs?: number;
  renewMs?: number;
  waitMs?: number;
  pollMs?: number;
  maxHoldMs?: number;
  redisDeadlineMs?: number;
}

export class UploadLockUnavailableError extends Error {
  constructor(readonly reason: 'busy' | 'redis', options?: { cause?: unknown }) {
    super(reason === 'busy'
      ? 'another request is writing this upload session'
      : 'the upload session lock could not be taken', options);
    this.name = 'UploadLockUnavailableError';
  }
}

const DEFAULTS: Required<UploadLockOptions> = {
  ttlMs: 30_000,
  renewMs: 10_000,
  waitMs: 15_000,
  pollMs: 100,
  maxHoldMs: 3_600_000,
  redisDeadlineMs: 2_000,
};

const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) end return 0`;
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0`;

export const uploadLockKey = (uploadId: string): string => `breeze:upload-lock:${uploadId}`;

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Redis did not answer within ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Run `fn` holding the session's lock; `lost` aborts once ownership has lapsed. Throws `UploadLockUnavailableError`
 * without running it when the lock is busy past the wait, or Redis cannot
 * answer: never proceeds unlocked.
 */
export async function withUploadSessionRedisLock<T>(
  uploadId: string,
  fn: (lost: AbortSignal) => Promise<T>,
  options: UploadLockOptions = {},
): Promise<T> {
  const o = { ...DEFAULTS, ...options };
  const redis = getRedis();
  if (!redis) throw new UploadLockUnavailableError('redis');
  const key = uploadLockKey(uploadId);
  const token = randomUUID();
  const release = async () => {
    try {
      await withDeadline(redis.eval(RELEASE, 1, key, token), o.redisDeadlineMs);
    } catch (err) {
      console.warn(`[UploadSessionLock] could not release ${key}; it expires by itself:`, err);
    }
  };

  const waitUntil = performance.now() + o.waitMs;
  let sentAt: number;
  for (;;) {
    sentAt = performance.now();
    let answer: unknown;
    try {
      answer = await withDeadline(redis.set(key, token, 'PX', o.ttlMs, 'NX'), o.redisDeadlineMs);
    } catch (err) {
      // The SET may still land; take it back rather than block the session for a TTL.
      void release();
      throw new UploadLockUnavailableError('redis', { cause: err });
    }
    if (answer === 'OK') break;
    if (performance.now() + o.pollMs + o.redisDeadlineMs > waitUntil) throw new UploadLockUnavailableError('busy');
    await new Promise((resolve) => setTimeout(resolve, o.pollMs));
  }

  const acquiredAt = sentAt;
  let deadline = sentAt + o.ttlMs;
  const lost = new AbortController();

  const renew = setInterval(() => {
    if (performance.now() >= deadline) lost.abort();
    if (lost.signal.aborted) { clearInterval(renew); return; }
    if (performance.now() - acquiredAt > o.maxHoldMs) return;
    const renewSentAt = performance.now();
    withDeadline(redis.eval(RENEW, 1, key, token, o.ttlMs), o.redisDeadlineMs).then(
      (result) => {
        if (result === 1) deadline = Math.max(deadline, renewSentAt + o.ttlMs);
        else lost.abort();
      },
      (err) => console.warn(`[UploadSessionLock] could not renew ${key}:`, err),
    );
  }, o.renewMs);
  renew.unref?.();

  try {
    return await fn(lost.signal);
  } finally {
    clearInterval(renew);
    await release();
  }
}
