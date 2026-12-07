/**
 * Failed scheduled test restore attempts (#13262). A dispatch that cannot
 * start (device offline, no destination, lineage mismatch) writes no
 * verification row, so without this the device would stay "least recently
 * tested" and take its organization's slot every day. The planner orders a
 * device by the later of its last test restore and its last failed attempt,
 * which moves it behind the other due devices without making it not-due.
 *
 * Best effort, in Redis with a TTL: losing it only restores the plain
 * stalest-first order, so every failure here is logged and swallowed.
 */
import { getRedis } from '../../services/redis';
import { TEST_RESTORE_DUE_AFTER_DAYS } from './testRestoreSampling';

const KEY_PREFIX = 'backup:test-restore:failed-attempt:';
/** Kept for one due interval: long enough to stay behind a full cycle. */
const ATTEMPT_TTL_SECONDS = TEST_RESTORE_DUE_AFTER_DAYS * 24 * 60 * 60;
const MGET_BATCH = 500;

export async function recordFailedTestRestoreAttempt(deviceId: string, at: number): Promise<void> {
  try {
    const redis = getRedis();
    if (!redis) return;
    await redis.set(`${KEY_PREFIX}${deviceId}`, String(at), 'EX', ATTEMPT_TTL_SECONDS);
  } catch (error) {
    console.warn('[backupVerification] Could not record failed test restore attempt', { deviceId, error });
  }
}

export async function loadFailedTestRestoreAttempts(deviceIds: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (deviceIds.length === 0) return out;
  try {
    const redis = getRedis();
    if (!redis) return out;
    for (let i = 0; i < deviceIds.length; i += MGET_BATCH) {
      const batch = deviceIds.slice(i, i + MGET_BATCH);
      const values = await redis.mget(...batch.map((id) => `${KEY_PREFIX}${id}`));
      values.forEach((value, index) => {
        const at = Number(value);
        if (value !== null && Number.isFinite(at) && at > 0) out.set(batch[index]!, at);
      });
    }
  } catch (error) {
    console.warn('[backupVerification] Could not read failed test restore attempts; using plain stalest-first order', error);
  }
  return out;
}
