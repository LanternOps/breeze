/**
 * #13838 (feature #13824 B1b, contract C10; spec §4.B.5) — de-duplication and
 * limits for configuration-policy automation items that have several triggers.
 *
 * Quiet period: a device runs an item at most once per quiet period, whichever
 * trigger started the run. One Redis key per (assigned policy, item, device)
 * names the run that has the device:
 * `automation-quiet:<configPolicyId>:<itemKey>:<deviceId>` = `<runId>`, set
 * with NX and the period as its expiry when the run is admitted. A device
 * whose key is held by another run is covered by that run. After the key
 * expires, a device whose run an execute job is still running stays covered
 * by it (read from the run rows, `runningItemRunsHolding`; a run row nobody
 * executes covers nothing). The run id is derived from the occurrence
 * (`configPolicyRunIdFor`), so a replayed trigger meets its own claim.
 * With Redis unavailable a claim throws and nothing runs on a guess.
 *
 * Event rate limit: at most 60 event-started device runs per item and minute,
 * `automation-event-rate:<configPolicyId>:<itemKey>:<epochMinute>`; past it
 * the event is dropped (the next schedule slot covers the device). Without
 * Redis the limit is not applied (logged): it guards against floods, while
 * the quiet period is what keeps a device from running twice.
 *
 * Counters: covered and dropped occurrences per trigger and UTC day, a Redis
 * hash `automation-trigger-counters:<triggerKey>:<YYYY-MM-DD>` kept 8 days and
 * read for the last 7. They are not run rows, so a fleet of reconnects does
 * not flood run history. Best effort: a failed count is logged, never thrown.
 */
import { createHash } from 'node:crypto';
import { getRedis } from './redis';
import { runningItemRunsHolding } from './configPolicyAutomationTriggerReads';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Event-started device runs per item and minute (spec §4.B.5). */
export const AUTOMATION_EVENT_RUNS_PER_MINUTE = 60;
/** How long a day's trigger counters are kept; reads cover the last 7 days. */
const COUNTER_TTL_SECONDS = 8 * 24 * 60 * 60;
export const TRIGGER_COUNTER_DAYS = 7;

/** Deletes a claim only while it is the one this caller wrote. */
const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

// RFC 4122 namespace for configuration-policy run ids (a fixed random uuid).
const RUN_ID_NAMESPACE = Buffer.from('6f1d3c52a8b94e0f9d2a7c41e5b08f36', 'hex');

/**
 * The id of the run a configuration-policy occurrence creates: a name-based
 * (version 5) uuid of the assigned policy and the occurrence key. The quiet
 * period claims devices under this id before the run row exists, and a
 * replayed trigger of the same occurrence derives the same id.
 */
export function configPolicyRunIdFor(configPolicyId: string, occurrenceKey: string): string {
  const hash = createHash('sha1').update(RUN_ID_NAMESPACE).update(`${configPolicyId.toLowerCase()}|${occurrenceKey}`).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function redisOrThrow() {
  const redis = getRedis();
  if (!redis) throw new Error('automation quiet period: Redis is unavailable');
  return redis;
}

function okResults(results: Array<[Error | null, unknown]> | null): unknown[] {
  if (!results) throw new Error('automation quiet period: Redis returned no result');
  return results.map(([err, value]) => {
    if (err) throw err;
    return value;
  });
}

const quietKey = (configPolicyId: string, itemKey: string, deviceId: string): string =>
  `automation-quiet:${configPolicyId}:${itemKey}:${deviceId.toLowerCase()}`;

export interface ClaimAutomationDevicesInput {
  /** The ASSIGNED policy the run executes under. */
  configPolicyId: string;
  itemKey: string;
  /** The claiming run's id (`configPolicyRunIdFor`). */
  runId: string;
  /** The occurrence the claiming run is for: its run row, whatever its id, never covers it. */
  occurrenceKey: string;
  deviceIds: readonly string[];
  /** 0 ⇒ every occurrence runs; nothing is read or written. */
  quietPeriodMinutes: number;
}

export interface AutomationDeviceClaim {
  /** The devices this run may act on, in the order given. */
  allowed: string[];
  /** Of `allowed`, the devices this run already held (a replayed trigger). */
  held: string[];
  /** The devices another run of the item has, with that run's id. */
  covered: Array<{ deviceId: string; runId: string }>;
  /** Gives back the devices this call claimed (not those the run already had). Never throws. */
  release: () => Promise<void>;
}

export async function claimAutomationDevices(i: ClaimAutomationDevicesInput): Promise<AutomationDeviceClaim> {
  const deviceIds = [...new Set(i.deviceIds)];
  if (i.quietPeriodMinutes <= 0 || deviceIds.length === 0) {
    return { allowed: deviceIds, held: [], covered: [], release: async () => {} };
  }
  const redis = redisOrThrow();
  const ttlSeconds = i.quietPeriodMinutes * 60;
  const keyOf = (deviceId: string) => quietKey(i.configPolicyId, i.itemKey, deviceId);

  /** The devices this call set the key for and still holds. */
  const claimed: string[] = [];
  const releaseIds = async (ids: readonly string[]): Promise<void> => {
    for (const id of ids) {
      try {
        await redis.eval(RELEASE, 1, keyOf(id), i.runId);
      } catch (err) {
        // The device then stays covered for the rest of its period.
        console.error(`[AutomationQuietPeriod] release failed (policy=${i.configPolicyId}, item=${i.itemKey}, device=${id})`, err);
      }
    }
  };
  const release = (): Promise<void> => releaseIds(claimed.splice(0));

  const held: string[] = [];
  const coveredBy = new Map<string, string>();
  try {
    let pending = deviceIds;
    // Twice: a key that expired between the SET and the read is tried again.
    for (let attempt = 0; attempt < 2 && pending.length > 0; attempt++) {
      const pipeline = redis.pipeline();
      for (const id of pending) pipeline.set(keyOf(id), i.runId, 'EX', ttlSeconds, 'NX');
      let replies: Array<[Error | null, unknown]> | null;
      try {
        replies = await pipeline.exec();
      } catch (err) {
        // The SETs may have been applied without the replies arriving. Give
        // them all back: a replay of this run that already held one loses it,
        // and its retry (same run id) claims it again.
        claimed.push(...pending);
        throw err;
      }
      const set = (replies ?? []).map(([err, value]) => (err ? null : value));
      const conflicts = pending.filter((_, n) => set[n] !== 'OK');
      claimed.push(...pending.filter((_, n) => set[n] === 'OK'));
      okResults(replies);
      pending = [];
      if (conflicts.length === 0) break;
      const values = await redis.mget(...conflicts.map(keyOf));
      conflicts.forEach((deviceId, n) => {
        const holder = values[n];
        if (holder === i.runId) held.push(deviceId);
        else if (holder) coveredBy.set(deviceId, holder);
        else if (attempt === 0) pending.push(deviceId);
        else coveredBy.set(deviceId, 'another run');
      });
    }

    // A device newly claimed here whose run of this item an execute job is
    // still running (its period ended before the run did) stays covered by it.
    if (claimed.length > 0) {
      const running = await runningItemRunsHolding({
        configPolicyId: i.configPolicyId,
        itemKey: i.itemKey,
        excludeRunId: i.runId,
        excludeOccurrenceKey: i.occurrenceKey,
        deviceIds: [...claimed],
      });
      if (running.size > 0) {
        const giveBack = claimed.filter((id) => running.has(id));
        claimed.splice(0, claimed.length, ...claimed.filter((id) => !running.has(id)));
        await releaseIds(giveBack);
        for (const [deviceId, runId] of running) coveredBy.set(deviceId, runId);
      }
    }
  } catch (err) {
    // Undecided: nothing will run on this claim, so it must not cover anything.
    await release();
    throw err;
  }

  return {
    allowed: deviceIds.filter((id) => !coveredBy.has(id)),
    held,
    covered: deviceIds.filter((id) => coveredBy.has(id)).map((deviceId) => ({ deviceId, runId: coveredBy.get(deviceId)! })),
    release,
  };
}

/** Counts one event-started device run; false past the limit for this minute. */
export async function takeAutomationEventRunSlot(
  configPolicyId: string,
  itemKey: string,
  now: Date = new Date(),
): Promise<boolean> {
  const key = `automation-event-rate:${configPolicyId}:${itemKey}:${Math.floor(now.getTime() / MINUTE_MS)}`;
  // A flood guard, not a correctness check: when the count cannot be taken
  // the event runs (a quiet period still de-duplicates it), and the failure
  // is logged.
  const redis = getRedis();
  if (!redis) {
    console.warn(`[AutomationQuietPeriod] event rate limit not applied (policy=${configPolicyId}, item=${itemKey}): Redis is unavailable`);
    return true;
  }
  try {
    const [count] = okResults(await redis.pipeline().incr(key).expire(key, 120).exec());
    return Number(count) <= AUTOMATION_EVENT_RUNS_PER_MINUTE;
  } catch (err) {
    console.warn(`[AutomationQuietPeriod] event rate limit not applied (policy=${configPolicyId}, item=${itemKey}):`, err);
    return true;
  }
}

const utcDay = (at: Date): string => at.toISOString().slice(0, 10);
const counterKey = (triggerKey: string, day: string): string => `automation-trigger-counters:${triggerKey}:${day}`;

/** Adds to a trigger's covered or dropped count for the day. Best effort: logged, never thrown. */
export async function countTriggerOutcome(
  triggerKey: string,
  field: 'covered' | 'dropped',
  by = 1,
  now: Date = new Date(),
): Promise<void> {
  if (by <= 0) return;
  const redis = getRedis();
  if (!redis) {
    console.warn(`[AutomationQuietPeriod] ${field} count for trigger ${triggerKey} not recorded: Redis is unavailable`);
    return;
  }
  const key = counterKey(triggerKey, utcDay(now));
  try {
    okResults(await redis.pipeline().hincrby(key, field, by).expire(key, COUNTER_TTL_SECONDS).exec());
  } catch (err) {
    console.warn(`[AutomationQuietPeriod] ${field} count for trigger ${triggerKey} not recorded:`, err);
  }
}

export interface TriggerCounter {
  triggerKey: string;
  /** UTC day, YYYY-MM-DD. */
  day: string;
  covered: number;
  dropped: number;
}

/**
 * Each trigger's covered and dropped counts for the last 7 UTC days (today
 * included), newest day first, leaving out days with neither. `null` when
 * Redis is unavailable or the read fails (the counts are unknown, not zero).
 */
export async function readTriggerCounters(
  triggerKeys: readonly string[],
  now: Date = new Date(),
): Promise<TriggerCounter[] | null> {
  const keys = [...new Set(triggerKeys)];
  const redis = getRedis();
  if (!redis) return null;
  if (keys.length === 0) return [];
  const days = Array.from({ length: TRIGGER_COUNTER_DAYS }, (_, n) => utcDay(new Date(now.getTime() - n * DAY_MS)));
  try {
    const pipeline = redis.pipeline();
    for (const triggerKey of keys) for (const day of days) pipeline.hgetall(counterKey(triggerKey, day));
    const values = okResults(await pipeline.exec());
    const out: TriggerCounter[] = [];
    let n = 0;
    for (const triggerKey of keys) {
      for (const day of days) {
        const hash = (values[n++] ?? {}) as Record<string, string>;
        const covered = Number(hash.covered ?? 0) || 0;
        const dropped = Number(hash.dropped ?? 0) || 0;
        if (covered > 0 || dropped > 0) out.push({ triggerKey, day, covered, dropped });
      }
    }
    return out;
  } catch (err) {
    console.warn('[AutomationQuietPeriod] trigger counters could not be read:', err);
    return null;
  }
}
