/**
 * The device groups a condition-array target names, judged as execution
 * targets before any device is resolved.
 *
 * A condition array (`[{ type, operator, value }]`) is the target shape of
 * older automations and of a flow fleet step's `conditions`. A condition of
 * `type: 'group'` selects by the group's stored members: `is` and `contains`
 * keep them, `is_not` and `not_contains` keep every other device. Either way
 * the group's members decide where something runs, so each named group goes
 * through the same gate as a `groups` target (`executionTargetGating.ts`):
 * owner organization, whole-group member check, refusal audited and worded.
 *
 * One named group refused, or not found in the owner organization, and the
 * whole condition array resolves no devices: a run never goes ahead on part of
 * its conditions.
 */
import {
  auditRefusedExecutionGroups,
  isMissingRequestedGroup,
  resolveExecutionSafeGroupIds,
  warningsForRefusedExecutionGroups,
} from './executionTargetGating';

/** The audit action every refused group target is recorded under, as for a `groups` target. */
const REFUSED_GROUP_AUDIT_ACTION = 'device_group.execution_target_refused_agent_reported_fields';

export const CONDITION_GROUP_REFUSED_PROBLEM =
  'A target condition names a device group that was refused as an execution target; nothing was run';

/**
 * The group ids the conditions name, once each, in order. A condition the
 * resolver ignores (not an object, or a value that is not a non-empty string)
 * names nothing. A string that is not a group id is kept, so the check refuses it.
 */
export function legacyConditionGroupIds(conditions: unknown): string[] {
  if (!Array.isArray(conditions)) return [];
  const ids = new Set<string>();
  for (const condition of conditions) {
    if (!condition || typeof condition !== 'object' || Array.isArray(condition)) continue;
    const { type, value } = condition as Record<string, unknown>;
    if (type === 'group' && typeof value === 'string' && value.length > 0) ids.add(value);
  }
  return [...ids];
}

/**
 * Judges the named groups as targets of `orgId`. Any problem means the
 * condition array must resolve no devices. Reads in the caller's DB context.
 */
export async function checkLegacyConditionGroups(
  orgId: string,
  groupIds: string[],
): Promise<{ warnings: string[]; problems: string[] }> {
  if (groupIds.length === 0) return { warnings: [], problems: [] };
  const { refusedGroups } = await resolveExecutionSafeGroupIds(groupIds, { orgId, members: { scope: 'group' } });
  const missing = refusedGroups.filter(isMissingRequestedGroup);
  const refused = refusedGroups.filter((group) => !isMissingRequestedGroup(group));
  auditRefusedExecutionGroups(orgId, REFUSED_GROUP_AUDIT_ACTION, refused);

  const problems: string[] = [];
  if (missing.length > 0) {
    problems.push(
      `Target device group(s) ${missing.map((group) => group.id).join(', ')} named in the target conditions no longer exist or are not in this automation's organization`,
    );
  }
  if (refused.length > 0) problems.push(CONDITION_GROUP_REFUSED_PROBLEM);
  return { warnings: warningsForRefusedExecutionGroups(refused), problems };
}
