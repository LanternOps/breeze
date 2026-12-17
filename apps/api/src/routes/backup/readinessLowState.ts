/**
 * Low-readiness hysteresis for `backup.recovery_readiness_low` (#13656 W4e).
 *
 * The state is "this device is currently low". It is kept in this process's
 * memory when the deployment has no Redis, and in Redis
 * when it has one, so that several API processes agree on it: otherwise one
 * process can remember "low" while another handled the recovery, and the next
 * real low event is suppressed.
 *
 * Callers pick the backend with `sharedStateUsesRedis()` per call; this module
 * only implements the two stores. Thresholds are passed in because they live in
 * verificationService, which imports the calculator that imports this module.
 */
import { getRedis } from '../../services/redis';
import { warnRedisStoreError } from '../../services/redisStoreWarning';

export interface LowReadinessThresholds {
  /** A score below this is low. */
  low: number;
  /** A low device is cleared only at or above this score. */
  recovery: number;
}

/**
 * Readiness is recomputed at least once a day (the `backup-readiness-score`
 * job covers every device) and after each verification, so a device under
 * evaluation rewrites its state far more often than every 3 days. When the key
 * does expire the fallback is the previous persisted score, as after a restart
 * of a process that keeps the state in memory.
 */
export const READINESS_LOW_STATE_TTL_SECONDS = 3 * 24 * 60 * 60;

export function readinessLowStateKey(orgId: string, deviceId: string): string {
  return `backup:readiness-low:${orgId}:${deviceId}`;
}

// ---- Memory backend (no Redis configured) ----

const lowReadinessState = new Map<string, boolean>();

function lowStateKey(orgId: string, deviceId: string): string {
  return `${orgId}:${deviceId}`;
}

export function evaluateLowReadinessInMemory(
  orgId: string,
  deviceId: string,
  previousScore: number | null,
  nextScore: number,
  thresholds: LowReadinessThresholds,
): boolean {
  const key = lowStateKey(orgId, deviceId);
  const previousState = lowReadinessState.get(key) ?? (previousScore !== null && previousScore < thresholds.low);
  const isLowNow = nextScore < thresholds.low;

  if (!previousState && isLowNow) {
    lowReadinessState.set(key, true);
    return true;
  }

  if (previousState && nextScore >= thresholds.recovery) {
    lowReadinessState.set(key, false);
    return false;
  }

  lowReadinessState.set(key, previousState);
  return false;
}

// ---- Redis backend ----

/**
 * The same decision as the memory function, as one atomic step: concurrent
 * evaluations of one drop from two processes emit exactly once.
 * KEYS[1] state key; ARGV: previous score ('' = none), next score, low
 * threshold, recovery threshold, TTL seconds. Returns 1 to emit.
 */
const EVALUATE_LUA = `
local stored = redis.call('GET', KEYS[1])
local prev
if stored then
  prev = (stored == '1')
else
  prev = (ARGV[1] ~= '' and tonumber(ARGV[1]) < tonumber(ARGV[3]))
end
local nextScore = tonumber(ARGV[2])
local isLow = nextScore < tonumber(ARGV[3])
if (not prev) and isLow then
  redis.call('SET', KEYS[1], '1', 'EX', ARGV[5])
  return 1
end
if prev and nextScore >= tonumber(ARGV[4]) then
  redis.call('SET', KEYS[1], '0', 'EX', ARGV[5])
  return 0
end
redis.call('SET', KEYS[1], prev and '1' or '0', 'EX', ARGV[5])
return 0
`;

/**
 * Never throws. When Redis is configured but fails (error, timeout, no client)
 * the decision uses the previous persisted score alone and writes nothing, not
 * the memory map another process cannot see: a drop from a not-low (or unknown)
 * previous score emits, anything else does not. A recovery that cannot be
 * recorded is picked up by the next evaluation.
 */
export async function evaluateLowReadinessInRedis(
  orgId: string,
  deviceId: string,
  previousScore: number | null,
  nextScore: number,
  thresholds: LowReadinessThresholds,
): Promise<boolean> {
  try {
    const redis = getRedis();
    if (!redis) throw new Error('Connection is closed.');
    const result = await redis.eval(
      EVALUATE_LUA,
      1,
      readinessLowStateKey(orgId, deviceId),
      previousScore === null ? '' : String(previousScore),
      String(nextScore),
      String(thresholds.low),
      String(thresholds.recovery),
      String(READINESS_LOW_STATE_TTL_SECONDS),
    );
    return Number(result) === 1;
  } catch (error) {
    warnRedisStoreError('[BackupReadiness] Low-readiness state unavailable; deciding from the previous score:', error);
    const previousLow = previousScore !== null && previousScore < thresholds.low;
    return !previousLow && nextScore < thresholds.low;
  }
}
