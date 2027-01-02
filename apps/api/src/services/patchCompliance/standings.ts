import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { devicePatchCompliance, devices } from '../../db/schema';
import type { DeviceRingFacts, GroupStanding } from './ringCompliance';

/**
 * A group with an older scan than this has no recent data. Agents scan every 24 hours
 * by default and every 7 days at most, so a healthy device never gets here.
 */
export const PATCH_SCAN_MAX_AGE_DAYS = 10;

/**
 * The state of a group of updates, from the dates of its row and the current time: a
 * deadline that passes shows at once, without a job. Only for a judged device.
 */
function groupStandingSql(group: 'os' | 'thirdParty'): SQL<GroupStanding> {
  const t = devicePatchCompliance;
  const [covered, scannedAt, dueAt] = group === 'os'
    ? [t.osCovered, t.osScannedAt, t.osDueAt]
    : [t.thirdPartyCovered, t.thirdPartyScannedAt, t.thirdPartyDueAt];
  return sql<GroupStanding>`CASE
    WHEN NOT ${covered} THEN 'not-covered'
    WHEN ${scannedAt} IS NULL THEN 'never-scanned'
    WHEN ${scannedAt} < now() - make_interval(days => ${PATCH_SCAN_MAX_AGE_DAYS}) THEN 'no-recent-data'
    WHEN ${dueAt} <= now() THEN 'overdue'
    WHEN ${dueAt} IS NOT NULL THEN 'within-deadline'
    ELSE 'up-to-date' END`;
}

/**
 * One small row per device that matches `population` (conditions on `devices`), read in
 * the caller's DB context. `ringId` keeps the devices that were judged against that ring.
 */
export async function loadDeviceRingFacts(population: readonly SQL[], ringId?: string): Promise<DeviceRingFacts[]> {
  const t = devicePatchCompliance;
  return db
    .select({
      deviceId: devices.id,
      pendingReboot: devices.pendingReboot,
      judged: sql<boolean>`${t.evaluatedAt} IS NOT NULL`,
      ringId: t.ringId,
      os: groupStandingSql('os'),
      thirdParty: groupStandingSql('thirdParty'),
      osDueAt: t.osDueAt,
      thirdPartyDueAt: t.thirdPartyDueAt,
      osAwaiting: t.osAwaiting,
      thirdPartyAwaiting: t.thirdPartyAwaiting,
      exceptions: t.exceptions,
    })
    .from(devices)
    .leftJoin(t, eq(t.deviceId, devices.id))
    .where(and(...population, ringId ? eq(t.ringId, ringId) : undefined));
}
