/**
 * What an execution feature does with a device group, as a person sees it
 * (#13824, contract C1): `POST /groups/execution-verdicts`, the group list and
 * read (`execution`), and the assistant's group read share it.
 *
 *  - `members`: the judge accepts the group; it runs on its stored members.
 *  - `admissions`: a reviewed group; it runs on the devices a person admitted.
 *    `memberCount` stays the stored members (proposals included); `admitted`,
 *    `proposed` and `removalProposed` say what runs and what waits.
 *  - `refused`: it runs on none; `reason` says why, as the caller may see it.
 *
 * Counts cover the organizations the caller can access. The judge reads the
 * groups in the caller's DB context with the whole-group member check.
 */
import { and, inArray, sql, type SQL } from 'drizzle-orm';
import type { GroupExecutionSummary } from '@breeze/shared';
import { db } from '../db';
import { deviceGroupMemberships } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import type { UserPermissions } from './permissions';
import { memberOrgCondition } from './deviceGroupReadAccess';
import { judgeGroupExecution, reviewedGroupsExecute } from './executionGroupMembers';
import type { ExecutionTargetScan, RefusedExecutionGroup } from './executionTargetGating';
import { refusalDisclosureFor, shownRefusal, type RefusalDisclosure } from './groupRefusalDisclosure';
import { admissionSummaryCounts } from './groupAdmissions';

/** A group the caller cannot read, or that does not exist: the same answer, so nothing says which. */
export const UNAVAILABLE_EXECUTION: GroupExecutionSummary = { source: 'refused', reason: 'unavailable', memberCount: 0 };

/** Stored members per group, counting only the organizations the caller can access. One statement. */
async function memberCounts(ids: readonly string[], auth: AuthContext): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ groupId: deviceGroupMemberships.groupId, count: sql<number>`count(*)` })
    .from(deviceGroupMemberships)
    .where(and(inArray(deviceGroupMemberships.groupId, [...ids]), memberOrgCondition(auth)))
    .groupBy(deviceGroupMemberships.groupId);
  return new Map(rows.map((row) => [row.groupId.toLowerCase(), Number(row.count)]));
}

/** The organizations the caller can access, as a condition on an `org_id` column (none for a system caller). */
function callerOrgCondition(auth: AuthContext): (column: SQL) => SQL | undefined {
  if (auth.scope === 'organization') return (column) => (auth.orgId ? sql`${column} = ${auth.orgId}::uuid` : sql`false`);
  if (auth.scope === 'partner') return (column) => sql`${column} = ANY(${sql.param(auth.accessibleOrgIds ?? [])}::uuid[])`;
  return () => undefined;
}

/** The summary of a group the caller can read, from the judge's refusal (none: accepted), as the caller may see it. */
export function executionSummary(
  refusal: RefusedExecutionGroup | undefined,
  memberCount: number,
  disclosure: RefusalDisclosure,
): GroupExecutionSummary {
  if (!refusal) return { source: 'members', memberCount };
  const shown = shownRefusal(refusal, disclosure);
  return {
    source: 'refused',
    reason: shown.reason,
    ...(shown.reason === 'refused_fields' ? { fields: shown.fields } : {}),
    ...(shown.causeGroupId ? { causeGroupId: shown.causeGroupId } : {}),
    memberCount,
  };
}

/**
 * The summary of each group (lower-case id) the caller can read. The caller
 * decides which groups it may read first; a group it may not is answered
 * {@link UNAVAILABLE_EXECUTION} by the caller. One judge call for all; `scan`
 * shares the group reads of a caller that judged the groups already.
 */
export async function summarizeGroupExecution(
  readableIds: readonly string[],
  auth: AuthContext,
  perms: Pick<UserPermissions, 'allowedSiteIds'> | undefined,
  options: { scan?: ExecutionTargetScan } = {},
): Promise<Map<string, GroupExecutionSummary>> {
  const out = new Map<string, GroupExecutionSummary>();
  const ids = [...new Set(readableIds.map((id) => id.toLowerCase()))];
  if (ids.length === 0) return out;
  const { kinds, refusedGroups } = await judgeGroupExecution(ids, options);
  const refusals = new Map(refusedGroups.map((group) => [group.id.toLowerCase(), group]));
  const disclosure = await refusalDisclosureFor(refusedGroups, auth, perms);
  const counts = await memberCounts(ids, auth);
  const reviewed = reviewedGroupsExecute() ? ids.filter((id) => kinds.get(id) === 'admissions') : [];
  // A site-restricted caller counts only the devices of its sites, as its review list shows them.
  const siteIds = perms?.allowedSiteIds ?? auth.allowedSiteIds ?? null;
  const admissions = await admissionSummaryCounts(reviewed, callerOrgCondition(auth), siteIds);
  const reviewedSet = new Set(reviewed);
  for (const id of ids) {
    const memberCount = counts.get(id) ?? 0;
    if (!reviewedSet.has(id)) {
      out.set(id, executionSummary(kinds.get(id) === 'members' ? undefined : refusals.get(id), memberCount, disclosure));
      continue;
    }
    const refusal = refusals.get(id);
    const shown = refusal ? shownRefusal(refusal, disclosure) : null;
    const decided = admissions.get(id) ?? { admitted: 0, proposed: 0, removalProposed: 0 };
    out.set(id, {
      source: 'admissions',
      ...(shown?.reason === 'refused_fields' ? { fields: shown.fields } : {}),
      ...(shown?.causeGroupId ? { causeGroupId: shown.causeGroupId } : {}),
      memberCount,
      admitted: decided.admitted,
      proposed: decided.proposed,
      removalProposed: decided.removalProposed,
    });
  }
  return out;
}
