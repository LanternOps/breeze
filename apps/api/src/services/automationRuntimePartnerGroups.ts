/**
 * A partner-wide automation's `groups` target: groups of its own partner,
 * resolved across its owner organizations from stored membership.
 *
 * Order, each step before the next:
 *  1. Owner check. Every requested id (compared in lowercase) must name a
 *     group with no owning organization whose `partner_id` is the
 *     automation's; the read selects only such groups. Any other id (another
 *     partner's group, an organization's group, an unknown id, a value that is
 *     not a UUID, which never reaches SQL) is a problem naming it, and the
 *     target resolves no devices. No membership is read.
 *  2. The execution-target gate (`executionTargetGating.ts`, judged by
 *     `deviceGroupTargetJudge.ts`), unchanged. It is called without a root
 *     organization: the ids are already pinned to the automation's partner,
 *     and a partner group belongs to no organization. A group its rules
 *     reference must have the same owner, so a partner group that references
 *     any group is refused. Whole-group member check, one scan for the
 *     resolution (shared by every group and every organization). The judgement
 *     does not depend on the organizations resolved, so the problems and
 *     warnings of a resolution restricted to one device equal those of the
 *     full resolution. Each refusal is audited against no organization and
 *     attributed to the automation's partner (so the partner's audit trail
 *     shows it whether a worker or a request wrote it), under the same action
 *     an organization group's refusal uses, as a partner-owned policy's
 *     refused group target is (`configPolicyAssignmentDevices.ts`): a customer
 *     organization's audit log never carries a partner group's refused fields,
 *     and a partner with many organizations writes one row, not one per
 *     organization. The audit writer records a given refusal at most once per
 *     window per API process (`claimRefusalAuditWindow`).
 *  3. Members, in one query for all owner organizations (sent in chunks of
 *     1,000 organization ids): the stored `device_group_memberships` rows of
 *     the accepted groups whose organization is an owner organization, whose
 *     group owner matches the membership's organization
 *     (`groupOwnerMatchesMembershipOrg`) and whose device still sits in it. A
 *     device that moved to an organization of another partner drops out. Rules
 *     are not evaluated here.
 *
 * Reads in the caller's DB context.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroupMemberships, deviceGroups, devices } from '../db/schema';
import { groupOwnerMatchesMembershipOrg } from './deviceGroupOwnership';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { PG_UUID_REGEX } from '../utils/uuid';
import {
  auditRefusedExecutionGroups,
  createExecutionTargetScan,
  isMissingRequestedGroup,
  resolveExecutionSafeGroupIds,
  warningsForRefusedExecutionGroups,
  type ExecutionTargetScan,
} from './executionTargetGating';

/** The audit action every refused group target is recorded under, as for an organization's `groups` target. */
const REFUSED_GROUP_AUDIT_ACTION = 'device_group.execution_target_refused_agent_reported_fields';

const NO_MEMBERS_WARNING = 'The target device group(s) currently have no members; nothing to run';

/** Owner organizations per membership query. */
const OWNER_ORG_CHUNK = 1_000;

export interface PartnerGroupTargetResolution {
  deviceIds: string[];
  warnings: string[];
  problems: string[];
}

export function partnerWideGroupOwnerProblem(ids: string[]): string {
  return `Target device group(s) ${ids.join(', ')} no longer exist or are not device groups of this automation's partner; organization device groups and other partners' groups are not supported on partner-wide automations`;
}

export async function resolvePartnerAutomationGroupTargets(input: {
  partnerId: string;
  groupIds: string[];
  /**
   * Reads the automation's owner organizations (narrowed to the device's
   * organization for a one-device resolution). Called only once the target
   * passed the owner check and the gate, to read members.
   */
  loadOwnerOrgIds: () => Promise<string[]>;
  onlyDeviceId?: string;
  /** The resolution's scan; one is created when the caller has none. Never one per organization or group. */
  scan?: ExecutionTargetScan;
}): Promise<PartnerGroupTargetResolution> {
  const { partnerId, onlyDeviceId } = input;
  // Lowercase, as the database returns ids, so every comparison below matches.
  const requested = [...new Set(input.groupIds.map((id) => id.toLowerCase()))];
  if (requested.length === 0) {
    return { deviceIds: [], warnings: onlyDeviceId === undefined ? [NO_MEMBERS_WARNING] : [], problems: [] };
  }

  // 1. Owner check, before any membership is read. Only the partner's own
  // groups are read; an id that is not a UUID never reaches SQL.
  const uuids = requested.filter((id) => PG_UUID_REGEX.test(id));
  const rows = uuids.length === 0 ? [] : await db
    .select({ id: deviceGroups.id })
    .from(deviceGroups)
    .where(and(inArray(deviceGroups.id, uuids), isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, partnerId)));
  const own = new Set(rows.map((row) => row.id));
  const notOwn = requested.filter((id) => !own.has(id));
  if (notOwn.length > 0) {
    return { deviceIds: [], warnings: [], problems: [partnerWideGroupOwnerProblem(notOwn)] };
  }

  // 2. The gate, unchanged, with one scan for the whole resolution.
  const scan = input.scan ?? createExecutionTargetScan();
  const judged = await resolveExecutionSafeGroupIds(requested, { members: { scope: 'group', scan } });
  const missing = judged.refusedGroups.filter(isMissingRequestedGroup);
  const refused = judged.refusedGroups.filter((group) => !isMissingRequestedGroup(group));
  auditRefusedExecutionGroups(null, REFUSED_GROUP_AUDIT_ACTION, refused, { partnerId });

  const problems: string[] = [];
  if (missing.length > 0) problems.push(partnerWideGroupOwnerProblem(missing.map((group) => group.id)));
  const refusedIds = new Set(refused.map((group) => group.id));
  if (requested.every((id) => refusedIds.has(id))) {
    problems.push('Every target device group was refused as an execution target; nothing was run');
  }
  const warnings = warningsForRefusedExecutionGroups(refused);
  if (problems.length > 0) return { deviceIds: [], warnings, problems };

  // 3. Stored members of every owner organization, one query per chunk of organizations.
  const ownerOrgIds = await input.loadOwnerOrgIds();
  const merged = new Set<string>();
  for (let start = 0; start < ownerOrgIds.length; start += OWNER_ORG_CHUNK) {
    const members = await db
      .select({ deviceId: deviceGroupMemberships.deviceId })
      .from(deviceGroupMemberships)
      .innerJoin(deviceGroups, and(eq(deviceGroupMemberships.groupId, deviceGroups.id), groupOwnerMatchesMembershipOrg()))
      .innerJoin(devices, and(eq(deviceGroupMemberships.deviceId, devices.id), eq(devices.orgId, deviceGroupMemberships.orgId)))
      .where(and(
        inArray(deviceGroupMemberships.groupId, judged.allowedGroupIds),
        inArray(deviceGroupMemberships.orgId, ownerOrgIds.slice(start, start + OWNER_ORG_CHUNK)),
        isNull(deviceGroups.orgId),
        eq(deviceGroups.partnerId, partnerId),
        // The owner orgs already leave the holding org out; kept explicit per selector.
        notParkedDeviceCondition(),
        onlyDeviceId === undefined ? undefined : eq(devices.id, onlyDeviceId),
      ));
    for (const member of members) merged.add(member.deviceId);
  }

  // Restricted to one device, no ids means "not a member", not "no members".
  if (merged.size === 0 && onlyDeviceId === undefined) {
    warnings.push(NO_MEMBERS_WARNING);
  }
  return { deviceIds: [...merged], warnings, problems };
}
