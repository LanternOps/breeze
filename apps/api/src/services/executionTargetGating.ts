import { inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroups } from '../db/schema';
import { getExecutionRefusedFieldsUsed, extractFieldsFromFilter } from './filterEngine';
import type { FilterConditionGroup, FilterCondition } from './filterEngine';
import { writeAuditEvent, requestLikeFromSnapshot } from './auditEvents';
import {
  isGroupId,
  judgeGroupGraph,
  type GatedGroup,
  type GroupTargetRefusalReason,
} from './deviceGroupTargetJudge';

/**
 * Field-provenance tiering (denylist option), shared across every execution path
 * that resolves a saved `device_groups` row (or an inline filter) into a set
 * of devices to run something against: scripts, software policies,
 * automations, update rings, patch scheduling, and config-policy
 * device-group assignment. A dynamic group's rules can match on
 * agent-reported device attributes, and a device's own agent reports the
 * values of the high-targeting-value subset of those (see
 * `filterEngine.ts`'s field-provenance table). When such a group is used as
 * an execution target, the device's own report would decide whether it is
 * in the group and receives whatever that group's assignment grants.
 *
 * The decision itself is made in one place, `deviceGroupTargetJudge.ts`: a
 * group is judged on its current rules, on every group those rules reference,
 * and on whether its members are the ones its current definition explains.
 * This module reads groups for it, and words and audits its refusals.
 */

export const UNRESOLVABLE_EXECUTION_GROUP_FIELD = 'unresolvable';

export interface RefusedExecutionGroup {
  /** The requested group. */
  id: string;
  /** The refused agent-reported fields, or `['unresolvable']` when a group could not be read. */
  refusedFields: string[];
  reason: GroupTargetRefusalReason;
  /** The group that decided the refusal: the requested group itself, or one its rules reference. */
  causeGroupId: string;
}

export interface ExecutionSafeGroupsResult {
  allowedGroupIds: string[];
  refusedGroups: RefusedExecutionGroup[];
}

/** No group on its own: an id the judge was not asked about. */
export function isMissingRequestedGroup(group: RefusedExecutionGroup): boolean {
  return group.reason === 'unavailable' && group.causeGroupId.toLowerCase() === group.id.toLowerCase();
}

/**
 * The groups among `ids` the ambient DB context can see, as the judge reads
 * them, in ONE statement. Members are the materialized
 * `device_group_memberships`, so a group holds members its definition does not
 * explain when:
 *  - static: a member was not added by hand, or was pinned after it was added
 *    (it was then a member for another reason);
 *  - dynamic with no rules: a member is not pinned.
 * The member checks run only for those two kinds of group.
 *
 * A partner-owned dynamic group records its evaluation on the row: its
 * evaluation is pending while `evaluated_revision` is behind `filter_revision`,
 * or while the last evaluation failed in any organization.
 */
async function loadExecutionTargetGroups(ids: string[]): Promise<GatedGroup[]> {
  const wanted = ids.filter(isGroupId);
  if (wanted.length === 0) return [];
  return db
    .select({
      id: deviceGroups.id,
      orgId: deviceGroups.orgId,
      type: deviceGroups.type,
      siteId: deviceGroups.siteId,
      filterFieldsUsed: deviceGroups.filterFieldsUsed,
      filterConditions: deviceGroups.filterConditions,
      // Outer columns are written qualified: in a single-table select drizzle
      // renders an interpolated column bare, and a bare "id" would bind to the
      // log's own id inside the subquery.
      //
      // ELSE: a dynamic group with rules. A partner-owned one is checked by
      // `evaluationPending`. For an org-owned one the stored members are
      // taken as those of its current rules; the write side keeps that true: a
      // request that changes a group's rules evaluates its membership in the
      // same transaction, and the groups that reference a changed group are
      // evaluated again.
      hasRuleMembers: sql<boolean>`CASE
        WHEN device_groups.type = 'static' THEN (
          EXISTS (SELECT 1 FROM device_group_memberships m
                  WHERE m.group_id = device_groups.id AND m.added_by <> 'manual')
          OR EXISTS (SELECT 1 FROM device_group_memberships m
                     JOIN group_membership_log l
                       ON l.group_id = m.group_id AND l.device_id = m.device_id AND l.created_at >= m.added_at
                     WHERE m.group_id = device_groups.id AND m.is_pinned = false AND l.reason = 'pinned'))
        WHEN device_groups.filter_conditions IS NULL OR device_groups.filter_conditions = 'null'::jsonb THEN
          EXISTS (SELECT 1 FROM device_group_memberships m
                  WHERE m.group_id = device_groups.id AND m.is_pinned = false)
        ELSE false
      END`,
      evaluationPending: sql<boolean>`(device_groups.org_id IS NULL AND device_groups.type = 'dynamic'
        AND (device_groups.evaluated_revision < device_groups.filter_revision
             OR device_groups.evaluation_failed_orgs > 0))`,
    })
    .from(deviceGroups)
    .where(inArray(deviceGroups.id, wanted)) as Promise<GatedGroup[]>;
}

/**
 * Judge `groupIds` as execution targets (`deviceGroupTargetJudge.ts`). No org
 * predicate is applied to the requested groups unless `orgId` is given — the
 * caller is expected to have already scoped `groupIds` to whatever
 * org/partner boundary applies to its own execution path; every group they
 * reference must be held by the same org. The partner-wide SELECT branch must
 * never widen an execution target: an id the caller cannot see is refused,
 * never silently dropped from the refused set. The config-policy resolver keys
 * its execution-gated drop on `refusedGroups`.
 *
 * Reads: one statement for the requested groups, plus one per level of
 * references when any group references another.
 */
export async function resolveExecutionSafeGroupIds(
  groupIds: string[],
  options: { orgId?: string } = {},
): Promise<ExecutionSafeGroupsResult> {
  const requested = new Map<string, string>();
  for (const id of groupIds) if (!requested.has(id.toLowerCase())) requested.set(id.toLowerCase(), id);
  if (requested.size === 0) return { allowedGroupIds: [], refusedGroups: [] };

  const { verdicts } = await judgeGroupGraph(requested.keys(), {
    load: loadExecutionTargetGroups,
    rootOrgId: options.orgId,
  });
  const allowedGroupIds: string[] = [];
  const refusedGroups: RefusedExecutionGroup[] = [];
  const notFound: RefusedExecutionGroup[] = [];
  for (const [key, id] of requested) {
    const verdict = verdicts.get(key) ?? { allowed: false, reason: 'unavailable', fields: [], causeGroupId: id };
    if (verdict.allowed) {
      allowedGroupIds.push(id);
      continue;
    }
    const causeGroupId = verdict.causeGroupId === key ? id : verdict.causeGroupId;
    const refusedFields = verdict.reason === 'unavailable' ? [UNRESOLVABLE_EXECUTION_GROUP_FIELD] : verdict.fields;
    const refused = { id, refusedFields, reason: verdict.reason, causeGroupId };
    (isMissingRequestedGroup(refused) ? notFound : refusedGroups).push(refused);
  }
  return { allowedGroupIds, refusedGroups: [...refusedGroups, ...notFound] };
}

/**
 * Audit-log every refused group in one call, against the requested group.
 * Fire-and-forget, matching the existing best-effort audit pattern used
 * elsewhere for this kind of system-initiated event.
 */
export function auditRefusedExecutionGroups(
  orgId: string | null,
  action: string,
  refusedGroups: RefusedExecutionGroup[],
): void {
  for (const group of refusedGroups) {
    writeAuditEvent(requestLikeFromSnapshot({}), {
      orgId,
      action,
      resourceType: 'device_group',
      resourceId: group.id,
      result: 'success',
      actorType: 'system',
      details: { refusedFields: group.refusedFields, reason: group.reason, causeGroupId: group.causeGroupId },
    });
  }
}

/** Why a group, or an inline filter, was refused: the clause after "because". */
function refusalCause(group: RefusedExecutionGroup): string {
  const self = group.causeGroupId.toLowerCase() === group.id.toLowerCase();
  const where = self ? 'its rules' : `the rules of device group ${group.causeGroupId}, which its rules reference,`;
  switch (group.reason) {
    case 'refused_fields':
      return `${where} match on agent-reported field(s) (${group.refusedFields.join(', ')}) that the device reports about itself; a device group used as an execution target must key on server-controlled or low-risk agent-reported fields only`;
    case 'unavailable':
      return self
        ? 'it could not be resolved (it no longer exists or is not visible here)'
        : `device group ${group.causeGroupId}, which its rules reference, could not be resolved (it no longer exists or is not in the same organization)`;
    case 'cycle':
      return `its rules reference device group ${group.causeGroupId} in a chain that leads back to that group`;
    case 'limit':
      return 'its rules reference more device groups, directly or through other groups, than an execution target may';
    case 'unexplained_members':
      return self
        ? 'it holds members its current rules do not explain'
        : `device group ${group.causeGroupId}, which its rules reference, holds members its current rules do not explain`;
    case 'unreadable_rules':
      return self ? 'its rules cannot be read' : `the rules of device group ${group.causeGroupId}, which its rules reference, cannot be read`;
    case 'evaluation_pending':
      return self
        ? 'its members have not yet been evaluated against its current rules'
        : `the members of device group ${group.causeGroupId}, which its rules reference, have not yet been evaluated against its current rules`;
  }
}

/**
 * A human-readable warning for each refused group, meant to be surfaced in
 * an interactive API response (not just the audit log) — a silent audit
 * entry alone leaves an operator with no cue that their automation/policy/
 * patch run quietly stopped reaching part of its intended target.
 */
export function warningsForRefusedExecutionGroups(refusedGroups: RefusedExecutionGroup[]): string[] {
  return refusedGroups.map((group) =>
    `Device group ${group.id} was excluded from this execution target because ${refusalCause(group)}.`);
}

/** The warning for an inline filter target refused through a group its rules reference. */
export function warningForRefusedInlineFilter(refused: RefusedExecutionGroup): string {
  return `This inline filter target was refused because device group ${refused.id}, which it references, was refused: ${refusalCause(refused)}.`;
}

/** True when the inline filter references at least one execution-refused field. */
export function inlineFilterHasExecutionRefusedFields(filter: FilterConditionGroup | FilterCondition): string[] {
  return getExecutionRefusedFieldsUsed(extractFieldsFromFilter(filter));
}
