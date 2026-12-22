/**
 * The device groups one device is in, for one viewer (#14588,
 * `GET /devices/:id/groups`): whether jobs aimed at each group run on the
 * device, and where the device stands in a reviewed group's review list.
 *
 * It adds no rule of its own. `jobs` is the answer of the reader every job
 * uses (`executionGroupsForDevice`), judged as a job aimed at the group is.
 * `admissionState` is the review list's answer for the device
 * (`deviceAdmissionState`). Which groups the viewer gets follows the group
 * routes' owner and site checks.
 *
 * An organization user gets a partner-wide group that holds the device by
 * name, type and owner only: its review belongs to the partner. The two other
 * fields are null for every such group, so the row is the same whether or not
 * the group is reviewed, and a group with only a decision about the device is
 * left out.
 *
 * Runs in the request's DB access context. The caller has checked the viewer's
 * access to the device.
 */
import { inArray } from 'drizzle-orm';
import type { DeviceGroupStanding } from '@breeze/shared';
import { db } from '../db';
import { deviceGroups } from '../db/schema';
import { canListGroupMembers, canReadGroup, type GroupReadAuth } from './deviceGroupReadAccess';
import { readPartnerGroupsForOrgSession, resolveOrgSessionPartnerId } from './deviceGroupOwnership';
import { executionGroupsForDevice, storedGroupIdsForDevice } from './executionGroupMembers';
import { decidedGroupIdsForDevice, deviceAdmissionState, isReviewableGroup, type AdmissionGroup } from './groupAdmissions';
import { groupSiteAllowed } from './groupSiteAccess';
import type { UserPermissions } from './permissions';

type SitePermissions = Pick<UserPermissions, 'allowedSiteIds'> | undefined;
type GroupRow = Pick<typeof deviceGroups.$inferSelect, 'id' | 'orgId' | 'partnerId' | 'siteId' | 'name' | 'type' | 'filterConditions'>;
type NamedGroup = Pick<GroupRow, 'id' | 'orgId' | 'partnerId' | 'siteId' | 'name' | 'type'>;

const key = (id: string) => id.toLowerCase();

function standing(group: NamedGroup, jobs: DeviceGroupStanding['jobs'], admissionState: DeviceGroupStanding['admissionState']): DeviceGroupStanding {
  return { id: group.id, name: group.name, type: group.type, ownerScope: group.orgId === null ? 'partner' : 'organization', jobs, admissionState };
}

/** The group as the review list reads it, or null for a row with no owner. */
function admissionGroup(row: GroupRow): AdmissionGroup | null {
  const common = { id: row.id, name: row.name, type: row.type, filterConditions: row.filterConditions };
  if (row.orgId !== null) return { ...common, orgId: row.orgId, siteId: row.siteId };
  return row.partnerId === null ? null : { ...common, orgId: null, partnerId: row.partnerId, siteId: null };
}

/** The groups among `groupIds` this viewer may read in full, and those it may only name. */
async function visibleGroups(groupIds: ReadonlySet<string>, storedIds: ReadonlySet<string>, auth: GroupReadAuth, permissions: SitePermissions) {
  const readable: GroupRow[] = [];
  const named = new Map<string, NamedGroup>();
  const addNamed = async (group: NamedGroup) => {
    if (storedIds.has(key(group.id)) && groupSiteAllowed(group, permissions) && (await canListGroupMembers(group, auth))) named.set(key(group.id), group);
  };
  const rows = await db
    .select({
      id: deviceGroups.id, orgId: deviceGroups.orgId, partnerId: deviceGroups.partnerId, siteId: deviceGroups.siteId,
      name: deviceGroups.name, type: deviceGroups.type, filterConditions: deviceGroups.filterConditions,
    })
    .from(deviceGroups)
    .where(inArray(deviceGroups.id, [...groupIds]));
  for (const row of rows) {
    if (!(await canReadGroup(row, auth))) await addNamed(row);
    else if (groupSiteAllowed(row, permissions)) readable.push(row);
  }
  // An organization session reads its partner's groups through the group
  // list's read view. A viewer limited to sites sees none of them.
  const found = new Set(rows.map((row) => key(row.id)));
  if (auth.scope === 'organization' && auth.orgId && !permissions?.allowedSiteIds && [...storedIds].some((id) => !found.has(id))) {
    const partnerId = await resolveOrgSessionPartnerId(auth.orgId);
    for (const row of partnerId ? await readPartnerGroupsForOrgSession(partnerId, {}) : []) {
      await addNamed({ id: row.id, orgId: null, partnerId: row.partnerId, siteId: null, name: row.name, type: row.type });
    }
  }
  return { readable, named: [...named.values()] };
}

export async function listDeviceGroupStandings(
  device: { id: string; status: string },
  auth: GroupReadAuth,
  permissions: SitePermissions,
): Promise<DeviceGroupStanding[]> {
  // A removed device is in no group: its admissions ended, though a pinned or
  // hand-added membership row can remain.
  if (device.status === 'decommissioned') return [];

  const storedIds = new Set((await storedGroupIdsForDevice(device.id)).map(key));
  const decidedIds = await decidedGroupIdsForDevice(device.id);
  const groupIds = new Set([...storedIds, ...decidedIds]);
  if (groupIds.size === 0) return [];

  const { readable, named } = await visibleGroups(groupIds, storedIds, auth, permissions);
  const standings = named.map((group) => standing(group, null, null));

  const read = await executionGroupsForDevice(device.id, { scope: 'group', candidateGroupIds: readable.map((group) => group.id) });
  const jobs = new Map<string, NonNullable<DeviceGroupStanding['jobs']>>([
    ...read.refusedGroups.map((refused) => [key(refused.id), 'refused'] as const),
    ...read.notAdmittedGroupIds.map((id) => [key(id), 'not_admitted'] as const),
    ...read.executionGroupIds.map((id) => [key(id), 'run'] as const),
  ]);
  for (const row of readable) {
    const runs = jobs.get(key(row.id));
    // The group has no effect on the device, such as a dismissal left after the membership ended.
    if (!runs) continue;
    const group = runs === 'not_admitted' || decidedIds.has(key(row.id)) ? admissionGroup(row) : null;
    const state = group && (await isReviewableGroup(group.id)) ? await deviceAdmissionState(group, device.id) : null;
    standings.push(standing(row, runs, state));
  }
  return standings.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
}
