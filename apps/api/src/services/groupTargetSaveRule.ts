/**
 * The save-time rule for a device group named as the target of something whose
 * only purpose is to run: a standalone automation, a deployment, a software
 * deployment (feature #13824, spec §4.A.9).
 *
 * The groups are judged by the execution-target judge the execution paths use
 * (`resolveExecutionSafeGroupIds`, whole-group member check, in the caller's DB
 * context). A group refused for a broken definition (`unavailable`, `cycle`,
 * `limit`, `unexplained_members`, `unreadable_rules`) refuses the save: the
 * target would never select its devices until someone fixes the group. A group
 * refused only for device-reported fields is saved, and the answer carries the
 * warning that it runs on no device through that group.
 *
 * A requested group that is itself not found (unknown, or another owner's) is
 * not this rule's to answer: each save path keeps its own handling of an
 * unknown id (an owner check that refuses it, or a resolver that drops it). A
 * group whose rules reference a group that is not found is broken.
 *
 * A configuration policy assignment does not use this rule: its other
 * features still apply through a refused group, so it is saved with a notice
 * (`configPolicyGroupGating.ts`).
 */
import { ERROR_CODES } from '@breeze/shared';
import type { GroupTargetRefusalReason } from './deviceGroupTargetJudge';
import {
  isMissingRequestedGroup,
  resolveExecutionSafeGroupIds,
  warningsForRefusedExecutionGroups,
  type RefusedExecutionGroup,
} from './executionTargetGating';

/** The 400 body for a target with a broken group. */
export interface GroupTargetBrokenBody {
  error: string;
  code: typeof ERROR_CODES.GROUP_TARGET_BROKEN;
  /** The requested groups that are broken. */
  groupIds: string[];
  groups: Array<{ groupId: string; reason: GroupTargetRefusalReason; causeGroupId: string }>;
}

export type GroupTargetSaveCheck =
  | { ok: true; warnings: string[] }
  | { ok: false; body: GroupTargetBrokenBody };

/** A group found whose definition is what is wrong: every refusal but device-reported fields. */
export function isBrokenGroupRefusal(group: RefusedExecutionGroup): boolean {
  return group.reason !== 'refused_fields' && !isMissingRequestedGroup(group);
}

/** Pure: the save rule over the gate's refusals. */
export function groupTargetSaveCheck(refusedGroups: readonly RefusedExecutionGroup[]): GroupTargetSaveCheck {
  const broken = refusedGroups.filter(isBrokenGroupRefusal);
  if (broken.length > 0) {
    return {
      ok: false,
      body: {
        error: `This target cannot be saved. ${warningsForRefusedExecutionGroups(broken).join(' ')}`,
        code: ERROR_CODES.GROUP_TARGET_BROKEN,
        groupIds: broken.map((group) => group.id),
        groups: broken.map((group) => ({ groupId: group.id, reason: group.reason, causeGroupId: group.causeGroupId })),
      },
    };
  }
  return { ok: true, warnings: warningsForRefusedExecutionGroups(refusedGroups.filter((group) => group.reason === 'refused_fields')) };
}

/**
 * Judges `groupIds` for a save. `orgId`: the organization the target belongs
 * to; a requested group of another organization is not found (left to the
 * caller, as above), and so is one the caller's DB context cannot see. Leave it
 * out for a partner's own groups. A failed read throws.
 */
export async function checkGroupTargetsForSave(
  groupIds: readonly string[],
  options: { orgId?: string },
): Promise<GroupTargetSaveCheck> {
  if (groupIds.length === 0) return { ok: true, warnings: [] };
  const { refusedGroups } = await resolveExecutionSafeGroupIds([...groupIds], {
    members: { scope: 'group' },
    ...(options.orgId ? { orgId: options.orgId } : {}),
  });
  return groupTargetSaveCheck(refusedGroups);
}
