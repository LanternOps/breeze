import { and, eq, inArray, lte, max, type SQL } from 'drizzle-orm';
import { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  devices,
  organizations,
  partnerExportConfigurationOrgState,
} from '../db/schema';
import { getRedis } from './redis';

/**
 * Which minutes a once-a-minute schedule scan answers for: its own, and the
 * ones no scan answered since the last one that ran through (a restart, Redis
 * away, a scan that took longer than a minute). A schedule that failed in a
 * scan keeps its own unanswered minutes, so that one broken policy does not
 * make every scan look back for all of them. At most SCHEDULE_LOOKBACK_MINUTES
 * back, so nothing starts hours late.
 *
 * The marks are only hints. Without them, or with older ones, the scan asks
 * again for minutes that were answered; the caller's own occurrence record says
 * that they were. (`createCronLookback` in services/cronDue.ts is the same idea
 * for the automation scan.)
 */
export const SCHEDULE_LOOKBACK_MINUTES = 15;
const MINUTE_MS = 60_000;
/** Longer than any look-back that could still read the marks. */
const MARK_SECONDS = 60 * 60;
const markKey = (scan: string): string => `schedule-scan-complete:${scan}`;
/** Schedule id to its oldest unanswered minute. */
const owedKey = (scan: string): string => `schedule-scan-owed:${scan}`;
const minuteOf = (date: Date): number => Math.floor(date.getTime() / MINUTE_MS);

/** The minutes a schedule is asked about, newest first: `now` for the scan's own, and the start of each one before it. */
export type ScanMinutes = (scheduleId: string) => readonly Date[];

export async function openScheduleScan(scan: string, now: Date): Promise<ScanMinutes> {
  const own = minuteOf(now);
  const since = (minute: number) => Math.min(SCHEDULE_LOOKBACK_MINUTES, Math.max(0, own - minute));
  let back = SCHEDULE_LOOKBACK_MINUTES;
  let owed: Record<string, string> = {};
  try {
    const redis = getRedis();
    const mark = Number(await redis?.get(markKey(scan)) ?? Number.NaN);
    owed = await redis?.hgetall(owedKey(scan)) ?? {};
    // Last: without the owed minutes the scan looks back for every schedule.
    if (Number.isInteger(mark)) back = since(mark + 1);
  } catch (error) {
    console.error(`[ScheduleLookback] Could not read the marks of ${scan}; looking back ${back} minutes:`, error);
  }
  return (scheduleId) => {
    const oldest = Number(owed[scheduleId] ?? Number.NaN);
    const minutes = Math.max(back, Number.isInteger(oldest) ? since(oldest) : 0);
    return Array.from({ length: minutes + 1 }, (_, n) => (n === 0 ? now : new Date((own - n) * MINUTE_MS)));
  };
}

/** Call when the scan at `now` has gone through every schedule. `failed` are asked again by the next ones. Never throws. */
export async function closeScheduleScan(scan: string, now: Date, minutes: ScanMinutes, failed: readonly string[]): Promise<void> {
  try {
    const redis = getRedis();
    if (!redis) return;
    const write = redis.multi().set(markKey(scan), String(minuteOf(now)), 'EX', MARK_SECONDS).del(owedKey(scan));
    if (failed.length > 0) {
      write.hset(owedKey(scan), Object.fromEntries(failed.map((id) => [id, String(minuteOf(minutes(id).at(-1)!))])));
      write.expire(owedKey(scan), MARK_SECONDS);
    }
    await write.exec();
  } catch (error) {
    console.error(`[ScheduleLookback] Could not note the scan of ${scan}:`, error);
  }
}

/** True for a minute before the scan's own: its occurrence is caught up, not on time. */
export function isLateSlot(slot: Date, now: Date): boolean {
  return minuteOf(slot) < minuteOf(now);
}

/**
 * When a configuration policy's feature last changed: the policy, the link
 * that carries the settings, or its newest assignment. A slot from before that
 * is not caught up. Somebody who sets a schedule to 10:00 at 10:05 means the
 * next one. Runs in the caller's DB context; null for a policy that is gone.
 */
export async function policyFeatureChangedAt(
  configPolicyId: string,
  featureType: (typeof configPolicyEffectiveFeatureLinks.featureType.enumValues)[number],
): Promise<Date | null> {
  const [policy] = await db
    .select({ policyAt: configurationPolicies.updatedAt, linkAt: configPolicyEffectiveFeatureLinks.updatedAt })
    .from(configurationPolicies)
    .innerJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, featureType),
    ))
    .where(eq(configurationPolicies.id, configPolicyId))
    .limit(1);
  if (!policy) return null;
  const [assignment] = await db
    .select({ at: max(configPolicyAssignments.createdAt) })
    .from(configPolicyAssignments)
    .where(eq(configPolicyAssignments.configPolicyId, configPolicyId));
  return new Date(Math.max(policy.policyAt.getTime(), policy.linkAt.getTime(), assignment?.at?.getTime() ?? 0));
}

/**
 * When the configuration policies that reach any of these organizations last
 * changed, by the clock the database keeps for each organization: a trigger sets
 * it on every write to a policy, its links, settings and assignments, a delete
 * included, which leaves nothing else to read. Null when an organization has no
 * clock, or there is no organization: then it is not known. Runs in the caller's
 * DB context.
 */
export async function orgConfigurationChangedAt(which: SQL): Promise<Date | null> {
  const rows = await db
    .select({ at: partnerExportConfigurationOrgState.updatedAt })
    .from(organizations)
    .leftJoin(partnerExportConfigurationOrgState, and(
      eq(partnerExportConfigurationOrgState.orgId, organizations.id),
      eq(partnerExportConfigurationOrgState.resource, 'configuration-policies'),
    ))
    .where(which);
  if (rows.length === 0 || rows.some((row) => !row.at)) return null;
  return new Date(Math.max(...rows.map((row) => row.at!.getTime())));
}

/**
 * True for a device that is where it was at that time: a trigger notes on the
 * row when its site, organization, role or tags last changed. It notes a new
 * name or operating system version as well, so such a device can miss an
 * occurrence that is made up for; it never gets one that was not meant for it.
 */
export const deviceInPlaceSince = (since: Date): SQL => lte(devices.partnerExportUpdatedAt, since);

/** Of these devices, the ones that are where they were at that time. Runs in the caller's DB context. */
export async function devicesInPlaceSince(deviceIds: readonly string[], since: Date): Promise<string[]> {
  if (deviceIds.length === 0) return [];
  const rows = await db.select({ id: devices.id }).from(devices).where(and(inArray(devices.id, [...deviceIds]), deviceInPlaceSince(since)));
  const inPlace = new Set(rows.map((row) => row.id));
  return deviceIds.filter((id) => inPlace.has(id));
}
