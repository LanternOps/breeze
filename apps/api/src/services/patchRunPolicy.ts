import { and, eq, gt, inArray, isNull, lte, max, or } from 'drizzle-orm';
import { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  deviceGroupMemberships,
  deviceGroups,
  devices,
  groupMembershipLog,
  organizations,
  partners,
  type patchJobs,
  sites,
} from '../db/schema';
import { resolvePatchPolicyWinnersForDevices } from './featureConfigResolver';
import { deviceInPlaceSince, orgConfigurationChangedAt, policyFeatureChangedAt } from './scheduleLookback';

/**
 * Whether a patch run that is late, or is queued again, is still what its
 * configuration policy asks for. A run on time is not asked: the scheduler, or
 * the person who made it, has just decided.
 *
 * Not seen here: a device that moved to another site or organization, or whose
 * role changed. For a missed minute, `devicesUnchangedSince` sees it.
 */
type PatchRun = Pick<typeof patchJobs.$inferSelect, 'scheduledAt' | 'createdAt' | 'configPolicyId' | 'targets'>;

/** A run the schedule made, not a person. */
export function isScheduledOccurrence(run: Pick<PatchRun, 'targets'>): boolean {
  return typeof (run.targets as { scheduleOccurrenceKey?: unknown } | null)?.scheduleOccurrenceKey === 'string';
}

/**
 * A run's own time. For an occurrence of a schedule it is the scheduled minute,
 * also when the row was made late. For a run a person made it is `scheduled_at`,
 * but never before the row was made: a caller may name a time already past to
 * mean "now". `PATCH_RUN_TIME_SQL` is the same rule for a query.
 */
export function patchRunTime(run: Pick<PatchRun, 'scheduledAt' | 'createdAt' | 'targets'>): Date | null {
  if (run.scheduledAt && isScheduledOccurrence(run)) return new Date(run.scheduledAt);
  const times = [run.scheduledAt, run.createdAt].flatMap((at) => (at ? [new Date(at).getTime()] : []));
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}

/**
 * Asked before a run is queued again: its policy is active, assigned (for an
 * occurrence), and as it was at the run's time. A run without a policy is a
 * person's request for named devices, and stands for as long as it may start.
 */
export async function patchRunPolicyStands(run: PatchRun): Promise<boolean> {
  if (!run.configPolicyId) return true;
  const [policy] = await db
    .select({ status: configurationPolicies.status })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, run.configPolicyId))
    .limit(1);
  if (policy?.status !== 'active') return false;
  if (isScheduledOccurrence(run)) {
    const [assignment] = await db
      .select({ id: configPolicyAssignments.id })
      .from(configPolicyAssignments)
      .where(eq(configPolicyAssignments.configPolicyId, run.configPolicyId))
      .limit(1);
    if (!assignment) return false;
  }
  const changedAt = await policyFeatureChangedAt(run.configPolicyId, 'patch');
  const runAt = patchRunTime(run);
  return changedAt !== null && runAt !== null && changedAt <= runAt;
}

/**
 * Whether the device takes its patch settings from this policy now. A device
 * that no policy wins does not: the scheduler keeps it only for a policy without
 * a settings row, and it writes that row at every start.
 */
export async function devicePatchPolicyIs(deviceId: string, configPolicyId: string): Promise<boolean> {
  return (await resolvePatchPolicyWinnersForDevices([deviceId])).get(deviceId)?.configPolicyId === configPolicyId;
}

/**
 * The newest change to what decides the patch policy of a device of this
 * organization: any configuration policy of its own or its partner's, disabled
 * ones included, with its links and assignments. A closer policy that applied at a
 * scheduled minute and does not now would have kept its devices out of the
 * broader policy's run. The organization's configuration clock also has what left
 * no row: a deleted policy, a removed link or assignment. Null when it is not known.
 */
export async function patchPoliciesChangedAt(orgId: string): Promise<Date | null> {
  const clock = await orgConfigurationChangedAt(eq(organizations.id, orgId));
  if (!clock) return null;
  const [partner] = await db.select({ id: organizations.partnerId }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
  const reaching = or(
    eq(configurationPolicies.orgId, orgId),
    partner?.id ? and(isNull(configurationPolicies.orgId), eq(configurationPolicies.partnerId, partner.id)) : undefined,
  );
  const [changed] = await db
    .select({
      policyAt: max(configurationPolicies.updatedAt),
      linkAt: max(configPolicyEffectiveFeatureLinks.updatedAt),
      assignmentAt: max(configPolicyAssignments.createdAt),
    })
    .from(configurationPolicies)
    .innerJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, 'patch'),
    ))
    .leftJoin(configPolicyAssignments, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
    .where(reaching);
  const times = [clock, changed?.policyAt, changed?.linkAt, changed?.assignmentAt].flatMap((at) => (at ? [at.getTime()] : []));
  return new Date(Math.max(...times));
}

/**
 * The devices for which a missed minute can be made up: enrolled by then, in the
 * same place and device groups since, and with no change to the site, organization or
 * partner that names the time zone of the schedule.
 */
export async function devicesUnchangedSince(deviceIds: readonly string[], since: Date): Promise<Set<string>> {
  if (deviceIds.length === 0) return new Set();
  const ids = [...deviceIds];
  const rows = await db
    .select({ id: devices.id, orgId: devices.orgId, partnerId: organizations.partnerId })
    .from(devices)
    .innerJoin(organizations, eq(devices.orgId, organizations.id))
    .leftJoin(partners, eq(organizations.partnerId, partners.id))
    .leftJoin(sites, eq(devices.siteId, sites.id))
    .where(and(
      inArray(devices.id, ids),
      lte(devices.enrolledAt, since),
      deviceInPlaceSince(since),
      lte(organizations.updatedAt, since),
      or(isNull(partners.id), lte(partners.updatedAt, since)),
      or(isNull(sites.id), lte(sites.updatedAt, since)),
    ));
  const unchanged = new Set(rows.map((row) => row.id));
  if (unchanged.size === 0) return unchanged;
  const joined = await db
    .select({ deviceId: deviceGroupMemberships.deviceId })
    .from(deviceGroupMemberships)
    .where(and(inArray(deviceGroupMemberships.deviceId, ids), gt(deviceGroupMemberships.addedAt, since)));
  // By group: the log has no index on the device alone.
  const logged = await db
    .select({ deviceId: groupMembershipLog.deviceId })
    .from(groupMembershipLog)
    .innerJoin(deviceGroups, eq(groupMembershipLog.groupId, deviceGroups.id))
    .where(and(
      or(
        inArray(deviceGroups.orgId, [...new Set(rows.map((row) => row.orgId))]),
        inArray(deviceGroups.partnerId, [...new Set(rows.map((row) => row.partnerId))]),
      ),
      inArray(groupMembershipLog.deviceId, ids),
      gt(groupMembershipLog.createdAt, since),
    ));
  for (const { deviceId } of [...joined, ...logged]) unchanged.delete(deviceId);
  return unchanged;
}

