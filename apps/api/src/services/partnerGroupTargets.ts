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
 *  2. `judgePartnerGroupTargets`: the execution-target gate and the member
 *     read in one call, through the shared execution member reader
 *     (`executionGroupMembers.ts`; groups judged by `deviceGroupTargetJudge.ts`).
 *     It is called without a root organization: the ids are already pinned to
 *     the partner, and a partner group belongs to no organization. A group its
 *     rules reference must have the same owner, so a partner group that
 *     references any group is refused. Whole-group member check, one new scan
 *     per call unless the caller shares its own. Each accepted group comes
 *     back with the devices the reader returns for it (stored `device_group_memberships` rows for an ordinary
 *     group). Each refusal is audited against no organization and attributed
 *     to the partner, under the action an organization group's refusal uses,
 *     so a customer organization's audit log never carries a partner group's
 *     refused fields. The audit writer records a given refusal at most once
 *     per window per API process (`claimRefusalAuditWindow`).
 *  3. `readPartnerGroupMembers`: reads the groups' owner again (groups of the
 *     partner with no organization; any other is dropped), then keeps their
 *     devices that sit in an owner organization, in one query per 1,000 owner
 *     organizations: the device's organization is an owner organization, that
 *     organization's partner is the groups' partner, and the device is not
 *     parked. A device that moved to an organization of another partner
 *     drops out. Rules are not evaluated. One row per membership, with the
 *     device's organization. `readPartnerOwnerOrgIds` gives the partner's
 *     organizations without Quick Support organizations and the holding
 *     organization, for a caller that has no owner-organization list of its
 *     own.
 *
 * Reads in the caller's DB context.
 */
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroups, devices, organizations } from '../db/schema';
import { notHoldingOrgCondition, notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { PG_UUID_REGEX } from '../utils/uuid';
import {
  auditRefusedExecutionGroups,
  createExecutionTargetScan,
  isMissingRequestedGroup,
  type ExecutionTargetScan,
  type RefusedExecutionGroup,
} from './executionTargetGating';
import { readExecutionGroupMembers } from './executionGroupMembers';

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
 * `automationRuntime.ts`). Callers narrow it further to what they may access;
 * `onlyOrgId` keeps that one organization, when it is one of them (a
 * partner-wide flow's run organization, #14682).
 */
export async function readPartnerOwnerOrgIds(partnerId: string, opts: { onlyOrgId?: string } = {}): Promise<string[]> {
  const rows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(
      eq(organizations.partnerId, partnerId),
      ne(organizations.type, 'quick_support'),
      notHoldingOrgCondition(),
      opts.onlyOrgId === undefined ? undefined : eq(organizations.id, opts.onlyOrgId),
    ));
  return rows.map((row) => row.id);
}

/** An accepted partner group and the devices the shared member reader returned for it. */
export interface PartnerGroupDevices {
  groupId: string;
  deviceIds: string[];
}

export interface PartnerGroupJudgement {
  /** The accepted groups, in request order, each with its devices (not yet kept to owner organizations). */
  groups: PartnerGroupDevices[];
  /** Requested ids the gate could not read (deleted since the owner check). */
  missing: RefusedExecutionGroup[];
  /** Groups the gate refused as an execution target; already audited. */
  refused: RefusedExecutionGroup[];
}

/**
 * Judges ids that passed `readOwnPartnerGroupIds` for `partnerId` and reads
 * the accepted groups' devices, with one new scan, or with the caller's
 * `scan` of the same request. `onlyDeviceId` reads that device's rows only;
 * the groups are still judged whole.
 */
export async function judgePartnerGroupTargets(
  partnerId: string,
  groupIds: string[],
  options: { onlyDeviceId?: string; scan?: ExecutionTargetScan } = {},
): Promise<PartnerGroupJudgement> {
  const read = await readExecutionGroupMembers(groupIds, {
    scan: options.scan ?? createExecutionTargetScan(),
    ...(options.onlyDeviceId === undefined ? {} : { deviceIds: [options.onlyDeviceId] }),
  });
  const missing = read.refusedGroups.filter(isMissingRequestedGroup);
  const refused = read.refusedGroups.filter((group) => !isMissingRequestedGroup(group));
  auditRefusedExecutionGroups(null, REFUSED_GROUP_AUDIT_ACTION, refused, { partnerId });
  return { groups: read.groups.map((group) => ({ groupId: group.groupId, deviceIds: group.deviceIds })), missing, refused };
}

export interface PartnerGroupMember {
  groupId: string;
  deviceId: string;
  /** The device's organization. */
  orgId: string;
}

/**
 * The members of accepted partner groups (`judgePartnerGroupTargets`) that sit
 * in `ownerOrgIds`; one row per membership.
 */
export async function readPartnerGroupMembers(input: {
  partnerId: string;
  groups: PartnerGroupDevices[];
  ownerOrgIds: string[];
  onlyDeviceId?: string;
}): Promise<PartnerGroupMember[]> {
  const { partnerId, onlyDeviceId, ownerOrgIds } = input;
  if (input.groups.every((group) => group.deviceIds.length === 0)) return [];
  // The groups' owner, read again with their members: groups of this partner with no organization.
  const own = await readOwnPartnerGroupIds(partnerId, input.groups.map((group) => group.groupId.toLowerCase()));
  const groups = input.groups.filter((group) => own.has(group.groupId.toLowerCase()));
  const memberIds = [...new Set(groups.flatMap((group) => group.deviceIds))];
  if (memberIds.length === 0) return [];
  const members: PartnerGroupMember[] = [];
  for (let start = 0; start < ownerOrgIds.length; start += OWNER_ORG_CHUNK) {
    const rows = await db
      .select({ deviceId: devices.id, orgId: devices.orgId })
      .from(devices)
      .innerJoin(organizations, eq(organizations.id, devices.orgId))
      .where(and(
        sql`${devices.id} = ANY(${sql.param(memberIds)}::uuid[])`,
        inArray(devices.orgId, ownerOrgIds.slice(start, start + OWNER_ORG_CHUNK)),
        // A partner group's members sit in the organizations of its partner.
        eq(organizations.partnerId, partnerId),
        // Owner organizations already leave the holding org out; kept explicit per selector.
        notParkedDeviceCondition(),
        onlyDeviceId === undefined ? undefined : eq(devices.id, onlyDeviceId),
      ));
    const orgByDevice = new Map(rows.map((row) => [row.deviceId, row.orgId]));
    // One row at a time: a spread passes every row as an argument, and a chunk
    // (100 groups sharing 2,000 devices is 200,000 rows) overflows the stack.
    for (const group of groups) {
      for (const deviceId of group.deviceIds) {
        const orgId = orgByDevice.get(deviceId);
        if (orgId !== undefined) members.push({ groupId: group.groupId, deviceId, orgId });
      }
    }
  }
  return members;
}
