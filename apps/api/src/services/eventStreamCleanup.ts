/**
 * Removes Redis streams named `breeze:events:<organization id>`.
 *
 * This version neither writes nor reads such a stream. The daily job looks for
 * them, because an API process of another version can run beside this one.
 *
 * Small steps: UNLINK frees the memory in the background, a few keys at a time,
 * with a pause in between.
 */
import type Redis from 'ioredis';

const STREAM_KEY = /^breeze:events:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KEYS_PER_STEP = 20;

export async function removeEventStreams(
  redis: Redis,
  options: { maxKeys?: number; pauseMs?: number } = {},
): Promise<{ removed: number; complete: boolean }> {
  const { maxKeys = 5_000, pauseMs = 50 } = options;
  let cursor = '0';
  let removed = 0;
  do {
    const [next, found] = await redis.scan(cursor, 'MATCH', 'breeze:events:*', 'COUNT', 1000, 'TYPE', 'stream');
    cursor = next;
    // The live channels share the prefix but are channels, not keys; the pattern
    // is checked again so that nothing but an organization's stream is removed.
    const keys = found.filter((key) => STREAM_KEY.test(key));
    for (let i = 0; i < keys.length; i += KEYS_PER_STEP) {
      removed += await redis.unlink(...keys.slice(i, i + KEYS_PER_STEP));
      if (removed >= maxKeys) return { removed, complete: false };
      if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  } while (cursor !== '0');
  return { removed, complete: true };
}
