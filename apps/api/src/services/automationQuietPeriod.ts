/**
 * #13838 (feature #13824 B1b, contract C10; spec §4.B.5) — de-duplication and
 * limits for configuration-policy automation items that have several triggers.
 *
 * Quiet period: a device runs an item at most once per quiet period, whichever
 * trigger started the run. The period counts from the TRIGGER: from the slot's
 * own time for a schedule (read from the occurrence key), from the time the
 * event is processed for an event. So the period lets an hourly schedule with
 * 60 minutes run every hour, however late either slot is processed. It is
 * elapsed time: a daily slot with 1440 minutes is covered on a 23-hour day.
 *
 * One Redis key per (assigned policy, item, device) holds the device's recent
 * claims, oldest first:
 * `automation-quiet:<configPolicyId>:<itemKey>:<deviceId>` =
 * `<trigger time, ms>|<runId>[,<trigger time, ms>|<runId>...]`.
 * An occurrence is covered by a claim of another run whose trigger time lies
 * less than the period away, before or after: a slot can be processed late or
 * after a later one, and must then neither hide the later run nor be hidden by
 * it. That is why the key holds a list and not the last claim alone. The key
 * outlives the period by the time a late slot is still accepted.
 *
 * Redis decides ties: a claim is written by compare-and-set on the value that
 * was read, and a loser reads again. The run id is derived from the occurrence
 * (`configPolicyRunIdFor`), so a replayed trigger meets its own claim. A
 * device this call newly claimed is then looked up in the run rows
 * (`itemRunsHolding`): one whose run an execute job is still running stays
 * covered by it after the period, and one a run of the period has stays
 * covered although its key is gone. With Redis
 * unavailable, or a key that never stands still, a claim throws and nothing
 * runs on a guess.
 *
 * A value of `<runId>` alone is a claim as this module wrote it before
 * (#13838), with the period from its processing as the key's expiry. The
 * expiry gives the time back; without one it covers nothing.
 *
 * Event rate limit, for items that have a quiet period: at most 60
 * event-started device runs per item and minute in each organization, also
 * for a partner-wide policy, as for a v2 flow (flows/quietPeriod.ts),
 * `automation-event-rate:<configPolicyId>:<itemKey>:<orgId>:<epochMinute>`;
 * past it the event is dropped (the next schedule slot covers the device, if the item
 * has a schedule). Without Redis the limit is not applied (logged): it guards
 * against floods, while the quiet period is what keeps a device from running
 * twice. With a quiet period of 0 every trigger runs: nothing is claimed, no
 * limit applies, and each occurrence has its devices from the start (`held`).
 *
 * Counters: covered and dropped occurrences per trigger and UTC day, a Redis
 * hash `automation-trigger-counters:<triggerKey>:<YYYY-MM-DD>` kept 8 days and
 * read for the last 7. They are not run rows, so a fleet of reconnects does
 * not flood run history. Best effort: a failed count is logged, never thrown.
 */
import { createHash } from 'node:crypto';
import { configPolicyOccurrenceSlotInstant } from '../jobs/configPolicyAutomationJobShapes';
import { AUTOMATION_LATEST_START_MINUTES } from './automationRunExecutionClaim';
import { getRedis } from './redis';
import { itemRunsHolding } from './configPolicyAutomationTriggerReads';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Event-started device runs per item, organization and minute (spec §4.B.5). */
export const AUTOMATION_EVENT_RUNS_PER_MINUTE = 60;
/** How long a day's trigger counters are kept; reads cover the last 7 days. */
const COUNTER_TTL_SECONDS = 8 * 24 * 60 * 60;
export const TRIGGER_COUNTER_DAYS = 7;

/**
 * How long after its time a slot may still be processed
 * (jobs/automationWorker.ts). A claim is of use until
 * no slot it could cover is accepted any more.
 */
const LATE_SLOT_MS = AUTOMATION_LATEST_START_MINUTES * MINUTE_MS;
/** The most claims kept per device, newest first. Only a period under about 11 minutes reaches it. */
const MAX_CLAIMS = 32;
/**
 * How often a claim is tried when another process changes the key in between.
 * Each lost try is another claim that got through, and a key holds no more
 * than MAX_CLAIMS, so running out of them means something is wrong.
 */
const CLAIM_ATTEMPTS = MAX_CLAIMS + 1;

/** Writes the claims when the stored value is still the one that was read ('' = none). */
const TAKE = `
if (redis.call('GET', KEYS[1]) or '') == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
  return 1
end
return 0`;

/** Takes one claim, exactly as this caller wrote it, out of the key. */
const RELEASE = `
local value = redis.call('GET', KEYS[1])
if not value then return 0 end
local kept, found = {}, false
for entry in string.gmatch(value, '[^,]+') do
  if entry == ARGV[1] then found = true else kept[#kept + 1] = entry end
end
if not found then return 0 end
if #kept == 0 then return redis.call('DEL', KEYS[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl > 0 then
  redis.call('SET', KEYS[1], table.concat(kept, ','), 'PX', ttl)
else
  redis.call('DEL', KEYS[1])
end
return 1`;

/** Takes every claim of one run out of the key. */
const RELEASE_RUN = `
local value = redis.call('GET', KEYS[1])
if not value then return 0 end
local kept, found = {}, false
for entry in string.gmatch(value, '[^,]+') do
  if entry == ARGV[1] or string.sub(entry, -(#ARGV[1] + 1)) == '|' .. ARGV[1] then found = true else kept[#kept + 1] = entry end
end
if not found then return 0 end
local ttl = redis.call('PTTL', KEYS[1])
if #kept > 0 and ttl > 0 then
  redis.call('SET', KEYS[1], table.concat(kept, ','), 'PX', ttl)
else
  redis.call('DEL', KEYS[1])
end
return 1`;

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
  /** 0 ⇒ every occurrence runs; nothing is read or written, and every device is `held`. */
  quietPeriodMinutes: number;
  /** The time of processing; an event's period starts here. */
  now?: Date;
}

/** One run's claim on a device: when it was triggered, and its id. */
interface Claim {
  at: number;
  runId: string;
}

const CLAIM_RE = /^(\d{1,15})\|(.+)$/;
const isOldForm = (value: string): boolean => !/[|,]/.test(value);
const entryOf = (claim: Claim): string => `${claim.at}|${claim.runId}`;

/** The claims a stored value holds; an entry that is not one is left out. */
function parseClaims(value: string): Claim[] {
  return value.split(',').flatMap((entry) => {
    const match = CLAIM_RE.exec(entry);
    return match ? [{ at: Number(match[1]), runId: match[2]! }] : [];
  });
}

/**
 * The claim of an old-form value (`<runId>` alone). It was written with the
 * period as its expiry, so it was processed that long before the expiry; the
 * start of that minute is its slot's time when it was processed at once. With
 * no expiry left it is dated 0 and covers nothing.
 */
function oldFormClaim(runId: string, expiresInMs: number, now: number, quietMs: number): Claim {
  const processedAt = now + expiresInMs - quietMs;
  return { at: expiresInMs > 0 ? Math.floor(processedAt / MINUTE_MS) * MINUTE_MS : 0, runId };
}

export interface AutomationDeviceClaim {
  /** The devices this run may act on, in the order given. */
  allowed: string[];
  /**
   * Of `allowed`, the devices for which nothing more has to be taken: this run
   * already had them (a replayed trigger, counted against the event rate limit
   * the first time), or the item has no quiet period, so there is neither a
   * claim nor a limit. The worker takes an event run slot for the others only.
   */
  held: string[];
  /** The devices another run of the item has, with that run's id. */
  covered: Array<{ deviceId: string; runId: string }>;
  /** Gives back the devices this call claimed (not those the run already had). Never throws. */
  release: () => Promise<void>;
}

/** Gives back the devices of a run that was closed before it started. Never throws. */
export async function releaseAutomationRunDevices(i: {
  configPolicyId: string; itemKey: string; runId: string; deviceIds: readonly string[];
}): Promise<void> {
  try {
    const pipeline = redisOrThrow().pipeline();
    for (const id of new Set(i.deviceIds)) pipeline.eval(RELEASE_RUN, 1, quietKey(i.configPolicyId, i.itemKey, id), i.runId);
    okResults(await pipeline.exec());
  } catch (err) {
    // The devices then stay covered for the rest of their period.
    console.error(`[AutomationQuietPeriod] could not give back the devices of run ${i.runId}`, err);
  }
}

export async function claimAutomationDevices(i: ClaimAutomationDevicesInput): Promise<AutomationDeviceClaim> {
  const deviceIds = [...new Set(i.deviceIds)];
  if (i.quietPeriodMinutes <= 0 || deviceIds.length === 0) {
    // No claim, no event run slot: the occurrence has its devices (`held`).
    return { allowed: deviceIds, held: [...deviceIds], covered: [], release: async () => {} };
  }
  const redis = redisOrThrow();
  const now = (i.now ?? new Date()).getTime();
  const at = configPolicyOccurrenceSlotInstant(i.occurrenceKey)?.getTime() ?? now;
  const quietMs = i.quietPeriodMinutes * MINUTE_MS;
  const mine: Claim = { at, runId: i.runId };
  const keyOf = (deviceId: string) => quietKey(i.configPolicyId, i.itemKey, deviceId);

  /** The devices this call wrote its claim for and still holds. */
  const claimed: string[] = [];
  const releaseIds = async (ids: readonly string[]): Promise<void> => {
    for (const id of ids) {
      try {
        await redis.eval(RELEASE, 1, keyOf(id), entryOf(mine));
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
    // Again only for a device whose key another process changed between the
    // read and the write.
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS && pending.length > 0; attempt++) {
      const values = await redis.mget(...pending.map(keyOf));
      const oldForm = pending.filter((_, n) => values[n] && isOldForm(values[n]!));
      const expiries = new Map<string, number>();
      if (oldForm.length > 0) {
        const reads = redis.pipeline();
        for (const id of oldForm) reads.pttl(keyOf(id));
        okResults(await reads.exec()).forEach((ms, n) => expiries.set(oldForm[n]!, Number(ms)));
      }

      const writes: Array<{ deviceId: string; seen: string; claims: Claim[] }> = [];
      pending.forEach((deviceId, n) => {
        const seen = values[n] ?? '';
        const stored = expiries.has(deviceId)
          ? [oldFormClaim(seen, expiries.get(deviceId)!, now, quietMs)]
          : parseClaims(seen);
        if (stored.some((claim) => claim.runId === i.runId)) {
          held.push(deviceId);
          return;
        }
        const covering = stored.filter((claim) => Math.abs(at - claim.at) < quietMs);
        if (covering.length > 0) {
          coveredBy.set(deviceId, covering.reduce((a, b) => (b.at > a.at ? b : a)).runId);
          return;
        }
        // Kept beside the new claim: those an accepted occurrence can still
        // lie within a period of. One dated far ahead (a wrong clock) goes too.
        const kept = stored
          .filter((claim) => Math.abs(now - claim.at) < quietMs + LATE_SLOT_MS)
          .sort((a, b) => a.at - b.at)
          .slice(-(MAX_CLAIMS - 1));
        writes.push({ deviceId, seen, claims: [...kept, mine].sort((a, b) => a.at - b.at) });
      });
      pending = [];
      if (writes.length === 0) break;

      const takes = redis.pipeline();
      for (const { deviceId, seen, claims } of writes) {
        const ttlMs = Math.max(0, claims.at(-1)!.at - now) + quietMs + LATE_SLOT_MS;
        takes.eval(TAKE, 1, keyOf(deviceId), seen, claims.map(entryOf).join(','), String(ttlMs));
      }
      let replies: Array<[Error | null, unknown]> | null;
      try {
        replies = await takes.exec();
      } catch (err) {
        // The writes may have been applied without the replies arriving: give them all back.
        claimed.push(...writes.map((write) => write.deviceId));
        throw err;
      }
      // Noted before a failed reply can throw, so that every write is given back.
      const lost: string[] = [];
      writes.forEach(({ deviceId }, n) => {
        const reply = replies?.[n];
        if (!reply || reply[0] || Number(reply[1]) === 1) claimed.push(deviceId);
        else lost.push(deviceId);
      });
      okResults(replies);
      pending = lost;
    }
    // Undecided is not covered: a device nobody runs must not be recorded as run.
    if (pending.length > 0) {
      throw new Error(`automation quiet period: the claims of ${pending.length} device(s) kept changing (policy=${i.configPolicyId}, item=${i.itemKey})`);
    }

    // A device newly claimed here stays covered by a run of this item that is
    // still running (its period ended before the run did), and by one of the
    // period whose key is gone.
    if (claimed.length > 0) {
      const running = await itemRunsHolding({
        configPolicyId: i.configPolicyId,
        itemKey: i.itemKey,
        excludeRunId: i.runId,
        excludeOccurrenceKey: i.occurrenceKey,
        deviceIds: [...claimed],
        at: new Date(at),
        quietMs,
        lateMs: LATE_SLOT_MS,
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

/**
 * Counts one event-started device run; false past the limit for this minute.
 * `orgId` is the organization the device is in: each one counts on its own, so
 * one customer's events never use up another's under a partner-wide policy.
 */
export async function takeAutomationEventRunSlot(
  configPolicyId: string,
  itemKey: string,
  orgId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const key = `automation-event-rate:${configPolicyId}:${itemKey}:${orgId}:${Math.floor(now.getTime() / MINUTE_MS)}`;
  // A flood guard, not a correctness check: when the count cannot be taken
  // the event runs (a quiet period still de-duplicates it), and the failure
  // is logged.
  const redis = getRedis();
  if (!redis) {
    console.warn(`[AutomationQuietPeriod] event rate limit not applied (policy=${configPolicyId}, item=${itemKey}, org=${orgId}): Redis is unavailable`);
    return true;
  }
  try {
    const [count] = okResults(await redis.pipeline().incr(key).expire(key, 120).exec());
    return Number(count) <= AUTOMATION_EVENT_RUNS_PER_MINUTE;
  } catch (err) {
    console.warn(`[AutomationQuietPeriod] event rate limit not applied (policy=${configPolicyId}, item=${itemKey}, org=${orgId}):`, err);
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
