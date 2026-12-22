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
 * only implements the two stores.
 */
import { getRedis } from '../../services/redis';
import { warnRedisStoreError } from '../../services/redisStoreWarning';

export interface LowReadinessThresholds {
  /** A score below this is low. */
  low: number;
  /** A low device is cleared only at or above this score. */
  recovery: number;
}

/** When the two scores were computed, so a stored state can be told from an older one. */
export interface ScoreTimes {
  /** `calculatedAt` of the previous persisted score; null when there is none. */
  previousAtMs: number | null;
  nextAtMs: number;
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
 *
 * The state is '0', or '1:<ms>' with the time of the latest score that kept the
 * device low. A recovery computed while Redis was unavailable is not in the
 * state but is in the previous persisted score: when that score reached
 * recovery and is NEWER than the stored low, the low is over, and the next drop
 * is a new one. The time matters: a concurrent evaluation of one drop also
 * carries the high score from before it, and that one is older than the low.
 *
 * KEYS[1] state key; ARGV: previous score ('' = none), next score, low
 * threshold, recovery threshold, TTL seconds, time of the previous score in ms
 * ('' = none), time of the next score in ms. Returns 1 to emit.
 */
const EVALUATE_LUA = `
local stored = redis.call('GET', KEYS[1])
local prevScore = tonumber(ARGV[1])
local low = tonumber(ARGV[3])
local recovery = tonumber(ARGV[4])
local prev
if stored then
  prev = (string.sub(stored, 1, 1) == '1')
  local lowAt = tonumber(string.sub(stored, 3)) or 0
  local prevAt = tonumber(ARGV[6])
  if prev and prevScore and prevAt and prevScore >= recovery and prevAt > lowAt then
    prev = false
  end
else
  prev = (prevScore ~= nil and prevScore < low)
end
local nextScore = tonumber(ARGV[2])
local isLow = nextScore < low
if (not prev) and isLow then
  redis.call('SET', KEYS[1], '1:' .. ARGV[7], 'EX', ARGV[5])
  return 1
end
if prev and nextScore >= recovery then
  redis.call('SET', KEYS[1], '0', 'EX', ARGV[5])
  return 0
end
redis.call('SET', KEYS[1], prev and ('1:' .. ARGV[7]) or '0', 'EX', ARGV[5])
return 0
`;

/**
 * Never throws. When Redis is configured but fails (error, timeout, no client)
 * the decision uses the previous persisted score alone and writes nothing, not
 * the memory map another process cannot see: a drop from a not-low (or unknown)
 * previous score emits, anything else does not. A recovery that cannot be
 * recorded is picked up by the next evaluation, from the persisted score.
 */
export async function evaluateLowReadinessInRedis(
  orgId: string,
  deviceId: string,
  previousScore: number | null,
  nextScore: number,
  thresholds: LowReadinessThresholds,
  times: ScoreTimes,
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
      times.previousAtMs === null ? '' : String(times.previousAtMs),
      String(times.nextAtMs),
    );
    return Number(result) === 1;
  } catch (error) {
    warnRedisStoreError('[BackupReadiness] Low-readiness state unavailable; deciding from the previous score:', error);
    const previousLow = previousScore !== null && previousScore < thresholds.low;
    return !previousLow && nextScore < thresholds.low;
  }
}
