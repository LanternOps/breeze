/**
 * Which API process holds a deprecated HTTP+SSE stream (#13656 W4e).
 *
 * The stream and its response queue live in the memory of the process that
 * served `GET /sse`. A `POST /message` that reaches another process cannot
 * deliver onto that stream, so it is refused before dispatch instead of being
 * answered inline to a client that waits on its stream. Nothing is delivered
 * through Redis: the transport has a published Sunset date.
 *
 * Every answer here degrades to "not held elsewhere", which is the behaviour
 * of a single process: no Redis configured, a Redis error, a record of this
 * process, or a record of a process that is gone.
 */
import { getRedis } from './redis';
import { INSTANCE_ID } from './instanceIdentity';
import { readInstanceLiveness } from './instanceRegistry';
import { sharedStateUsesRedis } from './sharedStateBackend';
import { warnRedisStoreError } from './redisStoreWarning';
import { UUID_REGEX } from '../utils/uuid';

/** How often the stream writes a keep-alive ping; each one renews the record. */
export const SSE_KEEPALIVE_INTERVAL_MS = 30_000;
/**
 * Three keep-alives (#14376): a stream that stays open keeps its record however
 * long it lives, and a record whose stream ended without a delete (a killed
 * process) goes 90 s after its last keep-alive. Until then the lookup reads the
 * instance registry, which stops naming a dead process within its owner key's TTL.
 */
const OWNER_TTL_MS = 3 * SSE_KEEPALIVE_INTERVAL_MS;
const OWNER_KEY_PREFIX = 'mcp:sse-owner:';

function ownerKey(sessionId: string): string {
  return `${OWNER_KEY_PREFIX}${sessionId}`;
}

/** Record, or renew on a keep-alive, that this process holds the stream. Never throws. */
export async function recordSseSessionOwner(sessionId: string, principalKey: string): Promise<void> {
  if (!sharedStateUsesRedis()) return;
  try {
    const redis = getRedis();
    if (!redis) return;
    await redis.set(ownerKey(sessionId), JSON.stringify({ instanceId: INSTANCE_ID, principalKey }), 'PX', OWNER_TTL_MS);
  } catch (error) {
    warnRedisStoreError('[MCP] SSE session owner record failed:', error);
  }
}

/** Best-effort delete. Returns at once; never throws. */
export function forgetSseSessionOwner(sessionId: string): void {
  if (!sharedStateUsesRedis()) return;
  try {
    const redis = getRedis();
    if (!redis) return;
    void redis.del(ownerKey(sessionId)).catch((error: unknown) => {
      warnRedisStoreError('[MCP] SSE session owner delete failed:', error);
    });
  } catch (error) {
    warnRedisStoreError('[MCP] SSE session owner delete failed:', error);
  }
}

/**
 * The principal key of the session's stream when a live process other than this
 * one holds it, otherwise null. The caller compares it with its own principal
 * and tells any other principal nothing. Liveness is read from the instance
 * registry on every call, so an id left by a restarted process is not reported.
 */
export async function findSseSessionHeldElsewhere(sessionId: string): Promise<string | null> {
  if (!sharedStateUsesRedis() || !UUID_REGEX.test(sessionId)) return null;
  try {
    const redis = getRedis();
    if (!redis) return null;
    const raw = await redis.get(ownerKey(sessionId));
    if (!raw) return null;
    const record = JSON.parse(raw) as { instanceId?: unknown; principalKey?: unknown };
    if (typeof record.instanceId !== 'string' || typeof record.principalKey !== 'string') return null;
    if (record.instanceId === INSTANCE_ID) return null;
    return (await readInstanceLiveness(record.instanceId)) === true ? record.principalKey : null;
  } catch (error) {
    warnRedisStoreError('[MCP] SSE session owner lookup failed:', error);
    return null;
  }
}
