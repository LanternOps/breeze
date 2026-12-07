/**
 * A partner's own device groups (no owning organization) as an execution
 * target: the three steps every consumer that accepts them runs, in order.
 * Callers word their own problems; this module decides nothing about which
 * caller may target a partner group.
 *
 *  1. `readOwnPartnerGroupIds`: the owner check. Only groups with no
 *     organization whose `partner_id` is the given partner are read; a value
 *     that is not a UUID never reaches SQL. Callers pass ids in lowercase, as
 *     the database returns them.
 *  2. `judgePartnerGroupTargets`: the execution-target gate
 *     (`executionTargetGating.ts`, judged by `deviceGroupTargetJudge.ts`),
 *     unchanged. It is called without a root organization: the ids are
 *     already pinned to the partner, and a partner group belongs to no
 *     organization. A group its rules reference must have the same owner, so
 *     a partner group that references any group is refused. Whole-group
 *     member check, one new scan per call. Each refusal is audited against no
 *     organization and attributed to the partner, under the action an
 *     organization group's refusal uses, so a customer organization's audit
 *     log never carries a partner group's refused fields. The audit writer
 *     records a given refusal at most once per window per API process
 *     (`claimRefusalAuditWindow`).
 *  3. `readPartnerGroupMembers`: stored `device_group_memberships` rows of the
 *     accepted groups, in one query per 1,000 owner organizations: the
 *     membership's organization is an owner organization, the group owner
 *     matches it (`groupOwnerMatchesMembershipOrg`), the device still sits in
 *     it, and the device is not parked. A device that moved to an
 *     organization of another partner drops out. Rules are not evaluated.
 *     `readPartnerOwnerOrgIds` gives the partner's organizations without
 *     Quick Support organizations and the holding organization, for a caller
 *     that has no owner-organization list of its own.
 *
 * Reads in the caller's DB context.
 */
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroupMemberships, deviceGroups, devices, organizations } from '../db/schema';
import { groupOwnerMatchesMembershipOrg } from './deviceGroupOwnership';
import { notHoldingOrgCondition, notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { PG_UUID_REGEX } from '../utils/uuid';
import {
  auditRefusedExecutionGroups,
  createExecutionTargetScan,
  isMissingRequestedGroup,
  resolveExecutionSafeGroupIds,
  type RefusedExecutionGroup,
} from './executionTargetGating';

/** The audit action every refused group target is recorded under, as for an organization's `groups` target. */
const REFUSED_GROUP_AUDIT_ACTION = 'device_group.execution_target_refused_agent_reported_fields';

/** Owner organizations per membership query. */
const OWNER_ORG_CHUNK = 1_000;

/** Which of `ids` (lowercase) name a group with no organization owned by `partnerId`. */
export async function readOwnPartnerGroupIds(partnerId: string, ids: readonly string[]): Promise<Set<string>> {
  const uuids = ids.filter((id) => PG_UUID_REGEX.test(id));
  if (uuids.length === 0) return new Set();
  const rows = await db
    .select({ id: deviceGroups.id })
    .from(deviceGroups)
    .where(and(inArray(deviceGroups.id, uuids), isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, partnerId)));
  return new Set(rows.map((row) => row.id));
}

/**
 * The partner's organizations a partner group's members may be read in: every
 * organization of the partner except Quick Support organizations and the
 * holding organization (the predicate of `automationOwnerOrgIds` in
 * `automationRuntime.ts`). Callers narrow it further to what they may access.
 */
export async function readPartnerOwnerOrgIds(partnerId: string): Promise<string[]> {
  const rows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(
      eq(organizations.partnerId, partnerId),
      ne(organizations.type, 'quick_support'),
      notHoldingOrgCondition(),
    ));
  return rows.map((row) => row.id);
}

export interface PartnerGroupJudgement {
  allowedGroupIds: string[];
  /** Requested ids the gate could not read (deleted since the owner check). */
  missing: RefusedExecutionGroup[];
  /** Groups the gate refused as an execution target; already audited. */
  refused: RefusedExecutionGroup[];
}

/** Judges ids that passed `readOwnPartnerGroupIds` for `partnerId`, with one new scan. */
export async function judgePartnerGroupTargets(partnerId: string, groupIds: string[]): Promise<PartnerGroupJudgement> {
  const scan = createExecutionTargetScan();
  const judged = await resolveExecutionSafeGroupIds(groupIds, { members: { scope: 'group', scan } });
  const missing = judged.refusedGroups.filter(isMissingRequestedGroup);
  const refused = judged.refusedGroups.filter((group) => !isMissingRequestedGroup(group));
  auditRefusedExecutionGroups(null, REFUSED_GROUP_AUDIT_ACTION, refused, { partnerId });
  return { allowedGroupIds: judged.allowedGroupIds, missing, refused };
}

export interface PartnerGroupMember {
  groupId: string;
  deviceId: string;
  /** The device's organization (equal to the membership's). */
  orgId: string;
}

/** Stored members of accepted partner groups in `ownerOrgIds`; one row per membership. */
export async function readPartnerGroupMembers(input: {
  partnerId: string;
  groupIds: string[];
  ownerOrgIds: string[];
  onlyDeviceId?: string;
}): Promise<PartnerGroupMember[]> {
  const { partnerId, groupIds, ownerOrgIds, onlyDeviceId } = input;
  if (groupIds.length === 0) return [];
  const members: PartnerGroupMember[] = [];
  for (let start = 0; start < ownerOrgIds.length; start += OWNER_ORG_CHUNK) {
    const rows = await db
      .select({
        groupId: deviceGroupMemberships.groupId,
        deviceId: deviceGroupMemberships.deviceId,
        orgId: deviceGroupMemberships.orgId,
      })
      .from(deviceGroupMemberships)
      .innerJoin(deviceGroups, and(eq(deviceGroupMemberships.groupId, deviceGroups.id), groupOwnerMatchesMembershipOrg()))
      // Unreachable in committed data, kept explicit: device_group_memberships_device_org_fk
      // ((device_id, org_id) -> devices(id, org_id)) refuses a row naming another organization
      // (23503), and breeze_cascade_device_org_id deletes a moved device's memberships.
      .innerJoin(devices, and(eq(deviceGroupMemberships.deviceId, devices.id), eq(devices.orgId, deviceGroupMemberships.orgId)))
      .where(and(
        inArray(deviceGroupMemberships.groupId, groupIds),
        inArray(deviceGroupMemberships.orgId, ownerOrgIds.slice(start, start + OWNER_ORG_CHUNK)),
        isNull(deviceGroups.orgId),
        eq(deviceGroups.partnerId, partnerId),
        // Owner organizations already leave the holding org out; kept explicit per selector.
        notParkedDeviceCondition(),
        onlyDeviceId === undefined ? undefined : eq(devices.id, onlyDeviceId),
      ));
    // One row at a time: a spread passes every row as an argument, and a chunk
    // (100 groups sharing 2,000 devices is 200,000 rows) overflows the stack.
    for (const row of rows) members.push(row);
  }
  return members;
}
