/**
 * A partner-wide automation's `groups` target: groups of its own partner,
 * resolved across its owner organizations through the shared execution member
 * reader, in the three shared steps of `partnerGroupTargets.ts`.
 *
 * Order, each step before the next:
 *  1. Owner check. Every requested id (compared in lowercase) must name a
 *     group with no owning organization whose `partner_id` is the
 *     automation's. Any other id (another partner's group, an organization's
 *     group, an unknown id, a value that is not a UUID, which never reaches
 *     SQL) is a problem naming it, and the target resolves no devices. No
 *     membership is read.
 *  2. The execution-target gate and the member read, through the shared
 *     execution member reader, with one scan for the resolution (shared by
 *     every group and every organization). The judgement does not
 *     depend on the organizations resolved, so the problems and warnings of a
 *     resolution restricted to one device equal those of the full resolution.
 *     Each refusal is audited against no organization and attributed to the
 *     automation's partner (so the partner's audit trail shows it whether a
 *     worker or a request wrote it), as a partner-owned policy's refused group
 *     target is (`configPolicyAssignmentDevices.ts`): a partner with many
 *     organizations writes one row, not one per organization.
 *  3. The accepted groups' members kept to the owner organizations, in one
 *     query per 1,000 owner organizations. A device that moved to an
 *     organization of another partner drops out. Rules are not evaluated here.
 *
 * Reads in the caller's DB context.
 */
import { warningsForRefusedExecutionGroups } from './executionTargetGating';
import { judgePartnerGroupTargets, readOwnPartnerGroupIds, readPartnerGroupMembers } from './partnerGroupTargets';

export const NO_MEMBERS_WARNING = 'The target device group(s) currently have no members; nothing to run';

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
}): Promise<PartnerGroupTargetResolution> {
  const { partnerId, onlyDeviceId } = input;
  // Lowercase, as the database returns ids, so every comparison below matches.
  const requested = [...new Set(input.groupIds.map((id) => id.toLowerCase()))];
  if (requested.length === 0) {
    return { deviceIds: [], warnings: onlyDeviceId === undefined ? [NO_MEMBERS_WARNING] : [], problems: [] };
  }

  // 1. Owner check, before any membership is read.
  const own = await readOwnPartnerGroupIds(partnerId, requested);
  const notOwn = requested.filter((id) => !own.has(id));
  if (notOwn.length > 0) {
    return { deviceIds: [], warnings: [], problems: [partnerWideGroupOwnerProblem(notOwn)] };
  }

  // 2. The gate and the member read, with one scan for the whole resolution (never one per organization or group).
  const { groups, missing, refused } = await judgePartnerGroupTargets(partnerId, requested, { onlyDeviceId });

  const problems: string[] = [];
  if (missing.length > 0) problems.push(partnerWideGroupOwnerProblem(missing.map((group) => group.id)));
  const refusedIds = new Set(refused.map((group) => group.id));
  if (requested.every((id) => refusedIds.has(id))) {
    problems.push('Every target device group was refused as an execution target; nothing was run');
  }
  const warnings = warningsForRefusedExecutionGroups(refused);
  if (problems.length > 0) return { deviceIds: [], warnings, problems };

  // 3. The accepted groups' members in every owner organization.
  const members = await readPartnerGroupMembers({
    partnerId,
    groups,
    ownerOrgIds: await input.loadOwnerOrgIds(),
    onlyDeviceId,
  });
  const merged = new Set(members.map((member) => member.deviceId));

  // Restricted to one device, no ids means "not a member", not "no members".
  if (merged.size === 0 && onlyDeviceId === undefined) {
    warnings.push(NO_MEMBERS_WARNING);
  }
  return { deviceIds: [...merged], warnings, problems };
}
