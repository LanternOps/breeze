import { createHash } from 'node:crypto';
import { getRedis } from './redis';
import { VIEWER_ACCESS_TOKEN_EXPIRY_SECONDS } from './jwt';
import type { RevocationLookup } from './tokenRevocation';

function identifierFingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

export async function revokeViewerJti(jti: string): Promise<void> {
  const redis = getRedis();
  if (!redis) {
    console.error('[viewerTokenRevocation] Redis unavailable — jti revocation failed closed', {
      jtiFingerprint: identifierFingerprint(jti),
    });
    throw new Error('viewer token revocation unavailable');
  }
  await redis.set(
    `viewer-jti-revoked:${jti}`,
    '1',
    'EX',
    VIEWER_ACCESS_TOKEN_EXPIRY_SECONDS,
  );
}

export async function isViewerJtiRevoked(jti: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis) {
    console.error('[viewerTokenRevocation] Redis unavailable — failing closed on jti check');
    return true;
  }
  return (await redis.get(`viewer-jti-revoked:${jti}`)) === '1';
}

export async function revokeViewerSession(sessionId: string): Promise<void> {
  const redis = getRedis();
  if (!redis) {
    console.error('[viewerTokenRevocation] Redis unavailable — session revocation failed closed', {
      sessionFingerprint: identifierFingerprint(sessionId),
    });
    throw new Error('viewer session revocation unavailable');
  }
  await redis.set(
    `viewer-session-revoked:${sessionId}`,
    '1',
    'EX',
    VIEWER_ACCESS_TOKEN_EXPIRY_SECONDS,
  );
}

/** Admission-side check: an unreadable flag counts as revoked. */
export async function isViewerSessionRevoked(sessionId: string, timeoutMs = 2_000): Promise<boolean> {
  return await lookupViewerSessionRevocation(sessionId, timeoutMs) !== 'clear';
}

/** The same flag, with "could not be read" told apart. For sockets that are already open. */
export async function lookupViewerSessionRevocation(
  sessionId: string,
  timeoutMs = 2_000,
): Promise<RevocationLookup> {
  const redis = getRedis();
  if (!redis) {
    console.error('[viewerTokenRevocation] Redis unavailable: the session revocation flag cannot be read');
    return 'unavailable';
  }
  // A timeout on a shared ioredis command only abandons the caller: the GET
  // remains queued and can retain memory/socket work indefinitely. Use a
  // dedicated, non-retrying connection so timeout can disconnect the actual
  // underlying command and leave no loser behind.
  let lookup: ReturnType<typeof redis.duplicate> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    lookup = redis.duplicate({
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      commandTimeout: timeoutMs,
    });
    const timedOut = new Promise<'unavailable'>((resolve) => {
      timeout = setTimeout(() => {
        lookup?.disconnect(false);
        resolve('unavailable');
      }, timeoutMs);
    });
    return await Promise.race([
      (async () => {
        if (lookup?.status === 'wait') await lookup.connect();
        return (await lookup!.get(`viewer-session-revoked:${sessionId}`)) === '1' ? 'revoked' : 'clear';
      })(),
      timedOut,
    ]);
  } catch {
    return 'unavailable';
  } finally {
    if (timeout) clearTimeout(timeout);
    lookup?.disconnect(false);
  }
}
