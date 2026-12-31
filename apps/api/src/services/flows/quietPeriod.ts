/**
 * #13824 B2a (spec §4.B.5) — a device runs at most once per quiet period for
 * one v2 flow, whichever trigger started the run, and a flow starts at most 60
 * event runs a minute. A v1 flow has neither (its quiet period is 0).
 *
 * One Redis key per (flow, organization, device) names the run that has the
 * device: `flow-quiet:<flowId>:<orgId>:<deviceId>` = `<claimed at, ms>|<token>`.
 * The token is the run's dedupe key, which is known before the run row exists,
 * so a redelivered event, a retried slice and a later step of the same run all
 * meet their own claim and pass. Another run is told the device is covered
 * while the period lasts, and after it for as long as the run that holds the
 * device is still active. The key outlives the period for that second question.
 * A device this call newly claimed is looked up in the run rows too
 * (`flowRunsHoldingDevices`), so a run of the period still has it when its key
 * is gone.
 *
 * Redis decides ties (`SET NX`, then compare-and-set for a takeover), so a
 * device is never given to two runs. With Redis unavailable a claim throws and
 * nothing runs on a guess: an event is redelivered, a step fails before it
 * dispatches anything.
 */
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { assertOutsideHeldDbContextSafe } from '../rate-limit';
import { getRedis } from '../redis';
import { activeRunTokens, flowRunsHoldingDevices } from './runStore';

const MINUTE_MS = 60_000;
/**
 * How long past its period a claim is kept to ask whether its run is still
 * active. A run can wait a day at a time and park for approval; past a week a
 * run no longer holds a device.
 */
const ACTIVE_HOLD_MS = 7 * 24 * 60 * MINUTE_MS;

/** Event-started runs per flow, organization and minute (spec §4.B.5). */
export const EVENT_RUNS_PER_MINUTE = 60;

/** Sets the claim when the stored value is still the one that was read ('' = none). */
const TAKE_OVER = `
if (redis.call('GET', KEYS[1]) or '') == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
  return 1
end
return 0`;

/** Deletes the claim only while it is the one this caller wrote. */
const RELEASE = `
if (redis.call('GET', KEYS[1]) or '') == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

export interface ClaimFlowDevicesInput {
  flowId: string;
  orgId: string;
  /** The claiming run's `dedupe_key`. */
  token: string;
  deviceIds: readonly string[];
  /** 0 ⇒ every occurrence runs; nothing is read or written. */
  quietMinutes: number;
  /** When the claiming run was triggered; its quiet period starts here. */
  now?: Date;
}

export interface FlowDeviceClaim {
  /** The devices this run may act on, in the order given. */
  allowed: string[];
  /** The devices another run of the flow has, with that run's dedupe key. */
  covered: Array<{ deviceId: string; by: string }>;
  /** Gives back the devices this call claimed (not those the run already had). Never throws. */
  release: () => Promise<void>;
}

function redisOrThrow() {
  const redis = getRedis();
  if (!redis) throw new Error('flow quiet period: Redis is unavailable');
  return redis;
}

const keyOf = (i: Pick<ClaimFlowDevicesInput, 'flowId' | 'orgId'>, deviceId: string): string =>
  `flow-quiet:${i.flowId}:${i.orgId}:${deviceId.toLowerCase()}`;

function parseHolder(value: string): { at: number; token: string } {
  const sep = value.indexOf('|');
  const at = Number(value.slice(0, sep));
  return { at: Number.isFinite(at) ? at : 0, token: value.slice(sep + 1) };
}

function okResults(results: Array<[Error | null, unknown]> | null): unknown[] {
  if (!results) throw new Error('flow quiet period: Redis returned no result');
  return results.map(([err, value]) => {
    if (err) throw err;
    return value;
  });
}

export async function claimFlowDevices(i: ClaimFlowDevicesInput): Promise<FlowDeviceClaim> {
  const deviceIds = [...new Set(i.deviceIds)];
  if (i.quietMinutes <= 0 || deviceIds.length === 0) {
    return { allowed: [...deviceIds], covered: [], release: async () => {} };
  }
  assertOutsideHeldDbContextSafe('flow-quiet:claim');
  const redis = redisOrThrow();
  const now = (i.now ?? new Date()).getTime();
  const quietMs = i.quietMinutes * MINUTE_MS;
  const ttlMs = quietMs + ACTIVE_HOLD_MS;
  const mine = `${now}|${i.token}`;

  const pipeline = redis.pipeline();
  for (const id of deviceIds) pipeline.set(keyOf(i, id), mine, 'PX', ttlMs, 'NX');
  const set = await pipeline.exec();
  const claimed = deviceIds.filter((_, n) => set?.[n]?.[1] === 'OK');
  const conflicts = deviceIds.filter((_, n) => set?.[n]?.[1] !== 'OK');

  const coveredBy = new Map<string, string>();
  const giveBack = async (ids: readonly string[]): Promise<void> => {
    for (const id of ids) {
      try {
        await redis.eval(RELEASE, 1, keyOf(i, id), mine);
      } catch (err) {
        // The device then stays covered for the rest of its period.
        console.error(`[flows] quiet-period release failed (flow=${i.flowId}, org=${i.orgId}, device=${id})`, err);
      }
    }
  };
  const release = (): Promise<void> => giveBack(claimed);

  try {
    okResults(set);
    if (conflicts.length > 0) {
      const values = await redis.mget(...conflicts.map((id) => keyOf(i, id)));
      const held = conflicts.map((deviceId, n) => ({ deviceId, value: values[n] ?? '', ...parseHolder(values[n] ?? '') }));
      const others = held.filter((h) => h.value === '' || h.token !== i.token);
      const expired = others.filter((h) => h.value === '' || now - h.at >= quietMs);
      for (const h of others) if (!expired.includes(h)) coveredBy.set(h.deviceId, h.token);

      const tokens = [...new Set(expired.filter((h) => h.value !== '').map((h) => h.token))];
      const active = tokens.length === 0 ? new Set<string>() : await runOutsideDbContext(() => withSystemDbAccessContext(
        () => activeRunTokens(i.flowId, i.orgId, tokens),
        'flows.quietPeriod.activeRuns',
      ));
      const free = expired.filter((h) => h.value === '' || !active.has(h.token));
      for (const h of expired) if (!free.includes(h)) coveredBy.set(h.deviceId, h.token);
      if (free.length > 0) {
        const takeovers = redis.pipeline();
        for (const h of free) takeovers.eval(TAKE_OVER, 1, keyOf(i, h.deviceId), h.value, mine, String(ttlMs));
        const taken = await takeovers.exec();
        // Note every device taken before a failed reply can throw, so it is given back.
        free.forEach((h, n) => { if (Number(taken?.[n]?.[1]) === 1) claimed.push(h.deviceId); });
        okResults(taken).forEach((ok, n) => {
          // Another run took it between the read and the write.
          if (Number(ok) !== 1) coveredBy.set(free[n]!.deviceId, 'another run');
        });
      }
    }
    if (claimed.length > 0) {
      const holds = await runOutsideDbContext(() => withSystemDbAccessContext(
        () => flowRunsHoldingDevices({
          flowId: i.flowId,
          orgId: i.orgId,
          excludeToken: i.token,
          deviceIds: claimed,
          since: new Date(now - quietMs),
          activeSince: new Date(now - ttlMs),
        }),
        'flows.quietPeriod.runsHolding',
      ));
      const holderOf = new Map<string, string>();
      for (const hold of holds) {
        const firedAt = hold.firedAt === null ? Number.NaN : Date.parse(hold.firedAt);
        const at = Number.isFinite(firedAt) ? Math.min(firedAt, hold.createdAt.getTime()) : hold.createdAt.getTime();
        if (hold.active || now - at < quietMs) holderOf.set(hold.deviceId, hold.token);
      }
      const held = claimed.filter((id) => holderOf.has(id.toLowerCase()));
      if (held.length > 0) {
        claimed.splice(0, claimed.length, ...claimed.filter((id) => !holderOf.has(id.toLowerCase())));
        await giveBack(held);
        for (const id of held) coveredBy.set(id, holderOf.get(id.toLowerCase())!);
      }
    }
  } catch (err) {
    // Undecided: nothing will run on this claim, so it must not cover anything.
    await release();
    throw err;
  }

  return {
    allowed: deviceIds.filter((id) => !coveredBy.has(id)),
    covered: deviceIds.filter((id) => coveredBy.has(id)).map((deviceId) => ({ deviceId, by: coveredBy.get(deviceId)! })),
    release,
  };
}

/** Counts one event-started run; false past the limit for this minute. Per organization, so one customer's events never use up another's. */
export async function takeFlowEventRunSlot(flowId: string, orgId: string, now: Date = new Date()): Promise<boolean> {
  assertOutsideHeldDbContextSafe('flow-event-rate:take');
  const key = `flow-event-rate:${flowId}:${orgId}:${Math.floor(now.getTime() / MINUTE_MS)}`;
  const [count] = okResults(await redisOrThrow().pipeline().incr(key).expire(key, 120).exec());
  return Number(count) <= EVENT_RUNS_PER_MINUTE;
}
