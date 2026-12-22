/**
 * #14682: a partner-wide flow's partner groups, resolved for ONE run
 * organization (a partner-wide flow runs once per organization). Both flow
 * group paths, `target.groupIds` and `fleetFilter.groupId`, ask here, so a flow
 * step reaches the devices a partner-wide automation or a fleet script run on
 * the same group would reach in that organization.
 *
 * The three shared steps of `partnerGroupTargets.ts`, in order:
 *  1. Owner check: every id (compared in lowercase) must name a group of the
 *     run's partner with no organization. Any other id resolves nothing,
 *     before any membership is read.
 *  2. The execution-target gate and the member read, through the shared
 *     execution member reader: an ordinary group runs on its stored members, a
 *     reviewed group on the devices a person admitted, a refused group on
 *     nothing (audited against the partner).
 *  3. The accepted groups' members kept to the run organization, not parked.
 *
 * Call inside the run organization's DB context (`flowDbAccessContext`), never
 * system scope: RLS then shows the partner's group rows and only the run
 * organization's memberships and admissions, whatever the app-layer filters.
 */
import { warningsForRefusedExecutionGroups } from '../executionTargetGating';
import { judgePartnerGroupTargets, readOwnPartnerGroupIds, readPartnerGroupMembers, readPartnerOwnerOrgIds } from '../partnerGroupTargets';
import type { FleetRunOrg } from './builtins/fleetTargets';

export const PARTNER_FLOW_NO_MEMBERS_WARNING = 'The target device group(s) currently have no members; nothing to run';

export const PARTNER_FLOW_ALL_REFUSED_PROBLEM = 'Every target device group was refused as an execution target; nothing was run';

/** One message for another partner's group, an organization's group and a missing id. */
export function partnerFlowGroupNotAvailableProblem(ids: string[]): string {
  return `Target device group(s) ${ids.join(', ')} are not available to this flow run: they no longer exist, or are not device groups of this flow's partner.`;
}

export interface PartnerFlowGroupResolution {
  /** The run organization's devices, deduplicated. */
  deviceIds: string[];
  warnings: string[];
  /** Non-empty ⇒ nothing resolved. */
  problems: string[];
  /** The groups the gate refused (lowercase), already audited. */
  refusedGroupIds: string[];
}

export async function resolvePartnerFlowGroupMembers(run: FleetRunOrg, groupIds: string[]): Promise<PartnerFlowGroupResolution> {
  // Lowercase, as the database returns ids, so every comparison below matches.
  const requested = [...new Set(groupIds.map((id) => id.toLowerCase()))];
  if (requested.length === 0) return { deviceIds: [], warnings: [PARTNER_FLOW_NO_MEMBERS_WARNING], problems: [], refusedGroupIds: [] };

  // 1. Owner check, before any membership is read.
  const own = await readOwnPartnerGroupIds(run.partnerId, requested);
  const notOwn = requested.filter((id) => !own.has(id));
  if (notOwn.length > 0) return { deviceIds: [], warnings: [], problems: [partnerFlowGroupNotAvailableProblem(notOwn)], refusedGroupIds: [] };

  // 2. The gate and the member read, one scan for the resolution.
  const { groups, missing, refused } = await judgePartnerGroupTargets(run.partnerId, requested);
  const refusedGroupIds = refused.map((group) => group.id.toLowerCase());
  const problems: string[] = [];
  if (missing.length > 0) problems.push(partnerFlowGroupNotAvailableProblem(missing.map((group) => group.id)));
  if (requested.every((id) => refusedGroupIds.includes(id))) problems.push(PARTNER_FLOW_ALL_REFUSED_PROBLEM);
  const warnings = warningsForRefusedExecutionGroups(refused);
  if (problems.length > 0) return { deviceIds: [], warnings, problems, refusedGroupIds };

  // 3. The accepted groups' members in the run organization only.
  const members = await readPartnerGroupMembers({
    partnerId: run.partnerId,
    groups,
    ownerOrgIds: await readPartnerOwnerOrgIds(run.partnerId, { onlyOrgId: run.orgId }),
  });
  const deviceIds = [...new Set(members.filter((member) => member.orgId === run.orgId).map((member) => member.deviceId))];
  if (deviceIds.length === 0) warnings.push(PARTNER_FLOW_NO_MEMBERS_WARNING);
  return { deviceIds, warnings, problems: [], refusedGroupIds };
}
