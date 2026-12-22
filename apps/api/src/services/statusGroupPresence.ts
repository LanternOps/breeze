/**
 * Per-organization knowledge that no dynamic group can use a device's status
 * (#13956), kept in Redis so every API and worker process shares it.
 *
 * Every `devices.status` writer requests a group re-evaluation with
 * `changedFields: ['status']`. In an organization where no dynamic group's
 * rule uses status, that job reads the device, finds no candidate group and
 * changes nothing, but it still costs a job and a system transaction. When a
 * fleet comes online together that is one of each per device. The queue
 * (`jobs/deviceGroupJobs.ts`) uses what this module records to skip both.
 *
 * WHAT IS RECORDED. Three keys per organization:
 *   - a generation token, replaced on every invalidation;
 *   - an absence marker holding the generation it was learned under, set by a
 *     re-evaluation job whose own query found no dynamic group of the
 *     organization (or of its partner) whose stored field list contains
 *     `status` or is empty. That is a superset of the candidate groups a
 *     status change evaluates (`evaluateDeviceGroupMemberships`);
 *   - the whole-group evaluations in flight for the organization (a sorted
 *     set of evaluation ids scored by when each entry lapses).
 * Absence is known only while the marker equals the current generation, no
 * evaluation is in flight, and the marker is younger than
 * `STATUS_GROUP_ABSENCE_TTL_MS`.
 *
 * WHY A SKIP IS SAFE. A skipped transition is one whose device was not
 * evaluated against some status group. Only a group with a rule can use
 * status (the absence query requires `filter_conditions IS NOT NULL`), and
 * every save that gives a dynamic group a rule, or changes its rule, its site
 * or its type to dynamic, is followed by a whole evaluation of the group:
 * inline for org groups (`evaluateGroupMembership`), queued after commit for
 * partner groups (`evaluatePartnerGroupForOrg`, per organization). Each calls
 * `beginStatusGroupEvaluation` inside its transaction BEFORE it reads any
 * device, which replaces the generation and enters the in-flight set; once
 * the transaction ends (commit or rollback) the generation is replaced again
 * and the entry leaves the set, in that order. So:
 *   - a transition checked after the evaluation began finds it in flight, or
 *     finds a generation no marker learned before the commit carries: it is
 *     queued, as before #13956;
 *   - a transition checked before the evaluation began had already committed
 *     (the check runs after the writer's commit), so the evaluation's device
 *     read includes it;
 *   - a job that queried before the group committed records absence under a
 *     generation that the end of the evaluation replaces, and nothing
 *     believes it in between, because the evaluation is in flight.
 * A job reads the generation BEFORE its transaction and records absence only
 * under that generation, so absence learned from a snapshot older than an
 * invalidation is never believed.
 *
 * THE BOUND. A writer that adds a status group without such an evaluation,
 * a change to which partner groups an organization can join (its type or its
 * partner), or an evaluation still open after `IN_FLIGHT_TTL_MS`, is not
 * covered by the above. A marker set before such a change stops being
 * believed `STATUS_GROUP_ABSENCE_TTL_MS` after it was set; a transition
 * skipped in that window is caught up by the group's next whole evaluation
 * (for org groups the pending backstop and the status backstop, which
 * re-evaluates a status group not evaluated within about an hour; for
 * partner groups the 6-hourly partner sweep).
 *
 * FAILURE. Any Redis error, or no Redis, answers "not known absent", which
 * queues the job exactly as before. A failed invalidation (including one
 * skipped because Redis is marked unavailable) or a failed clear is
 * reported: until the marker expires, transitions in that organization may
 * be skipped.
 */
import { randomUUID } from 'node:crypto';

import type Redis from 'ioredis';

import * as dbModule from '../db';
import { getRedis } from './redis';
import { captureException } from './sentry';

/** How long a recorded absence is believed without any invalidation. */
export const STATUS_GROUP_ABSENCE_TTL_MS = 60_000;

/**
 * How long a whole-group evaluation counts as in flight if its end is never
 * recorded (a crashed process, a failed Redis call). Longer than any group
 * evaluation transaction is expected to stay open.
 */
export const IN_FLIGHT_TTL_MS = 15 * 60_000;

/**
 * How long a generation lives once written. Only bounds how long an idle
 * organization's key stays in Redis: an expired generation is replaced by a
 * new token, which no marker matches.
 */
const GENERATION_TTL_SECONDS = 24 * 60 * 60;

const generationKey = (orgId: string) => `breeze:device-groups:status-generation:${orgId}`;
const absenceKey = (orgId: string) => `breeze:device-groups:status-absent:${orgId}`;
const inFlightKey = (orgId: string) => `breeze:device-groups:status-evaluating:${orgId}`;

const lastLoggedAt = new Map<string, number>();
/** At most once a minute per message: a Redis outage would otherwise log once per status change. */
function throttled(key: string): boolean {
  const now = Date.now();
  if (now - (lastLoggedAt.get(key) ?? 0) < 60_000) return true;
  lastLoggedAt.set(key, now);
  return false;
}

/** A degraded read or record: the caller falls back to the old behaviour. */
function warn(key: string, message: string, error: unknown): void {
  if (throttled(key)) return;
  console.warn(`[StatusGroupPresence] ${message}:`, error);
}

/** A failure that can leave a recorded absence believed for up to the TTL. */
function report(key: string, orgId: string, message: string, error: unknown): void {
  if (throttled(key)) return;
  console.error(`[StatusGroupPresence] ${message} (org ${orgId}); a recorded absence may stand for up to ${STATUS_GROUP_ABSENCE_TTL_MS} ms:`, error);
  captureException(error, undefined, { org_id: orgId }, { fingerprint: [`status-group-presence-${key}`] });
}

/** `getRedis()` itself can throw (bad configuration): treated like no Redis. */
function redisOrNull(): Redis | null {
  try {
    return getRedis();
  } catch (error) {
    warn('client', 'Redis client unavailable', error);
    return null;
  }
}

interface PresenceRead { generation: string | null; absent: boolean }

/** Run a MULTI; an aborted one (null EXEC) or a failed command is an error, never an empty success. */
async function execAtomic(batch: ReturnType<Redis['multi']>): Promise<Array<[Error | null, unknown]>> {
  const results = await batch.exec();
  if (!results) throw new Error('Redis MULTI was aborted (EXEC returned null)');
  for (const [error] of results) if (error) throw error;
  return results;
}

/**
 * The generation, the marker and the in-flight count in ONE atomic read. A
 * plain pipeline is not enough: another client's MULTI (an evaluation's end,
 * which replaces the generation and leaves the in-flight set) could run
 * between the MGET and the ZCOUNT, so the check would pair the old generation
 * and marker with the new, empty in-flight set and believe an obsolete absence.
 */
async function readPresence(redis: Redis, orgId: string): Promise<PresenceRead> {
  const results = await execAtomic(redis.multi()
    .mget(generationKey(orgId), absenceKey(orgId))
    .zcount(inFlightKey(orgId), Date.now(), '+inf'));
  const [generation, marker] = results[0]![1] as Array<string | null>;
  const inFlight = Number(results[1]![1]);
  return {
    generation: generation ?? null,
    absent: !!generation && marker === generation && inFlight === 0,
  };
}

/**
 * True only when a job learned, under the organization's current generation,
 * within the TTL and with no whole-group evaluation in flight, that no
 * dynamic group there can use status. Never throws.
 */
export async function statusGroupsKnownAbsent(orgId: string): Promise<boolean> {
  try {
    const redis = redisOrNull();
    if (!redis) return false;
    return (await readPresence(redis, orgId)).absent;
  } catch (error) {
    warn('read', 'presence read failed; queueing the status re-evaluation', error);
    return false;
  }
}

export interface StatusGroupPresence {
  /** The generation to record an absence under, read before the job's query. */
  generation: string;
  absent: boolean;
}

/**
 * The organization's current generation (minted when there is none) and
 * whether absence is known under it. Null when Redis is unavailable or fails;
 * the caller then neither skips nor records. Never throws.
 */
export async function readStatusGroupPresence(orgId: string): Promise<StatusGroupPresence | null> {
  try {
    const redis = redisOrNull();
    if (!redis) return null;
    const read = await readPresence(redis, orgId);
    if (read.generation) return { generation: read.generation, absent: read.absent };
    await redis.set(generationKey(orgId), randomUUID(), 'EX', GENERATION_TTL_SECONDS, 'NX');
    // Whichever token won (ours, or a concurrent invalidation's).
    const current = await redis.get(generationKey(orgId));
    return current ? { generation: current, absent: false } : null;
  } catch (error) {
    warn('read', 'presence read failed; evaluating the job as before', error);
    return null;
  }
}

/** Record that a job's query, made under `generation`, found no status group. Never throws. */
export async function recordStatusGroupsAbsent(orgId: string, generation: string): Promise<void> {
  try {
    const redis = redisOrNull();
    if (!redis) return;
    await redis.set(absenceKey(orgId), generation, 'PX', STATUS_GROUP_ABSENCE_TTL_MS);
  } catch (error) {
    warn('record', 'recording absence failed', error);
  }
}

/** Drop a recorded absence that a job found to be wrong. Never throws; a failure is reported. */
export async function forgetStatusGroupsAbsent(orgId: string): Promise<void> {
  try {
    const redis = redisOrNull();
    if (!redis) {
      report('forget', orgId, 'could not clear a wrong absence: Redis unavailable', new Error('Redis unavailable'));
      return;
    }
    await redis.del(absenceKey(orgId));
  } catch (error) {
    report('forget', orgId, 'clearing a wrong absence failed', error);
  }
}

/**
 * Replace the organization's generation, so no marker recorded so far is
 * believed. Never throws; a failure is reported.
 */
export async function invalidateStatusGroupPresence(orgId: string): Promise<void> {
  try {
    const redis = redisOrNull();
    if (!redis) {
      report('invalidate', orgId, 'invalidation skipped: Redis unavailable', new Error('Redis unavailable'));
      return;
    }
    await redis.set(generationKey(orgId), randomUUID(), 'EX', GENERATION_TTL_SECONDS);
  } catch (error) {
    report('invalidate', orgId, 'invalidation failed', error);
  }
}

async function endEvaluation(orgId: string, evaluationId: string): Promise<void> {
  try {
    const redis = redisOrNull();
    if (!redis) {
      report('invalidate', orgId, 'end of evaluation not recorded: Redis unavailable', new Error('Redis unavailable'));
      return;
    }
    // In this order: the new generation is in place before the evaluation
    // stops counting as in flight.
    await execAtomic(redis.multi()
      .set(generationKey(orgId), randomUUID(), 'EX', GENERATION_TTL_SECONDS)
      .zrem(inFlightKey(orgId), evaluationId));
  } catch (error) {
    report('invalidate', orgId, 'end of evaluation not recorded', error);
  }
}

/**
 * For a whole-group evaluation of a dynamic group with a rule, inside its
 * transaction and BEFORE it reads any device: replace the generation and
 * count the evaluation as in flight until its outermost transaction ends
 * (see the module header). Never throws.
 */
export async function beginStatusGroupEvaluation(orgId: string): Promise<void> {
  const evaluationId = randomUUID();
  try {
    dbModule.runAfterDbContextExit('statusGroupPresence.endEvaluation', () => endEvaluation(orgId, evaluationId));
  } catch (error) {
    report('invalidate', orgId, 'could not register the end of the evaluation', error);
  }
  try {
    const redis = redisOrNull();
    if (!redis) {
      report('invalidate', orgId, 'invalidation skipped: Redis unavailable', new Error('Redis unavailable'));
      return;
    }
    const now = Date.now();
    await execAtomic(redis.multi()
      .set(generationKey(orgId), randomUUID(), 'EX', GENERATION_TTL_SECONDS)
      .zremrangebyscore(inFlightKey(orgId), '-inf', now)
      .zadd(inFlightKey(orgId), now + IN_FLIGHT_TTL_MS, evaluationId)
      .pexpire(inFlightKey(orgId), IN_FLIGHT_TTL_MS));
  } catch (error) {
    report('invalidate', orgId, 'invalidation failed', error);
  }
}
